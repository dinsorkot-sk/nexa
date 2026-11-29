<script setup lang="ts">
import { describeError } from '../../../utils/errors-th'
import type { ResolvedAction } from '../../../composables/useMetadata'

defineOptions({ name: 'EmployeeActionPage' })
definePageMeta({ layout: 'app', middleware: 'employee-auth' })

const route = useRoute()
const metadata = useMetadata()

const actionKey = computed(() => String(route.params.action ?? ''))
const state = ref<'loading' | 'success' | 'partial' | 'error' | 'permission-denied' | 'empty'>('loading')
const errorMessage = ref('')
const action = ref<ResolvedAction | null>(null)
const listFields = ref<string[]>([])
const removed = ref<{ field: string; comodel: string }[]>([])

async function load() {
  state.value = 'loading'
  action.value = null
  listFields.value = []
  removed.value = []
  try {
    const resolved = await metadata.resolveAction(actionKey.value)
    action.value = resolved
    if (resolved.model && resolved.viewTypes.includes('list')) {
      const { view, removed: dropped } = await metadata.loadView(resolved.model, 'list')
      listFields.value = metadata.archFieldNames(view.arch)
      removed.value = dropped
    }
    state.value = removed.value.length ? 'partial' : 'success'
  } catch (error) {
    const described = describeError(error)
    errorMessage.value = described.message
    // an action that is refused, unknown (the engine answers 400) or missing is, for a person, a page they cannot open
    const cannotOpen = described.kind === 'permission' || described.kind === 'missing' || described.status === 400
    errorMessage.value = cannotOpen ? 'ไม่พบหน้านี้ หรือคุณไม่มีสิทธิ์เข้าถึงหน้านี้' : described.message
    state.value = cannotOpen ? 'permission-denied' : 'error'
  }
}

watch(actionKey, load, { immediate: true })
</script>

<template>
  <section class="space-y-4">
    <NxState
      :state="state"
      :message="state === 'error' || state === 'permission-denied' ? errorMessage : state === 'partial' ? `ซ่อน ${removed.length} ช่องที่คุณไม่มีสิทธิ์อ่านข้อมูลปลายทาง` : undefined"
      @retry="load"
    >
      <template v-if="action">
        <h1 class="text-xl font-semibold text-highlighted">
          {{ action.info.name }}
        </h1>
        <p class="text-sm text-muted">
          หน้ารายการและแบบฟอร์มของเมนูนี้จะเปิดใช้ในงานถัดไป ตอนนี้ตรวจแล้วว่าเปิดเมนูและอ่านรูปแบบหน้าจอได้ ({{ listFields.length }} ช่องในรายการ)
        </p>
      </template>
    </NxState>
  </section>
</template>
