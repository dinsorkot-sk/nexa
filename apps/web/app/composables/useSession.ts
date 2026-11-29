import { computed } from 'vue'

/** What `GET auth/me` returns: display help only, every right is enforced by the engine on each call. */
export interface Me {
  uid: number
  name: string
  groups: string[]
  companyId: number | null
  companyIds: number[]
}

export interface AppSession {
  accessToken: string
  expiresAt: string
  tenant: string
  login: string
  me: Me | null
}

const STORAGE_KEY = 'nexa-app-session'

/**
 * The employee session. The token is kept in memory and in `sessionStorage` (it survives a reload of the tab and ends
 * when the tab closes or the person signs out). It is read only in the browser; on the server there is no session.
 */
export function useSession() {
  const session = useState<AppSession | null>('nexa-app-session', () => null)
  const restored = useState<boolean>('nexa-app-session-restored', () => false)
  // a plain hint cookie (no token in it) so the server can send a person without a session to the sign-in page
  // instead of rendering a page the browser then replaces
  const hint = useCookie<string | null>('nexa-app-hint', { sameSite: 'lax', default: () => null })

  function restore(): void {
    if (!import.meta.client || restored.value) return
    restored.value = true
    if (session.value) return
    try {
      const text = window.sessionStorage.getItem(STORAGE_KEY)
      if (!text) return
      const parsed = JSON.parse(text) as Partial<AppSession>
      if (typeof parsed.accessToken === 'string' && typeof parsed.expiresAt === 'string' && Date.parse(parsed.expiresAt) > Date.now()) {
        session.value = { accessToken: parsed.accessToken, expiresAt: parsed.expiresAt, tenant: String(parsed.tenant ?? ''), login: String(parsed.login ?? ''), me: parsed.me ?? null }
      } else {
        window.sessionStorage.removeItem(STORAGE_KEY)
      }
    } catch {
      window.sessionStorage.removeItem(STORAGE_KEY)
    }
  }

  function persist(): void {
    if (!import.meta.client) return
    if (session.value) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session.value))
    else window.sessionStorage.removeItem(STORAGE_KEY)
  }

  function set(next: AppSession | null): void {
    session.value = next
    hint.value = next ? '1' : null
    persist()
  }

  function setMe(me: Me): void {
    if (!session.value) return
    session.value = { ...session.value, me }
    persist()
  }

  function clear(): void {
    set(null)
  }

  const isLoggedIn = computed(() => {
    restore()
    return !!session.value && Date.parse(session.value.expiresAt) > Date.now()
  })

  return { session, isLoggedIn, hint, restore, set, setMe, clear }
}
