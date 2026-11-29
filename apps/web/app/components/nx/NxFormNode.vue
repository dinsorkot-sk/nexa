<script setup lang="ts">
import type { RecordForm } from '../../composables/useRecordForm'
import type { ViewNode } from '../../composables/useEngineApi'

/**
 * Draws a node of a form arch and its children: `sheet` and `form` stack their children, `group` is a titled block laid
 * out in two columns, `notebook` shows one `page` at a time, `field` is a labelled value, `separator` a rule and `label`
 * a line of text. `header` (the buttons) is drawn by the page. A tag the screen does not know is skipped.
 */
const props = defineProps<{ node: ViewNode; form: RecordForm; groupTitle?: string }>()

const KNOWN = new Set(['form', 'sheet', 'group', 'notebook', 'page', 'field', 'separator', 'label', 'header', 'button'])
if (import.meta.dev && !KNOWN.has(props.node.tag)) console.warn(`[nx] unknown form tag '${props.node.tag}' skipped`)

const attrString = (key: string) => (typeof props.node.attrs?.[key] === 'string' ? (props.node.attrs[key] as string) : undefined)
const pages = computed(() => (props.node.children ?? []).filter((c) => c.tag === 'page'))
const current = ref(0)
</script>

<template>
  <template v-if="node.tag === 'field'">
    <NxFormField :node="node" :form="form" :group-title="groupTitle" />
  </template>
  <template v-else-if="node.tag === 'group'">
    <section class="space-y-3 rounded-md border border-default p-4">
      <h2 v-if="attrString('string')" class="text-sm font-semibold text-highlighted">
        {{ attrString('string') }}
      </h2>
      <div class="grid gap-4 md:grid-cols-2">
        <NxFormNode v-for="(child, index) in node.children ?? []" :key="index" :node="child" :form="form" :group-title="attrString('string')" />
      </div>
    </section>
  </template>
  <template v-else-if="node.tag === 'notebook'">
    <div class="space-y-3 md:col-span-2">
      <div role="tablist" class="flex gap-1 border-b border-default">
        <button
          v-for="(page, index) in pages"
          :key="index"
          type="button"
          role="tab"
          :aria-selected="current === index"
          class="px-3 py-2 text-sm"
          :class="current === index ? 'border-b-2 border-primary font-medium text-highlighted' : 'text-muted'"
          @click="current = index"
        >
          {{ (page.attrs?.string as string) ?? 'หน้า' }}
        </button>
      </div>
      <div v-if="pages[current]" role="tabpanel" class="space-y-4">
        <NxFormNode v-for="(child, index) in pages[current]!.children ?? []" :key="index" :node="child" :form="form" />
      </div>
    </div>
  </template>
  <template v-else-if="node.tag === 'separator'">
    <hr class="border-default md:col-span-2">
  </template>
  <template v-else-if="node.tag === 'label'">
    <p class="text-sm text-muted md:col-span-2">
      {{ attrString('string') }}
    </p>
  </template>
  <template v-else-if="node.tag === 'form' || node.tag === 'sheet' || node.tag === 'page'">
    <div class="space-y-4">
      <NxFormNode v-for="(child, index) in node.children ?? []" :key="index" :node="child" :form="form" />
    </div>
  </template>
</template>
