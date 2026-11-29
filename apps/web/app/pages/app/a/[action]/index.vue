<script setup lang="ts">
import { describeError } from '../../../../utils/errors-th'
import { cell as cellOf, scaleOf, type Cell } from '../../../../utils/cells'
import {
  andDomains, nextSort, orDomains, orderableType, orderClause, searchDomain, searchKind,
  type Domain, type SearchFieldSpec, type SearchProblem, type SortState,
} from '../../../../utils/list-query'
import type { FieldInfo, ViewNode } from '../../../../composables/useEngineApi'
import type { ResolvedAction } from '../../../../composables/useMetadata'
import { NAME_LOOKUP_LIMIT, type Row } from '../../../../composables/useRecordList'
import type { NxColumn, NxRowButton } from '../../../../components/nx/NxList.vue'
import type { NxFilter, NxSearchField } from '../../../../components/nx/NxSearch.vue'

defineOptions({ name: 'EmployeeActionPage' })
definePageMeta({ layout: 'app', middleware: 'employee-auth' })

/**
 * The list of an action: columns, search boxes and ready-made filters all come from the views the engine serves for the
 * model (`ui/view` list and search), the rows from `search_read` with exactly the columns asked for. No model, field or
 * menu is named here. Rights are the engine's; what the user may not read is dropped (see useMetadata) and said so.
 */
interface ScreenColumn extends NxColumn { type: string; widget?: unknown; many2one?: string }

const route = useRoute()
const metadata = useMetadata()
const records = useRecordList()

const actionKey = computed(() => String(route.params.action ?? ''))
const pageState = ref<'loading' | 'success' | 'partial' | 'error' | 'permission-denied'>('loading')
const pageMessage = ref('')
const action = ref<ResolvedAction | null>(null)
const fieldInfo = ref<Record<string, FieldInfo>>({})
const scales = ref<Record<string, number>>({})
const columns = ref<ScreenColumn[]>([])
const searchFields = ref<NxSearchField[]>([])
const filters = ref<(NxFilter & { domain: Domain })[]>([])
const rowButtons = ref<NxRowButton[]>([])
const removed = ref<string[]>([])
const notes = ref<string[]>([])

const values = ref<Record<string, string>>({})
const activeFilters = ref<string[]>([])
const applied = ref<{ values: Record<string, string>; filters: string[]; boxes: Domain }>({ values: {}, filters: [], boxes: [] })
const problems = ref<SearchProblem[]>([])
const lookupNotice = ref('')
const sort = ref<SortState | null>(null)
const page = ref(1)
const pageSize = ref(20)

const dataState = ref<'loading' | 'empty' | 'error' | 'success'>('loading')
const dataMessage = ref('')
const busy = ref(false)
const rows = ref<Row[]>([])
const total = ref(0)
const labels = ref<Record<string, Record<number, string>>>({})
const labelFailed = ref<string[]>([])
let sequence = 0

const statusOf = (error: unknown) => (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status

const nodes = (node: ViewNode, tag: string): ViewNode[] => [
  ...(node.tag === tag ? [node] : []),
  ...(node.children ?? []).flatMap((child) => nodes(child, tag)),
]
const attr = (node: ViewNode, key: string) => (typeof node.attrs?.[key] === 'string' ? (node.attrs[key] as string) : undefined)

const NOT_STORED = 'ฟิลด์นี้ไม่ได้เก็บค่าไว้ จึงเรียงหรือค้นหาไม่ได้'
const FILTER_NOT_USABLE = 'ตัวกรองนี้ใช้ไม่ได้ เพราะอ้างฟิลด์ที่ไม่ได้เก็บค่าไว้'
const SORT_REFUSED = 'เรียงตามคอลัมน์นั้นไม่ได้ จึงแสดงตามลำดับปกติ'

function trialDomain(name: string, kind: SearchFieldSpec['kind']): Domain {
  switch (kind) {
    case 'number': return [[name, '=', 0]]
    case 'date': return [[name, '=', '2000-01-01']]
    case 'boolean': return [[name, '=', true]]
    case 'select': return [[name, '=', '']]
    default: return [[name, 'ilike', 'a']]
  }
}

async function loadScreen() {
  pageState.value = 'loading'
  pageMessage.value = ''
  action.value = null
  columns.value = []
  searchFields.value = []
  filters.value = []
  rowButtons.value = []
  removed.value = []
  notes.value = []
  values.value = {}
  activeFilters.value = []
  applied.value = { values: {}, filters: [], boxes: [] }
  problems.value = []
  lookupNotice.value = ''
  sort.value = null
  page.value = 1
  rows.value = []
  total.value = 0
  labelFailed.value = []
  dataState.value = 'loading'
  try {
    const resolved = await metadata.resolveAction(actionKey.value)
    if (!resolved.model || !resolved.viewTypes.includes('list')) {
      pageMessage.value = 'เมนูนี้ไม่ได้เปิดเป็นหน้ารายการ'
      pageState.value = 'error'
      return
    }
    const model = resolved.model
    const apiContext = resolved.context.api as Record<string, unknown>
    const [{ view, removed: droppedList }, got] = await Promise.all([metadata.loadView(model, 'list'), metadata.fieldsOf(model)])
    if (got === false) {
      pageMessage.value = 'ไม่พบหน้านี้ หรือคุณไม่มีสิทธิ์เข้าถึงหน้านี้'
      pageState.value = 'permission-denied'
      return
    }
    fieldInfo.value = { ...got, ...view.fields }
    scales.value = Object.fromEntries(Object.entries(got).flatMap(([name, f]) => {
      const s = scaleOf(f.digits)
      return s === undefined ? [] : [[name, s]]
    }))
    const dropped = new Set(droppedList.map((r) => r.field))

    // the search view is optional: without one the list is still shown
    let searchView: Awaited<ReturnType<typeof metadata.loadView>> | null = null
    try {
      searchView = await metadata.loadView(model, 'search')
    } catch (error) {
      if (![400, 404].includes(statusOf(error) ?? 0)) notes.value.push('ส่วนค้นหาโหลดไม่ได้ ใช้ได้เฉพาะรายการ')
    }
    for (const r of searchView?.removed ?? []) dropped.add(r.field)
    removed.value = [...dropped]

    // columns: the list view's fields in order, nothing named here
    const seen = new Set<string>()
    const cols: ScreenColumn[] = []
    for (const node of nodes(view.arch, 'field')) {
      const name = attr(node, 'name')
      const info = name ? view.fields[name] : undefined
      if (!name || !info || seen.has(name)) continue
      seen.add(name)
      const orderable = orderableType(info.type)
      cols.push({
        name, type: info.type, label: attr(node, 'string') ?? info.string, widget: node.attrs?.widget,
        sortable: orderable, ...(orderable ? {} : { reason: 'ฟิลด์ชนิดนี้เรียงลำดับไม่ได้' }),
        ...(info.type === 'many2one' && info.comodel ? { many2one: info.comodel } : {}),
      })
    }
    rowButtons.value = nodes(view.arch, 'button').flatMap((n) => {
      const name = attr(n, 'name')
      return name ? [{ name, label: attr(n, 'string') ?? name }] : []
    })

    // ask the engine about computed columns, search boxes and filters in one go
    const jobs: Promise<void>[] = []
    for (const col of cols) {
      if (col.sortable && view.fields[col.name]?.relatedOrComputed) {
        jobs.push(records.probe(`${model}/order/${col.name}`, { model, domain: [], context: apiContext, order: `${col.name} asc` }, NOT_STORED).then((p) => {
          if (p !== true) { col.sortable = false; col.reason = p }
        }))
      }
    }
    const boxes: NxSearchField[] = []
    for (const node of searchView ? nodes(searchView.view.arch, 'field') : []) {
      const name = attr(node, 'name')
      const info = name ? searchView!.view.fields[name] : undefined
      const kind = info ? searchKind(info.type) : null
      if (!name || !info || !kind || boxes.some((b) => b.name === name)) continue
      const box: NxSearchField = {
        name, kind, label: attr(node, 'string') ?? info.string,
        ...(kind === 'select' ? { options: (info.selection ?? []).map(([value, label]) => ({ value, label })) } : {}),
        ...(kind === 'many2one' && info.comodel ? { comodel: info.comodel } : {}),
      }
      boxes.push(box)
      if (info.relatedOrComputed) {
        jobs.push(records.probe(`${model}/search/${name}`, { model, domain: trialDomain(name, kind), context: apiContext }, NOT_STORED).then((p) => {
          if (p !== true) box.reason = p
        }))
      }
    }
    const readyFilters: (NxFilter & { domain: Domain })[] = []
    for (const node of searchView ? nodes(searchView.view.arch, 'filter') : []) {
      const name = attr(node, 'name')
      const domain = node.attrs?.domain
      if (!name || !Array.isArray(domain) || readyFilters.some((f) => f.name === name)) continue
      const filter: NxFilter & { domain: Domain } = { name, label: attr(node, 'string') ?? name, domain: domain as Domain }
      readyFilters.push(filter)
      jobs.push(records.probe(`${model}/filter/${name}/${JSON.stringify(domain)}`, { model, domain: andDomains([resolved.domain as Domain, domain as Domain]), context: apiContext }, FILTER_NOT_USABLE).then((p) => {
        if (p !== true) filter.reason = p
      }))
    }
    await Promise.all(jobs)
    columns.value = cols
    searchFields.value = boxes
    filters.value = readyFilters
    action.value = resolved
    if (!cols.length) {
      pageMessage.value = 'หน้ารายการนี้ยังไม่มีคอลัมน์ที่แสดงได้'
      pageState.value = 'error'
      return
    }
    pageState.value = 'success'
    await loadRows()
  } catch (error) {
    const described = describeError(error)
    const cannotOpen = described.kind === 'permission' || described.kind === 'missing' || described.status === 400
    pageMessage.value = cannotOpen ? 'ไม่พบหน้านี้ หรือคุณไม่มีสิทธิ์เข้าถึงหน้านี้' : described.message
    pageState.value = cannotOpen ? 'permission-denied' : 'error'
  }
}

const usableBoxes = () => searchFields.value.filter((f) => !f.reason).map((f) => ({ name: f.name, kind: f.kind }))

function currentDomain(): Domain {
  const chosen = filters.value.filter((f) => applied.value.filters.includes(f.name) && !f.reason).map((f) => f.domain)
  return andDomains([action.value!.domain as Domain, applied.value.boxes, orDomains(chosen)])
}

async function loadRows() {
  const a = action.value
  if (!a?.model) return
  const mine = ++sequence
  if (!rows.value.length) dataState.value = 'loading'
  busy.value = true
  try {
    const request = {
      model: a.model, fields: columns.value.map((c) => c.name), domain: currentDomain(), context: a.context.api as Record<string, unknown>,
      order: orderClause(sort.value), offset: (page.value - 1) * pageSize.value, limit: pageSize.value,
    }
    let result
    try {
      result = await records.fetchPage(request)
    } catch (error) {
      // the engine refuses an order on a column it cannot sort: turn the sort off for that column and say why
      if (sort.value && [400, 422].includes(statusOf(error) ?? 0)) {
        const col = columns.value.find((c) => c.name === sort.value!.field)
        if (col) { col.sortable = false; col.reason = NOT_STORED }
        sort.value = null
        if (!notes.value.includes(SORT_REFUSED)) notes.value = [...notes.value, SORT_REFUSED]
        result = await records.fetchPage({ ...request, order: undefined })
      } else {
        throw error
      }
    }
    if (mine !== sequence) return
    const lookup = await records.labelsFor(result.records, columns.value.flatMap((c) => (c.many2one ? [{ field: c.name, comodel: c.many2one }] : [])))
    if (mine !== sequence) return
    rows.value = result.records
    total.value = result.length
    labels.value = lookup.labels
    labelFailed.value = lookup.failed
    dataState.value = result.records.length ? 'success' : 'empty'
    if (!result.records.length && page.value > 1 && result.length > 0) {
      page.value = 1
      await loadRows()
    }
  } catch (error) {
    if (mine !== sequence) return
    rows.value = []
    total.value = 0
    dataMessage.value = [400, 422].includes(statusOf(error) ?? 0)
      ? 'เงื่อนไขที่เลือกใช้ไม่ได้กับรายการนี้ ลองล้างเงื่อนไขแล้วค้นหาใหม่'
      : describeError(error).message
    dataState.value = 'error'
  } finally {
    if (mine === sequence) busy.value = false
  }
}

async function runSearch() {
  // a many2one box holds a name: look the ids up in the target model first (its own rights apply)
  const resolved: Record<string, number[]> = {}
  const truncated: string[] = []
  try {
    await Promise.all(searchFields.value.filter((f) => f.kind === 'many2one' && f.comodel && !f.reason && values.value[f.name]?.trim()).map(async (f) => {
      const found = await records.namedIds(f.comodel!, values.value[f.name]!.trim())
      resolved[f.name] = found.ids
      if (found.truncated) truncated.push(f.label)
    }))
  } catch (error) {
    dataMessage.value = describeError(error).message
    dataState.value = 'error'
    return
  }
  const checked = searchDomain(usableBoxes(), values.value, resolved)
  problems.value = checked.problems
  lookupNotice.value = truncated.length
    ? `ค้นชื่อในช่อง ${truncated.join(', ')} พบตั้งแต่ ${NAME_LOOKUP_LIMIT} รายการขึ้นไป ผลอาจไม่ครบ ลองพิมพ์ชื่อให้เจาะจงขึ้น`
    : ''
  if (checked.problems.length) return
  applied.value = { values: { ...values.value }, filters: [...activeFilters.value], boxes: checked.domain }
  page.value = 1
  void loadRows()
}
function applyFilters(names: string[]) {
  activeFilters.value = names
  applied.value = { ...applied.value, filters: [...names] }
  page.value = 1
  void loadRows()
}
function clearSearch() {
  values.value = {}
  activeFilters.value = []
  problems.value = []
  lookupNotice.value = ''
  applied.value = { values: {}, filters: [], boxes: [] }
  page.value = 1
  void loadRows()
}
function onSort(field: string) {
  sort.value = nextSort(sort.value, field)
  page.value = 1
  void loadRows()
}
function onPage(next: number) {
  page.value = next
  void loadRows()
}
function onPageSize(size: number) {
  pageSize.value = size
  page.value = 1
  void loadRows()
}

function cellFor(row: { id: number }, column: NxColumn): Cell {
  const col = column as ScreenColumn
  const info = fieldInfo.value[col.name] ?? { type: col.type }
  const value = (row as Row)[col.name]
  const label = typeof value === 'number' ? labels.value[col.name]?.[value] : undefined
  const scale = scales.value[col.name]
  return cellOf(value, info, { ...(label !== undefined ? { label } : {}), ...(scale !== undefined ? { scale } : {}) }, col.widget)
}

const canOpenForm = computed(() => !!action.value?.viewTypes.includes('form'))
const rowLink = (row: { id: number }) => `/app/a/${encodeURIComponent(actionKey.value)}/${row.id}`
const searching = computed(() => applied.value.filters.length > 0 || Object.values(applied.value.values).some((v) => v.trim()))
const partialMessage = computed(() => {
  const parts: string[] = []
  if (removed.value.length) parts.push(`ซ่อน ${removed.value.length} ช่องที่คุณไม่มีสิทธิ์อ่านข้อมูลปลายทาง`)
  if (labelFailed.value.length) parts.push(`ชื่อของ ${labelFailed.value.length} ช่องแสดงเป็นเลขอ้างอิง เพราะอ่านชื่อไม่ได้`)
  return parts.join(' · ')
})
const shownState = computed(() => (pageState.value === 'success' && partialMessage.value ? 'partial' : pageState.value))

watch(actionKey, loadScreen, { immediate: true })
</script>

<template>
  <section class="space-y-4">
    <NxState
      :state="shownState"
      :message="shownState === 'partial' ? partialMessage : pageMessage || undefined"
      @retry="loadScreen"
    >
      <template v-if="action">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h1 class="text-xl font-semibold text-highlighted">
            {{ action.info.name }}
          </h1>
          <div class="flex items-center gap-2">
            <UButton v-if="canOpenForm" :to="`/app/a/${encodeURIComponent(actionKey)}/new`" size="sm" icon="i-lucide-plus" label="สร้างใหม่" />
            <UButton color="neutral" variant="outline" size="sm" icon="i-lucide-refresh-cw" label="รีเฟรช" :loading="busy" @click="loadRows" />
          </div>
        </div>
        <UAlert v-for="note in notes" :key="note" color="neutral" variant="subtle" icon="i-lucide-info" :title="note" />
        <NxSearch
          v-if="searchFields.length || filters.length"
          v-model:values="values"
          :fields="searchFields"
          :filters="filters"
          :active="activeFilters"
          :problems="problems"
          @update:active="applyFilters"
          @search="runSearch"
          @clear="clearSearch"
        />
        <UAlert v-if="lookupNotice" color="warning" variant="subtle" icon="i-lucide-triangle-alert" :title="lookupNotice" />
        <UProgress v-if="busy && dataState !== 'loading'" animation="carousel" aria-label="กำลังโหลด" />
        <NxState
          :state="dataState"
          :title="dataState === 'empty' && searching ? 'ไม่พบรายการที่ตรงกับเงื่อนไข' : undefined"
          :message="dataState === 'error' ? dataMessage : dataState === 'empty' && searching ? 'ลองเปลี่ยนคำค้นหรือล้างเงื่อนไข' : undefined"
          @retry="loadRows"
        >
          <NxList :columns="columns" :rows="rows" :cell-of="cellFor" :sort="sort" :buttons="rowButtons" :caption="action.info.name" :row-link="canOpenForm ? rowLink : undefined" @sort="onSort" />
          <NxPager :page="page" :page-size="pageSize" :total="total" @update:page="onPage" @update:page-size="onPageSize" />
        </NxState>
      </template>
    </NxState>
  </section>
</template>
