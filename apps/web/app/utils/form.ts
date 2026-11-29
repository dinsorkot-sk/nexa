/**
 * Pure helpers of the form screen: attribute flags of a view node, the text of a confirmation, the commands that turn the
 * edited rows of a one2many table into a write, and the conversions of a datetime between the engine and an input.
 * Nothing here knows a model or a field by name.
 */
export type Attrs = Record<string, unknown> | undefined

/**
 * A yes/no attribute of a view node: `true`, `1`, `'1'`, `'true'`, `'yes'` are yes; `false`, `0`, `'0'`, `'false'`, `'no'`
 * are no; anything else (or nothing) is `undefined`, so a caller can fall back to the field's own metadata.
 *
 *   attrFlag({ readonly: '1' }, 'readonly')   -> true
 *   attrFlag({ invisible: 'false' }, 'invisible') -> false
 *   attrFlag({}, 'required')                  -> undefined
 */
export function attrFlag(attrs: Attrs, key: string): boolean | undefined {
  const v = attrs?.[key]
  if (v === true || v === 1 || v === '1' || v === 'true' || v === 'yes') return true
  if (v === false || v === 0 || v === '0' || v === 'false' || v === 'no') return false
  return undefined
}

/**
 * The text of the confirmation before a button runs. The view may give `confirm` with `{field}` placeholders filled from the
 * record; `confirm="none"` asks for no confirmation (returns null); without it a general question names the button.
 *
 *   confirmText('ลงบัญชี {x_name} ยอด {x_total}?', 'ลงบัญชี', { x_name: 'INV-1', x_total: 5 }, (n, v) => String(v)) -> 'ลงบัญชี INV-1 ยอด 5?'
 *   confirmText('none', 'ลงบัญชี', {}, String)   -> null
 *   confirmText(undefined, 'ลงบัญชี', {}, String) -> 'ทำรายการ «ลงบัญชี» กับรายการนี้?'
 *   confirmText('{missing}', 'x', {}, String)     -> '-'
 */
export function confirmText(
  template: string | undefined, label: string, record: Record<string, unknown>, show: (field: string, value: unknown) => string,
): string | null {
  if (template === 'none') return null
  if (!template || !template.trim()) return `ทำรายการ «${label}» กับรายการนี้?`
  return template.replace(/\{([a-z][a-z0-9_]*)\}/gi, (_m, name: string) => {
    const value = record[name]
    if (value === null || value === undefined || value === false) return '-'
    return show(name, value)
  })
}

/** One row of a one2many table being edited. `id` is set for a row that exists; `original` is what was loaded. */
export interface LineRow {
  key: string
  id?: number
  values: Record<string, unknown>
  original: Record<string, unknown>
  deleted: boolean
}

export type X2ManyCommand =
  | { op: 'create'; values: Record<string, unknown> }
  | { op: 'update'; id: number; values: Record<string, unknown> }
  | { op: 'delete'; id: number }

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * The write of a one2many table: a new row becomes `create` (with the values that are set), an existing row that changed
 * `update` (changed values only), a removed existing row `delete`; untouched rows and rows both added and removed give
 * nothing. `editable` limits the values to the columns the person may change.
 *
 *   lineCommands([{ key: 'n1', values: { a: 1, b: null }, original: {}, deleted: false }], ['a', 'b'])
 *     -> [{ op: 'create', values: { a: 1 } }]
 *   lineCommands([{ key: '5', id: 5, values: { a: 2 }, original: { a: 1 }, deleted: false }], ['a'])
 *     -> [{ op: 'update', id: 5, values: { a: 2 } }]
 *   lineCommands([{ key: '5', id: 5, values: { a: 1 }, original: { a: 1 }, deleted: true }], ['a']) -> [{ op: 'delete', id: 5 }]
 */
export function lineCommands(rows: readonly LineRow[], editable: readonly string[]): X2ManyCommand[] {
  const out: X2ManyCommand[] = []
  for (const row of rows) {
    if (row.id === undefined) {
      if (row.deleted) continue
      const values = Object.fromEntries(editable.flatMap((n) => (row.values[n] === null || row.values[n] === undefined || row.values[n] === '' ? [] : [[n, row.values[n]]])))
      if (Object.keys(values).length) out.push({ op: 'create', values })
    } else if (row.deleted) {
      out.push({ op: 'delete', id: row.id })
    } else {
      const values = Object.fromEntries(editable.flatMap((n) => (same(row.values[n], row.original[n]) ? [] : [[n, row.values[n] ?? null]])))
      if (Object.keys(values).length) out.push({ op: 'update', id: row.id, values })
    }
  }
  return out
}

/**
 * An engine datetime (ISO, UTC) for a `datetime-local` input, in Bangkok time, and back.
 *
 *   toInputDateTime('2026-03-10T05:30:00.000Z') -> '2026-03-10T12:30'
 *   fromInputDateTime('2026-03-10T12:30')       -> '2026-03-10T05:30:00.000Z'
 *   fromInputDateTime('')                        -> null
 */
export function toInputDateTime(value: unknown): string {
  const time = typeof value === 'string' ? new Date(value) : null
  if (!time || !Number.isFinite(time.getTime())) return ''
  return new Date(time.getTime() + 7 * 3600_000).toISOString().slice(0, 16)
}

export function fromInputDateTime(text: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text)) return null
  const time = new Date(`${text}:00+07:00`)
  return Number.isFinite(time.getTime()) ? time.toISOString() : null
}

/** A number typed in an input: `null` for empty or not a number. `numberOrNull('1,200.5') -> 1200.5`, `numberOrNull('x') -> null`. */
export function numberOrNull(text: unknown): number | null {
  if (typeof text === 'number') return Number.isFinite(text) ? text : null
  if (typeof text !== 'string' || !text.trim()) return null
  const n = Number(text.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** Is a value "nothing" for the purpose of a required field? `0` and `false` count as a value. */
export function isEmptyValue(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
}
