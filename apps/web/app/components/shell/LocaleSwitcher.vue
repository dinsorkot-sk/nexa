<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';

withDefaults(
  defineProps<{
    size?: 'xs' | 'sm' | 'md';
  }>(),
  {
    size: 'sm',
  },
);

const { locale, setLocale, availableLocales } = useI18n();

const currentShortLabel = computed(() => (locale.value === 'th' ? 'TH' : 'EN'));

const items = computed<DropdownMenuItem[][]>(() => [
  availableLocales.map((item) => ({
    label: item.label,
    icon: locale.value === item.code ? 'i-lucide-check' : 'i-lucide-globe',
    onSelect: () => setLocale(item.code),
  })),
]);
</script>

<template>
  <UDropdownMenu :items="items">
    <UButton
      :label="currentShortLabel"
      icon="i-lucide-languages"
      color="neutral"
      variant="ghost"
      :size="size"
      aria-label="Switch language"
    />
  </UDropdownMenu>
</template>
