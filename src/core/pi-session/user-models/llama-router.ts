// A llama.cpp router's management calls and Hugging Face's model search, ported from pi's llama extension (client.js,
// huggingface.js) onto the one endpoint executor, so a call can run through a host's engine (`fetchImpl`).
import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { LocalizedText } from '../../../shared/localized-text';
import { USER_MODEL_BOUNDS, type RouterModelKind } from '../../../shared/user-models';
import { l } from '../../l10n';
import { log } from '../../logger';
import { endpointUrl, escapeErrorText, executeEndpointRequest, hasControlOrBidi, type EndpointOutcome, type ExecutorLimits } from './endpoint-executor';
import { redirectText, timedOutText, unreachableCauseText } from './probe';

/** The management paths below the router's root that this module requests; `/models/sse` is left out: it never ends. */
export const ROUTER_PATHS = ['/models', '/props', '/models/load', '/models/unload'] as const;
type RouterPath = (typeof ROUTER_PATHS)[number];

/** The status values a router's `GET /models` reports; a failed load reads `unloaded` with `failed` set. */
export const ROUTER_STATUS_VALUES = ['unloaded', 'loading', 'loaded', 'sleeping', 'downloading'] as const;
export type RouterStatus = (typeof ROUTER_STATUS_VALUES)[number];

export const HUGGING_FACE_URL = 'https://huggingface.co';

/** The provider-level `compat` pi's llama.cpp provider gives every router model (provider.js `toPiModel`). */
export const ROUTER_CHAT_COMPAT: Readonly<Record<string, unknown>> = {
  supportsStore: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: 'max_tokens',
};

/** A Hugging Face repository id, `<owner>/<name>`, as the router downloads it and its access page is named. */
const HF_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
// a quantization as pi's huggingface.js reads it from a file name; pinned by llama-router-drift.test.ts
const QUANTIZATION = String.raw`(?:UD-)?(?:IQ\d(?:_[A-Z0-9]+)+|Q\d(?:_[A-Z0-9]+)+|BF16|F16|F32|MXFP\d(?:_[A-Z0-9]+)*)`;
export const QUANTIZATION_PATTERN: RegExp = new RegExp(String.raw`(?:^|[-_.])(${QUANTIZATION})$`, 'iu');
/** A name `QUANTIZATION_PATTERN` reads, upper-cased, and nothing else. */
const QUANTIZATION_NAME = new RegExp(`^${QUANTIZATION}$`, 'u');
const MAX_QUANTIZATION_CHARS = 32;
export const SHARD_SUFFIX_PATTERN: RegExp = /-\d{5}-of-\d{5}$/u;
const MAX_MODEL_ID = 256;
const MAX_ARGS = 64;
const MAX_EFFORT_LEVELS = 32;
// the router renders every preset option into the arguments, so `--port` can sit past MAX_ARGS
const MAX_INSTANCE_ARGS = 512;
const MAX_SEARCH_RESULTS = 10;
const MAX_FILES_PER_REPO = 32;
const MAX_TOKEN_CHARS = 4096;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

export interface RouterModel {
  id: string;
  status: RouterStatus;
  /** The router's `failed` flag on an `unloaded` model, with its process's exit code when reported. */
  failed: boolean;
  exitCode?: number;
  /** The port of the model's latest instance (its `--port` argument), which the router picks anew at each load. */
  instance?: number;
  /** 0 to 1 while loading, when the router reports stages. */
  loadRatio?: number;
  /** Bytes of a download in progress, summed over its files. */
  download?: { done: number; total: number };
  /** The model file's size in bytes. */
  size?: number;
  /** The context the loaded model runs with, else the one its arguments set, else the one it was trained for. */
  runtimeContext?: number;
  configuredContext?: number;
  trainedContext?: number;
  image: boolean;
  /** False for a decision-only model (llama.cpp 0.6), which cannot chat. */
  chat: boolean;
  /** Where the router found the model; absent when it reports no known source. */
  source?: RouterSource;
  /** A preset's `--hf-repo` and `--hf-repo-draft` values, which name the cache entries of its files. */
  presetRepos?: { model: string[]; draft: string[] };
}

const ROUTER_SOURCES = ['preset', 'models_dir', 'cache'] as const;
export type RouterSource = (typeof ROUTER_SOURCES)[number];

/** A listed model with its kind (pi's `LlamaCatalogEntry`). */
export interface RouterCatalogEntry {
  model: RouterModel;
  kind: RouterModelKind;
}

/** pi's thinking levels above `off`, minimal to max, spelled as llama.cpp's `reasoning_effort` values (provider.js `EFFORT_LEVELS`). */
export const ROUTER_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type RouterEffortLevel = (typeof ROUTER_EFFORT_LEVELS)[number];

/** The template kwargs of a model with effort levels, which pi resolves at each request (provider.js `EFFORT_KWARGS`). */
export const ROUTER_EFFORT_KWARGS = {
  enable_thinking: { $var: 'thinking.enabled' },
  reasoning_effort: { $var: 'thinking.effort' },
} as const;

/** How a router model thinks, read from its chat template as pi's `thinkingFromProps` reads it. */
export type RouterThinking =
  /** The template renders these effort levels; `none`: it renders "none" as a level too, which off then sends. */
  | { kind: 'levels'; levels: RouterEffortLevel[]; none: boolean }
  /** The template reads only `enable_thinking`. */
  | { kind: 'switch' }
  | { kind: 'none' };

export interface RouterProps {
  thinking: RouterThinking;
}

export type RouterFailure =
  /** No answer the router gave: refused, timed out, redirected, too large, or not a llama.cpp router. */
  | { kind: 'unreachable'; reason: LocalizedText }
  /** The router answered with an error status. */
  | { kind: 'refused'; status: number; reason: LocalizedText };

export type RouterResult<T> = { ok: true; value: T } | { ok: false; failure: RouterFailure };

export interface RouterCallOptions {
  signal?: AbortSignal;
  limits?: Partial<ExecutorLimits>;
  fetchImpl?: typeof fetch;
}

/** A call to the router itself, never to Hugging Face, which is the only kind that carries the router's key. */
export interface RouterRequestOptions extends RouterCallOptions {
  /**
   * The key `llama-server --api-key` checks, resolved at each call as a chat request resolves it; sent as `Authorization:
   * Bearer`, as pi's client sends it. Throws when a hand-written value cannot be resolved.
   */
  apiKey?: () => Promise<string | undefined>;
}

export interface HuggingFaceRepo {
  id: string;
  downloads: number;
}

export interface HuggingFaceDetails {
  id: string;
  gated: false | 'auto' | 'manual';
  /** Quantizations of the repository's GGUF files, the recommended Q4_K_M first, then by size. */
  files: { name: string; size?: number }[];
}

export interface HuggingFaceCallOptions extends RouterCallOptions {
  baseUrl: string;
  /** The ambient token; sent only to `baseUrl`. */
  token?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_COUNT ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function strings(value: unknown, max: number): string[] {
  return Array.isArray(value) ? value.slice(0, max).filter((item): item is string => typeof item === 'string') : [];
}

/** pi's `normalizeLlamaServerUrl`: the router's root, without a trailing `/` or `/v1`; undefined unless http or https. */
export function normalizeRouterUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/u, '').replace(/\/v1$/u, '') || '/';
  return url.toString().replace(/\/$/u, '');
}

/** pi's `llamaInferenceUrl`: the OpenAI-compatible chat URL pi's provider uses. */
export function routerChatUrl(serverUrl: string): string {
  return `${serverUrl}/v1`;
}

/** `<host>` and `<host:port>` of the router, as its texts name the machine and the address. */
export function routerHost(serverUrl: string): { host: string; hostPort: string } {
  const url = new URL(serverUrl);
  return { host: url.hostname, hostPort: url.port === '' ? url.hostname : `${url.hostname}:${url.port}` };
}

export function isHuggingFaceRepo(value: unknown): value is string {
  return typeof value === 'string' && HF_REPO.test(value);
}

export function isQuantizationName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_QUANTIZATION_CHARS && QUANTIZATION_NAME.test(value);
}

/** The reason fragment of an outcome that is no answer, worded as Test connection words it. */
function unreachableReason(outcome: Exclude<EndpointOutcome, { kind: 'response' }>): LocalizedText {
  switch (outcome.kind) {
    case 'refusedUrl':
      return l('the address is not http or https');
    case 'redirect':
      return redirectText(outcome);
    case 'timedOut':
      return timedOutText(outcome.afterHeaders);
    case 'tooLarge':
      return l('the answer is larger than 2 MiB');
    case 'unreachable':
      return unreachableCauseText(outcome.cause);
  }
}

/** The router's own error text, `{ error: { message } }` as pi's client reads it, escaped and cut. */
function routerErrorText(body: string): string | undefined {
  const value = parseJson(body);
  const error = isRecord(value) ? value['error'] : undefined;
  const message = isRecord(error) ? error['message'] : typeof error === 'string' ? error : undefined;
  return typeof message === 'string' && message.trim() !== '' ? escapeErrorText(message.trim()) : undefined;
}

function statusFailure(status: number, serverText: string | undefined): RouterFailure {
  if (status === 401 || status === 403) return { kind: 'refused', status, reason: l('the server rejected the key ({0})', status) };
  const reason = serverText === undefined ? l('the server answered with status {0}', status) : l('the server answered with status {0}: {1}', status, serverText);
  return { kind: 'refused', status, reason };
}

async function routerCall(serverUrl: string, routerPath: RouterPath, query: URLSearchParams | undefined, method: 'GET' | 'POST', body: unknown, options: RouterRequestOptions): Promise<RouterResult<string>> {
  const url = endpointUrl(serverUrl, query === undefined ? routerPath : `${routerPath}?${query}`);
  let key: string | undefined;
  try {
    key = url === undefined ? undefined : await options.apiKey?.();
  } catch (err) {
    // pi's error can quote the command or the value it failed on
    log('[LlamaRouter] the router\'s key could not be resolved: %s', err instanceof Error ? err.name : 'error');
    return { ok: false, failure: { kind: 'unreachable', reason: l('the key in models.json could not be resolved') } };
  }
  const outcome = await executeEndpointRequest({
    url: url ?? '',
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(key !== undefined && key !== '' ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  }, options.limits, options.fetchImpl);
  if (outcome.kind !== 'response') return { ok: false, failure: { kind: 'unreachable', reason: unreachableReason(outcome) } };
  if (outcome.status < 200 || outcome.status >= 300) return { ok: false, failure: statusFailure(outcome.status, routerErrorText(outcome.body)) };
  return { ok: true, value: outcome.body };
}

/**
 * pi's `parseLoadProgress`: the share of the load's stages done, from `{ stages, current | stage, value }`. pi reads it from its
 * SSE events; here it comes from the listing's `status.progress`, where llama.cpp's router reports the same shape.
 */
export function parseLoadRatio(progress: unknown): number | undefined {
  if (!isRecord(progress)) return undefined;
  const stage = typeof progress['current'] === 'string' ? progress['current'] : typeof progress['stage'] === 'string' ? progress['stage'] : undefined;
  const stages = strings(progress['stages'], MAX_ARGS);
  const value = typeof progress['value'] === 'number' && Number.isFinite(progress['value']) ? Math.max(0, Math.min(1, progress['value'])) : undefined;
  if (stage !== undefined && stages.length > 0) {
    const index = stages.indexOf(stage);
    if (index >= 0) return (index + (value ?? 0)) / stages.length;
  }
  return value;
}

/** pi's `parseDownloadProgress`: `{ <file>: { done, total } }`, possibly under `progress`, summed. */
export function parseDownloadBytes(data: unknown): { done: number; total: number } | undefined {
  if (!isRecord(data)) return undefined;
  const files = isRecord(data['progress']) ? data['progress'] : data;
  let done = 0;
  let total = 0;
  for (const entry of Object.values(files).slice(0, MAX_FILES_PER_REPO)) {
    if (!isRecord(entry)) continue;
    const entryDone = count(entry['done']);
    const entryTotal = count(entry['total']);
    if (entryDone === undefined || entryTotal === undefined) continue;
    done += entryDone;
    total += entryTotal;
  }
  return total > 0 ? { done: Math.min(done, total), total } : undefined;
}

/** The context a model's `--ctx-size`, `-c` or `-ctx` argument sets, as pi's provider reads it. */
function configuredContext(args: readonly string[]): number | undefined {
  for (let index = 0; index < args.length - 1; index++) {
    const flag = args[index];
    if (flag !== '--ctx-size' && flag !== '-c' && flag !== '-ctx') continue;
    const value = positiveInt(Number(args[index + 1]));
    if (value !== undefined) return value;
  }
  return undefined;
}

function instancePort(args: readonly string[]): number | undefined {
  const at = args.indexOf('--port');
  return at < 0 ? undefined : positiveInt(Number(args[at + 1]));
}

// the router renders each preset option under its long flag name (`--hf-repo`, `--hf-repo-draft`)
function flagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index++) if (args[index] === flag) values.push(args[index + 1]!);
  return values;
}

function parseRouterModel(raw: unknown): RouterModel | undefined {
  if (!isRecord(raw) || !isRecord(raw['status'])) return undefined;
  const id = raw['id'];
  const status = raw['status'];
  const value = status['value'];
  if (typeof id !== 'string' || id === '' || id.length > MAX_MODEL_ID || hasControlOrBidi(id)) return undefined;
  if (typeof value !== 'string' || !(ROUTER_STATUS_VALUES as readonly string[]).includes(value)) return undefined;
  const meta = isRecord(raw['meta']) ? raw['meta'] : {};
  const architecture = isRecord(raw['architecture']) ? raw['architecture'] : {};
  const outputs = strings(architecture['output_modalities'], 8);
  const exitCode = typeof status['exit_code'] === 'number' && Number.isSafeInteger(status['exit_code']) ? status['exit_code'] : undefined;
  const loadRatio = value === 'loading' ? parseLoadRatio(status['progress']) : undefined;
  const download = value === 'downloading' ? parseDownloadBytes(status['progress']) : undefined;
  const size = positiveInt(meta['size']);
  const runtimeContext = positiveInt(meta['n_ctx']);
  const configured = configuredContext(strings(status['args'], MAX_ARGS));
  const instanceArgs = strings(status['args'], MAX_INSTANCE_ARGS);
  const instance = instancePort(instanceArgs);
  // an unloaded model has no `meta`; the router reports its trained context as `context_length`
  const trainedContext = positiveInt(meta['n_ctx_train']) ?? positiveInt(raw['context_length']);
  const source = ROUTER_SOURCES.find((known) => known === raw['source']);
  return {
    id,
    status: value as RouterStatus,
    failed: status['failed'] === true,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(instance !== undefined ? { instance } : {}),
    ...(loadRatio !== undefined ? { loadRatio } : {}),
    ...(download !== undefined ? { download } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(runtimeContext !== undefined ? { runtimeContext } : {}),
    ...(configured !== undefined ? { configuredContext: configured } : {}),
    ...(trainedContext !== undefined ? { trainedContext } : {}),
    image: strings(architecture['input_modalities'], 8).includes('image'),
    chat: !outputs.includes('decisions') || outputs.includes('text'),
    ...(source !== undefined ? { source } : {}),
    ...(source === 'preset' ? { presetRepos: { model: flagValues(instanceArgs, '--hf-repo'), draft: flagValues(instanceArgs, '--hf-repo-draft') } } : {}),
  };
}

interface PresetRepo {
  preset: string;
  /** Lowercase `owner/name` or `owner/name:tag`, as the preset names it. */
  repo: string;
}

function presetRepos(catalog: readonly RouterModel[], which: 'model' | 'draft'): PresetRepo[] {
  return catalog.flatMap((model) => (model.presetRepos?.[which] ?? []).map((repo) => ({ preset: model.id, repo: repo.toLowerCase() })));
}

// Cache ids are `owner/name:tag`. A preset naming no tag lets llama.cpp pick the quantization, so every cached tag of that
// repository counts.
function cacheEntryOf(id: string, repo: string): boolean {
  const lower = id.toLowerCase();
  return repo.includes(':') ? lower === repo : lower.startsWith(`${repo}:`);
}

function kindOf(model: RouterModel, repos: readonly PresetRepo[], drafts: readonly PresetRepo[]): RouterModelKind {
  switch (model.source) {
    case 'preset':
      return { type: 'preset' };
    case 'models_dir':
      return { type: 'models-dir' };
    case 'cache': {
      const repo = repos.find((entry) => cacheEntryOf(model.id, entry.repo));
      if (repo) return { type: 'preset-repo', preset: repo.preset };
      const draft = drafts.find((entry) => cacheEntryOf(model.id, entry.repo));
      return draft ? { type: 'preset-draft', preset: draft.preset } : { type: 'cache' };
    }
    default:
      return { type: 'unknown' };
  }
}

/** pi's `classifyLlamaModels`: each listed model with its kind, in listing order. */
export function classifyRouterModels(catalog: readonly RouterModel[]): RouterCatalogEntry[] {
  const repos = presetRepos(catalog, 'model');
  const drafts = presetRepos(catalog, 'draft');
  return catalog.map((model) => ({ model, kind: kindOf(model, repos, drafts) }));
}

/** A router's `GET /models` body as typed, bounded models; undefined when it is no router catalog (pi: "not running in router mode"). */
export function parseRouterModels(body: string): RouterModel[] | undefined {
  const value = parseJson(body);
  if (!isRecord(value) || !Array.isArray(value['data'])) return undefined;
  const models: RouterModel[] = [];
  const seen = new Set<string>();
  for (const entry of value['data'] as unknown[]) {
    const model = parseRouterModel(entry);
    if (model === undefined) {
      // pi refuses a catalog with any entry lacking an id and a status value: such a server is not a router
      if (!isRecord(entry) || typeof entry['id'] !== 'string' || !isRecord(entry['status']) || typeof entry['status']['value'] !== 'string') return undefined;
      continue;
    }
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
    if (models.length >= USER_MODEL_BOUNDS.modelsPerProvider) break;
  }
  return models;
}

/** `GET /models`; `reload` asks the router to rescan its model folders first. */
export async function listRouterModels(serverUrl: string, options: RouterRequestOptions & { reload?: boolean } = {}): Promise<RouterResult<RouterModel[]>> {
  const answer = await routerCall(serverUrl, '/models', options.reload ? new URLSearchParams({ reload: '1' }) : undefined, 'GET', undefined, options);
  if (!answer.ok) return answer;
  const models = parseRouterModels(answer.value);
  return models === undefined ? { ok: false, failure: { kind: 'unreachable', reason: l('the server is not a llama.cpp router') } } : { ok: true, value: models };
}

/**
 * Whether the router takes the key: `GET /props` without a model, the router's own settings, which loads nothing and which every
 * llama.cpp router build checks the key on, where builds before its pull request 26347 answer `/models` without one. Fails only
 * on no answer or a refused key (401, 403); any other answer leaves telling a router apart to the listing.
 */
export async function verifyRouterKey(serverUrl: string, options: RouterRequestOptions = {}): Promise<RouterResult<void>> {
  const answer = await routerCall(serverUrl, '/props', undefined, 'GET', undefined, options);
  if (answer.ok || (answer.failure.kind === 'refused' && answer.failure.status !== 401 && answer.failure.status !== 403)) return { ok: true, value: undefined };
  return answer;
}

/**
 * pi's `thinkingFromProps`: the effort levels a template renders, else its `enable_thinking` switch; llama.cpp reports no
 * capability for the switch, so the template text is searched.
 */
export function routerThinkingOf(template: string | undefined, levels: readonly string[]): RouterThinking {
  const offered = ROUTER_EFFORT_LEVELS.filter((level) => levels.includes(level));
  if (offered.length > 0) return { kind: 'levels', levels: offered, none: levels.includes('none') };
  return template?.includes('enable_thinking') ? { kind: 'switch' } : { kind: 'none' };
}

/** `GET /props?model=` without autoload, which would load the model; a sleeping model answers from its cached props and stays asleep. */
export async function readRouterProps(serverUrl: string, modelId: string, options: RouterRequestOptions = {}): Promise<RouterResult<RouterProps>> {
  const query = new URLSearchParams({ model: modelId, autoload: 'false' });
  const answer = await routerCall(serverUrl, '/props', query, 'GET', undefined, options);
  if (!answer.ok) return answer;
  const value = parseJson(answer.value);
  const template = isRecord(value) ? value['chat_template'] : undefined;
  const caps = isRecord(value) ? value['chat_template_caps'] : undefined;
  const levels = strings(isRecord(caps) ? caps['reasoning_effort_levels'] : undefined, MAX_EFFORT_LEVELS);
  return { ok: true, value: { thinking: routerThinkingOf(typeof template === 'string' ? template : undefined, levels) } };
}

export async function loadRouterModel(serverUrl: string, modelId: string, options: RouterRequestOptions = {}): Promise<RouterResult<void>> {
  const answer = await routerCall(serverUrl, '/models/load', undefined, 'POST', { model: modelId }, options);
  return answer.ok ? { ok: true, value: undefined } : answer;
}

/** Unloads a model; on a model the router is downloading, this is how pi's client cancels the download. */
export async function unloadRouterModel(serverUrl: string, modelId: string, options: RouterRequestOptions = {}): Promise<RouterResult<void>> {
  const answer = await routerCall(serverUrl, '/models/unload', undefined, 'POST', { model: modelId }, options);
  return answer.ok ? { ok: true, value: undefined } : answer;
}

/** `POST /models {model: '<repo>:<quantization>'}`: the router downloads the file from Hugging Face with its own token. */
export async function downloadRouterModel(serverUrl: string, spec: string, options: RouterRequestOptions = {}): Promise<RouterResult<void>> {
  const answer = await routerCall(serverUrl, '/models', undefined, 'POST', { model: spec }, options);
  return answer.ok ? { ok: true, value: undefined } : answer;
}

async function readToken(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // an absent file is the common case; anything else is logged by name only, never with content
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log('[LlamaRouter] the Hugging Face token file %s could not be read: %s', path.basename(file), code ?? 'error');
    return undefined;
  }
  const token = text.trim();
  return token !== '' && token.length <= MAX_TOKEN_CHARS && !hasControlOrBidi(token) ? token : undefined;
}

/**
 * pi's `findHuggingFaceToken`: HF_TOKEN, then the files HF_TOKEN_PATH, HF_HOME/token, XDG_CACHE_HOME/huggingface/token and
 * ~/.cache/huggingface/token. The token is sent only to Hugging Face; it is never stored, logged or posted to a view.
 */
export async function findHuggingFaceToken(env: Readonly<Record<string, string | undefined>>, home: string): Promise<string | undefined> {
  const fromEnvironment = env['HF_TOKEN']?.trim();
  if (fromEnvironment) return fromEnvironment;
  const files = [
    env['HF_TOKEN_PATH'],
    env['HF_HOME'] ? path.join(env['HF_HOME'], 'token') : undefined,
    env['XDG_CACHE_HOME'] ? path.join(env['XDG_CACHE_HOME'], 'huggingface', 'token') : undefined,
    path.join(home, '.cache', 'huggingface', 'token'),
  ].filter((file): file is string => file !== undefined && file !== '');
  for (const file of new Set(files)) {
    const token = await readToken(file);
    if (token !== undefined) return token;
  }
  return undefined;
}

async function huggingFaceCall(fixedPath: string, options: HuggingFaceCallOptions): Promise<RouterResult<unknown>> {
  const outcome = await executeEndpointRequest({
    url: endpointUrl(options.baseUrl, fixedPath) ?? '',
    method: 'GET',
    headers: { accept: 'application/json', ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}) },
    ...(options.signal ? { signal: options.signal } : {}),
  }, options.limits, options.fetchImpl);
  if (outcome.kind !== 'response') return { ok: false, failure: { kind: 'unreachable', reason: unreachableReason(outcome) } };
  if (outcome.status === 429) return { ok: false, failure: { kind: 'refused', status: 429, reason: l('Hugging Face limits how often it is searched; try again in a minute') } };
  const value = parseJson(outcome.body);
  if (outcome.status < 200 || outcome.status >= 300) {
    const error = isRecord(value) && typeof value['error'] === 'string' && value['error'].trim() !== '' ? escapeErrorText(value['error'].trim()) : undefined;
    return { ok: false, failure: statusFailure(outcome.status, error) };
  }
  return { ok: true, value };
}

/** pi's `HuggingFaceClient.search`: GGUF repositories matching `query`, most downloaded first. */
export async function searchHuggingFace(query: string, options: HuggingFaceCallOptions): Promise<RouterResult<HuggingFaceRepo[]>> {
  const params = new URLSearchParams({ search: query, filter: 'gguf', sort: 'downloads', direction: '-1', limit: String(MAX_SEARCH_RESULTS) });
  const answer = await huggingFaceCall(`/api/models?${params}`, options);
  if (!answer.ok) return answer;
  if (!Array.isArray(answer.value)) return { ok: false, failure: { kind: 'unreachable', reason: l('Hugging Face answered with something other than search results') } };
  const repos: HuggingFaceRepo[] = [];
  for (const entry of answer.value.slice(0, MAX_SEARCH_RESULTS)) {
    if (!isRecord(entry) || !isHuggingFaceRepo(entry['id'])) continue;
    repos.push({ id: entry['id'], downloads: count(entry['downloads']) ?? 0 });
  }
  return { ok: true, value: repos };
}

/** pi's `HuggingFaceClient.details` (`?blobs=true` for sizes): the gated flag and one entry per quantization. */
export async function huggingFaceDetails(repo: string, options: HuggingFaceCallOptions): Promise<RouterResult<HuggingFaceDetails>> {
  const answer = await huggingFaceCall(`/api/models/${repo.split('/').map(encodeURIComponent).join('/')}?blobs=true`, options);
  if (!answer.ok) return answer;
  if (!isRecord(answer.value)) return { ok: false, failure: { kind: 'unreachable', reason: l('Hugging Face answered with something other than model details') } };
  const model = answer.value;
  const sizes = new Map<string, { total: number; complete: boolean }>();
  for (const sibling of Array.isArray(model['siblings']) ? model['siblings'] : []) {
    if (!isRecord(sibling) || typeof sibling['rfilename'] !== 'string' || !sibling['rfilename'].toLowerCase().endsWith('.gguf')) continue;
    const fileName = sibling['rfilename'].split('/').at(-1)!;
    if (fileName.toLowerCase().startsWith('mmproj')) continue;
    const stem = fileName.slice(0, -5).replace(SHARD_SUFFIX_PATTERN, '');
    const quantization = stem.match(QUANTIZATION_PATTERN)?.[1]?.toUpperCase();
    if (quantization === undefined || !isQuantizationName(quantization)) continue;
    if (!sizes.has(quantization) && sizes.size >= MAX_FILES_PER_REPO) continue;
    const current = sizes.get(quantization) ?? { total: 0, complete: true };
    const size = count(sibling['size']);
    if (size !== undefined) current.total += size;
    else current.complete = false;
    sizes.set(quantization, current);
  }
  const files = [...sizes]
    .map(([name, size]) => ({ name, ...(size.complete ? { size: size.total } : {}) }))
    .sort((left, right) => {
      if (left.name === 'Q4_K_M') return -1;
      if (right.name === 'Q4_K_M') return 1;
      return (left.size ?? Number.MAX_SAFE_INTEGER) - (right.size ?? Number.MAX_SAFE_INTEGER) || left.name.localeCompare(right.name);
    });
  const gated = model['gated'] === 'auto' || model['gated'] === 'manual' ? model['gated'] : false;
  return { ok: true, value: { id: isHuggingFaceRepo(model['id']) ? model['id'] : repo, gated, files } };
}

/** A byte count as the design writes it, `512 MB`, `4.9 GB`, each unit taking over where the smaller one would round up to it. */
export function formatSize(bytes: number): LocalizedText {
  const gib = Math.round((bytes / 1024 ** 3) * 10) / 10;
  if (gib >= 1) return l('{0} GB', { number: gib });
  const mib = Math.round(bytes / 1024 ** 2);
  if (mib >= 1) return l('{0} MB', { number: mib });
  return l('{0} KB', { number: bytes <= 0 ? 0 : Math.max(1, Math.round(bytes / 1024)) });
}

/** A download count as the design writes it: `640`, `96K`, `1.2M`. */
export function formatCount(value: number): LocalizedText {
  if (Math.round(value / 1_000) >= 1_000) return l('{0}M', { number: Math.round(value / 100_000) / 10 });
  if (Math.round(value) >= 1_000) return l('{0}K', { number: Math.round(value / 1_000) });
  return l('{0}', { number: Math.round(value) });
}

/** A context size in tokens as the design writes it: `32K`. */
export function formatContext(tokens: number): LocalizedText {
  return tokens >= 1024 ? l('{0}K', { number: Math.round(tokens / 1024) }) : l('{0}', { number: tokens });
}
