<script setup lang="ts">
definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

const auth = useAuthStore();
</script>

<template>
  <div class="p-6">
    <UPageCard
      title="Studio Home"
      description="Authenticated Nexa ERP workspace shell is ready."
    >
      <p class="text-sm text-muted">
        Signed in as {{ auth.me.value?.name || 'User' }}.
      </p>
    </UPageCard>
  </div>
</template>
