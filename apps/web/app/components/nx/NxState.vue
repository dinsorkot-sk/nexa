<script setup lang="ts">
/**
 * The six states of every page and every block that loads on its own: loading, empty, error, partial, success and
 * permission-denied. Success and partial show the default slot (partial adds a warning above it). Texts are Thai and
 * can be replaced with `title` / `message`.
 */
export type NxStateName = 'loading' | 'empty' | 'error' | 'partial' | 'success' | 'permission-denied'

const props = withDefaults(defineProps<{
  state: NxStateName
  title?: string
  message?: string
  /** show a retry button for the error state */
  retryable?: boolean
}>(), { title: undefined, message: undefined, retryable: true })

const emit = defineEmits<{ retry: [] }>()

const texts = {
  loading: { title: 'กำลังโหลด', message: 'กรุณารอสักครู่' },
  empty: { title: 'ยังไม่มีรายการ', message: 'ไม่พบข้อมูลที่ตรงกับเงื่อนไขนี้' },
  error: { title: 'ดำเนินการไม่สำเร็จ', message: 'กรุณาลองใหม่ หรือติดต่อผู้ดูแลระบบ' },
  partial: { title: 'แสดงข้อมูลได้ไม่ครบ', message: 'บางส่วนของหน้านี้โหลดไม่ได้หรือคุณไม่มีสิทธิ์เห็น' },
  'permission-denied': { title: 'ไม่มีสิทธิ์เข้าถึงหน้านี้', message: 'คุณไม่มีสิทธิ์ดูหรือทำรายการนี้ ติดต่อผู้จัดการบัญชี' },
  success: { title: '', message: '' },
} as const

const shownTitle = computed(() => props.title ?? texts[props.state].title)
const shownMessage = computed(() => props.message ?? texts[props.state].message)
</script>

<template>
  <div role="status" :aria-busy="state === 'loading'" :data-state="state">
    <div v-if="state === 'loading'" class="space-y-2">
      <UProgress animation="carousel" :aria-label="shownTitle" />
      <p class="text-sm text-muted">
        {{ shownTitle }} · {{ shownMessage }}
      </p>
    </div>
    <UAlert
      v-else-if="state === 'empty'"
      color="neutral"
      variant="subtle"
      icon="i-lucide-inbox"
      :title="shownTitle"
      :description="shownMessage"
    />
    <UAlert
      v-else-if="state === 'error'"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      :title="shownTitle"
      :description="shownMessage"
      :actions="retryable ? [{ label: 'ลองใหม่', color: 'error', variant: 'outline', onClick: () => emit('retry') }] : undefined"
    />
    <UAlert
      v-else-if="state === 'permission-denied'"
      color="warning"
      variant="subtle"
      icon="i-lucide-lock"
      :title="shownTitle"
      :description="shownMessage"
    />
    <div v-else class="space-y-3">
      <UAlert
        v-if="state === 'partial'"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :title="shownTitle"
        :description="shownMessage"
      />
      <slot />
    </div>
  </div>
</template>
