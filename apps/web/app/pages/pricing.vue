<script setup lang="ts">
import type { AccordionItem, PricingPlanProps, TabsItem } from '@nuxt/ui';

definePageMeta({
  layout: 'default',
});

useSeoMeta({
  title: 'Pricing — Nexa ERP',
  description: 'Simple, transparent plans for growing teams. Start free or try Pro for 14 days.',
});

const billingCycle = ref<'monthly' | 'yearly'>('monthly');

const billingTabs: TabsItem[] = [
  { label: 'Monthly', value: 'monthly' },
  { label: 'Yearly (Save 20%)', value: 'yearly' },
];

const plans = computed<PricingPlanProps[]>(() => {
  const isYearly = billingCycle.value === 'yearly';

  return [
    {
      title: 'Starter',
      description: 'For small teams getting started with no-code ERP and basic accounting.',
      price: '0 THB',
      billingCycle: '/month',
      billingPeriod: 'Free forever',
      features: [
        '1 Company',
        'Up to 3 Users',
        'Core Studio Builder',
        'Basic Accounting & Invoices',
        'Community Documentation',
      ],
      button: {
        label: 'Start Free',
        to: '/signup?plan=starter',
        color: 'neutral',
        variant: 'outline',
        size: 'lg',
        block: true,
      },
    },
    {
      title: 'Pro',
      description: 'For growing businesses needing multi-company Thai VAT/WHT and reconciliation.',
      badge: 'Recommended',
      highlight: true,
      scale: true,
      price: isYearly ? '1,990 THB' : '1,990 THB',
      discount: isYearly ? '1,590 THB' : undefined,
      billingCycle: '/month',
      billingPeriod: isYearly ? 'Billed 19,080 THB annually' : 'Billed monthly',
      terms: '14-day free trial included',
      features: [
        'Up to 5 Companies',
        'Up to 25 Users',
        'Full Thai VAT 7% & WHT Packs',
        'Bank Reconciliation & Lock Dates',
        'Two-Factor Auth & API Keys',
      ],
      button: {
        label: 'Start 14-Day Trial',
        to: '/signup?plan=pro',
        color: 'primary',
        size: 'lg',
        block: true,
      },
    },
    {
      title: 'Enterprise',
      description: 'For organizations requiring dedicated isolation, custom limits, and SLAs.',
      price: 'Custom',
      billingPeriod: 'Tailored annual contract',
      features: [
        'Unlimited Companies',
        'Unlimited Users',
        'Dedicated Tenant Database',
        'Custom SLA & Onboarding',
        'Priority Engineering Support',
      ],
      button: {
        label: 'Contact Sales',
        to: '/signup?plan=enterprise',
        color: 'neutral',
        variant: 'subtle',
        size: 'lg',
        block: true,
      },
    },
  ];
});

const faqItems: AccordionItem[] = [
  {
    label: 'How does the 14-day Pro trial work?',
    value: 'trial',
    content: 'When you sign up for Pro, your workspace is provisioned immediately with full multi-company and Thai accounting features. No credit card is required to start your trial.',
  },
  {
    label: 'Can I switch plans as my team grows?',
    value: 'switch',
    content: 'Yes. Workspace administrators can review current usage and change plans anytime from the Plan & Billing page in the Admin Console.',
  },
  {
    label: 'Does Nexa support Thai VAT 7% and withholding tax?',
    value: 'thai-tax',
    content: 'Yes. Pro and Enterprise workspaces include Thai accounting starter packs with 7% VAT, WHT rates, tax invoice/credit note numbering, and period lock dates.',
  },
  {
    label: 'How is tenant data isolated?',
    value: 'isolation',
    content: 'Every tenant workspace operates in its own isolated database and subdomain context with role-based access control and company-scoped record rules.',
  },
];
</script>

<template>
  <div>
    <div class="relative overflow-hidden border-b border-muted">
      <AsciiMatrixBg density="subtle" align="full" />

      <UPageHero
        headline="// TRANSPARENT_PLANS"
        title="Simple, Transparent Plans"
        description="Start free with your first company or launch a 14-day Pro trial with full Thai accounting."
        class="relative z-10"
      >
        <template #links>
          <UTabs
            v-model="billingCycle"
            :items="billingTabs"
            :content="false"
            aria-label="Billing cycle"
          />
        </template>
      </UPageHero>
    </div>

    <UPageSection>
      <UPricingPlans scale>
        <UPricingPlan
          v-for="plan in plans"
          :key="plan.title"
          v-bind="plan"
        />
      </UPricingPlans>
    </UPageSection>

    <UPageSection
      title="Frequently Asked Questions"
      description="Common questions about plans, trials, and tenant isolation."
    >
      <div class="max-w-3xl mx-auto w-full">
        <UAccordion :items="faqItems" />
      </div>
    </UPageSection>
  </div>
</template>
