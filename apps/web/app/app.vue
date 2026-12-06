<script setup lang="ts">
const { locale, uiLocale } = useI18n();

useHead({
  htmlAttrs: {
    lang: locale,
  },
});
</script>

<template>
  <UApp :locale="uiLocale">
    <NuxtLoadingIndicator />
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>
