<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui'
import type { MenuNode } from '../../composables/useEngineApi'

/**
 * The side menu of the employee app, drawn from the tree `GET ui/menus` returns for this user. The names, nesting and
 * order are the engine's; an entry with an action opens `/app/a/<action>`, an entry without one only groups its children.
 */
const props = defineProps<{ menus: MenuNode[] }>()

function toItem(node: MenuNode): NavigationMenuItem {
  const children = [...node.children].sort((a, b) => a.sequence - b.sequence).map(toItem)
  return {
    label: node.name,
    ...(node.action ? { to: `/app/a/${encodeURIComponent(node.action)}` } : {}),
    ...(children.length ? { children, defaultOpen: true } : {}),
  }
}

const items = computed<NavigationMenuItem[]>(() => [...props.menus].sort((a, b) => a.sequence - b.sequence).map(toItem))
</script>

<template>
  <UNavigationMenu :items="items" orientation="vertical" aria-label="เมนูหลัก" />
</template>
