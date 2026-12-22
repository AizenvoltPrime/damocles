// Whether GitHub bills the signed-in Copilot account by tokens: docs/compaction.md "Prompt cache warming".
import { createHash } from 'node:crypto';
import { log } from '../logger';
import { logAuthReadFailure, readAuthFile } from './auth-file';
import { copilotBillingDeps, type CopilotBillingDeps } from './copilot-billing-deps';
import { copilotJson, headerSafeToken } from './copilot-request';

// GitHub's own billing field can change with the account's plan, so a known answer is asked again after this long.
const RECHECK_MS = 60 * 60 * 1000;
// A failed ask (a timeout, a network error, an HTTP error, no JSON object) is asked again after this long, so one outage does not read as flat for the hour.
const RETRY_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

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
  if (!headerSafeToken(token)) {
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

/** GitHub's `token_based_billing` for `token`, or undefined when GitHub gave no answer. */
async function askGitHub(url: string, token: string, deps: CopilotBillingDeps): Promise<boolean | undefined> {
  const body = await copilotJson({ url, token, maxBytes: MAX_BODY_BYTES, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), tag: 'CopilotBilling', unanswered: 'Copilot is not cache-warmed' }, deps);
  return body && body['token_based_billing'] === true;
}

/** Each provider billed by account (`BILLING_BY_ACCOUNT_PROVIDERS`) and its check of whether its sign-in under an agent folder bills by tokens. */
export const ACCOUNT_BILLING_CHECKS: ReadonlyMap<string, (agentDir: string, deps?: CopilotBillingDeps) => Promise<boolean>> = new Map([
  ['github-copilot', copilotBilledByTokens],
]);

/** The account check of each provider billed by account for its sign-in under `agentDir`; false for any other provider. */
export function accountBillingOf(agentDir: string, deps: CopilotBillingDeps = copilotBillingDeps()): (provider: string) => Promise<boolean> {
  return (provider) => ACCOUNT_BILLING_CHECKS.get(provider)?.(agentDir, deps) ?? Promise.resolve(false);
}
