<script setup lang="ts">
import type { DropdownMenuItem, NavigationMenuItem } from '@nuxt/ui';
import type { MenuNode } from '~/composables/useAuthStore';

const auth = useAuthStore();
const { tenant } = useTenantResolver();

const sidebarOpen = ref(false);

const adminNavItems = computed<NavigationMenuItem[]>(() => {
  if (!auth.isAdmin.value) return [];
  return [
    {
      label: 'Admin Console',
      type: 'label',
    },
    {
      label: 'Studio Home',
      icon: 'i-lucide-layout-dashboard',
      to: '/app',
    },
    {
      label: 'Models & Fields',
      icon: 'i-lucide-database',
      to: '/studio/models',
    },
    {
      label: 'Views & Buttons',
      icon: 'i-lucide-panels-top-left',
      to: '/studio/views',
    },
    {
      label: 'Roles & Access',
      icon: 'i-lucide-shield-check',
      to: '/admin/roles',
    },
    {
      label: 'Users & Invites',
      icon: 'i-lucide-users',
      to: '/admin/users',
    },
    {
      label: 'Company & Packs',
      icon: 'i-lucide-building-2',
      to: '/admin/company',
    },
    {
      label: 'Plan & Billing',
      icon: 'i-lucide-credit-card',
      to: '/admin/billing',
    },
  ];
});

function mapMenuNode(node: MenuNode): NavigationMenuItem {
  return {
    label: node.name,
    to: node.action ? `/app/${node.action}` : undefined,
    children: node.children.length > 0 ? node.children.map(mapMenuNode) : undefined,
  };
}

const workspaceNavItems = computed<NavigationMenuItem[]>(() => {
  const mapped = auth.menus.value.map(mapMenuNode);
  if (mapped.length === 0) return [];
  return [
    {
      label: 'Workspace',
      type: 'label',
    },
    ...mapped,
  ];
});

const companyOptions = computed(() =>
  (auth.me.value?.companyIds ?? []).map((id) => ({
    label: `Company #${id}`,
    value: id,
  })),
);

const selectedCompany = computed({
  get: () => auth.activeCompany.value ?? undefined,
  set: (val: number | undefined) => {
    auth.setActiveCompany(val ?? null);
  },
});

const userMenuItems = computed<DropdownMenuItem[][]>(() => [
  [
    {
      label: auth.me.value?.name || 'Account',
      type: 'label',
    },
  ],
  [
    {
      label: 'Security Settings',
      icon: 'i-lucide-lock',
      to: '/settings/security',
    },
  ],
  [
    {
      label: 'Sign out',
      icon: 'i-lucide-log-out',
      color: 'error',
      onSelect: () => auth.logout(),
    },
  ],
]);
</script>

<template>
  <UDashboardGroup>
    <UDashboardSidebar
      v-model:open="sidebarOpen"
      collapsible
      resizable
      class="bg-elevated/25"
    >
      <template #header="{ collapsed }">
        <div class="flex items-center justify-between gap-2 w-full">
          <div v-if="!collapsed" class="flex items-center gap-2 min-w-0">
            <span class="font-semibold tracking-tight truncate">NEXA ERP</span>
            <UBadge
              :label="auth.me.value?.plan || 'Starter'"
              color="primary"
              variant="subtle"
              size="xs"
            />
          </div>
          <UDashboardSidebarCollapse />
        </div>
      </template>

      <template #default="{ collapsed }">
        <div class="flex flex-col gap-4">
          <UNavigationMenu
            v-if="adminNavItems.length > 0"
            :collapsed="collapsed"
            :items="adminNavItems"
            orientation="vertical"
          />

          <UNavigationMenu
            v-if="workspaceNavItems.length > 0"
            :collapsed="collapsed"
            :items="workspaceNavItems"
            orientation="vertical"
          />
        </div>
      </template>

      <template #footer="{ collapsed }">
        <div class="flex items-center justify-between gap-2 w-full">
          <UButton
            v-if="!collapsed"
            :label="tenant || 'default'"
            icon="i-lucide-globe"
            color="neutral"
            variant="ghost"
            size="xs"
            class="truncate"
          />
          <UColorModeButton size="xs" />
        </div>
      </template>
    </UDashboardSidebar>

    <UDashboardPanel>
      <template #header>
        <UDashboardNavbar>
          <template #leading>
            <UDashboardSidebarToggle />
          </template>

          <template #right>
            <div class="flex items-center gap-2">
              <USelectMenu
                v-if="companyOptions.length > 0"
                v-model="selectedCompany"
                :items="companyOptions"
                value-key="value"
                label-key="label"
                placeholder="Select company"
                size="sm"
                class="w-40"
              />

              <UDropdownMenu :items="userMenuItems">
                <UButton
                  :label="auth.me.value?.name || 'User'"
                  icon="i-lucide-user"
                  trailing-icon="i-lucide-chevron-down"
                  color="neutral"
                  variant="ghost"
                  size="sm"
                />
              </UDropdownMenu>
            </div>
          </template>
        </UDashboardNavbar>
      </template>

      <template #body>
        <slot />
      </template>
    </UDashboardPanel>
  </UDashboardGroup>
</template>
