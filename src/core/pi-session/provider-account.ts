import type { AuthFailure, ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { ModelInfo } from '../../shared/types/settings';
import { accountSignsIn, accountTakesKey, isAccountProviderId, type SettingsAccountId } from '../../shared/settings-sections';
import { MODEL_VENDOR_NAMES, catalogEntryOfPiModel } from '../../shared/model-vendor';
import { english, l, verbatim } from '../l10n';
import type { LocalizedText } from '../../shared/localized-text';
import { httpStatusOf } from './http-status';
// not the facade: it reaches this module through pi-providers.ts, a cycle
import { refusalCodeIn } from './user-models/route';

/** One of pi's other providers, or one of the user's own, as Settings › Models & accounts offers it: its name and the credentials it takes. */
export interface PiProviderAuthKinds {
  name: string;
  apiKey: boolean;
  oauth: boolean;
}

// Set by PiRuntime while it holds a model runtime, which this module cannot import without a cycle.
let piProviderLookup: (provider: string) => PiProviderAuthKinds | undefined = () => undefined;

/** Installs the lookup of pi's other providers and the user's own, or with none, clears it. */
export function setPiProviderLookup(lookup?: (provider: string) => PiProviderAuthKinds | undefined): void {
  piProviderLookup = lookup ?? (() => undefined);
}

// Set by PiRuntime: the name of the host a user provider's endpoint lives on, undefined for one that lives on no saved host.
let endpointHostLookup: (provider: string) => string | undefined = () => undefined;

/** Installs the lookup of a user provider's endpoint host, or with none, clears it. */
export function setEndpointHostLookup(lookup?: (provider: string) => string | undefined): void {
  endpointHostLookup = lookup ?? (() => undefined);
}

/** A routed request's offline refusal in the picker's words: the host or the computer its endpoint needs (docs/custom-models.md "Reach"). */
function routeFailureText(provider: string | undefined, message: string): LocalizedText | undefined {
  const code = refusalCodeIn(message);
  if (code === 'endpoint-host-offline') {
    const host = provider === undefined ? undefined : endpointHostLookup(provider);
    return host === undefined ? l('The host this model runs on is not connected') : l('{0} is not connected', host);
  }
  // a host's engine does not know the name the client gives its own computer
  if (code === 'endpoint-device-offline') return l('Needs your computer, which is offline');
  // a hop's slots stayed full: desktop main refuses so only after an open waited ENDPOINT_QUEUE_WAIT_MS, or its queue is full
  if (code === 'too-many-open') {
    const host = provider === undefined ? undefined : endpointHostLookup(provider);
    return host === undefined ? l('The host this model runs on has too many model requests open. Try again once one finishes.') : l('{0} has too many model requests open. Try again once one finishes.', host);
  }
  return undefined;
}

/** The Accounts row whose credential a pi provider uses; undefined for a provider no row signs in to. */
export function accountOfProvider(provider: string | undefined): SettingsAccountId | undefined {
  if (provider === 'anthropic') return 'anthropic';
  if (provider === 'openai' || provider === 'openai-codex') return 'openai';
  return isAccountProviderId(provider) ? provider : undefined;
}

/** The Accounts row a catalog model signs in through. */
export function accountOfModel(info: ModelInfo): SettingsAccountId | undefined {
  if (info.backend === 'openai') return 'openai';
  if (info.origin) return undefined;
  return info.piProvider ? accountOfProvider(info.piProvider) : 'anthropic';
}

/** Why `modelName` cannot run until `provider` has a credential, worded by what it takes: a key alone asks for a key, else a sign-in. */
export function credentialNeededText(provider: string | undefined, providerName: string, modelName: string): LocalizedText {
  return takesOnlyKey(provider) ? l('Add an API key for {0} to use {1}', providerName, modelName) : l('Sign in to {0} to use {1}', providerName, modelName);
}

/** Whether a missing credential of `provider` asks for a key rather than a sign-in: it takes a key and no sign-in. */
export function takesOnlyKey(provider: string | undefined): boolean {
  const account = accountOfProvider(provider);
  if (account) return !accountSignsIn(account);
  const pi = provider === undefined ? undefined : piProviderLookup(provider);
  return pi !== undefined && pi.apiKey && !pi.oauth;
}

/**
 * A provider refusing the credential: HTTP 401, else text with "unauthorized", "authentication" or "invalid api key", or
 * "oauth", which also matches pi's own "OAuth auth derivation failed for <provider>" and "OAuth refresh failed for <provider>".
 */
function isAuthError(message: string): boolean {
  if (httpStatusOf(message) === 401) return true;
  const m = message.toLowerCase();
  return m.includes('unauthorized') || m.includes('authentication') || m.includes('invalid api key') || m.includes('oauth');
}

const PI_LOGIN_HELP = 'Use /login to log into a provider via OAuth or API key. See:';

// pi's wrappers around the error a compaction failed on: `AgentSession.compact` and `_runAutoCompaction` (agent-session.js),
// then the labels `getSummarizationFailure` gets in compaction.js.
const COMPACTION_PREFIXES = ['Compaction failed: ', 'Auto-compaction failed: ', 'Context overflow recovery failed: '] as const;
const SUMMARY_PREFIXES = ['Summarization failed: ', 'Turn prefix summarization failed: '] as const;

/** The error a compaction failed on, out of pi's wrappers; any other text as it is. */
function innerError(message: string): string {
  const outer = COMPACTION_PREFIXES.find((prefix) => message.startsWith(prefix));
  const inner = outer ? message.slice(outer.length) : message;
  const summary = SUMMARY_PREFIXES.find((prefix) => inner.startsWith(prefix));
  return summary ? inner.slice(summary.length) : inner;
}

/**
 * pi's own text for a call it made no request for because `provider` had no credential. pi exports no code for it, so
 * only these exact shapes match, each naming that provider.
 */
function lacksCredential(provider: string, message: string): boolean {
  // pi `ModelRuntime.prepareRequest`, the failed model call's whole `errorMessage`: no credential, or a provider Damocles
  // registers only with its key (StepFun) once that key is cleared.
  if (message === `Provider is not configured: ${provider}` || message === `Unknown provider: ${provider}`) return true;
  // pi's `formatNoApiKeyFoundMessage` (`auth-guidance.js`), thrown by `AgentSession.prompt` before it opens a run.
  const lines = message.split('\n');
  return (
    lines.length === 5 &&
    lines[0] === `No API key found for ${provider}.` &&
    lines[1] === '' &&
    lines[2] === PI_LOGIN_HELP &&
    /^ {2}\S.*providers\.md$/.test(lines[3]!) &&
    /^ {2}\S.*models\.md$/.test(lines[4]!)
  );
}

/**
 * The one classifier of a failed model call as an account's credential failing, read by the live card and by its
 * replay. A provider with an Accounts row names that row; xAI answers 402 to a credential without API access, read
 * from the status, never the body. The missing-credential check runs first: pi's text for it mentions OAuth. A failed
 * compaction is read by the error inside pi's wrappers.
 */
export function accountFailureOf(provider: string | undefined, message: string): AuthFailure | undefined {
  const account = accountOfProvider(provider);
  if (!account || !provider) return undefined;
  const inner = innerError(message);
  if (lacksCredential(provider, inner)) return { account, reason: 'missing' };
  if (account === 'xai' && httpStatusOf(inner) === 402) return { account, reason: 'noApiAccess' };
  return isAuthError(inner) ? { account, reason: 'rejected' } : undefined;
}

const NO_KEY = 'No {0} credential is saved, so {1} could not run. Add an API key in Settings › Models & accounts.';
const NO_SIGN_IN = 'No {0} credential is saved, so {1} could not run. Sign in to {0} in Settings › Models & accounts.';
const NO_KEY_OR_SIGN_IN = 'No {0} credential is saved, so {1} could not run. Sign in or add an API key in Settings › Models & accounts.';
const NO_ROW = 'No credential is set up for {0}, so {1} could not run. Pick a model from a provider you are signed in to.';
// a failed call pi recorded with no error text
const UNKNOWN_ERROR = 'Unknown error';

type MissingCredential = { text: typeof NO_ROW | typeof NO_SIGN_IN | typeof NO_KEY | typeof NO_KEY_OR_SIGN_IN; who: string; name: string };

/**
 * Which of Damocles' texts replaces pi's for a call it made no request for because `provider` had no credential, naming the
 * provider and the model and what its Accounts row takes, since pi's own text carries its CLI login help and install paths;
 * undefined for any other failure.
 */
function missingCredential(provider: string | undefined, model: string | undefined, message: string): MissingCredential | undefined {
  if (!provider || !lacksCredential(provider, innerError(message))) return undefined;
  const name = (model && catalogEntryOfPiModel(provider, model)?.displayName) || model || provider;
  const account = accountOfProvider(provider);
  if (!account) {
    // one of pi's other providers, or one of the user's own, has a page in Models & accounts, named by its name there
    const pi = piProviderLookup(provider);
    if (!pi) return { text: NO_ROW, who: provider, name };
    if (!pi.apiKey) return { text: NO_SIGN_IN, who: pi.name, name };
    return { text: pi.oauth ? NO_KEY_OR_SIGN_IN : NO_KEY, who: pi.name, name };
  }
  const vendor = MODEL_VENDOR_NAMES[account];
  if (!accountTakesKey(account)) return { text: NO_SIGN_IN, who: vendor, name };
  if (!accountSignsIn(account)) return { text: NO_KEY, who: vendor, name };
  return { text: NO_KEY_OR_SIGN_IN, who: vendor, name };
}

/** A failed call's text where no account card shows, with pi's own text for a missing credential replaced: a view's form. */
export function failureText(provider: string | undefined, model: string | undefined, message: string): LocalizedText {
  const routed = routeFailureText(provider, message);
  if (routed) return routed;
  const missing = missingCredential(provider, model, message);
  if (!missing) return message ? verbatim(message) : l(UNKNOWN_ERROR);
  // each constant is passed to `l` itself, which the l10n bundle coverage test reads
  switch (missing.text) {
    case NO_ROW: return l(NO_ROW, missing.who, missing.name);
    case NO_SIGN_IN: return l(NO_SIGN_IN, missing.who, missing.name);
    case NO_KEY: return l(NO_KEY, missing.who, missing.name);
    case NO_KEY_OR_SIGN_IN: return l(NO_KEY_OR_SIGN_IN, missing.who, missing.name);
  }
}

/** As `failureText`, in the English the model reads. */
export function modelFailureText(provider: string | undefined, model: string | undefined, message: string): string {
  const missing = missingCredential(provider, model, message);
  return missing ? english(missing.text, missing.who, missing.name) : message || UNKNOWN_ERROR;
}

/**
 * A failed call's card for the webview, live and replayed: the account's when `accountFailureOf` names one, else the plain
 * error, in Damocles' words for a missing credential of a provider with no Accounts row.
 */
export function failureCard(provider: string | undefined, model: string | undefined, message: string): Extract<ExtensionToWebviewMessage, { type: 'authFailure' | 'error' }> {
  const failure = accountFailureOf(provider, message);
  return failure ? { type: 'authFailure', message, ...failure } : { type: 'error', message: failureText(provider, model, message) };
}
