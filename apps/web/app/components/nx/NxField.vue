<script setup lang="ts">
import { cell } from '../../utils/cells'
import { fromInputDateTime, numberOrNull, toInputDateTime } from '../../utils/form'
import type { FieldInfo } from '../../composables/useEngineApi'

/**
 * One value of a form or of a table cell: shown (text, badge, check) or, when `editing`, an input of the field's type.
 * Widgets named by the view (`widget`) decide the display; an unknown widget is ignored and the type decides.
 */
const props = defineProps<{
  info: FieldInfo
  modelValue: unknown
  editing: boolean
  /** the shown name of a many2one value */
  label?: string
  scale?: number
  widget?: unknown
  ariaLabel?: string
  placeholder?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: unknown]; picked: [item: { id: number; label: string }] }>()

const NONE = '__none__'
const shown = computed(() => cell(props.modelValue, props.info, { ...(props.label !== undefined ? { label: props.label } : {}), ...(props.scale !== undefined ? { scale: props.scale } : {}) }, props.widget))
const items = computed(() => [{ label: '—', value: NONE }, ...(props.info.selection ?? []).map(([value, label]) => ({ label, value }))])
const step = computed(() => (props.info.type === 'integer' ? '1' : props.scale !== undefined ? String(10 ** -props.scale) : 'any'))
const editable = new Set(['char', 'text', 'html', 'integer', 'float', 'monetary', 'boolean', 'selection', 'date', 'datetime', 'many2one'])
const inputKind = computed(() => (props.editing && editable.has(props.info.type) ? props.info.type : null))
const refundable = computed(() => props.widget === 'nx_refundable')

const numberText = computed(() => (props.modelValue === null || props.modelValue === undefined ? '' : String(props.modelValue)))
const dateText = computed(() => (typeof props.modelValue === 'string' ? props.modelValue.slice(0, 10) : ''))
const textValue = computed(() => (typeof props.modelValue === 'string' ? props.modelValue : ''))

function setText(value: unknown) { emit('update:modelValue', String(value ?? '')) }
function setNumber(value: unknown) { emit('update:modelValue', numberOrNull(value)) }
function setDate(value: unknown) { emit('update:modelValue', String(value ?? '') || null) }
function setDateTime(value: unknown) { emit('update:modelValue', fromInputDateTime(String(value ?? ''))) }
function setSelection(value: unknown) { emit('update:modelValue', value === NONE ? null : value) }
function setBoolean(value: unknown) { emit('update:modelValue', !!value) }
function setRelation(value: unknown) { emit('update:modelValue', typeof value === 'number' ? value : null) }
function picked(item: { id: number; label: string }) { emit('picked', item) }
</script>

<template>
  <div class="min-w-0">
    <template v-if="inputKind === null">
      <UBadge v-if="shown.badge" :color="shown.badge.color" variant="subtle">
        {{ shown.badge.label }}
      </UBadge>
      <span v-else-if="refundable && shown.text" class="rounded-md bg-elevated px-2 py-1 text-sm">ลดหนี้ได้อีกสูงสุด {{ shown.text }} (ก่อนภาษี)</span>
      <span v-else-if="info.type === 'text' || info.type === 'html'" class="whitespace-pre-wrap text-sm">{{ shown.text || '—' }}</span>
      <span v-else class="text-sm" :class="shown.align === 'right' ? 'tabular-nums' : ''">{{ shown.text || '—' }}</span>
    </template>
    <UInput v-else-if="inputKind === 'char'" :model-value="textValue" :aria-label="ariaLabel" class="w-full" @update:model-value="setText" />
    <UTextarea v-else-if="inputKind === 'text' || inputKind === 'html'" :model-value="textValue" :aria-label="ariaLabel" :rows="3" class="w-full" @update:model-value="setText" />
    <UInput
      v-else-if="inputKind === 'integer' || inputKind === 'float' || inputKind === 'monetary'"
      type="number"
      inputmode="decimal"
      :step="step"
      :model-value="numberText"
      :aria-label="ariaLabel"
      class="w-full"
      @update:model-value="setNumber"
    />
    <USwitch v-else-if="inputKind === 'boolean'" :model-value="!!modelValue" :aria-label="ariaLabel" @update:model-value="setBoolean" />
    <USelect
      v-else-if="inputKind === 'selection'"
      :model-value="(modelValue as string) || NONE"
      :items="items"
      :aria-label="ariaLabel"
      class="w-full"
      @update:model-value="setSelection"
    />
    <UInput v-else-if="inputKind === 'date'" type="date" :model-value="dateText" :aria-label="ariaLabel" class="w-full" @update:model-value="setDate" />
    <UInput v-else-if="inputKind === 'datetime'" type="datetime-local" :model-value="toInputDateTime(modelValue)" :aria-label="ariaLabel" class="w-full" @update:model-value="setDateTime" />
    <NxM2oInput
      v-else-if="inputKind === 'many2one' && info.comodel"
      :model-value="typeof modelValue === 'number' ? modelValue : null"
      :comodel="info.comodel"
      :label="label"
      :placeholder="placeholder"
      :aria-label="ariaLabel"
      @update:model-value="setRelation"
      @picked="picked"
    />
  </div>
</template>
