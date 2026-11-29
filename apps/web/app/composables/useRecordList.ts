import type { Domain } from '../utils/list-query'

export interface PageRequest {
  model: string
  fields: string[]
  domain: Domain
  context: Record<string, unknown>
  order?: string
  offset: number
  limit: number
}

/** How many records a typed name is looked up to when searching a many2one column. */
export const NAME_LOOKUP_LIMIT = 200

export interface Row { id: number; [field: string]: unknown }
export interface PageResult { records: Row[]; length: number }

/** Result of asking the engine whether it can sort or filter on something: `true`, or the reason it cannot. */
export type Probe = true | string

function statusOf(error: unknown): number | undefined {
  const e = error as { statusCode?: number; status?: number }
  return e?.statusCode ?? e?.status
}

/**
 * Reads records for a list: one page with `search_read`, the shown names of many2one values (one batch per target
 * model), and probes that tell, from the engine itself, which fields can be sorted or filtered on. The engine answers
 * 400 for a field that holds no value of its own (computed and not stored): that is the only answer taken as "no".
 * Rights (403) and failures are not taken as "no" about the field: they are reported where they happen.
 * It knows no model or field names.
 */
export function useRecordList() {
  const api = useEngineApi()
  const probes = useState<Record<string, Probe>>('nexa-app-probes', () => ({}))

  function body(request: PageRequest): Record<string, unknown> {
    return {
      domain: request.domain,
      fields: ['id', ...request.fields.filter((f) => f !== 'id')],
      offset: request.offset,
      limit: request.limit,
      ...(request.order ? { order: request.order } : {}),
      ...(Object.keys(request.context).length ? { context: request.context } : {}),
    }
  }

  async function fetchPage(request: PageRequest): Promise<PageResult> {
    const result = await api.call<{ records?: Row[]; length?: number }>(request.model, 'search_read', body(request))
    const records = result.records ?? []
    return { records, length: typeof result.length === 'number' ? result.length : records.length }
  }

  /**
   * Can the engine run this query? Asked once per `key` and session with a one-row read. `true`, or the reason (Thai)
   * when the engine says the field cannot be used that way.
   */
  async function probe(key: string, request: Omit<PageRequest, 'fields' | 'offset' | 'limit'>, reason: string): Promise<Probe> {
    const cached = probes.value[key]
    if (cached !== undefined) return cached
    let answer: Probe = true
    try {
      await fetchPage({ ...request, fields: [], offset: 0, limit: 1 })
    } catch (error) {
      if (statusOf(error) === 400 || statusOf(error) === 422) answer = reason
    }
    probes.value = { ...probes.value, [key]: answer }
    return answer
  }

  /**
   * The shown names of many2one values: `{ field: { id: name } }`. `failed` lists the fields whose target model refused
   * the lookup (the cells then show the number), so the screen can say it is partial instead of failing.
   */
  async function labelsFor(rows: readonly Row[], many2one: readonly { field: string; comodel: string }[]): Promise<{ labels: Record<string, Record<number, string>>; failed: string[] }> {
    const labels: Record<string, Record<number, string>> = {}
    const failed: string[] = []
    const byModel = new Map<string, Set<number>>()
    for (const { field, comodel } of many2one) {
      const ids = byModel.get(comodel) ?? new Set<number>()
      for (const row of rows) { const v = row[field]; if (typeof v === 'number') ids.add(v) }
      byModel.set(comodel, ids)
    }
    const names = new Map<string, Record<number, string> | null>()
    await Promise.all([...byModel].map(async ([comodel, ids]) => {
      if (!ids.size) { names.set(comodel, {}); return }
      try {
        const result = await api.call<{ records?: { id: number; display_name?: string }[] }>(comodel, 'read', { ids: [...ids], fields: ['display_name'] })
        names.set(comodel, Object.fromEntries((result.records ?? []).map((r) => [r.id, String(r.display_name ?? r.id)])))
      } catch {
        names.set(comodel, null)
      }
    }))
    for (const { field, comodel } of many2one) {
      const found = names.get(comodel)
      if (found) labels[field] = found
      else failed.push(field)
    }
    return { labels, failed }
  }

  /**
   * Ids of the records of a model whose name contains `text`, through the caller's rights. At most `NAME_LOOKUP_LIMIT`
   * are looked up: `truncated` is true when the limit was reached, so a search on them may miss records.
   */
  async function namedIds(model: string, text: string): Promise<{ ids: number[]; truncated: boolean }> {
    const result = await api.call<{ records?: { id: number }[] }>(model, 'name_search', { name: text, limit: NAME_LOOKUP_LIMIT })
    const ids = (result.records ?? []).map((r) => r.id)
    return { ids, truncated: ids.length >= NAME_LOOKUP_LIMIT }
  }

  return { fetchPage, probe, labelsFor, namedIds }
}
