import { ApiError } from '~/composables/useApi';

export default defineNuxtRouteMiddleware(async (to) => {
  const auth = useAuthStore();

  if (!auth.isAuthenticated.value) {
    return navigateTo({
      path: '/login',
      query: { redirect: to.fullPath },
    });
  }

  if (!auth.me.value) {
    try {
      await Promise.all([auth.fetchMe(), auth.fetchMenus()]);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 403) {
        return abortNavigation(
          createError({
            statusCode: 403,
            statusMessage:
              err.code === 'TENANT_SUSPENDED'
                ? 'Tenant Suspended: Please contact your workspace administrator.'
                : err.message,
          }),
        );
      }

      return navigateTo({
        path: '/login',
        query: { redirect: to.fullPath },
      });
    }
  }
});
