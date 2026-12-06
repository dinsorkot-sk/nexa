export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },
  modules: ['@nuxt/ui', '@nuxt/content'],
  css: ['~/assets/css/main.css'],
  runtimeConfig: {
    public: {
      apiBase: process.env.NUXT_PUBLIC_API_BASE || '/api',
      baseDomain: process.env.NUXT_PUBLIC_BASE_DOMAIN || 'nexa.app',
      defaultTenant: process.env.NUXT_PUBLIC_DEFAULT_TENANT || 'default',
    },
  },
  routeRules: {
    '/api/**': {
      proxy: 'http://127.0.0.1:3001/api/**',
    },
  },
  typescript: {
    strict: true,
  },
});
