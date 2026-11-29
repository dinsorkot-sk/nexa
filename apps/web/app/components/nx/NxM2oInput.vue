<script setup lang="ts">
import { describeError } from '../../utils/errors-th'

/**
 * A box to pick the record a many2one points at: type a name, choose from the matches that `name_search` of the target
 * model returns (through the caller's rights). The shown text is the chosen record's name; when the box loses focus
 * without a choice it goes back to it. It knows no model: the target comes from the field.
 */
const props = defineProps<{
  modelValue: number | null | undefined
  comodel: string
  label?: string
  placeholder?: string
  ariaLabel?: string
  disabled?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [id: number | null]; picked: [item: { id: number; label: string }] }>()

const api = useEngineApi()
const text = ref(props.label ?? '')
const open = ref(false)
const items = ref<{ id: number; label: string }[]>([])
const loading = ref(false)
const failure = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
let sequence = 0

watch(() => [props.label, props.modelValue] as const, ([label, id]) => {
  if (!open.value) text.value = id === null || id === undefined ? '' : label ?? `#${id}`
})

async function search() {
  const mine = ++sequence
  loading.value = true
  failure.value = ''
  try {
    const found = await api.call<{ records?: { id: number; display_name?: string }[] }>(props.comodel, 'name_search', { name: text.value.trim(), limit: 20 })
    if (mine !== sequence) return
    items.value = (found.records ?? []).map((r) => ({ id: r.id, label: String(r.display_name ?? `#${r.id}`) }))
  } catch (error) {
    if (mine !== sequence) return
    items.value = []
    failure.value = describeError(error).message
  } finally {
    if (mine === sequence) loading.value = false
  }
}

function onInput(value: string | number) {
  text.value = String(value)
  open.value = true
  clearTimeout(timer)
  timer = setTimeout(search, 250)
}
function onFocus() {
  open.value = true
  void search()
}
function pick(item: { id: number; label: string }) {
  emit('update:modelValue', item.id)
  emit('picked', item)
  text.value = item.label
  open.value = false
}
function clear() {
  emit('update:modelValue', null)
  text.value = ''
  open.value = false
}
function onBlur() {
  setTimeout(() => {
    open.value = false
    text.value = props.modelValue === null || props.modelValue === undefined ? '' : props.label ?? `#${props.modelValue}`
  }, 180)
}
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="relative">
    <UInput
      :model-value="text"
      :placeholder="placeholder ?? 'พิมพ์ชื่อเพื่อค้นหา'"
      :aria-label="ariaLabel"
      :disabled="disabled"
      :loading="loading"
      autocomplete="off"
      class="w-full"
      @update:model-value="onInput"
      @focus="onFocus"
      @blur="onBlur"
    >
      <template v-if="modelValue !== null && modelValue !== undefined && !disabled" #trailing>
        <UButton color="neutral" variant="link" size="xs" icon="i-lucide-x" aria-label="ล้างค่าที่เลือก" @mousedown.prevent="clear" />
      </template>
    </UInput>
    <ul
      v-if="open"
      role="listbox"
      class="absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-md border border-default bg-default py-1 text-sm shadow-lg"
    >
      <li v-if="failure" class="px-3 py-2 text-error">
        {{ failure }}
      </li>
      <li v-else-if="!items.length && !loading" class="px-3 py-2 text-muted">
        ไม่พบรายการที่ตรงกับคำค้น
      </li>
      <li v-for="item in items" :key="item.id" role="option" :aria-selected="item.id === modelValue">
        <button type="button" class="block w-full px-3 py-1.5 text-left hover:bg-elevated" @mousedown.prevent="pick(item)">
          {{ item.label }}
        </button>
      </li>
    </ul>
  </div>
</template>
