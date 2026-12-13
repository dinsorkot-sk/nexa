<script setup lang="ts">
import type { NuxtError } from '#app';

const props = defineProps<{
  error: NuxtError;
}>();

const auth = useAuthStore();

const isForbidden = computed(() => props.error?.statusCode === 403);
const isNotFound = computed(() => props.error?.statusCode === 404);

const title = computed(() => {
  if (isForbidden.value) return 'Access Denied / ไม่มีสิทธิ์เข้าถึง';
  if (isNotFound.value) return 'Page Not Found';
  return 'Something went wrong';
});

const description = computed(() => {
  if (props.error?.statusMessage) return props.error.statusMessage;
  if (isForbidden.value) {
    return 'You do not have permission to access this resource. / คุณไม่มีสิทธิ์เข้าถึงข้อมูลหรือการทำรายการนี้';
  }
  if (isNotFound.value) {
    return 'The page you requested could not be found.';
  }
  return props.error?.message || 'An unexpected error occurred.';
});

const primaryRedirect = computed(() =>
  auth.isAuthenticated.value ? '/app' : '/',
);

const primaryLabel = computed(() =>
  auth.isAuthenticated.value ? 'Back to Workspace' : 'Back to Home',
);

async function handleRecover(): Promise<void> {
  await clearError({ redirect: primaryRedirect.value });
}

async function handleSignOut(): Promise<void> {
  auth.clearSession();
  await clearError({ redirect: '/login' });
}
</script>

<template>
  <UApp>
    <div class="min-h-screen flex items-center justify-center px-4 py-12">
      <UPageCard class="max-w-md w-full">
        <div class="flex flex-col gap-4">
          <div class="text-sm font-mono text-muted">
            Error {{ error?.statusCode || 500 }}
          </div>

          <UAlert
            :color="isForbidden ? 'warning' : 'error'"
            variant="subtle"
            :title="title"
            :description="description"
            :icon="isForbidden ? 'i-lucide-shield-alert' : 'i-lucide-alert-circle'"
          />

          <div class="flex items-center gap-2 pt-2">
            <UButton
              :label="primaryLabel"
              color="primary"
              @click="handleRecover"
            />
            <UButton
              v-if="auth.isAuthenticated.value && isForbidden"
              label="Sign out"
              color="neutral"
              variant="outline"
              @click="handleSignOut"
            />
          </div>
        </div>
      </UPageCard>
    </div>
  </UApp>
</template>
