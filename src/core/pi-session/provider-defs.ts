// The provider table, kept out of custom-providers.ts, which the ES-module e2e loader imports and so must not reach the link-policy stack.
import { PROVIDER_SECRET_KEYS } from './explore-providers';
import type { AccountProviderId, KeyProviderId, SignInProviderId } from '../../shared/settings-sections';

/** A provider with an Accounts row of its own: a key Damocles stores, a pi OAuth sign-in, or both. */
export interface CustomProviderDef {
  /** pi provider name. */
  provider: AccountProviderId;
  key?: ProviderKeyDef;
  /** pi's OAuth sign-in for the provider. */
  signIn?: ProviderSignInDef;
  /** The catalog value of the provider's designated cheap model: the Explore default of a chat on this provider, and one
   *  of Automatic's background candidates unless `pickedOnly` is set. */
  cheapModel?: string;
  /** Damocles never chooses this provider's models on its own: a new chat's fallback and Automatic skip them, and its
   *  cheap model serves only a chat the user already put on the provider. */
  pickedOnly?: true;
  /** The provider limits its models per account plan, and its stored sign-in lists them (`availableModelIds`). */
  plan?: boolean;
  /** Every credential bills a flat subscription, so none of its models bills dollars, in the catalog or not, except on an account
   *  `billingByAccount` finds billed by tokens. Its catalog entries and built-in extras set `flatFee`. */
  flatFee?: true;
  /** The provider bills some accounts per request and others by tokens, so a prompt-cache warm-up saves anything only on an account it bills by tokens
   *  (`cacheWarmingDecision`), and only such an account bills dollars (`PiRuntime.tokenBilledProviders`). Tokens for every account when absent. */
  billingByAccount?: true;
}

/** A key Damocles stores in the host secret store and applies to pi only in memory. */
export interface ProviderKeyDef {
  /** SecretStorage key holding the API key. */
  secretKey: string;
  /** Whether a key bills a flat subscription rather than per token. A pure prefix test that never logs,
   *  applied only to the key Damocles stored, never to an environment or `auth.json` credential. */
  flatFeeKey?: (key: string) => boolean;
  /** Damocles 2.6 and earlier also wrote this key into auth.json in plain text, which the one-time sweep logs out.
   *  Only those providers: a stored `api_key` of any other is the user's own. */
  legacySweep?: true;
}

/** A def of a key provider, whose key def is always set. */
export type KeyedProviderDef = CustomProviderDef & { readonly provider: KeyProviderId; readonly key: ProviderKeyDef };

/** A provider's pi OAuth sign-in. `textPrompt` names what pi's `text` prompt asks for; a provider without one gets no text prompt answered. */
export interface ProviderSignInDef {
  textPrompt?: 'enterpriseDomain';
}

// Exactly the KEY_PROVIDER_IDS providers have a key def, and exactly the SIGN_IN_PROVIDER_IDS ones a sign-in def.
type AccountProviderDefOf<P extends AccountProviderId> = CustomProviderDef & { readonly provider: P }
  & (P extends KeyProviderId ? { readonly key: ProviderKeyDef } : { readonly key?: never })
  & (P extends SignInProviderId ? { readonly signIn: ProviderSignInDef } : { readonly signIn?: never });

export const TYPESAFE_SECRET_KEY = 'damocles.typesafe.apiKey';

/** pi's built-in providers Damocles never offers. Google allows its AI Ultra plan only in the apps https://ai.dev/connect lists, and Damocles is not one. */
export const WITHHELD_PI_PROVIDERS: ReadonlySet<string> = new Set(['google-ai-ultra']);

/**
 * The account providers. A key provider's saved key is applied to pi's provider of the same id, StepFun's being the one
 * Damocles installs (`stepfun-provider.ts`). Key order is the sync order and Automatic's background-model priority
 * (`AUTOMATIC_BACKGROUND_MODELS`).
 */
const ACCOUNT_PROVIDER_DEFS: { readonly [P in AccountProviderId]: AccountProviderDefOf<P> } = {
  stepfun: {
    provider: 'stepfun',
    cheapModel: 'step-5-preview',
    flatFee: true,
    key: { secretKey: PROVIDER_SECRET_KEYS.stepfun, legacySweep: true },
  },
  deepseek: {
    provider: 'deepseek',
    cheapModel: 'deepseek-flash',
    key: { secretKey: 'damocles.deepseek.apiKey', legacySweep: true },
  },
  minimax: {
    // pi built-in (api.minimax.io, the international platform). `sk-cp-` is a Token Plan subscription key;
    // MiniMax charges the account balance only for a pay-as-you-go key.
    provider: 'minimax',
    cheapModel: 'MiniMax-M3.1-Flash',
    key: { secretKey: 'damocles.minimax.apiKey', flatFeeKey: (key) => key.startsWith('sk-cp-') },
  },
  xai: {
    provider: 'xai',
    cheapModel: 'grok-4.7',
    key: { secretKey: 'damocles.xai.apiKey' },
    signIn: {},
  },
  'kimi-coding': {
    provider: 'kimi-coding',
    cheapModel: 'kimi-for-coding',
    flatFee: true,
    key: { secretKey: 'damocles.kimi-coding.apiKey' },
    signIn: {},
  },
  meta: {
    provider: 'meta',
    cheapModel: 'muse-ember-1.1',
    key: { secretKey: 'damocles.meta.apiKey' },
    signIn: {},
  },
  openrouter: {
    // Image generation, Jev on OpenRouter and template `model:` pins; no cheap model, so the Explore default never picks it.
    provider: 'openrouter',
    key: { secretKey: PROVIDER_SECRET_KEYS.openrouter, legacySweep: true },
    signIn: {},
  },
  typesafe: {
    // Classifier-only (Jev) for the memory judges.
    provider: 'typesafe',
    key: { secretKey: TYPESAFE_SECRET_KEY },
  },
  'github-copilot': {
    // Sign-in only.
    provider: 'github-copilot',
    cheapModel: 'github-copilot/claude-haiku-5.5',
    pickedOnly: true,
    signIn: { textPrompt: 'enterpriseDomain' },
    plan: true,
    flatFee: true,
    billingByAccount: true,
  },
};

export const CUSTOM_PROVIDER_DEFS: readonly CustomProviderDef[] = Object.values(ACCOUNT_PROVIDER_DEFS);

/** The defs with a key, in sync order. */
export const KEYED_PROVIDER_DEFS: readonly KeyedProviderDef[] = CUSTOM_PROVIDER_DEFS.filter((def): def is KeyedProviderDef => def.key !== undefined);

export function customProviderDef(provider: KeyProviderId): KeyedProviderDef {
  return ACCOUNT_PROVIDER_DEFS[provider];
}

export function accountProviderDef(provider: AccountProviderId): CustomProviderDef {
  return ACCOUNT_PROVIDER_DEFS[provider];
}

export function providerSignInDef(provider: SignInProviderId): ProviderSignInDef {
  return ACCOUNT_PROVIDER_DEFS[provider].signIn;
}

/** Whether a pi provider limits its models per account plan, so a model outside its sign-in's list is refused. */
export function providerLimitsModelsByPlan(provider: string): boolean {
  return CUSTOM_PROVIDER_DEFS.some((def) => def.provider === provider && def.plan === true);
}

/** Whether Damocles never chooses a pi provider's models on its own (`CustomProviderDef.pickedOnly`). */
export function providerPickedOnly(provider: string): boolean {
  return CUSTOM_PROVIDER_DEFS.some((def) => def.provider === provider && def.pickedOnly === true);
}

/** Whether the catalog bills a pi provider's credentials a flat subscription (`CustomProviderDef.flatFee`); a caller checks `tokenBilledProviders` first, which outranks it. */
export function providerBillsFlat(provider: string): boolean {
  return CUSTOM_PROVIDER_DEFS.some((def) => def.provider === provider && def.flatFee === true);
}

/** Whether every credential of a pi provider bills a flat subscription (`flatFee` without `billingByAccount`), so a price of its models counts nothing. */
export function providerAlwaysBillsFlat(provider: string): boolean {
  return providerBillsFlat(provider) && !providerBillingByAccount(provider);
}

/** Whether a pi provider bills by tokens only some of its accounts (`CustomProviderDef.billingByAccount`). */
export function providerBillingByAccount(provider: string): boolean {
  return CUSTOM_PROVIDER_DEFS.some((def) => def.provider === provider && def.billingByAccount === true);
}

/** The pi providers that bill by tokens only some of their accounts (`CustomProviderDef.billingByAccount`). */
export const BILLING_BY_ACCOUNT_PROVIDERS: readonly AccountProviderId[] = CUSTOM_PROVIDER_DEFS.filter((def) => def.billingByAccount === true).map((def) => def.provider);

/** The key provider whose key is stored under `secretKey`, if any. */
export function keyProviderOfSecret(secretKey: string): KeyProviderId | undefined {
  return KEYED_PROVIDER_DEFS.find((d) => d.key.secretKey === secretKey)?.provider;
}
