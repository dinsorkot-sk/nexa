<script setup lang="ts">
import type { ButtonProps } from '@nuxt/ui';

definePageMeta({
  layout: 'default',
  middleware: [
    () => {
      const config = useRuntimeConfig();
      const url = useRequestURL();
      const host = url.hostname.toLowerCase();
      const baseDomain = String(config.public.baseDomain || 'nexa.app').toLowerCase();

      const isSubdomainLocked =
        (host.endsWith('.localhost') && host.slice(0, -'.localhost'.length).length > 0)
        || (
          host !== `www.${baseDomain}`
          && host.endsWith(`.${baseDomain}`)
          && host.slice(0, -(`.${baseDomain}`).length).length > 0
        );

      if (isSubdomainLocked) {
        const auth = useAuthStore();
        return navigateTo(auth.isAuthenticated.value ? '/app' : '/login', { replace: true });
      }
    },
  ],
});

useSeoMeta({
  title: 'Nexa ERP — No-Code ERP & Thai Accounting',
  description: 'Metadata-driven multi-tenant ERP and Thai VAT/WHT accounting platform built for growing teams.',
});

const heroLinks: ButtonProps[] = [
  {
    label: 'Start Free Workspace',
    to: '/signup',
    color: 'primary',
    size: 'lg',
    trailingIcon: 'i-lucide-arrow-right',
  },
  {
    label: 'View Pricing',
    to: '/pricing',
    color: 'neutral',
    variant: 'outline',
    size: 'lg',
  },
];

const features = [
  {
    icon: 'i-lucide-blocks',
    title: 'Studio Builder',
    description: 'Design custom models, fields, views, and workflow buttons without writing boilerplate code.',
  },
  {
    icon: 'i-lucide-receipt-text',
    title: 'Thai VAT & WHT',
    description: 'Built-in 7% VAT calculation, withholding tax certificates, and compliant tax invoice/credit note flows.',
  },
  {
    icon: 'i-lucide-book-open-check',
    title: 'Real-time Ledger',
    description: 'Multi-company general ledger with soft and hard lock dates, audit trails, and bank reconciliation.',
  },
  {
    icon: 'i-lucide-shield-check',
    title: 'Role & Record Security',
    description: 'Granular model ACLs, field-level permissions, record scope rules, and TOTP two-factor authentication.',
  },
  {
    icon: 'i-lucide-building-2',
    title: 'Multi-Company Ready',
    description: 'Manage multiple legal entities under one workspace with isolated company contexts and tax IDs.',
  },
  {
    icon: 'i-lucide-plug-zap',
    title: 'API & Portal Access',
    description: 'Issue scoped API keys for integrations and share token-protected portal documents with partners.',
  },
];

const ctaLinks: ButtonProps[] = [
  {
    label: 'Create Account',
    to: '/signup',
    color: 'primary',
    size: 'lg',
    trailingIcon: 'i-lucide-arrow-right',
  },
  {
    label: 'Compare Plans',
    to: '/pricing',
    color: 'neutral',
    variant: 'subtle',
    size: 'lg',
  },
];
</script>

<template>
  <div>
    <div class="relative overflow-hidden border-b border-muted">
      <AsciiMatrixBg density="medium" align="right" />

      <UPageHero
        orientation="horizontal"
        :links="heroLinks"
        class="relative z-10"
      >
        <template #headline>
          <div class="flex flex-col gap-2">
            <span class="h-1 w-8 bg-primary" aria-hidden="true" />
            <span class="font-mono text-xs tracking-widest text-cobalt-600 dark:text-cobalt-400">
              // ERP_FOR_THAI_SME
            </span>
          </div>
        </template>

        <template #title>
          <span class="block tracking-tight">Nexa ERP</span>
          <span class="mt-2 block text-2xl font-semibold tracking-tight text-toned sm:text-3xl">
            ขาย ซื้อ สต็อก บัญชี ภาษี ครบในที่เดียว
          </span>
        </template>

        <template #description>
          <span class="block font-mono text-sm text-cobalt-600 dark:text-cobalt-400">
            สำหรับ SME ไทย &middot; VAT &middot; หัก ณ ที่จ่าย &middot; e-Tax
          </span>
          <span class="mt-2 block">
            Launch an isolated multi-tenant workspace with Studio metadata modeling, Thai VAT/WHT compliance, and real-time financial controls.
          </span>
        </template>

        <div class="flex justify-center lg:justify-end">
          <TuiDashboardPreview />
        </div>
      </UPageHero>
    </div>

    <UPageSection
      id="features"
      headline="// SYSTEM_CAPABILITIES"
      title="Everything you need to run operations and finance"
      description="From custom operational workflows in Studio to compliant Thai accounting and multi-company reporting."
    >
      <UPageGrid>
        <UPageFeature
          v-for="feature in features"
          :key="feature.title"
          :icon="feature.icon"
          :title="feature.title"
          :description="feature.description"
        />
      </UPageGrid>
    </UPageSection>

    <UPageSection>
      <UPageCTA
        title="Ready to launch your workspace?"
        description="Start free with 1 company and 3 users, or try Pro free for 14 days."
        variant="subtle"
        :links="ctaLinks"
      />
    </UPageSection>
  </div>
</template>
