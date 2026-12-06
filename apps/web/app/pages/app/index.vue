<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import type { MenuNode } from '~/composables/useAuthStore';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

useSeoMeta({
  title: 'Studio Home — Nexa ERP',
});

interface StudioModelsResponse {
  models: Array<{
    name: string;
    description?: string;
  }>;
}

interface FlatMenuRow {
  xmlId: string;
  name: string;
  group: string | null;
  action: string;
  sequence: number;
}

const api = useApi();
const auth = useAuthStore();

const {
  data: modelsData,
  pending: modelsPending,
  error: modelsError,
  refresh: refreshModels,
} = await useAsyncData<StudioModelsResponse>(
  'studio-home-models',
  async () => {
    if (!auth.isAdmin.value) {
      return { models: [] };
    }
    return await api.get<StudioModelsResponse>('/studio/models');
  },
  { watch: [() => auth.isAdmin.value] },
);

const menusPending = ref(false);
const menusError = ref<string | null>(null);

function flattenMenus(nodes: MenuNode[], parentPath: string[] = []): FlatMenuRow[] {
  const rows: FlatMenuRow[] = [];
  const sorted = [...nodes].sort((a, b) => a.sequence - b.sequence);
  for (const node of sorted) {
    if (node.action) {
      rows.push({
        xmlId: node.xmlId,
        name: node.name,
        group: parentPath.length > 0 ? parentPath.join(' / ') : null,
        action: node.action,
        sequence: node.sequence,
      });
    }
    if (node.children.length > 0) {
      rows.push(...flattenMenus(node.children, [...parentPath, node.name]));
    }
  }
  return rows;
}

const flatMenus = computed<FlatMenuRow[]>(() => flattenMenus(auth.menus.value));
const modelsCount = computed(() => modelsData.value?.models.length ?? 0);
const pending = computed(() => menusPending.value || (auth.isAdmin.value && modelsPending.value));

const fetchError = computed(() => {
  if (menusError.value) return menusError.value;
  if (auth.isAdmin.value && modelsError.value) {
    return modelsError.value instanceof Error
      ? modelsError.value.message
      : 'Unable to load Studio models.';
  }
  return null;
});

const columns: TableColumn<FlatMenuRow>[] = [
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'action', header: 'Action XML ID' },
  { id: 'open', header: '' },
];

async function refreshWorkspace(): Promise<void> {
  menusError.value = null;
  menusPending.value = true;
  try {
    await auth.fetchMenus();
  } catch (err: unknown) {
    menusError.value = err instanceof Error ? err.message : 'Unable to load workspace menus.';
  } finally {
    menusPending.value = false;
  }

  if (auth.isAdmin.value) {
    await refreshModels();
  }
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">
          Studio-First Workspace
        </h1>
        <p class="text-sm text-muted">
          Signed in as {{ auth.me.value?.name || 'User' }}.
        </p>
      </div>

      <UButton
        label="Refresh"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="ghost"
        size="sm"
        :loading="pending"
        @click="refreshWorkspace"
      />
    </div>

    <UAlert
      v-if="fetchError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to load workspace data"
      :description="fetchError"
    >
      <template #actions>
        <UButton
          label="Retry"
          color="error"
          variant="outline"
          size="xs"
          :loading="pending"
          @click="refreshWorkspace"
        />
      </template>
    </UAlert>

    <UPageGrid>
      <UPageCard
        v-if="auth.isAdmin.value"
        :title="`Models (${modelsCount})`"
        description="Manage custom models, fields, and relations."
        icon="i-lucide-database"
      >
        <template #footer>
          <UButton
            label="Open Models"
            to="/studio/models"
            trailing-icon="i-lucide-arrow-right"
            color="primary"
            variant="subtle"
            size="sm"
          />
        </template>
      </UPageCard>

      <UPageCard
        :title="`Active Menus (${flatMenus.length})`"
        :description="
          auth.isAdmin.value
            ? 'Configure workspace navigation, views, and actions.'
            : 'Available workspace modules and quick links.'
        "
        icon="i-lucide-panels-top-left"
      >
        <template v-if="auth.isAdmin.value" #footer>
          <UButton
            label="Open Views"
            to="/studio/views"
            trailing-icon="i-lucide-arrow-right"
            color="neutral"
            variant="subtle"
            size="sm"
          />
        </template>
      </UPageCard>

      <UPageCard
        title="Company & Starter Packs"
        :description="
          auth.activeCompany.value !== null
            ? `Active company #${auth.activeCompany.value} · Thai v1 Ready`
            : 'Configure company profile and starter packs.'
        "
        icon="i-lucide-building-2"
      >
        <template v-if="auth.isAdmin.value" #footer>
          <UButton
            label="Setup"
            to="/admin/company"
            trailing-icon="i-lucide-arrow-right"
            color="neutral"
            variant="subtle"
            size="sm"
          />
        </template>
      </UPageCard>
    </UPageGrid>

    <UCard>
      <template #header>
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-semibold">
              Quick Launch
            </h2>
            <p class="text-xs text-muted">
              Workspace actions from your active menu tree.
            </p>
          </div>
          <UBadge
            :label="`${flatMenus.length} items`"
            color="neutral"
            variant="subtle"
            size="xs"
            class="font-mono nexa-tabular"
          />
        </div>
      </template>

      <UEmpty
        v-if="flatMenus.length === 0 && !pending"
        icon="i-lucide-compass"
        title="No workspace menus yet"
        :description="
          auth.isAdmin.value
            ? 'Install a starter pack or configure company settings to populate your workspace.'
            : 'Ask your administrator to configure workspace menus and starter packs.'
        "
      >
        <template v-if="auth.isAdmin.value" #actions>
          <UButton
            label="Go to Company & Packs"
            to="/admin/company"
            trailing-icon="i-lucide-arrow-right"
            color="primary"
          />
        </template>
      </UEmpty>

      <template v-else>
        <div class="hidden sm:block">
          <UTable :data="flatMenus" :columns="columns" :loading="pending">
            <template #name-cell="{ row }">
              <div>
                <p class="font-medium text-sm">
                  {{ row.original.name }}
                </p>
                <p v-if="row.original.group" class="text-xs text-muted">
                  {{ row.original.group }}
                </p>
              </div>
            </template>

            <template #action-cell="{ row }">
              <code class="text-xs text-muted">{{ row.original.action }}</code>
            </template>

            <template #open-cell="{ row }">
              <div class="flex justify-end">
                <UButton
                  label="Open"
                  :to="`/app/${row.original.action}`"
                  trailing-icon="i-lucide-arrow-right"
                  color="primary"
                  variant="subtle"
                  size="xs"
                />
              </div>
            </template>
          </UTable>
        </div>

        <div class="flex flex-col gap-2 sm:hidden">
          <UCard v-for="item in flatMenus" :key="item.xmlId">
            <div class="flex flex-col gap-3">
              <div>
                <p class="font-medium text-sm">
                  {{ item.name }}
                </p>
                <p v-if="item.group" class="text-xs text-muted">
                  {{ item.group }}
                </p>
                <code class="text-xs text-muted">{{ item.action }}</code>
              </div>

              <UButton
                label="Open"
                :to="`/app/${item.action}`"
                trailing-icon="i-lucide-arrow-right"
                color="primary"
                variant="subtle"
                size="xs"
                block
              />
            </div>
          </UCard>
        </div>
      </template>
    </UCard>
  </div>
</template>
