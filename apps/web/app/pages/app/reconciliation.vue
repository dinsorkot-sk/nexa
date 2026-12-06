<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

useSeoMeta({
  title: 'Payment Reconciliation — Nexa ERP',
});

type Many2OneValue = number | [number, string] | { id?: number; display_name?: string; name?: string } | null | undefined;

interface MoveLineRecord {
  id: number;
  display_name?: string;
  name?: string;
  x_name?: string;
  x_ref?: string;
  x_date?: string;
  date?: string;
  create_date?: string;
  x_move_id?: Many2OneValue;
  x_partner_id?: Many2OneValue;
  x_account_id?: Many2OneValue;
  x_currency_id?: Many2OneValue;
  x_full_id?: Many2OneValue;
  x_debit?: number;
  x_credit?: number;
  x_balance?: number;
  x_amount_currency?: number;
  x_residual?: number;
  x_residual_currency?: number;
  x_reconcilable?: boolean;
}

interface ButtonInfo {
  name: string | null;
  action: string | null;
  method: string | null;
}

interface ErrorBanner {
  status?: number;
  title: string;
  message: string;
}

const api = useApi();
const toast = useToast();
const { formatMoney, formatDate } = useFormatters();

const loading = ref(true);
const loadingReconciled = ref(false);
const submitting = ref(false);
const modelNotInstalled = ref(false);
const errorBanner = ref<ErrorBanner | null>(null);

const activeTab = ref<'open' | 'reconciled'>('open');
const unreconciledLines = ref<MoveLineRecord[]>([]);
const reconciledLines = ref<MoveLineRecord[]>([]);

const reconcileActionKey = ref('reconcile');
const unreconcileActionKey = ref('unreconcile');

const selectedPaymentIds = ref<number[]>([]);
const selectedInvoiceIds = ref<number[]>([]);
const allocateAmount = ref<number>(0);

const confirmModalOpen = ref(false);
const confirmMode = ref<'reconcile' | 'unreconcile'>('reconcile');
const pendingUnreconcileLine = ref<MoveLineRecord | null>(null);

function m2oLabel(value: Many2OneValue): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return typeof value[1] === 'string' ? value[1] : `#${value[0]}`;
  }
  if (typeof value === 'object') {
    if (typeof value.display_name === 'string' && value.display_name.trim()) {
      return value.display_name.trim();
    }
    if (typeof value.name === 'string' && value.name.trim()) {
      return value.name.trim();
    }
    if (typeof value.id === 'number') {
      return `#${value.id}`;
    }
    return '';
  }
  if (typeof value === 'number') {
    return `#${value}`;
  }
  return '';
}

function lineReference(line: MoveLineRecord): string {
  return (
    line.display_name
    || line.x_name
    || m2oLabel(line.x_move_id)
    || line.name
    || line.x_ref
    || `#${line.id}`
  );
}

function linePartner(line: MoveLineRecord): string {
  return m2oLabel(line.x_partner_id) || 'No partner';
}

function lineCurrency(line: MoveLineRecord): string {
  return m2oLabel(line.x_currency_id) || 'THB';
}

function lineDateValue(line: MoveLineRecord): string {
  return formatDate(line.x_date ?? line.date ?? line.create_date);
}

function signedResidual(line: MoveLineRecord): number {
  const raw = line.x_residual_currency ?? line.x_residual ?? 0;
  return Number.isFinite(Number(raw)) ? Number(raw) : 0;
}

function lineResidualAbs(line: MoveLineRecord): number {
  return Math.abs(signedResidual(line));
}

function lineOriginalAbs(line: MoveLineRecord): number {
  const raw = line.x_amount_currency ?? line.x_balance ?? 0;
  return Math.abs(Number.isFinite(Number(raw)) ? Number(raw) : 0);
}

const payments = computed(() =>
  unreconciledLines.value.filter((line) => signedResidual(line) < 0),
);

const invoices = computed(() =>
  unreconciledLines.value.filter((line) => signedResidual(line) > 0),
);

const selectedPayments = computed(() =>
  payments.value.filter((line) => selectedPaymentIds.value.includes(line.id)),
);

const selectedInvoices = computed(() =>
  invoices.value.filter((line) => selectedInvoiceIds.value.includes(line.id)),
);

const selectedPaymentsTotal = computed(() =>
  selectedPayments.value.reduce((sum, line) => sum + lineResidualAbs(line), 0),
);

const selectedInvoicesTotal = computed(() =>
  selectedInvoices.value.reduce((sum, line) => sum + lineResidualAbs(line), 0),
);

const maxAllocatable = computed(() =>
  Math.min(selectedPaymentsTotal.value, selectedInvoicesTotal.value),
);

const activeCurrency = computed(() => {
  const first = selectedPayments.value[0] ?? selectedInvoices.value[0];
  return first ? lineCurrency(first) : 'THB';
});

const canReconcile = computed(
  () =>
    selectedPaymentIds.value.length > 0
    && selectedInvoiceIds.value.length > 0
    && allocateAmount.value > 0
    && !submitting.value,
);

watch(
  [selectedPaymentIds, selectedInvoiceIds],
  () => {
    allocateAmount.value = Number(maxAllocatable.value.toFixed(2));
  },
  { deep: true },
);

function isPaymentSelected(id: number): boolean {
  return selectedPaymentIds.value.includes(id);
}

function isInvoiceSelected(id: number): boolean {
  return selectedInvoiceIds.value.includes(id);
}

function togglePayment(id: number, checked: boolean | 'indeterminate'): void {
  if (checked === true) {
    if (!selectedPaymentIds.value.includes(id)) {
      selectedPaymentIds.value = [...selectedPaymentIds.value, id];
    }
  } else {
    selectedPaymentIds.value = selectedPaymentIds.value.filter((item) => item !== id);
  }
}

function toggleInvoice(id: number, checked: boolean | 'indeterminate'): void {
  if (checked === true) {
    if (!selectedInvoiceIds.value.includes(id)) {
      selectedInvoiceIds.value = [...selectedInvoiceIds.value, id];
    }
  } else {
    selectedInvoiceIds.value = selectedInvoiceIds.value.filter((item) => item !== id);
  }
}

const paymentColumns: TableColumn<MoveLineRecord>[] = [
  { id: 'select', header: '' },
  { id: 'reference', header: 'Payment / Credit' },
  { id: 'partner', header: 'Partner' },
  { id: 'date', header: 'Date' },
  { id: 'residual', header: 'Open Amount' },
];

const invoiceColumns: TableColumn<MoveLineRecord>[] = [
  { id: 'select', header: '' },
  { id: 'reference', header: 'Invoice' },
  { id: 'partner', header: 'Partner' },
  { id: 'date', header: 'Date' },
  { id: 'residual', header: 'Open Amount' },
];

const reconciledColumns: TableColumn<MoveLineRecord>[] = [
  { id: 'reference', header: 'Move Line' },
  { id: 'partner', header: 'Partner' },
  { id: 'date', header: 'Date' },
  { id: 'amount', header: 'Amount' },
  { id: 'actions', header: '' },
];

function isModelMissingError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404) return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('unknown model')
    || msg.includes('not found')
    || msg.includes('does not exist')
  );
}

function formatApiError(err: unknown, fallback: string): ErrorBanner {
  if (err instanceof ApiError) {
    if (err.status === 403) {
      return {
        status: 403,
        title: 'Permission Denied (403)',
        message: err.message || 'You do not have permission to perform reconciliation on move lines.',
      };
    }
    if (err.status === 422) {
      return {
        status: 422,
        title: 'Reconciliation Validation Error (422)',
        message: err.message || 'Selected lines could not be reconciled. Verify currency, partner, and allocation amount.',
      };
    }
    return {
      status: err.status,
      title: `Request Error (${err.status})`,
      message: err.message || fallback,
    };
  }
  return {
    title: 'Request Failed',
    message: err instanceof Error ? err.message : fallback,
  };
}

async function discoverButtonKeys(): Promise<void> {
  try {
    const res = await api.post<{ buttons?: ButtonInfo[] }>('/ui/buttons/x_move_line', {});
    const buttons = res.buttons ?? [];
    for (const btn of buttons) {
      const key = btn.action || btn.method;
      if (!key) continue;
      const label = `${btn.name || ''} ${key}`.toLowerCase();
      if (label.includes('unreconcil') || label.includes('unmatch')) {
        unreconcileActionKey.value = key;
      } else if (label.includes('reconcil') || label.includes('match')) {
        reconcileActionKey.value = key;
      }
    }
  } catch {
    // Keep default action keys when ui/buttons is unavailable
  }
}

async function loadReconciledLines(): Promise<void> {
  loadingReconciled.value = true;
  try {
    const res = await api.post<{ records?: MoveLineRecord[] }>('/model/x_move_line/search_read', {
      domain: [
        ['x_reconcilable', '=', true],
        ['x_residual_currency', '=', 0],
      ],
      limit: 100,
    });
    reconciledLines.value = res.records ?? [];
  } catch {
    reconciledLines.value = [];
  } finally {
    loadingReconciled.value = false;
  }
}

async function loadMoveLines(): Promise<void> {
  loading.value = true;
  errorBanner.value = null;
  modelNotInstalled.value = false;

  try {
    const [searchRes] = await Promise.all([
      api.post<{ records?: MoveLineRecord[] }>('/model/x_move_line/search_read', {
        domain: [
          ['x_reconcilable', '=', true],
          ['x_residual_currency', '!=', 0],
        ],
        limit: 200,
      }),
      discoverButtonKeys(),
    ]);

    unreconciledLines.value = searchRes.records ?? [];
    if (activeTab.value === 'reconciled') {
      await loadReconciledLines();
    }
  } catch (err: unknown) {
    if (isModelMissingError(err)) {
      modelNotInstalled.value = true;
      unreconciledLines.value = [];
    } else {
      errorBanner.value = formatApiError(err, 'Unable to load unreconciled move lines.');
    }
  } finally {
    loading.value = false;
  }
}

watch(activeTab, (tab) => {
  if (tab === 'reconciled' && !modelNotInstalled.value && reconciledLines.value.length === 0) {
    void loadReconciledLines();
  }
});

onMounted(() => {
  void loadMoveLines();
});

function openReconcileModal(): void {
  if (!canReconcile.value) return;
  confirmMode.value = 'reconcile';
  pendingUnreconcileLine.value = null;
  confirmModalOpen.value = true;
}

function openUnreconcileModal(line: MoveLineRecord): void {
  confirmMode.value = 'unreconcile';
  pendingUnreconcileLine.value = line;
  confirmModalOpen.value = true;
}

async function confirmAction(): Promise<void> {
  submitting.value = true;
  errorBanner.value = null;

  try {
    if (confirmMode.value === 'reconcile') {
      const ids = Array.from(new Set([...selectedPaymentIds.value, ...selectedInvoiceIds.value]));
      await api.post('/model/x_move_line/button', {
        ids,
        action: reconcileActionKey.value,
      });
      confirmModalOpen.value = false;
      toast.add({
        title: 'Reconciliation completed',
        description: `Allocated ${formatMoney(allocateAmount.value, activeCurrency.value)} across ${ids.length} move lines.`,
        color: 'success',
      });
      selectedPaymentIds.value = [];
      selectedInvoiceIds.value = [];
      allocateAmount.value = 0;
      await loadMoveLines();
    } else if (pendingUnreconcileLine.value) {
      const target = pendingUnreconcileLine.value;
      await api.post('/model/x_move_line/button', {
        ids: [target.id],
        action: unreconcileActionKey.value,
      });
      confirmModalOpen.value = false;
      pendingUnreconcileLine.value = null;
      toast.add({
        title: 'Unreconciled successfully',
        description: `${lineReference(target)} is now open for matching.`,
        color: 'success',
      });
      await Promise.all([loadMoveLines(), loadReconciledLines()]);
    }
  } catch (err: unknown) {
    // Close modal and show UAlert while preserving all selected lines and allocateAmount
    confirmModalOpen.value = false;
    errorBanner.value = formatApiError(
      err,
      confirmMode.value === 'reconcile'
        ? 'Reconciliation failed.'
        : 'Unable to unreconcile move line.',
    );
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5 p-6 max-w-6xl mx-auto w-full">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">
          Payment Reconciliation
        </h1>
        <p class="text-sm text-muted">
          Match unreconciled payments and credits against open invoices.
        </p>
      </div>

      <div class="flex items-center gap-2">
        <div class="inline-flex rounded-lg border border-default p-0.5 bg-elevated/40">
          <UButton
            label="Unreconciled"
            size="xs"
            :color="activeTab === 'open' ? 'primary' : 'neutral'"
            :variant="activeTab === 'open' ? 'solid' : 'ghost'"
            @click="activeTab = 'open'"
          />
          <UButton
            label="Reconciled"
            size="xs"
            :color="activeTab === 'reconciled' ? 'primary' : 'neutral'"
            :variant="activeTab === 'reconciled' ? 'solid' : 'ghost'"
            @click="activeTab = 'reconciled'"
          />
        </div>

        <UButton
          label="Refresh"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="outline"
          size="sm"
          :loading="loading || loadingReconciled"
          @click="loadMoveLines"
        />
      </div>
    </div>

    <UAlert
      v-if="errorBanner"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="errorBanner.title"
      :description="errorBanner.message"
    >
      <template #actions>
        <UButton
          label="Dismiss"
          color="error"
          variant="ghost"
          size="xs"
          @click="errorBanner = null"
        />
      </template>
    </UAlert>

    <!-- Model not installed state -->
    <UEmpty
      v-if="!loading && modelNotInstalled"
      icon="i-lucide-layers"
      title="Accounting move lines are not installed yet"
      description="The x_move_line model is not configured in this workspace. Apply an accounting starter pack or create the model in Studio to start reconciling payments."
    >
      <template #actions>
        <UButton
          label="Open Company & Packs"
          icon="i-lucide-building-2"
          color="primary"
          to="/admin/company"
        />
        <UButton
          label="Retry"
          color="neutral"
          variant="outline"
          @click="loadMoveLines"
        />
      </template>
    </UEmpty>

    <!-- Open / Unreconciled Tab -->
    <template v-else-if="activeTab === 'open'">
      <UEmpty
        v-if="!loading && unreconciledLines.length === 0 && !errorBanner"
        icon="i-lucide-check-circle-2"
        title="All items are reconciled"
        description="There are no unreconciled payments, credits, or open invoices for the active company."
      >
        <template #actions>
          <UButton
            label="Refresh"
            icon="i-lucide-refresh-cw"
            color="primary"
            variant="outline"
            @click="loadMoveLines"
          />
          <UButton
            label="View Reconciled"
            color="neutral"
            variant="ghost"
            @click="activeTab = 'reconciled'"
          />
        </template>
      </UEmpty>

      <template v-else>
        <!-- Desktop: 2-column UTable -->
        <div class="hidden md:grid md:grid-cols-2 gap-4">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span class="font-medium text-sm">Unreconciled Payments / Credits</span>
                  <UBadge :label="String(payments.length)" color="neutral" variant="subtle" size="xs" />
                </div>
                <span v-if="selectedPaymentsTotal > 0" class="text-xs font-medium text-primary">
                  Selected: {{ formatMoney(selectedPaymentsTotal, activeCurrency) }}
                </span>
              </div>
            </template>

            <UTable
              :data="payments"
              :columns="paymentColumns"
              :loading="loading"
            >
              <template #select-cell="{ row }">
                <UCheckbox
                  :model-value="isPaymentSelected(row.original.id)"
                  :aria-label="`Select payment ${lineReference(row.original)}`"
                  @update:model-value="(val) => togglePayment(row.original.id, val)"
                />
              </template>
              <template #reference-cell="{ row }">
                <span class="font-medium text-sm">{{ lineReference(row.original) }}</span>
              </template>
              <template #partner-cell="{ row }">
                <span class="text-sm text-muted">{{ linePartner(row.original) }}</span>
              </template>
              <template #date-cell="{ row }">
                <span class="text-xs font-mono text-muted">{{ lineDateValue(row.original) }}</span>
              </template>
              <template #residual-cell="{ row }">
                <span class="font-medium tabular-nums">
                  {{ formatMoney(lineResidualAbs(row.original), lineCurrency(row.original)) }}
                </span>
              </template>
            </UTable>

            <p v-if="!loading && payments.length === 0" class="text-sm text-muted py-4 text-center">
              No unreconciled payments or credits.
            </p>
          </UCard>

          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span class="font-medium text-sm">Open Invoices</span>
                  <UBadge :label="String(invoices.length)" color="neutral" variant="subtle" size="xs" />
                </div>
                <span v-if="selectedInvoicesTotal > 0" class="text-xs font-medium text-primary">
                  Selected: {{ formatMoney(selectedInvoicesTotal, activeCurrency) }}
                </span>
              </div>
            </template>

            <UTable
              :data="invoices"
              :columns="invoiceColumns"
              :loading="loading"
            >
              <template #select-cell="{ row }">
                <UCheckbox
                  :model-value="isInvoiceSelected(row.original.id)"
                  :aria-label="`Select invoice ${lineReference(row.original)}`"
                  @update:model-value="(val) => toggleInvoice(row.original.id, val)"
                />
              </template>
              <template #reference-cell="{ row }">
                <span class="font-medium text-sm">{{ lineReference(row.original) }}</span>
              </template>
              <template #partner-cell="{ row }">
                <span class="text-sm text-muted">{{ linePartner(row.original) }}</span>
              </template>
              <template #date-cell="{ row }">
                <span class="text-xs font-mono text-muted">{{ lineDateValue(row.original) }}</span>
              </template>
              <template #residual-cell="{ row }">
                <span class="font-medium tabular-nums">
                  {{ formatMoney(lineResidualAbs(row.original), lineCurrency(row.original)) }}
                </span>
              </template>
            </UTable>

            <p v-if="!loading && invoices.length === 0" class="text-sm text-muted py-4 text-center">
              No open invoices.
            </p>
          </UCard>
        </div>

        <!-- Desktop Allocation & Reconcile Bar -->
        <UCard class="hidden md:block">
          <div class="flex flex-wrap items-end justify-between gap-4">
            <div class="flex flex-wrap items-center gap-6 text-sm">
              <div>
                <p class="text-xs text-muted">Payments Selected</p>
                <p class="font-semibold tabular-nums">
                  {{ formatMoney(selectedPaymentsTotal, activeCurrency) }}
                </p>
              </div>
              <div>
                <p class="text-xs text-muted">Invoices Selected</p>
                <p class="font-semibold tabular-nums">
                  {{ formatMoney(selectedInvoicesTotal, activeCurrency) }}
                </p>
              </div>
              <UFormField label="Allocate Amount" name="allocateAmount">
                <UInputNumber
                  v-model="allocateAmount"
                  :min="0"
                  :step="0.01"
                  :disabled="selectedPaymentIds.length === 0 || selectedInvoiceIds.length === 0"
                  class="w-44"
                />
              </UFormField>
            </div>

            <UButton
              label="Reconcile Selected"
              icon="i-lucide-git-merge"
              color="primary"
              :loading="submitting"
              :disabled="!canReconcile"
              @click="openReconcileModal"
            />
          </div>
        </UCard>

        <!-- Mobile (< md): Sequential UCard Flow -->
        <div class="flex flex-col gap-4 md:hidden">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-sm">1. Select Payment / Credit</span>
                <UBadge :label="`${selectedPaymentIds.length} selected`" color="neutral" variant="subtle" size="xs" />
              </div>
            </template>

            <div v-if="loading" class="text-sm text-muted py-3">
              Loading payments...
            </div>
            <p v-else-if="payments.length === 0" class="text-sm text-muted py-2">
              No unreconciled payments or credits.
            </p>
            <div v-else class="flex flex-col gap-2">
              <div
                v-for="item in payments"
                :key="item.id"
                class="flex items-start justify-between gap-3 rounded-lg border border-default p-3"
              >
                <div class="flex items-start gap-3">
                  <UCheckbox
                    :model-value="isPaymentSelected(item.id)"
                    :aria-label="`Select payment ${lineReference(item)}`"
                    @update:model-value="(val) => togglePayment(item.id, val)"
                  />
                  <div>
                    <p class="font-medium text-sm">{{ lineReference(item) }}</p>
                    <p class="text-xs text-muted">{{ linePartner(item) }} · {{ lineDateValue(item) }}</p>
                  </div>
                </div>
                <span class="text-sm font-semibold tabular-nums">
                  {{ formatMoney(lineResidualAbs(item), lineCurrency(item)) }}
                </span>
              </div>
            </div>
          </UCard>

          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-sm">2. Select Open Invoice</span>
                <UBadge :label="`${selectedInvoiceIds.length} selected`" color="neutral" variant="subtle" size="xs" />
              </div>
            </template>

            <div v-if="loading" class="text-sm text-muted py-3">
              Loading open invoices...
            </div>
            <p v-else-if="invoices.length === 0" class="text-sm text-muted py-2">
              No open invoices.
            </p>
            <div v-else class="flex flex-col gap-2">
              <div
                v-for="item in invoices"
                :key="item.id"
                class="flex items-start justify-between gap-3 rounded-lg border border-default p-3"
              >
                <div class="flex items-start gap-3">
                  <UCheckbox
                    :model-value="isInvoiceSelected(item.id)"
                    :aria-label="`Select invoice ${lineReference(item)}`"
                    @update:model-value="(val) => toggleInvoice(item.id, val)"
                  />
                  <div>
                    <p class="font-medium text-sm">{{ lineReference(item) }}</p>
                    <p class="text-xs text-muted">{{ linePartner(item) }} · {{ lineDateValue(item) }}</p>
                  </div>
                </div>
                <span class="text-sm font-semibold tabular-nums">
                  {{ formatMoney(lineResidualAbs(item), lineCurrency(item)) }}
                </span>
              </div>
            </div>
          </UCard>

          <UCard>
            <template #header>
              <span class="font-medium text-sm">3. Enter Amount</span>
            </template>

            <div class="flex flex-col gap-4">
              <div class="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <p class="text-xs text-muted">Payments</p>
                  <p class="font-semibold tabular-nums">
                    {{ formatMoney(selectedPaymentsTotal, activeCurrency) }}
                  </p>
                </div>
                <div>
                  <p class="text-xs text-muted">Invoices</p>
                  <p class="font-semibold tabular-nums">
                    {{ formatMoney(selectedInvoicesTotal, activeCurrency) }}
                  </p>
                </div>
              </div>

              <UFormField label="Allocate Amount" name="allocateAmountMobile">
                <UInputNumber
                  v-model="allocateAmount"
                  :min="0"
                  :step="0.01"
                  :disabled="selectedPaymentIds.length === 0 || selectedInvoiceIds.length === 0"
                  class="w-full"
                />
              </UFormField>

              <UButton
                label="Reconcile Selected"
                icon="i-lucide-git-merge"
                color="primary"
                block
                :loading="submitting"
                :disabled="!canReconcile"
                @click="openReconcileModal"
              />
            </div>
          </UCard>
        </div>
      </template>
    </template>

    <!-- Reconciled Tab (for Unreconcile) -->
    <template v-else>
      <UEmpty
        v-if="!loadingReconciled && reconciledLines.length === 0"
        icon="i-lucide-history"
        title="No reconciled move lines"
        description="Matched payments and invoices will appear here if you need to unreconcile them."
      />

      <template v-else>
        <UCard class="hidden md:block">
          <UTable
            :data="reconciledLines"
            :columns="reconciledColumns"
            :loading="loadingReconciled"
          >
            <template #reference-cell="{ row }">
              <span class="font-medium text-sm">{{ lineReference(row.original) }}</span>
            </template>
            <template #partner-cell="{ row }">
              <span class="text-sm text-muted">{{ linePartner(row.original) }}</span>
            </template>
            <template #date-cell="{ row }">
              <span class="text-xs font-mono text-muted">{{ lineDateValue(row.original) }}</span>
            </template>
            <template #amount-cell="{ row }">
              <span class="font-medium tabular-nums">
                {{ formatMoney(lineOriginalAbs(row.original), lineCurrency(row.original)) }}
              </span>
            </template>
            <template #actions-cell="{ row }">
              <div class="flex justify-end">
                <UButton
                  label="Unreconcile"
                  icon="i-lucide-unlink"
                  color="warning"
                  variant="outline"
                  size="xs"
                  :loading="submitting && pendingUnreconcileLine?.id === row.original.id"
                  @click="openUnreconcileModal(row.original)"
                />
              </div>
            </template>
          </UTable>
        </UCard>

        <div class="flex flex-col gap-3 md:hidden">
          <UCard v-for="item in reconciledLines" :key="item.id">
            <div class="flex items-start justify-between gap-3">
              <div>
                <p class="font-medium text-sm">{{ lineReference(item) }}</p>
                <p class="text-xs text-muted">{{ linePartner(item) }} · {{ lineDateValue(item) }}</p>
                <p class="text-sm font-semibold tabular-nums mt-1">
                  {{ formatMoney(lineOriginalAbs(item), lineCurrency(item)) }}
                </p>
              </div>
              <UButton
                label="Unreconcile"
                icon="i-lucide-unlink"
                color="warning"
                variant="outline"
                size="xs"
                :loading="submitting && pendingUnreconcileLine?.id === item.id"
                @click="openUnreconcileModal(item)"
              />
            </div>
          </UCard>
        </div>
      </template>
    </template>

    <!-- Reconcile / Unreconcile Confirmation Modal -->
    <UModal
      v-model:open="confirmModalOpen"
      :title="confirmMode === 'reconcile' ? 'Confirm Payment Reconciliation' : 'Confirm Unreconcile'"
      :description="confirmMode === 'reconcile'
        ? 'Match the selected payments/credits against the selected open invoices.'
        : 'Break the reconciliation link so the move line becomes open again.'"
    >
      <template #body>
        <div v-if="confirmMode === 'reconcile'" class="space-y-3 text-sm">
          <div class="flex justify-between">
            <span class="text-muted">Payments / Credits selected</span>
            <span class="font-medium">{{ selectedPaymentIds.length }} ({{ formatMoney(selectedPaymentsTotal, activeCurrency) }})</span>
          </div>
          <div class="flex justify-between">
            <span class="text-muted">Open Invoices selected</span>
            <span class="font-medium">{{ selectedInvoiceIds.length }} ({{ formatMoney(selectedInvoicesTotal, activeCurrency) }})</span>
          </div>
          <div class="flex justify-between border-t border-default pt-2">
            <span class="text-muted">Allocated Amount</span>
            <span class="font-semibold">{{ formatMoney(allocateAmount, activeCurrency) }}</span>
          </div>
        </div>

        <div v-else-if="pendingUnreconcileLine" class="space-y-2 text-sm">
          <p>
            Unreconcile <strong>{{ lineReference(pendingUnreconcileLine) }}</strong>
            ({{ formatMoney(lineOriginalAbs(pendingUnreconcileLine), lineCurrency(pendingUnreconcileLine)) }})?
          </p>
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            :disabled="submitting"
            @click="confirmModalOpen = false"
          />
          <UButton
            :label="confirmMode === 'reconcile' ? 'Confirm Reconcile' : 'Confirm Unreconcile'"
            :color="confirmMode === 'reconcile' ? 'primary' : 'warning'"
            :loading="submitting"
            @click="confirmAction"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
