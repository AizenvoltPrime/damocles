// Whether GitHub bills the signed-in Copilot account by tokens: docs/compaction.md "Prompt cache warming".
import { createHash } from 'node:crypto';
import { log } from '../logger';
import { logAuthReadFailure, readAuthFile } from './auth-file';
import { copilotBillingDeps, type CopilotBillingDeps } from './copilot-billing-deps';

// GitHub's own billing field can change with the account's plan, so a known answer is asked again after this long.
const RECHECK_MS = 60 * 60 * 1000;
// A failed ask (a timeout, a network error, an HTTP error, no JSON object) is asked again after this long, so one outage does not read as flat for the hour.
const RETRY_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;
// The characters a header value may carry; fetch's check of any other quotes the whole value, token included, in its error.
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;
// The editor identity pi's Copilot client sends GitHub (pi-ai auth/oauth/github-copilot.js:10-15).
const COPILOT_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': 'GitHubCopilotChat/0.35.0',
  'Editor-Version': 'vscode/1.107.0',
  'Editor-Plugin-Version': 'copilot-chat/0.35.0',
  'Copilot-Integration-Id': 'vscode-chat',
};

/** Each account's answer until `until`, by its GitHub host and a digest of its GitHub token, so a new sign-in is asked anew. */
const answers = new Map<string, HeldAnswer>();

interface HeldAnswer {
  until: number;
  readonly tokens: Promise<boolean>;
}

/**
 * Whether the github-copilot sign-in stored under `agentDir` is billed by tokens: `token_based_billing` of GitHub's
 * `copilot_internal/user`, an undocumented endpoint GitHub's VS Code client reads. False without a stored GitHub token (a
 * daemon's core never holds one), for any other answer and for a failed request, which is logged. One request per account
 * per `RECHECK_MS` after an answer, per `RETRY_MS` after a failure, however many ask meanwhile.
 */
export function copilotBilledByTokens(agentDir: string, deps: CopilotBillingDeps = copilotBillingDeps()): Promise<boolean> {
  let stored: { refresh?: unknown; enterpriseUrl?: unknown } | undefined;
  try {
    stored = readAuthFile(agentDir)?.['github-copilot'] as typeof stored;
  } catch (err) {
    // A refused link, an unparsable file or a locked one: the account is unknown, and pi would warm on a rejected decision.
    logAuthReadFailure('CopilotBilling', err, 'Copilot is not cache-warmed');
    return Promise.resolve(false);
  }
  const token = typeof stored?.refresh === 'string' ? stored.refresh : '';
  if (token === '') return Promise.resolve(false);
  if (!HEADER_SAFE_TOKEN.test(token)) {
    log('[CopilotBilling] the stored GitHub token holds characters no header may carry, so Copilot is not cache-warmed');
    return Promise.resolve(false);
  }
  const domain = githubHost(stored?.enterpriseUrl);
  const key = `${domain}\0${createHash('sha256').update(token).digest('hex')}`;
  const now = deps.now();
  const known = answers.get(key);
  if (known !== undefined && now < known.until) return known.tokens;
  for (const [held, entry] of answers) if (entry.until <= now) answers.delete(held);
  const answer: HeldAnswer = {
    until: now + RECHECK_MS,
    tokens: askGitHub(`https://api.${domain}/copilot_internal/user`, token, deps).then((billed) => {
      if (billed === undefined) answer.until = deps.now() + RETRY_MS;
      return billed === true;
    }),
  };
  answers.set(key, answer);
  return answer.tokens;
}

/** The GitHub host pi sends a Copilot sign-in's token to: its enterprise host as pi normalizes it, else github.com (github-copilot.js:17-28, :370-375). */
function githubHost(enterpriseUrl: unknown): string {
  const trimmed = typeof enterpriseUrl === 'string' ? enterpriseUrl.trim() : '';
  if (trimmed === '') return 'github.com';
  const url = URL.parse(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  return url?.hostname || 'github.com';
}

/** GitHub's `token_based_billing` for `token`, or undefined when GitHub gave no answer: a failed request, an HTTP error or no JSON object. */
async function askGitHub(url: string, token: string, deps: CopilotBillingDeps): Promise<boolean | undefined> {
  try {
    const response = await deps.fetch(url, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...COPILOT_HEADERS },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      log('[CopilotBilling] %s answered HTTP %d, so Copilot is not cache-warmed', url, response.status);
      return undefined;
    }
    const text = await boundedText(response);
    // A JSON parse error quotes the body, which holds the account's details, so it is never logged.
    const body: unknown = text === undefined ? undefined : parseJson(text);
    if (typeof body !== 'object' || body === null) {
      log('[CopilotBilling] %s answered no JSON object of at most %d bytes, so Copilot is not cache-warmed', url, MAX_BODY_BYTES);
      return undefined;
    }
    return (body as Record<string, unknown>)['token_based_billing'] === true;
  } catch (err) {
    // A message may quote a header value, the token among them.
    const code = typeof err === 'object' && err !== null && 'code' in err ? ` ${String((err as { code: unknown }).code)}` : '';
    log('[CopilotBilling] %s failed (%s%s), so Copilot is not cache-warmed', url, err instanceof Error ? err.name : typeof err, code);
    return undefined;
  }
}

/** The body's text, or undefined past `MAX_BODY_BYTES`, declared or read. */
async function boundedText(response: Response): Promise<string | undefined> {
  if (response.body === null) return '';
  if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
    void response.body.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Each provider billed by account (`BILLING_BY_ACCOUNT_PROVIDERS`) and its check of whether its sign-in under an agent folder bills by tokens. */
export const ACCOUNT_BILLING_CHECKS: ReadonlyMap<string, (agentDir: string, deps?: CopilotBillingDeps) => Promise<boolean>> = new Map([
  ['github-copilot', copilotBilledByTokens],
]);

/** The account check of each provider billed by account for its sign-in under `agentDir`; false for any other provider. */
export function accountBillingOf(agentDir: string, deps: CopilotBillingDeps = copilotBillingDeps()): (provider: string) => Promise<boolean> {
  return (provider) => ACCOUNT_BILLING_CHECKS.get(provider)?.(agentDir, deps) ?? Promise.resolve(false);
}
