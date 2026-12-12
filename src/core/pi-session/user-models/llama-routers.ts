import type { LocalizedText } from '../../../shared/localized-text';
import type { ModelInfo } from '../../../shared/types/settings';
import type {
  HuggingFaceRepoView,
  HuggingFaceSearchView,
  LlamaDownloadView,
  LlamaModelState,
  LlamaRouterModelView,
  LlamaRouterState,
  RouterModelKind,
} from '../../../shared/user-models';
import { l, verbatim } from '../../l10n';
import { log } from '../../logger';
import {
  classifyRouterModels,
  downloadRouterModel,
  formatContext,
  formatCount,
  formatSize,
  huggingFaceDetails,
  isHuggingFaceRepo,
  isQuantizationName,
  listRouterModels,
  loadRouterModel,
  readRouterProps,
  routerHost,
  searchHuggingFace,
  unloadRouterModel,
  verifyRouterKey,
  type HuggingFaceCallOptions,
  type HuggingFaceDetails,
  type RouterCallOptions,
  type RouterFailure,
  type RouterModel,
  type RouterRequestOptions,
  type RouterResult,
  type RouterThinking,
} from './llama-router';

export type RouterModelState = NonNullable<ModelInfo['routerState']>;

/** What discovery learned about one chat model, which models.json takes (`UserModelsStore.setRouterModels`). */
export interface DiscoveredRouterModel {
  id: string;
  /** The name a new entry gets; an existing entry keeps its own. */
  name: string;
  /** The context the router reports now (running or set by its arguments), which replaces the entry's. */
  context?: number;
  /** The trained context, used only when the entry has none. */
  trainedContext?: number;
  image: boolean;
  /** The latest template read of the model in this process; unknown before its first. */
  thinking?: RouterThinking;
  /** Classified from the router's whole listing, so a preset not listed for chat still names its cache entries. */
  kind?: RouterModelKind;
}

export interface LlamaRoutersDeps<H> {
  /**
   * Writes the discovered models into models.json through Settings' write path, only while the provider's address is still
   * `serverUrl`; pi follows before it resolves.
   */
  syncModels: (providerId: string, models: DiscoveredRouterModel[], serverUrl: string) => Promise<void>;
  /** The router's per-model states for `availableModels`; undefined while unknown. */
  modelStates: (providerId: string, states: ReadonlyMap<string, RouterModelState> | undefined) => void;
  /** `summary(providerId)`, which the provider row's status shows, changed. */
  summaryChanged: (providerId: string) => void;
  /** `llamaRouterState` to the settings views that watch the router. */
  publish: (state: LlamaRouterState, hosts: readonly H[]) => void;
  /** The panels still open; a watcher of a closed one is dropped. */
  livePanels: () => ReadonlySet<string>;
  /** The settings views still attached; a page watcher keyed by one that detached is dropped. */
  liveViews?: () => ReadonlySet<object>;
  huggingFace: { baseUrl: string; token: () => Promise<string | undefined> };
  call?: RouterCallOptions;
  pollMs?: number;
  searchDeadlineMs?: number;
  now?: () => number;
}

export interface RouterConfig {
  providerId: string;
  serverUrl: string;
  /** The saved host the router lives on, whose engine runs every call to it (`fetchImpl`); absent: this machine. */
  hostId?: string;
  fetchImpl?: typeof fetch;
  /** The router's key as a chat request on it resolves it, read at each call to the router and never to Hugging Face. */
  apiKey?: () => Promise<string | undefined>;
  /** The names models.json gives the router's models, escaped as a view shows them (`escapeControlText`). */
  names: ReadonlyMap<string, string>;
}

type Watcher<H> =
  /** `attached`: keyed by an attached settings view, which `liveViews` lists while it lasts. */
  | { kind: 'page'; panelId: string; host: H; attached: boolean }
  | { kind: 'load'; panelId: string; modelId: string; until: number; sawLoading: boolean; polls: number };

interface Download {
  repo: string;
  file: string;
  spec: string;
  state: 'downloading' | 'done' | 'failed';
  bytes?: { done: number; total: number };
  rate?: number;
  last?: { done: number; at: number };
  reason?: LocalizedText;
  sawDownloading: boolean;
  polls: number;
}

interface Router<H> {
  config: RouterConfig;
  status: 'loading' | 'ready' | 'unreachable';
  error: LocalizedText | undefined;
  /** Unreachable because the listing answered 401 or 403. */
  keyRejected: boolean;
  actionError: LocalizedText | undefined;
  models: RouterModel[];
  /** Each listed model's kind, from the latest listing. */
  kinds: Map<string, RouterModelKind>;
  /** Loads the router refused, shown as failed until the model's next action or a state the router reports. */
  failures: Map<string, LocalizedText>;
  pendingUnloads: Set<string>;
  /**
   * Models whose unload ended on an instance the router lists as failed, by that instance's port: the router keeps listing the
   * exit of the process it killed until the next load, and that exit is the unload's, not a failure.
   */
  stopped: Map<string, number | undefined>;
  queuedLoad: { modelId: string; until: number } | undefined;
  downloads: Map<string, Download>;
  /** Specs whose download was cancelled, not adopted again while the router still lists them as downloading. */
  cancelled: Set<string>;
  search: HuggingFaceSearchView | undefined;
  details: Map<string, HuggingFaceDetails & { downloads: number }>;
  searchGeneration: number;
  /** Each model's latest template read, reported until a read of a later instance replaces it. */
  thinking: Map<string, RouterThinking>;
  /** The instance (`RouterModel.instance`) of each awake model whose template was asked for, read or not. */
  templatesAsked: Map<string, number | undefined>;
  synced: string | undefined;
  watchers: Map<object, Watcher<H>>;
  timer: NodeJS.Timeout | undefined;
  chain: Promise<unknown>;
  published: string | undefined;
  /** How many states were posted, so a request's answer is not posted twice. */
  publications: number;
  states: string | undefined;
  summary: string | undefined;
  disposed: boolean;
}

const POLL_MS = 500;
// a load from the picker stops watching after this, settled or not
const PICKER_LOAD_WATCH_MS = 15 * 60_000;
// polls a load may stay `unloaded` before it counts as not started
const LOAD_START_POLLS = 10;
// polls a download may stay unlisted before it counts as not started
const DOWNLOAD_START_POLLS = 20;
const UNLOAD_OTHERS_MS = 60_000;
const DETAILS_CONCURRENCY = 4;
const SEARCH_DEADLINE_MS = 30_000;
const MAX_DOWNLOADS = 32;

function kindsOf(catalog: readonly RouterModel[]): Map<string, RouterModelKind> {
  return new Map(classifyRouterModels(catalog).map((entry) => [entry.model.id, entry.kind]));
}

/**
 * The listing with the stopped instance of each `stopped` model read as unloaded; a mark goes once the model is listed another
 * way (loading, an instance on another port, or no longer failed) or not at all.
 */
function withoutStops(models: readonly RouterModel[], stopped: Map<string, number | undefined>): RouterModel[] {
  for (const id of stopped.keys()) {
    const model = models.find((candidate) => candidate.id === id);
    if (model?.status !== 'unloaded' || !model.failed || model.instance !== stopped.get(id)) stopped.delete(id);
  }
  return models.map((model) => {
    if (!stopped.has(model.id)) return model;
    const { exitCode: _exitCode, ...unloaded } = model;
    return { ...unloaded, failed: false };
  });
}

function awake(model: RouterModel): boolean {
  return model.status === 'loaded' || model.status === 'sleeping';
}

function stateOf(model: RouterModel, failure: LocalizedText | undefined): LlamaModelState {
  if (model.status === 'loaded' || model.status === 'sleeping' || model.status === 'loading') return model.status;
  return model.failed || failure !== undefined ? 'failed' : 'unloaded';
}

function failureReason(model: RouterModel, failure: LocalizedText | undefined): LocalizedText {
  if (model.failed) return model.exitCode !== undefined ? l('exited with code {0}', model.exitCode) : l('the model failed to load');
  return failure ?? l('the model failed to load');
}

function percent(ratio: number | undefined): number | undefined {
  return ratio === undefined ? undefined : Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

function stateText(state: LlamaModelState, model: RouterModel, failure: LocalizedText | undefined): LocalizedText {
  switch (state) {
    case 'unloaded':
      return l('Not loaded');
    case 'loading': {
      const progress = percent(model.loadRatio);
      return progress === undefined ? l('Loading…') : l('Loading… {0}%', progress);
    }
    case 'loaded':
      return l('Loaded');
    case 'sleeping':
      return l('Sleeping');
    case 'failed':
      return l('Failed: {0}', failureReason(model, failure));
  }
}

function modelMeta(model: RouterModel): LocalizedText {
  const context = model.runtimeContext ?? model.configuredContext ?? model.trainedContext;
  if (model.size !== undefined && context !== undefined) return l('{0} · {1} · {2} context', model.id, formatSize(model.size), formatContext(context));
  if (model.size !== undefined) return l('{0} · {1}', model.id, formatSize(model.size));
  if (context !== undefined) return l('{0} · {1} context', model.id, formatContext(context));
  return verbatim(model.id);
}

/** `a`, `a and b`, `a, b and c`. */
function nameList(names: readonly string[]): LocalizedText {
  let head = verbatim(names[0]!);
  if (names.length === 1) return head;
  for (const name of names.slice(1, -1)) head = l('{0}, {1}', head, name);
  return l('{0} and {1}', head, names[names.length - 1]!);
}

/** A model's name for the view: the one models.json gives it, else the repository and quantization without the owner. */
export function routerModelName(id: string): string {
  const repo = id.includes(':') ? id.slice(0, id.lastIndexOf(':')) : id;
  const base = repo.slice(repo.lastIndexOf('/') + 1).replace(/[-_.]gguf$/i, '');
  return base === '' ? id : base;
}

function downloadText(download: Download): LocalizedText {
  if (download.state === 'done') return l('Downloaded');
  if (download.state === 'failed') return l('Download failed: {0}', download.reason ?? l('the router stopped the download'));
  if (download.bytes === undefined) return l('Downloading…');
  const { done, total } = download.bytes;
  if (download.rate === undefined) return l('{0} of {1}', formatSize(done), formatSize(total));
  return l('{0} of {1} · {2}', formatSize(done), formatSize(total), l('{0}/s', formatSize(download.rate)));
}

/** `<repo>:<quantization>` of an id the router downloads from Hugging Face; undefined for a local model. */
function downloadSpecParts(id: string): { repo: string; file: string } | undefined {
  const colon = id.lastIndexOf(':');
  const repo = id.slice(0, colon);
  const file = id.slice(colon + 1);
  return colon > 0 && isHuggingFaceRepo(repo) && isQuantizationName(file) ? { repo, file } : undefined;
}

/**
 * Every llama.cpp router of this computer's models.json: its discovered state, the actions on it, its Hugging Face search and
 * downloads, and the one publisher of its `llamaRouterState`. A router is asked only from a user's message (D8): `refresh`,
 * `watch` and the actions; then polled with bounded calls while a settings page or a picker Load watches and something is in
 * flight. Nothing here starts on its own.
 */
export class LlamaRouters<H> {
  private readonly _deps: LlamaRoutersDeps<H>;
  private readonly _routers = new Map<string, Router<H>>();
  private readonly _pollMs: number;
  private readonly _searchDeadlineMs: number;
  private readonly _now: () => number;

  constructor(deps: LlamaRoutersDeps<H>) {
    this._deps = deps;
    this._pollMs = deps.pollMs ?? POLL_MS;
    this._searchDeadlineMs = deps.searchDeadlineMs ?? SEARCH_DEADLINE_MS;
    this._now = deps.now ?? Date.now;
  }

  /**
   * Follows models.json's routers: a new one starts unknown, a removed one stops, a moved one starts over with the pages that
   * watched it, which mount once and so would get no state from the new address otherwise. Calls no router.
   */
  configure(configs: readonly RouterConfig[]): void {
    const wanted = new Map(configs.map((config) => [config.providerId, config]));
    const pages = new Map<string, Map<object, Watcher<H>>>();
    for (const [id, router] of this._routers) {
      const next = wanted.get(id);
      if (next !== undefined && next.serverUrl === router.config.serverUrl && next.hostId === router.config.hostId) continue;
      pages.set(id, new Map([...router.watchers].filter(([, watcher]) => watcher.kind === 'page')));
      this._drop(id);
    }
    for (const config of configs) {
      const router = this._routers.get(config.providerId);
      if (router) {
        router.config = config;
        continue;
      }
      const fresh = this._fresh(config);
      fresh.watchers = pages.get(config.providerId) ?? fresh.watchers;
      this._routers.set(config.providerId, fresh);
    }
  }

  has(providerId: string): boolean {
    return this._routers.has(providerId);
  }

  /** The provider list row's facts: loaded count once discovered, `unreachable` or `keyRejected`, or undefined before the first answer. */
  summary(providerId: string): { loaded: number } | 'unreachable' | 'keyRejected' | undefined {
    const router = this._routers.get(providerId);
    if (!router || router.status === 'loading') return undefined;
    if (router.status === 'unreachable') return router.keyRejected ? 'keyRejected' : 'unreachable';
    return { loaded: router.models.filter((model) => model.status === 'loaded').length };
  }

  /** Discovery now, as a settings view opening asks it; answers once the router did. */
  refresh(providerId: string): Promise<void> {
    const router = this._routers.get(providerId);
    return router ? this._answer(router, () => this._discover(router, true)) : Promise.resolve();
  }

  /**
   * A settings page shows the router: discovery now, then polls while something is in flight. `attached`: `key` is the
   * attached settings view that shows it, whose watcher goes once the view detached.
   */
  watch(providerId: string, key: object, panelId: string, host: H, attached = false): Promise<void> {
    const router = this._routers.get(providerId);
    if (!router) return Promise.resolve();
    router.watchers.set(key, { kind: 'page', panelId, host, attached });
    return this._answer(router, () => this._discover(router, true));
  }

  /** The page under `key` left: of one router, or of every router when `providerId` is undefined. */
  unwatch(key: object, providerId?: string): void {
    for (const [id, router] of this._routers) {
      if (providerId !== undefined && id !== providerId) continue;
      if (router.watchers.get(key)?.kind === 'page') router.watchers.delete(key);
      if (!this._watched(router)) this._stopPolling(router);
    }
  }

  /**
   * Load; `unloadOthers` unloads every other model first, and loads nothing if any of them would not unload. `fromPicker`: the
   * load watches itself until it settles.
   */
  load(providerId: string, modelId: string, options: { unloadOthers?: boolean; fromPicker?: { panelId: string } } = {}): Promise<void> {
    const router = this._routers.get(providerId);
    if (!router) return Promise.resolve();
    return this._answer(router, async () => {
      if (router.status !== 'ready') await this._discover(router);
      if (!router.models.some((model) => model.id === modelId)) return;
      router.actionError = undefined;
      router.failures.delete(modelId);
      if (options.fromPicker) {
        router.watchers.set({}, { kind: 'load', panelId: options.fromPicker.panelId, modelId, until: this._now() + PICKER_LOAD_WATCH_MS, sawLoading: false, polls: 0 });
      }
      if (options.unloadOthers) {
        const others = router.models.filter((model) => model.id !== modelId && (model.status === 'loaded' || model.status === 'sleeping' || model.status === 'loading'));
        let kept = false;
        for (const other of others) {
          const unloaded = await unloadRouterModel(router.config.serverUrl, other.id, this._call(router));
          if (unloaded.ok) {
            router.pendingUnloads.add(other.id);
            continue;
          }
          kept = true;
          this._actionFailed(router, unloaded.failure, l('Couldn\'t unload {0}: {1}.', this._name(router, other.id), unloaded.failure.reason));
        }
        if (kept || router.disposed) {
          await this._discover(router);
          return;
        }
        if (router.pendingUnloads.size > 0) {
          router.queuedLoad = { modelId, until: this._now() + UNLOAD_OTHERS_MS };
          await this._discover(router);
          return;
        }
      }
      await this._startLoad(router, modelId);
      await this._discover(router);
    });
  }

  /** Unload, and Cancel while loading. */
  unload(providerId: string, modelId: string): Promise<void> {
    const router = this._routers.get(providerId);
    if (!router) return Promise.resolve();
    return this._answer(router, async () => {
      router.actionError = undefined;
      if (router.queuedLoad?.modelId === modelId) router.queuedLoad = undefined;
      const unloaded = await unloadRouterModel(router.config.serverUrl, modelId, this._call(router));
      if (unloaded.ok) {
        router.pendingUnloads.add(modelId);
        router.failures.delete(modelId);
      } else {
        this._actionFailed(router, unloaded.failure, l('Couldn\'t unload {0}: {1}.', this._name(router, modelId), unloaded.failure.reason));
      }
      await this._discover(router);
    });
  }

  /** Hugging Face search with this computer's ambient token, then each result's files and gated flag. */
  async search(providerId: string, query: string): Promise<void> {
    const router = this._routers.get(providerId);
    if (!router) return;
    const generation = ++router.searchGeneration;
    router.search = { query, status: 'searching' };
    this._publish(router);
    const token = await this._deps.huggingFace.token();
    const options: HuggingFaceCallOptions = { ...this._deps.call, baseUrl: this._deps.huggingFace.baseUrl, ...(token !== undefined ? { token } : {}) };
    const found = await searchHuggingFace(query, options);
    if (generation !== router.searchGeneration || router.disposed) return;
    if (!found.ok) {
      router.search = { query, status: 'failed', message: l('Couldn\'t search Hugging Face: {0}.', found.failure.reason) };
      this._publish(router, true);
      return;
    }
    const deadline = AbortSignal.timeout(this._searchDeadlineMs);
    const details: (HuggingFaceDetails | RouterFailure | undefined)[] = new Array(found.value.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < found.value.length && !deadline.aborted) {
        const index = next++;
        let answer: RouterResult<HuggingFaceDetails>;
        try {
          answer = await huggingFaceDetails(found.value[index]!.id, { ...options, signal: deadline });
        } catch (err) {
          if (deadline.aborted) return;
          throw err;
        }
        details[index] = answer.ok ? answer.value : answer.failure;
      }
    };
    await Promise.all(Array.from({ length: DETAILS_CONCURRENCY }, worker));
    if (generation !== router.searchGeneration || router.disposed) return;
    router.details.clear();
    const results: HuggingFaceRepoView[] = [];
    let firstFailure: RouterFailure | undefined;
    // the answer of a repository whose details the deadline cut off
    const late: RouterFailure = { kind: 'unreachable', reason: l('Hugging Face did not answer in time') };
    found.value.forEach((repo, index) => {
      const answer = details[index] ?? late;
      if ('kind' in answer) {
        firstFailure ??= answer;
        return;
      }
      if (answer.files.length === 0) return;
      router.details.set(answer.id, { ...answer, downloads: repo.downloads });
      results.push(this._repoView(router, answer, repo.downloads));
    });
    if (results.length === 0 && firstFailure !== undefined) {
      router.search = { query, status: 'failed', message: l('Couldn\'t search Hugging Face: {0}.', firstFailure.reason) };
    } else {
      const empty = found.value.length === 0 ? l('No repository matches "{0}".', query) : l('Repositories match "{0}", but none has a GGUF file the router can download.', query);
      router.search = { query, status: 'done', results, ...(results.length === 0 ? { empty } : {}) };
    }
    this._publish(router, true);
  }

  /** Download one quantization of a repository the search listed or a download names (Retry). */
  download(providerId: string, repo: string, file: string): Promise<void> {
    const router = this._routers.get(providerId);
    if (!router) return Promise.resolve();
    const listed = router.details.get(repo)?.files.some((entry) => entry.name === file) === true;
    const retried = router.downloads.get(repo)?.file === file;
    if (!listed && !retried) return this._answer(router, () => Promise.resolve());
    return this._answer(router, async () => {
      router.actionError = undefined;
      const spec = `${repo}:${file}`;
      const download: Download = { repo, file, spec, state: 'downloading', sawDownloading: false, polls: 0 };
      router.cancelled.delete(spec);
      router.downloads.delete(repo);
      router.downloads.set(repo, download);
      this._trimDownloads(router);
      const started = await downloadRouterModel(router.config.serverUrl, spec, this._call(router));
      if (!started.ok) {
        download.state = 'failed';
        download.reason = started.failure.reason;
      }
      await this._discover(router);
    });
  }

  /** The router has no cancel: pi's client unloads the downloading id, and so does this. */
  cancelDownload(providerId: string, repo: string): Promise<void> {
    const router = this._routers.get(providerId);
    const download = router?.downloads.get(repo);
    if (!router) return Promise.resolve();
    if (download?.state !== 'downloading') return this._answer(router, () => Promise.resolve());
    return this._answer(router, async () => {
      router.actionError = undefined;
      const stopped = await unloadRouterModel(router.config.serverUrl, download.spec, this._call(router));
      if (stopped.ok) {
        router.downloads.delete(repo);
        router.cancelled.add(download.spec);
      } else this._actionFailed(router, stopped.failure, l('Couldn\'t cancel the download of {0}: {1}.', repo, stopped.failure.reason));
      await this._discover(router);
    });
  }

  /** Whether a search or download names `repo`, so its access page may open. */
  knowsRepo(providerId: string, repo: string): boolean {
    const router = this._routers.get(providerId);
    return router !== undefined && (router.details.has(repo) || router.downloads.has(repo));
  }

  /** Stops every router and reports nothing: at teardown no runtime is left to take its states. */
  dispose(): void {
    for (const router of this._routers.values()) {
      router.disposed = true;
      this._stopPolling(router);
    }
    this._routers.clear();
  }

  /** The options of a call to the router: its key, and through its host's engine when it lives on a host. */
  private _call(router: Router<H>): RouterRequestOptions {
    const { fetchImpl, apiKey } = router.config;
    return { ...this._deps.call, ...(fetchImpl !== undefined ? { fetchImpl } : {}), ...(apiKey !== undefined ? { apiKey } : {}) };
  }

  private _fresh(config: RouterConfig): Router<H> {
    return {
      config,
      status: 'loading',
      error: undefined,
      keyRejected: false,
      actionError: undefined,
      models: [],
      kinds: new Map(),
      failures: new Map(),
      pendingUnloads: new Set(),
      stopped: new Map(),
      queuedLoad: undefined,
      downloads: new Map(),
      cancelled: new Set(),
      search: undefined,
      details: new Map(),
      searchGeneration: 0,
      thinking: new Map(),
      templatesAsked: new Map(),
      synced: undefined,
      watchers: new Map(),
      timer: undefined,
      chain: Promise.resolve(),
      published: undefined,
      publications: 0,
      states: undefined,
      summary: undefined,
      disposed: false,
    };
  }

  private _drop(providerId: string): void {
    const router = this._routers.get(providerId);
    if (!router) return;
    router.disposed = true;
    this._stopPolling(router);
    this._routers.delete(providerId);
    this._deps.modelStates(providerId, undefined);
  }

  /** One network step of a router at a time, so a poll and an action never interleave their reads of its state. */
  private _run(router: Router<H>, step: () => Promise<void>): Promise<void> {
    const run = router.chain.then(() => (router.disposed ? undefined : step()));
    router.chain = run.catch((err: unknown) => log('[LlamaRouter] a step of %s failed: %s', router.config.providerId, err instanceof Error ? err.message : String(err)));
    return run;
  }

  /** A user's request: its step, then the state to every watching page even when unchanged, since a page waits for that answer. */
  private _answer(router: Router<H>, step: () => Promise<void>): Promise<void> {
    return this._run(router, async () => {
      const before = router.publications;
      await step();
      if (router.publications === before) this._publish(router, true);
    });
  }

  private _name(router: Router<H>, modelId: string): string {
    return router.config.names.get(modelId) ?? routerModelName(modelId);
  }

  private _actionFailed(router: Router<H>, failure: RouterFailure, text: LocalizedText): void {
    if (failure.kind === 'unreachable') this._unreachable(router, failure);
    else router.actionError = text;
  }

  /** No listing: the router is out of reach, or it refused the key, worded as Test connection's key rejected outcome. */
  private _unreachable(router: Router<H>, failure: RouterFailure): void {
    router.status = 'unreachable';
    router.keyRejected = failure.kind === 'refused' && (failure.status === 401 || failure.status === 403);
    router.error = router.keyRejected && failure.kind === 'refused'
      ? l('The server rejected the key ({0}).', failure.status)
      : l('Can\'t reach the router at {0}: {1}.', router.config.serverUrl, failure.reason);
  }

  private async _startLoad(router: Router<H>, modelId: string): Promise<void> {
    router.stopped.delete(modelId);
    const loaded = await loadRouterModel(router.config.serverUrl, modelId, this._call(router));
    if (loaded.ok) return;
    if (loaded.failure.kind === 'unreachable') this._unreachable(router, loaded.failure);
    else router.failures.set(modelId, loaded.failure.reason);
  }

  /**
   * A dropped router's step stops at its next await, so nothing it learned from the old address reaches models.json or a page.
   * `checkKey`: the key is checked first (`verifyRouterKey`), as a user's discovery and a router not yet listed ask; a poll
   * does not.
   */
  private async _discover(router: Router<H>, checkKey = router.status !== 'ready'): Promise<void> {
    if (router.disposed) return;
    const checked = checkKey ? await verifyRouterKey(router.config.serverUrl, this._call(router)) : undefined;
    if (router.disposed) return;
    const listed = checked?.ok === false ? checked : await listRouterModels(router.config.serverUrl, this._call(router));
    if (router.disposed) return;
    if (!listed.ok) {
      this._unreachable(router, listed.failure);
      this._emit(router);
      return;
    }
    router.status = 'ready';
    router.error = undefined;
    router.keyRejected = false;
    const all = listed.value;
    router.kinds = kindsOf(all);
    const settledDownload = this._settleDownloads(router, all);
    const chats = all.filter((model) => model.status !== 'downloading' && model.chat);
    for (const id of router.pendingUnloads) {
      const model = chats.find((candidate) => candidate.id === id);
      if (model !== undefined && model.status !== 'unloaded') continue;
      router.pendingUnloads.delete(id);
      if (model?.failed) router.stopped.set(id, model.instance);
    }
    router.models = withoutStops(chats, router.stopped);
    for (const model of router.models) {
      if (model.status !== 'unloaded' || model.failed) router.failures.delete(model.id);
    }
    this._forgetTemplates(router);
    await this._readTemplates(router);
    if (router.disposed) return;
    if (router.queuedLoad !== undefined) {
      const queued = router.queuedLoad;
      if (router.pendingUnloads.size === 0) {
        router.queuedLoad = undefined;
        await this._startLoad(router, queued.modelId);
        return this._discover(router);
      }
      if (this._now() > queued.until) {
        router.queuedLoad = undefined;
        router.failures.set(queued.modelId, l('the other models did not unload'));
      }
    }
    this._dropGoneWatchers(router);
    this._settleLoadWatchers(router);
    await this._sync(router);
    if (settledDownload && !router.disposed) {
      // a finished download is listed once the router rescans its folders, as pi's client asks after one
      const rescanned = await listRouterModels(router.config.serverUrl, { ...this._call(router), reload: true });
      if (router.disposed) return;
      if (rescanned.ok) {
        router.kinds = kindsOf(rescanned.value);
        router.models = withoutStops(rescanned.value.filter((model) => model.status !== 'downloading' && model.chat), router.stopped);
      }
      await this._sync(router);
    }
    this._emit(router);
  }

  /** pi's `downloadAndWait` over polls: progress while listed as downloading, done once listed otherwise, failed once gone. */
  private _settleDownloads(router: Router<H>, all: readonly RouterModel[]): boolean {
    let settled = false;
    const tracked = new Set([...router.downloads.values()].map((download) => download.spec));
    const listed = new Set(all.flatMap((model) => (model.status === 'downloading' ? [model.id] : [])));
    for (const spec of router.cancelled) if (!listed.has(spec)) router.cancelled.delete(spec);
    // downloads are keyed by repository, so a second spec of one being followed is left to its own client
    for (const spec of listed) {
      if (tracked.has(spec) || router.cancelled.has(spec)) continue;
      const parts = downloadSpecParts(spec);
      if (parts === undefined || router.downloads.get(parts.repo)?.state === 'downloading') continue;
      router.downloads.set(parts.repo, { ...parts, spec, state: 'downloading', sawDownloading: true, polls: 0 });
    }
    this._trimDownloads(router);
    for (const download of router.downloads.values()) {
      if (download.state !== 'downloading') continue;
      download.polls++;
      const entry = all.find((model) => model.id === download.spec);
      if (entry?.status === 'downloading') {
        download.sawDownloading = true;
        if (entry.download) {
          const at = this._now();
          if (download.last !== undefined && at > download.last.at && entry.download.done >= download.last.done) {
            download.rate = (entry.download.done - download.last.done) / ((at - download.last.at) / 1000);
          }
          download.last = { done: entry.download.done, at };
          download.bytes = entry.download;
        }
      } else if (entry !== undefined && (download.sawDownloading || download.polls >= 2)) {
        download.state = 'done';
        settled = true;
      } else if (entry === undefined && download.sawDownloading) {
        download.state = 'failed';
        download.reason = l('the router stopped the download');
      } else if (entry === undefined && download.polls >= DOWNLOAD_START_POLLS) {
        download.state = 'failed';
        download.reason = l('the router did not start the download');
      }
    }
    return settled;
  }

  private _trimDownloads(router: Router<H>): void {
    for (const [repo, download] of router.downloads) {
      if (router.downloads.size <= MAX_DOWNLOADS) break;
      if (download.state !== 'downloading') router.downloads.delete(repo);
    }
  }

  /** Forgets that a model's template was asked for once the listing shows it neither loaded nor sleeping, or on another instance. */
  private _forgetTemplates(router: Router<H>): void {
    for (const [id, instance] of router.templatesAsked) {
      const model = router.models.find((candidate) => candidate.id === id);
      if (model === undefined || !awake(model) || model.instance !== instance) router.templatesAsked.delete(id);
    }
  }

  /**
   * How each loaded or sleeping model's chat template thinks, asked once per instance: at the first discovery that lists that
   * instance loaded or sleeping, as pi's provider reads every such model. A failed read keeps the latest one.
   */
  private async _readTemplates(router: Router<H>): Promise<void> {
    for (const model of router.models) {
      if (!awake(model) || router.templatesAsked.has(model.id)) continue;
      router.templatesAsked.set(model.id, model.instance);
      const props = await readRouterProps(router.config.serverUrl, model.id, this._call(router));
      if (router.disposed) return;
      if (props.ok) router.thinking.set(model.id, props.value.thinking);
      else log('[LlamaRouter] reading the template of a model of %s failed', router.config.providerId);
    }
  }

  /** Drops the watchers of a closed panel and the page watchers of a settings view that detached. */
  private _dropGoneWatchers(router: Router<H>): void {
    const panels = this._deps.livePanels();
    const views = this._deps.liveViews?.();
    for (const [key, watcher] of router.watchers) {
      const viewGone = watcher.kind === 'page' && watcher.attached && views !== undefined && !views.has(key);
      if (!panels.has(watcher.panelId) || viewGone) router.watchers.delete(key);
    }
  }

  private _settleLoadWatchers(router: Router<H>): void {
    const now = this._now();
    for (const [key, watcher] of router.watchers) {
      if (watcher.kind !== 'load') continue;
      watcher.polls++;
      const model = router.models.find((candidate) => candidate.id === watcher.modelId);
      const state = model === undefined ? undefined : stateOf(model, router.failures.get(model.id));
      if (state === 'loading') watcher.sawLoading = true;
      const settled = state === undefined || state === 'loaded' || state === 'sleeping' || state === 'failed'
        || (state === 'unloaded' && (watcher.sawLoading || watcher.polls > LOAD_START_POLLS));
      if (settled || now > watcher.until) router.watchers.delete(key);
    }
  }

  private async _sync(router: Router<H>): Promise<void> {
    if (router.disposed) return;
    const models: DiscoveredRouterModel[] = router.models.map((model) => {
      const context = model.runtimeContext ?? model.configuredContext;
      const thinking = router.thinking.get(model.id);
      const kind = router.kinds.get(model.id);
      return {
        id: model.id,
        name: routerModelName(model.id),
        ...(context !== undefined ? { context } : {}),
        ...(model.trainedContext !== undefined ? { trainedContext: model.trainedContext } : {}),
        image: model.image,
        ...(thinking !== undefined ? { thinking } : {}),
        ...(kind !== undefined ? { kind } : {}),
      };
    });
    const signature = JSON.stringify(models);
    if (signature === router.synced) return;
    try {
      await this._deps.syncModels(router.config.providerId, models, router.config.serverUrl);
      router.synced = signature;
    } catch (err) {
      log('[LlamaRouter] the models of %s were not written to models.json: %s', router.config.providerId, err instanceof Error ? err.message : String(err));
    }
  }

  private _inFlight(router: Router<H>): boolean {
    return router.models.some((model) => model.status === 'loading') || router.pendingUnloads.size > 0 || router.queuedLoad !== undefined
      || [...router.downloads.values()].some((download) => download.state === 'downloading')
      || [...router.watchers.values()].some((watcher) => watcher.kind === 'load');
  }

  private _watched(router: Router<H>): boolean {
    return router.watchers.size > 0;
  }

  private _stopPolling(router: Router<H>): void {
    if (router.timer) clearTimeout(router.timer);
    router.timer = undefined;
  }

  private _schedule(router: Router<H>): void {
    if (router.timer || router.disposed || router.status !== 'ready' || !this._watched(router) || !this._inFlight(router)) return;
    router.timer = setTimeout(() => {
      router.timer = undefined;
      if (!this._watched(router)) return;
      void this._run(router, () => this._discover(router));
    }, this._pollMs);
  }

  private _emit(router: Router<H>): void {
    if (router.disposed) return;
    const states = router.status === 'ready' ? this._modelStates(router) : undefined;
    const statesKey = states === undefined ? '' : JSON.stringify([...states]);
    if (statesKey !== router.states) {
      router.states = statesKey;
      this._deps.modelStates(router.config.providerId, states);
    }
    const summary = JSON.stringify(this.summary(router.config.providerId) ?? null);
    if (summary !== router.summary) {
      router.summary = summary;
      this._deps.summaryChanged(router.config.providerId);
    }
    this._publish(router);
    this._schedule(router);
  }

  private _modelStates(router: Router<H>): Map<string, RouterModelState> {
    const states = new Map<string, RouterModelState>();
    for (const model of router.models) {
      const failure = router.failures.get(model.id);
      const state = stateOf(model, failure);
      const progress = state === 'loading' ? percent(model.loadRatio) : undefined;
      states.set(model.id, {
        state,
        ...(progress !== undefined ? { progress } : {}),
        detail: stateText(state, model, failure),
        ...(state === 'sleeping' ? { tooltip: l('Wakes on the next message.') } : {}),
      });
    }
    return states;
  }

  /** `force`: also when unchanged, as the answer to a request. */
  private _publish(router: Router<H>, force = false): void {
    if (router.disposed) return;
    this._dropGoneWatchers(router);
    const hosts = [...new Set([...router.watchers.values()].flatMap((watcher) => (watcher.kind === 'page' ? [watcher.host] : [])))];
    if (hosts.length === 0) return;
    const state = this._view(router);
    const text = JSON.stringify(state);
    if (text === router.published && !force) return;
    router.published = text;
    router.publications++;
    this._deps.publish(state, hosts);
  }

  private _repoView(router: Router<H>, details: HuggingFaceDetails, downloads: number): HuggingFaceRepoView {
    const { host } = routerHost(router.config.serverUrl);
    const downloadsText = l('{0} downloads', formatCount(downloads));
    const files = details.files.map((file) => ({
      name: file.name,
      label: file.size === undefined ? verbatim(file.name) : l('{0} · {1}', file.name, formatSize(file.size)),
      meta: file.size === undefined ? downloadsText : l('{0} · {1}', formatSize(file.size), downloadsText),
    }));
    return {
      repo: details.id,
      meta: files[0]!.meta,
      files,
      ...(details.gated !== false
        ? {
            gated: {
              title: l('{0} is gated', details.id),
              body: l('Hugging Face lets only accounts that accepted its terms download it. The Hugging Face token on {0} must belong to such an account.', host),
            },
          }
        : {}),
    };
  }

  private _view(router: Router<H>): LlamaRouterState {
    const { host } = routerHost(router.config.serverUrl);
    const occupying = router.models.filter((model) => model.status === 'loaded' || model.status === 'sleeping' || model.status === 'loading');
    const models: LlamaRouterModelView[] = router.models.map((model) => {
      const failure = router.failures.get(model.id);
      const state = stateOf(model, failure);
      const progress = state === 'loading' ? percent(model.loadRatio) : undefined;
      const name = this._name(router, model.id);
      const others = occupying.filter((other) => other.id !== model.id).map((other) => this._name(router, other.id));
      return {
        id: model.id,
        value: `${router.config.providerId}/${model.id}`,
        name,
        meta: modelMeta(model),
        state,
        stateText: stateText(state, model, failure),
        ...(state === 'sleeping' ? { stateTooltip: l('Wakes on the next message.') } : {}),
        ...(progress !== undefined ? { progress } : {}),
        ...((state === 'unloaded' || state === 'failed') && others.length > 0
          ? {
              unloadFirst: {
                title: l('Unload other models first?'),
                body: others.length === 1
                  ? l('{0} is loaded. Loading {1} beside it may run out of memory.', nameList(others), name)
                  : l('{0} are loaded. Loading {1} beside them may run out of memory.', nameList(others), name),
              },
            }
          : {}),
      };
    });
    const loaded = router.models.filter((model) => model.status === 'loaded').length;
    const summary: LlamaRouterState['summary'] = router.status === 'loading' ? { text: l('Checking…'), tone: 'off' }
      : router.status === 'unreachable' ? { text: router.keyRejected ? l('Key rejected') : l('Not reachable'), tone: 'warn' }
        : loaded > 0 ? { text: l('{0} loaded', loaded), tone: 'ok' } : { text: l('No model loaded'), tone: 'off' };
    const downloads: LlamaDownloadView[] = [...router.downloads.values()].map((download) => {
      const progress = download.state === 'downloading' && download.bytes !== undefined ? Math.min(100, Math.round((download.bytes.done / download.bytes.total) * 100)) : undefined;
      return { repo: download.repo, file: download.file, state: download.state, ...(progress !== undefined ? { progress } : {}), text: downloadText(download) };
    });
    return {
      providerId: router.config.providerId,
      status: router.status,
      summary,
      ...(router.status === 'ready' ? { modelsMeta: l('{0} loaded of {1}', loaded, router.models.length) } : {}),
      ...(router.error !== undefined && router.status === 'unreachable' ? { error: router.error } : {}),
      ...(router.keyRejected && router.status === 'unreachable' ? { keyRejected: true as const } : {}),
      ...(router.actionError !== undefined ? { actionError: router.actionError } : {}),
      models,
      downloads,
      ...(router.search !== undefined ? { search: router.search } : {}),
      downloadNote: l('Files download to {0} with that computer\'s Hugging Face token.', host),
    };
  }
}
