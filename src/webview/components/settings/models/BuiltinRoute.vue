<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, FileJson, Globe, LoaderCircle, Route } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import { baseUrlRefusal, gatewayAddress, type BuiltinProviderModels } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { useOpenerFocus } from '@/composables/useOpenerFocus';
import { AlertDialog, AlertDialogContent } from '@/components/ui/alert-dialog';
import ConfirmDialogLayout from '@/components/ConfirmDialogLayout.vue';
import type { BuiltinChange } from './builtin-change';
import { useSettingsLeaveGuard } from '../leave-guard';

const props = defineProps<{
  providerName: string;
  route?: BuiltinProviderModels['route'];
  /** pi's address of each API, the main one first, when a route sends some of them elsewhere on the gateway. */
  apiAddresses?: BuiltinProviderModels['apiAddresses'];
  /** The credential pi sends with this provider's requests, as core names it after "your". */
  credential: LocalizedText;
  change: BuiltinChange;
}>();

const emit = defineEmits<{
  (e: 'openFile'): void;
}>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const inputId = useId();
const hintId = useId();
const errorId = useId();

const address = ref('');
const error = ref<string | null>(null);
// Bumped on each refusal, so the field replays its shake.
const errorSeq = ref(0);
const stopped = ref(false);
// core's reason the last Stop routing was refused, until the next one
const stopRefusal = ref<string | null>(null);
const input = ref<HTMLInputElement | null>(null);
const routedTitle = ref<HTMLElement | null>(null);

// The address the dialog names, which passed core's own address check (`baseUrlRefusal`), so it holds no user name,
// password or query; core checks it again when it writes the route.
const confirming = ref<{ url: string; hostPort: string } | null>(null);
const returnFocus = useOpenerFocus(() => confirming.value !== null);

async function refuse(message: string): Promise<void> {
  error.value = message;
  errorSeq.value += 1;
  await nextTick();
  input.value?.focus();
}

// One change at a time: a route confirmed while another change is out would be dropped.
const busy = computed(() => props.change.pending.value !== null);

function ask(): void {
  if (busy.value) return;
  const url = address.value.trim();
  const refusal = baseUrlRefusal(url);
  if (refusal) {
    void refuse(rt(refusal));
    return;
  }
  error.value = null;
  confirming.value = { url, hostPort: new URL(url).host };
}

// The page stays alive under a nested form (KeepAlive), where its confirmation cannot show.
const shownPage = ref(true);
onActivated(() => (shownPage.value = true));
onDeactivated(() => (shownPage.value = false));
// A route is saved only through its confirmation, so the question's Save opens it and keeps the page.
useSettingsLeaveGuard({
  get name() {
    return t('settingsModal.leave.names.route', { provider: props.providerName });
  },
  dirty: () => !props.route && address.value.trim() !== '',
  canSave: () => !busy.value && baseUrlRefusal(address.value) === undefined,
  async save() {
    if (shownPage.value) ask();
    return false;
  },
  discard() {
    address.value = '';
    error.value = null;
  },
});

const routing = computed(() => props.change.pending.value === 'setRoute');
const stopping = computed(() => props.change.pending.value === 'stopRouting');
let focusRoutedTitle = false;

async function confirm(): Promise<void> {
  const target = confirming.value;
  confirming.value = null;
  if (!target) return;
  const sent = props.change.send({ kind: 'setRoute', baseUrl: target.url });
  if (!sent) return;
  const ack = await sent;
  if (!ack.ok) {
    await refuse(ack.errors.map((entry) => rt(entry.message)).join(' '));
    return;
  }
  stopped.value = false;
  focusRoutedTitle = true;
}

async function stop(): Promise<void> {
  const sent = props.change.send({ kind: 'stopRouting' });
  if (!sent) return;
  stopRefusal.value = null;
  const ack = await sent;
  if (!ack.ok) {
    stopRefusal.value = ack.errors.map((entry) => rt(entry.message)).join(' ');
    return;
  }
  address.value = '';
  stopped.value = true;
}

// The routed card and the form swap when core republishes the applied route, which can land after the ack; focus follows
// the side that entered.
function onSwapped(): void {
  if (props.route && focusRoutedTitle) {
    focusRoutedTitle = false;
    routedTitle.value?.focus();
  } else if (!props.route && stopped.value) {
    input.value?.focus();
  }
}

const describedby = computed(() => [error.value ? errorId : undefined, hintId].filter(Boolean).join(' '));

/** Where each API's requests go through `gateway`, by core's rule (`gatewayAddress`); empty for a provider of one address. */
function addressesThrough(gateway: string): { name: string; url: string }[] {
  const [main, ...others] = props.apiAddresses ?? [];
  if (main === undefined || others.length === 0) return [];
  return [main, ...others].map((entry) => ({ name: entry.name, url: gatewayAddress(gateway, main.baseUrl, entry.baseUrl) }));
}

const otherApis = computed(() => (props.apiAddresses ?? []).slice(1));
const confirmAddresses = computed(() => (confirming.value ? addressesThrough(confirming.value.url) : []));
const routedAddresses = computed(() => (props.route ? addressesThrough(props.route.baseUrl) : []));
</script>

<template>
  <div class="sm-group-head mt-6">
    {{ t('settingsModal.models.builtin.route') }}
  </div>
  <div
    :aria-busy="routing || stopping ? 'true' : undefined"
    data-testid="builtin-route"
  >
    <Transition
      name="t-swap-box"
      mode="out-in"
      @after-enter="onSwapped"
    >
      <div
        v-if="!route"
        key="form"
        class="flex max-w-160 flex-col gap-1.5"
      >
        <label
          :for="inputId"
          class="sm-field-label"
        >{{ t('settingsModal.models.builtin.gatewayAddress') }}</label>
        <div class="flex flex-wrap items-start gap-2">
          <div
            :key="errorSeq"
            class="sm-input sm-input-fill relative min-w-0 flex-[1_1_14rem]"
            :class="{ 'd-shake': error }"
            :data-invalid="error ? '' : undefined"
          >
            <Globe
              class="size-3.5 flex-none text-(--d-faint)"
              aria-hidden="true"
            />
            <input
              :id="inputId"
              ref="input"
              v-model="address"
              type="url"
              inputmode="url"
              spellcheck="false"
              autocomplete="off"
              placeholder="https://gateway.example.com/v1"
              :aria-describedby="describedby"
              :aria-invalid="error ? 'true' : undefined"
              data-testid="builtin-gateway-address"
              @input="error = null; stopped = false; stopRefusal = null"
              @keydown.enter.prevent="ask"
            >
            <span
              v-if="routing"
              class="absolute inset-x-2 -bottom-px h-0.5"
              aria-hidden="true"
            >
              <span class="d-sweep-bar block size-full rounded-4xl bg-(--d-hover) [--tone:var(--d-accent-fill)]" />
            </span>
          </div>
          <button
            type="button"
            class="sm-button @max-[28rem]/settings:flex-1"
            :aria-disabled="busy ? 'true' : undefined"
            data-testid="builtin-route-button"
            @click="ask"
          >
            <LoaderCircle
              v-if="routing"
              class="d-spinning size-3.5"
              aria-hidden="true"
            />
            <Route
              v-else
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.builtin.routeAction') }}
          </button>
        </div>
        <p
          v-if="error"
          :id="errorId"
          :key="errorSeq"
          class="d-tuck-in flex items-start gap-1.5 text-11.5 text-(--d-danger-text)"
          role="alert"
          data-testid="builtin-gateway-error"
        >
          <CircleAlert
            class="mt-0.5 size-3.25 flex-none"
            aria-hidden="true"
          />
          <span>{{ error }}</span>
        </p>
        <p
          :id="hintId"
          class="sm-hint"
        >
          {{ t('settingsModal.models.builtin.gatewayHint', { provider: providerName }) }}
          <template
            v-for="other in otherApis"
            :key="other.api"
          >
            {{ t('settingsModal.models.builtin.apiPathHint', { provider: providerName, api: other.name, apiBase: other.baseUrl, mainBase: apiAddresses![0]!.baseUrl }) }}
          </template>
        </p>
        <p
          v-if="stopped"
          class="d-swap-in text-12 text-(--d-success-text)"
          role="status"
          data-testid="builtin-route-stopped"
        >
          {{ t('settingsModal.models.builtin.stoppedRouting', { provider: providerName }) }}
        </p>
      </div>
      <div
        v-else
        key="card"
        class="flex max-w-160 flex-col gap-2 rounded-11 border border-[color-mix(in_srgb,var(--d-warning-fill)_45%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_7%,transparent)] p-3.5"
        data-testid="builtin-routed"
      >
        <p
          ref="routedTitle"
          tabindex="-1"
          class="flex flex-wrap items-center gap-2 font-semibold wrap-anywhere focus-visible:outline-hidden"
        >
          <Route
            class="size-3.5 flex-none text-(--d-warning-text)"
            aria-hidden="true"
          />
          <span class="min-w-0 flex-[1_1_10rem]">{{ t('settingsModal.models.builtin.routedThrough', { hostPort: route.hostPort }) }}</span>
          <span
            v-if="route.handWritten"
            class="rounded-5 border border-(--d-border2) px-1.5 text-10.5/4 font-medium text-(--d-design-text)"
            data-testid="builtin-route-hand-written"
          >{{ t('settingsModal.models.builtin.setInModelsJson') }}</span>
        </p>
        <code class="font-mono text-11.5 wrap-anywhere text-(--d-text) select-text">{{ route.baseUrl }}</code>
        <p
          v-if="routedAddresses.length === 0"
          class="sm-hint"
        >
          {{ t('settingsModal.models.builtin.routedTip', { url: route.baseUrl }) }}
        </p>
        <template v-else>
          <p class="sm-hint">
            {{ t('settingsModal.models.builtin.routedTipApis') }}
          </p>
          <ul
            class="flex flex-col gap-0.5 text-11.5 wrap-anywhere"
            data-testid="builtin-routed-addresses"
          >
            <li
              v-for="entry in routedAddresses"
              :key="entry.name"
            >
              {{ t('settingsModal.models.builtin.apiAddress', { api: entry.name }) }}
              <code class="font-mono text-(--d-text) select-text">{{ entry.url }}</code>
            </li>
          </ul>
        </template>
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="route.handWritten"
            type="button"
            class="sm-button"
            data-opener="models-json"
            data-testid="builtin-route-open-file"
            @click="emit('openFile')"
          >
            <FileJson
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.openModelsJson') }}
          </button>
          <button
            v-else
            type="button"
            class="sm-button"
            :aria-disabled="busy ? 'true' : undefined"
            data-testid="builtin-stop-routing"
            @click="stop"
          >
            <LoaderCircle
              v-if="stopping"
              class="d-spinning size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.builtin.stopRouting') }}
          </button>
        </div>
        <p
          v-if="stopRefusal"
          class="d-tuck-in flex items-start gap-1.5 text-12 text-(--d-danger-text)"
          role="alert"
          data-testid="builtin-stop-refused"
        >
          <CircleAlert
            class="mt-0.5 size-3.25 flex-none"
            aria-hidden="true"
          /><span class="min-w-0 wrap-anywhere">{{ stopRefusal }}</span>
        </p>
      </div>
    </Transition>
  </div>

  <AlertDialog
    :open="confirming !== null"
    @update:open="(next: boolean) => !next && (confirming = null)"
  >
    <AlertDialogContent
      class="max-w-md gap-0 overflow-hidden p-0"
      data-testid="builtin-route-confirm"
      @close-auto-focus="returnFocus"
    >
      <ConfirmDialogLayout
        :icon="Route"
        tone="warning"
        :title="t('settingsModal.models.builtin.confirmTitle', { provider: providerName, hostPort: confirming?.hostPort ?? '' })"
        :cancel-label="t('settingsModal.models.endpoint.cancel')"
        :confirm-label="t('settingsModal.models.builtin.confirmAction')"
        danger
        @cancel="confirming = null"
        @confirm="confirm"
      >
        <template #description>
          <span
            class="wrap-anywhere text-(--d-text)"
            data-testid="builtin-route-confirm-body"
          >{{ confirmAddresses.length === 0
            ? t('settingsModal.models.builtin.confirmBody', { provider: providerName, credential: rt(credential), url: confirming?.url ?? '' })
            : t('settingsModal.models.builtin.confirmBodyApis', { provider: providerName, credential: rt(credential) }) }}</span>
        </template>
        <ul
          v-if="confirmAddresses.length > 0"
          class="flex flex-col gap-0.5 text-12 wrap-anywhere text-(--d-muted)"
          data-testid="builtin-route-confirm-addresses"
        >
          <li
            v-for="entry in confirmAddresses"
            :key="entry.name"
          >
            {{ t('settingsModal.models.builtin.apiAddress', { api: entry.name }) }}
            <code class="font-mono text-(--d-text)">{{ entry.url }}</code>
          </li>
        </ul>
      </ConfirmDialogLayout>
    </AlertDialogContent>
  </AlertDialog>
</template>
