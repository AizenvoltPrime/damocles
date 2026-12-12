import type { Api, Model } from '@earendil-works/pi-ai';
import type { LocalizedText } from '../../../shared/localized-text';
import type { ModelInfo } from '../../../shared/types/settings';
import type {
  BuiltinProviderModels,
  ExtensionProviderView,
  PiProviderView,
  UserModelDefinitionModel,
  UserModelHeaderView,
  UserModelProvider,
  UserModelRowModel,
  UserModelsFileError,
  UserModelsState,
} from '../../../shared/user-models';
import { l, verbatim } from '../../l10n';
import { MASKED_VALUE, headerValueForView, isLiteralCredential, own, type SidecarEntry, type UserModelsApplied } from './definitions-store';
import { escapeControlText, escapeErrorText, hostPortOf } from './endpoint-executor';
import { normalizeRouterUrl, routerHost } from './llama-router';
import { secretsBoundTo } from './sync';
import { routerKindForView, userModelEffortLevels, userModelInfo } from './model-info';

export interface UserModelsStateInputs {
  chatApis: readonly string[];
  /** Ids of pi's built-in providers and of every extension's; a models.json entry under one of them is not a provider of its own. */
  builtinIds: ReadonlySet<string>;
  extensionIds: ReadonlySet<string>;
  apiKeyStored: (providerId: string) => boolean;
  headerStored: (providerId: string, name: string) => boolean;
  piModel: (provider: string, modelId: string) => Model<Api> | undefined;
  /** pi's own composition error per provider (`piProviderErrors`). */
  piErrors: ReadonlyMap<string, string>;
  builtins: BuiltinProviderModels[];
  /** pi's other providers (`piProviderRows`), or the error reading them. */
  piProviders: { rows: PiProviderView[] } | { error: LocalizedText };
  extensionProviders: ExtensionProviderView[];
  /** A llama.cpp router's loaded count once discovered, `unreachable` or `keyRejected`, or undefined before its first discovery. */
  routerSummary: (providerId: string) => { loaded: number } | 'unreachable' | 'keyRejected' | undefined;
  /** `host`: a remote engine's own list, its rows labelled with `hostName`. */
  scope: { kind: 'thisComputer' } | { kind: 'host'; hostName: string };
  locations: UserModelsState['locations'];
}

/** The llama.cpp routers of the snapshot Settings manages, with the root their management calls use. */
export function routerProviders(applied: UserModelsApplied | undefined, builtinIds: ReadonlySet<string>): { providerId: string; serverUrl: string; provider: Record<string, unknown> }[] {
  if (!applied) return [];
  return userProviderIds(applied, builtinIds).flatMap((id) => {
    const provider = applied.config.providers[id]!;
    const serverUrl = typeof provider['baseUrl'] === 'string' ? normalizeRouterUrl(provider['baseUrl']) : undefined;
    const router = sidecarEntryOf(applied, id)?.router === 'llama.cpp' && !applied.stale.includes(id);
    return router && serverUrl !== undefined ? [{ providerId: id, serverUrl, provider }] : [];
  });
}

function routerStatus(summary: ReturnType<UserModelsStateInputs['routerSummary']>): UserModelProvider['status'] {
  if (summary === undefined) return { kind: 'router', text: l('Checking…') };
  if (summary === 'unreachable') return { kind: 'router', text: l('Not reachable'), tone: 'warn' };
  if (summary === 'keyRejected') return { kind: 'router', text: l('Key rejected'), tone: 'warn' };
  return summary.loaded > 0 ? { kind: 'router', text: l('{0} loaded', summary.loaded), tone: 'ok' } : { kind: 'router', text: l('No model loaded') };
}

/**
 * pi's `getError()` text split per provider of `ids`: pi joins `Provider "<id>": <error>` blocks with a blank line and writes the id
 * unescaped, so only a known id tells where a quoted one ends; the longest matching id wins.
 */
export function piProviderErrors(text: string | undefined, ids: Iterable<string>): Map<string, string> {
  const errors = new Map<string, string>();
  if (text === undefined) return errors;
  const known = [...ids].sort((a, b) => b.length - a.length);
  for (const block of text.split(/\n\n(?=Provider "|Availability refresh: |Failed to |Invalid models\.json)/)) {
    const id = known.find((candidate) => block.startsWith(`Provider "${candidate}": `));
    if (id !== undefined && !errors.has(id)) errors.set(id, block.slice(`Provider "${id}": `.length).trim());
  }
  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A hand-written address as the view shows it: a user name, password, query or fragment is masked, and Settings refuses to save it until it is removed. */
function maskedAddress(baseUrl: string): string {
  if (!URL.canParse(baseUrl)) return baseUrl;
  const url = new URL(baseUrl);
  if (url.username === '' && url.password === '' && url.search === '' && url.hash === '') return baseUrl;
  if (url.username !== '') url.username = MASKED_VALUE;
  if (url.password !== '') url.password = MASKED_VALUE;
  if (url.search !== '') url.search = `?${MASKED_VALUE}`;
  if (url.hash !== '') url.hash = `#${MASKED_VALUE}`;
  return url.href;
}

/** A provider's sidecar entry; none while the sidecar is unknown. */
export function sidecarEntryOf(applied: UserModelsApplied, id: string): SidecarEntry | undefined {
  return applied.sidecar === undefined ? undefined : own(applied.sidecar.providers, id);
}

/** The host and port of a model's own address when its origin is not its provider's. */
function ownAddressOf(definition: Record<string, unknown>, providerBaseUrl: unknown): string | undefined {
  const address = definition['baseUrl'];
  if (typeof address !== 'string' || !URL.canParse(address.trim())) return undefined;
  const url = new URL(address.trim());
  const providerOrigin = typeof providerBaseUrl === 'string' && URL.canParse(providerBaseUrl.trim()) ? new URL(providerBaseUrl.trim()).origin : undefined;
  return url.origin === providerOrigin ? undefined : hostPortOf(url);
}

/** The provider ids of the snapshot that Settings lists as the user's own providers. */
export function userProviderIds(applied: UserModelsApplied, builtinIds: ReadonlySet<string>): string[] {
  return Object.keys(applied.config.providers).filter((id) => !builtinIds.has(id));
}

/** The user providers whose models are pickable: an id with `/` would not split back into provider and model. */
export function pickableUserProviderIds(applied: UserModelsApplied | undefined, builtinIds: ReadonlySet<string>): Set<string> {
  return new Set(applied ? userProviderIds(applied, builtinIds).filter((id) => !id.includes('/')) : []);
}

function definitionModels(provider: Record<string, unknown>): UserModelDefinitionModel[] {
  const models = Array.isArray(provider['models']) ? provider['models'] : [];
  return models.filter((model): model is UserModelDefinitionModel => isRecord(model) && typeof model['id'] === 'string');
}

/** The provider's name as the file holds it, else its id: the form's value, which only `escapeControlText` makes display text. */
function fileProviderName(id: string, provider: Record<string, unknown>): string {
  return typeof provider['name'] === 'string' && provider['name'] !== '' ? provider['name'] : id;
}

/** A model's entry as the form gets it: its name as written, its own address masked, a literal credential header masked. */
function definitionForView(definition: UserModelDefinitionModel): UserModelDefinitionModel {
  const view: UserModelDefinitionModel & { baseUrl?: unknown } = { ...definition };
  if (typeof view.baseUrl === 'string') view.baseUrl = maskedAddress(view.baseUrl);
  if (view.headers !== undefined) view.headers = Object.fromEntries(Object.entries(view.headers).map(([name, value]) => [name, headerValueForView(name, value)]));
  return view;
}

/** The ModelInfo of every pickable user model pi holds, in file order, as `availableModels` carries them after the catalog. */
export function userModelInfos(applied: UserModelsApplied | undefined, builtinIds: ReadonlySet<string>, piModel: UserModelsStateInputs['piModel']): ModelInfo[] {
  if (!applied) return [];
  const infos: ModelInfo[] = [];
  for (const id of pickableUserProviderIds(applied, builtinIds)) {
    const provider = applied.config.providers[id]!;
    const entry = applied.stale.includes(id) ? undefined : sidecarEntryOf(applied, id);
    const origin: NonNullable<ModelInfo['origin']> = { kind: 'user', provider: id, providerName: fileProviderName(id, provider), ...(entry ? { preset: entry.preset } : {}) };
    for (const definition of definitionModels(provider)) {
      const model = piModel(id, definition.id);
      if (!model) continue;
      const info = userModelInfo(model, origin, entry ? own(entry.toolCalling, definition.id) : undefined);
      const routerKind = entry?.routerKinds === undefined ? undefined : own(entry.routerKinds, definition.id);
      infos.push(routerKind === undefined ? info : { ...info, routerKind: routerKindForView(routerKind) });
    }
  }
  return infos;
}

function statusOf(provider: Record<string, unknown>, keyless: boolean, keyStored: boolean): UserModelProvider['status'] {
  if (keyless) return { kind: 'noKeyNeeded', text: l('No key needed') };
  if (keyStored) return { kind: 'keySaved', text: l('Key saved') };
  if (typeof provider['apiKey'] === 'string') return { kind: 'external', text: l('Set in pi\'s configuration') };
  return { kind: 'notSetUp', text: l('Not set up'), tone: 'warn' };
}

/** The Models & accounts view of the user's providers, every text core-built (published only by `publishUserModels`). */
export function buildUserModelsState(applied: UserModelsApplied, inputs: UserModelsStateInputs): UserModelsState {
  const providers: UserModelProvider[] = [];
  for (const id of userProviderIds(applied, inputs.builtinIds)) {
    const provider = applied.config.providers[id]!;
    const stale = applied.stale.includes(id);
    const entry = sidecarEntryOf(applied, id);
    // a stale entry's location reads as pi-native direct; its secret header names and keyless flag still name stored values
    const location = entry !== undefined && !stale && entry.location.kind !== 'unknown' ? entry.location : undefined;
    const managed = location !== undefined;
    const keyless = entry?.keyless === true;
    // a stored secret syncUserModels does not apply shows as not stored, so the form asks for it again
    const bound = secretsBoundTo(entry, provider);
    const keyStored = bound && inputs.apiKeyStored(id);
    const fileHeaders = isRecord(provider['headers']) ? provider['headers'] : {};
    const headers: UserModelHeaderView[] = [
      ...Object.entries(fileHeaders).filter((pair): pair is [string, string] => typeof pair[1] === 'string').map(([name, value]): UserModelHeaderView =>
        // a credential a hand-written file holds never reaches the view; saving it from Settings asks for it as a secret
        isLiteralCredential(name, value) ? { name, secret: true, stored: false } : { name, secret: false, value: headerValueForView(name, value) }),
      ...(entry?.secretHeaderNames ?? []).map((name): UserModelHeaderView => ({ name, secret: true, stored: bound && inputs.headerStored(id, name) })),
    ];
    const models: UserModelRowModel[] = definitionModels(provider).map((definition) => {
      const model = inputs.piModel(id, definition.id);
      const toolCalling = entry ? own(entry.toolCalling, definition.id) : undefined;
      const ownAddress = ownAddressOf(definition as unknown as Record<string, unknown>, provider['baseUrl']);
      return {
        id: definition.id,
        value: `${id}/${definition.id}`,
        name: escapeControlText(definition.name || definition.id),
        definition: definitionForView(definition),
        effortLevels: model ? userModelEffortLevels(model) : [],
        ...(toolCalling !== undefined ? { toolCalling } : {}),
        ...(ownAddress !== undefined ? { ownAddress } : {}),
      };
    });
    const ruleError = applied.providerErrors.get(id);
    const piError = inputs.piErrors.get(id);
    const errorMessage: LocalizedText | undefined = ruleError ?? (piError !== undefined ? verbatim(escapeErrorText(piError)) : undefined);
    const pickable = !id.includes('/');
    const serverUrl = managed && entry?.router === 'llama.cpp' && typeof provider['baseUrl'] === 'string' ? normalizeRouterUrl(provider['baseUrl']) : undefined;
    const row: UserModelProvider = {
      id,
      name: escapeControlText(fileProviderName(id, provider)),
      formName: fileProviderName(id, provider),
      origin: inputs.scope.kind === 'host' ? { kind: 'host', label: l('From {0}\'s list', inputs.scope.hostName) } : { kind: 'user', label: l('Yours') },
      status: serverUrl !== undefined ? routerStatus(inputs.routerSummary(id)) : statusOf(provider, keyless, keyStored),
      meta: serverUrl !== undefined ? l('Router · {0}', routerHost(serverUrl).hostPort) : models.length === 1 ? l('1 model') : l('{0} models', models.length),
      ...(errorMessage ? { error: { message: errorMessage, action: managed ? 'edit' as const : 'openFile' as const } } : {}),
      pickable,
      ...(pickable ? {} : { notPickableReason: l('This provider id contains "/", so its models can\'t be picked. Rename it in models.json.') }),
      managed,
      ...(managed && entry ? { preset: entry.preset } : {}),
      location: location ?? { kind: 'direct' },
      ...(typeof provider['baseUrl'] === 'string' ? { baseUrl: maskedAddress(provider['baseUrl']) } : {}),
      ...(typeof provider['api'] === 'string' ? { api: provider['api'] } : {}),
      apiKey: keyStored ? 'stored' : typeof provider['apiKey'] === 'string' ? 'file' : 'none',
      keyless,
      ...(typeof provider['authHeader'] === 'boolean' ? { authHeader: provider['authHeader'] } : {}),
      headers,
      ...(isRecord(provider['compat']) ? { compat: provider['compat'] } : {}),
      models,
      ...(serverUrl !== undefined ? { router: { kind: 'llama.cpp' as const, serverUrl } } : {}),
    };
    providers.push(row);
  }
  const fileError: UserModelsFileError | undefined = applied.fileError;
  const stale = applied.stale.filter((id) => !inputs.builtinIds.has(id));
  return {
    providers,
    ...(fileError ? { fileError } : {}),
    ...(stale.length > 0
      ? {
          locationReset: {
            providerIds: stale,
            notice: stale.length === 1
              ? l('Location was reset for 1 provider because models.json changed outside Settings. It now runs from the computer that holds the file.')
              : l('Location was reset for {0} providers because models.json changed outside Settings. They now run from the computer that holds the file.', stale.length),
          },
        }
      : {}),
    chatApis: [...inputs.chatApis],
    reservedIds: [...new Set([...inputs.builtinIds, ...inputs.extensionIds, ...Object.keys(applied.config.providers)])],
    builtins: inputs.builtins,
    ...('rows' in inputs.piProviders ? { piProviders: inputs.piProviders.rows } : { piProviders: [], piProvidersError: inputs.piProviders.error }),
    extensionProviders: inputs.extensionProviders,
    scope: inputs.scope.kind,
    locations: inputs.locations,
  };
}
