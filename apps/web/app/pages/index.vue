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
    <UPageHero
      title="No-Code ERP & Thai Accounting, Built for Growing Teams"
      description="Launch an isolated multi-tenant workspace with Studio metadata modeling, Thai VAT/WHT compliance, and real-time financial controls."
      :links="heroLinks"
    />

    <UPageSection
      id="features"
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
