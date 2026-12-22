import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import { applyEdits, modify, parse as parseJsonc, type FormattingOptions } from 'jsonc-parser/lib/esm/main.js';
import type { Disposable } from '../../../platform/disposable';
import type { FileWatcherFactory } from '../../../platform/file-watcher';
import type { LocalizedText } from '../../../shared/localized-text';
import {
  isEndpointPreset,
  type BuiltinModelOverride,
  type BuiltinModelsChange,
  type EndpointLocation,
  type EndpointPreset,
  type RouterModelKind,
  type ToolCallingReport,
  type UserModelDefinitionModel,
  type UserModelFieldError,
  type UserModelProviderDraft,
  type UserModelsFileError,
  type UserModelsTextProblem,
} from '../../../shared/user-models';
import { stripBom } from '../../config/bom';
import { writeJsonConfig, type JsonConfigWriteOptions } from '../../config/json-config-write';
import { agentConfigBases, configLinkPolicy, isWithin, noticeRefusedConfigRead, userConfigBase, type ConfigNotices } from '../../config/local-config-path';
import { l } from '../../l10n';
import { log } from '../../logger';
import { piModelsAppliedPathIn, piModelsAppliedRemotePathIn, piModelsPathIn, piModelsSidecarPathIn } from '../session-store/session-file-path';
import {
  EMPTY_MODELS_CONFIG,
  fieldOfFileError,
  loadModelsSchema,
  modelsTextProblems,
  snapshotTextOf,
  validateModelsText,
  validateProviderDraft,
  type DraftContext,
  type ModelsJson,
  type ModelsRules,
  type SchemaCheck,
} from './validate';
import type { ImportedProvider } from './import-export';
import { withInferredApis, withoutInferredApis, type CatalogModels } from './inferred-api';
import { normalizeRouterUrl, ROUTER_EFFORT_KWARGS, ROUTER_EFFORT_LEVELS, type RouterThinking } from './llama-router';
import type { DiscoveredRouterModel } from './llama-routers';

/** `unknown`: a location kind this version cannot read, which is never run as Direct. */
export type SidecarLocation = EndpointLocation | { kind: 'unknown' };

export interface SidecarEntry {
  location: SidecarLocation;
  baseUrlAtWrite: string;
  preset: EndpointPreset;
  router?: 'llama.cpp';
  secretHeaderNames: string[];
  keyless: boolean;
  toolCalling: Record<string, ToolCallingReport>;
  /** A llama.cpp router's model kinds by model id, as its latest discovery classified them. */
  routerKinds?: Record<string, RouterModelKind>;
  /** The stored kinds this version cannot read, as the file holds them, which a discovery keeps (`routerKindsToWrite`). */
  routerKindsUnread?: Record<string, unknown>;
}

export interface UserModelsSidecar {
  providers: Record<string, SidecarEntry>;
  shown: Record<string, string[]>;
  /** The gateway address Settings wrote under a built-in provider id; a snapshot baseUrl that differs is hand-written. */
  routes: Record<string, { baseUrl: string }>;
}

/** What pi runs and what Settings shows: the snapshot's config, the current file's error, and the sidecar as read with it. */
export interface UserModelsApplied {
  /** models.json as the snapshot holds it, without the APIs `withInferredApis` adds for pi: what Settings shows and saves back, exports and relays. */
  config: ModelsJson;
  /** undefined: models.damocles.json could not be read and no earlier read exists, so every reader fails closed. */
  sidecar: UserModelsSidecar | undefined;
  /** The current models.json's error; the snapshot then holds the last valid version. */
  fileError?: UserModelsFileError;
  /** Damocles' rule errors of the current file, per provider. */
  providerErrors: ReadonlyMap<string, LocalizedText>;
  /** Providers whose sidecar entry no longer matches the file (baseUrl ≠ baseUrlAtWrite); they read as pi-native. */
  stale: string[];
  /** Whether this run rewrote the snapshot. */
  changed: boolean;
  /** A remote engine's: the addresses its snapshot dropped, from the version it holds; served only to the host's own credential. */
  builtinAddresses?: BuiltinAddresses;
}

/** The addresses models.json writes under built-in provider ids: provider-level, and model-level by model id. */
export type BuiltinAddresses = Record<string, { baseUrl?: string; models: Record<string, string> }>;

export interface UserModelsStoreDeps {
  agentDir: string;
  /** The package root pi ships under, where its models schema lies. */
  resourceRoot: string;
  /** Every chat API pi registers. */
  chatApis: () => readonly string[];
  /** Absent: no API is inferred for an extra model that names none (`withInferredApis`). */
  catalogModels?: CatalogModels;
  notifications?: ConfigNotices;
  /** Built-in and extension provider ids, whose models.json entries Settings writes only through `changeBuiltin`. */
  reservedIds?: () => ReadonlySet<string>;
  /** pi's link policy for the agent dir's files, which Damocles' reads of them follow; by default judged from home and the agent dir's scope root. */
  linkPolicy?: (file: string) => boolean;
  /**
   * A remote engine's: its snapshot drops the addresses under these built-in provider ids, since one models.json route there would
   * carry every device's brokered credential (a device's own route reaches its turns through `pinnedBuiltinRoute`), and is a file of its own
   * (`piModelsAppliedRemotePathIn`), since this computer's core may share the agent folder and keeps its route.
   */
  remoteEngine?: { builtinIds: () => ReadonlySet<string> };
  /**
   * Makes a file readable by the user alone (`makeOwnerOnly`): the snapshots and the sidecar already on disk at the first apply,
   * and each new one before it replaces the old. Absent: their mode alone is set.
   */
  ownerOnly?: (file: string) => Promise<void>;
}

/** `config` without the provider- and model-level `baseUrl` of the entries under `ids`; an entry left empty goes, as pi refuses one. */
function withoutAddresses(config: ModelsJson, ids: ReadonlySet<string>): ModelsJson {
  const providers: ModelsJson['providers'] = {};
  for (const [id, provider] of Object.entries(config.providers)) {
    if (!ids.has(id) || !isRecord(provider)) {
      providers[id] = provider;
      continue;
    }
    const { baseUrl: _baseUrl, ...rest } = provider;
    if (Array.isArray(rest['models'])) {
      rest['models'] = rest['models'].map((model: unknown) => {
        if (!isRecord(model)) return model;
        const { baseUrl: _modelBaseUrl, ...kept } = model;
        return kept;
      });
    }
    if (Object.keys(rest).length > 0) providers[id] = rest;
  }
  return { ...config, providers };
}

/** The addresses `withoutAddresses` drops from `config` under `ids`. */
function builtinAddressesOf(config: ModelsJson, ids: ReadonlySet<string>): BuiltinAddresses {
  const addresses = bareRecord<BuiltinAddresses[string]>();
  for (const [id, provider] of Object.entries(config.providers)) {
    if (!ids.has(id) || !isRecord(provider)) continue;
    const models = bareRecord<string>();
    for (const model of Array.isArray(provider['models']) ? (provider['models'] as unknown[]) : []) {
      if (isRecord(model) && typeof model['id'] === 'string' && typeof model['baseUrl'] === 'string') models[model['id']] = model['baseUrl'];
    }
    const baseUrl = typeof provider['baseUrl'] === 'string' ? provider['baseUrl'] : undefined;
    if (baseUrl !== undefined || Object.keys(models).length > 0) addresses[id] = { ...(baseUrl !== undefined ? { baseUrl } : {}), models };
  }
  return addresses;
}

/** A save refused before it landed, with the form fields to show. */
export class UserModelSaveRefused extends Error {
  readonly errors: UserModelFieldError[];

  constructor(errors: UserModelFieldError[]) {
    super('user model save refused');
    this.name = 'UserModelSaveRefused';
    this.errors = errors;
  }
}

const EMPTY_FILE_TEXT = '{\n  "providers": {}\n}\n';
const WATCH_DEBOUNCE_MS = 300;

/** `record[key]` only when the record holds it itself: a provider id may be `toString` or `__proto__`. */
export function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** A record with no prototype, so any key, `__proto__` included, is an own entry. */
function bareRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function emptySidecar(): UserModelsSidecar {
  return { providers: bareRecord(), shown: bareRecord(), routes: bareRecord() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A header value as pi reads it literally: pi resolves models.json header values, running a leading `!` as a command and reading
 * `$NAME` from the environment, and documents `$$` and `$!` as their escapes.
 */
export function escapeConfigValue(value: string): string {
  const doubled = value.replaceAll('$', '$$$$');
  return doubled.startsWith('!') ? `$${doubled}` : doubled;
}

/** The text `escapeConfigValue` escaped, as the form shows it; any other `$` stays as written. */
export function unescapeConfigValue(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const next = value[i + 1];
    if (value[i] === '$' && (next === '$' || next === '!')) {
      out += next;
      i++;
    } else {
      out += value[i];
    }
  }
  return out;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * The environment variables and the command a config value makes pi read or run, by pi's own parse
 * (pi-coding-agent core/resolve-config-value.js): a leading `!` runs the rest as a command; otherwise `$NAME` and `${NAME}` read
 * the environment, and `$$` and `$!` are escapes.
 */
export function configValueReferences(value: string): { kind: 'env' | 'command'; value: string }[] {
  if (value.startsWith('!')) return [{ kind: 'command', value: value.slice(1) }];
  const names: string[] = [];
  const add = (name: string): void => {
    if (!names.includes(name)) names.push(name);
  };
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf('$', index);
    if (dollar < 0) break;
    const next = value[dollar + 1];
    if (next === '$' || next === '!') {
      index = dollar + 2;
      continue;
    }
    if (next === '{') {
      const end = value.indexOf('}', dollar + 2);
      if (end < 0) {
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      if (ENV_NAME.test(name)) add(name);
      index = end + 1;
      continue;
    }
    const match = ENV_NAME_PREFIX.exec(value.slice(dollar + 1));
    if (match) {
      add(match[0]);
      index = dollar + 1 + match[0].length;
      continue;
    }
    index = dollar + 1;
  }
  return names.map((name) => ({ kind: 'env' as const, value: name }));
}

// Headers a hand-written models.json may carry a credential in; the view never gets their literal values.
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie']);

/** What the view shows in place of a hand-written credential. */
export const MASKED_VALUE = '****';

export function isCredentialHeader(name: string): boolean {
  return CREDENTIAL_HEADERS.has(name.toLowerCase());
}

/** A credential header whose value is the credential itself, not a `$NAME` or `!command` pi resolves on this computer. */
export function isLiteralCredential(name: string, raw: string): boolean {
  return isCredentialHeader(name) && configValueReferences(raw).length === 0;
}

/** A header value of models.json as the form shows it: a literal credential masked, anything else unescaped. */
export function headerValueForView(name: string, raw: string): string {
  return isLiteralCredential(name, raw) ? MASKED_VALUE : unescapeConfigValue(raw);
}

/**
 * What a save writes for a header: the file's own text when the form sent it back as shown, so a hand-written `$NAME` reference or
 * a masked credential survives; the typed text, escaped, otherwise.
 */
export function headerValueToWrite(name: string, value: string, previousRaw: unknown): string {
  return typeof previousRaw === 'string' && headerValueForView(name, previousRaw) === value ? previousRaw : escapeConfigValue(value);
}

function headersToWrite(headers: Readonly<Record<string, string>>, previous: unknown): Record<string, string> {
  const before = isRecord(previous) ? previous : {};
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, headerValueToWrite(name, value, own(before, name))]));
}

function parseLocation(value: unknown): SidecarLocation {
  if (value === undefined) return { kind: 'direct' };
  if (isRecord(value)) {
    if (value['kind'] === 'direct') return { kind: 'direct' };
    if (value['kind'] === 'thisComputer') return { kind: 'thisComputer' };
    if (value['kind'] === 'host' && typeof value['hostId'] === 'string') return { kind: 'host', hostId: value['hostId'] };
  }
  return { kind: 'unknown' };
}

function parseRouterKind(raw: unknown): RouterModelKind | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw['type']) {
    case 'preset':
    case 'models-dir':
    case 'cache':
    case 'unknown':
      return { type: raw['type'] };
    case 'preset-repo':
    case 'preset-draft':
      return typeof raw['preset'] === 'string' ? { type: raw['type'], preset: raw['preset'] } : undefined;
    default:
      return undefined;
  }
}

/** One sidecar entry as typed fields; undefined when it lacks the address its secrets are bound to, so it reads as pi-native. */
function parseEntry(raw: unknown): SidecarEntry | undefined {
  if (!isRecord(raw) || typeof raw['baseUrlAtWrite'] !== 'string') return undefined;
  const names = Array.isArray(raw['secretHeaderNames']) ? raw['secretHeaderNames'].filter((n): n is string => typeof n === 'string') : [];
  const toolCalling = bareRecord<ToolCallingReport>();
  if (isRecord(raw['toolCalling'])) {
    for (const [model, report] of Object.entries(raw['toolCalling'])) if (report === 'yes' || report === 'no') toolCalling[model] = report;
  }
  const routerKinds = bareRecord<RouterModelKind>();
  const routerKindsUnread = bareRecord<unknown>();
  if (isRecord(raw['routerKinds'])) {
    for (const [model, value] of Object.entries(raw['routerKinds'])) {
      const kind = parseRouterKind(value);
      if (kind !== undefined) routerKinds[model] = kind;
      else routerKindsUnread[model] = value;
    }
  }
  return {
    location: parseLocation(raw['location']),
    baseUrlAtWrite: raw['baseUrlAtWrite'],
    // a preset a newer version added only changes the form's defaults
    preset: isEndpointPreset(raw['preset']) ? raw['preset'] : 'other',
    ...(raw['router'] === 'llama.cpp' ? { router: 'llama.cpp' as const } : {}),
    secretHeaderNames: names,
    keyless: raw['keyless'] === true,
    toolCalling,
    ...(isRecord(raw['routerKinds']) ? { routerKinds } : {}),
    ...(Object.keys(routerKindsUnread).length > 0 ? { routerKindsUnread } : {}),
  };
}

/** The sidecar's entries as typed fields, for reading only: a write edits the file's own JSON (`_writeSidecar`). */
export function parseSidecar(text: string): UserModelsSidecar {
  let value: unknown;
  try {
    value = JSON.parse(stripBom(text));
  } catch {
    return emptySidecar();
  }
  const sidecar = emptySidecar();
  if (!isRecord(value)) return sidecar;
  const providers = isRecord(value['providers']) ? value['providers'] : {};
  for (const [id, raw] of Object.entries(providers)) {
    const entry = parseEntry(raw);
    if (entry !== undefined) sidecar.providers[id] = entry;
  }
  if (isRecord(value['shown'])) {
    for (const [id, list] of Object.entries(value['shown'])) {
      if (Array.isArray(list)) sidecar.shown[id] = list.filter((m): m is string => typeof m === 'string');
    }
  }
  if (isRecord(value['routes'])) {
    for (const [id, route] of Object.entries(value['routes'])) {
      if (isRecord(route) && typeof route['baseUrl'] === 'string') sidecar.routes[id] = { baseUrl: route['baseUrl'] };
    }
  }
  return sidecar;
}

/** The sidecar's sections as the file holds them, every entry and key a newer Damocles wrote included. */
interface RawSidecar {
  providers: Record<string, unknown>;
  shown: Record<string, unknown>;
  routes: Record<string, unknown>;
}

/** `entry` over the file's previous entry for the id, keeping the keys this version does not write. */
function rawEntryOf(previous: unknown, entry: SidecarEntry): Record<string, unknown> {
  const out = Object.assign(bareRecord<unknown>(), isRecord(previous) ? previous : {}, entry);
  if (entry.router === undefined) delete out['router'];
  return out;
}

// The per-model keys Settings' forms edit; a save keeps every other key of the file's entry as written.
const FORM_MODEL_KEYS = ['name', 'api', 'reasoning', 'thinkingLevelMap', 'input', 'cost', 'contextWindow', 'maxTokens', 'samplingParams', 'headers', 'compat'] as const;

/** `target` with each of `keys` set to its value in `values`, or removed where that is undefined; every other key stays. */
function withKeys<K extends string>(target: Record<string, unknown>, keys: readonly K[], values: Partial<Record<K, unknown>>): Record<string, unknown> {
  for (const key of keys) {
    if (values[key] === undefined) delete target[key];
    else target[key] = values[key];
  }
  return target;
}

/**
 * A model as a save writes it: the form's fields over `previous`, the file's entry it was loaded from, whose other keys
 * (`inputLimits`, `promptCache`, a model `baseUrl`, keys pi adds later) and price tiers stay; header values as
 * `headerValueToWrite` writes them against that entry's headers.
 */
export function modelToWrite(model: UserModelDefinitionModel, previous: Record<string, unknown> | undefined): Record<string, unknown> {
  const priorCost = previous !== undefined && isRecord(previous['cost']) ? previous['cost'] : {};
  return withKeys({ ...previous, id: model.id.trim() }, FORM_MODEL_KEYS, {
    name: model.name !== undefined && model.name.trim() !== '' ? model.name.trim() : undefined,
    api: model.api,
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    input: model.input,
    cost: model.cost === undefined ? undefined : { ...priorCost, ...model.cost },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    samplingParams: model.samplingParams,
    headers: model.headers !== undefined && Object.keys(model.headers).length > 0 ? headersToWrite(model.headers, previous?.['headers']) : undefined,
    compat: model.compat !== undefined && Object.keys(model.compat).length > 0 ? model.compat : undefined,
  });
}

/** The sha-256 of models.json text, which the raw editor's save names as the text it edited. */
export function modelsTextDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function formattingOf(text: string): FormattingOptions {
  return { insertSpaces: true, tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

function edit(text: string, keyPath: (string | number)[], value: unknown): string {
  return applyEdits(text, modify(text, keyPath, value, { formattingOptions: formattingOf(text) }));
}

/** One provider's entry of models.json text, as pi will load it. */
function providerOfText(text: string, provider: string): Record<string, unknown> | undefined {
  const value: unknown = parseJsonc(text, [], { allowTrailingComma: true, disallowComments: false });
  const providers = isRecord(value) && isRecord(value['providers']) ? value['providers'] : {};
  const entry = own(providers, provider);
  return isRecord(entry) ? entry : undefined;
}

// The `modelOverrides` keys Settings' change form edits; the rest of a hand-written override stays.
const OVERRIDE_KEYS = ['name', 'contextWindow', 'maxTokens', 'reasoning', 'thinkingLevelMap', 'input'] as const;

/** An override as models.json takes it, over the file's `previous` one; a field the form leaves unset keeps pi's value. */
function overrideToWrite(override: BuiltinModelOverride, previous: unknown): Record<string, unknown> {
  return withKeys({ ...(isRecord(previous) ? previous : {}) }, OVERRIDE_KEYS, { ...override, name: override.name?.trim() });
}

/** Drops an emptied `modelOverrides` and an emptied built-in entry, which pi refuses ("must specify ..."). */
function pruneBuiltinEntry(text: string, provider: string): string {
  let next = text;
  const overrides = providerOfText(next, provider)?.['modelOverrides'];
  if (isRecord(overrides) && Object.keys(overrides).length === 0) next = edit(next, ['providers', provider, 'modelOverrides'], undefined);
  const entry = providerOfText(next, provider);
  if (entry !== undefined && Object.keys(entry).length === 0) next = edit(next, ['providers', provider], undefined);
  return next;
}

/** `text` with one built-in change applied, judged by `errorsOf` against the extras `text` holds; refuses with its errors. */
function builtinChangeOf(
  text: string,
  provider: string,
  change: BuiltinModelsChange,
  errorsOf: (change: BuiltinModelsChange, extraIds: ReadonlySet<string>) => UserModelFieldError[],
): string {
  const entry = providerOfText(text, provider);
  const models = Array.isArray(entry?.['models']) ? (entry['models'] as unknown[]) : [];
  const extraIds = new Set(models.flatMap((model) => (isRecord(model) && typeof model['id'] === 'string' ? [model['id']] : [])));
  const errors = errorsOf(change, extraIds);
  if (errors.length > 0) throw new UserModelSaveRefused(errors);
  const at = (...rest: string[]): string[] => ['providers', provider, ...rest];
  const setModels = (next: unknown[]): string => edit(text, at('models'), next.length > 0 ? next : undefined);
  switch (change.kind) {
    case 'saveExtra': {
      const target = change.previousId ?? change.model.id.trim();
      const index = models.findIndex((m) => isRecord(m) && m['id'] === target);
      const previous = index >= 0 && isRecord(models[index]) ? models[index] : undefined;
      const model = modelToWrite(change.model, previous);
      return setModels(index >= 0 ? models.map((m, i) => (i === index ? model : m)) : [...models, model]);
    }
    case 'removeExtra':
      return setModels(models.filter((m) => !(isRecord(m) && m['id'] === change.modelId)));
    case 'saveOverride':
    case 'resetOverride': {
      const overrides = entry?.['modelOverrides'];
      const previous = isRecord(overrides) ? own(overrides, change.modelId) : undefined;
      // a reset takes back only what the form edits, so a hand-written price or header stays
      const override = change.kind === 'saveOverride' ? overrideToWrite(change.override, previous) : overrideToWrite({}, previous);
      return edit(text, at('modelOverrides', change.modelId), Object.keys(override).length > 0 ? override : undefined);
    }
    case 'setRoute':
      return edit(text, at('baseUrl'), change.baseUrl.trim());
    case 'stopRouting':
      return edit(text, at('baseUrl'), undefined);
  }
}

// pi's llama.cpp provider for a template that reads only `enable_thinking` (provider.js `thinkingFromProps`)
const ROUTER_SWITCH_LEVELS = { off: 'off', minimal: null, low: null, medium: 'medium', high: null, xhigh: null } as const;

function isRouterEffortKwarg(key: string, value: unknown): boolean {
  return Object.hasOwn(ROUTER_EFFORT_KWARGS, key) && JSON.stringify(value) === JSON.stringify(ROUTER_EFFORT_KWARGS[key as keyof typeof ROUTER_EFFORT_KWARGS]);
}

/**
 * `entry` with the thinking fields pi's llama.cpp provider gives a model that thinks as `thinking` says. Of `chatTemplateKwargs`,
 * only the values a levels entry writes are taken back, so hand-written ones stay.
 */
function withRouterThinking(entry: Record<string, unknown>, thinking: RouterThinking): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry, reasoning: thinking.kind !== 'none' };
  const { thinkingFormat: _format, chatTemplateKwargs, ...compat } = isRecord(out['compat']) ? out['compat'] : {};
  const kwargs = Object.fromEntries(Object.entries(isRecord(chatTemplateKwargs) ? chatTemplateKwargs : {}).filter(([key, value]) => !isRouterEffortKwarg(key, value)));
  const kept = Object.keys(kwargs).length > 0 ? { chatTemplateKwargs: kwargs } : {};
  let next: Record<string, unknown>;
  switch (thinking.kind) {
    case 'levels':
      // an unmapped off keeps the switch; `off: null` would hide it
      out['thinkingLevelMap'] = { ...(thinking.none ? { off: 'none' } : {}), ...Object.fromEntries(ROUTER_EFFORT_LEVELS.map((level) => [level, thinking.levels.includes(level) ? level : null])) };
      next = { ...compat, supportsReasoningEffort: false, thinkingFormat: 'chat-template', chatTemplateKwargs: { ...kwargs, ...ROUTER_EFFORT_KWARGS } };
      break;
    case 'switch':
      out['thinkingLevelMap'] = { ...ROUTER_SWITCH_LEVELS };
      next = { ...compat, thinkingFormat: 'qwen-chat-template', ...kept };
      break;
    case 'none':
      delete out['thinkingLevelMap'];
      next = { ...compat, ...kept };
      break;
  }
  if (Object.keys(next).length > 0) out['compat'] = next;
  else delete out['compat'];
  return out;
}

/**
 * A router's `models` entries from discovery, in the router's order: a new model gets its id and name; an existing entry keeps
 * its own fields except the input, the context the router reports now, and the thinking once a loaded or sleeping model's template told.
 */
export function routerModelsToWrite(previous: readonly unknown[], discovered: readonly DiscoveredRouterModel[]): Record<string, unknown>[] {
  return discovered.map((model) => {
    const prior = previous.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry['id'] === model.id);
    const out: Record<string, unknown> = prior ? { ...prior } : { id: model.id, name: model.name };
    out['input'] = model.image ? ['text', 'image'] : ['text'];
    const priorContext = typeof prior?.['contextWindow'] === 'number' ? prior['contextWindow'] : undefined;
    const context = model.context ?? priorContext ?? model.trainedContext;
    if (context !== undefined) out['contextWindow'] = context;
    return model.thinking === undefined ? out : withRouterThinking(out, model.thinking);
  });
}

/** The discovered kinds, keeping each model's stored value this version cannot read, which a newer version wrote. */
function routerKindsToWrite(discovered: readonly DiscoveredRouterModel[], stored: unknown): Record<string, unknown> {
  const kinds = bareRecord<unknown>();
  for (const model of discovered) {
    if (model.kind === undefined) continue;
    const prior = isRecord(stored) ? own(stored, model.id) : undefined;
    kinds[model.id] = prior !== undefined && parseRouterKind(prior) === undefined ? prior : model.kind;
  }
  return kinds;
}

function sameKinds(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const ids = Object.keys(a);
  return ids.length === Object.keys(b).length && ids.every((id) => Object.hasOwn(b, id) && JSON.stringify(a[id]) === JSON.stringify(b[id]));
}

type FileRead = { kind: 'text'; text: string } | { kind: 'absent' } | { kind: 'unreadable' };

type SnapshotRead = { kind: 'snapshot'; text: string; config: ModelsJson } | { kind: 'firstStart' } | { kind: 'unreadable' };

/** What an apply makes the snapshot: `config` as `UserModelsApplied` holds it, `text` as pi loads it. */
interface Snapshot {
  config: ModelsJson;
  text: string;
}

interface Judged {
  wanted?: ModelsJson;
  fileError?: UserModelsFileError;
  providerErrors: ReadonlyMap<string, LocalizedText>;
}

function sameRead(a: FileRead, b: FileRead): boolean {
  return a.kind === b.kind && (a.kind !== 'text' || a.text === (b as { text: string }).text);
}

/** A snapshot's config, or undefined for text pi would load nothing from. */
function snapshotConfigOf(text: string, catalogOf: CatalogModels): ModelsJson | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) && isRecord(value['providers']) ? withoutInferredApis(value as ModelsJson, catalogOf) : undefined;
  } catch {
    return undefined;
  }
}

/** Thrown inside a write's mutation that finds nothing to change, so no file is created or rewritten. */
class NothingToWrite extends Error {}

/**
 * models.json, its snapshot and the sidecar under one agent dir. Every read and write of this process runs on one chain, so the
 * chat-start step, the file watch and Settings' writes see each other's results in order; writes go through `writeJsonConfig`,
 * whose lock orders them with another process's (docs/invariants.md "Agent auth store").
 */
export class UserModelsStore {
  private readonly _deps: UserModelsStoreDeps;
  private readonly _modelsPath: string;
  private readonly _snapshotPath: string;
  private readonly _sidecarPath: string;
  private readonly _baseFolder: string;
  private readonly _linkPolicy: (file: string) => boolean;
  private readonly _catalogModels: CatalogModels;
  private _schema: Promise<SchemaCheck> | null = null;
  private _chain: Promise<unknown> = Promise.resolve();
  private _current: UserModelsApplied | undefined;
  /** `_current` as JSON: an apply that reads the same answers with the same object, which what is built per snapshot is cached on. */
  private _currentText: string | undefined;
  private _madeOwnerOnly = false;

  constructor(deps: UserModelsStoreDeps) {
    this._deps = deps;
    this._modelsPath = piModelsPathIn(deps.agentDir);
    this._snapshotPath = deps.remoteEngine ? piModelsAppliedRemotePathIn(deps.agentDir) : piModelsAppliedPathIn(deps.agentDir);
    this._sidecarPath = piModelsSidecarPathIn(deps.agentDir);
    const home = os.homedir();
    this._baseFolder = isWithin(home, deps.agentDir) ? userConfigBase(this._modelsPath, home) : deps.agentDir;
    this._linkPolicy = deps.linkPolicy ?? configLinkPolicy(agentConfigBases(deps.agentDir, home));
    this._catalogModels = deps.catalogModels ?? (() => []);
  }

  get modelsPath(): string {
    return this._modelsPath;
  }

  get snapshotPath(): string {
    return this._snapshotPath;
  }

  /** The last result of `applyModelsFile`, or of a write, which runs it; undefined before the first. */
  get current(): UserModelsApplied | undefined {
    return this._current;
  }

  private _serialize<T>(op: () => Promise<T>): Promise<T> {
    const next = this._chain.then(op, op);
    this._chain = next.catch(() => undefined);
    return next;
  }

  /** Validation rules with the sidecar's secret header names; an unknown sidecar applies none of its rules. */
  private _rules(sidecar: ModelsRules['sidecar'] | undefined, schema: SchemaCheck): ModelsRules {
    return { chatApis: this._deps.chatApis(), schema, sidecar: sidecar ?? emptySidecar() };
  }

  private _reserved(): ReadonlySet<string> {
    return this._deps.reservedIds?.() ?? new Set();
  }

  private _loadSchema(): Promise<SchemaCheck> {
    this._schema ??= loadModelsSchema(this._deps.resourceRoot).catch((err: unknown) => {
      this._schema = null;
      throw err;
    });
    return this._schema;
  }

  /** The file's text, absent (ENOENT), or unreadable: refused by the link policy (told once) or any other read failure (logged). */
  private async _read(file: string): Promise<FileRead> {
    if (!this._linkPolicy(file)) {
      log('[UserModels] %s links to a network share or WSL path, so it is not read', path.basename(file));
      noticeRefusedConfigRead(file, this._deps.notifications);
      return { kind: 'unreadable' };
    }
    try {
      return { kind: 'text', text: await readFile(file, 'utf8') };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { kind: 'absent' };
      log('[UserModels] %s could not be read: %s', path.basename(file), code ?? (err instanceof Error ? err.name : 'error'));
      return { kind: 'unreadable' };
    }
  }

  /** The sidecar; an absent one is empty, and one that cannot be read keeps the last read, which is undefined before any. */
  private async _readSidecar(): Promise<UserModelsSidecar | undefined> {
    const read = await this._read(this._sidecarPath);
    if (read.kind === 'unreadable') return this._current?.sidecar;
    return read.kind === 'text' ? parseSidecar(read.text) : emptySidecar();
  }

  /** Only an absent or corrupt snapshot is a first start; one this read could not open (another writer's rename, a scanner) is not. */
  private async _readSnapshot(): Promise<SnapshotRead> {
    const read = await this._read(this._snapshotPath);
    if (read.kind === 'unreadable') return read;
    if (read.kind === 'absent') return { kind: 'firstStart' };
    const config = snapshotConfigOf(read.text, this._catalogModels);
    if (config !== undefined) return { kind: 'snapshot', text: read.text, config };
    log('[UserModels] %s is not a models config; it is written again from models.json', path.basename(this._snapshotPath));
    return { kind: 'firstStart' };
  }

  /** What a read of models.json makes the snapshot: its config when it validates, else none, with the file's errors. */
  private _judge(file: FileRead, sidecar: UserModelsSidecar | undefined, schema: SchemaCheck): Judged {
    if (file.kind === 'absent') return { wanted: EMPTY_MODELS_CONFIG, providerErrors: new Map() };
    if (file.kind === 'unreadable') {
      const message = l('Damocles could not read models.json.');
      return { fileError: { line: 1, column: 1, message, detail: l('Line {0}, column {1}: {2}', 1, 1, message) }, providerErrors: new Map() };
    }
    const result = validateModelsText(file.text, this._rules(sidecar, schema));
    return result.ok ? { wanted: result.config, providerErrors: new Map() } : { fileError: result.fileError, providerErrors: result.providerErrors };
  }

  /** The snapshot a judged read leaves: a first start always gets one, and a remote engine's holds no built-in address. */
  private _snapshotOf(judged: Judged, firstStart: boolean): Snapshot | undefined {
    const wanted = judged.wanted ?? (firstStart ? EMPTY_MODELS_CONFIG : undefined);
    if (wanted === undefined) return undefined;
    const remote = this._deps.remoteEngine;
    const held = (config: ModelsJson): ModelsJson => (remote ? withoutAddresses(config, remote.builtinIds()) : config);
    // inferred before the addresses go, since a model with one of its own gets none
    return { config: held(wanted), text: snapshotTextOf(held(withInferredApis(wanted, this._catalogModels))) };
  }

  /** The addresses `_snapshotOf` drops from the same read; undefined for a local engine or a read that leaves no snapshot. */
  private _addressesOf(judged: Judged, firstStart: boolean): BuiltinAddresses | undefined {
    const wanted = judged.wanted ?? (firstStart ? EMPTY_MODELS_CONFIG : undefined);
    return wanted !== undefined && this._deps.remoteEngine ? builtinAddressesOf(wanted, this._deps.remoteEngine.builtinIds()) : undefined;
  }

  /**
   * Validates models.json and, when it passes, makes it the snapshot pi loads; otherwise the snapshot stays. At a first start an
   * invalid file leaves an empty snapshot, as pi itself would load it.
   */
  applyModelsFile(): Promise<UserModelsApplied> {
    return this._serialize(() => this._apply());
  }

  /** The write options of a file Damocles writes owner-only: the snapshots, which copy hand-written keys, and the sidecar. */
  private _ownerOnlyWrite(): JsonConfigWriteOptions {
    const ownerOnly = this._deps.ownerOnly;
    return { baseFolder: this._baseFolder, fileMode: 0o600, ...(ownerOnly ? { beforeRename: (temp: string) => this._makeOwnerOnly(ownerOnly, temp) } : {}) };
  }

  /** A file that stays readable by others is logged, never refused: what it holds was readable so before. */
  private async _makeOwnerOnly(ownerOnly: (file: string) => Promise<void>, file: string): Promise<void> {
    try {
      await ownerOnly(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      log('[UserModels] %s could not be made owner-only: %s', path.basename(file).replace(/\.\d+\.tmp$/, ''), code ?? (err instanceof Error ? err.name : 'error'));
    }
  }

  /** Once per store: the snapshots and the sidecar an earlier version wrote readable by others, which an unchanged file never rewrites. */
  private _ownerOnlyOnDisk(): void {
    const ownerOnly = this._deps.ownerOnly;
    if (this._madeOwnerOnly || ownerOnly === undefined) return;
    this._madeOwnerOnly = true;
    const files = [piModelsAppliedPathIn(this._deps.agentDir), piModelsAppliedRemotePathIn(this._deps.agentDir), this._sidecarPath];
    void (async () => {
      for (const file of files) await this._makeOwnerOnly(ownerOnly, file);
    })();
  }

  private async _apply(): Promise<UserModelsApplied> {
    this._ownerOnlyOnDisk();
    const [schema, sidecar, snapshot, file] = await Promise.all([this._loadSchema(), this._readSidecar(), this._readSnapshot(), this._read(this._modelsPath)]);
    let judged = this._judge(file, sidecar, schema);
    const wanted = this._snapshotOf(judged, snapshot.kind === 'firstStart');
    // an unreadable snapshot with no valid file to replace it is left to pi, which keeps what it loaded; Settings keeps the last view
    let config = wanted?.config ?? (snapshot.kind === 'snapshot' ? snapshot.config : this._current?.config ?? EMPTY_MODELS_CONFIG);
    // a kept snapshot keeps the addresses this process last applied with it; one an earlier process wrote has none known
    let addresses = this._addressesOf(judged, snapshot.kind === 'firstStart') ?? this._current?.builtinAddresses;
    let changed = false;
    if (wanted !== undefined && (snapshot.kind !== 'snapshot' || snapshot.text !== wanted.text)) {
      // models.json is read again under the snapshot's lock, so a save another process landed since the read above is never undone
      await writeJsonConfig(this._snapshotPath, async (current) => {
        const again = await this._read(this._modelsPath);
        if (!sameRead(again, file)) judged = this._judge(again, sidecar, schema);
        const latest = this._snapshotOf(judged, current === undefined);
        const kept = latest === undefined && current !== undefined ? snapshotConfigOf(current, this._catalogModels) : undefined;
        if (latest === undefined && kept !== undefined) {
          config = kept;
          addresses = this._current?.builtinAddresses;
          return current!;
        }
        config = latest?.config ?? EMPTY_MODELS_CONFIG;
        addresses = this._addressesOf(judged, current === undefined) ?? (this._deps.remoteEngine ? {} : undefined);
        const text = latest?.text ?? snapshotTextOf(EMPTY_MODELS_CONFIG);
        changed = text !== current;
        return text;
      }, this._ownerOnlyWrite());
    }
    const { fileError, providerErrors } = judged;
    const stale = Object.entries(sidecar?.providers ?? {})
      .filter(([id, entry]) => {
        const provider = own(config.providers, id);
        return provider !== undefined && provider['baseUrl'] !== entry.baseUrlAtWrite;
      })
      .map(([id]) => id);
    const applied: UserModelsApplied = { config, sidecar, ...(fileError ? { fileError } : {}), providerErrors, stale, changed, ...(addresses ? { builtinAddresses: addresses } : {}) };
    const text = JSON.stringify([config, sidecar, fileError, [...providerErrors], stale, changed, addresses]);
    if (this._current !== undefined && text === this._currentText) return this._current;
    this._current = applied;
    this._currentText = text;
    return applied;
  }

  /** Validates `next`, the text a write would land, as the file pi will load; refuses with the form field it names. */
  private _checkWrite(next: string, providerId: string | undefined, sidecar: ModelsRules['sidecar'] | undefined, schema: SchemaCheck): void {
    const result = validateModelsText(next, this._rules(sidecar, schema));
    if (result.ok) return;
    const field = providerId === undefined ? undefined : fieldOfFileError(providerId, result.issuePath);
    throw new UserModelSaveRefused([field !== undefined ? { field, message: result.fileError.message } : { message: result.fileError.detail }]);
  }

  /**
   * Changes the sidecar inside its own locked write, on the file's own JSON: another process's entries, and every entry, field
   * and location kind a newer Damocles wrote, are kept.
   */
  private _writeSidecar(change: (sidecar: RawSidecar) => void): Promise<void> {
    return writeJsonConfig(this._sidecarPath, (current) => {
      let value: unknown;
      try {
        value = current === undefined ? undefined : JSON.parse(stripBom(current));
      } catch {
        // a sidecar that is not JSON holds nothing this or any version reads
      }
      const root = Object.assign(bareRecord<unknown>(), isRecord(value) ? value : {});
      const section = (key: keyof RawSidecar): Record<string, unknown> => Object.assign(bareRecord<unknown>(), isRecord(root[key]) ? root[key] : {});
      const sidecar: RawSidecar = { providers: section('providers'), shown: section('shown'), routes: section('routes') };
      change(sidecar);
      Object.assign(root, sidecar);
      return `${JSON.stringify(root, null, 2)}\n`;
    }, this._ownerOnlyWrite());
  }

  /** Writes one provider's entry, `undefined` removing it; resolves with the file's previous entry, which `_restoreSidecarEntry` takes. */
  private async _writeSidecarEntry(id: string, entry: (previous: SidecarEntry | undefined) => SidecarEntry | undefined): Promise<unknown> {
    let before: unknown;
    await this._writeSidecar((sidecar) => {
      before = own(sidecar.providers, id);
      const next = entry(parseEntry(before));
      if (next === undefined) delete sidecar.providers[id];
      else sidecar.providers[id] = rawEntryOf(before, next);
    });
    return before;
  }

  /** Puts back the entries a write replaced before the models.json write it led was refused. */
  private async _restoreSidecarEntries(previous: ReadonlyMap<string, unknown>): Promise<void> {
    try {
      await this._writeSidecar((sidecar) => {
        for (const [id, entry] of previous) {
          if (entry === undefined) delete sidecar.providers[id];
          else sidecar.providers[id] = entry;
        }
      });
    } catch (err) {
      log('[UserModels] restoring models.damocles.json after a refused write failed: %s', err instanceof Error ? err.name : 'error');
    }
  }

  /**
   * Writes a provider from Settings: its sidecar entry, then models.json edited in place, comments kept, then the snapshot. The
   * entry goes first, so no reader finds the definition without the Location and secret header names it was saved with.
   */
  saveProvider(draft: UserModelProviderDraft, context: Omit<DraftContext, 'exists' | 'chatApis'>): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      const before = await this._apply();
      const reserved = this._reserved();
      const existing = (id: string): string | undefined => {
        const provider = reserved.has(id) ? undefined : own(before.config.providers, id);
        return provider === undefined ? undefined : typeof provider['name'] === 'string' ? provider['name'] : id;
      };
      const errors = validateProviderDraft(draft, {
        ...context,
        chatApis: this._deps.chatApis(),
        idOwner: (id) => existing(id) ?? context.idOwner(id),
        exists: (id) => existing(id) !== undefined,
      });
      if (errors.length > 0) throw new UserModelSaveRefused(errors);
      if (reserved.has(draft.id)) throw new UserModelSaveRefused([{ field: 'id', message: l("This provider's credentials are set in its own account row.") }]);
      const schema = await this._loadSchema();
      const secretHeaderNames = draft.headers.filter((h) => h.secret).map((h) => h.name);
      const modelIds = new Set(draft.models.map((m) => m.id.trim()));
      const rulesSidecar = { providers: { ...before.sidecar?.providers, [draft.id]: { secretHeaderNames, location: draft.location, baseUrlAtWrite: draft.baseUrl.trim() } } };
      const previousEntry = await this._writeSidecarEntry(draft.id, (previous) => {
        const toolCalling = bareRecord<ToolCallingReport>();
        for (const [model, report] of [...Object.entries(previous?.toolCalling ?? {}), ...Object.entries(draft.toolCalling ?? {})]) {
          if (modelIds.has(model)) toolCalling[model] = report;
        }
        return {
          location: draft.location,
          baseUrlAtWrite: draft.baseUrl.trim(),
          preset: draft.preset,
          ...(draft.router !== undefined ? { router: draft.router } : {}),
          secretHeaderNames,
          keyless: draft.keyless,
          toolCalling,
        };
      });
      try {
        await writeJsonConfig(this._modelsPath, (current) => {
          const text = current === undefined || stripBom(current).trim() === '' ? EMPTY_FILE_TEXT : stripBom(current);
          const previous = providerOfText(text, draft.id);
          const previousModels = Array.isArray(previous?.['models']) ? (previous['models'] as unknown[]).filter(isRecord) : [];
          // a model keeps the fields of the entry it was loaded from, which a rename leaves under its old id; an added one has none
          const loadedFrom = (originalId: string | undefined): Record<string, unknown> | undefined =>
            originalId === undefined ? undefined : previousModels.find((m) => m['id'] === originalId);
          const plain = headersToWrite(Object.fromEntries(draft.headers.filter((h) => !h.secret).map((h) => [h.name, h.value ?? ''])), previous?.['headers']);
          let next = text;
          const set = (key: string, value: unknown): void => {
            next = edit(next, ['providers', draft.id, key], value);
          };
          set('name', draft.name.trim());
          set('baseUrl', draft.baseUrl.trim());
          set('api', draft.api);
          set('authHeader', draft.authHeader === true ? true : undefined);
          // a key Settings stores replaces any key written in the file; a key is never written here
          if (draft.apiKey !== undefined || draft.keyless) set('apiKey', undefined);
          set('headers', Object.keys(plain).length > 0 ? plain : undefined);
          set('compat', draft.compat !== undefined && Object.keys(draft.compat).length > 0 ? draft.compat : undefined);
          set('models', draft.models.map((model) => modelToWrite(model, loadedFrom(model.originalId))));
          this._checkWrite(next, draft.id, rulesSidecar, schema);
          return next;
        }, { baseFolder: this._baseFolder });
      } catch (err) {
        await this._restoreSidecarEntries(new Map([[draft.id, previousEntry]]));
        throw err;
      }
      return this._apply();
    });
  }

  /** Removes a provider's definition and its sidecar entry; its secrets are the caller's to delete. */
  deleteProvider(id: string): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      if (this._reserved().has(id)) throw new UserModelSaveRefused([{ message: l("This provider's credentials are set in its own account row.") }]);
      const before = await this._apply();
      const schema = await this._loadSchema();
      const providers = { ...before.sidecar?.providers };
      delete providers[id];
      await writeJsonConfig(this._modelsPath, (current) => {
        if (current === undefined) return EMPTY_FILE_TEXT;
        const next = edit(stripBom(current), ['providers', id], undefined);
        this._checkWrite(next, undefined, { providers }, schema);
        return next;
      }, { baseFolder: this._baseFolder });
      await this._writeSidecarEntry(id, () => undefined);
      return this._apply();
    });
  }

  /**
   * Replaces models.json with `text` once it validates; the raw editor's save. `baseDigest` names the file text the editor
   * opened (`readText`), and a file that changed since is refused, so the save never undoes another writer's change.
   */
  saveText(text: string, baseDigest: string): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      const [schema, sidecar] = await Promise.all([this._loadSchema(), this._readSidecar()]);
      this._checkWrite(text, undefined, sidecar, schema);
      await writeJsonConfig(this._modelsPath, (current) => {
        if (modelsTextDigest(current === undefined ? EMPTY_FILE_TEXT : stripBom(current)) !== baseDigest) {
          throw new UserModelSaveRefused([{ message: l('models.json changed since the editor opened it. Close the editor and open it again to edit the file as it is now.') }]);
        }
        return stripBom(text);
      }, { baseFolder: this._baseFolder });
      return this._apply();
    });
  }

  /** pi's models schema, compiled once. */
  modelsSchema(): Promise<SchemaCheck> {
    return this._loadSchema();
  }

  /** models.json as the raw editor opens it: an absent file reads as the empty config Damocles would create. */
  async readText(): Promise<{ kind: 'text'; text: string; digest: string } | { kind: 'unreadable' }> {
    const read = await this._read(this._modelsPath);
    if (read.kind === 'unreadable') return read;
    const text = read.kind === 'absent' ? EMPTY_FILE_TEXT : stripBom(read.text);
    return { kind: 'text', text, digest: modelsTextDigest(text) };
  }

  /** The raw editor's problems with `text`, by the checks a save of it runs. */
  async textProblems(text: string): Promise<{ problems: UserModelsTextProblem[]; modelCount: number }> {
    const [schema, sidecar] = await Promise.all([this._loadSchema(), this._readSidecar()]);
    return modelsTextProblems(text, this._rules(sidecar, schema));
  }

  /**
   * Writes imported providers, each replacing any definition of its id: their sidecar entries first, as `saveProvider` does, then
   * models.json. Their secrets are the caller's.
   */
  importProviders(providers: readonly ImportedProvider[]): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      const before = await this._apply();
      const schema = await this._loadSchema();
      const rulesSidecar = { providers: { ...before.sidecar?.providers, ...Object.fromEntries(providers.map((provider) => [provider.id, provider.sidecar])) } };
      const previous = new Map<string, unknown>();
      await this._writeSidecar((sidecar) => {
        for (const provider of providers) {
          previous.set(provider.id, own(sidecar.providers, provider.id));
          sidecar.providers[provider.id] = { ...provider.sidecar };
        }
      });
      try {
        await writeJsonConfig(this._modelsPath, (current) => {
          let next = current === undefined || stripBom(current).trim() === '' ? EMPTY_FILE_TEXT : stripBom(current);
          for (const provider of providers) next = edit(next, ['providers', provider.id], provider.entry);
          this._checkWrite(next, undefined, rulesSidecar, schema);
          return next;
        }, { baseFolder: this._baseFolder });
      } catch (err) {
        await this._restoreSidecarEntries(previous);
        throw err;
      }
      return this._apply();
    });
  }

  /**
   * Writes one change under a built-in provider id (docs/custom-models.md "Built-in providers: extra models and gateway routes"): extras in `models`, overrides in `modelOverrides`, the
   * route as the provider's `baseUrl`, recorded in the sidecar's `routes`. `errorsOf` judges the change against the extras the
   * file holds at the write.
   */
  changeBuiltin(provider: string, change: BuiltinModelsChange, errorsOf: (extraIds: ReadonlySet<string>) => UserModelFieldError[]): Promise<UserModelsApplied> {
    return this.changeBuiltins(provider, [change], (_change, extraIds) => errorsOf(extraIds));
  }

  /** `changeBuiltin` for each change in order, in one write of models.json: one refused change writes none of them. */
  changeBuiltins(provider: string, changes: readonly BuiltinModelsChange[], errorsOf: (change: BuiltinModelsChange, extraIds: ReadonlySet<string>) => UserModelFieldError[]): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      const before = await this._apply();
      const schema = await this._loadSchema();
      await writeJsonConfig(this._modelsPath, (current) => {
        let next = current === undefined || stripBom(current).trim() === '' ? EMPTY_FILE_TEXT : stripBom(current);
        for (const change of changes) next = builtinChangeOf(next, provider, change, errorsOf);
        next = pruneBuiltinEntry(next, provider);
        this._checkWrite(next, undefined, before.sidecar, schema);
        return next;
      }, { baseFolder: this._baseFolder });
      for (const change of changes) {
        if (change.kind !== 'setRoute' && change.kind !== 'stopRouting') continue;
        await this._writeSidecar((sidecar) => {
          if (change.kind === 'setRoute') sidecar.routes[provider] = { baseUrl: change.baseUrl.trim() };
          else delete sidecar.routes[provider];
        });
      }
      return this._apply();
    });
  }

  /**
   * Makes a llama.cpp router provider's `models` the ones its discovery found, keeping what each entry already says unless the
   * router reports it; writes nothing when they match. A provider that is no longer a router of Settings' is left alone.
   */
  setRouterModels(providerId: string, discovered: readonly DiscoveredRouterModel[], serverUrl: string): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      const before = await this._apply();
      const entry = before.sidecar === undefined ? undefined : own(before.sidecar.providers, providerId);
      if (entry?.router !== 'llama.cpp' || before.stale.includes(providerId)) return before;
      const stored = Object.assign(bareRecord<unknown>(), entry.routerKinds, entry.routerKindsUnread);
      const address = own(before.config.providers, providerId)?.['baseUrl'];
      if (!sameKinds(stored, routerKindsToWrite(discovered, stored)) && typeof address === 'string' && normalizeRouterUrl(address) === serverUrl) {
        await this._writeSidecar((sidecar) => {
          const raw = own(sidecar.providers, providerId);
          if (isRecord(raw)) sidecar.providers[providerId] = { ...raw, routerKinds: routerKindsToWrite(discovered, raw['routerKinds']) };
        });
      }
      const schema = await this._loadSchema();
      try {
        await writeJsonConfig(this._modelsPath, (current) => {
          const provider = current === undefined ? undefined : providerOfText(stripBom(current), providerId);
          // a discovery of the router's previous address finished after the address changed
          const moved = typeof provider?.['baseUrl'] !== 'string' || normalizeRouterUrl(provider['baseUrl']) !== serverUrl;
          if (current === undefined || provider === undefined || moved) throw new NothingToWrite();
          const previous = Array.isArray(provider['models']) ? (provider['models'] as unknown[]) : [];
          const next = routerModelsToWrite(previous, discovered);
          if (JSON.stringify(next) === JSON.stringify(previous)) throw new NothingToWrite();
          const edited = edit(stripBom(current), ['providers', providerId, 'models'], next);
          this._checkWrite(edited, providerId, before.sidecar, schema);
          return edited;
        }, { baseFolder: this._baseFolder });
      } catch (err) {
        if (!(err instanceof NothingToWrite)) throw err;
      }
      return this._apply();
    });
  }

  /** Saves which models of a pi provider the pickers show (the sidecar's `shown`); an empty selection removes the entry. */
  setShown(providerId: string, modelIds: readonly string[]): Promise<UserModelsApplied> {
    return this._serialize(async () => {
      await this._writeSidecar((sidecar) => {
        if (modelIds.length === 0) delete sidecar.shown[providerId];
        else sidecar.shown[providerId] = [...modelIds];
      });
      return this._apply();
    });
  }

  /** Creates an empty models.json when there is none, so an editor can open it; an existing file is left as it is. */
  ensureFile(): Promise<void> {
    return this._serialize(() => writeJsonConfig(this._modelsPath, (current) => current ?? EMPTY_FILE_TEXT, { baseFolder: this._baseFolder }));
  }

  /** Runs `applyModelsFile` on each change of models.json or models.damocles.json (debounced), then `onChange` with its result. */
  watch(factory: FileWatcherFactory, onChange: (applied: UserModelsApplied) => void): Disposable {
    const below = (file: string): string => path.relative(this._baseFolder, file).split(path.sep).join('/');
    const watchers = [factory.watch(this._baseFolder, below(this._modelsPath)), factory.watch(this._baseFolder, below(this._sidecarPath))];
    let timer: NodeJS.Timeout | null = null;
    let disposed = false;
    const changed = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        this.applyModelsFile().then(
          (applied) => {
            if (!disposed) onChange(applied);
          },
          (err: unknown) => log('[UserModels] applying models.json after a change failed: %s', err instanceof Error ? err.name : 'error'),
        );
      }, WATCH_DEBOUNCE_MS);
    };
    const subscriptions = watchers.flatMap((watcher) => [watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed)]);
    return {
      dispose: () => {
        disposed = true;
        if (timer) clearTimeout(timer);
        for (const subscription of subscriptions) subscription.dispose();
        for (const watcher of watchers) watcher.dispose();
      },
    };
  }
}
