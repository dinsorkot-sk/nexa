<script setup lang="ts">
import type { FormSubmitEvent } from '@nuxt/ui'
import { z } from 'zod'
import { describeError } from '../utils/errors-th'

defineOptions({ name: 'EmployeeLoginPage' })
definePageMeta({ layout: false, middleware: 'employee-guest' })

const api = useEngineApi()
const route = useRoute()
const pending = ref(false)
const failure = ref('')
const credentials = reactive({ tenant: '', login: '', password: '' })
const schema = z.object({
  tenant: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'กรอกรหัสบริษัทให้ถูกต้อง (ตัวอักษรเล็ก ตัวเลข - และ _)'),
  login: z.string().min(1, 'กรอกชื่อผู้ใช้').max(120),
  password: z.string().min(1, 'กรอกรหัสผ่าน').max(1024),
})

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
    credentials.password = ''
    await navigateTo(nextPath(), { replace: true })
  } catch (error) {
    failure.value = describeError(error).message
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="flex min-h-screen items-center justify-center p-4">
    <UCard class="w-full max-w-md">
      <template #header>
        <div>
          <h1 class="text-lg font-semibold text-highlighted">
            เข้าสู่ระบบ Nexa
          </h1>
          <p class="mt-1 text-sm text-muted">
            ใช้บัญชีที่ผู้ดูแลระบบสร้างให้คุณ
          </p>
        </div>
      </template>
      <UAlert v-if="failure" color="error" variant="subtle" title="เข้าสู่ระบบไม่สำเร็จ" :description="failure" class="mb-4" />
      <UForm :schema="schema" :state="credentials" class="space-y-4" @submit="signIn">
        <UFormField label="รหัสบริษัท" name="tenant" required>
          <UInput v-model="credentials.tenant" autocomplete="organization" class="w-full" />
        </UFormField>
        <UFormField label="ชื่อผู้ใช้" name="login" required>
          <UInput v-model="credentials.login" autocomplete="username" class="w-full" />
        </UFormField>
        <UFormField label="รหัสผ่าน" name="password" required>
          <UInput v-model="credentials.password" type="password" autocomplete="current-password" class="w-full" />
        </UFormField>
        <UButton type="submit" label="เข้าสู่ระบบ" :loading="pending" block />
      </UForm>
      <p class="mt-4 text-xs text-muted">
        การเข้าสู่ระบบจะหมดอายุเมื่อปิดแท็บนี้หรือเมื่อคุณออกจากระบบ
      </p>
    </UCard>
  </main>
</template>
