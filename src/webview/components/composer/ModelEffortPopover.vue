<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, shallowRef, useId, useTemplateRef, watch, type ComponentPublicInstance, type VNode } from 'vue';
import { unrefElement } from '@vueuse/core';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { Check, ChevronUp, Cpu, Globe, Info, LoaderCircle, Moon, Plus, Puzzle, Route, Settings2 } from 'lucide-vue-next';
import { isolated, withoutIsolates } from '@shared/bidi-isolate';
import { failureText, type HostActionResult } from '@shared/connect-failure';
import type { AcceptableValue } from 'reka-ui';
import type { EffortLevel, ModelInfo } from '@shared/types/settings';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_CONTENT } from '@/components/chat-header/menuStyles';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import SlidingIndicator from '@/components/SlidingIndicator.vue';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { modelGroupOf, modelLogo, type ModelGroupHeading } from '@/composables/useModelIdentity';
import { userModelUnavailableText } from '@/components/settings/model-options';
import LlamaProgress from '@/components/settings/models/LlamaProgress.vue';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useSlidingIndicator } from '@/composables/useSlidingIndicator';
import { listedModelLabel, MODEL_VENDOR_NAMES, modelVendor } from '@shared/model-vendor';
import { ACCOUNT_PROVIDER_NAMES } from '@shared/settings-sections';
import { usePickerModels } from '@/composables/usePickerModels';
import { useOpenSettings } from '@/composables/useOpenSettings';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useConnectionStore } from '@/stores/useConnectionStore';
import { remPx } from '@/composables/useRemPx';
import { chatHostAction, hostConnector, useChatHost, withHostUpdates } from '@/composables/useChatHost';
import { useHostNames, type HostName } from '@/composables/useHostNames';
import { IsolatedText } from '@/components/isolated-text';
import { inRouterOrder, routerKindTag } from './router-model-order';

const { t, te, locale } = useI18n();
const { postMessage, onMessage } = usePlatformBridge();
const settingsStore = useSettingsStore();
const { availableModels, activeModel, defaultModel, panelThinking, panelThinkingModel } = storeToRefs(settingsStore);

const chatModel = computed(() => activeModel.value || defaultModel.value);
const current = computed(() => availableModels.value.find((model) => model.value === chatModel.value));

// A remote chat whose host runs some models on its own credentials shows the user's sign-in and the host's environment
// apart, each named as this computer names it; otherwise one list.
const host = useChatHost();
const listed = usePickerModels();
const pickerModels = computed(() => withHostUpdates(listed.value, host.value));
const openSettings = useOpenSettings();
const noProvidersId = useId();

interface ModelGroup extends ModelGroupHeading {
  models: ModelInfo[];
}

function providerGroups(list: readonly ModelInfo[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const model of list) {
    const heading = modelGroupOf(model);
    const group = groups.get(heading.key) ?? { ...heading, models: [] };
    group.models.push(model);
    groups.set(heading.key, group);
  }
  return [...groups.values()].map((group) => ({ ...group, models: inRouterOrder(group.models) }));
}

// A model of the host's own list runs on the host's environment whatever credential it reads.
const onHost = (model: ModelInfo): boolean => model.credentialSource === 'host' || model.origin?.kind === 'host';
const sources = computed(() => {
  const label = host.value;
  const hosted = pickerModels.value.filter(onHost);
  if (!label || hosted.length === 0) return [{ source: undefined, label: undefined, groups: providerGroups(pickerModels.value) }];
  const own = pickerModels.value.filter((model) => !onHost(model));
  return [
    { source: 'client' as const, label: t('composer.modelSourceClient'), groups: providerGroups(own) },
    { source: 'host' as const, label: t('composer.modelSourceHost', { host: isolated(label.name) }), groups: providerGroups(hosted) },
  ].filter((group) => group.groups.length > 0);
});
const noProviders = computed(() => sources.value.every((source) => source.groups.length === 0));

function hostHint(model: ModelInfo): string | undefined {
  if (model.credentialSource !== 'host' || !host.value) return undefined;
  return t('composer.modelHostHint', { host: isolated(host.value.name), provider: MODEL_VENDOR_NAMES[modelVendor(model)] });
}

const thinkingModel = computed(() => availableModels.value.find((model) => model.value === (panelThinkingModel.value || chatModel.value)));
const effortLevels = computed<EffortLevel[]>(() => thinkingModel.value?.supportedEffortLevels ?? []);
const thinkingOn = computed(() => panelThinking.value !== null && (!panelThinking.value.thinkingDisabled || thinkingModel.value?.backend === 'openai'));
const showEffort = computed(() => thinkingOn.value && (thinkingModel.value?.supportsAdaptiveThinking ?? false) && effortLevels.value.length > 0);
const effort = computed<EffortLevel | undefined>(() => panelThinking.value?.effort ?? effortLevels.value[0]);
const effortIndex = computed(() => (effort.value ? effortLevels.value.indexOf(effort.value) : 0));
const effortGroup = useTemplateRef('effortGroup');
const { box: effortBox, animate: effortAnimate } = useSlidingIndicator(() => effortGroup.value?.$el as HTMLElement | undefined, '[role="menuitemradio"]', effortIndex);

const triggerLabel = computed(() => {
  const name = current.value ? listedModelLabel(current.value, availableModels.value) : chatModel.value;
  return showEffort.value && effort.value ? `${name} · ${t(`settingsModal.effort.${effort.value}`)}` : name;
});
// Core marks every model of a built-in provider routed through a gateway with the gateway's host:port.
const routedThrough = computed(() => current.value?.routedThrough);
const triggerAriaLabel = computed(() => `${t('composer.modelFor')}: ${triggerLabel.value}${routedThrough.value ? t('composer.routedSuffix', { hostPort: routedThrough.value }) : ''}`);
// The trigger sits inside the tooltip's popper root, so it anchors the tooltip, not the menu; the menu gets it as `reference`.
const modelTrigger = useTemplateRef<ComponentPublicInstance>('modelTrigger');
const triggerElement = computed(() => unrefElement(modelTrigger) as HTMLElement | undefined);
const groupRoute = (group: ModelGroup): string | undefined => group.models.find((model) => model.routedThrough !== undefined)?.routedThrough;
// The pi package that registered an extension group's provider, for its "From <package>" badge.
const groupPackage = (group: ModelGroup): string | undefined => {
  const origin = group.models[0]?.origin;
  return origin?.kind === 'extension' ? origin.packageName : undefined;
};
// Core's location chip of a provider whose endpoint this chat reaches through a machine; one provider shares one location.
const groupReachChip = (group: ModelGroup): string | undefined => {
  const chip = group.models.find((model) => model.reachChip !== undefined)?.reachChip;
  return chip === undefined ? undefined : rt(chip);
};
const isHostListGroup = (group: ModelGroup): boolean => group.models[0]?.origin?.kind === 'host';
const kindTags = computed(() => new Map(pickerModels.value.flatMap((model) => {
  const tag = routerKindTag(model.routerKind, (key, named) => t(key, named ?? {}));
  return tag === undefined ? [] : [[model.value, tag] as const];
})));

function selectModel(value: AcceptableValue): void {
  if (typeof value !== 'string') return;
  // Sent for the current model too, which withdraws a pick core holds for a sign-in; the label changes only on core's modelUpdate.
  postMessage({ type: 'setActiveModel', model: value });
}

function selectEffort(value: AcceptableValue): void {
  if (typeof value !== 'string' || value === effort.value) return;
  const level = effortLevels.value.find((candidate) => candidate === value);
  if (level) postMessage({ type: 'setPanelEffort', effort: level, model: panelThinkingModel.value || chatModel.value });
}

const currentLogo = computed(() => (current.value ? modelLogo(current.value) : undefined));

// A model core marks unavailable (outside the user's plan, a remote chat's loopback endpoint, or a user model's reason): shown, muted, never picked.
function unavailableTitle(model: ModelInfo): string | undefined {
  const unavailable = model.unavailable;
  if (!unavailable && model.routerState?.tooltip) return rt(model.routerState.tooltip);
  if (!unavailable) return model.toolCalling === 'no' ? t('settingsModal.models.endpoint.chatOnlyNote') : model.description;
  if (unavailable.reason === 'not-in-plan') return t('composer.modelNotInPlanTitle', { provider: ACCOUNT_PROVIDER_NAMES[unavailable.provider], model: model.displayName });
  if (unavailable.reason === 'loopback-endpoint') {
    const { endpoint } = unavailable;
    return host.value ? t('composer.modelUnavailableLoopback', { endpoint, host: host.value.name }) : t('composer.modelUnavailableLoopbackHere', { endpoint });
  }
  return withoutIsolates(unavailableReason(model));
}

// marked with isolated() where it names a host, a computer or a provider
function unavailableReason(model: ModelInfo): string {
  const reason = model.unavailable?.reason;
  if (reason === 'not-in-plan') return t('composer.modelNotInPlan');
  if (reason === 'loopback-endpoint') return host.value ? t('composer.modelUnavailable', { host: host.value.name }) : t('composer.modelUnavailableHere');
  const away = awayEndpointHost(model);
  if (away) return awayLine(away);
  return userModelUnavailableText(model, t, te, host.value?.name, hostNames.value);
}

// Main's words for an endpoint host Connect cannot help or must reinstall, as its banners say them.
function awayLine(away: HostName): string {
  const named = isolated(away.name);
  if (away.appOutdated) return t(away.appOutdated.outdated === 'floor' ? 'hostUpdate.appOutdatedFloor' : 'hostUpdate.appOutdated', { host: named, from: away.appOutdated.serverVersion });
  const by = away.removed?.by;
  return by === undefined ? t('remote.removedFound', { host: named }) : t('remote.removedBy', { host: named, device: isolated(by) });
}

// The row actions that keep the menu open, in one state: Load (`load:<model>`), Connect (`connect:<host id>`) and Add to
// <host> (`add:<provider>`, one add covers the provider's every model). Each is busy from its press until core answers;
// a failure, or an add's outcome, is a line that lasts while the menu is open.
type ActionState = { state: 'busy' } | { state: 'added' } | { state: 'failed'; text: () => string };
const actions = shallowRef<ReadonlyMap<string, ActionState>>(new Map());
const loadKey = (model: ModelInfo): string => `load:${model.value}`;
const connectKey = (hostId: string): string => `connect:${hostId}`;
const addKey = (provider: string): string => `add:${provider}`;
const isBusy = (key: string): boolean => actions.value.get(key)?.state === 'busy';

function setActions(edit: (next: Map<string, ActionState>) => void): void {
  const next = new Map(actions.value);
  edit(next);
  if (next.size !== actions.value.size || [...next].some(([key, action]) => actions.value.get(key) !== action)) actions.value = next;
}

// One live region for the menu, so an outcome every row of a provider shows is announced once.
const announcement = ref<(() => string) | undefined>(undefined);

function failAction(key: string, text: () => string): void {
  setActions((next) => next.set(key, { state: 'failed', text }));
  announcement.value = text;
}

// Add to <host>: the host engine writes this computer's entry for the built-in provider into its own list, then
// republishes the chat's models, which makes the rows pickable.
const hostLabel = (): string => isolated(host.value?.name ?? '');

function addToHost(model: ModelInfo): void {
  const provider = model.origin?.provider;
  if (provider === undefined || isBusy(addKey(provider))) return;
  setActions((next) => next.set(addKey(provider), { state: 'busy' }));
  postMessage({ type: 'addUserModelToHost', provider });
}

const stopHostAdds = onMessage((message) => {
  if (message.type !== 'addUserModelToHostResult') return;
  const key = addKey(message.provider);
  if (!isBusy(key)) return;
  if (message.ok) {
    setActions((next) => next.set(key, { state: 'added' }));
    announcement.value = () => t('settingsModal.models.hosts.added', { host: hostLabel() });
    return;
  }
  const error = message.error;
  failAction(key, () => (error ? rt(error) : t('settingsModal.models.hosts.addFailed', { host: hostLabel() })));
});
onUnmounted(stopHostAdds);

// A dropped connection loses the host's answer, so an add still waiting ends there.
const connection = useConnectionStore();
connection.attach();
watch(() => connection.away, (away) => {
  if (!away) return;
  for (const [key, action] of actions.value) {
    if (key.startsWith('add:') && action.state === 'busy') failAction(key, () => t('composer.hostAddLost', { host: hostLabel() }));
  }
});

// Connect on a model whose endpoint lives on a host that is not connected: main runs its connect flow for that host by id
// and answers how the attempt ended. The name shown is the one this computer's host store gives that id, never the one an
// engine sent. A host this app is too old for offers Check for updates instead, since a Connect can only fail.
const connectHost = hostConnector();
const hostNames = useHostNames();
const offlineHostId = (model: ModelInfo): string | undefined => (model.unavailable?.reason === 'endpoint-host-offline' ? model.unavailableDetail?.hostId : undefined);
const savedHostName = (hostId: string): string | undefined => hostNames.value?.get(hostId)?.name;
function awayEndpointHost(model: ModelInfo): HostName | undefined {
  const hostId = offlineHostId(model);
  const saved = hostId === undefined ? undefined : hostNames.value?.get(hostId);
  return saved?.appOutdated || saved?.removed ? saved : undefined;
}
const outdatedEndpointHost = (model: ModelInfo): HostName | undefined => (awayEndpointHost(model)?.appOutdated ? awayEndpointHost(model) : undefined);

// Update on a model this computer's key would run only once the chat's host takes this computer's route: Switch now of the
// host's pending switch, which main confirms; with no switch pending, the reason line stands alone.
function offersHostUpdate(model: ModelInfo): boolean {
  const update = host.value?.update;
  return model.unavailable?.reason === 'needs-update' && model.unavailableDetail?.hostId === undefined && update !== undefined && update.phase !== 'appOutdated';
}

function connectLabel(model: ModelInfo, hostId: string): string {
  const name = savedHostName(hostId);
  return name === undefined ? t('composer.connectModelLabel', { model: model.displayName }) : t('composer.connectLabel', { host: name, model: model.displayName });
}

async function connectEndpointHost(hostId: string): Promise<void> {
  const key = connectKey(hostId);
  if (!connectHost || isBusy(key)) return;
  const busy: ActionState = { state: 'busy' };
  setActions((next) => next.set(key, busy));
  let result: HostActionResult | undefined;
  try {
    result = await connectHost(hostId);
  } catch {
    // main refused (no click or key in the shown chat, or a host no model of this computer's is on) and logged why
  }
  // a wait the menu's close or the republished models ended hears nothing more
  if (actions.value.get(key) !== busy) return;
  const name = savedHostName(hostId);
  const failure = result?.failure;
  const error = result?.error;
  if (result === undefined) failAction(key, () => (name === undefined ? t('composer.connectFailedUnnamed') : t('composer.connectFailed', { host: isolated(name) })));
  else if (failure) failAction(key, () => (name === undefined ? t('composer.connectAttemptFailedUnnamed') : failureText(failure, isolated(name), (message, named, plural) => (plural === undefined ? t(message, named ?? {}) : t(message, named ?? {}, plural)), locale.value)));
  else if (error) failAction(key, () => rt(error));
  // connected, or handed to the Connect dialog, which shows how it ends
  else setActions((next) => next.delete(key));
}

// The line an action's outcome puts in the row's reason line, while the menu is open.
function actionLine(model: ModelInfo): { kind: 'add' | 'connect'; text: string; tone: 'success' | 'danger' } | undefined {
  const add = model.origin === undefined ? undefined : actions.value.get(addKey(model.origin.provider));
  if (add?.state === 'added') return { kind: 'add', text: t('settingsModal.models.hosts.added', { host: hostLabel() }), tone: 'success' };
  if (add?.state === 'failed') return { kind: 'add', text: add.text(), tone: 'danger' };
  const hostId = offlineHostId(model);
  const connect = hostId === undefined ? undefined : actions.value.get(connectKey(hostId));
  return connect?.state === 'failed' ? { kind: 'connect', text: connect.text(), tone: 'danger' } : undefined;
}

// Only an add outlives a close: the host's answer, or a dropped connection, ends it. A connect's outcome shows only in the
// menu that asked, and core may leave a load's model Not loaded when the router refuses it, so neither waits past the menu.
const menuOpen = ref(false);
function openChanged(open: boolean): void {
  menuOpen.value = open;
  if (open) return;
  arrived.value = new Set();
  announcement.value = undefined;
  setActions((next) => {
    for (const [key, action] of next) if (!key.startsWith('add:') || action.state !== 'busy') next.delete(key);
  });
}

// A focused action that unmounts would leave the focus on the body, where the menu's keys no longer reach: it moves to the
// row's item once that can be picked, else the next item that can, else the previous one.
function keepFocus(vnode: VNode): void {
  const item = vnode.el instanceof HTMLElement ? vnode.el : undefined;
  const content = item?.closest<HTMLElement>('[data-reka-menu-content]');
  if (!item || !content || !item.contains(document.activeElement)) return;
  const items = [...content.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
  const at = items.indexOf(item);
  const row = item.parentElement;
  void nextTick(() => {
    if (!content.isConnected || content.contains(document.activeElement)) return;
    const usable = (candidate: HTMLElement): boolean => candidate.isConnected && !candidate.hasAttribute('data-disabled');
    const inRow = row?.isConnected ? [...row.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(usable) : undefined;
    (inRow ?? items.slice(at + 1).find(usable) ?? items.slice(0, at).reverse().find(usable) ?? content).focus();
  });
}

// A llama.cpp router model: core's state line, and Load without leaving the chat. Its value is `<provider>/<id>`.
const { rt } = useLocalizedText();
type RouterState = NonNullable<ModelInfo['routerState']>['state'];
const ROUTER_TONE: Readonly<Record<RouterState, string>> = {
  unloaded: 'd-tone-faint',
  loading: 'd-tone-accent',
  loaded: 'd-tone-success',
  sleeping: 'd-tone-info',
  failed: 'd-tone-danger',
};

// Models that turned Loaded while the menu was open pop their dot once.
const arrived = ref<ReadonlySet<string>>(new Set());
watch(availableModels, (models, previous) => {
  // a Load waits until its model leaves Not loaded, a Connect until no model waits on its host or main answers; neither follows
  // other republishes
  const unloaded = new Set(models.filter((model) => model.routerState?.state === 'unloaded').map(loadKey));
  const offline = new Set(models.map(offlineHostId).filter((hostId) => hostId !== undefined).map(connectKey));
  setActions((next) => {
    for (const [key, action] of next) {
      if (action.state !== 'busy') continue;
      if ((key.startsWith('load:') && !unloaded.has(key)) || (key.startsWith('connect:') && !offline.has(key))) next.delete(key);
    }
  });
  if (!menuOpen.value) return;
  const before = new Map(previous.map((model) => [model.value, model.routerState?.state]));
  const loadedNow = models.filter((model) => model.routerState?.state === 'loaded' && before.has(model.value) && before.get(model.value) !== 'loaded');
  if (loadedNow.length > 0) arrived.value = new Set([...arrived.value, ...loadedNow.map((model) => model.value)]);
});

function loadRouterModel(model: ModelInfo): void {
  const provider = model.origin?.provider;
  if (provider === undefined || isBusy(loadKey(model))) return;
  setActions((next) => next.set(loadKey(model), { state: 'busy' }));
  postMessage({ type: 'llamaRouterRequest', providerId: provider, action: { kind: 'load', modelId: model.value.slice(provider.length + 1) } });
}

function routerDetails(model: ModelInfo): void {
  if (model.origin) openSettings({ kind: 'llama', providerId: model.origin.provider });
}
</script>

<template>
  <DropdownMenu @update:open="openChanged">
    <!-- a routed model's trigger names its gateway in a tooltip; any other keeps the plain title -->
    <Tooltip :disabled="routedThrough === undefined">
      <TooltipTrigger as-child>
        <DropdownMenuTrigger
          ref="modelTrigger"
          class="d-tool-btn h-7 min-w-0 shrink gap-1.5 rounded-full px-2.25 text-xs"
          :title="routedThrough === undefined ? t('composer.modelFor') : undefined"
          :aria-label="triggerAriaLabel"
          data-testid="composer-model"
        >
          <ProviderLogo
            v-if="currentLogo"
            :provider="currentLogo"
            class="size-3.5"
          />
          <Cpu
            v-else
            class="size-3.5"
            aria-hidden="true"
          />
          <span class="truncate @max-[32.5rem]:hidden">{{ triggerLabel }}</span>
          <Route
            v-if="routedThrough"
            class="size-3 shrink-0 text-(--d-warning-text)"
            aria-hidden="true"
            data-testid="composer-model-routed"
          />
          <ChevronUp
            class="size-2.75 shrink-0"
            aria-hidden="true"
          />
        </DropdownMenuTrigger>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        data-testid="composer-model-routed-tooltip"
      >
        {{ t('composer.routedThrough', { hostPort: routedThrough }) }}
      </TooltipContent>
    </Tooltip>
    <DropdownMenuContent
      side="top"
      align="end"
      :side-offset="remPx(0.5)"
      v-bind="triggerElement ? { reference: triggerElement } : {}"
      :class="[MENU_CONTENT, 'max-h-[min(38.75rem,var(--reka-dropdown-menu-content-available-height))] w-67.5 overflow-y-auto rounded-xl p-1.5']"
      data-testid="composer-model-menu"
    >
      <DropdownMenuLabel class="px-2 pb-1.5 pt-1 text-10.5 font-normal uppercase tracking-[.06em] text-(--d-faint)">
        {{ t('composer.modelFor') }}
      </DropdownMenuLabel>
      <p
        class="sr-only"
        role="status"
        data-testid="composer-model-status"
      >
        {{ announcement ? withoutIsolates(announcement()) : '' }}
      </p>
      <DropdownMenuRadioGroup
        :model-value="chatModel"
        :aria-label="t('composer.modelFor')"
        @update:model-value="selectModel"
      >
        <DropdownMenuGroup
          v-for="(source, sourceIndex) in sources"
          :key="source.source ?? 'all'"
          :aria-label="source.label === undefined ? undefined : withoutIsolates(source.label)"
          :data-credential-source="source.source"
        >
          <template v-if="source.label">
            <DropdownMenuSeparator
              v-if="sourceIndex > 0"
              class="mx-0.5 my-1.5 bg-(--d-border)"
            />
            <div
              class="truncate px-2 pt-1.5 pb-0.5 text-10 font-semibold tracking-[.06em] text-(--d-faint) uppercase"
              role="presentation"
              data-testid="composer-model-source"
              :data-credential-source="source.source"
            >
              <IsolatedText :text="source.label" />
            </div>
          </template>
          <template
            v-for="group in source.groups"
            :key="group.key"
          >
            <div
              class="flex items-center gap-1.75 px-2.25 pb-0.75 pt-1.5 text-10.5 text-(--d-faint)"
              role="presentation"
              data-testid="composer-model-group"
            >
              <ProviderLogo
                v-if="group.logo"
                :provider="group.logo"
                class="size-3"
              />
              <Puzzle
                v-else-if="group.extension"
                class="size-3"
                aria-hidden="true"
              />
              <Globe
                v-else
                class="size-3"
                aria-hidden="true"
              />
              <bdi class="min-w-0 truncate">{{ group.name }}</bdi>
              <span
                v-if="groupPackage(group)"
                class="min-w-0 truncate rounded-5 bg-[color-mix(in_srgb,var(--d-design-fill)_14%,transparent)] px-1.25 text-10/4 font-medium text-(--d-design-text)"
                :title="t('piProvider.packageTitle', { package: groupPackage(group) })"
                data-testid="composer-model-group-package"
              ><IsolatedText :text="t('piProvider.fromPackage', { package: isolated(groupPackage(group)!) })" /></span>
              <span
                v-else-if="isHostListGroup(group) && host"
                class="min-w-0 truncate rounded-5 bg-[color-mix(in_srgb,var(--d-design-fill)_14%,transparent)] px-1.25 text-10/4 font-medium text-(--d-design-text)"
                data-testid="composer-model-group-host-list"
              ><IsolatedText :text="t('settingsModal.models.hosts.fromList', { host: hostLabel() })" /></span>
              <!-- the text is a block of its own, since an ellipsis never applies to a flex container's bare text -->
              <span
                v-if="groupReachChip(group)"
                class="inline-flex min-h-4 min-w-0 max-w-full items-center rounded-4xl border border-(--d-border2) px-2 text-10 text-(--d-muted)"
                :title="groupReachChip(group)"
                data-testid="composer-model-group-reach"
              ><span class="truncate">{{ groupReachChip(group) }}</span></span>
              <span
                v-if="groupRoute(group)"
                class="inline-flex min-w-0 items-center gap-1 text-(--d-warning-text)"
                :title="t('composer.routedThrough', { hostPort: groupRoute(group) })"
                data-testid="composer-model-group-routed"
              >
                <Route
                  class="size-3 shrink-0"
                  aria-hidden="true"
                /><span class="truncate">{{ groupRoute(group) }}</span>
              </span>
            </div>
            <!-- a row too narrow for the name, its badges and an action beside each other puts the action under the name's text -->
            <div
              v-for="model in group.models"
              :key="model.value"
              class="@container/model-row flex flex-wrap items-center gap-1"
              role="none"
            >
              <DropdownMenuRadioItem
                :value="model.value"
                :title="unavailableTitle(model)"
                :disabled="model.unavailable !== undefined"
                :data-unavailable="model.unavailable?.reason"
                class="min-w-0 grow basis-44 gap-2.25 @max-[24rem]/model-row:basis-full rounded-7 px-2.25 py-1.5 text-13 text-(--d-text) focus:bg-(--d-hover) focus:text-(--d-text) data-[state=checked]:bg-(--d-accent-soft) data-disabled:pointer-events-auto data-disabled:cursor-default data-disabled:opacity-100 [&>span:first-child]:hidden"
                data-testid="composer-model-option"
              >
                <!-- an unavailable model dims its logo and name only, so its reason keeps its token's contrast (palette-contrast.test.ts) -->
                <ProviderLogo
                  v-if="modelLogo(model)"
                  :provider="modelLogo(model)!"
                  class="size-3.75"
                  :class="model.unavailable && 'opacity-50'"
                />
                <Cpu
                  v-else
                  class="size-3.75 shrink-0 text-(--d-faint)"
                  :class="model.unavailable && 'opacity-50'"
                  aria-hidden="true"
                />
                <span class="flex min-w-0 flex-1 flex-col">
                  <!-- a router model's kind tag goes under the name when the row is too narrow for both -->
                  <span
                    class="flex min-w-0 items-center gap-x-1.5"
                    :class="[model.unavailable && 'opacity-50', model.routerKind && 'flex-wrap']"
                  >
                    <span
                      class="truncate"
                      :title="model.displayName"
                      data-testid="composer-model-name"
                    >{{ model.displayName }}</span>
                    <span
                      v-if="model.pricing === 'unpriced'"
                      class="shrink-0 rounded-5 bg-(--d-hover) px-1.25 text-10/3.75 text-(--d-faint-text)"
                      :title="t('settingsModal.models.endpoint.unpricedTitle')"
                      data-testid="composer-model-unpriced"
                    >{{ t('settingsModal.models.endpoint.unpriced') }}</span>
                    <span
                      v-if="model.origin?.virtual"
                      class="shrink-0 rounded-5 border border-(--d-border2) px-1.25 text-10/3.75 text-(--d-faint-text)"
                      :title="t('piProvider.virtualTitle')"
                      data-testid="composer-model-virtual"
                    >{{ t('piProvider.virtual') }}</span>
                    <span
                      v-if="kindTags.has(model.value)"
                      class="min-w-0 max-w-full truncate text-11 text-(--d-faint-text)"
                      :title="withoutIsolates(kindTags.get(model.value)!)"
                      data-testid="composer-model-router-kind"
                    ><IsolatedText :text="kindTags.get(model.value)!" /></span>
                  </span>
                  <!-- core's state line; the bar is hidden from the item's name, which the line already carries -->
                  <span
                    v-if="model.routerState"
                    class="flex min-w-0 flex-col gap-1"
                    :data-state="model.routerState.state"
                    data-testid="composer-model-router-state"
                  >
                    <span
                      :key="model.routerState.state"
                      class="d-swap-in flex min-w-0 items-center gap-1 text-11"
                      :class="ROUTER_TONE[model.routerState.state]"
                    >
                      <Moon
                        v-if="model.routerState.state === 'sleeping'"
                        class="size-2.75 shrink-0"
                        aria-hidden="true"
                      />
                      <span
                        v-else
                        class="size-1.75 shrink-0 rounded-9 bg-(--tone)"
                        :class="[model.routerState.state === 'loading' && 'd-pulsing', arrived.has(model.value) && 'd-badge-pop']"
                        aria-hidden="true"
                      />
                      <span class="truncate">{{ model.routerState.detail ? rt(model.routerState.detail) : '' }}</span>
                    </span>
                    <span
                      v-if="model.routerState.state === 'loading'"
                      aria-hidden="true"
                    >
                      <LlamaProgress
                        :value="model.routerState.progress"
                        :label="model.displayName"
                      />
                    </span>
                  </span>
                  <!-- an action's outcome, in the reason line's place until the menu closes; the menu's live region announces it once -->
                  <span
                    v-else-if="actionLine(model)"
                    :key="actionLine(model)!.text"
                    class="d-swap-in text-11/snug text-pretty"
                    :class="actionLine(model)!.tone === 'danger' ? 'text-(--d-danger-text)' : 'text-(--d-success-text)'"
                    :data-testid="actionLine(model)!.kind === 'add' ? 'composer-model-host-add' : 'composer-model-connect-failed'"
                  ><IsolatedText :text="actionLine(model)!.text" /></span>
                  <!-- on its own line, so the model it marks keeps its name at any width -->
                  <span
                    v-else-if="model.unavailable"
                    class="text-11/snug text-pretty text-(--d-faint-text)"
                    data-testid="composer-model-reason"
                  ><IsolatedText :text="unavailableReason(model)" /></span>
                  <!-- never dims the model: its server says it can only chat, and it stays a valid pick -->
                  <span
                    v-else-if="model.toolCalling === 'no'"
                    class="flex items-start gap-1 text-11/snug text-(--d-warning-text)"
                    data-testid="composer-model-chat-only"
                  >
                    <Info
                      class="mt-0.5 size-2.75 shrink-0"
                      aria-hidden="true"
                    />{{ t('composer.chatOnly') }}
                  </span>
                  <span
                    v-else-if="model.routedThrough"
                    class="flex items-center gap-1 truncate text-11 text-(--d-warning-text)"
                    data-testid="composer-model-routed-line"
                  >
                    <Route
                      class="size-2.75 shrink-0"
                      aria-hidden="true"
                    /><span class="truncate">{{ t('composer.routedThrough', { hostPort: model.routedThrough }) }}</span>
                  </span>
                  <span
                    v-else-if="model.reach"
                    class="text-11/snug text-pretty text-(--d-faint-text)"
                    data-testid="composer-model-reach"
                  >{{ rt(model.reach) }}</span>
                  <!-- wraps, so the whole hint reads at the menu's width -->
                  <span
                    v-else-if="hostHint(model)"
                    class="text-11/snug text-(--d-faint-text)"
                    data-testid="composer-model-hint"
                  ><IsolatedText :text="hostHint(model)!" /></span>
                </span>
                <Check
                  class="size-3.25 shrink-0 text-(--d-accent) transition-opacity"
                  :class="model.value === chatModel ? 'opacity-100' : 'opacity-0'"
                  aria-hidden="true"
                />
              </DropdownMenuRadioItem>
              <!-- Load, Connect and Add keep the menu open and wait with aria-busy: reka's aria-disabled would make the arrow keys
                   skip the item. Each hands its focus on as it goes (keepFocus). -->
              <DropdownMenuItem
                v-if="model.routerState?.state === 'unloaded' && model.origin"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 gap-1 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                :aria-label="t('composer.routerLoadLabel', { name: model.displayName })"
                :aria-busy="isBusy(loadKey(model)) ? 'true' : undefined"
                data-testid="composer-model-load"
                @select.prevent="loadRouterModel(model)"
                @vue:before-unmount="keepFocus"
              >
                <LoaderCircle
                  v-if="isBusy(loadKey(model))"
                  class="d-spinning size-3"
                  aria-hidden="true"
                />{{ t('composer.routerLoad') }}
              </DropdownMenuItem>
              <DropdownMenuItem
                v-else-if="model.routerState?.state === 'failed' && model.origin"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                :aria-label="t('composer.routerDetailsLabel', { name: model.displayName })"
                data-testid="composer-model-details"
                @select="routerDetails(model)"
              >
                {{ t('composer.routerDetails') }}
              </DropdownMenuItem>
              <DropdownMenuItem
                v-else-if="model.unavailable?.reason === 'definition-conflict' && model.origin"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                :aria-label="t('settingsModal.models.actionLabel', { action: t('settingsModal.models.review'), name: model.origin.provider })"
                data-testid="composer-model-review"
                @select="openSettings({ kind: 'endpoint', providerId: model.origin.provider })"
              >
                {{ t('settingsModal.models.review') }}
              </DropdownMenuItem>
              <DropdownMenuItem
                v-else-if="outdatedEndpointHost(model)?.canCheckForUpdates"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                data-testid="composer-model-check-updates"
                @select="chatHostAction('checkForUpdates')"
              >
                {{ t('hostUpdate.checkUpdates') }}
              </DropdownMenuItem>
              <DropdownMenuItem
                v-else-if="offlineHostId(model) !== undefined && !outdatedEndpointHost(model) && connectHost"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 gap-1 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                :aria-label="connectLabel(model, offlineHostId(model)!)"
                :aria-busy="isBusy(connectKey(offlineHostId(model)!)) ? 'true' : undefined"
                data-testid="composer-model-connect"
                @select.prevent="connectEndpointHost(offlineHostId(model)!)"
                @vue:before-unmount="keepFocus"
              >
                <LoaderCircle
                  v-if="isBusy(connectKey(offlineHostId(model)!))"
                  class="d-spinning size-3"
                  aria-hidden="true"
                />{{ t('settingsModal.models.hosts.connect') }}
              </DropdownMenuItem>
              <DropdownMenuItem
                v-else-if="model.unavailable?.reason === 'add-to-host' && model.origin && host && actions.get(addKey(model.origin.provider))?.state !== 'added'"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 gap-1 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                :aria-label="t('composer.addToHostLabel', { provider: model.origin.providerName, host: host.name })"
                :aria-busy="isBusy(addKey(model.origin.provider)) ? 'true' : undefined"
                data-testid="composer-model-add-to-host"
                @select.prevent="addToHost(model)"
                @vue:before-unmount="keepFocus"
              >
                <LoaderCircle
                  v-if="isBusy(addKey(model.origin.provider))"
                  class="d-spinning size-3"
                  aria-hidden="true"
                /><IsolatedText :text="t('settingsModal.models.hosts.addToHost', { host: hostLabel() })" />
              </DropdownMenuItem>
              <DropdownMenuItem
                v-else-if="offersHostUpdate(model) && host"
                class="ms-auto flex-none @max-[24rem]/model-row:ms-8.25 rounded-6 border border-(--d-border2) px-2 py-0.75 text-11.5 text-(--d-accent-text) focus:border-(--d-accent-fill) focus:bg-(--d-accent-soft) focus:text-(--d-accent-text)"
                :aria-label="t('settingsModal.models.actionLabel', { action: t('settingsModal.models.hosts.update'), name: host.name })"
                data-testid="composer-model-update-host"
                @select="chatHostAction('switchNow')"
              >
                {{ t('settingsModal.models.hosts.update') }}
              </DropdownMenuItem>
            </div>
          </template>
        </DropdownMenuGroup>
      </DropdownMenuRadioGroup>
      <!-- arrow keys never reach text in a menu, so Manage models… carries it as its description -->
      <p
        v-if="noProviders"
        :id="noProvidersId"
        class="px-2.25 py-1.5 text-12 text-(--d-faint-text)"
        role="presentation"
        data-testid="composer-no-providers"
      >
        {{ t('composer.noProvidersShown') }}
      </p>
      <template v-if="showEffort">
        <DropdownMenuSeparator class="mx-0.5 my-1.5 bg-(--d-border)" />
        <DropdownMenuLabel class="px-2 pb-1.5 pt-0.5 text-10.5 font-normal uppercase tracking-[.06em] text-(--d-faint)">
          {{ t('composer.reasoningEffort') }}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          ref="effortGroup"
          :model-value="effort ?? null"
          :aria-label="t('composer.reasoningEffort')"
          class="relative isolate flex flex-wrap gap-0.75 px-1 pb-1"
          @update:model-value="selectEffort"
        >
          <SlidingIndicator
            :box="effortBox"
            :radius="6"
            :animate="effortAnimate"
            class="z-1 [--tone:var(--d-accent-fill)]"
          />
          <!-- The pill fill sits in ::before below the indicator (z 1) and the label above it, so the indicator slides between them. -->
          <DropdownMenuRadioItem
            v-for="level in effortLevels"
            :key="level"
            :value="level"
            class="rounded-md px-2 py-0.75 text-11.5/normal transition-colors duration-200 before:absolute before:inset-0 before:rounded-[inherit] before:bg-(--d-hover) before:content-[''] focus:bg-transparent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-(--d-accent-fill) focus-visible:outline-solid [&>span:first-child]:hidden"
            :class="level === effort ? 'text-(--d-on-accent) focus:text-(--d-on-accent)' : 'text-(--d-muted) focus:text-(--d-text)'"
            data-testid="composer-effort-option"
            @select.prevent
          >
            <span class="relative z-2 whitespace-nowrap">{{ t(`settingsModal.effort.${level}`) }}</span>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </template>
      <DropdownMenuSeparator class="mx-0.5 my-1.5 bg-(--d-border)" />
      <DropdownMenuItem
        class="gap-2.25 rounded-7 px-2.25 py-1.5 text-13 text-(--d-muted) focus:bg-(--d-hover) focus:text-(--d-text)"
        data-testid="composer-add-model"
        @select="openSettings({ kind: 'addModel' })"
      >
        <Plus
          class="size-3.75"
          aria-hidden="true"
        />
        {{ t('composer.addModel') }}
      </DropdownMenuItem>
      <DropdownMenuItem
        class="gap-2.25 rounded-7 px-2.25 py-1.5 text-13 text-(--d-muted) focus:bg-(--d-hover) focus:text-(--d-text)"
        :aria-describedby="noProviders ? noProvidersId : undefined"
        data-testid="composer-manage-models"
        @select="openSettings('accounts')"
      >
        <Settings2
          class="size-3.75"
          aria-hidden="true"
        />
        {{ t('composer.manageModels') }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
