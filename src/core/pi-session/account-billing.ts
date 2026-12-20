import type { AccountInfo, CostBilling, ModelInfo } from '../../shared/types/settings';
import { OPENAI_API_PROVIDER, OPENAI_CODEX_PROVIDER, openaiRuntimeKeyWanted, type OpenAIAuthStatus } from './openai-auth';
import { isDollarBilled, resolvePiModel, type ModelLookup } from './pi-models';
import { providerBillsFlat } from './provider-defs';
import { catalogEntryOfPiModel } from '../../shared/model-vendor';
import type { SubscriptionProvider } from './usage-thresholds';

/**
 * Account/billing credential resolution for the adapter callbacks and the account state (US-008). Pure over a
 * snapshot of live auth state assembled by `PiSession` — the modules never capture `this`. Both
 * auth-status getters are side-effect-free pure reads, so eager assembly of `claudeAuthMode` and
 * `openaiAuthStatus` is behavior-identical to the original lazy reads.
 */
export interface AccountBillingDeps {
  /** The active panel model value (`PiSession.modelValue`). */
  modelValue: string;
  /** The active model's catalog entry (`PiSession.getModelInfo(modelValue)`). */
  modelInfo: ModelInfo | undefined;
  /** The Claude auth mode (`PiRuntime.getClaudeAuthStatus().mode`). */
  claudeAuthMode: string;
  /** The OpenAI auth state (`PiRuntime.getOpenAIAuthStatus()`). */
  openaiAuthStatus: OpenAIAuthStatus;
  /** Whether the user prefers the OpenAI API key over a ChatGPT or Codex sign-in (`PiSession.preferOpenAIApiKey()`). */
  preferApiKey: boolean;
  /** The pi provider the active model resolved to; undefined when it resolved to none. */
  resolvedProvider?: string | undefined;
  /** Key providers whose applied key bills a flat subscription (`PiRuntime.flatFeeKeyProviders()`). */
  flatFeeKeyProviders: ReadonlySet<string>;
  /** Providers that bill this account by tokens though their catalog says flat (`PiRuntime.tokenBilledProviders()`). */
  tokenBilledProviders: ReadonlySet<string>;
  /** A daemon's core: the Claude sign-in bills extra usage only because the host's bundled plugin did not load (`ClaudeAuthStatus`). */
  allowanceUnavailable?: boolean;
}

/** The subscription the active credential bills, or undefined for an API key or a custom provider. */
export function subscriptionProvider(deps: AccountBillingDeps): SubscriptionProvider | undefined {
  const mi = deps.modelInfo;
  if (mi?.backend === 'openai') return openaiTokenSource(deps) === 'openai-api-key' ? undefined : 'openai';
  if (mi?.piProvider || mi?.origin) return undefined;
  return deps.claudeAuthMode === 'allowance' || deps.claudeAuthMode === 'extra' ? 'anthropic' : undefined;
}

/**
 * The active OpenAI credential. A resolved provider names it: `openai-codex` is the Codex grant, and `openai`
 * is the key while the runtime key rule wants it, else ChatGPT. Unresolved, it follows `resolvePiModel`'s order.
 */
export function openaiTokenSource(deps: AccountBillingDeps): 'chatgpt-oauth' | 'codex-oauth' | 'openai-api-key' {
  const status = deps.openaiAuthStatus;
  if (deps.resolvedProvider === OPENAI_CODEX_PROVIDER) return 'codex-oauth';
  if (deps.resolvedProvider === OPENAI_API_PROVIDER) {
    return status.chatgpt && !openaiRuntimeKeyWanted(status, deps.preferApiKey) ? 'chatgpt-oauth' : 'openai-api-key';
  }
  if (deps.preferApiKey && status.apiKey) return 'openai-api-key';
  if (status.chatgpt) return 'chatgpt-oauth';
  return status.codex ? 'codex-oauth' : 'openai-api-key';
}

/** The credential label for the active model (OpenAI token source / piProvider / Claude auth mode). */
export function apiKeySource(deps: AccountBillingDeps): string {
  const mi = deps.modelInfo;
  if (mi?.backend === 'openai') return openaiTokenSource(deps);
  if (mi?.piProvider) return mi.piProvider;
  // a model outside the catalog bills on its own provider's credential, never Claude's
  if (mi?.origin) return mi.origin.provider;
  return deps.claudeAuthMode;
}

/** The account state the webview reads: the active model, whether its credential is dollar-metered, and why a Claude chat bills extra usage against the user's choice. */
export function buildAccountInfo(deps: AccountBillingDeps): AccountInfo {
  const allowanceUnavailable = deps.allowanceUnavailable === true && subscriptionProvider(deps) === 'anthropic';
  return { model: deps.modelValue, ...withEstimate(dollarBilled(deps), deps.modelInfo?.piProvider, deps.tokenBilledProviders), ...(allowanceUnavailable ? { allowanceUnavailable } : {}) };
}

/** Whether the active credential is dollar-metered (API key or extra-usage), vs a flat subscription. */
export function dollarBilled(deps: AccountBillingDeps): boolean {
  const piProvider = deps.modelInfo?.piProvider;
  // the account's billing outranks the catalog's `flatFee`
  if (piProvider && deps.tokenBilledProviders.has(piProvider)) return true;
  // the provider and the applied key kind decide, whatever billing fields the info carries
  if (piProvider && (providerBillsFlat(piProvider) || deps.flatFeeKeyProviders.has(piProvider))) return false;
  return isDollarBilled(deps.modelInfo, apiKeySource(deps));
}

/** The live auth state that decides whether a model other than the panel's bills dollars. */
export interface ModelBillingDeps {
  /** A model value's info (`PiRuntime.modelInfoFor`), which on a daemon's core includes the models the client relays. */
  modelInfo: (value: string) => ModelInfo | undefined;
  claudeAuthMode: string;
  openai: OpenAIAuthStatus;
  preferApiKey: boolean;
  /** Decides which OpenAI provider a GPT model resolves to; undefined before pi's model runtime exists. */
  registry: ModelLookup | undefined;
  /** Key providers whose applied key bills a flat subscription (`PiRuntime.flatFeeKeyProviders()`). */
  flatFeeKeyProviders: ReadonlySet<string>;
  /** Providers that bill this account by tokens though their catalog says flat (`PiRuntime.tokenBilledProviders()`). */
  tokenBilledProviders: ReadonlySet<string>;
}

/** A charge of a token-billed provider is priced at its own rates, so the API-rate cost only estimates it. */
function withEstimate(dollarBilled: boolean, provider: string | undefined, tokenBilledProviders: ReadonlySet<string>): CostBilling {
  return dollarBilled && provider !== undefined && tokenBilledProviders.has(provider) ? { dollarBilled, estimatedCharge: true } : { dollarBilled };
}

/** Whether a catalog model value bills dollars, by the account state's rule: the provider `resolvePiModel` picks names the credential. */
export function modelDollarBilled(value: string, deps: ModelBillingDeps): boolean {
  return dollarBilled({
    modelValue: value,
    modelInfo: deps.modelInfo(value),
    claudeAuthMode: deps.claudeAuthMode,
    openaiAuthStatus: deps.openai,
    preferApiKey: deps.preferApiKey,
    resolvedProvider: resolvedProviderOf(value, deps.registry, deps.openai, deps.preferApiKey),
    flatFeeKeyProviders: deps.flatFeeKeyProviders,
    tokenBilledProviders: deps.tokenBilledProviders,
  });
}

/**
 * `models` with a built-in extra's `unpriced` mark kept only while its credential bills dollars, since the mark says Damocles has
 * no estimate of a charge. A model with an `origin` keeps its mark, since its billing reads that mark (`isDollarBilled`).
 */
export function markUnpricedSpend(models: readonly ModelInfo[], deps: ModelBillingDeps): ModelInfo[] {
  return models.map((info) => {
    if (info.pricing !== 'unpriced' || info.origin !== undefined || modelDollarBilled(info.value, { ...deps, modelInfo: () => info })) return info;
    const { pricing: _pricing, ...rest } = info;
    return rest;
  });
}

/** `modelDollarBilled` with whether the charge is an estimate. */
export function modelBilling(value: string, deps: ModelBillingDeps): CostBilling {
  return withEstimate(modelDollarBilled(value, deps), deps.modelInfo(value)?.piProvider, deps.tokenBilledProviders);
}

/** The pi provider `resolvePiModel` picks for a model value, which names the OpenAI credential it bills. */
export function resolvedProviderOf(
  value: string,
  registry: ModelLookup | undefined,
  openai: OpenAIAuthStatus,
  preferApiKey: boolean,
): string | undefined {
  return registry ? resolvePiModel(value, registry, openai, preferApiKey).model?.provider : undefined;
}

/**
 * Whether a resolved pi model bills dollars. A direct `provider/modelId` pin can choose a provider against
 * the panel's preference, so the provider decides first. `openai` bills the subscription only while ChatGPT
 * is its credential and the runtime key does not override it. A provider that bills flat with every credential
 * (`providerBillsFlat`) does so for every model, except on an account it bills by tokens (`tokenBilledProviders`).
 * Any other model outside the catalog, or `openai` with neither credential, has unknown billing, which reads as a charge: a flat-fee key's plan may not cover that model.
 */
export function piModelDollarBilled(model: { provider: string; id: string }, deps: ModelBillingDeps): boolean {
  if (model.provider === OPENAI_CODEX_PROVIDER) return false;
  if (deps.tokenBilledProviders.has(model.provider)) return true;
  if (providerBillsFlat(model.provider)) return false;
  if (model.provider === OPENAI_API_PROVIDER) return !deps.openai.chatgpt || openaiRuntimeKeyWanted(deps.openai, deps.preferApiKey);
  if (model.provider === 'anthropic') return isDollarBilled(undefined, deps.claudeAuthMode);
  const info = deps.modelInfo(catalogEntryOfPiModel(model.provider, model.id)?.value ?? `${model.provider}/${model.id}`);
  return info ? modelDollarBilled(info.value, deps) : true;
}

/** `piModelDollarBilled` with whether the charge is an estimate. */
export function piModelBilling(model: { provider: string; id: string }, deps: ModelBillingDeps): CostBilling {
  return withEstimate(piModelDollarBilled(model, deps), model.provider, deps.tokenBilledProviders);
}
