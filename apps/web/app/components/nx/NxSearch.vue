<script setup lang="ts">
import type { SearchKind, SearchProblem } from '../../utils/list-query'

/**
 * The search bar of a list: one box per field the search view names, and a button per ready-made filter. Boxes and
 * filters the engine cannot run are shown disabled with the reason. The page owns the values and runs the search when
 * `search` is emitted (Enter in a box or the search button); filters apply at once.
 */
export interface NxSearchField {
  name: string
  label: string
  kind: SearchKind
  /** target model of a many2one box: the typed name is looked up there */
  comodel?: string
  options?: { label: string; value: string }[]
  /** set when the field cannot be searched: the box is disabled and this is the reason */
  reason?: string
}
export interface NxFilter { name: string; label: string; reason?: string }

const props = defineProps<{
  fields: NxSearchField[]
  filters: NxFilter[]
  values: Record<string, string>
  active: string[]
  problems?: SearchProblem[]
}>()
const emit = defineEmits<{
  'update:values': [values: Record<string, string>]
  'update:active': [names: string[]]
  search: []
  clear: []
}>()

const YES_NO = [{ label: 'ใช่', value: 'yes' }, { label: 'ไม่', value: 'no' }]
const ANY = '__any__'

function set(name: string, value: string | undefined) {
  emit('update:values', { ...props.values, [name]: value === ANY || value === undefined ? '' : value })
}
function toggle(name: string) {
  emit('update:active', props.active.includes(name) ? props.active.filter((n) => n !== name) : [...props.active, name])
}
const problemOf = (name: string) => props.problems?.find((p) => p.field === name)?.message
const optionsOf = (field: NxSearchField) => [{ label: 'ทั้งหมด', value: ANY }, ...(field.kind === 'boolean' ? YES_NO : field.options ?? [])]
const hasAny = computed(() => props.active.length > 0 || Object.values(props.values).some((v) => v.trim()))
</script>

<template>
  <form class="space-y-3" role="search" aria-label="ค้นหารายการ" @submit.prevent="emit('search')">
    <div v-if="fields.length" class="flex flex-wrap items-start gap-3">
      <UFormField v-for="field in fields" :key="field.name" :label="field.label" :error="problemOf(field.name)" :help="field.reason" class="w-48">
        <USelect
          v-if="field.kind === 'select' || field.kind === 'boolean'"
          :model-value="values[field.name] || ANY"
          :items="optionsOf(field)"
          :disabled="!!field.reason"
          class="w-full"
          @update:model-value="(v: string) => set(field.name, v)"
        />
        <UInput
          v-else
          :model-value="values[field.name] ?? ''"
          :disabled="!!field.reason"
          :placeholder="field.kind === 'date' ? 'ปปปป-ดด-วว' : 'พิมพ์เพื่อค้นหา'"
          :inputmode="field.kind === 'number' ? 'decimal' : undefined"
          class="w-full"
          @update:model-value="(v: string | number) => set(field.name, String(v))"
        />
      </UFormField>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <UButton v-if="fields.length" type="submit" icon="i-lucide-search" label="ค้นหา" size="sm" />
      <UButton v-if="hasAny" type="button" color="neutral" variant="ghost" size="sm" icon="i-lucide-x" label="ล้างเงื่อนไข" @click="emit('clear')" />
      <template v-if="filters.length">
        <span class="ml-2 text-xs text-muted">ตัวกรอง:</span>
        <UButton
          v-for="filter in filters"
          :key="filter.name"
          type="button"
          size="xs"
          :color="active.includes(filter.name) ? 'primary' : 'neutral'"
          :variant="active.includes(filter.name) ? 'solid' : 'outline'"
          :disabled="!!filter.reason"
          :title="filter.reason"
          :aria-pressed="active.includes(filter.name)"
          :label="filter.label"
          @click="toggle(filter.name)"
        />
      </template>
    </div>
  </form>
</template>
