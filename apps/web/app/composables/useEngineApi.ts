import type { Me } from './useSession'

/** One entry of `GET ui/menus` (already filtered by the engine for this user). */
export interface MenuNode {
  xmlId: string
  name: string
  action?: string
  sequence: number
  children: MenuNode[]
}

/** `GET ui/action/:xmlId`. `context` is raw: use `splitContext` before sending any of it to the API. */
export interface ActionInfo {
  xmlId: string
  type: string
  name: string
  model?: string | null
  viewTypes?: string[] | null
  domain?: unknown[] | null
  context?: Record<string, unknown> | null
}

export interface ViewNode {
  tag: string
  attrs?: Record<string, unknown>
  children?: ViewNode[]
}

export interface FieldInfo {
  type: string
  string: string
  required: boolean
  readonly: boolean
  help?: string
  selection?: [string, string][]
  comodel?: string
  relatedOrComputed?: boolean
  /** `fields_get` calls the target model `relation` and adds `digits` ([precision, scale]) */
  relation?: string
  digits?: unknown
}

/** `GET ui/view/:model/:type`: the arch has the fields the user may not see already removed. */
export interface ViewInfo {
  xmlId: string | null
  model: string
  type: string
  arch: ViewNode
  fields: Record<string, FieldInfo>
}

export interface ButtonState {
  enabled: boolean
  reason?: 'guard' | 'access' | 'blocked' | 'error'
  message?: string
}

export interface ButtonInfo {
  name: string | null
  action: string | null
  method: string | null
  guard: string | null
  records?: Record<number, ButtonState>
}

export interface LoginInput {
  tenant: string
  login: string
  password: string
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: Record<string, unknown>
}

/**
 * The browser's door to the engine API for the employee app: adds the token, signs the person out when the server says
 * the session is over (401), and offers one typed method per endpoint the screens use. It knows no model, field or menu
 * names: those come from the metadata the engine serves. Errors are thrown as they are; `describeError` makes them Thai.
 */
export function useEngineApi() {
  const { session, set, setMe, clear } = useSession()

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {}
    if (session.value) headers.Authorization = `Bearer ${session.value.accessToken}`
    try {
      return await $fetch<T>(`/api/${path}`, { ...options, headers })
    } catch (error) {
      const status = (error as { statusCode?: number; status?: number }).statusCode ?? (error as { status?: number }).status
      if (status === 401 && session.value) clear()
      throw error
    }
  }

  async function login(input: LoginInput): Promise<Me> {
    const result = await $fetch<{ accessToken: string; expiresAt: string }>('/api/auth/login', { method: 'POST', body: { ...input } })
    set({ accessToken: result.accessToken, expiresAt: result.expiresAt, tenant: input.tenant, login: input.login, me: null })
    try {
      const me = await request<Me>('auth/me')
      setMe(me)
      return me
    } catch (error) {
      clear()
      throw error
    }
  }

  async function logout(): Promise<void> {
    try {
      if (session.value) await request<{ ok: boolean }>('auth/logout', { method: 'POST', body: {} })
    } finally {
      clear()
    }
  }

  const me = () => request<Me>('auth/me')
  const menus = async () => (await request<{ menus: MenuNode[] }>('ui/menus')).menus
  const action = (xmlId: string) => request<ActionInfo>(`ui/action/${encodeURIComponent(xmlId)}`)
  const view = (model: string, type: string) => request<ViewInfo>(`ui/view/${encodeURIComponent(model)}/${encodeURIComponent(type)}`)
  const buttons = (model: string, ids?: number[]) =>
    request<{ model: string; buttons: ButtonInfo[] }>(`ui/buttons/${encodeURIComponent(model)}`, { method: 'POST', body: ids?.length ? { ids } : {} })
  /** `POST model/:model/:method` with the request body of that method (search_read, read, create, write, name_search, fields_get, button ...). */
  const call = <T>(model: string, method: string, body: Record<string, unknown> = {}) =>
    request<T>(`model/${encodeURIComponent(model)}/${method}`, { method: 'POST', body })

  return { request, login, logout, me, menus, action, view, buttons, call }
}
