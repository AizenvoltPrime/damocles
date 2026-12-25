import { ACCOUNT_PROVIDER_NAMES, isAccountProviderId } from './settings-sections';

// A secret-holding entry of ~/.damocles that another account could read, which Make private deleted (D16): a Damocles SSH
// key, a provider's sign-in or API key from pi's auth.json (piAuth when its providers could not be read), the MCP
// authorizations, or a browser profile; or configTokens, a config file the user may have typed tokens into, which it keeps.
// entry is its path relative to ~/.damocles, '/'-separated.
export const EXPOSED_SECRET_KINDS = ['sshKey', 'signIn', 'apiKey', 'piAuth', 'mcp', 'browserProfile', 'configTokens'] as const;
export type ExposedSecretKind = (typeof EXPOSED_SECRET_KINDS)[number];

export interface ExposedSecret {
  readonly secret: ExposedSecretKind;
  readonly entry: string;
  // signIn and apiKey: pi's provider id
  readonly provider?: string;
}

// pi's provider ids as auth.json keys them: lower-case words joined by - . or _
export const PROVIDER_ID: RegExp = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// a relative path of a ~/.damocles entry: '/'-separated names, none empty, . or ..
const ENTRY = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\0\n\r/]+(?:\/[^\0\n\r/]+)*$/;
const MAX_ENTRY_LENGTH = 400;

export function isExposedSecretKind(value: unknown): value is ExposedSecretKind {
  return typeof value === 'string' && (EXPOSED_SECRET_KINDS as readonly string[]).includes(value);
}

const SIGN_IN_KINDS: readonly ExposedSecretKind[] = ['signIn', 'apiKey', 'piAuth'];

/** The items in the order every view lists them: sign-ins and API keys first, so no long list of keys hides one past a view's limit. */
export function signInsFirst(secrets: readonly ExposedSecret[]): ExposedSecret[] {
  const isSignIn = ({ secret }: ExposedSecret): boolean => SIGN_IN_KINDS.includes(secret);
  return [...secrets.filter(isSignIn), ...secrets.filter((item) => !isSignIn(item))];
}

export function isSecretEntry(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ENTRY_LENGTH && ENTRY.test(value) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
}

// Proper nouns, never translated; ids pi names beyond the account rows.
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'openai-codex': 'OpenAI',
  google: 'Google',
  'google-gemini-cli': 'Google',
  'google-antigravity': 'Google',
};

// Where a provider's API keys are revoked, as the provider names the place; proper nouns, never translated.
const API_KEY_CONSOLES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic Console',
  openai: 'OpenAI Platform',
};

/** The console that revokes the provider's API keys, or undefined, when the texts name the provider alone. */
export const apiKeyConsole = (provider: string | undefined): string | undefined => (provider === undefined ? undefined : API_KEY_CONSOLES[provider]);

/** Whether the provider's sign-in is a GitHub authorization, revoked in GitHub's own settings. */
export const isGitHubSignIn = (provider: string | undefined): boolean => provider === 'github-copilot';

/** A provider's name as the result names it; an id no table knows is shown as it is. */
export function providerName(id: string): string {
  if (isAccountProviderId(id)) return ACCOUNT_PROVIDER_NAMES[id];
  return PROVIDER_NAMES[id] ?? id;
}
