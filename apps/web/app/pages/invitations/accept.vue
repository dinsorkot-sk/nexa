<script setup lang="ts">
import type { AuthFormField, FormError, FormSubmitEvent } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'auth',
  middleware: ['guest'],
});

interface AcceptInvitationState {
  name: string;
  password: string;
  confirmPassword: string;
}

const route = useRoute();
const api = useApi();

const invitationToken = computed(() => {
  const raw = route.query.token;
  return typeof raw === 'string' ? raw.trim() : '';
});

const fields: AuthFormField[] = [
  {
    name: 'name',
    type: 'text',
    label: 'Full name',
    placeholder: 'Jane Doe',
    required: true,
    autocomplete: 'name',
  },
  {
    name: 'password',
    type: 'password',
    label: 'Password',
    placeholder: 'At least 12 characters',
    required: true,
    autocomplete: 'new-password',
  },
  {
    name: 'confirmPassword',
    type: 'password',
    label: 'Confirm password',
    placeholder: 'Re-enter your password',
    required: true,
    autocomplete: 'new-password',
  },
];

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const accepted = ref(false);

function validate(state: Partial<AcceptInvitationState>): FormError[] {
  const errors: FormError[] = [];
  if (!state.name?.trim()) {
    errors.push({ name: 'name', message: 'Full name is required.' });
  } else if (state.name.trim().length > 120) {
    errors.push({ name: 'name', message: 'Full name must be 120 characters or fewer.' });
  }
  if (!state.password) {
    errors.push({ name: 'password', message: 'Password is required.' });
  } else if (state.password.length < 12) {
    errors.push({ name: 'password', message: 'Password must be at least 12 characters.' });
  }
  if (!state.confirmPassword) {
    errors.push({ name: 'confirmPassword', message: 'Please confirm your password.' });
  } else if (state.password && state.confirmPassword !== state.password) {
    errors.push({ name: 'confirmPassword', message: 'Passwords do not match.' });
  }
  return errors;
}

async function onSubmit(event: FormSubmitEvent<AcceptInvitationState>) {
  if (!invitationToken.value) return;
  errorMessage.value = null;
  loading.value = true;

  try {
    await api.post(
      '/auth/invitations/accept',
      {
        invitationToken: invitationToken.value,
        name: event.data.name.trim(),
        password: event.data.password,
      },
      { skipAuthRedirect: true },
    );
    accepted.value = true;
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      errorMessage.value = err.message;
    } else {
      errorMessage.value = 'Unable to accept invitation. The link may be invalid or expired.';
    }
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div v-if="!invitationToken" class="flex flex-col gap-4">
    <div class="text-center">
      <UIcon name="i-lucide-mail-warning" class="size-8 text-warning mx-auto mb-2" />
      <h1 class="text-xl font-semibold">Invalid invitation link</h1>
    </div>
    <UAlert
      color="warning"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      title="Missing invitation token"
      description="Please open the full invitation link from your email or ask your administrator for a new invite."
    />
    <UButton to="/login" label="Back to sign in" block />
  </div>

  <div v-else-if="accepted" class="flex flex-col gap-4">
    <div class="text-center">
      <UIcon name="i-lucide-check-circle-2" class="size-8 text-success mx-auto mb-2" />
      <h1 class="text-xl font-semibold">Account activated</h1>
    </div>
    <UAlert
      color="success"
      variant="subtle"
      icon="i-lucide-check-circle"
      title="Your account is ready"
      description="You can now sign in to your workspace using your email and password."
    />
    <UButton to="/login" label="Sign in" block />
  </div>

  <UAuthForm
    v-else
    title="Accept invitation"
    description="Set your name and password to activate your workspace account."
    icon="i-lucide-user-plus"
    :fields="fields"
    :validate="validate"
    :loading="loading"
    :submit="{ label: 'Activate account', block: true }"
    @submit="onSubmit"
  >
    <template #validation>
      <UAlert
        v-if="errorMessage"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        :title="errorMessage"
      />
    </template>

    <template #footer>
      <p class="text-center text-sm text-muted">
        Already activated?
        <ULink to="/login" class="text-primary font-medium">
          Sign in
        </ULink>
      </p>
    </template>
  </UAuthForm>
</template>
