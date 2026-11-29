import { toApiDate } from './dates'

/**
 * Pure helpers of the list screen: what a search field means for its type, how the typed values and the chosen filters
 * become one engine domain, and how a sort becomes `order`. Nothing here knows a model or a field by name.
 */
export type Term = string | readonly unknown[]
export type Domain = Term[]

export type SearchKind = 'text' | 'select' | 'many2one' | 'boolean' | 'number' | 'date'

/** How a field of this type is searched, or null when the screen cannot search it from a text box. */
export function searchKind(type: string): SearchKind | null {
  switch (type) {
    case 'char': case 'text': case 'html': return 'text'
    case 'selection': return 'select'
    case 'many2one': return 'many2one'
    case 'boolean': return 'boolean'
    case 'integer': case 'float': case 'monetary': return 'number'
    case 'date': return 'date'
    default: return null
  }
}

/** Types whose value is one comparable column. x2many, json, binary and reference have nothing to order by. */
export function orderableType(type: string): boolean {
  return !['one2many', 'many2many', 'json', 'binary', 'reference', 'html'].includes(type)
}

/**
 * Prefix-notation domain with every implicit AND written out, so domains can be joined safely.
 *
 *   normalizeDomain([['a','=',1],['b','=',2]]) -> ['&', ['a','=',1], ['b','=',2]]
 *   normalizeDomain(['|', ['a','=',1], ['b','=',2], ['c','=',3]]) -> ['&', '|', ['a','=',1], ['b','=',2], ['c','=',3]]
 *   normalizeDomain([]) -> []
 */
export function normalizeDomain(domain: readonly Term[]): Domain {
  const out: Domain = []
  let expected = 1
  for (const token of domain) {
    if (expected === 0) { out.unshift('&'); expected = 1 }
    if (Array.isArray(token)) expected -= 1
    else if (token === '&' || token === '|') expected += 1
    out.push(token as Term)
  }
  return out
}

/** `a AND b AND ...` of several domains (empty ones are skipped). */
export function andDomains(domains: readonly (readonly Term[])[]): Domain {
  const parts = domains.map(normalizeDomain).filter((d) => d.length)
  return [...Array<Term>(Math.max(0, parts.length - 1)).fill('&'), ...parts.flat()]
}

/** `a OR b OR ...` of several domains (empty ones are skipped). */
export function orDomains(domains: readonly (readonly Term[])[]): Domain {
  const parts = domains.map(normalizeDomain).filter((d) => d.length)
  return [...Array<Term>(Math.max(0, parts.length - 1)).fill('|'), ...parts.flat()]
}

export interface SearchFieldSpec { name: string; kind: SearchKind }
export interface SearchValues { [field: string]: string }
export interface SearchProblem { field: string; message: string }

/**
 * The domain of the typed search values. Empty boxes add nothing. A value that cannot be read for its type (letters in
 * a number, a date that is not YYYY-MM-DD) is reported in `problems` and leaves the domain unchanged for that box.
 *
 *   searchDomain([{ name: 'a', kind: 'text' }], { a: 'Buy' }) -> { domain: [['a','ilike','Buy']], problems: [] }
 *   searchDomain([{ name: 'n', kind: 'number' }], { n: '12.5' }) -> { domain: [['n','=',12.5]], problems: [] }
 *   searchDomain([{ name: 'd', kind: 'date' }], { d: '2026-03-05' }) -> { domain: [['d','=','2026-03-05']], problems: [] }
 *   searchDomain([{ name: 'b', kind: 'boolean' }], { b: 'yes' }) -> { domain: [['b','=',true]], problems: [] }
 *   searchDomain([{ name: 'p', kind: 'many2one' }], { p: 'Buy' }, { p: [3, 4] }) -> { domain: [['p','in',[3,4]]], problems: [] }
 */
export function searchDomain(
  fields: readonly SearchFieldSpec[], values: SearchValues, resolved: Readonly<Record<string, readonly number[]>> = {},
): { domain: Domain; problems: SearchProblem[] } {
  const terms: Domain = []
  const problems: SearchProblem[] = []
  for (const field of fields) {
    const raw = (values[field.name] ?? '').trim()
    if (!raw) continue
    switch (field.kind) {
      case 'text':
        terms.push([field.name, 'ilike', raw]); break
      case 'many2one':
        // the engine compares a many2one by id: the names typed are first turned into ids (see `resolved`)
        terms.push([field.name, 'in', [...(resolved[field.name] ?? [])]]); break
      case 'select':
        terms.push([field.name, '=', raw]); break
      case 'boolean':
        terms.push([field.name, '=', raw === 'yes']); break
      case 'number': {
        const n = Number(raw.replace(/,/g, ''))
        if (Number.isFinite(n)) terms.push([field.name, '=', n])
        else problems.push({ field: field.name, message: 'กรอกตัวเลขให้ถูกต้อง' })
        break
      }
      case 'date': {
        const day = toApiDate(raw)
        if (day) terms.push([field.name, '=', day])
        else problems.push({ field: field.name, message: 'กรอกวันที่เป็นปี-เดือน-วัน เช่น 2026-03-05' })
        break
      }
    }
  }
  return { domain: terms, problems }
}

export interface SortState { field: string; dir: 'asc' | 'desc' }

/** `order` for the API from the chosen sort (null: the engine's default order). `id` is added so pages never overlap. */
export function orderClause(sort: SortState | null): string | undefined {
  return sort ? `${sort.field} ${sort.dir}, id asc` : undefined
}

/** The next sort when a column header is pressed: ascending, then descending, then none. */
export function nextSort(current: SortState | null, field: string): SortState | null {
  if (!current || current.field !== field) return { field, dir: 'asc' }
  return current.dir === 'asc' ? { field, dir: 'desc' } : null
}
