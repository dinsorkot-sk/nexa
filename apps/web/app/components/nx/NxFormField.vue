<script setup lang="ts">
import { scaleOf } from '../../utils/cells'
import type { RecordForm } from '../../composables/useRecordForm'
import type { ViewNode } from '../../composables/useEngineApi'

/** A labelled field of a form: its value, or the table of a one2many, or the chips of a many2many. */
const props = defineProps<{ node: ViewNode; form: RecordForm; groupTitle?: string }>()

const name = computed(() => String(props.node.attrs?.name ?? ''))
const field = computed(() => props.form.fields.find((f) => f.name === name.value))
const info = computed(() => field.value?.info)
const hidden = computed(() => !field.value || props.form.invisibleField(name.value))
const editing = computed(() => props.form.editing && !props.form.readonlyField(name.value))
const label = computed(() => props.form.labelOfField(name.value))
// a table or a field named like its group says it once: the label stays for screen readers
const quietLabel = computed(() => !!props.groupTitle && (label.value === props.groupTitle || info.value?.type === 'one2many'))
const help = computed(() => (typeof props.node.attrs?.help === 'string' ? props.node.attrs.help : info.value?.help))
const wide = computed(() => info.value?.type === 'one2many' || info.value?.type === 'many2many' || info.value?.type === 'text')
const required = computed(() => props.form.requiredField(name.value))
const m2o = computed(() => (info.value?.type === 'many2one' ? info.value.comodel : undefined))
const shownLabel = computed(() => {
  const v = props.form.values[name.value]
  return m2o.value && typeof v === 'number' ? props.form.nameOf(m2o.value, v) : undefined
})
const placeholder = computed(() => (props.form.isNew() && required.value ? 'ถ้าไม่เลือก ระบบใช้ค่าเริ่มต้น' : undefined))
const chips = computed(() => props.form.chips[name.value] ?? [])

function pickedItem(item: { id: number; label: string }) { if (m2o.value) props.form.setLabel(m2o.value, item.id, item.label) }
function set(value: unknown) { props.form.setValue(name.value, value) }
</script>

<template>
  <div v-if="!hidden && info" :class="wide ? 'md:col-span-2' : ''">
    <div class="mb-1 flex items-baseline gap-1">
      <span class="text-sm font-medium text-highlighted" :class="quietLabel ? 'sr-only' : ''">{{ label }}</span>
      <span v-if="editing && required" class="text-error" aria-hidden="true">*</span>
      <span v-if="editing && required" class="sr-only">จำเป็นต้องกรอก</span>
    </div>
    <NxLines v-if="info.type === 'one2many'" :form="form" :name="name" :editing="form.editing" />
    <div v-else-if="info.type === 'many2many'" class="flex flex-wrap items-start gap-2">
      <UBadge v-for="chip in chips" :key="chip.id" color="neutral" variant="subtle" class="gap-1">
        {{ chip.label }}
        <button v-if="editing" type="button" class="ml-1" :aria-label="`เอา ${chip.label} ออก`" @click="form.removeChip(name, chip.id)">
          ×
        </button>
      </UBadge>
      <span v-if="!chips.length && !editing" class="text-sm text-muted">—</span>
      <div v-if="editing && info.comodel" class="w-56">
        <NxM2oInput
          :model-value="null"
          :comodel="info.comodel"
          placeholder="เพิ่มโดยพิมพ์ชื่อ"
          :aria-label="`เพิ่ม ${label}`"
          @picked="(item) => form.addChip(name, item)"
        />
      </div>
    </div>
    <NxField
      v-else
      :info="info"
      :model-value="form.editing ? form.values[name] : form.record[name]"
      :editing="editing"
      :label="shownLabel"
      :scale="scaleOf(info.digits)"
      :widget="field?.attrs.widget"
      :aria-label="label"
      :placeholder="placeholder"
      @update:model-value="set"
      @picked="pickedItem"
    />
    <p v-if="help" class="mt-1 text-xs text-muted">
      {{ help }}
    </p>
  </div>
</template>
