/**
 * Pages of the employee app need a session. The token lives in the browser (sessionStorage), so the real check runs there.
 * The server only looks at the hint cookie: without it the person is sent to the sign-in page before anything is rendered.
 */
export default defineNuxtRouteMiddleware((to) => {
  const { isLoggedIn, hint } = useSession()
  if (import.meta.server) {
    if (!hint.value) return navigateTo({ path: '/login', query: { next: to.fullPath } })
    return
  }
  if (!isLoggedIn.value) return navigateTo({ path: '/login', query: { next: to.fullPath } })
})
