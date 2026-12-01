import type { LocalizedText } from '../../../shared/localized-text';
import {
  USER_MODEL_BOUNDS,
  type EndpointPreset,
  type FetchedModel,
  type UserModelFetchOutcome,
  type UserModelProbeAction,
  type UserModelProbeResult,
  type UserModelTestOutcome,
} from '../../../shared/user-models';
import { l } from '../../l10n';
import { endpointUrl, escapeErrorText, executeEndpointRequest, hasControlOrBidi, hostPortOf, type EndpointOutcome, type ExecutorLimits, type UnreachableCause } from './endpoint-executor';
import { apiDisplayName } from './route';

/** The endpoint a probe reaches, with every secret resolved; it lives only for the probe. */
export interface ResolvedProbeTarget {
  preset: EndpointPreset;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  apiKey?: string;
  headers: Record<string, string>;
}

const MAX_MODEL_ID = 256;
const MAX_TOKENS_FIELD = 100_000_000;
// Ollama answers one `/api/show` per model, so a fetch asks about this many at most, a few at a time, within one deadline.
const OLLAMA_SHOW_LIMIT = 64;
const OLLAMA_SHOW_CONCURRENCY = 4;
const OLLAMA_SHOW_DEADLINE_MS = 30_000;

function authHeaders(target: ResolvedProbeTarget): Record<string, string> {
  const key = target.apiKey;
  const headers: Record<string, string> = {};
  if (target.api === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01';
  if (key === undefined || key === '') return headers;
  if (target.authHeader) headers['authorization'] = `Bearer ${key}`;
  else if (target.api === 'anthropic-messages') headers['x-api-key'] = key;
  else if (target.api === 'google-generative-ai') headers['x-goog-api-key'] = key;
  else headers['authorization'] = `Bearer ${key}`;
  return headers;
}

function requestHeaders(target: ResolvedProbeTarget, json: boolean): Record<string, string> {
  return { accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...authHeaders(target), ...target.headers };
}

/** The listing path of each API, below the base URL; '' when the base is refused, which the executor answers as refusedUrl. */
function modelsUrl(target: ResolvedProbeTarget): string {
  return endpointUrl(target.baseUrl, target.api === 'anthropic-messages' ? '/v1/models' : '/models') ?? '';
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_TOKENS_FIELD ? value : undefined;
}

function modelId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_MODEL_ID && !hasControlOrBidi(value) ? value : undefined;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** The models a listing names, bounded and typed; undefined when the body is no listing of `api`. */
export function parseModelListing(body: string, api: string): FetchedModel[] | undefined {
  const value = parseJson(body);
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const models: FetchedModel[] = [];
  const seen = new Set<string>();
  const add = (model: FetchedModel): void => {
    if (seen.has(model.id) || models.length >= USER_MODEL_BOUNDS.modelsPerProvider) return;
    seen.add(model.id);
    models.push(model);
  };
  if (api === 'google-generative-ai') {
    if (!Array.isArray(record['models'])) return undefined;
    for (const entry of record['models'] as unknown[]) {
      if (entry === null || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const name = modelId(item['name']);
      if (!name) continue;
      const contextWindow = positiveInt(item['inputTokenLimit']);
      const maxTokens = positiveInt(item['outputTokenLimit']);
      add({ id: name.replace(/^models\//, ''), ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) });
    }
    return models;
  }
  if (!Array.isArray(record['data'])) return undefined;
  for (const entry of record['data'] as unknown[]) {
    if (entry === null || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = modelId(item['id']);
    if (!id) continue;
    // vLLM's ModelCard; absent on other servers
    const contextWindow = positiveInt(item['max_model_len']);
    add({ id, ...(contextWindow ? { contextWindow } : {}) });
  }
  return models;
}

/** Ollama's `/api/show`: the architecture's context length and the capabilities it reports. */
export function parseOllamaShow(body: string): Pick<FetchedModel, 'contextWindow' | 'capabilities'> {
  const value = parseJson(body);
  if (value === null || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  const info = record['model_info'];
  let contextWindow: number | undefined;
  if (info !== null && typeof info === 'object') {
    const infoRecord = info as Record<string, unknown>;
    const architecture = infoRecord['general.architecture'];
    const keyed = typeof architecture === 'string' ? positiveInt(infoRecord[`${architecture}.context_length`]) : undefined;
    contextWindow = keyed ?? Object.entries(infoRecord).filter(([key]) => key.endsWith('.context_length')).map(([, v]) => positiveInt(v)).find((v) => v !== undefined);
  }
  const capabilities = record['capabilities'];
  const reported = Array.isArray(capabilities) ? capabilities.filter((c): c is string => typeof c === 'string') : undefined;
  return {
    ...(contextWindow ? { contextWindow } : {}),
    ...(reported ? { capabilities: { tools: reported.includes('tools'), vision: reported.includes('vision'), thinking: reported.includes('thinking') } } : {}),
  };
}

/** LM Studio's native listing: the loaded context length, else the model's maximum. */
export function parseLmStudioListing(body: string): Map<string, number> {
  const windows = new Map<string, number>();
  const value = parseJson(body);
  if (value === null || typeof value !== 'object') return windows;
  const data = (value as Record<string, unknown>)['data'];
  if (!Array.isArray(data)) return windows;
  for (const entry of data.slice(0, USER_MODEL_BOUNDS.modelsPerProvider)) {
    if (entry === null || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = modelId(item['id']);
    const window = positiveInt(item['loaded_context_length']) ?? positiveInt(item['max_context_length']);
    if (id && window) windows.set(id, window);
  }
  return windows;
}

/** A provider's own error text from a JSON or plain body, escaped and cut for a view. */
function serverErrorText(body: string): string | undefined {
  const value = parseJson(body);
  let text: unknown;
  if (value !== null && typeof value === 'object') {
    const error = (value as Record<string, unknown>)['error'];
    text = typeof error === 'string' ? error : error !== null && typeof error === 'object' ? (error as Record<string, unknown>)['message'] : (value as Record<string, unknown>)['message'];
  }
  const raw = typeof text === 'string' ? text : undefined;
  return raw === undefined || raw.trim() === '' ? undefined : escapeErrorText(raw.trim());
}

type Reachability =
  | { kind: 'listed'; models: FetchedModel[] }
  | { kind: 'outcome'; outcome: UserModelTestOutcome; reason: LocalizedText };

function unreachableText(hostPort: string, cause: LocalizedText): UserModelTestOutcome {
  return { kind: 'refused', hostPort, message: l('Can\'t reach {0}: {1}.', hostPort, cause) };
}

/** Why a connection failed, as a reason fragment. */
export function unreachableCauseText(cause: UnreachableCause): LocalizedText {
  switch (cause) {
    case 'refused':
      return l('connection refused');
    case 'notFound':
      return l('host not found');
    case 'tls':
      return l('certificate not trusted');
    case 'handshake':
      return l('the TLS handshake failed (does the server use http?)');
    case 'reset':
      return l('connection reset');
    case 'other':
      return l('connection failed');
  }
}

/** Why no answer came in time, as a reason fragment: none began within 10 s, or one began and did not end within 15 s. */
export function timedOutText(afterHeaders: boolean): LocalizedText {
  return afterHeaders ? l('no complete answer within 15 seconds') : l('no answer within 10 seconds');
}

/** A redirect, as a reason fragment; one on the same address names its path, since only the address's path can fix it. */
export function redirectText(outcome: Extract<EndpointOutcome, { kind: 'redirect' }>): LocalizedText {
  return outcome.path === undefined ? l('the server redirects to {0}', outcome.origin) : l('the server redirects to {0} on the same address', outcome.path);
}

/** What one listing call says about the endpoint, as one of Test connection's outcomes or the models it lists. */
function classify(outcome: EndpointOutcome, target: ResolvedProbeTarget): Reachability {
  const name = apiDisplayName(target.api);
  switch (outcome.kind) {
    case 'refusedUrl':
      return { kind: 'outcome', outcome: { kind: 'wrongApi', api: target.api, message: l('Enter an address that starts with http:// or https://.') }, reason: l('the address is not http or https') };
    case 'redirect':
      if (outcome.path !== undefined) {
        return {
          kind: 'outcome',
          outcome: { kind: 'wrongApi', api: target.api, message: l('The server redirects to {0} on the same address. Damocles doesn\'t follow redirects. Check the path of the base URL.', outcome.path) },
          reason: redirectText(outcome),
        };
      }
      return {
        kind: 'outcome',
        outcome: { kind: 'redirects', origin: outcome.origin, message: l('The server redirects to {0}. Damocles doesn\'t follow redirects. Use that address if you trust it.', outcome.origin) },
        reason: redirectText(outcome),
      };
    case 'timedOut': {
      const message = outcome.afterHeaders ? l('{0} did not finish its answer within 15 seconds.', outcome.hostPort) : l('No answer from {0} within 10 seconds.', outcome.hostPort);
      return { kind: 'outcome', outcome: { kind: 'timedOut', hostPort: outcome.hostPort, message }, reason: timedOutText(outcome.afterHeaders) };
    }
    case 'tooLarge':
      return { kind: 'outcome', outcome: unreachableText(outcome.hostPort, l('the answer is larger than 2 MiB')), reason: l('the answer is larger than 2 MiB') };
    case 'unreachable': {
      const cause = unreachableCauseText(outcome.cause);
      if (outcome.cause === 'refused') {
        return { kind: 'outcome', outcome: { kind: 'refused', hostPort: outcome.hostPort, message: l('Can\'t reach {0}: connection refused.', outcome.hostPort) }, reason: cause };
      }
      return { kind: 'outcome', outcome: unreachableText(outcome.hostPort, cause), reason: cause };
    }
    case 'response': {
      const { status } = outcome;
      if (status === 401 || status === 403) {
        return { kind: 'outcome', outcome: { kind: 'keyRejected', status, message: l('The server rejected the key ({0}).', status) }, reason: l('the server rejected the key ({0})', status) };
      }
      const wrongApi: Reachability = {
        kind: 'outcome',
        outcome: { kind: 'wrongApi', api: target.api, message: l('The server answered, but not with the {0} API.', name) },
        reason: l('the server answered, but not with the {0} API', name),
      };
      if (status === 400 || status === 404 || status === 405) return wrongApi;
      if (status < 200 || status >= 300) {
        const serverText = serverErrorText(outcome.body);
        const cause = serverText === undefined ? l('the server answered with status {0}', status) : l('the server answered with status {0}: {1}', status, serverText);
        const hostPort = URL.canParse(target.baseUrl) ? hostPortOf(new URL(target.baseUrl)) : target.baseUrl;
        return { kind: 'outcome', outcome: unreachableText(hostPort, cause), reason: cause };
      }
      const models = parseModelListing(outcome.body, target.api);
      return models === undefined ? wrongApi : { kind: 'listed', models };
    }
  }
}

async function listModels(target: ResolvedProbeTarget, limits: Partial<ExecutorLimits>, fetchImpl: typeof fetch | undefined): Promise<Reachability> {
  const outcome = await executeEndpointRequest({ url: modelsUrl(target), method: 'GET', headers: requestHeaders(target, false) }, limits, fetchImpl);
  return classify(outcome, target);
}

async function enrichOllama(target: ResolvedProbeTarget, models: FetchedModel[], limits: Partial<ExecutorLimits>, fetchImpl: typeof fetch | undefined): Promise<FetchedModel[]> {
  const url = endpointUrl(target.baseUrl, '/api/show', true);
  if (url === undefined) return models;
  const enriched = [...models];
  // one deadline for every /api/show, so a slow server bounds the whole fetch, not each of its calls
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), OLLAMA_SHOW_DEADLINE_MS);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < Math.min(models.length, OLLAMA_SHOW_LIMIT) && !deadline.signal.aborted) {
      const index = next++;
      const model = models[index]!;
      let outcome: EndpointOutcome;
      try {
        outcome = await executeEndpointRequest({ url, method: 'POST', headers: requestHeaders(target, true), body: JSON.stringify({ model: model.id }), signal: deadline.signal }, limits, fetchImpl);
      } catch (err) {
        if (deadline.signal.aborted) return;
        throw err;
      }
      if (outcome.kind === 'response' && outcome.status >= 200 && outcome.status < 300) enriched[index] = { ...model, ...parseOllamaShow(outcome.body) };
    }
  };
  try {
    await Promise.all(Array.from({ length: OLLAMA_SHOW_CONCURRENCY }, worker));
  } finally {
    clearTimeout(timer);
  }
  return enriched;
}

async function enrichLmStudio(target: ResolvedProbeTarget, models: FetchedModel[], limits: Partial<ExecutorLimits>, fetchImpl: typeof fetch | undefined): Promise<FetchedModel[]> {
  const url = endpointUrl(target.baseUrl, '/api/v0/models', true);
  if (url === undefined) return models;
  const outcome = await executeEndpointRequest({ url, method: 'GET', headers: requestHeaders(target, false) }, limits, fetchImpl);
  if (outcome.kind !== 'response' || outcome.status < 200 || outcome.status >= 300) return models;
  const windows = parseLmStudioListing(outcome.body);
  return models.map((model) => {
    const window = windows.get(model.id);
    return window === undefined ? model : { ...model, contextWindow: window };
  });
}

function fetchedMessage(count: number, capabilitiesReported: boolean): LocalizedText {
  if (count === 0) return l('The server lists no models. Type a model id below.');
  if (capabilitiesReported) return count === 1 ? l('The server lists 1 model. Tick it to add.') : l('The server lists {0} models. Tick the ones to add.', count);
  return count === 1
    ? l('The server lists 1 model. Tick it to add. It doesn\'t report what it can do.')
    : l('The server lists {0} models. Tick the ones to add. It doesn\'t report what each model can do.', count);
}

/**
 * Test connection or Fetch models against `target`, from this machine or, through `fetchImpl`, from the host the endpoint lives
 * on. Started only by a user's message from the settings view.
 * Every outcome's text is core's; the endpoint's own words reach it only escaped and cut to 200 characters.
 */
export async function probeEndpoint(
  action: UserModelProbeAction,
  target: ResolvedProbeTarget,
  limits: Partial<ExecutorLimits> = {},
  fetchImpl?: typeof fetch,
): Promise<UserModelProbeResult> {
  const listed = await listModels(target, limits, fetchImpl);
  if (action === 'test') {
    if (listed.kind === 'outcome') return { action, outcome: listed.outcome };
    const count = listed.models.length;
    const message = count === 1 ? l('Connected. The server lists 1 model.') : l('Connected. The server lists {0} models.', count);
    return { action, outcome: { kind: 'connected', modelCount: count, message } };
  }
  if (listed.kind === 'outcome') {
    const outcome: UserModelFetchOutcome = { kind: 'failed', message: l('Couldn\'t fetch models: {0}.', listed.reason) };
    return { action, outcome };
  }
  let models = listed.models;
  if (target.preset === 'ollama') models = await enrichOllama(target, models, limits, fetchImpl);
  else if (target.preset === 'lmstudio') models = await enrichLmStudio(target, models, limits, fetchImpl);
  const capabilitiesReported = models.some((model) => model.capabilities !== undefined);
  return { action, outcome: { kind: 'models', models, capabilitiesReported, message: fetchedMessage(models.length, capabilitiesReported) } };
}
