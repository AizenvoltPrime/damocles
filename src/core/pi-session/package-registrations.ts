import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

type ProviderRegistration = Parameters<ModelRuntime['registerProvider']>[1];
type NativeProvider = Parameters<ModelRuntime['registerNativeProvider']>[0];

/** A provider registration pi holds from an installed pi package: a config pi composes over the built-in, or a whole provider. */
export type PackageRegistration = { readonly kind: 'config'; readonly config: ProviderRegistration } | { readonly kind: 'native' };

const own = new WeakSet<object>();

/** Marks a registration Damocles makes itself; every other registration pi takes is read as a pi package's. */
export function ownRegistration<T extends object>(registration: T): T {
  own.add(registration);
  return registration;
}

/**
 * Records, per provider id, the package registrations pi composes now, mirroring pi-coding-agent 1.10.0's `model-runtime.js`:
 * a config merges over the previous one and drops a whole provider, a whole provider drops every config, an unregister both.
 */
export function trackPackageRegistrations(
  runtime: Pick<ModelRuntime, 'registerProvider' | 'registerNativeProvider' | 'unregisterProvider'>,
  changed: (providerId: string) => void,
): (providerId: string) => readonly PackageRegistration[] {
  const held = new Map<string, readonly PackageRegistration[]>();
  const hold = (providerId: string, next: readonly PackageRegistration[]): void => {
    const before = held.get(providerId);
    if (next.length > 0) held.set(providerId, next);
    else held.delete(providerId);
    if (before !== undefined || next.length > 0) changed(providerId);
  };
  const registerProvider = runtime.registerProvider.bind(runtime);
  const registerNativeProvider = runtime.registerNativeProvider.bind(runtime);
  const unregisterProvider = runtime.unregisterProvider.bind(runtime);
  // each records only once pi accepted the registration, since pi throws before changing anything
  runtime.registerProvider = (providerId, config) => {
    registerProvider(providerId, config);
    const kept = (held.get(providerId) ?? []).filter((registration) => registration.kind === 'config');
    hold(providerId, own.has(config) ? kept : [...kept, { kind: 'config', config }]);
  };
  runtime.registerNativeProvider = (provider: NativeProvider) => {
    registerNativeProvider(provider);
    hold(provider.id, own.has(provider) ? [] : [{ kind: 'native' }]);
  };
  runtime.unregisterProvider = (providerId) => {
    unregisterProvider(providerId);
    hold(providerId, []);
  };
  return (providerId) => held.get(providerId) ?? [];
}

// the fields of a package's chat model that leave a built-in provider's address, headers and stream as pi builds them in
const CATALOG_MODEL_FIELDS = new Set([
  'id', 'name', 'type', 'api', 'input', 'inputLimits', 'cost', 'reasoning', 'thinkingLevelMap', 'promptCache', 'contextWindow',
  'maxTokens', 'samplingParams', 'samplingParamsByThinkingLevel', 'compat',
]);

/**
 * Whether a provider's package registrations decide where or how its requests and credential are sent; `builtinApis` is
 * undefined for an id pi does not build in. The rule: docs/invariants.md "Agent auth store", `packageSendsProvider`.
 */
export function packageSendsProvider(registrations: readonly PackageRegistration[], builtinApis: ReadonlySet<string> | undefined): boolean {
  if (registrations.length === 0) return false;
  if (builtinApis === undefined) return true;
  return registrations.some((registration) => registration.kind === 'native' || !catalogOnly(registration.config, builtinApis));
}

function catalogOnly(config: ProviderRegistration, builtinApis: ReadonlySet<string>): boolean {
  const fields = Object.entries(config).filter(([, value]) => value !== undefined).map(([field]) => field);
  if (fields.some((field) => field !== 'name' && field !== 'api' && field !== 'models')) return false;
  return (config.models ?? []).every((model) => {
    if ((model.type ?? 'chat') !== 'chat') return false;
    if (Object.entries(model).some(([field, value]) => value !== undefined && !CATALOG_MODEL_FIELDS.has(field))) return false;
    // with neither, pi takes the API of the built-in model it copies the address from
    const api = model.api ?? config.api;
    return api === undefined || builtinApis.has(api);
  });
}
