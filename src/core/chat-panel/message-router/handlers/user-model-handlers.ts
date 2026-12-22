import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { readFile, stat, writeFile } from "node:fs/promises";
import type { HandlerDependencies, HandlerRegistry } from "../types";
import type { PanelHost } from "../../../../platform/window-service";
import type { ExtensionToWebviewMessage } from "../../../../shared/types/messages";
import { englishText, type LocalizedText } from "../../../../shared/localized-text";
import { modelVendor } from "../../../../shared/model-vendor";
import { DEFAULT_MODELS } from "../../../../shared/types/constants";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  PROVIDER_CATALOG_FILTERS,
  USER_MODEL_BOUNDS,
  USER_MODEL_ID_MAX_CHARS,
  isEndpointPreset,
  type BuiltinModelOverride,
  type EndpointLocation,
  type LlamaRouterAction,
  type ProviderCatalogFilter,
  type ProviderCatalogResult,
  type BuiltinModelsChange,
  type ToolCallingReport,
  type UserModelDefinitionModel,
  type UserModelDraftModel,
  type UserModelFieldError,
  type UserModelHeaderDraft,
  type UserModelProbeAction,
  type UserModelProbeResult,
  type UserModelProbeTarget,
  type UserModelProviderDraft,
  type UserModelSecretSlot,
  type UserModelsState,
} from "../../../../shared/user-models";
import { ACCOUNT_PROVIDER_NAMES, isAccountProviderId, isSettingsAccountId, KEY_PROVIDER_IDS, type SettingsAccountId } from "../../../../shared/settings-sections";
import { PiRuntime } from "../../../pi-session/pi-runtime";
import {
  BUILTIN_ACCOUNTS,
  HUGGING_FACE_URL,
  LlamaRouters,
  MODELS_EXPORT_FILE_NAME,
  MODELS_IMPORT_MAX_BYTES,
  ROUTER_CHAT_COMPAT,
  UserModelSaveRefused,
  findHuggingFaceToken,
  hasControlOrBidi,
  isHuggingFaceRepo,
  isQuantizationName,
  normalizeRouterUrl,
  routerChatUrl,
  routerProviders,
  baseUrlRefusal,
  buildModelsExport,
  buildUserModelsState,
  builtinAccountOf,
  builtinChangeErrors,
  builtinCredential,
  builtinProvidersState,
  escapeControlText,
  escapeErrorText,
  extensionProviderIds,
  extensionProviderRows,
  extrasOf,
  headerValueForView,
  importPreviewOf,
  listedModelIds,
  modelsTextDigest,
  own,
  parseModelsImport,
  piProviderAuthStatus,
  piProviderErrors,
  piProviderRows,
  piProviderSecretKey,
  piProviders,
  probeEndpoint,
  viaHostFetch,
  providerCatalogPage,
  remoteChatModelsState,
  secretsBoundTo,
  shownModelIds,
  sidecarEntryOf,
  takesShownSelection,
  userModelSecretKey,
  userModelSecretKeysOf,
  userProviderRequestKey,
  type ImportedFile,
  type ResolvedProbeTarget,
  type SidecarEntry,
  type UserModelsApplied,
  type UserModelsStateInputs,
} from "../../../pi-session/user-models";
import { COPILOT_PROVIDER_ID, copilotModelApi } from "../../../pi-session/copilot-model-api";
import { readProviderSignIns } from "../../../pi-session/provider-auth";
import { outsidePins } from "../../../client-snapshots";
import { settingsViewScope } from "../../settings-view-scope";
import type { AttachedView } from "../../types";
import { errorTextOf, l, verbatim } from "../../../l10n";
import { describeCatalogError } from "../../../pi-session/describe-error";
import { deviceHost, forEachDevice } from "../../device-hosts";
import { openaiResolvesToCodex, OPENAI_PREFER_API_KEY_SETTING } from "../../../pi-session/openai-auth";
import { preferApiKeySetting } from "../../../pi-session/provider-auth";
import { providerAuthStatus } from "../../settings-manager/managers/provider-keys";
import { stripBom } from "../../../config/bom";
import { log } from "../../../logger";

const MAX_ID_CHARS = USER_MODEL_ID_MAX_CHARS;
const MAX_TEXT_CHARS = 2048;
const MAX_SECRET_CHARS = 16 * 1024;
const MAX_HEADERS = 64;

/** A remote engine's own list changes only from the settings overlay's host tab; your models change on your computer. */
function remoteRefusal(): LocalizedText {
  return l("Your models change only in the User tab on your computer.");
}

function fileRefusal(): LocalizedText {
  return l("Export and import work only with your computer's own list.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

/** Text within `USER_MODEL_BOUNDS.textBytes` UTF-8 bytes, the size its write lands. */
function boundedText(value: unknown): value is string {
  return boundedString(value, USER_MODEL_BOUNDS.textBytes) && Buffer.byteLength(value, "utf8") <= USER_MODEL_BOUNDS.textBytes;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A JSON object as the webview sent it, bounded; only plain data survives a JSON round trip. */
function plainObject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const text = JSON.stringify(value);
  if (!boundedText(text)) return undefined;
  return JSON.parse(text) as Record<string, unknown>;
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!boundedString(key, MAX_ID_CHARS) || !boundedString(item, MAX_TEXT_CHARS)) return undefined;
    out[key] = item;
  }
  return out;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** One model of a draft, its known fields only, each typed; undefined when a field is of the wrong type. */
function parseModel(raw: unknown): UserModelDefinitionModel | undefined {
  if (!isRecord(raw) || !boundedString(raw["id"], MAX_ID_CHARS)) return undefined;
  const model: UserModelDefinitionModel = { id: raw["id"] };
  if (raw["name"] !== undefined) {
    if (!boundedString(raw["name"], MAX_ID_CHARS)) return undefined;
    model.name = raw["name"];
  }
  if (raw["api"] !== undefined) {
    if (!boundedString(raw["api"], MAX_ID_CHARS)) return undefined;
    model.api = raw["api"];
  }
  if (raw["reasoning"] !== undefined) {
    if (typeof raw["reasoning"] !== "boolean") return undefined;
    model.reasoning = raw["reasoning"];
  }
  if (raw["thinkingLevelMap"] !== undefined) {
    const map = raw["thinkingLevelMap"];
    if (!isRecord(map)) return undefined;
    const out: NonNullable<UserModelDefinitionModel["thinkingLevelMap"]> = {};
    for (const [level, value] of Object.entries(map)) {
      if (!(THINKING_LEVELS as readonly string[]).includes(level) || !(value === null || boundedString(value, MAX_ID_CHARS))) return undefined;
      out[level as (typeof THINKING_LEVELS)[number]] = value;
    }
    model.thinkingLevelMap = out;
  }
  if (raw["input"] !== undefined) {
    const input = raw["input"];
    if (!Array.isArray(input) || input.length > 2 || !input.every((item) => item === "text" || item === "image")) return undefined;
    model.input = input as ("text" | "image")[];
  }
  if (raw["cost"] !== undefined) {
    const cost = raw["cost"];
    if (!isRecord(cost) || ![cost["input"], cost["output"], cost["cacheRead"], cost["cacheWrite"]].every(finiteNumber)) return undefined;
    model.cost = { input: cost["input"] as number, output: cost["output"] as number, cacheRead: cost["cacheRead"] as number, cacheWrite: cost["cacheWrite"] as number };
  }
  for (const field of ["contextWindow", "maxTokens"] as const) {
    if (raw[field] === undefined) continue;
    if (!finiteNumber(raw[field])) return undefined;
    model[field] = raw[field];
  }
  if (raw["samplingParams"] !== undefined) {
    const params = plainObject(raw["samplingParams"]);
    if (!params) return undefined;
    model.samplingParams = params;
  }
  if (raw["headers"] !== undefined) {
    const headers = parseStringRecord(raw["headers"]);
    if (!headers) return undefined;
    model.headers = headers;
  }
  if (raw["compat"] !== undefined) {
    const compat = plainObject(raw["compat"]);
    if (!compat) return undefined;
    model.compat = compat;
  }
  return model;
}

/** A model of a save: its form fields, and the file entry it was loaded from, whose other fields the save keeps. */
function parseDraftModel(raw: unknown): UserModelDraftModel | undefined {
  const model = parseModel(raw);
  if (!model || !isRecord(raw) || (raw["originalId"] !== undefined && !boundedString(raw["originalId"], MAX_ID_CHARS))) return undefined;
  return raw["originalId"] === undefined ? model : { ...model, originalId: raw["originalId"] };
}

function parseHeader(raw: unknown): UserModelHeaderDraft | undefined {
  if (!isRecord(raw) || !boundedString(raw["name"], MAX_ID_CHARS) || typeof raw["secret"] !== "boolean") return undefined;
  if (raw["secret"]) {
    // an empty secret is no value: the stored one is kept, or validation asks for one
    if (raw["value"] === undefined || (typeof raw["value"] === "string" && raw["value"].trim() === "")) return { name: raw["name"], secret: true };
    return boundedString(raw["value"], MAX_SECRET_CHARS) ? { name: raw["name"], secret: true, value: raw["value"] } : undefined;
  }
  return boundedString(raw["value"], MAX_TEXT_CHARS) ? { name: raw["name"], secret: false, value: raw["value"] } : undefined;
}

function parseHeaders(raw: unknown): UserModelHeaderDraft[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_HEADERS) return undefined;
  const headers = raw.map(parseHeader);
  return headers.every((header): header is UserModelHeaderDraft => header !== undefined) ? headers : undefined;
}

function parseApiKey(raw: unknown): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: raw };
  return boundedString(raw, MAX_SECRET_CHARS) ? { ok: true, value: raw } : { ok: false };
}

function parseLocation(location: unknown): EndpointLocation | undefined {
  return !isRecord(location) ? undefined
    : location["kind"] === "direct" || location["kind"] === "thisComputer" ? { kind: location["kind"] }
    : location["kind"] === "host" && boundedString(location["hostId"], MAX_ID_CHARS) && location["hostId"] !== "" ? { kind: "host", hostId: location["hostId"] }
    : undefined;
}

/** The form's save as typed fields; undefined for any field of the wrong type or past its bound. */
export function parseProviderDraft(raw: unknown): UserModelProviderDraft | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, isNew, name, preset, location, baseUrl, api, authHeader, keyless } = raw;
  if (!boundedString(id, MAX_ID_CHARS) || typeof isNew !== "boolean" || !boundedString(name, MAX_ID_CHARS) || !isEndpointPreset(preset)) return undefined;
  const parsedLocation = parseLocation(location);
  if (!parsedLocation) return undefined;
  if (!boundedString(baseUrl, MAX_TEXT_CHARS) || !boundedString(api, MAX_ID_CHARS) || typeof keyless !== "boolean") return undefined;
  if (authHeader !== undefined && typeof authHeader !== "boolean") return undefined;
  const apiKey = parseApiKey(raw["apiKey"]);
  const headers = parseHeaders(raw["headers"]);
  if (!apiKey.ok || !headers) return undefined;
  const rawModels = raw["models"];
  if (!Array.isArray(rawModels) || rawModels.length > USER_MODEL_BOUNDS.modelsPerProvider) return undefined;
  const models = rawModels.map(parseDraftModel);
  if (!models.every((model): model is UserModelDraftModel => model !== undefined)) return undefined;
  let compat: Record<string, unknown> | undefined;
  if (raw["compat"] !== undefined) {
    compat = plainObject(raw["compat"]);
    if (!compat) return undefined;
  }
  if (raw["router"] !== undefined && raw["router"] !== "llama.cpp") return undefined;
  let toolCalling: Record<string, ToolCallingReport> | undefined;
  if (raw["toolCalling"] !== undefined) {
    if (!isRecord(raw["toolCalling"])) return undefined;
    toolCalling = {};
    for (const [model, report] of Object.entries(raw["toolCalling"])) {
      if (!boundedString(model, MAX_ID_CHARS) || (report !== "yes" && report !== "no")) return undefined;
      toolCalling[model] = report;
    }
  }
  return {
    id,
    isNew,
    name,
    preset,
    location: parsedLocation,
    baseUrl,
    api,
    ...(authHeader !== undefined ? { authHeader } : {}),
    ...(apiKey.value !== undefined ? { apiKey: apiKey.value } : {}),
    keyless,
    headers,
    ...(compat !== undefined ? { compat } : {}),
    models,
    ...(toolCalling !== undefined ? { toolCalling } : {}),
    ...(raw["router"] === "llama.cpp" ? { router: "llama.cpp" as const } : {}),
  };
}

const MAX_SEARCH_CHARS = 200;

/** A router action as typed fields; undefined for an unknown kind or a field of the wrong type or past its bound. */
export function parseRouterAction(raw: unknown): LlamaRouterAction | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw["kind"]) {
    case "watch":
    case "unwatch":
    case "refresh":
      return { kind: raw["kind"] };
    case "load":
      if (!boundedString(raw["modelId"], MAX_ID_CHARS) || raw["modelId"] === "") return undefined;
      if (raw["unloadOthers"] !== undefined && typeof raw["unloadOthers"] !== "boolean") return undefined;
      return { kind: "load", modelId: raw["modelId"], ...(raw["unloadOthers"] === true ? { unloadOthers: true } : {}) };
    case "unload":
      return boundedString(raw["modelId"], MAX_ID_CHARS) && raw["modelId"] !== "" ? { kind: "unload", modelId: raw["modelId"] } : undefined;
    case "search": {
      const query = typeof raw["query"] === "string" ? raw["query"].trim() : "";
      return query !== "" && query.length <= MAX_SEARCH_CHARS && !hasControlOrBidi(query) ? { kind: "search", query } : undefined;
    }
    case "download":
      return isHuggingFaceRepo(raw["repo"]) && isQuantizationName(raw["file"]) ? { kind: "download", repo: raw["repo"], file: raw["file"] } : undefined;
    case "cancelDownload":
    case "openAccessPage":
      return isHuggingFaceRepo(raw["repo"]) ? { kind: raw["kind"], repo: raw["repo"] } : undefined;
    default:
      return undefined;
  }
}

/** The one action the chat picker may start, where the settings live outside the chat: a Load beside the loaded models. */
export function pickerMaySend(action: LlamaRouterAction): boolean {
  return action.kind === "load" && action.unloadOthers !== true;
}

function parseProbeTarget(raw: unknown): UserModelProbeTarget | undefined {
  if (!isRecord(raw) || !isEndpointPreset(raw["preset"]) || !boundedString(raw["baseUrl"], MAX_TEXT_CHARS) || !boundedString(raw["api"], MAX_ID_CHARS)) return undefined;
  if (raw["providerId"] !== undefined && !boundedString(raw["providerId"], MAX_ID_CHARS)) return undefined;
  if (raw["authHeader"] !== undefined && typeof raw["authHeader"] !== "boolean") return undefined;
  const location = raw["location"] === undefined ? undefined : parseLocation(raw["location"]);
  if (raw["location"] !== undefined && location === undefined) return undefined;
  const apiKey = parseApiKey(raw["apiKey"]);
  const headers = parseHeaders(raw["headers"]);
  if (!apiKey.ok || !headers) return undefined;
  return {
    ...(raw["providerId"] !== undefined ? { providerId: raw["providerId"] } : {}),
    ...(location !== undefined ? { location } : {}),
    preset: raw["preset"],
    baseUrl: raw["baseUrl"],
    api: raw["api"],
    ...(raw["authHeader"] !== undefined ? { authHeader: raw["authHeader"] } : {}),
    ...(apiKey.value !== undefined ? { apiKey: apiKey.value } : {}),
    headers,
  };
}

/** A listed model's change as typed fields; undefined for a field of the wrong type. */
function parseOverride(raw: unknown): BuiltinModelOverride | undefined {
  if (!isRecord(raw)) return undefined;
  const model = parseModel({ ...raw, id: "" });
  if (!model) return undefined;
  return {
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.thinkingLevelMap !== undefined ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(model.input !== undefined ? { input: model.input } : {}),
  };
}

function parseBuiltinChange(raw: unknown): BuiltinModelsChange | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw["kind"]) {
    case "saveExtra": {
      const model = parseModel(raw["model"]);
      if (!model || (raw["previousId"] !== undefined && !boundedString(raw["previousId"], MAX_ID_CHARS))) return undefined;
      return { kind: "saveExtra", model, ...(raw["previousId"] !== undefined ? { previousId: raw["previousId"] } : {}) };
    }
    case "removeExtra":
    case "resetOverride":
      return boundedString(raw["modelId"], MAX_ID_CHARS) ? { kind: raw["kind"], modelId: raw["modelId"] } : undefined;
    case "saveOverride": {
      const override = parseOverride(raw["override"]);
      return override && boundedString(raw["modelId"], MAX_ID_CHARS) ? { kind: "saveOverride", modelId: raw["modelId"], override } : undefined;
    }
    case "setRoute":
      return boundedString(raw["baseUrl"], MAX_TEXT_CHARS) ? { kind: "setRoute", baseUrl: raw["baseUrl"] } : undefined;
    case "stopRouting":
      return { kind: "stopRouting" };
    default:
      return undefined;
  }
}

type SaveExtraChange = Extract<BuiltinModelsChange, { kind: "saveExtra" }>;

/** `change` with `api` as its model's API, none when undefined. */
function withModelApi(change: SaveExtraChange, api: string | undefined): SaveExtraChange {
  const { api: _sent, ...model } = change.model;
  return { ...change, model: api === undefined ? model : { ...model, api } };
}

// Previews held for an Import; the oldest goes past this many.
const MAX_HELD_IMPORTS = 4;
const CREDENTIAL_CHECK_DEBOUNCE_MS = 150;

type PiProviderStatusMessage = Extract<ExtensionToWebviewMessage, { type: "providerAuthStatusChanged" }>;

/** What a publication reads as one device's client: each built-in row's credential line and pi's other providers' statuses. */
interface DeviceRead {
  credentials: Map<SettingsAccountId, LocalizedText>;
  statuses: PiProviderStatusMessage[];
}

/** An error's name for the log; its message can quote a response body, a key or a keyring path. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "error";
}

/** Whether two addresses share an origin; an address that does not parse shares none. */
function sameOriginOf(a: string, b: string): boolean {
  if (!URL.canParse(a.trim()) || !URL.canParse(b.trim())) return false;
  const origin = new URL(a.trim()).origin;
  return origin !== "null" && origin === new URL(b.trim()).origin;
}

function isProbeAction(value: unknown): value is UserModelProbeAction {
  return value === "test" || value === "fetch";
}

function isProviderCatalogFilter(value: unknown): value is ProviderCatalogFilter {
  return typeof value === "string" && (PROVIDER_CATALOG_FILTERS as readonly string[]).includes(value);
}

// A provider's model list fetched when its catalog opens; past this the page shows the fetch error.
const CATALOG_REFRESH_TIMEOUT_MS = 30_000;

export interface UserModelHandlers {
  handlers: Partial<HandlerRegistry>;
  /** `userModelsState` for a settings view that (re)mounted, from the same publisher; `view` is the attached view that asked. */
  postState: (host: PanelHost, view?: AttachedView) => void;
}

/**
 * The user's model providers in Models & accounts: the one publisher of `userModelsState`, the provider writes, their secrets
 * and the endpoint probes. A remote engine answers reads and Add to <host>, and takes writes only from its host tab (`refusedHere`).
 */
export function createUserModelHandlers(deps: HandlerDependencies): UserModelHandlers {
  const { postMessage, getPanels, platform } = deps;
  const remote = platform.remote !== undefined;
  // a remote engine changes its own list only for the settings overlay's host tab, as it writes its machine settings only from there
  const refusedHere = (): boolean => remote && settingsViewScope() !== "machine";
  // each preview's parse, and the ids that already had a definition when it was shown
  const heldImports = new Map<string, { file: ImportedFile; existing: ReadonlySet<string> }>();
  const huggingFaceUrl = deps.huggingFaceUrl ?? HUGGING_FACE_URL;

  // the llama.cpp routers of this computer's models.json and the one publisher of each one's llamaRouterState
  // a router step can end after the runtime retired, which then takes no more writes or states
  const routers = remote ? undefined : new LlamaRouters<PanelHost>({
    syncModels: async (providerId, models, serverUrl) => {
      const runtime = PiRuntime.unlessRetired();
      if (!runtime) return;
      await runtime.changeUserModels(() => runtime.userModels.setRouterModels(providerId, models, serverUrl).then(() => undefined));
    },
    modelStates: (providerId, states) => {
      const runtime = PiRuntime.unlessRetired();
      if (!runtime) return;
      runtime.setRouterModelStates(providerId, states);
      for (const [, instance] of getPanels()) instance.session.publishAvailableModels();
    },
    summaryChanged: () => {
      publishUserModels().catch((err: unknown) => log("[UserModels] publishing the providers failed: %s", errorName(err)));
    },
    publish: (state, hosts) => {
      for (const host of hosts) postMessage(host, { type: "llamaRouterState", state });
    },
    livePanels: () => new Set(getPanels().keys()),
    ...(deps.attachedViews ? { liveViews: () => new Set<object>(deps.attachedViews!()) } : {}),
    // this computer's ambient token, read at each search and never kept
    huggingFace: { baseUrl: huggingFaceUrl, token: () => findHuggingFaceToken(process.env, os.homedir()) },
  });
  if (routers) deps.subscriptions.push({ dispose: () => routers.dispose() });

  /** Points the routers at the router providers of the snapshot pi loaded. */
  function configureRouters(): void {
    if (!routers || !PiRuntime.exists) return;
    const runtime = PiRuntime.get();
    const current = runtime.userModels.current;
    const viaHost = platform.endpointViaHost;
    routers.configure(routerProviders(current, runtime.builtinProviderIds).flatMap(({ providerId, serverUrl, provider }) => {
      const models = Array.isArray(provider["models"]) ? (provider["models"] as unknown[]).filter(isRecord) : [];
      const entry = current === undefined ? undefined : sidecarEntryOf(current, providerId);
      const location = entry?.location;
      // a router on a host is managed only through that host's engine, never from this machine
      if (location?.kind === "host" && viaHost === undefined) return [];
      const route = location?.kind === "host" && viaHost !== undefined ? { hostId: location.hostId, fetchImpl: viaHostFetch(location.hostId, providerId, viaHost, "probe") } : {};
      return [{
        providerId,
        serverUrl,
        ...route,
        apiKey: () => routerRequestKey(providerId, serverUrl),
        names: new Map(models.flatMap((model): [string, string][] => (typeof model["id"] === "string" && typeof model["name"] === "string" ? [[model["id"], escapeControlText(model["name"])]] : []))),
      }];
    }));
  }

  /** A router's key at each call, as a chat request to it resolves it, only while models.json still puts the router at `serverUrl`. */
  function routerRequestKey(providerId: string, serverUrl: string): Promise<string | undefined> {
    const runtime = PiRuntime.get();
    const current = runtime.userModels.current;
    const provider = current === undefined ? undefined : own(current.config.providers, providerId);
    const address = provider?.["baseUrl"];
    if (current === undefined || typeof address !== "string" || normalizeRouterUrl(address) !== serverUrl) return Promise.resolve(undefined);
    return userProviderRequestKey({
      runtime: runtime.modelRuntime,
      providerId,
      entry: sidecarEntryOf(current, providerId),
      definition: provider,
      storedKey: () => platform.secrets.get(userModelSecretKey(providerId, { kind: "apiKey" })),
    });
  }

  /** Discovery of every router, as a settings view opening asks it; a user's message is the only thing that starts one. */
  function discoverRouters(): void {
    if (!routers || !PiRuntime.exists) return;
    configureRouters();
    for (const { providerId } of routerProviders(PiRuntime.get().userModels.current, PiRuntime.get().builtinProviderIds)) {
      routers.refresh(providerId).catch((err: unknown) => log("[UserModels] discovering a llama.cpp router failed: %s", errorName(err)));
    }
  }

  /**
   * A router draft as Settings writes it: pi's chat URL below the server root, the API and compat pi's llama.cpp provider uses,
   * and the models the definition holds while the address keeps its origin (discovery replaces them); undefined for a bad root.
   * Its key, as an endpoint's, is the one `llama-server --api-key` checks. The router form edits no header, compat flag or
   * model, so the definition's own stay as written.
   */
  function routerDraft(draft: UserModelProviderDraft): UserModelProviderDraft | undefined {
    const serverUrl = baseUrlRefusal(draft.baseUrl) === undefined ? normalizeRouterUrl(draft.baseUrl) : undefined;
    if (serverUrl === undefined) return undefined;
    const baseUrl = routerChatUrl(serverUrl);
    const saved = draft.isNew ? undefined : savedProvider(draft.id);
    const current = PiRuntime.get().userModels.current;
    const provider = saved === undefined || current === undefined ? undefined : own(current.config.providers, draft.id);
    const prior = saved?.baseUrl === baseUrl ? provider?.["models"] : undefined;
    const models = Array.isArray(prior) ? prior.flatMap((raw): UserModelDraftModel[] => {
      const model = parseModel(raw);
      return model ? [{ ...model, originalId: model.id }] : [];
    }) : [];
    const fileHeaders = isRecord(provider?.["headers"]) ? provider["headers"] : {};
    const headers = Object.entries(fileHeaders).flatMap(([name, value]): UserModelHeaderDraft[] => (typeof value === "string" ? [{ name, secret: false, value: headerValueForView(name, value) }] : []));
    const compat = { ...ROUTER_CHAT_COMPAT, ...(isRecord(provider?.["compat"]) ? provider["compat"] : {}) };
    const authHeader = draft.authHeader ?? (typeof provider?.["authHeader"] === "boolean" ? provider["authHeader"] : undefined);
    return { ...draft, baseUrl, api: "openai-completions", headers, compat, models, router: "llama.cpp", ...(authHeader !== undefined ? { authHeader } : {}) };
  }

  /** The credential pi sends with each supporting account's requests now (`builtinCredential`). */
  async function builtinCredentials(): Promise<Map<SettingsAccountId, LocalizedText>> {
    const runtime = PiRuntime.get();
    const statuses = new Map<SettingsAccountId, Awaited<ReturnType<typeof providerAuthStatus>>>();
    for (const { account } of BUILTIN_ACCOUNTS) if (isAccountProviderId(account)) statuses.set(account, await providerAuthStatus(platform, account));
    const inputs = {
      claudeMode: runtime.getClaudeAuthStatus().mode,
      openai: runtime.getOpenAIAuthStatus(),
      preferOpenAIApiKey: runtime.preferOpenAIApiKey(),
      externalKeySource: (provider: string) => runtime.externalKeySource(provider),
      providerStatus: (account: SettingsAccountId) => statuses.get(account),
    };
    return new Map(BUILTIN_ACCOUNTS.map(({ account }) => [account, builtinCredential(account, inputs)]));
  }

  /** `providerAuthStatusChanged` of every one of pi's other providers; empty while pi's model runtime does not exist. */
  async function piProviderStatuses(): Promise<PiProviderStatusMessage[]> {
    const runtime = PiRuntime.get();
    const modelRuntime = runtime.modelRuntime;
    if (!modelRuntime) return [];
    const keys = new Set(await platform.secrets.keys());
    const signIns = readProviderSignIns(runtime.agentDir);
    return piProviders(modelRuntime, runtime.builtinProviderIds).map((provider): PiProviderStatusMessage => ({
      type: "providerAuthStatusChanged",
      ...piProviderAuthStatus(provider.id, modelRuntime.getProviderAuthStatus(provider.id), {
        keyStored: keys.has(piProviderSecretKey(provider.id)),
        signIn: signIns?.[provider.id],
        envVars: runtime.providerEnvVars(provider.id),
      }),
    }));
  }

  /** pi's other providers as Settings lists them, or the chooser's error when they could not be read. */
  function piProviderList(modelRuntime: ModelRuntime | null, applied: UserModelsApplied, keys: ReadonlySet<string>): UserModelsStateInputs["piProviders"] {
    const error = l("Couldn't load pi's providers.");
    if (!modelRuntime) {
      log("[UserModels] pi's providers could not be read: pi's model runtime did not start");
      return { error };
    }
    const runtime = PiRuntime.get();
    const signIns = readProviderSignIns(runtime.agentDir);
    try {
      return {
        rows: piProviderRows(modelRuntime, runtime.builtinProviderIds, {
          keyStored: (id) => keys.has(piProviderSecretKey(id)),
          signedIn: (id) => signIns?.[id]?.type === "oauth",
          shown: applied.sidecar?.shown ?? {},
          envVars: (id) => runtime.providerEnvVars(id),
        }),
      };
    } catch (err) {
      log("[UserModels] pi's providers could not be read: %s", errorName(err));
      return { error };
    }
  }

  /** The device-dependent parts of a publication, read as the client of the pin it runs in (`forEachDevice`). */
  async function deviceRead(): Promise<DeviceRead> {
    return { credentials: await builtinCredentials(), statuses: await piProviderStatuses() };
  }

  /** `state` with each built-in row's credential line as one device reads it. */
  function withCredentials(state: UserModelsState, credentials: Map<SettingsAccountId, LocalizedText>): UserModelsState {
    return { ...state, builtins: state.builtins.map((row) => ({ ...row, credential: credentials.get(row.account)! })) };
  }

  async function buildState(credential: Map<SettingsAccountId, LocalizedText>): Promise<UserModelsState> {
    const runtime = PiRuntime.get();
    const modelRuntime = await runtime.modelRuntimeReady();
    const applied = runtime.userModels.current ?? (await runtime.userModels.applyModelsFile());
    const keys = new Set(await platform.secrets.keys());
    const piModel = (provider: string, id: string) => modelRuntime?.getModel(provider, id);
    configureRouters();
    return buildUserModelsState(applied, {
      routerSummary: (id) => routers?.summary(id),
      chatApis: runtime.chatApis,
      builtinIds: runtime.builtinProviderIds,
      extensionIds: modelRuntime ? extensionProviderIds(modelRuntime) : new Set(),
      apiKeyStored: (id) => keys.has(userModelSecretKey(id, { kind: "apiKey" })),
      headerStored: (id, name) => keys.has(userModelSecretKey(id, { kind: "header", name })),
      piModel,
      piErrors: piProviderErrors(modelRuntime?.getError(), Object.keys(applied.config.providers)),
      builtins: builtinProvidersState(applied, {
        catalog: DEFAULT_MODELS,
        baseModel: (provider, id) => runtime.builtinModel(provider, id),
        piModel,
        credential: (account) => credential.get(account)!,
        apiBases: (provider) => runtime.builtinApiBases(provider),
      }),
      piProviders: piProviderList(modelRuntime, applied, keys),
      extensionProviders: modelRuntime ? extensionProviderRows(modelRuntime, runtime.extensionInputs()) : [],
      scope: remote ? { kind: "host", hostName: os.hostname() } : { kind: "thisComputer" },
      locations: locations(),
    });
  }

  /** The Location field's choices: this computer's saved hosts on desktop; none in VS Code or in a host's own list. */
  function locations(): UserModelsState["locations"] {
    if (platform.appInfo.host === "vscode") return { unavailable: l("Needs the Damocles desktop app") };
    return { hosts: remote ? [] : PiRuntime.get().modelHosts().map(({ id, name }) => ({ id, name })) };
  }

  /** Why a draft may not take `location` here: only Direct outside the desktop app and in a host's own list, and only a saved host. */
  function locationRefusalOf(location: EndpointLocation): LocalizedText | undefined {
    if (location.kind === "direct") return undefined;
    const choices = locations();
    if ("unavailable" in choices) return choices.unavailable;
    if (remote) return l("A host's own list holds only endpoints its host reaches directly.");
    if (location.kind === "host" && !choices.hosts.some((host) => host.id === location.hostId)) return l("This host is no longer in your Remote hosts list.");
    return undefined;
  }

  /** The state a remote chat's User tab shows: this computer's list with that chat's host's reasons. */
  function remoteChatState(state: UserModelsState, chat: NonNullable<AttachedView["remoteChat"]>): UserModelsState {
    const runtime = PiRuntime.get();
    return remoteChatModelsState(state, chat, runtime.hostModelVerdicts(chat.hostId), runtime.modelHosts(), os.hostname(), runtime.relayedUserIds(), runtime.templateVarIds());
  }

  /** Posts `state` to each attached remote chat User tab, or only to `only`. */
  function postRemoteChatStates(state: UserModelsState, only?: AttachedView): void {
    if (remote) return;
    const views = only ? [only] : deps.attachedViews?.() ?? [];
    for (const view of views) {
      if (view.remoteChat !== undefined) view.post({ type: "userModelsState", state: remoteChatState(state, view.remoteChat) });
    }
  }

  /** What the published state and statuses say about credentials, so an account change republishes only when it differs. */
  function credentialDigest(credentials: Map<SettingsAccountId, LocalizedText>, statuses: readonly ExtensionToWebviewMessage[]): string {
    return JSON.stringify([[...credentials], statuses]);
  }

  // this computer's credential digest as the last broadcast left it; a post to one panel sets it only before any broadcast
  let publishedCredentials: string | undefined;
  // each device's pi provider statuses as the last broadcast left them, by provider; a device is absent until it asked or a broadcast ran
  const broadcastStatuses = new Map<string, Map<string, string>>();

  /**
   * One publication of `userModelsState`, with the `providerAuthStatusChanged` of pi's other providers after it: to `host`, every
   * status; else to every panel and the settings views attached to them, each status that changed since the last broadcast. On a
   * daemon's core each device's views get the credential lines and statuses read as that device's client, and a broadcast with
   * `clientId` reaches that device's views alone.
   */
  async function publication(host: PanelHost | undefined, view: AttachedView | undefined, clientId?: string): Promise<void> {
    const targets = host ? [host] : [...getPanels()].map(([, instance]) => (clientId === undefined ? instance.host : deviceHost(instance.host, clientId)));
    // one read per device, which every panel that device shows shares
    const reads = new Map<string, Promise<DeviceRead>>();
    const deliveries = await Promise.all(targets.flatMap((target) => forEachDevice(platform.remote, target, (device) => {
      const key = device.clientId ?? "";
      let read = reads.get(key);
      if (read === undefined) {
        read = deviceRead();
        reads.set(key, read);
      }
      return read.then((got) => ({ device, key, got }));
    })));
    const own = deliveries[0]?.got ?? (await deviceRead());
    const state = await buildState(own.credentials);
    const posted = new Map<string, readonly PiProviderStatusMessage[]>();
    for (const [key, read] of reads) {
      const { statuses } = await read;
      const current = new Map(statuses.map((status) => [status.provider, JSON.stringify(status)]));
      const since = broadcastStatuses.get(key);
      if (host !== undefined) {
        posted.set(key, statuses);
        if (since === undefined) broadcastStatuses.set(key, current);
        continue;
      }
      // a device absent here has asked nothing yet, and gets every status when it asks on opening
      posted.set(key, since === undefined ? [] : statuses.filter((status) => since.get(status.provider) !== current.get(status.provider)));
      broadcastStatuses.set(key, current);
    }
    const digest = credentialDigest(own.credentials, own.statuses);
    if (host === undefined && clientId === undefined) publishedCredentials = digest;
    else publishedCredentials ??= digest;
    for (const { device, key, got } of deliveries) {
      postMessage(device, { type: "userModelsState", state: got === own ? state : withCredentials(state, got.credentials) });
      for (const status of posted.get(key) ?? []) postMessage(device, status);
    }
    if (host === undefined) postRemoteChatStates(state);
    else if (view !== undefined) postRemoteChatStates(state, view);
  }

  // publications run one at a time in the order asked, so an earlier read never posts over a later one
  let publishing: Promise<void> = Promise.resolve();
  // a broadcast asked for while another waits to start is that one
  let pendingBroadcast: Promise<void> | undefined;
  // a daemon's core: each device's broadcast that waits to start, which a broadcast to that device asked meanwhile joins
  const pendingDevices = new Map<string, Promise<void>>();
  // a user models change waits for the next broadcast to start, which republishes each panel's model list and settings
  let modelsChanged = false;

  /** `userModelsState`'s one publisher: to `host` (and `view`, the attached view that asked), else to every panel. */
  function publishUserModels(host?: PanelHost, view?: AttachedView): Promise<void> {
    if (host === undefined && pendingBroadcast !== undefined) return pendingBroadcast;
    const run = publishing.then(() => {
      if (host === undefined) {
        pendingBroadcast = undefined;
        if (modelsChanged) {
          modelsChanged = false;
          panelsFollowModels();
        }
      }
      return publication(host, view);
    });
    publishing = run.catch(() => undefined);
    if (host === undefined) pendingBroadcast = run;
    return run;
  }

  /** On a daemon's core, a broadcast to `clientId`'s views alone, for a change of that device's own credentials. */
  function publishDeviceUserModels(clientId: string): Promise<void> {
    const pending = pendingBroadcast ?? pendingDevices.get(clientId);
    if (pending !== undefined) return pending;
    const run = publishing.then(() => {
      pendingDevices.delete(clientId);
      return publication(undefined, undefined, clientId);
    });
    publishing = run.catch(() => undefined);
    pendingDevices.set(clientId, run);
    return run;
  }

  /** Each panel's model list, and its settings, whose stored efforts of user models are checked against the models listed now. */
  function panelsFollowModels(): void {
    configureRouters();
    for (const [, instance] of getPanels()) {
      instance.session.publishAvailableModels();
      deps.settingsManager.sendCurrentSettings(instance.host, instance.permissionHandler, instance.folder)
        .catch((err: unknown) => log("[UserModels] republishing the settings failed: %s", errorName(err)));
    }
  }

  // a remote engine publishes its own list too, which the host tab shows, and its relayed models' changes reach every chat's list
  const unsubscribe = PiRuntime.onUserModelsChange(() => {
    modelsChanged = true;
    publishUserModels().catch((err: unknown) => log("[UserModels] publishing the providers failed: %s", errorName(err)));
  });
  deps.subscriptions.push({ dispose: unsubscribe });
  if (remote) {
    // a device's own credentials change only its views' credential lines and statuses
    const stop = PiRuntime.onAuthFileChange((_keySynced, clientId) => {
      // a publication without pi's model runtime would start init, which a credential change never does
      if (clientId === undefined || !PiRuntime.get().modelRuntime) return;
      publishDeviceUserModels(clientId).catch((err: unknown) => log("[UserModels] republishing a device's credentials failed: %s", errorName(err)));
    });
    deps.subscriptions.push({ dispose: stop });
  } else {
    let credentialTimer: NodeJS.Timeout | null = null;
    const credentialsMayHaveChanged = (): void => {
      if (credentialTimer) clearTimeout(credentialTimer);
      credentialTimer = setTimeout(() => {
        credentialTimer = null;
        if (!PiRuntime.exists || publishedCredentials === undefined) return;
        deviceRead()
          .then(({ credentials, statuses }) => (credentialDigest(credentials, statuses) === publishedCredentials ? undefined : publishUserModels()))
          .catch((err: unknown) => log("[UserModels] republishing after a credential change failed: %s", errorName(err)));
      }, CREDENTIAL_CHECK_DEBOUNCE_MS);
    };
    const stops = [
      PiRuntime.onClientAuthChange(credentialsMayHaveChanged),
      PiRuntime.onAuthFileChange(credentialsMayHaveChanged),
      PiRuntime.onOpenAICredentialChange(credentialsMayHaveChanged),
      PiRuntime.onCustomProvidersSynced(credentialsMayHaveChanged),
    ];
    deps.subscriptions.push(
      { dispose: () => { for (const stop of stops) stop(); if (credentialTimer) clearTimeout(credentialTimer); } },
      platform.settings.onDidChange(OPENAI_PREFER_API_KEY_SETTING, credentialsMayHaveChanged),
      ...KEY_PROVIDER_IDS.map((provider) => platform.settings.onDidChange(preferApiKeySetting(provider), credentialsMayHaveChanged)),
    );
  }

  /** Built-in and extension provider ids: their models.json entries only adjust a provider no user definition owns. */
  function reservedProviderIds(): Set<string> {
    const runtime = PiRuntime.get();
    return new Set([...runtime.builtinProviderIds, ...(runtime.modelRuntime ? extensionProviderIds(runtime.modelRuntime) : [])]);
  }

  /** Who already holds `id`, by display name, for a new endpoint that would take it. */
  function idOwner(id: string): string | undefined {
    const runtime = PiRuntime.get();
    const current = runtime.userModels.current;
    const provider = current === undefined ? undefined : own(current.config.providers, id);
    if (provider) return typeof provider["name"] === "string" ? provider["name"] : id;
    if (isAccountProviderId(id)) return ACCOUNT_PROVIDER_NAMES[id];
    if (runtime.builtinProviderIds.has(id)) return runtime.modelRuntime?.getProvider(id)?.name ?? id;
    if (runtime.modelRuntime?.getRegisteredProviderIds().includes(id)) return runtime.modelRuntime.getProvider(id)?.name ?? id;
    return undefined;
  }

  function pickerCount(providerId: string): number {
    return PiRuntime.get().userModelInfos().filter((info) => info.origin?.provider === providerId && info.unavailable === undefined).length;
  }

  /** The saved provider's base URL and sidecar entry, before a save changes them. */
  function savedProvider(id: string): { baseUrl: string | undefined; entry: SidecarEntry | undefined } | undefined {
    const current = PiRuntime.get().userModels.current;
    const provider = current === undefined ? undefined : own(current.config.providers, id);
    if (current === undefined || provider === undefined) return undefined;
    return { baseUrl: typeof provider["baseUrl"] === "string" ? provider["baseUrl"] : undefined, entry: sidecarEntryOf(current, id) };
  }

  /** Whether a save keeps the stored secrets its draft leaves undefined: only at the origin and Location they were saved for. */
  function secretsKeptBy(draft: UserModelProviderDraft, saved: ReturnType<typeof savedProvider>): boolean {
    return !draft.isNew && secretsBoundTo(saved?.entry, { baseUrl: draft.baseUrl.trim() }, draft.location);
  }

  /** Runs `change` on the credential store, whose error text can name a keyring path: the view gets fixed text, the log its name. */
  async function changeSecrets<T>(change: () => Promise<T>): Promise<T> {
    try {
      return await change();
    } catch (err) {
      log("[UserModels] changing the credential store failed: %s", err instanceof Error ? err.name : "error");
      throw new UserModelSaveRefused([{ message: l("Couldn't update your system's credential store.") }]);
    }
  }

  /** The draft's secrets into the store: a new endpoint starts with none of an earlier provider of its id, and only `kept` keeps those the draft leaves undefined. */
  async function storeSecrets(draft: UserModelProviderDraft, saved: ReturnType<typeof savedProvider>, kept: boolean): Promise<void> {
    const secrets = platform.secrets;
    if (draft.isNew) for (const key of userModelSecretKeysOf(draft.id, await secrets.keys())) await secrets.delete(key);
    const apiKeySlot = userModelSecretKey(draft.id, { kind: "apiKey" });
    if (draft.keyless || draft.apiKey === null || draft.apiKey === "" || (draft.apiKey === undefined && !kept)) await secrets.delete(apiKeySlot);
    else if (typeof draft.apiKey === "string") await secrets.store(apiKeySlot, draft.apiKey);
    const secretNames = new Set(draft.headers.filter((h) => h.secret).map((h) => h.name));
    for (const header of draft.headers) {
      if (!header.secret) continue;
      const slot = userModelSecretKey(draft.id, { kind: "header", name: header.name });
      if (header.value !== undefined) await secrets.store(slot, header.value);
      else if (!kept) await secrets.delete(slot);
    }
    for (const name of saved?.entry?.secretHeaderNames ?? []) {
      if (!secretNames.has(name)) await secrets.delete(userModelSecretKey(draft.id, { kind: "header", name }));
    }
  }

  /** The API a saved GitHub Copilot extra keeps: its entry's while the id stays; none after a rename, since that one served the other model. */
  function keptCopilotApi(change: SaveExtraChange): string | undefined {
    if (change.previousId === undefined) return change.model.api;
    if (change.previousId !== change.model.id.trim()) return undefined;
    return copilotExtras().find((model) => model.id === change.previousId)?.api;
  }

  function copilotEntry(): Record<string, unknown> | undefined {
    const current = PiRuntime.get().userModels.current;
    return current === undefined ? undefined : own(current.config.providers, COPILOT_PROVIDER_ID);
  }

  const copilotExtras = (): UserModelDefinitionModel[] => extrasOf(copilotEntry());

  /** Copilot's own answer for an extra that a save would leave without an API; nothing is asked for a change the save refuses. */
  async function askedCopilotApi(change: SaveExtraChange, errorsOf: (extraIds: ReadonlySet<string>) => UserModelFieldError[]): Promise<string | undefined> {
    const named = keptCopilotApi(change) !== undefined || copilotEntry()?.["api"] !== undefined;
    const modelRuntime = PiRuntime.get().modelRuntime;
    if (named || !modelRuntime || errorsOf(new Set(copilotExtras().map((model) => model.id))).length > 0) return undefined;
    return copilotModelApi(modelRuntime, change.model.id.trim());
  }

  function failure(err: unknown): UserModelFieldError[] {
    if (err instanceof UserModelSaveRefused) return err.errors;
    log("[UserModels] a write failed: %s", err instanceof Error ? err.name : "error");
    return [{ message: errorTextOf(err) }];
  }

  const malformed = (): UserModelFieldError[] => [{ message: l("The settings view sent a request Damocles could not read.") }];

  /**
   * A probe's target with every secret the form left undefined filled from the store of its saved provider, only while the probe
   * reaches the origin from the Location they were saved for: a redirect's "Use <origin>", a typo or another machine gets none.
   */
  async function resolveProbeTarget(target: UserModelProbeTarget, location: EndpointLocation): Promise<ResolvedProbeTarget> {
    const entry = target.providerId === undefined ? undefined : savedProvider(target.providerId)?.entry;
    const saved = secretsBoundTo(entry, { baseUrl: target.baseUrl }, location) ? target.providerId : undefined;
    const stored = (slot: UserModelSecretSlot): Promise<string | undefined> => (saved === undefined ? Promise.resolve(undefined) : platform.secrets.get(userModelSecretKey(saved, slot)));
    const apiKey = target.apiKey === undefined ? await stored({ kind: "apiKey" }) : target.apiKey ?? undefined;
    const headers: Record<string, string> = {};
    for (const header of target.headers) {
      const value = header.secret && header.value === undefined ? await stored({ kind: "header", name: header.name }) : header.value;
      if (value !== undefined) headers[header.name] = value;
    }
    return {
      preset: target.preset,
      baseUrl: target.baseUrl,
      api: target.api,
      ...(target.authHeader !== undefined ? { authHeader: target.authHeader } : {}),
      ...(apiKey !== undefined && apiKey !== "" ? { apiKey } : {}),
      headers,
    };
  }

  /** A saved provider's location in the snapshot pi loaded; undefined for an unsaved draft or a stale entry. */
  function savedLocation(providerId: string | undefined): EndpointLocation | undefined {
    const current = PiRuntime.get().userModels.current;
    if (providerId === undefined || current === undefined || current.stale.includes(providerId)) return undefined;
    const location = sidecarEntryOf(current, providerId)?.location;
    return location?.kind === "unknown" ? undefined : location;
  }

  /** Where a probe's endpoint lives and the saved definition it probes there: the form's location, else the saved provider's, else Direct. */
  function probeTarget(target: UserModelProbeTarget): { location: EndpointLocation; definitionId?: string } {
    const saved = savedLocation(target.providerId);
    const location = target.location ?? saved ?? { kind: "direct" };
    // the saved definition names the probe only while the form keeps it on the same host and origin; a draft's location names none
    const savedBaseUrl = target.providerId === undefined ? undefined : savedProvider(target.providerId)?.baseUrl;
    const same = saved?.kind === "host" && location.kind === "host" && saved.hostId === location.hostId && savedBaseUrl !== undefined && sameOriginOf(savedBaseUrl, target.baseUrl);
    return same && target.providerId !== undefined ? { location, definitionId: target.providerId } : { location };
  }

  /**
   * How a probe or router call reaches an endpoint at `location` (docs/custom-models.md "Reach"): from this machine, or for a host's endpoint through
   * that host's engine, which keeps the probe's limits; a host not attached now, or a host outside the desktop app, refuses.
   * `definitionId` names a saved definition located there, absent only for an unsaved draft.
   */
  function hostRoute(location: EndpointLocation, definitionId: string | undefined): { fetchImpl?: typeof fetch } | { refusal: LocalizedText } {
    if (location.kind !== "host") return {};
    const viaHost = platform.endpointViaHost;
    if (viaHost === undefined) return { refusal: l("Needs the Damocles desktop app") };
    const host = PiRuntime.get().modelHosts().find((known) => known.id === location.hostId);
    if (host?.connected !== true) return { refusal: host?.needsUpdate ? l("Needs a newer Damocles on {0}", host.name) : l("{0} is not connected", host?.name ?? location.hostId) };
    return { fetchImpl: viaHostFetch(location.hostId, definitionId, viaHost, "probe") };
  }

  /** A read: a remote engine answers its own list, which only the host tab changes. The routers are those of the models it read. */
  function postState(host: PanelHost, view?: AttachedView): void {
    void publishUserModels(host, view)
      .catch((err: unknown) => log("[UserModels] publishing the providers failed: %s", errorName(err)))
      .then(discoverRouters);
  }

  const handlers: Partial<HandlerRegistry> = {
    requestUserModels: (msg, ctx) => {
      if (msg.type !== "requestUserModels") return;
      postState(ctx.reply, ctx.view);
    },

    addUserModelToHost: async (msg, ctx) => {
      if (msg.type !== "addUserModelToHost") return;
      const provider = msg.provider;
      const reply = (error?: LocalizedText): void =>
        postMessage(ctx.reply, { type: "addUserModelToHostResult", provider: boundedString(provider, MAX_ID_CHARS) ? provider : "", ok: error === undefined, ...(error ? { error } : {}) });
      if (!boundedString(provider, MAX_ID_CHARS)) return reply(malformed()[0]!.message);
      try {
        // the device that asked: its relayed entry is what this host's list takes
        reply(await PiRuntime.get().addRelayedBuiltinToHost(platform.remote?.clients.actor(), provider));
      } catch (err) {
        log("[UserModels] adding a device's models to this host's list failed: %s", errorName(err));
        reply(errorTextOf(err));
      }
    },

    saveUserModelProvider: async (msg, ctx) => {
      if (msg.type !== "saveUserModelProvider") return;
      const { requestId } = msg;
      const ack = (errors: UserModelFieldError[], saved?: LocalizedText): void =>
        postMessage(ctx.reply, { type: "saveUserModelProviderAck", requestId, ok: errors.length === 0, errors, ...(saved ? { saved } : {}) });
      if (refusedHere()) return ack([{ message: remoteRefusal() }]);
      const parsed = parseProviderDraft(msg.draft);
      if (!parsed) return ack(malformed());
      // a new endpoint under such an id gets the form's "already used by" from validation
      if (!parsed.isNew && reservedProviderIds().has(parsed.id)) return ack([{ message: l("This provider's credentials are set in its own account row.") }]);
      const locationRefusal = locationRefusalOf(parsed.location);
      if (locationRefusal) return ack([{ field: "location", message: locationRefusal }]);
      const runtime = PiRuntime.get();
      const draft = parsed.router === undefined ? parsed : routerDraft(parsed);
      if (!draft) return ack([{ field: "baseUrl", message: baseUrlRefusal(parsed.baseUrl) ?? l("Enter an address that starts with http:// or https://.") }]);
      try {
        await runtime.modelRuntimeReady();
        await runtime.changeUserModels(async () => {
          await runtime.userModels.applyModelsFile();
          const saved = draft.isNew ? undefined : savedProvider(draft.id);
          const kept = secretsKeptBy(draft, saved);
          const keys = new Set(await changeSecrets(() => platform.secrets.keys()));
          await runtime.userModels.saveProvider(draft, {
            idOwner,
            // after a move to another origin or Location a secret header asks for its value again
            secretHeaderStored: (name) => kept && keys.has(userModelSecretKey(draft.id, { kind: "header", name })),
          });
          await changeSecrets(() => storeSecrets(draft, saved, kept));
        });
      } catch (err) {
        return ack(failure(err));
      }
      if (draft.router !== undefined && routers) {
        // a saved router's models come from its discovery, which Save, a user's message, starts
        configureRouters();
        await routers.refresh(draft.id).catch((err: unknown) => log("[UserModels] discovering a saved llama.cpp router failed: %s", errorName(err)));
      }
      const count = pickerCount(draft.id);
      ack([], count === 1 ? l("Saved. 1 model is in the picker.") : l("Saved. {0} models are in the picker.", count));
    },

    deleteUserModelProvider: async (msg, ctx) => {
      if (msg.type !== "deleteUserModelProvider") return;
      const { requestId } = msg;
      const ack = (errors: UserModelFieldError[]): void => postMessage(ctx.reply, { type: "deleteUserModelProviderAck", requestId, ok: errors.length === 0, errors });
      if (refusedHere()) return ack([{ message: remoteRefusal() }]);
      if (!boundedString(msg.providerId, MAX_ID_CHARS)) return ack(malformed());
      const runtime = PiRuntime.get();
      try {
        // the extension ids and the APIs the rest of the file is checked against are pi's
        await runtime.modelRuntimeReady();
        if (reservedProviderIds().has(msg.providerId)) return ack([{ message: l("This provider's credentials are set in its own account row.") }]);
        await runtime.changeUserModels(async () => {
          await runtime.userModels.deleteProvider(msg.providerId);
          await changeSecrets(async () => {
            for (const key of userModelSecretKeysOf(msg.providerId, await platform.secrets.keys())) await platform.secrets.delete(key);
          });
        });
      } catch (err) {
        return ack(failure(err));
      }
      ack([]);
    },

    saveUserModelsText: async (msg, ctx) => {
      if (msg.type !== "saveUserModelsText") return;
      const { requestId } = msg;
      const ack = (errors: UserModelFieldError[], saved?: LocalizedText, digest?: string): void =>
        postMessage(ctx.reply, { type: "saveUserModelsTextAck", requestId, ok: errors.length === 0, errors, ...(saved ? { saved } : {}), ...(digest !== undefined ? { digest } : {}) });
      if (refusedHere()) return ack([{ message: remoteRefusal() }]);
      if (!boundedText(msg.text) || !boundedString(msg.baseDigest, MAX_ID_CHARS)) return ack(malformed());
      const runtime = PiRuntime.get();
      try {
        await runtime.modelRuntimeReady();
        await runtime.changeUserModels(() => runtime.userModels.saveText(msg.text, msg.baseDigest).then(() => undefined));
      } catch (err) {
        return ack(failure(err));
      }
      const count = runtime.userModelInfos().length;
      ack([], count === 1 ? l("Saved. 1 model is in the picker.") : l("Saved. {0} models are in the picker.", count), modelsTextDigest(stripBom(msg.text)));
    },

    requestUserModelsText: async (msg, ctx) => {
      if (msg.type !== "requestUserModelsText") return;
      const reply = (text: string, error?: LocalizedText, digest?: string): void =>
        postMessage(ctx.reply, { type: "userModelsText", requestId: msg.requestId, text, ...(digest !== undefined ? { digest } : {}), ...(error ? { error } : {}) });
      if (refusedHere()) return reply("", remoteRefusal());
      try {
        const read = await PiRuntime.get().userModels.readText();
        if (read.kind === "text") reply(read.text, undefined, read.digest);
        else reply("", l("Damocles could not read models.json."));
      } catch (err) {
        log("[UserModels] reading models.json for the editor failed: %s", err instanceof Error ? err.name : "error");
        reply("", errorTextOf(err));
      }
    },

    checkUserModelsText: async (msg, ctx) => {
      if (msg.type !== "checkUserModelsText") return;
      const reply = (problems: { line: number; column: number; message: LocalizedText }[], modelCount: number): void =>
        postMessage(ctx.reply, { type: "userModelsTextCheck", requestId: msg.requestId, problems, modelCount });
      if (refusedHere()) return reply([{ line: 1, column: 1, message: remoteRefusal() }], 0);
      if (!boundedText(msg.text)) return reply([{ line: 1, column: 1, message: l("The text is larger than 1 MiB.") }], 0);
      try {
        const runtime = PiRuntime.get();
        await runtime.modelRuntimeReady();
        const { problems, modelCount } = await runtime.userModels.textProblems(msg.text);
        reply(problems, modelCount);
      } catch (err) {
        log("[UserModels] checking the editor's text failed: %s", err instanceof Error ? err.name : "error");
        reply([{ line: 1, column: 1, message: errorTextOf(err) }], 0);
      }
    },

    exportUserModels: async (msg, ctx) => {
      if (msg.type !== "exportUserModels") return;
      const reply = (outcome: Extract<ExtensionToWebviewMessage, { type: "exportUserModelsResult" }>["outcome"]): void =>
        postMessage(ctx.reply, { type: "exportUserModelsResult", requestId: msg.requestId, outcome });
      // a remote engine opens no file dialog
      if (remote) return reply({ kind: "failed", message: fileRefusal() });
      try {
        const runtime = PiRuntime.get();
        await runtime.modelRuntimeReady();
        const applied = runtime.userModels.current ?? (await runtime.userModels.applyModelsFile());
        const keys = new Set(await platform.secrets.keys());
        const exported = buildModelsExport(applied, {
          builtinIds: runtime.builtinProviderIds,
          extensionIds: reservedProviderIds(),
          apiKeyStored: (id) => keys.has(userModelSecretKey(id, { kind: "apiKey" })),
        });
        if (exported.count === 0) return reply({ kind: "failed", message: l("There are no models of your own to export.") });
        const target = await platform.dialogs.pickSaveFile({ title: l("Export models file"), defaultPath: path.join(os.homedir(), MODELS_EXPORT_FILE_NAME), filters: { JSON: ["json"] } });
        if (target === undefined) return reply({ kind: "cancelled" });
        await writeFile(target, exported.text, "utf8");
        log("[UserModels] exported %d providers", exported.count);
        reply({ kind: "exported", count: exported.count, leftOut: exported.leftOut });
      } catch (err) {
        log("[UserModels] the export failed: %s", err instanceof Error ? err.name : "error");
        reply({ kind: "failed", message: errorTextOf(err) });
      }
    },

    importUserModelsPreview: async (msg, ctx) => {
      if (msg.type !== "importUserModelsPreview") return;
      const reply = (outcome: Extract<ExtensionToWebviewMessage, { type: "importUserModelsPreviewResult" }>["outcome"]): void =>
        postMessage(ctx.reply, { type: "importUserModelsPreviewResult", requestId: msg.requestId, outcome });
      if (remote) return reply({ kind: "invalid", fileName: "", reason: fileRefusal() });
      let picked: string | undefined;
      try {
        picked = await platform.dialogs.pickFile({ title: l("Choose a file to import"), filters: { JSON: ["json", "jsonc"] } });
      } catch (err) {
        log("[UserModels] the file dialog to import failed: %s", errorName(err));
        return reply({ kind: "invalid", fileName: "", reason: l("Damocles could not read the file.") });
      }
      if (picked === undefined) return reply({ kind: "cancelled" });
      const fileName = escapeErrorText(path.basename(picked));
      const invalid = (reason: LocalizedText): void => reply({ kind: "invalid", fileName, reason });
      let text: string;
      try {
        // a FIFO or device would block the read, so only a regular file of at most 1 MiB is opened
        const info = await stat(picked);
        if (!info.isFile()) return invalid(l("Choose a file."));
        if (info.size > MODELS_IMPORT_MAX_BYTES) return invalid(l("The file is larger than 1 MiB."));
        text = stripBom(await readFile(picked, "utf8"));
      } catch (err) {
        log("[UserModels] reading the file to import failed: %s", (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.name : "error"));
        return invalid(l("Damocles could not read the file."));
      }
      try {
        const runtime = PiRuntime.get();
        await runtime.modelRuntimeReady();
        const applied = runtime.userModels.current ?? (await runtime.userModels.applyModelsFile());
        const parsed = parseModelsImport(text, {
          schema: await runtime.userModels.modelsSchema(),
          chatApis: runtime.chatApis,
          reservedIds: reservedProviderIds(),
        });
        if (!parsed.ok) return invalid(parsed.reason);
        const token = randomUUID();
        const existing = new Set(parsed.file.providers.filter((provider) => own(applied.config.providers, provider.id) !== undefined).map((provider) => provider.id));
        heldImports.set(token, { file: parsed.file, existing });
        for (const held of heldImports.keys()) if (heldImports.size > MAX_HELD_IMPORTS) heldImports.delete(held);
        const existingName = (id: string): string | undefined => {
          const provider = own(applied.config.providers, id);
          return provider === undefined ? undefined : typeof provider["name"] === "string" && provider["name"] !== "" ? provider["name"] : id;
        };
        reply({ kind: "preview", preview: importPreviewOf(parsed.file, { token, fileName, existingName }) });
      } catch (err) {
        log("[UserModels] the import preview failed: %s", err instanceof Error ? err.name : "error");
        invalid(errorTextOf(err));
      }
    },

    importUserModels: async (msg, ctx) => {
      if (msg.type !== "importUserModels") return;
      const { requestId } = msg;
      const ack = (errors: UserModelFieldError[], count?: number): void =>
        postMessage(ctx.reply, { type: "importUserModelsAck", requestId, ok: errors.length === 0, errors, ...(count !== undefined ? { count } : {}) });
      if (refusedHere()) return ack([{ message: remoteRefusal() }]);
      const ids = msg.providerIds;
      if (!boundedString(msg.token, MAX_ID_CHARS) || !Array.isArray(ids) || ids.length > USER_MODEL_BOUNDS.providers || !ids.every((id) => boundedString(id, MAX_ID_CHARS))) return ack(malformed());
      const held = heldImports.get(msg.token);
      if (!held) return ack([{ message: l("This import is no longer open. Choose the file again.") }]);
      const { file, existing } = held;
      if (ids.some((id) => !file.providers.some((provider) => provider.id === id))) return ack(malformed());
      const chosen = file.providers.filter((provider) => ids.includes(provider.id));
      if (chosen.length === 0) return ack([{ message: l("Choose at least one provider to import.") }]);
      const runtime = PiRuntime.get();
      try {
        await runtime.modelRuntimeReady();
        await runtime.changeUserModels(async () => {
          const before = await runtime.userModels.applyModelsFile();
          const reserved = reservedProviderIds();
          const taken = chosen.find((provider) => reserved.has(provider.id));
          if (taken) throw new UserModelSaveRefused([{ message: l("\"{0}\" is the id of a built-in or extension provider.", taken.id) }]);
          // the preview said New or Replaces for each id; a definition added or removed since would make that wrong
          const changed = chosen.find((provider) => existing.has(provider.id) !== (own(before.config.providers, provider.id) !== undefined));
          if (changed) throw new UserModelSaveRefused([{ message: l("Your models changed since the preview. Import the file again.") }]);
          // the entry of each replaced provider, whose secrets a replace keeps only at the origin and Location they were saved for
          const previous = new Map(chosen.map((provider) => [provider.id, own(before.config.providers, provider.id) === undefined ? undefined : sidecarEntryOf(before, provider.id)]));
          await runtime.userModels.importProviders(chosen);
          await changeSecrets(async () => {
            const keys = await platform.secrets.keys();
            for (const provider of chosen) {
              const bound = secretsBoundTo(previous.get(provider.id), provider.entry, provider.sidecar.location);
              const apiKeySlot = userModelSecretKey(provider.id, { kind: "apiKey" });
              const headerSlots = new Set(provider.sidecar.secretHeaderNames.map((name) => userModelSecretKey(provider.id, { kind: "header", name })));
              for (const key of userModelSecretKeysOf(provider.id, keys)) {
                const kept = bound && (key === apiKeySlot ? !provider.sidecar.keyless : headerSlots.has(key));
                if (!kept) await platform.secrets.delete(key);
              }
              if (provider.secrets.apiKey !== undefined) await platform.secrets.store(apiKeySlot, provider.secrets.apiKey);
              for (const [name, value] of Object.entries(provider.secrets.headers)) await platform.secrets.store(userModelSecretKey(provider.id, { kind: "header", name }), value);
            }
          });
        });
      } catch (err) {
        return ack(failure(err));
      }
      heldImports.delete(msg.token);
      log("[UserModels] imported %d providers", chosen.length);
      ack([], chosen.length);
    },

    changeBuiltinModels: async (msg, ctx) => {
      if (msg.type !== "changeBuiltinModels") return;
      const { requestId } = msg;
      const ack = (errors: UserModelFieldError[], saved?: LocalizedText): void =>
        postMessage(ctx.reply, { type: "changeBuiltinModelsAck", requestId, ok: errors.length === 0, errors, ...(saved ? { saved } : {}) });
      if (remote) return ack([{ message: remoteRefusal() }]);
      const account = msg.account;
      const builtin = isSettingsAccountId(account) ? builtinAccountOf(account) : undefined;
      const change = parseBuiltinChange(msg.change);
      if (!builtin || !change) return ack(malformed());
      const runtime = PiRuntime.get();
      const listedIds = listedModelIds(builtin.account, DEFAULT_MODELS);
      if (change.kind === "setRoute" && builtin.account === "openai" && openaiResolvesToCodex(runtime.getOpenAIAuthStatus(), runtime.preferOpenAIApiKey())) {
        return ack([{ field: "baseUrl", message: l("Your OpenAI requests use the older Codex sign-in, which goes to ChatGPT directly and is not routed. Sign in with ChatGPT or add an API key first.") }]);
      }
      const errorsOf = (extraIds: ReadonlySet<string>): UserModelFieldError[] => builtinChangeErrors(change, { supports: builtin.supports, listedIds, extraIds });
      try {
        await runtime.modelRuntimeReady();
        const copilotExtra = change.kind === "saveExtra" && builtin.provider === COPILOT_PROVIDER_ID ? change : undefined;
        // before the models chain, which every chat start waits on
        const asked = copilotExtra && (await askedCopilotApi(copilotExtra, errorsOf));
        await runtime.changeUserModels(async () => {
          // the entry as the file holds it now, which may name an API since the question was asked
          if (copilotExtra) await runtime.userModels.applyModelsFile();
          const saved = copilotExtra ? withModelApi(copilotExtra, keptCopilotApi(copilotExtra) ?? asked) : change;
          await runtime.userModels.changeBuiltin(builtin.provider, saved, errorsOf);
        });
      } catch (err) {
        return ack(failure(err));
      }
      if (change.kind !== "saveExtra" && change.kind !== "saveOverride") return ack([]);
      const count = runtime.supportedModels().filter((info) => info.origin === undefined && modelVendor(info) === builtin.account).length;
      ack([], count === 1 ? l("Saved. 1 model is in the picker.") : l("Saved. {0} models are in the picker.", count));
    },

    requestProviderCatalog: async (msg, ctx) => {
      if (msg.type !== "requestProviderCatalog") return;
      const reply = (result: ProviderCatalogResult): void =>
        postMessage(ctx.reply, { type: "providerCatalog", requestId: msg.requestId, provider: boundedString(msg.provider, MAX_ID_CHARS) ? msg.provider : "", result });
      const refused = (error: LocalizedText): void => reply({ ok: false, error });
      const failed = (reason: LocalizedText): void => refused(l("Couldn't load the model list: {0}.", reason));
      if (refusedHere()) return refused(remoteRefusal());
      const { provider, query, filter, offset, limit, selected, refresh } = msg;
      const selectedValid = selected === undefined || (Array.isArray(selected) && selected.length <= USER_MODEL_BOUNDS.modelsPerProvider && selected.every((id) => boundedString(id, MAX_ID_CHARS)));
      if (!boundedString(provider, MAX_ID_CHARS) || !boundedString(query, MAX_ID_CHARS) || !isProviderCatalogFilter(filter) || !selectedValid
        || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || (refresh !== undefined && typeof refresh !== "boolean")) {
        return refused(malformed()[0]!.message);
      }
      const runtime = PiRuntime.get();
      const modelRuntime = await runtime.modelRuntimeReady();
      if (!modelRuntime) return failed(l("pi did not start"));
      if (!takesShownSelection(modelRuntime, runtime.builtinProviderIds, provider)) return refused(l("This provider has no model list to choose from."));
      // only a provider whose list pi fetches has anything to refresh; pi's other built-in lists ship with it
      if (refresh === true && modelRuntime.getProvider(provider)?.refreshModels !== undefined) {
        const refreshFailed = (err: unknown): void => {
          log("[UserModels] refreshing the model list of %s failed: %s", provider, describeCatalogError(err));
          failed(verbatim(escapeErrorText(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")));
        };
        let refreshed: Awaited<ReturnType<ModelRuntime["refresh"]>>;
        try {
          refreshed = await outsidePins(() => modelRuntime.refresh({ providers: [provider], allowNetwork: true, force: true, signal: AbortSignal.timeout(CATALOG_REFRESH_TIMEOUT_MS) }));
        } catch (err) {
          return refreshFailed(err);
        }
        const err = refreshed.errors.get(provider);
        if (err) return refreshFailed(err);
        if (refreshed.aborted) return failed(l("no answer within {0} seconds", CATALOG_REFRESH_TIMEOUT_MS / 1000));
        try {
          // the shown models' details follow the fetched list
          await runtime.reloadChangedModelsConfig();
        } catch (reloadErr) {
          log("[UserModels] applying the refreshed model list of %s failed: %s", provider, errorName(reloadErr));
        }
      }
      const shown = shownModelIds(modelRuntime, provider, runtime.userModels.current?.sidecar?.shown ?? {});
      reply(providerCatalogPage(provider, modelRuntime.getModels(provider), { query, filter, offset, limit, ...(selected !== undefined ? { selected } : {}) }, shown));
    },

    setShownProviderModels: async (msg, ctx) => {
      if (msg.type !== "setShownProviderModels") return;
      const { requestId, provider, modelIds } = msg;
      const ack = (error?: LocalizedText, saved?: LocalizedText): void =>
        postMessage(ctx.reply, { type: "setShownProviderModelsAck", requestId, ok: error === undefined, ...(error ? { error } : {}), ...(saved ? { saved } : {}) });
      if (refusedHere()) return ack(remoteRefusal());
      if (!boundedString(provider, MAX_ID_CHARS) || !Array.isArray(modelIds) || !modelIds.every((id) => boundedString(id, MAX_ID_CHARS))) return ack(malformed()[0]!.message);
      const ids = [...new Set(modelIds)];
      if (ids.length > USER_MODEL_BOUNDS.modelsPerProvider) return ack(l("A provider can show at most {0} models in the picker.", USER_MODEL_BOUNDS.modelsPerProvider));
      const runtime = PiRuntime.get();
      const modelRuntime = await runtime.modelRuntimeReady();
      if (!modelRuntime) return ack(l("Couldn't save the selection: {0}.", l("pi did not start")));
      if (!takesShownSelection(modelRuntime, runtime.builtinProviderIds, provider)) return ack(l("This provider has no model list to choose from."));
      const unknown = ids.find((id) => modelRuntime.getModel(provider, id) === undefined);
      if (unknown !== undefined) return ack(l("{0} lists no model \"{1}\".", modelRuntime.getProvider(provider)?.name ?? provider, unknown));
      try {
        await runtime.changeUserModels(() => runtime.userModels.setShown(provider, ids).then(() => undefined));
      } catch (err) {
        log("[UserModels] saving the shown models of %s failed: %s", provider, errorName(err));
        return ack(errorTextOf(err));
      }
      ack(undefined, ids.length === 1 ? l("Saved. 1 model is in the picker.") : l("Saved. {0} models are in the picker.", ids.length));
    },

    probeUserModelEndpoint: async (msg, ctx) => {
      if (msg.type !== "probeUserModelEndpoint") return;
      const { requestId } = msg;
      const target = parseProbeTarget(msg.target);
      const action = msg.action;
      if (!isProbeAction(action)) return;
      const refusal = refusedHere() ? remoteRefusal() : target === undefined ? malformed()[0]!.message : baseUrlRefusal(target.baseUrl);
      if (refusal !== undefined || target === undefined) {
        const message = refusal ?? malformed()[0]!.message;
        const result = action === "test"
          ? { action, outcome: { kind: "wrongApi" as const, api: target?.api ?? "", message } }
          : { action, outcome: { kind: "failed" as const, message: l("Couldn't fetch models: {0}.", message) } };
        postMessage(ctx.reply, { type: "userModelProbeResult", requestId, result });
        return;
      }
      const probed = probeTarget(target);
      // the Location a save of the form would refuse is probed nowhere
      const locationRefusal = target.location === undefined ? undefined : locationRefusalOf(target.location);
      const route = locationRefusal !== undefined ? { refusal: locationRefusal } : hostRoute(probed.location, probed.definitionId);
      if ("refusal" in route) {
        const result = action === "test"
          ? { action, outcome: { kind: "refused" as const, hostPort: "", message: route.refusal } }
          : { action, outcome: { kind: "failed" as const, message: l("Couldn't fetch models: {0}.", route.refusal) } };
        postMessage(ctx.reply, { type: "userModelProbeResult", requestId, result });
        return;
      }
      let result: UserModelProbeResult;
      try {
        result = await probeEndpoint(action, await resolveProbeTarget(target, probed.location), {}, route.fetchImpl);
      } catch (err) {
        // the form waits for an answer to every probe it started
        log("[UserModels] a probe failed: %s", errorName(err));
        const message = l("The probe failed in Damocles.");
        result = action === "test"
          ? { action, outcome: { kind: "refused", hostPort: "", message } }
          : { action, outcome: { kind: "failed", message: l("Couldn't fetch models: {0}.", message) } };
      }
      postMessage(ctx.reply, { type: "userModelProbeResult", requestId, result });
    },

    llamaRouterRequest: async (msg, ctx) => {
      if (msg.type !== "llamaRouterRequest") return;
      if (!routers) return log("[UserModels] refused a llama.cpp router request: a remote engine's routers are its host's");
      const action = parseRouterAction(msg.action);
      const providerId = msg.providerId;
      if (!action || !boundedString(providerId, MAX_ID_CHARS)) return log("[UserModels] refused a malformed llama.cpp router request");
      // where the settings live outside the chat, a request no attached view sent came from the chat picker
      const fromChat = ctx.view === undefined;
      if (fromChat && !platform.capabilities.settingsInPanel && !pickerMaySend(action)) {
        return log("[UserModels] refused a llama.cpp router %s from the chat panel, which may only load", action.kind);
      }
      configureRouters();
      if (!routers.has(providerId)) return log("[UserModels] refused a llama.cpp router request for a provider that is no router");
      // a page is named by the view that shows it, else by the panel's host
      const page: object = ctx.view ?? ctx.reply;
      switch (action.kind) {
        case "watch":
          return routers.watch(providerId, page, ctx.panelId, ctx.reply, ctx.view !== undefined);
        case "unwatch":
          return routers.unwatch(page, providerId);
        case "refresh":
          return routers.refresh(providerId);
        case "load":
          return routers.load(providerId, action.modelId, action.unloadOthers === true ? { unloadOthers: true } : fromChat ? { fromPicker: { panelId: ctx.panelId } } : {});
        case "unload":
          return routers.unload(providerId, action.modelId);
        case "search":
          return routers.search(providerId, action.query);
        case "download":
          return routers.download(providerId, action.repo, action.file);
        case "cancelDownload":
          return routers.cancelDownload(providerId, action.repo);
        case "openAccessPage":
          if (!routers.knowsRepo(providerId, action.repo)) return log("[UserModels] refused to open the access page of a repository no search listed");
          if (!(await platform.shell.openExternal(`${huggingFaceUrl}/${action.repo}`))) log("[UserModels] the Hugging Face access page did not open");
          return;
      }
    },

    openUserModelsFile: async (msg) => {
      if (msg.type !== "openUserModelsFile" || remote) return;
      const store = PiRuntime.get().userModels;
      await store.ensureFile();
      await platform.editor.openFile(store.modelsPath);
    },

    copyUserModelsFileError: async (msg, ctx) => {
      if (msg.type !== "copyUserModelsFileError") return;
      const { requestId } = msg;
      const fileError = remote ? undefined : PiRuntime.get().userModels.current?.fileError;
      let ok = false;
      if (fileError) {
        try {
          // core reads no catalog, so the copy is the English detail; the banner shows it in the view's language
          await platform.clipboard.writeText(englishText(fileError.detail));
          ok = true;
        } catch (err) {
          log("[UserModels] copying the models.json error failed: %s", err instanceof Error ? err.name : "error");
        }
      }
      postMessage(ctx.reply, { type: "copyUserModelsFileErrorAck", requestId, ok });
    },
  };
  return { handlers, postState };
}
