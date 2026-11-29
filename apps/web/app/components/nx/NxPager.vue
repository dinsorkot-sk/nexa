<script setup lang="ts">
/** Page controls of a list: first/previous/next/last, "from–to of total" and the page size. Pages count from 1. */
const props = defineProps<{
  page: number
  pageSize: number
  total: number
  pageSizes?: number[]
}>()
const emit = defineEmits<{ 'update:page': [page: number]; 'update:pageSize': [size: number] }>()

const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)))
const from = computed(() => (props.total === 0 ? 0 : (props.page - 1) * props.pageSize + 1))
const to = computed(() => Math.min(props.total, props.page * props.pageSize))
const sizes = computed(() => (props.pageSizes?.length ? props.pageSizes : [20, 50, 100]).map((n) => ({ label: `${n} แถว/หน้า`, value: n })))
const size = computed({ get: () => props.pageSize, set: (n: number) => emit('update:pageSize', n) })
</script>

<template>
  <nav class="flex flex-wrap items-center justify-between gap-3 text-sm" aria-label="เลื่อนหน้า">
    <p class="text-muted" aria-live="polite">
      แสดง {{ from }}–{{ to }} จาก {{ total }} รายการ
    </p>
    <div class="flex items-center gap-2">
      <USelect v-model="size" :items="sizes" class="w-36" aria-label="จำนวนแถวต่อหน้า" />
      <UButton color="neutral" variant="outline" size="sm" icon="i-lucide-chevrons-left" aria-label="หน้าแรก" :disabled="page <= 1" @click="emit('update:page', 1)" />
      <UButton color="neutral" variant="outline" size="sm" icon="i-lucide-chevron-left" aria-label="หน้าก่อนหน้า" :disabled="page <= 1" @click="emit('update:page', page - 1)" />
      <span class="px-1 tabular-nums">หน้า {{ page }} / {{ pages }}</span>
      <UButton color="neutral" variant="outline" size="sm" icon="i-lucide-chevron-right" aria-label="หน้าถัดไป" :disabled="page >= pages" @click="emit('update:page', page + 1)" />
      <UButton color="neutral" variant="outline" size="sm" icon="i-lucide-chevrons-right" aria-label="หน้าสุดท้าย" :disabled="page >= pages" @click="emit('update:page', pages)" />
    </div>
  </nav>
</template>
