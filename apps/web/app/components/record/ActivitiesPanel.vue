<script setup lang="ts">
interface ActivityRow {
  id: number;
  activity_type_id: number | null;
  summary: string | null;
  note: string | null;
  date_deadline: string | null;
  user_id: number | null;
  state: 'overdue' | 'today' | 'planned' | null;
}

interface ActivityTypeRow {
  id: number;
  name: string;
  summary: string | null;
  delay_count: number | null;
  delay_unit: string | null;
  res_model: string | null;
}

const props = defineProps<{
  model: string;
  recordId: number;
}>();

const emit = defineEmits<{
  changed: [];
}>();

const api = useApi();
const toast = useToast();
const { formatDate } = useFormatters();

const loading = ref(false);
const loadError = ref<string | null>(null);
const activities = ref<ActivityRow[]>([]);
const activityTypes = ref<ActivityTypeRow[]>([]);
const userNames = ref<Record<number, string>>({});
const markingDoneId = ref<number | null>(null);

// Schedule Activity modal state
const scheduleModalOpen = ref(false);
const scheduling = ref(false);
const scheduleError = ref<string | null>(null);
const form = reactive({
  activity_type_id: undefined as number | undefined,
  summary: '',
  date_deadline: '',
  note: '',
});

const typeMap = computed(() => {
  const map: Record<number, ActivityTypeRow> = {};
  for (const t of activityTypes.value) {
    map[t.id] = t;
  }
  return map;
});

const typeOptions = computed(() =>
  activityTypes.value.map((t) => ({
    label: t.name,
    value: t.id,
  })),
);

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDelayIso(baseIso: string, count: number, unit: string): string {
  const date = new Date(`${baseIso}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return baseIso;
  if (unit === 'weeks') date.setUTCDate(date.getUTCDate() + count * 7);
  else if (unit === 'months') date.setUTCMonth(date.getUTCMonth() + count);
  else date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function stripHtml(html: string | null | undefined): string {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim();
}

function stateBadgeProps(state: ActivityRow['state']): {
  label: string;
  color: 'error' | 'warning' | 'info' | 'neutral';
} {
  if (state === 'overdue') return { label: 'Overdue', color: 'error' };
  if (state === 'today') return { label: 'Today', color: 'warning' };
  if (state === 'planned') return { label: 'Planned', color: 'info' };
  return { label: 'Scheduled', color: 'neutral' };
}

async function resolveUsers(userIds: number[]): Promise<void> {
  const missing = [...new Set(userIds)].filter((id) => !(id in userNames.value));
  if (missing.length === 0) return;
  try {
    const res = await api.post<{ records: Array<{ id: number; display_name?: string }> }>(
      '/model/res.users/read',
      { ids: missing, fields: ['display_name'] },
    );
    const next = { ...userNames.value };
    for (const rec of res.records) {
      next[rec.id] = String(rec.display_name ?? `User #${rec.id}`);
    }
    userNames.value = next;
  } catch {
    // Keep fallback user label on read error
  }
}

async function loadTypes(): Promise<void> {
  try {
    const res = await api.post<{ records: ActivityTypeRow[] }>(
      '/model/mail.activity.type/search_read',
      {
        domain: [['active', '=', true]],
        fields: ['id', 'name', 'summary', 'delay_count', 'delay_unit', 'res_model'],
        order: 'sequence asc, id asc',
        limit: 100,
      },
    );
    activityTypes.value = res.records.filter(
      (t) => !t.res_model || t.res_model === props.model,
    );
  } catch {
    activityTypes.value = [];
  }
}

async function loadActivities(): Promise<void> {
  if (!props.model || !props.recordId) return;
  loading.value = true;
  loadError.value = null;
  try {
    const [actRes] = await Promise.all([
      api.post<{ records: ActivityRow[] }>(
        '/model/mail.activity/search_read',
        {
          domain: [
            ['res_model', '=', props.model],
            ['res_id', '=', props.recordId],
          ],
          fields: ['id', 'activity_type_id', 'summary', 'note', 'date_deadline', 'user_id', 'state'],
          order: 'date_deadline asc, id asc',
          limit: 100,
        },
      ),
      loadTypes(),
    ]);
    activities.value = actRes.records;
    const uids = actRes.records
      .map((a) => a.user_id)
      .filter((id): id is number => typeof id === 'number' && id > 0);
    await resolveUsers(uids);
  } catch (err: unknown) {
    loadError.value = err instanceof Error ? err.message : 'Unable to load activities.';
  } finally {
    loading.value = false;
  }
}

function applyTypeDefaults(typeId: number | undefined): void {
  if (!typeId) return;
  const type = typeMap.value[typeId];
  if (!type) return;
  form.date_deadline = addDelayIso(
    todayIso(),
    Number(type.delay_count ?? 0),
    String(type.delay_unit ?? 'days'),
  );
  if (!form.summary.trim() && type.summary) {
    form.summary = type.summary;
  }
}

function openScheduleModal(): void {
  scheduleError.value = null;
  const defaultType = activityTypes.value[0];
  form.activity_type_id = defaultType?.id;
  form.summary = defaultType?.summary ?? '';
  form.date_deadline = defaultType
    ? addDelayIso(
        todayIso(),
        Number(defaultType.delay_count ?? 0),
        String(defaultType.delay_unit ?? 'days'),
      )
    : todayIso();
  form.note = '';
  scheduleModalOpen.value = true;
}

watch(
  () => form.activity_type_id,
  (nextId, prevId) => {
    if (!scheduleModalOpen.value || nextId === prevId) return;
    const prevSummary = prevId ? typeMap.value[prevId]?.summary ?? '' : '';
    if (form.summary === prevSummary) {
      form.summary = '';
    }
    applyTypeDefaults(nextId);
  },
);

async function submitSchedule(): Promise<void> {
  if (!form.date_deadline) {
    scheduleError.value = 'Please choose a due date.';
    return;
  }
  scheduling.value = true;
  scheduleError.value = null;
  try {
    const values: Record<string, unknown> = {
      res_model: props.model,
      res_id: props.recordId,
      date_deadline: form.date_deadline,
      summary: form.summary.trim() || null,
      note: form.note.trim() || null,
    };
    if (form.activity_type_id) {
      values.activity_type_id = form.activity_type_id;
    }
    await api.post('/model/mail.activity/create', { values });
    scheduleModalOpen.value = false;
    toast.add({ title: 'Activity scheduled', color: 'success' });
    await loadActivities();
    emit('changed');
  } catch (err: unknown) {
    scheduleError.value = err instanceof Error ? err.message : 'Unable to schedule activity.';
  } finally {
    scheduling.value = false;
  }
}

async function markDone(activity: ActivityRow): Promise<void> {
  markingDoneId.value = activity.id;
  try {
    await api.post('/model/mail.activity/unlink', { ids: [activity.id] });
    toast.add({ title: 'Activity marked done', color: 'success' });
    await loadActivities();
    emit('changed');
  } catch (err: unknown) {
    toast.add({
      title: 'Failed to complete activity',
      description: err instanceof Error ? err.message : 'Please try again.',
      color: 'error',
    });
  } finally {
    markingDoneId.value = null;
  }
}

watch(
  () => [props.model, props.recordId] as const,
  () => {
    void loadActivities();
  },
  { immediate: true },
);

defineExpose({
  refresh: loadActivities,
  count: computed(() => activities.value.length),
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-xs text-muted">
        Track upcoming calls, meetings, and follow-ups for this record.
      </p>
      <div class="flex items-center gap-2">
        <UButton
          icon="i-lucide-refresh-cw"
          aria-label="Refresh activities"
          size="xs"
          color="neutral"
          variant="ghost"
          :loading="loading"
          @click="loadActivities"
        />
        <UButton
          label="Schedule Activity"
          icon="i-lucide-calendar-plus"
          size="sm"
          color="primary"
          variant="soft"
          @click="openScheduleModal"
        />
      </div>
    </div>

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to load activities"
      :description="loadError"
    >
      <template #actions>
        <UButton
          label="Retry"
          color="error"
          variant="outline"
          size="xs"
          @click="loadActivities"
        />
      </template>
    </UAlert>

    <div v-else-if="loading && activities.length === 0" class="py-6 text-center text-sm text-muted">
      Loading activities...
    </div>

    <UEmpty
      v-else-if="activities.length === 0"
      icon="i-lucide-calendar-check"
      title="No scheduled activities"
      description="Schedule a follow-up activity to keep track of next steps."
    />

    <ul v-else class="flex flex-col gap-3 divide-y divide-default">
      <li
        v-for="act in activities"
        :key="act.id"
        class="pt-3 first:pt-0 flex flex-col sm:flex-row sm:items-start justify-between gap-3"
      >
        <div class="flex flex-col gap-1 min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm font-medium">
              {{ act.activity_type_id ? (typeMap[act.activity_type_id]?.name || 'Activity') : 'Activity' }}
            </span>
            <UBadge
              :label="stateBadgeProps(act.state).label"
              :color="stateBadgeProps(act.state).color"
              variant="subtle"
              size="xs"
            />
            <span v-if="act.date_deadline" class="text-xs text-muted">
              Due {{ formatDate(act.date_deadline, 'th-TH') }}
            </span>
          </div>

          <p v-if="act.summary" class="text-sm">
            {{ act.summary }}
          </p>

          <p v-if="stripHtml(act.note)" class="text-xs text-muted whitespace-pre-line">
            {{ stripHtml(act.note) }}
          </p>

          <p v-if="act.user_id" class="text-xs text-muted">
            Assigned to {{ userNames[act.user_id] || `User #${act.user_id}` }}
          </p>
        </div>

        <div class="flex items-center shrink-0">
          <UButton
            label="Mark Done"
            icon="i-lucide-check"
            size="xs"
            color="success"
            variant="soft"
            :loading="markingDoneId === act.id"
            :disabled="markingDoneId !== null"
            @click="markDone(act)"
          />
        </div>
      </li>
    </ul>

    <UModal
      v-model:open="scheduleModalOpen"
      title="Schedule Activity"
      description="Plan a follow-up task, call, or meeting for this record."
    >
      <template #body>
        <form class="flex flex-col gap-4" @submit.prevent="submitSchedule">
          <UAlert
            v-if="scheduleError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            title="Could not schedule activity"
            :description="scheduleError"
          />

          <UFormField label="Activity Type" name="activity_type_id">
            <USelect
              v-model="form.activity_type_id"
              :items="typeOptions"
              value-key="value"
              label-key="label"
              placeholder="Select activity type..."
              class="w-full"
            />
          </UFormField>

          <UFormField label="Summary" name="summary">
            <UInput
              v-model="form.summary"
              placeholder="e.g. Follow up on quotation"
              class="w-full"
            />
          </UFormField>

          <UFormField label="Due Date" name="date_deadline" required>
            <UInput
              v-model="form.date_deadline"
              type="date"
              required
              class="w-full"
            />
          </UFormField>

          <UFormField label="Note" name="note">
            <UTextarea
              v-model="form.note"
              placeholder="Optional details or instructions..."
              :rows="3"
              class="w-full"
            />
          </UFormField>
        </form>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            :disabled="scheduling"
            @click="scheduleModalOpen = false"
          />
          <UButton
            label="Schedule"
            icon="i-lucide-calendar-plus"
            color="primary"
            :loading="scheduling"
            :disabled="!form.date_deadline || scheduling"
            @click="submitSchedule"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
