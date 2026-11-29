<script setup lang="ts">
import type { Cell } from '../../utils/cells'
import type { SortState } from '../../utils/list-query'

/**
 * The table of a list. Columns, labels and the way each cell is shown come from the page (which reads them from the
 * view); this component only draws them, offers sorting on the columns that can be sorted, and lists the buttons a view
 * names (shown, not pressable yet).
 */
export interface NxColumn {
  name: string
  label: string
  /** false: the header is not a sort button; `reason` says why (shown as the tooltip) */
  sortable: boolean
  reason?: string
}
export interface NxRowButton { name: string; label: string }

const props = defineProps<{
  columns: NxColumn[]
  rows: { id: number }[]
  cellOf: (row: { id: number }, column: NxColumn) => Cell
  sort: SortState | null
  buttons?: NxRowButton[]
  caption: string
  /** where a row opens (its form); the first cell becomes the link */
  rowLink?: (row: { id: number }) => string
}>()
const emit = defineEmits<{ sort: [field: string] }>()

const NuxtLink = resolveComponent('NuxtLink')
const ariaSort = (column: NxColumn) =>
  props.sort?.field === column.name ? (props.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'
const arrow = (column: NxColumn) => (props.sort?.field === column.name ? (props.sort.dir === 'asc' ? '▲' : '▼') : '')
const alignClass = (cell: Cell) => (cell.align === 'right' ? 'text-right tabular-nums' : cell.align === 'center' ? 'text-center' : 'text-left')
</script>

<template>
  <div class="overflow-x-auto rounded-md border border-default">
    <table class="min-w-full divide-y divide-default text-sm">
      <caption class="sr-only">
        {{ caption }}
      </caption>
      <thead class="bg-elevated/50">
        <tr>
          <th
            v-for="column in columns"
            :key="column.name"
            scope="col"
            :aria-sort="ariaSort(column)"
            class="whitespace-nowrap px-3 py-2 text-left font-medium text-highlighted"
          >
            <button
              v-if="column.sortable"
              type="button"
              class="inline-flex items-center gap-1 hover:underline"
              :title="`เรียงตาม ${column.label}`"
              @click="emit('sort', column.name)"
            >
              {{ column.label }}
              <span class="text-xs text-muted" aria-hidden="true">{{ arrow(column) }}</span>
            </button>
            <span v-else class="inline-flex items-center gap-1 text-muted" :title="column.reason">
              {{ column.label }}
              <UIcon v-if="column.reason" name="i-lucide-ban" class="size-3.5" :aria-label="column.reason" />
            </span>
          </th>
          <th v-if="buttons?.length" scope="col" class="px-3 py-2 text-left font-medium text-highlighted">
            การดำเนินการ
          </th>
        </tr>
      </thead>
      <tbody class="divide-y divide-default">
        <tr v-for="row in rows" :key="row.id" class="hover:bg-elevated/40">
          <td v-for="(column, index) in columns" :key="column.name" class="px-3 py-2" :class="alignClass(cellOf(row, column))">
            <component :is="rowLink && index === 0 ? NuxtLink : 'span'" :to="rowLink && index === 0 ? rowLink(row) : undefined" :class="rowLink && index === 0 ? 'text-primary hover:underline' : ''">
              <UBadge v-if="cellOf(row, column).badge" :color="cellOf(row, column).badge!.color" variant="subtle">
                {{ cellOf(row, column).badge!.label }}
              </UBadge>
              <template v-else>
                {{ cellOf(row, column).text || (rowLink && index === 0 ? 'เปิด' : '') }}
              </template>
            </component>
          </td>
          <td v-if="buttons?.length" class="whitespace-nowrap px-3 py-2">
            <UButton
              v-for="button in buttons"
              :key="button.name"
              size="xs"
              color="neutral"
              variant="outline"
              disabled
              class="mr-1"
              title="ปุ่มนี้จะกดได้ในงานถัดไป"
              :label="button.label"
            />
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
