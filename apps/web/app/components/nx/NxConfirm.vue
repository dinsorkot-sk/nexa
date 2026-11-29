<script setup lang="ts">
/**
 * The confirmation before something that changes data for good (post, cancel, delete). The message says what will
 * happen; the confirm button carries the action's name, never a bare "OK".
 */
defineProps<{
  open: boolean
  title: string
  message: string
  confirmLabel: string
  danger?: boolean
  loading?: boolean
}>()
const emit = defineEmits<{ 'update:open': [open: boolean]; confirm: [] }>()
</script>

<template>
  <UModal :open="open" :title="title" :dismissible="!loading" @update:open="(v: boolean) => emit('update:open', v)">
    <template #body>
      <p class="whitespace-pre-line text-sm">
        {{ message }}
      </p>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton color="neutral" variant="outline" label="ยกเลิก" :disabled="loading" @click="emit('update:open', false)" />
        <UButton :color="danger ? 'error' : 'primary'" :label="confirmLabel" :loading="loading" @click="emit('confirm')" />
      </div>
    </template>
  </UModal>
</template>
