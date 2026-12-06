<script setup lang="ts">
definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div>
      <h1 class="text-xl font-semibold">Create workspace</h1>
      <p class="text-sm text-muted">
        Start a new Nexa ERP tenant workspace.
      </p>
    </div>

    <UAlert
      color="info"
      variant="subtle"
      title="Onboarding UI coming in S1"
      description="Tenant signup and plan selection will be wired in phase S1."
    />
  </div>
</template>
