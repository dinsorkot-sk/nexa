<script setup lang="ts">
definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Plan & Billing — Nexa ERP',
});

interface PlatformTenantResponse {
  slug: string;
  name: string;
  plan: string;
  status: 'active' | 'trial' | 'suspended' | string;
  trialEndsAt?: string | null;
  limits: {
    users: number | null;
    companies: number | null;
  };
  usage: {
    users: number;
    companies: number;
  };
}

const api = useApi();
const { formatNumber, formatDate } = useFormatters();

const { data, pending, error, refresh } = await useAsyncData<PlatformTenantResponse>(
  'platform-tenant',
  () => api.get<PlatformTenantResponse>('/platform/tenant'),
);

const planLabel = computed(() => {
  const plan = (data.value?.plan || 'starter').toLowerCase();
  if (plan === 'pro') return 'Pro';
  if (plan === 'enterprise') return 'Enterprise';
  return 'Starter';
});

const statusBadge = computed<{
  label: string;
  color: 'success' | 'warning' | 'error' | 'neutral';
}>(() => {
  const status = (data.value?.status || '').toLowerCase();
  if (status === 'suspended') {
    return { label: 'Suspended', color: 'error' };
  }
  if (status === 'trial') {
    return { label: 'Trial', color: 'warning' };
  }
  if (status === 'active') {
    return { label: 'Active', color: 'success' };
  }
  return { label: data.value?.status || 'Unknown', color: 'neutral' };
});

function computeProgressMax(limit: number | null | undefined, current: number): number {
  if (typeof limit === 'number' && limit > 0) {
    return limit;
  }
  return Math.max(current, 1);
}

function formatUsageText(current: number, limit: number | null | undefined): string {
  const currentText = formatNumber(current, 0);
  if (typeof limit === 'number' && limit > 0) {
    return `${currentText} / ${formatNumber(limit, 0)}`;
  }
  return `${currentText} / Unlimited`;
}
</script>

<template>
  <UDashboardPanel id="admin-billing">
    <template #header>
      <UDashboardNavbar title="Plan & Billing">
        <template #leading>
          <UDashboardSidebarToggle />
        </template>

        <template #right>
          <UButton
            label="Refresh"
            icon="i-lucide-refresh-cw"
            color="neutral"
            variant="ghost"
            :loading="pending"
            @click="refresh()"
          />
          <UButton
            label="Change Plan"
            to="/pricing"
            color="primary"
            trailing-icon="i-lucide-arrow-right"
          />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="p-6 max-w-4xl space-y-6">
        <UAlert
          v-if="error"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load billing details"
          :description="error.message || 'Please try again.'"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="error"
              variant="outline"
              size="xs"
              @click="refresh()"
            />
          </template>
        </UAlert>

        <UAlert
          v-else-if="data?.status === 'suspended'"
          color="error"
          variant="subtle"
          icon="i-lucide-shield-alert"
          title="Workspace Suspended"
          description="This tenant workspace is currently suspended. Upgrade your plan or contact support to restore full access."
        />

        <UAlert
          v-else-if="data?.status === 'trial'"
          color="warning"
          variant="subtle"
          icon="i-lucide-clock"
          title="Trial Period Active"
          :description="
            data?.trialEndsAt
              ? `Your trial ends on ${formatDate(data.trialEndsAt)}. Choose a plan before your trial expires.`
              : 'Your workspace is currently on a free trial. Choose a plan anytime from Pricing.'
          "
        />

        <UCard v-if="pending && !data">
          <div class="space-y-4">
            <div class="h-6 w-48 rounded bg-elevated animate-pulse" />
            <div class="h-4 w-full rounded bg-elevated animate-pulse" />
            <div class="h-4 w-2/3 rounded bg-elevated animate-pulse" />
          </div>
        </UCard>

        <UCard v-else-if="data">
          <template #header>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 class="text-lg font-semibold">
                  {{ data.name || data.slug }}
                </h2>
                <p class="text-sm text-muted">
                  Workspace slug: <span class="font-mono">{{ data.slug }}</span>
                </p>
              </div>

              <div class="flex items-center gap-2">
                <UBadge
                  :label="`${planLabel} Plan`"
                  color="primary"
                  variant="subtle"
                />
                <UBadge
                  :label="statusBadge.label"
                  :color="statusBadge.color"
                  variant="subtle"
                />
              </div>
            </div>
          </template>

          <div class="grid gap-6 sm:grid-cols-2">
            <div class="space-y-2">
              <div class="flex items-center justify-between text-sm">
                <span class="font-medium">Users</span>
                <span class="text-muted">
                  {{ formatUsageText(data.usage.users, data.limits.users) }}
                </span>
              </div>
              <UProgress
                :model-value="data.usage.users"
                :max="computeProgressMax(data.limits.users, data.usage.users)"
                aria-label="Users usage"
              />
            </div>

            <div class="space-y-2">
              <div class="flex items-center justify-between text-sm">
                <span class="font-medium">Companies</span>
                <span class="text-muted">
                  {{ formatUsageText(data.usage.companies, data.limits.companies) }}
                </span>
              </div>
              <UProgress
                :model-value="data.usage.companies"
                :max="computeProgressMax(data.limits.companies, data.usage.companies)"
                aria-label="Companies usage"
              />
            </div>
          </div>

          <template #footer>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <p class="text-sm text-muted">
                Need higher user or company limits?
              </p>
              <UButton
                label="Compare & Change Plan"
                to="/pricing"
                color="primary"
                variant="outline"
              />
            </div>
          </template>
        </UCard>
      </div>
    </template>
  </UDashboardPanel>
</template>
