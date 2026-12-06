export default defineNuxtRouteMiddleware(async () => {
  const auth = useAuthStore();

  if (auth.isAuthenticated.value && !auth.me.value) {
    try {
      await auth.fetchMe();
    } catch {
      return abortNavigation(
        createError({
          statusCode: 403,
          statusMessage: 'Unable to verify administrator permissions.',
        }),
      );
    }
  }

  if (!auth.isAdmin.value) {
    return abortNavigation(
      createError({
        statusCode: 403,
        statusMessage: 'Permission Denied: Administrator access is required.',
      }),
    );
  }
});
