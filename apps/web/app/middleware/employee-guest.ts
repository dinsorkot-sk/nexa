/** The sign-in page sends people who are already signed in to the app. */
export default defineNuxtRouteMiddleware(() => {
  const { isLoggedIn, hint } = useSession()
  if (import.meta.server) {
    if (hint.value) return navigateTo('/app')
    return
  }
  if (isLoggedIn.value) return navigateTo('/app')
  // a stale hint (the tab was closed, sessionStorage is gone): drop it so the server stops redirecting
  if (hint.value) hint.value = null
})
