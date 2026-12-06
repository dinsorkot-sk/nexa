<script setup lang="ts">
definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div>
      <h1 class="text-xl font-semibold">Sign in</h1>
      <p class="text-sm text-muted">
        Sign in to your Nexa ERP workspace.
      </p>
    </div>

    <UAlert
      color="info"
      variant="subtle"
      title="Auth UI coming in W2"
      description="Authentication forms will be wired in phase W2."
    />
  </div>
</template>
