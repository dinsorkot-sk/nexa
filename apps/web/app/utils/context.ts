/**
 * An action's context mixes two things. The API accepts only `lang`, `activeTest` and `defaults` (anything else is a 400),
 * while `nx_*` keys are hints for this screen (which page, which flow). Split them, drop everything else.
 *
 *   splitContext({ defaults: { x_a: 1 }, nx_page: 'p', company_id: 3 })
 *     -> { api: { defaults: { x_a: 1 } }, hints: { nx_page: 'p' }, dropped: ['company_id'] }
 *   splitContext(null) -> { api: {}, hints: {}, dropped: [] }
 */
export interface SplitContext {
  api: { lang?: string; activeTest?: boolean; defaults?: Record<string, unknown> }
  hints: Record<string, unknown>
  dropped: string[]
}

export function splitContext(raw: unknown): SplitContext {
  const out: SplitContext = { api: {}, hints: {}, dropped: [] }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === 'lang' && typeof value === 'string') out.api.lang = value
    else if (key === 'activeTest' && typeof value === 'boolean') out.api.activeTest = value
    else if (key === 'defaults' && value && typeof value === 'object' && !Array.isArray(value)) out.api.defaults = { ...(value as Record<string, unknown>) }
    else if (/^nx_[a-z0-9_]{1,40}$/.test(key)) out.hints[key] = value
    else out.dropped.push(key)
  }
  return out
}
