import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { log } from '../logger';
import { copilotBillingDeps, type CopilotBillingDeps } from './copilot-billing-deps';
import { copilotJson, headerSafeToken } from './copilot-request';
import { describeCatalogError } from './describe-error';

export const COPILOT_PROVIDER_ID = 'github-copilot';
// The user waits on Save meanwhile, a due token refresh included.
const ASK_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TAG = 'CopilotModels';
const UNANSWERED = 'the model is saved without an API';
// As pi's own request for the list sends it (pi-ai auth/oauth/github-copilot.js:16).
const API_VERSION = '2026-06-01';
// The order GitHub's VS Code client prefers a model's endpoints in (chatEndpoint.ts `apiType`).
const API_OF_ENDPOINT = [
  ['/responses', 'openai-responses'],
  ['/v1/messages', 'anthropic-messages'],
  ['/chat/completions', 'openai-completions'],
] as const;

/**
 * The pi API GitHub Copilot serves `modelId` through, by `supported_endpoints` of the signed-in account's own model list.
 * Undefined, never an error, without a sign-in, past `timeoutMs`, or when the list gives no answer for the model.
 */
export async function copilotModelApi(
  runtime: Pick<ModelRuntime, 'getAuth'>,
  modelId: string,
  deps: Pick<CopilotBillingDeps, 'fetch'> = copilotBillingDeps(),
  timeoutMs: number = ASK_TIMEOUT_MS,
): Promise<string | undefined> {
  const signal = AbortSignal.timeout(timeoutMs);
  let auth: Awaited<ReturnType<ModelRuntime['getAuth']>>;
  try {
    auth = await runtime.getAuth(COPILOT_PROVIDER_ID, { signal });
  } catch (err) {
    log('[%s] the GitHub Copilot sign-in did not resolve (%s), so %s', TAG, describeCatalogError(err), UNANSWERED);
    return undefined;
  }
  // only the sign-in names the account's address; a token of the environment has none
  const { apiKey: token, baseUrl } = auth?.auth ?? {};
  if (token === undefined || baseUrl === undefined || !headerSafeToken(token)) return undefined;
  const body = await copilotJson({
    url: `${baseUrl.replace(/\/+$/, '')}/models`,
    token,
    headers: { 'X-GitHub-Api-Version': API_VERSION },
    maxBytes: MAX_BODY_BYTES,
    signal,
    tag: TAG,
    unanswered: UNANSWERED,
  }, deps);
  const models: unknown[] = Array.isArray(body?.['data']) ? body['data'] : [];
  const listed = models.find((item): item is { supported_endpoints?: unknown } => typeof item === 'object' && item !== null && (item as { id?: unknown }).id === modelId);
  const endpoints: unknown = listed?.supported_endpoints;
  return Array.isArray(endpoints) ? API_OF_ENDPOINT.find(([endpoint]) => endpoints.includes(endpoint))?.[1] : undefined;
}
