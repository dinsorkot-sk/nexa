<script setup lang="ts">
import type { FooterColumn, NavigationMenuItem } from '@nuxt/ui';

const navItems: NavigationMenuItem[] = [
  { label: 'Features', to: '/#features' },
  { label: 'Pricing', to: '/pricing' },
  { label: 'Docs', to: '/docs' },
  { label: 'Updates', to: '/updates' },
];

const footerColumns: FooterColumn[] = [
  {
    label: 'Product',
    children: [
      { label: 'Features', to: '/#features' },
      { label: 'Pricing', to: '/pricing' },
      { label: 'Workspace', to: '/app' },
    ],
  },
  {
    label: 'Resources',
    children: [
      { label: 'Documentation', to: '/docs' },
      { label: 'Updates & Changelog', to: '/updates' },
      { label: 'Sign in', to: '/login' },
      { label: 'Sign up', to: '/signup' },
    ],
  },
  {
    label: 'Legal',
    children: [
      { label: 'Privacy Policy', to: '/docs' },
      { label: 'Terms of Service', to: '/docs' },
    ],
  },
];
</script>

<template>
  <div class="min-h-screen flex flex-col">
    <UHeader to="/">
      <template #title>
        <NexaBrandMark size="sm" />
      </template>

      <UNavigationMenu :items="navItems" />

      <template #right>
        <UColorModeButton />
        <UButton label="Sign in" to="/login" color="neutral" variant="ghost" />
        <UButton label="Sign up" to="/signup" color="primary" />
      </template>

      <template #body>
        <UNavigationMenu :items="navItems" orientation="vertical" class="-mx-2.5" />
      </template>
    </UHeader>

    <UMain class="flex-1">
      <slot />
    </UMain>

    <UFooter>
      <template #left>
        <div class="flex flex-col gap-0.5">
          <span class="font-mono text-[11px] tracking-wider text-cobalt-600 dark:text-cobalt-400">
            // ERP_FOR_THAI_SME
          </span>
          <p class="text-sm text-muted">
            &copy; {{ new Date().getFullYear() }} Nexa ERP. All rights reserved.
          </p>
        </div>
      </template>

      <UFooterColumns :columns="footerColumns" />

      <template #right>
        <UColorModeButton />
      </template>
    </UFooter>
  </div>
</template>
