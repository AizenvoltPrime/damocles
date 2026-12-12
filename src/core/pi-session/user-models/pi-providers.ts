import * as path from 'node:path';
import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { LocalizedText } from '../../../shared/localized-text';
import { MODEL_VENDOR_NAMES } from '../../../shared/model-vendor';
import type { ExternalKeySource, ProviderCredentialActive } from '../../../shared/settings-sections';
import type { ModelInfo } from '../../../shared/types/settings';
import {
  PROVIDER_CATALOG_PAGE_MAX,
  USER_MODEL_BOUNDS,
  type ExtensionModelView,
  type ExtensionProviderView,
  type PiProviderView,
  type ProviderCatalogFilter,
  type ProviderCatalogResult,
  type ProviderCatalogRow,
} from '../../../shared/user-models';
import { l } from '../../l10n';
import { log } from '../../logger';
import { describeCatalogError, isCredentialSyncError } from '../describe-error';
import { accountOfProvider } from '../provider-account';
import { providerCredentialActive, providerRuntimeKeyWanted, type StoredProviderCredential } from '../provider-auth';
import { WITHHELD_PI_PROVIDERS } from '../provider-defs';
import { escapeControlText } from './endpoint-executor';
import { modelPriced, userModelInfo } from './model-info';

export const PI_PROVIDER_SECRET_PREFIX = 'damocles.piProvider.';

/** The SecretsStore key of the API key Damocles stores for one of pi's other providers, encoded as `userModelSecretKey` encodes ids. */
export function piProviderSecretKey(providerId: string): string {
  return `${PI_PROVIDER_SECRET_PREFIX}${encodeURIComponent(providerId)}/apiKey`;
}

/**
 * The environment variables pi reads a provider's API key from, by pi-ai's `findEnvKeys`, which reports only the variables
 * that are set: asked about an environment where every variable reads as set, it returns them all.
 */
export function providerEnvVarsOf(findEnvKeys: (provider: string, env: Record<string, string>) => string[] | undefined): (provider: string) => readonly string[] {
  const everyVariableSet: Record<string, string> = new Proxy({}, { get: () => 'set' });
  return (provider) => findEnvKeys(provider, everyVariableSet) ?? [];
}

/** The account providers whose Settings page holds a shown selection over their pi provider's catalog (`BuiltinProviderModels.shownModels`). */
export const SHOWN_ACCOUNT_PROVIDERS: readonly ['openrouter', 'typesafe'] = ['openrouter', 'typesafe'];

export type PiProvidersRuntime = Pick<ModelRuntime, 'getProviders' | 'getModels' | 'getModel'>;

/** pi's built-in providers that no Accounts row signs in to and Damocles offers, in name order. `builtinIds` are pi's catalog provider ids. */
export function piProviders(runtime: Pick<ModelRuntime, 'getProviders'>, builtinIds: ReadonlySet<string>): Provider[] {
  return runtime
    .getProviders()
    .filter((provider) => builtinIds.has(provider.id) && accountOfProvider(provider.id) === undefined && !WITHHELD_PI_PROVIDERS.has(provider.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id, 'en'));
}

/** Whether `providerId` takes a shown selection: one of pi's other built-in providers, or OpenRouter or TypeSafe. */
export function takesShownSelection(runtime: Pick<ModelRuntime, 'getProviders'>, builtinIds: ReadonlySet<string>, providerId: string): boolean {
  return (SHOWN_ACCOUNT_PROVIDERS as readonly string[]).includes(providerId) || piProviders(runtime, builtinIds).some((provider) => provider.id === providerId);
}

/** The saved selection of a provider that pi still lists, in saved order, at most `modelsPerProvider` however many the file holds. */
export function shownModelIds(runtime: Pick<ModelRuntime, 'getModel'>, providerId: string, shown: Readonly<Record<string, readonly string[]>>): string[] {
  const saved = Object.hasOwn(shown, providerId) ? shown[providerId]! : [];
  return [...new Set(saved)].filter((id) => runtime.getModel(providerId, id) !== undefined).slice(0, USER_MODEL_BOUNDS.modelsPerProvider);
}

export interface PiProviderRowInputs {
  /** Damocles stored an API key for the provider. */
  keyStored: (providerId: string) => boolean;
  /** pi's auth.json holds a sign-in for the provider. */
  signedIn: (providerId: string) => boolean;
  shown: Readonly<Record<string, readonly string[]>>;
  /** The environment variables pi reads the provider's key from. */
  envVars: (providerId: string) => readonly string[];
}

/** `UserModelsState.piProviders`: every text core-built, `listed` when a credential is stored or a selection saved. */
export function piProviderRows(runtime: PiProvidersRuntime, builtinIds: ReadonlySet<string>, inputs: PiProviderRowInputs): PiProviderView[] {
  return piProviders(runtime, builtinIds).map((provider): PiProviderView => {
    const total = runtime.getModels(provider.id).length;
    const shownCount = shownModelIds(runtime, provider.id, inputs.shown).length;
    const envVar = inputs.envVars(provider.id)[0];
    return {
      id: provider.id,
      name: provider.name,
      listed: inputs.keyStored(provider.id) || inputs.signedIn(provider.id) || shownCount > 0,
      auth: {
        apiKey: provider.auth.apiKey !== undefined,
        ...(provider.auth.oauth ? { oauth: { name: provider.name } } : {}),
        ...(envVar !== undefined ? { envVar } : {}),
      },
      meta: l('{0} of {1} models shown', shownCount, total),
      shownCount,
      total,
    };
  });
}

export type PiAuthStatus = ReturnType<ModelRuntime['getProviderAuthStatus']>;

/** The read-only credential of one of pi's other providers that Damocles did not apply, and the line naming it. */
function externalOf(providerId: string, status: PiAuthStatus, envVars: readonly string[]): { external: ExternalKeySource; text: LocalizedText } | undefined {
  if (!status.configured || status.source === undefined || status.source === 'runtime') return undefined;
  switch (status.source) {
    case 'stored':
    case 'models_json_key':
    case 'models_json_command':
    case 'fallback':
      return { external: 'piConfig', text: l("Set in pi's configuration") };
    case 'environment': {
      // pi labels an API key read from the environment with the variable's name, and an ambient credential with its kind
      const label = status.label;
      if (label !== undefined && envVars.includes(label)) return { external: 'environment', text: l('Uses {0} from this computer', label) };
      if (providerId === 'amazon-bedrock') return { external: 'ambient', text: l("Uses this computer's AWS credentials") };
      if (providerId === 'google-vertex') return { external: 'ambient', text: l("Uses this computer's Google Cloud credentials") };
      return { external: 'environment', text: label !== undefined && label !== '' ? l('Uses {0} from this computer', label) : l('Set by environment variable') };
    }
  }
}

export interface PiProviderAuthStatus {
  provider: string;
  configured: boolean;
  external: ExternalKeySource | null;
  externalText?: LocalizedText;
  signedIn: boolean;
  signedInExpiresAt?: number;
  preferApiKey: false;
  active: ProviderCredentialActive;
}

/**
 * The live auth status of one of pi's other providers, as `providerAuthStatusChanged` carries it. A stored sign-in is no key and
 * pi resolves it before an environment or models.json key, so with one nothing reads as external (as `PiRuntime.externalKeySource`).
 */
export function piProviderAuthStatus(
  providerId: string,
  status: PiAuthStatus,
  inputs: { keyStored: boolean; signIn: StoredProviderCredential | undefined; envVars: readonly string[] },
): PiProviderAuthStatus {
  const signedIn = inputs.signIn?.type === 'oauth';
  const external = signedIn ? undefined : externalOf(providerId, status, inputs.envVars);
  const active = providerCredentialActive({ key: inputs.keyStored, signedIn, external: external?.external ?? null }, false);
  return {
    provider: providerId,
    configured: inputs.keyStored,
    external: external?.external ?? null,
    ...(external ? { externalText: external.text } : {}),
    signedIn,
    ...(signedIn && inputs.signIn?.expires !== undefined ? { signedInExpiresAt: inputs.signIn.expires } : {}),
    preferApiKey: false,
    active,
  };
}

/** The ModelInfo of every shown model of pi's other providers, then OpenRouter's and TypeSafe's, in saved order. */
export function shownModelInfos(runtime: PiProvidersRuntime, builtinIds: ReadonlySet<string>, shown: Readonly<Record<string, readonly string[]>>): ModelInfo[] {
  const infos: ModelInfo[] = [];
  for (const provider of piProviders(runtime, builtinIds)) {
    for (const id of shownModelIds(runtime, provider.id, shown)) {
      infos.push(userModelInfo(runtime.getModel(provider.id, id)!, { kind: 'piProvider', provider: provider.id, providerName: provider.name }));
    }
  }
  for (const account of SHOWN_ACCOUNT_PROVIDERS) {
    for (const id of shownModelIds(runtime, account, shown)) {
      const info = userModelInfo(runtime.getModel(account, id)!, { kind: 'piProvider', provider: account, providerName: MODEL_VENDOR_NAMES[account] });
      // OpenRouter's models group under its account, as its built-in extras do (builtinModelInfos)
      if (account === 'openrouter') {
        const { origin: _origin, ...vendor } = info;
        infos.push({ ...vendor, piProvider: account, piModelId: id });
      } else {
        infos.push(info);
      }
    }
  }
  return infos;
}

/**
 * The package an extension file belongs to: the `name` of the nearest package.json in its folder or the one above (pi's package
 * layouts put the entry at the root, in `src/` or in `extensions/`), else the file's own name.
 */
export function extensionPackageName(extensionPath: string, packageNameIn: (dir: string) => string | undefined): string {
  const dir = path.dirname(extensionPath);
  const name = packageNameIn(dir) ?? packageNameIn(path.dirname(dir));
  if (name !== undefined) return name;
  const base = path.basename(extensionPath, path.extname(extensionPath));
  return base === 'index' ? path.basename(dir) : base;
}

/** Providers an installed pi package registered: every provider pi holds that is neither built-in nor defined in models.json. */
export function extensionProviders(runtime: Pick<ModelRuntime, 'getProviders'>, builtinIds: ReadonlySet<string>, modelsJsonIds: ReadonlySet<string>): Provider[] {
  return runtime.getProviders().filter((provider) => !builtinIds.has(provider.id) && !modelsJsonIds.has(provider.id));
}

export interface ExtensionInputs {
  builtinIds: ReadonlySet<string>;
  modelsJsonIds: ReadonlySet<string>;
  /** The package that registered a provider; undefined when no reload recorded it. */
  packageOf: (providerId: string) => string | undefined;
}

type ExtensionRuntime = Pick<ModelRuntime, 'getProviders' | 'getModels' | 'getPhysicalModel'>;

function isVirtual(runtime: ExtensionRuntime, model: Model<Api>): boolean {
  return runtime.getPhysicalModel(model.provider, model.id) === undefined;
}

function extensionMeta(count: number, virtual: number): LocalizedText {
  if (count === 1) return virtual === 1 ? l('1 model · 1 virtual') : l('1 model');
  return virtual > 0 ? l('{0} models · {1} virtual', count, virtual) : l('{0} models', count);
}

/** `UserModelsState.extensionProviders`: read-only rows, every text core-built. */
export function extensionProviderRows(runtime: ExtensionRuntime, inputs: ExtensionInputs): ExtensionProviderView[] {
  return extensionProviders(runtime, inputs.builtinIds, inputs.modelsJsonIds).map((provider): ExtensionProviderView => {
    // a package names its provider and models, so its text is display text escaped as a user model's
    const packageName = escapeControlText(inputs.packageOf(provider.id) ?? provider.name);
    const models = runtime.getModels(provider.id).map((model): ExtensionModelView => ({
      id: model.id,
      value: `${provider.id}/${model.id}`,
      name: escapeControlText(model.name || model.id),
      virtual: isVirtual(runtime, model),
      ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    }));
    return {
      id: provider.id,
      name: escapeControlText(provider.name),
      packageName,
      badge: l('From {0}', packageName),
      badgeTooltip: l('Registered by the pi package {0}. Read-only.', packageName),
      status: l('Read-only'),
      meta: extensionMeta(models.length, models.filter((model) => model.virtual).length),
      models,
    };
  });
}

/** Every model of the extension providers, as `availableModels` carries them. */
export function extensionModelInfos(runtime: ExtensionRuntime, inputs: ExtensionInputs): ModelInfo[] {
  return extensionProviders(runtime, inputs.builtinIds, inputs.modelsJsonIds).flatMap((provider) => {
    const packageName = inputs.packageOf(provider.id) ?? provider.name;
    return runtime.getModels(provider.id).map((model) =>
      userModelInfo(model, { kind: 'extension', provider: provider.id, providerName: provider.name, packageName, ...(isVirtual(runtime, model) ? { virtual: true as const } : {}) }));
  });
}

export interface ProviderCatalogRequest {
  query: string;
  filter: ProviderCatalogFilter;
  offset: number;
  limit: number;
  /** The page's ticks, which filter `selected` matches; the saved selection when absent. */
  selected?: readonly string[];
}

function catalogRow(provider: string, model: Model<Api>): ProviderCatalogRow {
  return {
    id: model.id,
    value: `${provider}/${model.id}`,
    name: model.name || model.id,
    ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    ...(modelPriced(model) ? { price: { input: model.cost.input, output: model.cost.output } } : {}),
    capabilities: { vision: model.input.includes('image'), thinking: model.reasoning },
  };
}

/** One page of a provider's models, filtered in pi's order; `limit` is clamped to `PROVIDER_CATALOG_PAGE_MAX`. */
export function providerCatalogPage(provider: string, models: readonly Model<Api>[], request: ProviderCatalogRequest, shown: readonly string[]): Extract<ProviderCatalogResult, { ok: true }> {
  const query = request.query.trim().toLowerCase();
  const selected = new Set(request.selected ?? shown);
  const matches = models.filter((model) => {
    if (query !== '' && !model.id.toLowerCase().includes(query) && !(model.name ?? '').toLowerCase().includes(query)) return false;
    switch (request.filter) {
      case 'all': return true;
      case 'free': return !modelPriced(model);
      case 'priced': return modelPriced(model);
      case 'selected': return selected.has(model.id);
    }
  });
  const limit = Math.min(request.limit, PROVIDER_CATALOG_PAGE_MAX);
  return {
    ok: true,
    rows: matches.slice(request.offset, request.offset + limit).map((model) => catalogRow(provider, model)),
    total: matches.length,
    providerTotal: models.length,
    shown: [...shown],
  };
}

export type PiProviderKeyRuntime = Pick<ModelRuntime, 'setRuntimeApiKey' | 'removeRuntimeApiKey' | 'getProviderAuthStatus'>;

// The key each sync applied, per runtime, so an unchanged key makes no pi call and a removed one is dropped.
const appliedKeys = new WeakMap<object, Map<string, string>>();

export interface SyncPiProviderKeysDeps {
  modelRuntime: PiProviderKeyRuntime;
  /** pi's other providers whose stored key may apply. */
  providerIds: readonly string[];
  getSecret: (key: string) => PromiseLike<string | undefined>;
  /** pi's auth.json holds a sign-in for the provider, which outranks a saved key as it does for the account providers. */
  signedIn: (providerId: string) => boolean;
  signal?: AbortSignal;
}

/**
 * Applies the key Damocles stored for each of pi's other providers as pi's runtime key, in memory only, and drops a key that was
 * removed or that a sign-in now outranks. A secret that cannot be read leaves that provider as it was. Returns the providers
 * whose applied key changed.
 */
export async function syncPiProviderKeys(deps: SyncPiProviderKeysDeps): Promise<string[]> {
  let applied = appliedKeys.get(deps.modelRuntime);
  if (!applied) {
    applied = new Map();
    appliedKeys.set(deps.modelRuntime, applied);
  }
  const options = deps.signal ? [{ signal: deps.signal }] as const : [] as const;
  const changed: string[] = [];
  for (const id of new Set([...deps.providerIds, ...applied.keys()])) {
    deps.signal?.throwIfAborted();
    let key: string | undefined;
    if (deps.providerIds.includes(id)) {
      try {
        key = await deps.getSecret(piProviderSecretKey(id));
      } catch (err) {
        log('[UserModels] the stored key of %s could not be read; it is left as applied: %s', id, describeCatalogError(err));
        continue;
      }
    }
    const wanted = key !== undefined && key !== '' && providerRuntimeKeyWanted({ key: true, signedIn: deps.signedIn(id) }, false) ? key : undefined;
    // a logout drops pi's runtime key too, so an unchanged key is applied again unless pi still holds it
    if (wanted === applied.get(id) && (wanted === undefined || deps.modelRuntime.getProviderAuthStatus(id).source === 'runtime')) continue;
    try {
      if (wanted !== undefined) await applyCredential(() => deps.modelRuntime.setRuntimeApiKey(id, wanted, ...options));
      else await applyCredential(() => deps.modelRuntime.removeRuntimeApiKey(id, ...options));
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      log('[UserModels] applying the key of %s failed: %s', id, describeCatalogError(err));
      continue;
    }
    if (wanted !== undefined) applied.set(id, wanted);
    else applied.delete(id);
    changed.push(id);
  }
  return changed;
}

/** pi commits the credential before a CredentialSynchronizationError, so that error counts as applied. */
async function applyCredential(op: () => Promise<void>): Promise<void> {
  try {
    await op();
  } catch (err) {
    if (!isCredentialSyncError(err)) throw err;
  }
}
