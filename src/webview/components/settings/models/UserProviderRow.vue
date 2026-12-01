<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowUp, CircleAlert, CircleArrowUp, Info, Laptop, Layers, LoaderCircle, Route, Server, TriangleAlert, Unplug } from 'lucide-vue-next';
import type { UserModelProvider, UserModelUnavailableReason } from '@shared/user-models';
import { useLocalizedText, type ViewText } from '@/composables/useLocalizedText';
import { IsolatedText } from '@/components/isolated-text';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { rowStaggerDelay, useSettingsHostStates, useSettingsMachineHost, useSettingsPage } from '../settings-view';
import EndpointLogo from './EndpointLogo.vue';
import { useScopeHost } from './scope-host';

const props = defineProps<{
  provider: UserModelProvider;
  /** Saved just now: the row slides in, then its ground flashes once. */
  arrived: boolean;
}>();

const emit = defineEmits<{
  (e: 'edit'): void;
  (e: 'openFile'): void;
}>();

const { t } = useI18n();
const { rt, vt } = useLocalizedText();
const machineHost = useSettingsMachineHost();
const scopeHostOf = useScopeHost();
const scopeHost = computed(() => scopeHostOf());
const rowDelay = rowStaggerDelay(useSettingsPage().nextIndex());

// A host's own list names its host as this computer does; a remote engine cannot.
const originText = computed(() => {
  const host = machineHost()?.name;
  return props.provider.origin.kind === 'host' && host !== undefined ? t('settingsModal.models.hosts.fromList', { host }) : rt(props.provider.origin.label);
});

const REASON_ICONS: Partial<Record<UserModelUnavailableReason, typeof Info>> = {
  'endpoint-host-offline': Unplug,
  'endpoint-device-offline': Unplug,
  'route-unsupported-api': Route,
  'definition-conflict': TriangleAlert,
  'defined-on-host': Layers,
  'needs-update': ArrowUp,
};
const reason = computed(() => props.provider.reason);
// a host's state reads from this computer's facts of that host, as the picker and the Connect block word it, never from core's text
const HOST_STATE_KEYS: Partial<Record<UserModelUnavailableReason, string>> = { 'endpoint-host-offline': 'endpointHostOffline', 'needs-update': 'needsUpdate' };
const hostStates = useSettingsHostStates();
const reasonHostState = computed(() => (reason.value && hostStates ? hostStates(reason.value.detail.hostId) : undefined));
const reasonHost = computed(() => reasonHostState.value?.name ?? reason.value?.detail.host ?? machineHost()?.name ?? '');
const reasonAway = computed(() => (reason.value?.reason === 'endpoint-host-offline' ? reasonHostState.value?.away : undefined));
const reasonText = computed(() => {
  const shown = reason.value;
  if (!shown) return '';
  const key = HOST_STATE_KEYS[shown.reason];
  if (key === undefined || !hostStates) return rt(shown.text);
  const host = reasonHostState.value;
  if (host) return reasonAway.value?.text ?? t(`settings.userModelUnavailable.${key}`, { host: host.name });
  // a host this computer forgot has no name here
  return shown.reason === 'endpoint-host-offline' && shown.detail.hostId !== undefined ? t('settings.userModelUnavailable.endpointHostOfflineUnnamed') : rt(shown.text);
});
// Connect and Update are main's, so only the desktop overlay of a remote chat offers them, and only for its own host: a
// reason naming another host's id is not the scope host's to act on, and main connects only a host this computer saved.
const scopeHostsReason = computed(() => {
  const host = scopeHost.value;
  const named = reason.value?.detail.hostId;
  return host !== undefined && host.hostId() !== undefined && (named === undefined || named === host.hostId());
});
const reasonAction = computed<'review' | 'connect' | 'update' | undefined>(() => {
  switch (reason.value?.reason) {
    case 'definition-conflict': return 'review';
    // a host this app is too old for takes no Connect; its Connect block offers Check for updates
    case 'endpoint-host-offline': return scopeHostsReason.value && scopeHost.value?.outdated() !== true ? 'connect' : undefined;
    case 'needs-update': return scopeHostsReason.value ? 'update' : undefined;
    default: return undefined;
  }
});
const reasonBusy = computed(() => (reasonAction.value === 'connect' && scopeHost.value?.connecting.value === true)
  || (reasonAction.value === 'update' && scopeHost.value?.updating.value === true));
// why the row's Connect or Update did not take, until the next try or another reason
const actionFailure = ref<ViewText | undefined>();
watch(() => reason.value?.reason, () => {
  actionFailure.value = undefined;
});

async function runReasonAction(): Promise<void> {
  const host = scopeHost.value;
  if (reasonBusy.value) return;
  if (reasonAction.value === 'review') {
    emit('edit');
    return;
  }
  if (!host) return;
  actionFailure.value = undefined;
  const named = { host: reasonHost.value };
  if (reasonAction.value === 'connect') {
    const answer = await host.connect();
    if (answer && !answer.ok) actionFailure.value = answer.error ?? { key: 'settingsModal.models.hosts.connectFailed', named };
  } else if (reasonAction.value === 'update') {
    const answer = await host.update();
    if (answer?.outcome === 'failed') actionFailure.value = answer.error ?? { key: 'settingsModal.models.hosts.updateFailed', named };
  }
}

// The status's kind and tone are core's; the row only picks the dot's colour for them.
const statusState = computed<'ok' | 'off' | 'warn'>(() => {
  const { status } = props.provider;
  if (status.tone === 'warn') return 'warn';
  if (status.kind === 'router') return status.tone === 'ok' ? 'ok' : 'off';
  return status.kind === 'notSetUp' ? 'off' : 'ok';
});
// A llama.cpp router is managed on its own page; any other endpoint is edited in the endpoint form.
const action = computed(() => (props.provider.router ? t('settingsModal.account.manage') : t('settingsModal.models.edit')));
const editLabel = computed(() => t('settingsModal.models.actionLabel', { action: action.value, name: props.provider.name }));
</script>

<template>
  <li
    class="sm-row relative"
    :class="arrived && 'd-row-arrive d-flash-under after:pointer-events-none after:absolute after:inset-0 after:rounded-8 after:bg-(--d-accent-soft) after:opacity-0 after:content-[\'\']'"
    :style="{ '--sm-row-delay': rowDelay }"
    :data-testid="`user-provider-row-${provider.id}`"
    :data-arrived="arrived ? '' : undefined"
    :data-unavailable="reason ? '' : undefined"
  >
    <!-- a row this chat's host cannot run dims its name only, so its reason keeps its token's contrast -->
    <div
      class="sm-row-text flex items-center gap-3 transition-opacity duration-200"
      :class="reason && 'opacity-55'"
    >
      <span class="flex size-7 flex-none items-center justify-center rounded-8 border border-(--d-border) bg-(--d-panel) *:size-4">
        <EndpointLogo
          :preset="provider.preset"
          :provider="provider.id"
        />
      </span>
      <div class="flex min-w-0 flex-col gap-0.5">
        <div class="sm-row-label">
          <span class="wrap-anywhere"><IsolatedText :text="provider.name" /></span>
          <span
            class="rounded-5 px-1.5 text-10.5/4 font-medium"
            :class="provider.origin.kind === 'host' ? 'bg-[color-mix(in_srgb,var(--d-design-fill)_14%,transparent)] text-(--d-design-text)' : 'bg-(--d-accent-soft) text-(--d-accent-text)'"
            data-testid="user-provider-origin"
          >{{ originText }}</span>
        </div>
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-12 text-(--d-muted)">
          <!-- focusable, so a keyboard opens the tooltip, which reka names as the chip's description while it shows -->
          <Tooltip v-if="provider.locationChip">
            <TooltipTrigger as-child>
              <span
                tabindex="0"
                class="inline-flex min-h-5.5 max-w-full items-center gap-1 truncate rounded-4xl border border-(--d-border2) px-2 text-11 text-(--d-muted) hover:border-(--d-accent-fill) hover:text-(--d-text) focus-visible:text-(--d-text)"
                data-testid="user-provider-location"
              >
                <Laptop
                  v-if="provider.location.kind === 'thisComputer'"
                  class="size-3 flex-none"
                  aria-hidden="true"
                />
                <Server
                  v-else
                  class="size-3 flex-none"
                  aria-hidden="true"
                />
                <span class="truncate">{{ rt(provider.locationChip.text) }}</span>
              </span>
            </TooltipTrigger>
            <TooltipContent data-testid="user-provider-location-tooltip">
              {{ rt(provider.locationChip.tooltip) }}
            </TooltipContent>
          </Tooltip>
          <span
            class="wrap-anywhere"
            data-testid="user-provider-meta"
          >{{ rt(provider.meta) }}</span>
        </div>
        <p
          v-if="!provider.pickable && provider.notPickableReason"
          class="text-11.5 text-(--d-warning-text)"
          data-testid="user-provider-not-pickable"
        >
          {{ rt(provider.notPickableReason) }}
        </p>
      </div>
    </div>
    <div class="sm-row-control @max-[28rem]/settings:basis-full @max-[28rem]/settings:justify-start @max-[28rem]/settings:pl-10">
      <div class="sm-account">
        <span
          class="sm-account-status"
          :data-state="statusState"
          role="status"
          data-testid="user-provider-status"
        >
          <TriangleAlert
            v-if="statusState === 'warn'"
            class="size-3"
            aria-hidden="true"
          />
          <span
            v-else
            class="sm-account-dot"
            aria-hidden="true"
          />
          {{ rt(provider.status.text) }}
        </span>
        <button
          type="button"
          class="sm-button"
          :aria-label="editLabel"
          :data-opener="`${provider.router ? 'llama' : 'endpoint'}:${provider.id}`"
          data-testid="user-provider-edit"
          @click="emit('edit')"
        >
          {{ action }}
        </button>
      </div>
    </div>
    <div
      v-if="provider.error"
      class="d-tuck-in flex basis-full items-start gap-2 rounded-8 bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)] px-3 py-2 text-12 text-(--d-danger-text)"
      role="note"
      data-testid="user-provider-error"
    >
      <CircleAlert
        class="mt-0.5 size-3.5 flex-none"
        aria-hidden="true"
      />
      <p class="min-w-0 flex-1 wrap-anywhere">
        {{ rt(provider.error.message) }}
      </p>
      <button
        type="button"
        class="flex-none text-(--d-accent-text) underline-offset-2 hover:underline"
        @click="provider.error.action === 'edit' ? emit('edit') : emit('openFile')"
      >
        {{ provider.error.action === 'edit' ? t('settingsModal.models.edit') : t('settingsModal.models.openModelsJson') }}
      </button>
    </div>
    <Transition name="t-tuck">
      <p
        v-if="reason"
        class="ml-10 flex basis-full flex-wrap items-center gap-x-2.5 gap-y-1.5 text-12 @max-[28rem]/settings:ml-0"
        :class="reason.reason === 'defined-on-host' ? 'text-(--d-faint-text)' : 'text-(--d-warning-text)'"
        :data-reason="reason.reason"
        data-testid="user-provider-reason"
      >
        <component
          :is="reasonAway?.kind === 'appOutdated' ? CircleArrowUp : REASON_ICONS[reason.reason] ?? Info"
          class="size-3.5 flex-none self-start mt-0.5"
          aria-hidden="true"
        />
        <span class="min-w-0 flex-[0_1_auto] wrap-anywhere text-pretty">{{ reasonText }}</span>
        <button
          v-if="reasonAction === 'review'"
          type="button"
          class="flex-none text-(--d-accent-text) underline-offset-2 hover:underline"
          :aria-label="t('settingsModal.models.actionLabel', { action: t('settingsModal.models.review'), name: provider.name })"
          data-testid="user-provider-review"
          @click="runReasonAction"
        >
          {{ t('settingsModal.models.review') }}
        </button>
        <button
          v-else-if="reasonAction"
          type="button"
          class="sm-button h-6 flex-none px-2 text-11.5"
          :aria-label="t('settingsModal.models.actionLabel', { action: t(`settingsModal.models.hosts.${reasonAction}`), name: reasonHost })"
          :aria-disabled="reasonBusy ? 'true' : undefined"
          :data-testid="`user-provider-${reasonAction}`"
          @click="runReasonAction"
        >
          <LoaderCircle
            v-if="reasonBusy"
            class="d-spinning size-3"
            aria-hidden="true"
          />{{ t(`settingsModal.models.hosts.${reasonAction}`) }}
        </button>
      </p>
    </Transition>
    <Transition name="t-tuck">
      <p
        v-if="actionFailure"
        class="ml-10 flex basis-full items-start gap-1.5 text-12 text-(--d-danger-text) @max-[28rem]/settings:ml-0"
        role="alert"
        data-testid="user-provider-action-failed"
      >
        <CircleAlert
          class="mt-0.5 size-3.5 flex-none"
          aria-hidden="true"
        /><span class="min-w-0 wrap-anywhere">{{ vt(actionFailure) }}</span>
      </p>
    </Transition>
  </li>
</template>
