<script setup lang="ts">
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui';
import type { MenuNode } from '~/composables/useAuthStore';

const open = defineModel<boolean>('open', { default: false });

const auth = useAuthStore();

function flattenMenuNodes(nodes: MenuNode[], parentPath?: string): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [];
  for (const node of nodes) {
    if (node.action) {
      items.push({
        label: node.name,
        suffix: parentPath,
        icon: 'i-lucide-layout-grid',
        to: `/app/${node.action}`,
      });
    }
    if (node.children.length > 0) {
      const nextParent = parentPath ? `${parentPath} / ${node.name}` : node.name;
      items.push(...flattenMenuNodes(node.children, nextParent));
    }
  }
  return items;
}

const groups = computed<CommandPaletteGroup<CommandPaletteItem>[]>(() => {
  const result: CommandPaletteGroup<CommandPaletteItem>[] = [];

  const workspaceItems = flattenMenuNodes(auth.menus.value);
  if (workspaceItems.length > 0) {
    result.push({
      id: 'workspace',
      label: 'Workspace',
      items: workspaceItems,
    });
  }

  if (auth.isAdmin.value) {
    result.push({
      id: 'admin-studio',
      label: 'Admin & Studio',
      items: [
        {
          label: 'Studio Home',
          icon: 'i-lucide-layout-dashboard',
          to: '/app',
        },
        {
          label: 'Models',
          icon: 'i-lucide-database',
          to: '/studio/models',
        },
        {
          label: 'Views',
          icon: 'i-lucide-panels-top-left',
          to: '/studio/views',
        },
        {
          label: 'Studio Copilot',
          icon: 'i-lucide-sparkles',
          to: '/studio/copilot',
        },
        {
          label: 'Pack Marketplace',
          icon: 'i-lucide-package',
          to: '/studio/marketplace',
        },
        {
          label: 'Roles',
          icon: 'i-lucide-shield-check',
          to: '/admin/roles',
        },
        {
          label: 'Users',
          icon: 'i-lucide-users',
          to: '/admin/users',
        },
        {
          label: 'Company',
          icon: 'i-lucide-building-2',
          to: '/admin/company',
        },
        {
          label: 'Billing',
          icon: 'i-lucide-credit-card',
          to: '/admin/billing',
        },
        {
          label: 'Tenant Control Plane',
          icon: 'i-lucide-server-cog',
          to: '/platform/tenants',
        },
      ],
    });
  }

  result.push({
    id: 'quick-actions',
    label: 'Quick Actions',
    items: [
      {
        label: 'Payment Reconciliation',
        icon: 'i-lucide-landmark',
        to: '/app/reconciliation',
      },
      {
        label: 'Security Settings',
        icon: 'i-lucide-lock',
        to: '/settings/security',
      },
      {
        label: 'Sign out',
        icon: 'i-lucide-log-out',
        onSelect: () => {
          void auth.logout();
        },
      },
    ],
  });

  return result;
});
</script>

<template>
  <UDashboardSearch
    v-model:open="open"
    :groups="groups"
    placeholder="Search menus, studio, or actions..."
  />
</template>
