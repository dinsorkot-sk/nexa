<script setup lang="ts">
import type { AuthFormField, FormSubmitEvent } from '@nuxt/ui'
import { z } from 'zod'
import { describeError } from '../utils/errors-th'

defineOptions({ name: 'EmployeeLoginPage' })
definePageMeta({ layout: false, middleware: 'employee-guest' })
useHead({ htmlAttrs: { lang: 'th' } })

const api = useEngineApi()
const route = useRoute()
const pending = ref(false)
const failure = ref('')
const authForm = useTemplateRef('authForm')
const schema = z.object({
  tenant: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'กรอกรหัสบริษัทให้ถูกต้อง (ตัวอักษรเล็ก ตัวเลข - และ _)'),
  login: z.string().min(1, 'กรอกชื่อผู้ใช้').max(120),
  password: z.string().min(1, 'กรอกรหัสผ่าน').max(1024),
})

const fields: AuthFormField[] = [
  { name: 'tenant', type: 'text', label: 'รหัสบริษัท', autocomplete: 'organization', placeholder: 'เช่น acme', icon: 'i-lucide-building-2', size: 'lg', required: true, defaultValue: '' },
  { name: 'login', type: 'text', label: 'ชื่อผู้ใช้', autocomplete: 'username', placeholder: 'กรอกชื่อผู้ใช้', icon: 'i-lucide-user-round', size: 'lg', required: true, defaultValue: '' },
  { name: 'password', type: 'password', label: 'รหัสผ่าน', autocomplete: 'current-password', placeholder: 'กรอกรหัสผ่าน', icon: 'i-lucide-lock-keyhole', size: 'lg', required: true, defaultValue: '' },
]

const workspaceCards = [
  { label: 'งานขาย', icon: 'i-lucide-shopping-bag', color: 'primary', progress: 80 },
  { label: 'การเงิน', icon: 'i-lucide-wallet', color: 'info', progress: 60 },
  { label: 'รายงาน', icon: 'i-lucide-chart-no-axes-column-increasing', color: 'secondary', progress: 67 },
] as const

/** Only paths inside the employee app are followed after signing in. */
function nextPath(): string {
  const next = route.query.next
  return typeof next === 'string' && /^\/app(\/|$)/.test(next) && !next.startsWith('//') ? next : '/app'
}

async function signIn(event: FormSubmitEvent<z.infer<typeof schema>>) {
  pending.value = true
  failure.value = ''
  try {
    await api.login(event.data)
    if (authForm.value) authForm.value.state.password = ''
    await navigateTo(nextPath(), { replace: true })
  } catch (error) {
    failure.value = describeError(error).message
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="min-h-screen bg-default text-default lg:grid lg:grid-cols-[minmax(0,1.08fr)_minmax(28rem,0.92fr)]">
    <section class="relative isolate flex min-h-[19rem] flex-col overflow-hidden bg-gradient-to-br from-primary/10 via-(--ui-bg) to-cyan-500/10 px-6 py-7 sm:px-10 lg:min-h-screen lg:px-14 lg:py-10 xl:px-20">
      <div class="pointer-events-none absolute -right-28 -top-32 -z-10 size-96 rounded-full border border-primary/15" />
      <div class="pointer-events-none absolute -right-12 -top-16 -z-10 size-64 rounded-full border border-primary/15" />

      <NuxtLink to="/login" class="inline-flex w-fit items-center gap-3 rounded-lg" aria-label="Nexa home">
        <span class="flex size-10 items-center justify-center rounded-xl bg-primary-600 text-white shadow-lg shadow-primary-600/20">
          <UIcon name="i-lucide-layers-3" class="size-5" />
        </span>
        <span class="text-xl font-semibold tracking-tight text-highlighted">Nexa</span>
      </NuxtLink>

      <div class="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center py-9 lg:py-16">
        <UBadge color="primary" variant="subtle" icon="i-lucide-dot" class="mb-5 w-fit rounded-full">
          พื้นที่ทำงานของทีมคุณ
        </UBadge>
        <h2 class="max-w-lg text-3xl font-semibold leading-tight tracking-tight text-highlighted sm:text-4xl xl:text-5xl">
          งานทุกส่วนของธุรกิจ
          <span class="text-primary-700 dark:text-primary-300">เชื่อมต่อกัน</span>
        </h2>
        <p class="mt-4 max-w-md text-sm leading-7 text-toned sm:text-base">
          เข้าถึงข้อมูลและกระบวนการทำงานของบริษัทในพื้นที่เดียว พร้อมจัดการงานได้อย่างเป็นระบบ
        </p>

        <UCard class="mt-9 hidden rounded-2xl shadow-xl shadow-primary-900/5 sm:block" :ui="{ header: 'p-4 sm:p-5', body: 'p-4 sm:p-5' }">
          <template #header>
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-2.5">
                <span class="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary-700 dark:text-primary-300">
                  <UIcon name="i-lucide-layout-dashboard" class="size-4" />
                </span>
                <div>
                  <p class="text-sm font-semibold text-highlighted">พื้นที่ทำงาน</p>
                  <p class="text-xs text-muted">ภาพรวมระบบของคุณ</p>
                </div>
              </div>
              <UIcon name="i-lucide-panel-right" class="size-4 text-dimmed" />
            </div>
          </template>

          <div class="grid grid-cols-3 gap-3">
            <UCard v-for="card in workspaceCards" :key="card.label" variant="soft" :ui="{ body: 'p-3 sm:p-3' }">
              <UIcon :name="card.icon" class="size-4 text-primary-700 dark:text-primary-300" />
              <p class="mt-2 text-xs font-medium text-toned">{{ card.label }}</p>
              <UProgress :model-value="card.progress" :color="card.color" size="xs" aria-hidden="true" class="mt-2" />
            </UCard>
          </div>
          <div class="mt-3 flex items-center gap-3 rounded-xl bg-elevated px-3 py-2.5">
            <span class="flex size-7 items-center justify-center rounded-lg bg-default text-primary-700 shadow-sm dark:text-primary-300">
              <UIcon name="i-lucide-workflow" class="size-4" />
            </span>
            <UProgress :model-value="67" size="xs" aria-hidden="true" class="min-w-0 flex-1" />
            <span class="size-2 rounded-full bg-emerald-500" />
          </div>
        </UCard>
      </div>

      <p class="hidden text-xs text-muted lg:block">Nexa · ระบบงานสำหรับธุรกิจของคุณ</p>
    </section>

    <section class="flex min-h-[calc(100vh-19rem)] items-center justify-center px-6 py-10 sm:px-10 lg:min-h-screen lg:px-12">
      <UAuthForm
        ref="authForm"
        :schema="schema"
        :fields="fields"
        :loading="pending"
        :submit="{ label: 'เข้าสู่ระบบ', trailingIcon: 'i-lucide-arrow-right', size: 'lg', class: 'mt-2' }"
        :ui="{ root: 'max-w-sm space-y-8', header: 'text-left', description: 'mt-2 text-sm leading-6 text-toned', footer: 'mt-6 space-y-6 text-xs' }"
        description="ใช้บัญชีที่ผู้ดูแลระบบสร้างให้เพื่อเข้าใช้งานบริษัท"
        @submit="signIn"
      >
        <template #title>
          <p class="text-sm font-medium text-primary-700 dark:text-primary-300">ยินดีต้อนรับกลับ</p>
          <h1 class="mt-2 text-2xl font-semibold tracking-tight">เข้าสู่ระบบบัญชีของคุณ</h1>
        </template>

        <template #validation>
          <UAlert v-if="failure" color="error" variant="subtle" title="เข้าสู่ระบบไม่สำเร็จ" :description="failure" />
        </template>

        <template #footer>
          <UAlert
            color="neutral"
            variant="subtle"
            icon="i-lucide-shield-check"
            description="เพื่อความปลอดภัย เซสชันจะสิ้นสุดเมื่อปิดแท็บนี้หรือออกจากระบบ"
            class="text-left"
            :ui="{ root: 'p-3.5', description: 'text-xs leading-5 text-toned opacity-100', icon: 'size-4 text-primary-700 dark:text-primary-300' }"
          />
          <p>ต้องการสิทธิ์เข้าใช้งาน? ติดต่อผู้ดูแลระบบของบริษัท</p>
        </template>
      </UAuthForm>
    </section>
  </main>
</template>
