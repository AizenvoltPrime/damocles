import type { Api, Model } from '@earendil-works/pi-ai';
import type { LocalizedText } from '../../../shared/localized-text';
import type { EffortLevel, ModelInfo } from '../../../shared/types/settings';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MODELS } from '../../../shared/types/constants';
import type { EndpointLocation, RouterModelKind, ToolCallingReport } from '../../../shared/user-models';
import { l } from '../../l10n';
import { loadedPiAi } from '../pi-loader';
import { piContextWindow } from '../pi-models';
import { escapeControlText } from './endpoint-executor';
import { apiDisplayName, routedChatApi } from './route';

// pi's thinking levels that are Damocles effort levels; `off` is the thinking switch and `minimal` has no effort level.
const EFFORT_OF_PI_LEVEL: Readonly<Record<string, EffortLevel>> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

/** The effort levels pi offers for `model`, in pi's order. Needs pi-ai loaded, which it is whenever a model runtime exists. */
export function userModelEffortLevels(model: Model<Api>): EffortLevel[] {
  const piAi = loadedPiAi();
  if (!piAi) throw new Error('userModelEffortLevels: pi-ai is not loaded');
  return piAi.getSupportedThinkingLevels(model).flatMap((level) => (EFFORT_OF_PI_LEVEL[level] ? [EFFORT_OF_PI_LEVEL[level]] : []));
}

/** Whether any cost field pi lists for `model` is non-zero; a model with none is free or unpriced. */
export function modelPriced(model: Pick<Model<Api>, 'cost'>): boolean {
  const cost = model.cost as Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>> | undefined;
  return cost !== undefined && [cost.input, cost.output, cost.cacheRead, cost.cacheWrite].some((v) => typeof v === 'number' && v !== 0);
}

/**
 * A model outside the catalog as the pickers and the main chat read it, built from pi's own model. Its name and
 * `origin`'s provider and package names are display text, escaped here (`escapeControlText`), so a caller passes them unescaped.
 */
export function userModelInfo(model: Model<Api>, origin: NonNullable<ModelInfo['origin']>, toolCalling?: ToolCallingReport): ModelInfo {
  const levels = userModelEffortLevels(model);
  return {
    value: `${model.provider}/${model.id}`,
    displayName: escapeControlText(model.name || model.id),
    description: '',
    contextWindow: piContextWindow(model) ?? DEFAULT_CONTEXT_WINDOW,
    supportsEffort: levels.length > 0,
    ...(levels.length > 0 ? { supportedEffortLevels: levels, supportsAdaptiveThinking: true } : {}),
    ...(model.thinkingLevelMap?.off === null ? { thinkingAlwaysOn: true } : {}),
    ...(model.input.includes('image') ? {} : { imageInput: false as const }),
    origin: origin.kind === 'extension' && origin.packageName !== undefined
      ? { ...origin, providerName: escapeControlText(origin.providerName), packageName: escapeControlText(origin.packageName) }
      : { ...origin, providerName: escapeControlText(origin.providerName) },
    pricing: modelPriced(model) ? 'priced' : 'unpriced',
    ...(toolCalling === 'no' ? { toolCalling: 'no' as const } : {}),
  };
}

/** A router model's kind as a picker shows it, its preset name escaped (`escapeControlText`). */
export function routerKindForView(kind: RouterModelKind): RouterModelKind {
  return kind.type === 'preset-repo' || kind.type === 'preset-draft' ? { type: kind.type, preset: escapeControlText(kind.preset) } : kind;
}

/**
 * `infos` with each discovered llama.cpp router model's state: an unloaded, loading or failed model is `router-unloaded`, a
 * loaded or sleeping one pickable. A router not discovered in this process leaves its models as they are, with no state.
 */
export function withRouterStates(
  infos: readonly ModelInfo[],
  states: ReadonlyMap<string, ReadonlyMap<string, NonNullable<ModelInfo['routerState']>>>,
): ModelInfo[] {
  return infos.map((info) => {
    const provider = info.origin?.kind === 'user' ? info.origin.provider : undefined;
    const routerState = provider === undefined ? undefined : states.get(provider)?.get(info.value.slice(provider.length + 1));
    if (routerState === undefined) return info;
    const pickable = routerState.state === 'loaded' || routerState.state === 'sleeping';
    return { ...info, routerState, ...(pickable ? {} : { unavailable: { reason: 'router-unloaded' as const } }) };
  });
}

export interface LocationReachInputs {
  /** The provider's location and its one API; undefined for a provider whose location is not Settings' (pi-native, stale). */
  locate: (provider: string) => { location: EndpointLocation; api: string | undefined } | undefined;
  /** This machine can send a request through a saved host (desktop's local core). */
  routes: boolean;
  /** The saved hosts, with whether this computer is attached to each now. */
  hosts: readonly ModelHost[];
}

/**
 * A saved host as a Location names it; needsUpdate: this computer is attached to it, but its daemon predates userModels;
 * templateVarsNeedUpdate: its daemon takes userModels but predates chat template variables; builtinsNeedUpdate: the built-in
 * provider ids whose extras and route its daemon refuses.
 */
export interface ModelHost {
  id: string;
  name: string;
  connected: boolean;
  needsUpdate?: true;
  templateVarsNeedUpdate?: true;
  builtinsNeedUpdate?: readonly string[];
}

/**
 * `infos` as a chat on this machine reaches each user model's location: anything but Direct needs the desktop app; a host's model
 * is reached through that host while it is connected, and only with an API that takes a routed fetch.
 */
export function withLocationReach(infos: readonly ModelInfo[], inputs: LocationReachInputs): ModelInfo[] {
  return infos.map((info) => {
    if (info.origin?.kind !== 'user') return info;
    const located = inputs.locate(info.origin.provider);
    if (located === undefined || located.location.kind === 'direct') return info;
    // a location reason replaces a router's state, which this machine cannot read then
    const { routerState: _state, unavailableDetail: _detail, ...rest } = info;
    if (!inputs.routes) return { ...rest, unavailable: { reason: 'needs-desktop' } };
    const location = located.location;
    if (location.kind === 'thisComputer') return info;
    if (located.api === undefined || !routedChatApi(located.api)) {
      return { ...rest, unavailable: { reason: 'route-unsupported-api' }, unavailableDetail: { api: apiDisplayName(located.api ?? '') } };
    }
    const host = inputs.hosts.find((known) => known.id === location.hostId);
    const name = host?.name ?? location.hostId;
    if (host?.connected !== true) return { ...rest, unavailable: { reason: host?.needsUpdate ? 'needs-update' : 'endpoint-host-offline' }, unavailableDetail: { host: name, hostId: location.hostId } };
    if (info.unavailable !== undefined) return info;
    return { ...info, reach: l('Runs on {0}. This chat reaches it through {0}.', name), reachChip: l('Through {0}', name) };
  });
}

/** The reason line of a user model unavailable for where it lives, as the picker words it; undefined for any other model. */
export function userModelReasonText(info: ModelInfo): LocalizedText | undefined {
  const detail = info.unavailableDetail ?? {};
  switch (info.unavailable?.reason) {
    case 'endpoint-host-offline':
      return l('{0} is not connected', detail.host ?? '');
    case 'needs-update':
      return l('Needs a newer Damocles on {0}', detail.host ?? '');
    case 'endpoint-device-offline':
      return detail.computer === undefined ? l('Needs your computer, which is offline') : l('Needs {0}, which is offline', detail.computer);
    case 'route-unsupported-api':
      return l('{0} models can\'t be reached through another machine', detail.api ?? '');
    case 'route-unroutable-model-id':
      return l('Model id {0} can\'t be reached through another machine', detail.field ?? '');
    case 'needs-desktop':
      return l('Needs the Damocles desktop app');
    default:
      return undefined;
  }
}

/** A model value's info: its catalog entry (as `catalog` publishes it), else the published user model with that value. */
export function modelInfoFor(value: string, userModels: readonly ModelInfo[], catalog: readonly ModelInfo[] = DEFAULT_MODELS): ModelInfo | undefined {
  return catalog.find((m) => m.value === value) ?? userModels.find((m) => m.value === value);
}
