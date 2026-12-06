export default defineNuxtRouteMiddleware(() => {
  const auth = useAuthStore();
  const profile = auth.me.value;
  if (!profile) return;

  const allowed = profile.companyIds;
  if (allowed.length === 0) {
    if (auth.companyId.value !== null) {
      auth.setActiveCompany(null);
    }
    return;
  }

  if (auth.companyId.value === null || !allowed.includes(auth.companyId.value)) {
    const fallback =
      profile.companyId !== null && allowed.includes(profile.companyId)
        ? profile.companyId
        : allowed[0] ?? null;
    auth.setActiveCompany(fallback);
  }
});
