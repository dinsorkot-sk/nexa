<script setup lang="ts">
import ActivitiesPanel from './ActivitiesPanel.vue';
import AttachmentsPanel from './AttachmentsPanel.vue';
interface MailMessageRow {
  id: number;
  body: string | null;
  subject: string | null;
  message_type: string | null;
  author_id: number | null;
  date: string | null;
}

const props = defineProps<{
  model: string;
  recordId: number;
}>();

const api = useApi();
const { formatDate } = useFormatters();

const loading = ref(false);
const posting = ref(false);
const loadError = ref<string | null>(null);
const postError = ref<string | null>(null);
const messageBody = ref('');
const messages = ref<MailMessageRow[]>([]);
const authorNames = ref<Record<number, string>>({});

function stripHtml(html: string | null | undefined): string {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim();
}

async function resolveAuthors(authorIds: number[]): Promise<void> {
  const missing = [...new Set(authorIds)].filter((id) => !(id in authorNames.value));
  if (missing.length === 0) return;
  try {
    const res = await api.post<{ records: Array<{ id: number; display_name?: string }> }>(
      '/model/res.partner/read',
      { ids: missing, fields: ['display_name'] },
    );
    const next = { ...authorNames.value };
    for (const rec of res.records) {
      next[rec.id] = String(rec.display_name ?? `#${rec.id}`);
    }
    authorNames.value = next;
  } catch {
    // Keep fallback author label on read error
  }
}

async function loadMessages(): Promise<void> {
  if (!props.model || !props.recordId) return;
  loading.value = true;
  loadError.value = null;
  try {
    const res = await api.post<{ records: MailMessageRow[] }>(
      '/model/mail.message/search_read',
      {
        domain: [
          ['model', '=', props.model],
          ['res_id', '=', props.recordId],
        ],
        fields: ['id', 'body', 'subject', 'message_type', 'author_id', 'date'],
        order: 'date desc, id desc',
        limit: 50,
      },
    );
    messages.value = res.records;
    const authorIds = res.records
      .map((m) => m.author_id)
      .filter((id): id is number => typeof id === 'number' && id > 0);
    await resolveAuthors(authorIds);
  } catch (err: unknown) {
    loadError.value = err instanceof Error ? err.message : 'Unable to load chatter messages.';
  } finally {
    loading.value = false;
  }
}

async function postMessage(): Promise<void> {
  const trimmed = messageBody.value.trim();
  if (!trimmed) return;
  posting.value = true;
  postError.value = null;
  try {
    await api.post(`/model/${props.model}/call/message_post`, {
      ids: [props.recordId],
      args: [{ body: trimmed }],
    });
    messageBody.value = '';
    await loadMessages();
  } catch (err: unknown) {
    postError.value = err instanceof Error ? err.message : 'Unable to post message.';
  } finally {
    posting.value = false;
  }
}

const bus = useBus();

const activeTab = ref('messages');
const activitiesPanelRef = ref<{ refresh: () => Promise<void>; count: number } | null>(null);
const attachmentsPanelRef = ref<{ refresh: () => Promise<void>; count: number } | null>(null);

const chatterTabs = computed(() => [
  {
    label: `Messages (${messages.value.length})`,
    icon: 'i-lucide-message-square',
    slot: 'messages',
    value: 'messages',
  },
  {
    label: activitiesPanelRef.value ? `Activities (${activitiesPanelRef.value.count})` : 'Activities',
    icon: 'i-lucide-calendar-clock',
    slot: 'activities',
    value: 'activities',
  },
  {
    label: attachmentsPanelRef.value ? `Attachments (${attachmentsPanelRef.value.count})` : 'Attachments',
    icon: 'i-lucide-paperclip',
    slot: 'attachments',
    value: 'attachments',
  },
]);

function refreshAll(): void {
  void loadMessages();
  void activitiesPanelRef.value?.refresh();
  void attachmentsPanelRef.value?.refresh();
}

bus.onEvent((ev) => {
  if (ev.event === 'bus.ready') return;
  const targetChannel = `${props.model},${props.recordId}`;
  if (!ev.channel || ev.channel === targetChannel) {
    void loadMessages();
    if (ev.event === 'mail.activity.done') {
      void activitiesPanelRef.value?.refresh();
    }
  }
});

watch(
  () => [props.model, props.recordId] as const,
  ([model, recordId]) => {
    void loadMessages();
    if (import.meta.client && model && recordId) {
      bus.connect({ channels: [`${model},${recordId}`] });
    }
  },
  { immediate: true },
);
</script>

<template>
  <UCard>
    <template #header>
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <UIcon name="i-lucide-message-square" class="size-4 text-muted" />
          <h2 class="text-base font-semibold">
            Chatter
          </h2>
        </div>
        <div class="flex items-center gap-2">
          <UBadge
            :label="bus.connected.value ? 'Live' : 'Offline'"
            :color="bus.connected.value ? 'success' : 'neutral'"
            variant="subtle"
            size="xs"
          />
          <UButton
            icon="i-lucide-refresh-cw"
            aria-label="Refresh chatter"
            size="xs"
            color="neutral"
            variant="ghost"
            :loading="loading"
            @click="refreshAll"
          />
        </div>
      </div>
    </template>

    <UTabs
      v-model="activeTab"
      :items="chatterTabs"
      class="w-full"
    >
      <template #messages>
        <div class="flex flex-col gap-4 pt-4">
          <div class="flex flex-col gap-2">
            <UTextarea
              v-model="messageBody"
              placeholder="Write a message or internal note..."
              :rows="2"
              :disabled="posting"
              class="w-full"
            />
            <div class="flex items-center justify-between gap-2">
              <p v-if="postError" class="text-xs text-error">
                {{ postError }}
              </p>
              <span v-else />
              <UButton
                label="Post"
                icon="i-lucide-send"
                size="sm"
                color="primary"
                :loading="posting"
                :disabled="!messageBody.trim()"
                @click="postMessage"
              />
            </div>
          </div>

          <UAlert
            v-if="loadError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            title="Failed to load messages"
            :description="loadError"
          />

          <UEmpty
            v-else-if="messages.length === 0 && !loading"
            icon="i-lucide-messages-square"
            title="No messages yet"
            description="Post a note to start the conversation on this record."
          />

          <ul v-else class="flex flex-col gap-3 divide-y divide-default">
            <li v-for="msg in messages" :key="msg.id" class="pt-3 first:pt-0">
              <div class="flex flex-wrap items-center justify-between gap-2 mb-1">
                <div class="flex items-center gap-2">
                  <span class="text-sm font-medium">
                    {{ msg.author_id ? (authorNames[msg.author_id] || `Partner #${msg.author_id}`) : 'System' }}
                  </span>
                  <UBadge
                    v-if="msg.message_type && msg.message_type !== 'comment'"
                    :label="msg.message_type"
                    color="neutral"
                    variant="subtle"
                    size="xs"
                  />
                </div>
                <span class="text-xs text-muted">
                  {{ formatDate(msg.date, 'th-TH') }}
                </span>
              </div>
              <p v-if="msg.subject" class="text-xs font-medium text-muted mb-0.5">
                {{ msg.subject }}
              </p>
              <p class="text-sm whitespace-pre-line">
                {{ stripHtml(msg.body) || '(empty message)' }}
              </p>
            </li>
          </ul>
        </div>
      </template>

      <template #activities>
        <div class="pt-4">
          <ActivitiesPanel
            ref="activitiesPanelRef"
            :model="model"
            :record-id="recordId"
            @changed="loadMessages"
          />
        </div>
      </template>

      <template #attachments>
        <div class="pt-4">
          <AttachmentsPanel
            ref="attachmentsPanelRef"
            :model="model"
            :record-id="recordId"
          />
        </div>
      </template>
    </UTabs>
  </UCard>
</template>
