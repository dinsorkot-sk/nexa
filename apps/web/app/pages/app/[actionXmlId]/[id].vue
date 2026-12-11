<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';
import type { One2ManyCommand } from '~/components/record/One2ManyTable.vue';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

interface ViewNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: ViewNode[];
}

interface ActionResponse {
  xmlId: string;
  type: string;
  name: string;
  model?: string;
  domain?: unknown[];
  context?: Record<string, unknown>;
}

interface ButtonState {
  enabled: boolean;
  reason?: 'guard' | 'access' | 'blocked' | 'error';
  message?: string;
}

interface ButtonInfo {
  name: string | null;
  action: string | null;
  method: string | null;
  guard: string | null;
  records?: Record<number, ButtonState>;
}

interface FormSection {
  id: string;
  title?: string;
  fields: Array<{ name: string; readonly?: boolean; groups?: string[] }>;
}

interface NotebookTab {
  label: string;
  slot: string;
  sections: FormSection[];
}

const route = useRoute();
const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const config = useRuntimeConfig();
const { tenant } = useTenantResolver();
const { formatDate } = useFormatters();
const { t } = useI18n();
const { setArchived } = useArchive();

const actionXmlId = computed(() => String(route.params.actionXmlId || ''));
const rawId = computed(() => String(route.params.id || ''));
const isNew = computed(() => rawId.value === 'new');
const numericId = computed(() => {
  if (isNew.value) return null;
  const n = Number(rawId.value);
  return Number.isInteger(n) && n > 0 ? n : null;
});

const loading = ref(true);
const saving = ref(false);
const printing = ref(false);
const buttonRunning = ref<string | null>(null);
const loadError = ref<string | null>(null);
const formError = ref<string | null>(null);

const actionMeta = ref<ActionResponse | null>(null);
const modelName = computed(() => actionMeta.value?.model || '');
const viewArch = ref<ViewNode | null>(null);
const fieldsMeta = ref<Record<string, FieldMeta>>({});
const formValues = ref<Record<string, unknown>>({});
const o2mCommands = ref<Record<string, One2ManyCommand[]>>({});
const buttons = ref<ButtonInfo[]>([]);

// Archive: the flag field is only known for a model that opted in (fields_get marks it). It is never part of a save; the
// Archive / Unarchive button is the only way to change it from this page.
const archiveField = computed(() => archiveFieldOf(fieldsMeta.value));
const isArchived = computed(() => !isNew.value && isArchivedRow(formValues.value, archiveField.value));
const archiveConfirmOpen = ref(false);
const archiving = ref(false);
// Archiving reloads the form, so it waits for a save instead of dropping edits that were not saved
const formDirty = ref(false);
const hasUnsavedChanges = computed(
  () => formDirty.value || Object.values(o2mCommands.value).some((cmds) => cmds.length > 0),
);
const archiveButton = computed(() => archiveButtonState({
  archiving: archiving.value,
  saving: saving.value,
  loading: loading.value,
  buttonRunning: buttonRunning.value,
  unsaved: hasUnsavedChanges.value,
}));

// Workflow confirmation modal
const confirmModalOpen = ref(false);
const pendingButton = ref<ButtonInfo | null>(null);

useSeoMeta({
  title: () => {
    const titlePrefix = isNew.value
      ? `New ${actionMeta.value?.name || ''}`
      : String(formValues.value.display_name || formValues.value.name || `#${numericId.value ?? ''}`);
    return `${titlePrefix} — Nexa ERP`;
  },
});

function nodeGroups(node: ViewNode): string[] | undefined {
  const g = node.attrs?.groups;
  return Array.isArray(g) ? g.filter((x): x is string => typeof x === 'string') : undefined;
}

function isUserInGroups(groups?: string[]): boolean {
  if (!groups || groups.length === 0) return true;
  const userGroups = auth.me.value?.groups ?? [];
  return groups.some((g) => userGroups.includes(g));
}

function collectAllArchFields(node: ViewNode | null, out: string[] = []): string[] {
  if (!node) return out;
  if (node.tag === 'field' && typeof node.attrs?.name === 'string') {
    if (!out.includes(node.attrs.name)) {
      out.push(node.attrs.name);
    }
  }
  for (const child of node.children ?? []) {
    collectAllArchFields(child, out);
  }
  return out;
}

function collectSectionsFromNode(node: ViewNode, prefix: string): FormSection[] {
  const sections: FormSection[] = [];
  let looseFields: FormSection['fields'] = [];
  let idx = 0;

  const flushLoose = () => {
    if (looseFields.length > 0) {
      sections.push({ id: `${prefix}-loose-${++idx}`, fields: looseFields });
      looseFields = [];
    }
  };

  for (const child of node.children ?? []) {
    if (!isUserInGroups(nodeGroups(child))) continue;

    if (child.tag === 'field' && typeof child.attrs?.name === 'string') {
      looseFields.push({
        name: child.attrs.name,
        readonly: Boolean(child.attrs.readonly),
        groups: nodeGroups(child),
      });
    } else if (child.tag === 'group') {
      flushLoose();
      const title = typeof child.attrs?.string === 'string' ? child.attrs.string : undefined;
      const groupFields: FormSection['fields'] = [];
      const nestedSections: FormSection[] = [];

      for (const grand of child.children ?? []) {
        if (!isUserInGroups(nodeGroups(grand))) continue;
        if (grand.tag === 'field' && typeof grand.attrs?.name === 'string') {
          groupFields.push({
            name: grand.attrs.name,
            readonly: Boolean(grand.attrs.readonly),
            groups: nodeGroups(grand),
          });
        } else if (grand.tag === 'group') {
          nestedSections.push(...collectSectionsFromNode(grand, `${prefix}-g-${++idx}`));
        }
      }

      if (groupFields.length > 0) {
        sections.push({ id: `${prefix}-group-${++idx}`, title, fields: groupFields });
      }
      sections.push(...nestedSections);
    } else if (child.tag === 'sheet') {
      flushLoose();
      sections.push(...collectSectionsFromNode(child, `${prefix}-sheet-${++idx}`));
    }
  }

  flushLoose();
  return sections;
}

const mainSections = computed<FormSection[]>(() => {
  if (!viewArch.value) return [];
  const rootChildren = viewArch.value.children ?? [];
  const sheet = rootChildren.find((c) => c.tag === 'sheet');
  const container: ViewNode = sheet ?? {
    tag: 'form',
    children: rootChildren.filter((c) => c.tag !== 'header' && c.tag !== 'notebook'),
  };
  const filtered: ViewNode = {
    ...container,
    children: (container.children ?? []).filter((c) => c.tag !== 'notebook' && c.tag !== 'header'),
  };
  return collectSectionsFromNode(filtered, 'main');
});

const notebookTabs = computed<NotebookTab[]>(() => {
  if (!viewArch.value) return [];
  const findNotebook = (node: ViewNode): ViewNode | undefined => {
    if (node.tag === 'notebook') return node;
    for (const child of node.children ?? []) {
      const found = findNotebook(child);
      if (found) return found;
    }
    return undefined;
  };
  const nb = findNotebook(viewArch.value);
  if (!nb) return [];
  return (nb.children ?? [])
    .filter((c) => c.tag === 'page' && isUserInGroups(nodeGroups(c)))
    .map((pageNode, i) => ({
      label: String(pageNode.attrs?.string || `Tab ${i + 1}`),
      slot: `tab-${i}`,
      sections: collectSectionsFromNode(pageNode, `tab-${i}`),
    }));
});

const statusFieldName = computed(() => {
  if (fieldsMeta.value.state?.type === 'selection') return 'state';
  if (fieldsMeta.value.status?.type === 'selection') return 'status';
  return null;
});

const statusLabel = computed(() => {
  if (!statusFieldName.value) return null;
  const val = formValues.value[statusFieldName.value];
  if (val === null || val === undefined) return null;
  const sel = fieldsMeta.value[statusFieldName.value]?.selection;
  const found = sel?.find(([k]) => k === String(val));
  return found ? found[1] : String(val);
});

const hasChatter = computed(() => !isNew.value && numericId.value !== null && 'message_ids' in fieldsMeta.value);

async function loadButtons(): Promise<void> {
  if (isNew.value || numericId.value === null || !modelName.value) {
    buttons.value = [];
    return;
  }
  try {
    const res = await api.post<{ buttons: ButtonInfo[] }>(`/ui/buttons/${modelName.value}`, {
      ids: [numericId.value],
    });
    buttons.value = res.buttons ?? [];
  } catch {
    buttons.value = [];
  }
}

async function loadForm(): Promise<void> {
  if (!actionXmlId.value) return;
  if (!isNew.value && numericId.value === null) {
    loadError.value = `Invalid record ID '${rawId.value}'.`;
    loading.value = false;
    return;
  }

  loading.value = true;
  loadError.value = null;
  formError.value = null;
  o2mCommands.value = {};
  formDirty.value = false;

  try {
    const action = await api.get<ActionResponse>(`/ui/action/${actionXmlId.value}`);
    actionMeta.value = action;
    if (!action.model) {
      loadError.value = `Action '${action.name}' does not target a model.`;
      return;
    }

    const [viewRes, fieldsRes] = await Promise.all([
      api.get<{ arch: ViewNode; fields: Record<string, FieldMeta> }>(`/ui/view/${action.model}/form`),
      api.post<{ fields: Record<string, FieldMeta> }>(`/model/${action.model}/fields_get`, {}),
    ]);

    viewArch.value = viewRes.arch;
    const merged: Record<string, FieldMeta> = { ...fieldsRes.fields, ...viewRes.fields };
    fieldsMeta.value = merged;

    const archFieldNames = collectAllArchFields(viewRes.arch).filter((f) => Boolean(merged[f]));

    if (isNew.value) {
      const defRes = await api.post<{ values: Record<string, unknown> }>(
        `/model/${action.model}/default_get`,
        { fields: archFieldNames },
      );
      const initial: Record<string, unknown> = {};
      for (const f of archFieldNames) {
        initial[f] = defRes.values?.[f] ?? (merged[f]?.type === 'boolean' ? false : null);
      }
      formValues.value = initial;
      buttons.value = [];
    } else if (numericId.value !== null) {
      const readFields = readFieldsWithFlag([...new Set([...archFieldNames, 'display_name', 'write_date'])].filter(
        (f) => f === 'display_name' || f === 'write_date' || Boolean(merged[f]),
      ), archiveFieldOf(merged));
      const [readRes] = await Promise.all([
        api.post<{ records: Array<Record<string, unknown>> }>(
          `/model/${action.model}/read`,
          { ids: [numericId.value], fields: readFields },
        ),
        loadButtons(),
      ]);
      const rec = readRes.records[0];
      if (!rec) {
        loadError.value = `Record #${numericId.value} was not found.`;
        return;
      }
      formValues.value = { ...rec };
    }
  } catch (err: unknown) {
    loadError.value = err instanceof Error ? err.message : 'Unable to load form.';
  } finally {
    loading.value = false;
  }
}

watch([actionXmlId, rawId], () => {
  void loadForm();
}, { immediate: true });

async function handleFieldChange(fieldName: string, nextVal: unknown): Promise<void> {
  formDirty.value = true;
  formValues.value = { ...formValues.value, [fieldName]: nextVal };
  if (!modelName.value) return;

  try {
    const res = await api.post<{ value: Record<string, unknown> }>(
      `/model/${modelName.value}/onchange`,
      { values: buildWritePayload(), field: fieldName },
    );
    if (res.value && Object.keys(res.value).length > 0) {
      formValues.value = { ...formValues.value, ...res.value };
    }
  } catch {
    // Keep user input intact if onchange fails
  }
}

function handleO2mChange(fieldName: string, commands: One2ManyCommand[]): void {
  o2mCommands.value = { ...o2mCommands.value, [fieldName]: commands };
}

function buildWritePayload(): Record<string, unknown> {
  return buildFormPayload(fieldsMeta.value, formValues.value, o2mCommands.value, archiveField.value);
}

async function handleSave(): Promise<void> {
  if (!modelName.value) return;
  saving.value = true;
  formError.value = null;
  try {
    const values = buildWritePayload();
    if (isNew.value) {
      const res = await api.post<{ ids: number[] }>(`/model/${modelName.value}/create`, { values });
      const createdId = res.ids[0];
      toast.add({ title: 'Record created', color: 'success' });
      if (createdId) {
        await navigateTo(`/app/${actionXmlId.value}/${createdId}`);
      }
    } else if (numericId.value !== null) {
      await api.post(`/model/${modelName.value}/write`, {
        ids: [numericId.value],
        values,
      });
      toast.add({ title: 'Changes saved', color: 'success' });
      await loadForm();
    }
  } catch (err: unknown) {
    // Preserve all unsaved formValues & o2mCommands on 422 / validation errors
    formError.value = err instanceof Error ? err.message : 'Unable to save record.';
  } finally {
    saving.value = false;
  }
}

function buttonState(btn: ButtonInfo): ButtonState {
  if (numericId.value === null) return { enabled: false };
  return btn.records?.[numericId.value] ?? { enabled: true };
}

function buttonKey(btn: ButtonInfo): string {
  return btn.action || btn.method || btn.name || 'btn';
}

function isDestructiveButton(btn: ButtonInfo): boolean {
  const text = `${btn.name || ''} ${btn.action || ''} ${btn.method || ''}`.toLowerCase();
  return /(post|cancel|reverse|confirm|delete|unlink|lock|close|done|void|reject)/.test(text);
}

function onButtonClick(btn: ButtonInfo): void {
  if (isDestructiveButton(btn)) {
    pendingButton.value = btn;
    confirmModalOpen.value = true;
    return;
  }
  void executeButton(btn);
}

async function executeButton(btn: ButtonInfo): Promise<void> {
  if (!modelName.value || numericId.value === null) return;
  const key = buttonKey(btn);
  buttonRunning.value = key;
  formError.value = null;
  confirmModalOpen.value = false;
  pendingButton.value = null;

  try {
    await api.post(`/model/${modelName.value}/button`, {
      ids: [numericId.value],
      ...(btn.action ? { action: btn.action } : { method: btn.method }),
    });
    toast.add({ title: `${btn.name || key} completed`, color: 'success' });
    await loadForm();
  } catch (err: unknown) {
    formError.value = err instanceof Error ? err.message : 'Action failed.';
  } finally {
    buttonRunning.value = null;
  }
}

async function runArchive(archived: boolean): Promise<void> {
  if (!modelName.value || numericId.value === null || !archiveField.value) return;
  if (archiveButton.value.disabled) return;
  archiving.value = true;
  formError.value = null;
  archiveConfirmOpen.value = false;
  try {
    await setArchived(modelName.value, archiveField.value, [numericId.value], archived);
    toast.add({ title: t(archived ? 'archive.archivedToast' : 'archive.unarchivedToast'), color: 'success' });
    await loadForm();
  } catch (err: unknown) {
    formError.value = err instanceof Error ? err.message : t('archive.failedTitle');
  } finally {
    archiving.value = false;
  }
}

async function handlePrintPdf(): Promise<void> {
  if (isNew.value || numericId.value === null) return;
  printing.value = true;
  formError.value = null;
  try {
    const baseURL = String(config.public.apiBase || '/api');
    const headers: Record<string, string> = {};
    if (auth.token.value) headers.Authorization = `Bearer ${auth.token.value}`;
    if (tenant.value) headers['x-nexa-tenant'] = tenant.value;

    const blob = await $fetch<Blob>(`/ui/action/${actionXmlId.value}/pdf`, {
      baseURL,
      method: 'POST',
      headers,
      body: { recordId: numericId.value },
      responseType: 'blob',
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${actionXmlId.value}-${numericId.value}.pdf`;
    link.click();
    URL.revokeObjectURL(url);
  } catch (err: unknown) {
    formError.value = err instanceof Error ? err.message : 'Unable to generate PDF.';
  } finally {
    printing.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5 p-6 max-w-6xl mx-auto w-full">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-3">
        <UButton
          label="Back"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="ghost"
          size="sm"
          :to="`/app/${actionXmlId}`"
        />
        <div>
          <div class="flex items-center gap-2">
            <h1 class="text-xl font-semibold tracking-tight">
              {{
                isNew
                  ? `New ${actionMeta?.name || 'Record'}`
                  : String(formValues.display_name || formValues.name || `#${numericId}`)
              }}
            </h1>
            <UBadge
              v-if="statusLabel"
              :label="statusLabel"
              color="primary"
              variant="subtle"
              size="sm"
            />
            <UBadge
              v-if="isArchived"
              :label="t('archive.archivedBadge')"
              color="warning"
              variant="subtle"
              size="sm"
            />
          </div>
          <p v-if="!isNew && formValues.write_date" class="text-xs text-muted">
            Last updated {{ formatDate(String(formValues.write_date), 'th-TH') }}
          </p>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <template v-if="!isNew && !loading && !loadError">
          <UButton
            v-for="btn in buttons"
            :key="buttonKey(btn)"
            :label="btn.name || buttonKey(btn)"
            size="sm"
            color="neutral"
            variant="outline"
            :disabled="!buttonState(btn).enabled || buttonRunning !== null"
            :loading="buttonRunning === buttonKey(btn)"
            :title="buttonState(btn).message"
            @click="onButtonClick(btn)"
          />

          <UButton
            v-if="archiveField"
            :label="isArchived ? t('archive.unarchive') : t('archive.archive')"
            :icon="isArchived ? 'i-lucide-archive-restore' : 'i-lucide-archive'"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="archiving"
            :disabled="archiveButton.disabled"
            :title="archiveButton.hint ? t(archiveButton.hint) : undefined"
            @click="isArchived ? runArchive(false) : (archiveConfirmOpen = true)"
          />

          <UButton
            label="Print"
            icon="i-lucide-printer"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="printing"
            @click="handlePrintPdf"
          />
        </template>

        <UButton
          v-if="!loading && !loadError"
          :label="isNew ? 'Create' : 'Save'"
          icon="i-lucide-save"
          color="primary"
          size="sm"
          :loading="saving"
          @click="handleSave"
        />
      </div>
    </div>

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Unable to load record"
      :description="loadError"
    >
      <template #actions>
        <UButton
          label="Retry"
          color="error"
          variant="outline"
          size="xs"
          @click="loadForm"
        />
      </template>
    </UAlert>

    <UAlert
      v-if="formError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      title="Validation or action error"
      :description="formError"
    />

    <UAlert
      v-if="isArchived && !loading && !loadError"
      color="warning"
      variant="subtle"
      icon="i-lucide-archive"
      :title="t('archive.archivedBadge')"
      :description="t('archive.archivedBanner')"
    />

    <UCard v-if="loading">
      <div class="flex items-center justify-center py-12 text-sm text-muted">
        Loading form...
      </div>
    </UCard>

    <template v-else-if="!loadError">
      <UCard>
        <div class="flex flex-col gap-6">
          <div v-for="section in mainSections" :key="section.id" class="flex flex-col gap-3">
            <h2 v-if="section.title" class="text-sm font-semibold text-muted border-b border-default pb-1">
              {{ section.title }}
            </h2>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <template v-for="item in section.fields" :key="item.name">
                <div
                  v-if="fieldsMeta[item.name]?.type === 'one2many'"
                  class="md:col-span-2"
                >
                  <One2ManyTable
                    :field-name="item.name"
                    :comodel="fieldsMeta[item.name]?.comodel || fieldsMeta[item.name]?.relation || ''"
                    :label="fieldsMeta[item.name]?.string || item.name"
                    :record-ids="Array.isArray(formValues[item.name]) ? (formValues[item.name] as number[]) : []"
                    :readonly="Boolean(item.readonly || fieldsMeta[item.name]?.readonly)"
                    @change="handleO2mChange"
                  />
                </div>

                <FieldInput
                  v-else-if="fieldsMeta[item.name]"
                  :field-name="item.name"
                  :field-meta="fieldsMeta[item.name]!"
                  :model-value="formValues[item.name]"
                  :disabled="Boolean(item.readonly) || item.name === archiveField"
                  :node-groups="item.groups"
                  @change="handleFieldChange"
                />
              </template>
            </div>
          </div>

          <UTabs
            v-if="notebookTabs.length > 0"
            :items="notebookTabs"
            class="w-full"
          >
            <template v-for="tab in notebookTabs" :key="tab.slot" #[tab.slot]>
              <div class="flex flex-col gap-4 pt-4">
                <div v-for="section in tab.sections" :key="section.id" class="flex flex-col gap-3">
                  <h3 v-if="section.title" class="text-sm font-semibold text-muted">
                    {{ section.title }}
                  </h3>
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <template v-for="item in section.fields" :key="item.name">
                      <div
                        v-if="fieldsMeta[item.name]?.type === 'one2many'"
                        class="md:col-span-2"
                      >
                        <One2ManyTable
                          :field-name="item.name"
                          :comodel="fieldsMeta[item.name]?.comodel || fieldsMeta[item.name]?.relation || ''"
                          :label="fieldsMeta[item.name]?.string || item.name"
                          :record-ids="Array.isArray(formValues[item.name]) ? (formValues[item.name] as number[]) : []"
                          :readonly="Boolean(item.readonly || fieldsMeta[item.name]?.readonly)"
                          @change="handleO2mChange"
                        />
                      </div>

                      <FieldInput
                        v-else-if="fieldsMeta[item.name]"
                        :field-name="item.name"
                        :field-meta="fieldsMeta[item.name]!"
                        :model-value="formValues[item.name]"
                        :disabled="Boolean(item.readonly) || item.name === archiveField"
                        :node-groups="item.groups"
                        @change="handleFieldChange"
                      />
                    </template>
                  </div>
                </div>
              </div>
            </template>
          </UTabs>
        </div>
      </UCard>

      <ChatterPanel
        v-if="hasChatter && numericId !== null"
        :model="modelName"
        :record-id="numericId"
      />
    </template>

    <UModal
      v-model:open="archiveConfirmOpen"
      :title="t('archive.confirmTitle')"
      :description="t('archive.confirmDescription')"
    >
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            :label="t('common.cancel')"
            color="neutral"
            variant="ghost"
            @click="archiveConfirmOpen = false"
          />
          <UButton
            :label="t('archive.archive')"
            color="warning"
            :loading="archiving"
            @click="runArchive(true)"
          />
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="confirmModalOpen"
      :title="`Confirm ${pendingButton?.name || 'Action'}`"
      description="This workflow transition may be irreversible. Do you want to continue?"
    >
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            @click="confirmModalOpen = false"
          />
          <UButton
            :label="pendingButton?.name || 'Confirm'"
            color="primary"
            :loading="buttonRunning !== null"
            @click="pendingButton && executeButton(pendingButton)"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
