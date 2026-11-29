import { describeError } from '../utils/errors-th'
import { attrFlag, confirmText, isEmptyValue, lineCommands, type LineRow, type X2ManyCommand } from '../utils/form'
import { cell, scaleOf } from '../utils/cells'
import type { ButtonInfo, FieldInfo, ViewNode } from './useEngineApi'
import type { ResolvedAction } from './useMetadata'

export type { LineRow } from '../utils/form'

export interface FormField { name: string; info: FieldInfo; attrs: Record<string, unknown> }
export interface SubColumn { name: string; label: string; info: FieldInfo; readonly: boolean; required: boolean; widget?: unknown; many2one?: string }
export interface SubTable { comodel: string; columns: SubColumn[]; rows: LineRow[] }
export interface Chip { id: number; label: string }
export interface ShownButton {
  name: string; label: string; confirm?: string; flow?: string; action: string | null; method: string | null
  enabled: boolean; reason?: string; message?: string
}
export type FormState = 'loading' | 'success' | 'partial' | 'error' | 'permission-denied'

const statusOf = (error: unknown) => (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status
const X2MANY = new Set(['one2many', 'many2many'])
const NO_SUBTABLE = 'ตารางย่อยนี้อ่านไม่ได้'

function nodes(node: ViewNode, tag: string, into: ViewNode[] = []): ViewNode[] {
  if (node.tag === tag) into.push(node)
  node.children?.forEach((c) => nodes(c, tag, into))
  return into
}
const attrOf = (node: ViewNode, key: string) => (typeof node.attrs?.[key] === 'string' ? (node.attrs[key] as string) : undefined)

/**
 * The state and actions of one form: reads the record with exactly the fields of the view, loads the rows of its
 * one2many tables and the names of its relations, keeps the edit (values, rows, chips) apart from what was loaded, and
 * turns it into one `create` or `write` on save. Buttons come from `ui/buttons` and run through `model/<model>/button`.
 * Rights are the engine's: what the user may not read is dropped from the view (see useMetadata) and said so, and a
 * refusal on save or on a button is shown in Thai with the entered data kept. No model or field is named here.
 */
export function useRecordForm() {
  const api = useEngineApi()
  const metadata = useMetadata()
  const records = useRecordList()
  const toast = useToast()

  const s = reactive({
    state: 'loading' as FormState,
    message: '',
    action: null as ResolvedAction | null,
    model: '',
    id: null as number | null,
    root: null as ViewNode | null,
    fields: [] as FormField[],
    info: {} as Record<string, FieldInfo>,
    scales: {} as Record<string, number>,
    removed: [] as string[],
    notes: [] as string[],
    record: {} as Record<string, unknown>,
    values: {} as Record<string, unknown>,
    subs: {} as Record<string, SubTable>,
    chips: {} as Record<string, Chip[]>,
    chipsOriginal: {} as Record<string, number[]>,
    labels: {} as Record<string, Record<number, string>>,
    editing: false,
    saving: false,
    errors: {} as Record<string, string>,
    saveError: '',
    /** the change went through but reading the record again failed: what to tell the person */
    reloadFailed: '',
    /** `write_date` of the copy that was read: sent with a save so a change made by someone else in between is refused */
    writeDate: '',
    /** someone else changed the record since it was read: the save was refused and nothing was written */
    conflict: false,
    /** what the person had entered when the save was refused (kept to look at and copy) */
    unsaved: [] as { label: string; text: string }[],
    archButtons: [] as { name: string; string?: string; confirm?: string; flow?: string }[],
    buttonList: null as ButtonInfo[] | null,
    buttonsFailed: false,
    running: '',
    busy: false,
  })
  let keySeed = 0
  let sequence = 0

  const isNew = () => s.id === null
  const field = (name: string) => s.fields.find((f) => f.name === name)
  const readonlyField = (name: string) => {
    const f = field(name)
    return !f || (attrFlag(f.attrs, 'readonly') ?? f.info.readonly)
  }
  const requiredField = (name: string) => {
    const f = field(name)
    return !!f && (attrFlag(f.attrs, 'required') ?? f.info.required)
  }
  const invisibleField = (name: string) => attrFlag(field(name)?.attrs, 'invisible') === true
  const labelOfField = (name: string) => {
    const f = field(name)
    return f ? (typeof f.attrs.string === 'string' ? f.attrs.string : f.info.string) : name
  }
  const nameOf = (comodel: string, id: number) => s.labels[comodel]?.[id]
  function setLabel(comodel: string, id: number, name: string) {
    s.labels = { ...s.labels, [comodel]: { ...(s.labels[comodel] ?? {}), [id]: name } }
  }

  async function labelRows(rows: readonly { [k: string]: unknown }[], columns: readonly { name: string; many2one?: string; info: FieldInfo }[]) {
    const wanted = columns.flatMap((c) => (c.many2one ? [{ field: c.name, comodel: c.many2one }] : []))
    if (!wanted.length) return
    const found = await records.labelsFor(rows as never, wanted)
    for (const { field: f, comodel } of wanted) {
      const names = found.labels[f]
      if (names) for (const [id, name] of Object.entries(names)) setLabel(comodel, Number(id), name)
    }
    const unnamed = 'ชื่อบางช่องแสดงเป็นเลขอ้างอิง เพราะอ่านชื่อไม่ได้'
    if (found.failed.length && !s.notes.includes(unnamed)) s.notes.push(unnamed)
  }

  async function readRecord() {
    const names = [...s.fields.map((f) => f.name), 'write_date']
    const body = { ids: [s.id], fields: names }
    const result = await api.call<{ records?: Record<string, unknown>[] }>(s.model, 'read', body)
    const row = result.records?.[0]
    if (!row) throw Object.assign(new Error('missing'), { statusCode: 404 })
    s.record = row
    s.writeDate = typeof row.write_date === 'string' ? row.write_date : ''
    s.values = JSON.parse(JSON.stringify(row)) as Record<string, unknown>
    await labelRows([row], s.fields.map((f) => ({ name: f.name, info: f.info, ...(f.info.type === 'many2one' && f.info.comodel ? { many2one: f.info.comodel } : {}) })))
    await readSubs(row)
  }

  /** Rows of every one2many table and names of every many2many, from the ids the record holds. */
  async function readSubs(row: Record<string, unknown>) {
    const subs: Record<string, SubTable> = {}
    const chips: Record<string, Chip[]> = {}
    const originals: Record<string, number[]> = {}
    for (const f of s.fields) {
      if (!X2MANY.has(f.info.type) || !f.info.comodel) continue
      const ids = Array.isArray(row[f.name]) ? (row[f.name] as number[]) : []
      const comodel = f.info.comodel
      if (f.info.type === 'many2many') {
        let list: Chip[] = []
        if (ids.length) {
          try {
            const read = await api.call<{ records?: { id: number; display_name?: string }[] }>(comodel, 'read', { ids, fields: ['display_name'] })
            list = (read.records ?? []).map((r) => ({ id: r.id, label: String(r.display_name ?? `#${r.id}`) }))
          } catch {
            list = ids.map((id) => ({ id, label: `#${id}` }))
          }
        }
        chips[f.name] = list
        originals[f.name] = ids
        continue
      }
      const columns = await subColumns(comodel)
      let rows: LineRow[] = []
      if (columns && ids.length) {
        try {
          const read = await api.call<{ records?: Record<string, unknown>[] }>(comodel, 'read', { ids, fields: columns.map((c) => c.name) })
          const data = read.records ?? []
          await labelRows(data, columns)
          rows = data.map((r) => ({ key: `r${r.id as number}`, id: r.id as number, values: { ...r }, original: { ...r }, deleted: false }))
        } catch {
          if (!s.notes.includes(NO_SUBTABLE)) s.notes.push(NO_SUBTABLE)
        }
      }
      subs[f.name] = { comodel, columns: columns ?? [], rows }
    }
    s.subs = subs
    s.chips = chips
    s.chipsOriginal = originals
  }

  /** Columns of a one2many table: the list view of its model (the arch's field order); none when it cannot be read. */
  async function subColumns(comodel: string): Promise<SubColumn[] | null> {
    try {
      const { view } = await metadata.loadView(comodel, 'list')
      const got = await metadata.fieldsOf(comodel)
      const out: SubColumn[] = []
      for (const node of nodes(view.arch, 'field')) {
        const name = attrOf(node, 'name')
        const info = name ? view.fields[name] : undefined
        if (!name || !info || out.some((c) => c.name === name)) continue
        // the link back to this record is the table's own key: it is not a column
        if (info.type === 'many2one' && info.comodel === s.model) continue
        const merged = { ...(got ? got[name] : {}), ...info } as FieldInfo
        out.push({
          name, info: merged, label: attrOf(node, 'string') ?? info.string,
          readonly: attrFlag(node.attrs, 'readonly') ?? info.readonly, required: attrFlag(node.attrs, 'required') ?? info.required,
          widget: node.attrs?.widget, ...(info.type === 'many2one' && info.comodel ? { many2one: info.comodel } : {}),
        })
      }
      return out
    } catch {
      if (!s.notes.includes(NO_SUBTABLE)) s.notes.push(NO_SUBTABLE)
      return null
    }
  }

  async function loadButtons() {
    s.buttonsFailed = false
    s.buttonList = null
    if (s.id === null) return
    try {
      s.buttonList = (await api.buttons(s.model, [s.id])).buttons
    } catch {
      s.buttonsFailed = true
    }
  }

  /** Buttons to show: the ones the view names (in its order) or, when it names none, every button of the model. */
  const buttons = (): ShownButton[] => {
    if (s.id === null || !s.buttonList) return []
    const shown: ShownButton[] = []
    const consider = (b: ButtonInfo, arch?: (typeof s.archButtons)[number]) => {
      const state = b.records?.[s.id!]
      if (state?.reason === 'access') return
      const label = arch?.string ?? b.name ?? b.action ?? b.method ?? 'ปุ่ม'
      const enabled = !!state?.enabled && !s.editing
      const reason = s.editing ? 'บันทึกหรือยกเลิกการแก้ไขก่อน' : state?.enabled ? undefined : state?.reason === 'error' ? 'ตรวจปุ่มนี้ไม่สำเร็จ ลองรีเฟรช' : (state?.message ? describeError({ data: { message: state.message } }).message : 'ทำรายการนี้ไม่ได้ในสถานะปัจจุบัน')
      shown.push({
        name: b.action ?? b.method ?? label, label, ...(arch?.confirm ? { confirm: arch.confirm } : {}), ...(arch?.flow ? { flow: arch.flow } : {}),
        action: b.action, method: b.method, enabled, ...(reason ? { reason } : {}), ...(state?.message ? { message: state.message } : {}),
      })
    }
    if (s.archButtons.length) {
      for (const a of s.archButtons) {
        const b = s.buttonList.find((x) => (x.action ?? x.method) === a.name || x.name === a.name)
        if (b) consider(b, a)
      }
    } else {
      for (const b of s.buttonList) consider(b)
    }
    return shown
  }

  async function load(actionKey: string, idParam: string) {
    const mine = ++sequence
    s.state = 'loading'
    s.message = ''
    s.notes = []
    s.removed = []
    s.editing = false
    s.errors = {}
    s.saveError = ''
    s.reloadFailed = ''
    s.conflict = false
    s.unsaved = []
    s.writeDate = ''
    s.subs = {}
    s.chips = {}
    s.record = {}
    s.values = {}
    s.buttonList = null
    try {
      const action = await metadata.resolveAction(actionKey)
      if (!action.model || !action.viewTypes.includes('form')) {
        s.message = 'เมนูนี้ไม่ได้เปิดเป็นฟอร์ม'
        s.state = 'error'
        return
      }
      s.action = action
      s.model = action.model
      s.id = idParam === 'new' ? null : Number(idParam)
      if (s.id !== null && (!Number.isInteger(s.id) || s.id < 1)) {
        s.message = 'ไม่พบรายการนี้ หรือคุณไม่มีสิทธิ์เข้าถึงรายการนี้'
        s.state = 'permission-denied'
        return
      }
      const [{ view, removed }, got] = await Promise.all([metadata.loadView(action.model, 'form'), metadata.fieldsOf(action.model)])
      if (got === false) {
        s.message = 'ไม่พบหน้านี้ หรือคุณไม่มีสิทธิ์เข้าถึงหน้านี้'
        s.state = 'permission-denied'
        return
      }
      s.removed = removed.map((r) => r.field)
      s.root = view.arch
      const list: FormField[] = []
      for (const node of nodes(view.arch, 'field')) {
        const name = attrOf(node, 'name')
        const info = name ? view.fields[name] : undefined
        if (!name || !info || list.some((f) => f.name === name)) continue
        list.push({ name, info: { ...(got[name] ?? {}), ...info } as FieldInfo, attrs: node.attrs ?? {} })
      }
      s.fields = list
      s.info = Object.fromEntries(list.map((f) => [f.name, f.info]))
      s.scales = Object.fromEntries(list.flatMap((f) => { const sc = scaleOf(f.info.digits); return sc === undefined ? [] : [[f.name, sc]] }))
      s.archButtons = nodes(view.arch, 'button').flatMap((n) => {
        const name = attrOf(n, 'name')
        return name ? [{ name, ...(attrOf(n, 'string') ? { string: attrOf(n, 'string') } : {}), ...(attrOf(n, 'confirm') ? { confirm: attrOf(n, 'confirm') } : {}), ...(attrOf(n, 'flow') ? { flow: attrOf(n, 'flow') } : {}) }] : []
      })
      if (s.id === null) {
        const defaults = (action.context.api.defaults ?? {}) as Record<string, unknown>
        s.values = Object.fromEntries(list.filter((f) => f.name in defaults).map((f) => [f.name, defaults[f.name]]))
        s.subs = Object.fromEntries(list.filter((f) => f.info.type === 'one2many' && f.info.comodel).map((f) => [f.name, { comodel: f.info.comodel!, columns: [], rows: [] }]))
        for (const f of list) if (f.info.type === 'one2many' && f.info.comodel) s.subs[f.name]!.columns = (await subColumns(f.info.comodel)) ?? []
        for (const f of list) if (f.info.type === 'many2many') { s.chips[f.name] = []; s.chipsOriginal[f.name] = [] }
        s.editing = true
      } else {
        await readRecord()
        await loadButtons()
      }
      if (mine !== sequence) return
      s.state = s.removed.length || s.notes.length ? 'partial' : 'success'
    } catch (error) {
      if (mine !== sequence) return
      const described = describeError(error)
      const missing = described.kind === 'missing' || described.kind === 'permission' || described.status === 400
      s.message = missing ? 'ไม่พบรายการนี้ หรือคุณไม่มีสิทธิ์เข้าถึงรายการนี้' : described.message
      s.state = missing ? 'permission-denied' : 'error'
    }
  }

  function startEdit() {
    s.values = JSON.parse(JSON.stringify(s.record)) as Record<string, unknown>
    for (const t of Object.values(s.subs)) for (const r of t.rows) { r.values = { ...r.original }; r.deleted = false }
    for (const [name, ids] of Object.entries(s.chipsOriginal)) s.chips[name] = (s.chips[name] ?? []).filter((c) => ids.includes(c.id))
    s.errors = {}
    s.saveError = ''
    s.conflict = false
    s.unsaved = []
    s.editing = true
  }

  function cancelEdit() {
    s.errors = {}
    s.saveError = ''
    if (s.id === null) return
    s.values = JSON.parse(JSON.stringify(s.record)) as Record<string, unknown>
    for (const t of Object.values(s.subs)) { t.rows = t.rows.filter((r) => r.id !== undefined); for (const r of t.rows) { r.values = { ...r.original }; r.deleted = false } }
    s.editing = false
  }

  function setValue(name: string, value: unknown) { s.values[name] = value }

  function addRow(name: string) {
    const t = s.subs[name]
    if (!t) return
    t.rows.push({ key: `n${++keySeed}`, values: {}, original: {}, deleted: false })
  }

  function removeRow(name: string, key: string) {
    const t = s.subs[name]
    const row = t?.rows.find((r) => r.key === key)
    if (!t || !row) return
    if (row.id === undefined) t.rows = t.rows.filter((r) => r.key !== key)
    else row.deleted = true
  }

  function addChip(name: string, chip: Chip) {
    const list = s.chips[name] ?? []
    if (!list.some((c) => c.id === chip.id)) s.chips[name] = [...list, chip]
  }
  function removeChip(name: string, id: number) { s.chips[name] = (s.chips[name] ?? []).filter((c) => c.id !== id) }

  const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

  /** What the edit changes, as the `values` of a create (everything entered) or a write (only what differs). */
  function payload(): Record<string, unknown> {
    const values: Record<string, unknown> = {}
    for (const f of s.fields) {
      if (invisibleField(f.name) || readonlyField(f.name)) continue
      if (f.info.type === 'one2many') {
        const t = s.subs[f.name]
        if (!t) continue
        const commands = lineCommands(t.rows, t.columns.filter((c) => !c.readonly).map((c) => c.name))
        if (commands.length) values[f.name] = commands as X2ManyCommand[]
      } else if (f.info.type === 'many2many') {
        const ids = (s.chips[f.name] ?? []).map((c) => c.id)
        if (!same([...ids].sort(), [...(s.chipsOriginal[f.name] ?? [])].sort())) values[f.name] = [{ op: 'set', ids }]
      } else {
        const v = s.values[f.name]
        if (s.id === null) {
          if (!isEmptyValue(v)) values[f.name] = v
        } else if (!same(v === '' ? null : v, s.record[f.name])) {
          values[f.name] = v === '' || v === undefined ? null : v
        }
      }
    }
    return values
  }

  /**
   * Read the record and the buttons again after a change that already went through. If the read fails the change is
   * not undone and not reported as failed: the person is told it was done and offered a new try (`reloadNow`).
   */
  async function refreshAfter(failedText: string) {
    s.reloadFailed = ''
    try {
      await readRecord()
      await loadButtons()
    } catch {
      s.reloadFailed = failedText
    }
  }

  /** The edited rows of a table, one entry per row: what was changed in it, or that it was added or removed. */
  function lineSummary(name: string, commands: X2ManyCommand[]): { label: string; text: string }[] {
    const table = s.subs[name]
    if (!table) return []
    const shown = (column: SubColumn, value: unknown) => {
      const label = column.many2one && typeof value === 'number' ? nameOf(column.many2one, value) : undefined
      return cell(value, column.info, { ...(label !== undefined ? { label } : {}) }, column.widget).text || '(ว่าง)'
    }
    const listed = (values: Record<string, unknown>) => table.columns.filter((c) => c.name in values).map((c) => `${c.label} = ${shown(c, values[c.name])}`).join(', ')
    const rowName = (id: number) => {
      const row = table.rows.find((r) => r.id === id)
      const first = table.columns[0]
      return row && first ? shown(first, row.original[first.name]) : `#${id}`
    }
    return commands.map((c) => {
      if (c.op === 'create') return { label: `${labelOfField(name)} · แถวใหม่`, text: listed(c.values) }
      if (c.op === 'delete') return { label: `${labelOfField(name)} · ${rowName(c.id)}`, text: 'ลบแถวนี้' }
      return { label: `${labelOfField(name)} · ${rowName(c.id)}`, text: listed(c.values) }
    })
  }

  /** What the edit changes, as label and shown text, for the person to read or copy after a conflict. */
  function unsavedSummary(): { label: string; text: string }[] {
    const out: { label: string; text: string }[] = []
    for (const [name, value] of Object.entries(payload())) {
      const info = s.info[name]
      if (!info) continue
      let text: string
      if (Array.isArray(value) && info.type === 'one2many') {
        out.push(...lineSummary(name, value as X2ManyCommand[]))
        continue
      } else if (Array.isArray(value)) {
        text = (s.chips[name] ?? []).map((c) => c.label).join(', ') || '(ว่าง)'
      } else {
        const label = info.type === 'many2one' && typeof value === 'number' && info.comodel ? nameOf(info.comodel, value) : undefined
        const scale = s.scales[name]
        text = cell(value, info, { ...(label !== undefined ? { label } : {}), ...(scale !== undefined ? { scale } : {}) }).text || '(ว่าง)'
      }
      out.push({ label: labelOfField(name), text })
    }
    return out
  }

  /** After a conflict: read the record as it is now. The entry is not applied; it stays listed in `unsaved`. */
  async function reloadAfterConflict() {
    s.conflict = false
    s.saveError = ''
    s.editing = false
    try {
      await readRecord()
      await loadButtons()
    } catch (error) {
      s.reloadFailed = `โหลดข้อมูลใหม่ไม่สำเร็จ: ${describeError(error).message}`
    }
  }

  function dismissUnsaved() { s.unsaved = [] }

  async function reloadNow() {
    s.reloadFailed = ''
    s.saveError = ''
    try {
      await readRecord()
      await loadButtons()
    } catch (error) {
      s.reloadFailed = `ยังโหลดข้อมูลใหม่ไม่สำเร็จ: ${describeError(error).message}`
    }
  }

  const hasRecord = () => Object.keys(s.record).length > 0

  /** Has the edit changed anything? */
  function dirty(): boolean {
    return Object.keys(payload()).length > 0
  }

  /** Message of a refused save, with the field named when the engine says a required one is missing. */
  function saveMessage(error: unknown): string {
    const described = describeError(error)
    const detail = described.detail ?? ''
    const missing = /Field '(.+)' is required/i.exec(detail)
    if (missing) return `กรอก «${missing[1]}» ก่อนบันทึก`
    return described.message
  }

  async function save(): Promise<boolean> {
    s.saving = true
    s.saveError = ''
    s.errors = {}
    try {
      const values = payload()
      if (s.id !== null && !Object.keys(values).length) {
        s.editing = false
        return true
      }
      if (s.id === null) {
        const made = await api.call<{ ids?: number[] }>(s.model, 'create', { values })
        const id = made.ids?.[0]
        if (typeof id !== 'number') throw new Error('no id')
        s.id = id
        toast.add({ title: 'สร้างรายการแล้ว', color: 'success', icon: 'i-lucide-check' })
      } else {
        await api.call(s.model, 'write', { ids: [s.id], values, ...(s.writeDate ? { check_write_date: { [s.id]: s.writeDate } } : {}) })
        toast.add({ title: 'บันทึกแล้ว', color: 'success', icon: 'i-lucide-check' })
      }
      s.editing = false
      await refreshAfter('บันทึกแล้ว แต่โหลดข้อมูลใหม่ไม่สำเร็จ')
      return true
    } catch (error) {
      s.saveError = saveMessage(error)
      if (statusOf(error) === 401) s.saveError = describeError(error).message
      if (statusOf(error) === 409 && s.id !== null) {
        // someone saved first: keep the entry on screen, list it, and let the person reload on purpose
        s.conflict = true
        s.unsaved = unsavedSummary()
      }
      return false
    } finally {
      s.saving = false
    }
  }

  async function remove(): Promise<boolean> {
    if (s.id === null) return false
    try {
      await api.call(s.model, 'unlink', { ids: [s.id] })
      toast.add({ title: 'ลบรายการแล้ว', color: 'success', icon: 'i-lucide-check' })
      return true
    } catch (error) {
      s.saveError = describeError(error).message
      return false
    }
  }

  /** Run a button on this record, then read the record and the buttons again. Returns what the engine answered. */
  async function press(button: ShownButton): Promise<{ ok: boolean; result?: unknown; message?: string }> {
    if (s.id === null) return { ok: false }
    s.running = button.name
    s.saveError = ''
    try {
      const body: Record<string, unknown> = { ids: [s.id], ...(button.action ? { action: button.action } : { method: button.method }) }
      const answer = await api.call<{ result?: unknown }>(s.model, 'button', body)
      toast.add({ title: `ทำรายการ «${button.label}» สำเร็จ`, color: 'success', icon: 'i-lucide-check' })
      await refreshAfter(`ทำรายการ «${button.label}» สำเร็จ แต่โหลดข้อมูลใหม่ไม่สำเร็จ`)
      return { ok: true, result: answer.result }
    } catch (error) {
      const message = describeError(error).message
      s.saveError = message
      return { ok: false, message }
    } finally {
      s.running = ''
    }
  }

  /** The text shown in the confirmation of a button, with `{field}` filled from the record. */
  function confirmFor(button: ShownButton): string | null {
    const show = (name: string, value: unknown) => {
      const info = s.info[name]
      if (!info) return String(value)
      const label = info.type === 'many2one' && typeof value === 'number' && info.comodel ? nameOf(info.comodel, value) : undefined
      const scale = s.scales[name]
      return cell(value, info, { ...(label !== undefined ? { label } : {}), ...(scale !== undefined ? { scale } : {}) }).text
    }
    return confirmText(button.confirm, button.label, s.record, show)
  }

  return Object.assign(s, {
    isNew, buttons, readonlyField, requiredField, invisibleField, labelOfField, nameOf, setLabel, load, startEdit, cancelEdit, save, remove,
    setValue, dirty, reloadNow, hasRecord, reloadAfterConflict, dismissUnsaved, press, confirmFor, addRow, removeRow, addChip, removeChip, loadButtons,
  })
}

export type RecordForm = ReturnType<typeof useRecordForm>
