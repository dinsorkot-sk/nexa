<script setup lang="ts">
import type { ShownButton } from '../../../../composables/useRecordForm'

defineOptions({ name: 'EmployeeFormPage' })
definePageMeta({ layout: 'app', middleware: 'employee-auth' })

/**
 * The form of one record of an action (`/app/a/<action>/<id>`, `new` to create): the layout comes from the form view the
 * engine serves for the model, the values from `read` with exactly those fields, the buttons from `ui/buttons`. Nothing
 * here names a model, field or button. Saving, deleting and pressing a button are the engine's decision: a refusal is
 * shown in Thai and the entered data stays.
 */
const route = useRoute()
const form = useRecordForm()

const actionKey = computed(() => String(route.params.action ?? ''))
const idParam = computed(() => String(route.params.id ?? ''))
const listPath = computed(() => `/app/a/${encodeURIComponent(actionKey.value)}`)

const pressing = ref<ShownButton | null>(null)
const confirmOpen = ref(false)
const deleteOpen = ref(false)
const working = ref(false)

const partialMessage = computed(() => {
  const parts: string[] = []
  if (form.removed.length) parts.push(`ซ่อน ${form.removed.length} ช่องที่คุณไม่มีสิทธิ์อ่านข้อมูลปลายทาง`)
  parts.push(...form.notes)
  return parts.join(' · ')
})
const shownState = computed(() => (form.state === 'success' && partialMessage.value ? 'partial' : form.state))
const title = computed(() => {
  const name = form.action?.info.name ?? ''
  return form.isNew() ? `${name} · สร้างใหม่` : `${name} · รายการที่ ${form.id}`
})

watch([actionKey, idParam], () => form.load(actionKey.value, idParam.value), { immediate: true })

async function save() {
  const wasNew = form.isNew()
  // a created record opens at its own address; when it could not be read back yet that waits for the retry
  if (await form.save() && wasNew && form.id !== null && !form.reloadFailed) {
    await navigateTo(`${listPath.value}/${form.id}`, { replace: true })
  }
}

async function retryReload() {
  await form.reloadNow()
  if (!form.reloadFailed && idParam.value === 'new' && form.id !== null) await navigateTo(`${listPath.value}/${form.id}`, { replace: true })
}

function cancel() {
  if (form.isNew()) void navigateTo(listPath.value)
  else form.cancelEdit()
}

function ask(button: ShownButton) {
  pressing.value = button
  if (form.confirmFor(button) === null) void run()
  else confirmOpen.value = true
}

async function run() {
  const button = pressing.value
  if (!button) return
  working.value = true
  await form.press(button)
  working.value = false
  confirmOpen.value = false
  pressing.value = null
}

async function removeIt() {
  working.value = true
  const done = await form.remove()
  working.value = false
  deleteOpen.value = false
  if (done) await navigateTo(listPath.value)
}

onBeforeRouteLeave(() => {
  if (form.editing && form.dirty() && import.meta.client) return window.confirm('ยังไม่ได้บันทึกการแก้ไข ออกจากหน้านี้และทิ้งข้อมูลที่กรอกไว้?')
  return true
})
</script>

<template>
  <section class="space-y-4">
    <NxState
      :state="shownState"
      :message="shownState === 'partial' ? partialMessage : form.message || undefined"
      @retry="form.load(actionKey, idParam)"
    >
      <div class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <UButton :to="listPath" color="neutral" variant="ghost" size="sm" icon="i-lucide-arrow-left" aria-label="กลับไปรายการ" />
            <h1 class="text-xl font-semibold text-highlighted">
              {{ title }}
            </h1>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <template v-if="form.editing">
              <UButton icon="i-lucide-save" label="บันทึก" :loading="form.saving" @click="save" />
              <UButton color="neutral" variant="outline" label="ยกเลิกการแก้ไข" :disabled="form.saving" @click="cancel" />
            </template>
            <template v-else>
              <UButton color="neutral" variant="outline" icon="i-lucide-pencil" label="แก้ไข" @click="form.startEdit()" />
              <UButton color="error" variant="outline" icon="i-lucide-trash-2" label="ลบ" @click="deleteOpen = true" />
            </template>
          </div>
        </div>

        <UAlert
          v-if="form.reloadFailed"
          color="warning"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          :title="form.reloadFailed"
          description="การเปลี่ยนแปลงถูกบันทึกในระบบแล้ว ไม่ต้องกรอกซ้ำ"
          :actions="[{ label: 'ลองโหลดใหม่', color: 'warning', variant: 'outline', onClick: retryReload }]"
        />
        <UAlert
          v-if="form.conflict"
          color="error"
          variant="subtle"
          icon="i-lucide-users"
          title="เอกสารนี้ถูกแก้ไขโดยผู้อื่นแล้ว"
          description="ยังไม่ได้บันทึกการแก้ไขของคุณ ค่าที่คุณกรอกยังอยู่ในฟอร์มให้ดูหรือคัดลอกได้ เมื่อโหลดใหม่ ระบบจะแสดงค่าล่าสุดและเก็บรายการที่คุณกรอกไว้ให้ดูใต้ชื่อเรื่อง ไม่เขียนทับให้เอง"
          :actions="[{ label: 'โหลดใหม่', color: 'error', variant: 'outline', onClick: () => form.reloadAfterConflict() }]"
        />
        <UAlert v-if="form.unsaved.length && !form.conflict" color="neutral" variant="subtle" icon="i-lucide-clipboard-list" title="ค่าที่คุณกรอกไว้ (ยังไม่ได้บันทึก)" :actions="[{ label: 'ปิด', color: 'neutral', variant: 'outline', onClick: () => form.dismissUnsaved() }]">
          <template #description>
            <ul class="mt-1 list-disc pl-5 text-sm">
              <li v-for="(item, index) in form.unsaved" :key="index">
                {{ item.label }}: {{ item.text }}
              </li>
            </ul>
          </template>
        </UAlert>
        <UAlert v-if="form.saveError && !form.conflict" color="error" variant="subtle" icon="i-lucide-circle-alert" title="ดำเนินการไม่สำเร็จ" :description="form.saveError" />

        <NxButtonBar
          v-if="!form.isNew()"
          :buttons="form.buttons()"
          :running="form.running"
          :failed="form.buttonsFailed"
          :loading="!form.buttonList && !form.buttonsFailed"
          @press="ask"
          @retry="form.loadButtons()"
        />

        <NxFormNode v-if="form.root && (form.isNew() || form.hasRecord())" :node="form.root" :form="form" />
      </div>
    </NxState>

    <NxConfirm
      :open="confirmOpen"
      :title="pressing ? `ยืนยัน: ${pressing.label}` : ''"
      :message="pressing ? form.confirmFor(pressing) ?? '' : ''"
      :confirm-label="pressing ? `ยืนยัน ${pressing.label}` : 'ยืนยัน'"
      :loading="working"
      @update:open="(v: boolean) => { confirmOpen = v; if (!v) pressing = null }"
      @confirm="run"
    />
    <NxConfirm
      :open="deleteOpen"
      title="ลบรายการนี้?"
      message="ลบรายการนี้ถาวร กู้คืนไม่ได้ ถ้ารายการถูกใช้อ้างอิงหรือลงบัญชีแล้ว ระบบจะไม่ให้ลบ"
      confirm-label="ลบรายการ"
      danger
      :loading="working"
      @update:open="(v: boolean) => (deleteOpen = v)"
      @confirm="removeIt"
    />
  </section>
</template>
