<script setup lang="ts">
import type { ShownButton } from '../../composables/useRecordForm'

/**
 * The buttons of a record. A button the person has no right to press is not in the list at all (the page already left it
 * out); one that is blocked by the state of the record or a rule is shown disabled with the reason written under the bar.
 */
const props = defineProps<{
  buttons: ShownButton[]
  running: string
  /** `ui/buttons` could not be read: no button can be pressed */
  failed?: boolean
  loading?: boolean
}>()
const emit = defineEmits<{ press: [button: ShownButton]; retry: [] }>()

const blocked = computed(() => props.buttons.filter((b) => !b.enabled && b.reason))
</script>

<template>
  <div v-if="failed || loading || buttons.length" class="space-y-2" role="group" aria-label="การดำเนินการ">
    <div class="flex flex-wrap items-center gap-2">
      <UButton
        v-for="button in buttons"
        :key="button.name"
        :label="button.label"
        :disabled="!button.enabled || !!running"
        :loading="running === button.name"
        :color="button.enabled ? 'primary' : 'neutral'"
        :variant="button.enabled ? 'solid' : 'outline'"
        :title="button.enabled ? undefined : button.reason"
        @click="emit('press', button)"
      />
      <UButton v-if="failed" color="neutral" variant="outline" size="sm" icon="i-lucide-refresh-cw" label="โหลดปุ่มไม่สำเร็จ ลองใหม่" @click="emit('retry')" />
    </div>
    <ul v-if="blocked.length" class="space-y-0.5 text-xs text-muted">
      <li v-for="button in blocked" :key="button.name">
        «{{ button.label }}» ใช้ไม่ได้: {{ button.reason }}
      </li>
    </ul>
  </div>
</template>
