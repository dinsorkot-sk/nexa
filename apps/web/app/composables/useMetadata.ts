import type { ActionInfo, FieldInfo, MenuNode, ViewInfo, ViewNode } from './useEngineApi'
import { splitContext, type SplitContext } from '../utils/context'

/** An action ready for a screen: where it points and its context already split into API context and screen hints. */
export interface ResolvedAction {
  info: ActionInfo
  model: string | null
  viewTypes: string[]
  domain: unknown[]
  context: SplitContext
}

/** A view after the ACL filter: what was taken out is listed so a screen can say the page is partial. */
export interface FilteredView {
  view: ViewInfo
  removed: { field: string; comodel: string }[]
}

const RELATIONAL = new Set(['many2one', 'one2many', 'many2many'])

function statusOf(error: unknown): number | undefined {
  const e = error as { statusCode?: number; status?: number }
  return e?.statusCode ?? e?.status
}

/** Copy of an arch without the `field` nodes named in `drop` (a node left without children keeps its tag). */
export function withoutFields(node: ViewNode, drop: ReadonlySet<string>): ViewNode | null {
  if (node.tag === 'field' && typeof node.attrs?.name === 'string' && drop.has(node.attrs.name)) return null
  const out: ViewNode = { tag: node.tag, ...(node.attrs ? { attrs: node.attrs } : {}) }
  const children = (node.children ?? []).map((c) => withoutFields(c, drop)).filter((c): c is ViewNode => c !== null)
  if (children.length) out.children = children
  return out
}

/**
 * Metadata the screens read from the engine, cached for the session: the menu tree, actions, views and `fields_get`,
 * plus the ACL filter that stands in until the engine drops, by itself, relational fields whose target model the user
 * may not read (plan 03, 2.3). It knows no model, field or menu names.
 */
export function useMetadata() {
  const api = useEngineApi()
  const menuCache = useState<MenuNode[] | null>('nexa-app-menus', () => null)
  const actions = useState<Record<string, ResolvedAction>>('nexa-app-actions', () => ({}))
  const views = useState<Record<string, FilteredView>>('nexa-app-views', () => ({}))
  const fieldMaps = useState<Record<string, Record<string, FieldInfo> | false>>('nexa-app-fields', () => ({}))

  async function loadMenus(force = false): Promise<MenuNode[]> {
    if (menuCache.value && !force) return menuCache.value
    menuCache.value = await api.menus()
    return menuCache.value
  }

  async function resolveAction(xmlId: string): Promise<ResolvedAction> {
    const cached = actions.value[xmlId]
    if (cached) return cached
    const info = await api.action(xmlId)
    const resolved: ResolvedAction = {
      info,
      model: info.model ?? null,
      viewTypes: info.viewTypes?.length ? info.viewTypes : ['list', 'form'],
      domain: Array.isArray(info.domain) ? info.domain : [],
      context: splitContext(info.context),
    }
    actions.value = { ...actions.value, [xmlId]: resolved }
    return resolved
  }

  /**
   * `fields_get` of a model, or `false` when the user may not read it (403). Cached, so a screen asks once per model
   * and session. Any other failure is thrown: it is not an answer about rights.
   */
  async function fieldsOf(model: string): Promise<Record<string, FieldInfo> | false> {
    const cached = fieldMaps.value[model]
    if (cached !== undefined) return cached
    let result: Record<string, FieldInfo> | false
    try {
      const body = await api.call<{ fields?: Record<string, FieldInfo>; result?: Record<string, FieldInfo> }>(model, 'fields_get', {})
      result = body.fields ?? body.result ?? {}
    } catch (error) {
      if (statusOf(error) !== 403) throw error
      result = false
    }
    fieldMaps.value = { ...fieldMaps.value, [model]: result }
    return result
  }

  const canRead = async (model: string) => (await fieldsOf(model)) !== false

  /** The view of a model and type with relational fields of unreadable models taken out (and listed in `removed`). */
  async function loadView(model: string, type: string): Promise<FilteredView> {
    const key = `${model}/${type}`
    const cached = views.value[key]
    if (cached) return cached
    const raw = await api.view(model, type)
    const drop = new Set<string>()
    const removed: FilteredView['removed'] = []
    for (const [name, info] of Object.entries(raw.fields)) {
      if (!RELATIONAL.has(info.type) || !info.comodel) continue
      if (!(await canRead(info.comodel))) { drop.add(name); removed.push({ field: name, comodel: info.comodel }) }
    }
    const fields = Object.fromEntries(Object.entries(raw.fields).filter(([name]) => !drop.has(name)))
    const arch = drop.size ? (withoutFields(raw.arch, drop) ?? { tag: raw.arch.tag }) : raw.arch
    const filtered: FilteredView = { view: { ...raw, arch, fields }, removed }
    views.value = { ...views.value, [key]: filtered }
    return filtered
  }

  /** The field names of an arch, in order, without repeats: what a screen asks `read`/`search_read` for. */
  function archFieldNames(arch: ViewNode): string[] {
    const names: string[] = []
    const walk = (n: ViewNode) => {
      if (n.tag === 'field' && typeof n.attrs?.name === 'string' && !names.includes(n.attrs.name)) names.push(n.attrs.name)
      n.children?.forEach(walk)
    }
    walk(arch)
    return names
  }

  /** Forget everything cached (on sign-out, or when the menus may have changed). */
  function reset(): void {
    menuCache.value = null
    actions.value = {}
    views.value = {}
    fieldMaps.value = {}
  }

  return { loadMenus, resolveAction, loadView, fieldsOf, canRead, archFieldNames, reset }
}
