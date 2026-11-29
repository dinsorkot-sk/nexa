<script setup lang="ts">
import { describeError } from '../utils/errors-th'

defineOptions({ name: 'EmployeeApplicationLayout' })

const { session, isLoggedIn } = useSession()
const api = useEngineApi()
const metadata = useMetadata()
const route = useRoute()

const menus = ref<Awaited<ReturnType<typeof metadata.loadMenus>>>([])
const state = ref<'loading' | 'success' | 'empty' | 'error' | 'permission-denied'>('loading')
const errorMessage = ref('')
const signOutError = ref('')

async function loadMenus(force = false) {
  state.value = 'loading'
  try {
    menus.value = await metadata.loadMenus(force)
    state.value = menus.value.length ? 'success' : 'empty'
  } catch (error) {
    const described = describeError(error)
    errorMessage.value = described.message
    state.value = described.kind === 'permission' ? 'permission-denied' : 'error'
  }
}

async function signOut() {
  signOutError.value = ''
  try {
    await api.logout()
  } catch (error) {
    signOutError.value = describeError(error).message
  } finally {
    metadata.reset()
  }
}

onMounted(() => {
  if (isLoggedIn.value) void loadMenus()
})

// the server ended the session (401) or the person signed out: back to the sign-in page
watch(isLoggedIn, (signedIn) => {
  if (!signedIn) {
    metadata.reset()
    void navigateTo({ path: '/login', query: { next: route.fullPath } })
  }
})
</script>

<template>
  <UDashboardGroup>
    <UDashboardSidebar>
      <template #header>
        <div class="flex items-center justify-between gap-2 px-2">
          <NuxtLink to="/app" class="font-semibold text-highlighted">
            Nexa
          </NuxtLink>
          <UDashboardSidebarCollapse />
        </div>
      </template>
      <ClientOnly>
        <NxState v-if="state !== 'success'" :state="state" :message="state === 'error' ? errorMessage : undefined" @retry="loadMenus(true)" />
        <NxMenu v-else :menus="menus" />
        <template #fallback>
          <UProgress animation="carousel" aria-label="กำลังโหลดเมนู" />
        </template>
      </ClientOnly>
      <template #footer>
        <ClientOnly>
          <div v-if="session" class="space-y-3">
            <p class="truncate px-2 text-xs text-muted">
              {{ session.me?.name || session.login }} · {{ session.tenant }}
            </p>
            <UAlert v-if="signOutError" color="error" variant="subtle" title="ออกจากระบบไม่สำเร็จ" :description="signOutError" />
            <UButton label="ออกจากระบบ" icon="i-lucide-log-out" color="neutral" variant="ghost" block @click="signOut" />
          </div>
        </ClientOnly>
      </template>
    </UDashboardSidebar>

    <UDashboardPanel>
      <template #body>
        <main class="mx-auto w-full max-w-7xl space-y-6 p-4 sm:p-6">
          <ClientOnly>
            <slot />
            <template #fallback>
              <UProgress animation="carousel" aria-label="กำลังโหลด" />
            </template>
          </ClientOnly>
        </main>
      </template>
    </UDashboardPanel>
  </UDashboardGroup>
</template>
