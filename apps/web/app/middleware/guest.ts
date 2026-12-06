export default defineNuxtRouteMiddleware(() => {
  const auth = useAuthStore();
  if (auth.isAuthenticated.value) {
    return navigateTo('/app');
  }
});
