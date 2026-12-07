import { useI18n } from 'vue-i18n';
import { isolated } from '@shared/bidi-isolate';
import { listedModelLabel } from '@shared/model-vendor';
import { modelGroupOf, modelLogo } from '@/composables/useModelIdentity';
import { renderText } from '@/composables/useLocalizedText';
import type { EffortLevel, ModelInfo, PermissionMode } from '@shared/types/settings';
import type { UserModelUnavailableReason } from '@shared/user-models';
import type { SegmentedOption } from '@/components/SegmentedToggle.vue';
import type { SelectOption } from './controls/SettingSelect.vue';
import type { HostName } from '@/composables/useHostNames';
import { useSettingsChatHost } from './settings-view';

type Translate = (key: string, named?: Record<string, unknown>) => string;

// reka reserves '' for "no selection", so a select shows an unset setting as this value.
export const UNSET_OPTION = '__unset__';

/**
 * A model select's options, each under its provider's group (`modelGroupOf`) with its logo, the unpriced mark and the
 * chat-only line. `unavailable` names why a model cannot be picked; a model it gives a reason for is listed disabled with it.
 */
export function modelOptions(models: readonly ModelInfo[], t: Translate, unavailable?: (model: ModelInfo) => string | undefined): SelectOption<string>[] {
  return models.map((model) => {
    const hint = unavailable?.(model);
    const { key, name, logo: groupLogo, extension } = modelGroupOf(model);
    const logo = modelLogo(model);
    const tags = [
      ...(model.pricing === 'unpriced' ? [{ text: t('settingsModal.models.endpoint.unpriced'), title: t('settingsModal.models.endpoint.unpricedTitle') }] : []),
      ...(model.origin?.virtual ? [{ text: t('piProvider.virtual'), title: t('piProvider.virtualTitle') }] : []),
    ];
    return {
      value: model.value,
      label: listedModelLabel(model, models),
      group: { key, label: name, logo: groupLogo, ...(extension ? { extension } : {}) },
      ...(logo === undefined ? {} : { logo }),
      ...(tags.length > 0 ? { tags } : {}),
      ...(model.toolCalling === 'no' ? { note: { text: t('composer.chatOnly'), title: t('settingsModal.models.endpoint.chatOnlyNote') } } : {}),
      ...(hint === undefined ? {} : { hint, disabled: true }),
    };
  });
}

const USER_REASON_KEYS: Readonly<Record<UserModelUnavailableReason, string>> = {
  'endpoint-host-offline': 'endpointHostOffline',
  'endpoint-device-offline': 'endpointDeviceOffline',
  'route-unsupported-api': 'routeUnsupportedApi',
  'route-unroutable-model-id': 'routeUnroutableModelId',
  'definition-conflict': 'definitionConflict',
  'defined-on-host': 'definedOnHost',
  'add-to-host': 'addToHost',
  'needs-desktop': 'needsDesktop',
  'needs-update': 'needsUpdate',
  'router-unloaded': 'routerUnloaded',
};

/**
 * The reason line of a model core marked unavailable with a reason outside today's two (a user model's); its arguments are
 * `unavailableDetail` and the provider's id, each marked with isolated(), so a view shows the line through IsolatedText and a
 * title or label through withoutIsolates. A llama.cpp router model's line is core's `routerState.detail`, and a host pi
 * package's model's is core's `unavailable.text`. A reason this build does not know shows the generic line. A remote engine
 * cannot name its own host, so `chatHost`, the name this computer gives the chat's host, stands in for a detail without one.
 * A host the detail names by id takes its name from `hosts`, this computer's host store, wherever main gave the page one.
 */
export function userModelUnavailableText(model: ModelInfo, t: Translate, te: (key: string) => boolean, chatHost?: string, hosts?: ReadonlyMap<string, HostName>): string {
  const unavailable = model.unavailable;
  if (unavailable?.reason === 'host-credential') return renderText(unavailable.text);
  const reason = unavailable?.reason;
  if (reason === 'router-unloaded' && model.routerState?.detail !== undefined) return renderText(model.routerState.detail);
  const key = reason !== undefined && Object.hasOwn(USER_REASON_KEYS, reason) ? `settings.userModelUnavailable.${USER_REASON_KEYS[reason as UserModelUnavailableReason]}` : undefined;
  if (key === undefined || !te(key)) return t('settings.modelLoopbackEndpointHere');
  const detail = model.unavailableDetail ?? {};
  const name = (value: string | undefined): string => (value === undefined || value === '' ? '' : isolated(value));
  const byId = detail.hostId === undefined || hosts === undefined ? undefined : { saved: hosts.get(detail.hostId) };
  // a host this computer forgot has no name here, and the engine's never stands in for it
  if (byId && byId.saved === undefined && reason === 'endpoint-host-offline') return t('settings.userModelUnavailable.endpointHostOfflineUnnamed');
  const host = byId ? byId.saved?.name ?? t('usageStats.removedHost') : detail.host ?? chatHost;
  // the provider by its id ("defines lmstudio differently"), the id the other device's file holds too
  return t(key, { host: name(host), computer: name(detail.computer), api: name(detail.api), field: name(detail.field), provider: name(model.origin?.provider) });
}

/** The hint of a model core marked unavailable for this chat, which every model select lists disabled; undefined when it can be picked. */
export function unavailableHint(model: ModelInfo, t: Translate, te: (key: string) => boolean, host: string | undefined): string | undefined {
  const unavailable = model.unavailable;
  if (unavailable === undefined) return undefined;
  if (unavailable.reason === 'not-in-plan') return t('settings.modelNotInPlan');
  if (unavailable.reason === 'loopback-endpoint') return host === undefined ? t('settings.modelLoopbackEndpointHere') : t('settings.modelLoopbackEndpoint', { host });
  return userModelUnavailableText(model, t, te, host);
}

/** {@link unavailableHint} for the chat the settings view is attached to. */
export function useUnavailableHint(): (model: ModelInfo) => string | undefined {
  const { t, te } = useI18n();
  const host = useSettingsChatHost();
  return (model) => unavailableHint(model, t, te, host());
}

/** Whether `model`, one of `models`, takes `effort`; '' and a model not listed take none. */
export function supportsEffort(model: string, effort: EffortLevel, models: readonly ModelInfo[]): boolean {
  return models.find((candidate) => candidate.value === model)?.supportedEffortLevels?.includes(effort) ?? false;
}

export function effortOptions(levels: readonly EffortLevel[], t: Translate): SegmentedOption<EffortLevel>[] {
  return levels.map((level) => ({ value: level, label: t(`settingsModal.effort.${level}`) }));
}

export function permissionOptions(t: Translate): SegmentedOption<PermissionMode>[] {
  return (['default', 'acceptEdits', 'plan'] as const).map((mode) => ({ value: mode, label: t(`settings.permissionOptions.${mode}.label`) }));
}
