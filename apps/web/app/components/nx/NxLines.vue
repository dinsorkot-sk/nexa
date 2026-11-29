<script setup lang="ts">
import { scaleOf } from '../../utils/cells'
import type { RecordForm } from '../../composables/useRecordForm'

/**
 * The table of a one2many field. Columns come from the list view of the related model. While the form is edited rows can
 * be added, changed and removed; what is entered is kept apart and sent as one write when the form is saved.
 */
const props = defineProps<{ form: RecordForm; name: string; editing: boolean }>()

const table = computed(() => props.form.subs[props.name])
const rows = computed(() => (table.value?.rows ?? []).filter((r) => !r.deleted))
const columns = computed(() => table.value?.columns ?? [])
const canEdit = computed(() => props.editing && !props.form.readonlyField(props.name))
function setCell(row: { values: Record<string, unknown> }, name: string, value: unknown) { row.values[name] = value }
function pickedCell(column: { many2one?: string }, item: { id: number; label: string }) { if (column.many2one) props.form.setLabel(column.many2one, item.id, item.label) }
const labelOf = (column: { many2one?: string }, value: unknown) =>
  column.many2one && typeof value === 'number' ? props.form.nameOf(column.many2one, value) : undefined
</script>

<template>
  <div v-if="table" class="space-y-2">
    <div class="overflow-x-auto rounded-md border border-default">
      <table class="min-w-full divide-y divide-default text-sm">
        <caption class="sr-only">
          {{ form.labelOfField(name) }}
        </caption>
        <thead class="bg-elevated/50">
          <tr>
            <th v-for="column in columns" :key="column.name" scope="col" class="whitespace-nowrap px-3 py-2 text-left font-medium text-highlighted">
              {{ column.label }}
            </th>
            <th v-if="canEdit" scope="col" class="w-10 px-2 py-2">
              <span class="sr-only">ลบแถว</span>
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-default">
          <tr v-if="!rows.length">
            <td :colspan="columns.length + (canEdit ? 1 : 0)" class="px-3 py-3 text-muted">
              ยังไม่มีรายการ
            </td>
          </tr>
          <tr v-for="row in rows" :key="row.key">
            <td v-for="column in columns" :key="column.name" class="px-3 py-1.5 align-top">
              <NxField
                :info="column.info"
                :model-value="row.values[column.name]"
                :editing="canEdit && !column.readonly"
                :label="labelOf(column, row.values[column.name])"
                :scale="scaleOf(column.info.digits)"
                :widget="column.widget"
                :aria-label="column.label"
                @update:model-value="(v) => setCell(row, column.name, v)"
                @picked="(item) => pickedCell(column, item)"
              />
            </td>
            <td v-if="canEdit" class="px-2 py-1.5 align-top">
              <UButton color="neutral" variant="ghost" size="xs" icon="i-lucide-trash-2" :aria-label="`ลบแถว`" @click="form.removeRow(name, row.key)" />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <UButton v-if="canEdit && columns.length" color="neutral" variant="outline" size="xs" icon="i-lucide-plus" label="เพิ่มรายการ" @click="form.addRow(name)" />
  </div>
</template>
