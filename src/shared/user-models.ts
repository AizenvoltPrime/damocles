import { l, type LocalizedText } from './localized-text';
import type { SettingsAccountId } from './settings-sections';
import { isSettingsAccountId } from './settings-sections';
import type { EffortLevel } from './types/settings';

// Bounds on user model definitions; docs/invariants.md "Agent auth store". Byte bounds count UTF-8 bytes.
export const USER_MODEL_BOUNDS: { readonly providers: 64; readonly modelsPerProvider: 512; readonly mirrorValueBytes: number; readonly textBytes: number; readonly secretHeaders: 16 } = {
  providers: 64,
  modelsPerProvider: 512,
  mirrorValueBytes: 1024 * 1024,
  /** models.json text the raw editor checks and saves, and a JSON value a Settings form sends into it. */
  textBytes: 1024 * 1024,
  secretHeaders: 16,
};

/** The longest provider or model id a Settings message carries; a hand-written id may be longer, and no page edits it. */
export const USER_MODEL_ID_MAX_CHARS = 256;

/** The form a provider id Damocles writes must take, so `<provider>/<model>` splits at the first `/`. */
export const USER_MODEL_PROVIDER_ID: RegExp = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const ENDPOINT_PRESETS = ['lmstudio', 'ollama', 'vllm', 'sglang', 'llamacpp', 'litellm', 'other'] as const;
export type EndpointPreset = (typeof ENDPOINT_PRESETS)[number];

export function isEndpointPreset(value: unknown): value is EndpointPreset {
  return typeof value === 'string' && (ENDPOINT_PRESETS as readonly string[]).includes(value);
}

/** The APIs the endpoint form offers; a hand-written definition may use any chat API pi registers. */
export const FORM_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const;
export type FormApi = (typeof FORM_APIS)[number];

/** Which machine reaches an endpoint's address (docs/custom-models.md "Your models in a chat on a host"). */
export type EndpointLocation = { kind: 'direct' } | { kind: 'thisComputer' } | { kind: 'host'; hostId: string };

export type EndpointRoute = 'direct' | 'relay';

/**
 * Whether an endpoint URL names the machine it is reached from: localhost (a trailing dot included), 127.0.0.0/8, ::1, its
 * IPv4-mapped form, or the unspecified 0.0.0.0, its IPv4-mapped form and ::, which a connect treats as this machine. The URL
 * parser already wrote IPv4 in dotted decimal and IPv6 in its shortest form.
 */
export function isLoopbackEndpoint(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '[::]' || host === '0.0.0.0' || host === '[::ffff:0:0]'
    || /^127(?:\.\d{1,3}){3}$/.test(host) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
}

/**
 * C0 and C1 controls, line and paragraph separators, zero-width, invisible-operator and format characters, the bidi marks,
 * embeddings, overrides and isolates, and the tag characters; `code` is a code point.
 */
export function isControlOrBidi(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x061c || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2060 && code <= 0x2064) || (code >= 0x2066 && code <= 0x206f) || code === 0xfeff
    || (code >= 0xe0000 && code <= 0xe007f);
}

/** Whether `text` holds a character `isControlOrBidi` names. */
export function hasControlOrBidi(text: string): boolean {
  for (const char of text) if (isControlOrBidi(char.codePointAt(0)!)) return true;
  return false;
}

/** Why Settings refuses a base URL: only http and https, and never a user name, password or query string. */
export function baseUrlRefusal(value: string): LocalizedText | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return l('Enter an address that starts with http:// or https://.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return l('Enter an address that starts with http:// or https://.');
  if (url.username !== '' || url.password !== '') return l('Remove the user name and password from the address. Put a key in API key or in a secret header.');
  if (url.search !== '' || value.includes('?')) return l('Remove the query from the address. Put a key in API key or in a secret header.');
  // the URL parser rewrites these, so the address saved would differ from the one requested
  if (/[\s#\\]/.test(value.trim()) || hasControlOrBidi(value)) return l('Remove spaces, "#" and "\\" from the address.');
  return undefined;
}

function pathSegments(url: URL): string[] {
  return url.pathname.split('/').filter((segment) => segment !== '');
}

/**
 * Where a gateway route sends a request of one API of a built-in provider (docs/custom-models.md "Built-in providers"): the gateway
 * stands for the provider's main address, and an API pi addresses elsewhere on the same origin keeps its place relative to it,
 * so the path the main address adds after their common part is swapped for the one the API's address adds. A gateway that does
 * not end with that path, an API on another origin, or an address that does not parse gets the gateway as written, as pi
 * composes a provider-level `baseUrl` for every model.
 */
export function gatewayAddress(gateway: string, mainBase: string, apiBase: string): string {
  if (apiBase === mainBase || !URL.canParse(gateway) || !URL.canParse(mainBase) || !URL.canParse(apiBase)) return gateway;
  const main = new URL(mainBase);
  const api = new URL(apiBase);
  if (main.origin !== api.origin) return gateway;
  const mainPath = pathSegments(main);
  const apiPath = pathSegments(api);
  let common = 0;
  while (common < mainPath.length && common < apiPath.length && mainPath[common] === apiPath[common]) common++;
  const mainTail = mainPath.slice(common);
  const target = new URL(gateway);
  const gatewayPath = pathSegments(target);
  const kept = gatewayPath.length - mainTail.length;
  if (kept < 0 || mainTail.some((segment, index) => gatewayPath[kept + index] !== segment)) return gateway;
  const path = [...gatewayPath.slice(0, kept), ...apiPath.slice(common)];
  return `${target.origin}${path.length > 0 ? `/${path.join('/')}` : ''}`;
}

export type ToolCallingReport = 'yes' | 'no';

/**
 * Where a llama.cpp router model comes from (pi's `LlamaModelKind`). A cache entry of a repository a preset loads is a second
 * entry for the preset's files: the same model without the preset's settings, or its draft model.
 */
export type RouterModelKind =
  | { type: 'preset' }
  | { type: 'models-dir' }
  | { type: 'cache' }
  | { type: 'preset-repo'; preset: string }
  | { type: 'preset-draft'; preset: string }
  /** A server that reports no known source, such as a single-model llama-server. */
  | { type: 'unknown' };

/** pi's `llamaModelRank`: presets and own model files first, then cache entries, then a preset's second entries. */
export function routerModelRank(kind: RouterModelKind): number {
  switch (kind.type) {
    case 'preset':
    case 'models-dir':
    case 'unknown':
      return 0;
    case 'cache':
      return 1;
    case 'preset-repo':
      return 2;
    case 'preset-draft':
      return 3;
  }
}

/** A router model as `compareRouterModels` orders it; `loaded`: loaded or sleeping. A missing kind ranks as unknown. */
export interface RouterOrderEntry {
  id: string;
  loaded: boolean;
  kind?: RouterModelKind;
}

/** pi's `compareLlamaEntries`: loaded and sleeping models first, then by rank, then by id. */
export function compareRouterModels(left: RouterOrderEntry, right: RouterOrderEntry): number {
  const rank = (entry: RouterOrderEntry): number => (entry.kind === undefined ? 0 : routerModelRank(entry.kind));
  return Number(right.loaded) - Number(left.loaded) || rank(left) - rank(right) || left.id.localeCompare(right.id);
}

/** pi's per-model `models.json` entry as Settings edits it; secret-free. */
export interface UserModelDefinitionModel {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max', string | null>>;
  input?: ('text' | 'image')[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  samplingParams?: Record<string, unknown>;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
}

/** StepFun's thinking levels: Low, Medium and High only, since StepFun cannot turn thinking off. */
export const STEPFUN_THINKING_LEVEL_MAP: { readonly off: null; readonly minimal: null; readonly xhigh: null; readonly max: null } = { off: null, minimal: null, xhigh: null, max: null };

/** A built-in provider's extra model as its Add model form starts: a StepFun model thinks at StepFun's levels. */
export function newBuiltinExtra(account: SettingsAccountId): UserModelDefinitionModel {
  return account === 'stepfun' ? { id: '', reasoning: true, thinkingLevelMap: { ...STEPFUN_THINKING_LEVEL_MAP } } : { id: '' };
}

/** A model of a save; `originalId` names the file entry it was loaded from, absent for one the form added. */
export type UserModelDraftModel = UserModelDefinitionModel & { originalId?: string };

/** One header of a definition as the webview sees it: a secret's value never leaves core. */
export type UserModelHeaderView = { name: string; secret: false; value: string } | { name: string; secret: true; stored: boolean };

/** One header of a save: `value` undefined on a secret keeps the stored value. */
export type UserModelHeaderDraft = { name: string; secret: false; value: string } | { name: string; secret: true; value?: string };

/** A model of a provider as Settings lists it. */
export interface UserModelRowModel {
  id: string;
  /** `<provider>/<id>`; the model's value in pickers. */
  value: string;
  /** The name a view shows (`definition.name`, else the id), with control, bidi and zero-width characters escaped. */
  name: string;
  /** The entry as the edit form loads and saves it back: its name as models.json holds it, never escaped. */
  definition: UserModelDefinitionModel;
  /** The EffortLevel set core derives from pi's thinking levels; the form offers these. */
  effortLevels: EffortLevel[];
  /** Set only where the server reported capabilities. */
  toolCalling?: ToolCallingReport;
  /** The host and port of a hand-written model address at another origin than its provider's, to which no stored key goes. */
  ownAddress?: string;
}

/** A provider row of the Models & accounts list: secret-free, every text core-built. */
export interface UserModelProvider {
  id: string;
  /** The name a view shows, with control, bidi and zero-width characters escaped; never form data. */
  name: string;
  /** The name the edit form loads and saves back: models.json's own text, else the id. */
  formName: string;
  /** `host`: a row of a host's own list, labelled `From <host>'s list`. */
  origin: { kind: 'user' | 'host'; label: LocalizedText };
  /** Set in a remote chat's User tab when its host does not run this provider for this computer. */
  reason?: UserModelRowReason;
  /** `router`: a llama.cpp router's `<n> loaded` (tone `ok`), `No model loaded`, `Not reachable` or `Key rejected` (tone `warn`), or `Checking…` before its first discovery. */
  status: { kind: 'keySaved' | 'noKeyNeeded' | 'notSetUp' | 'external' | 'router'; text: LocalizedText; tone?: 'warn' | 'ok' };
  meta: LocalizedText;
  locationChip?: { text: LocalizedText; tooltip: LocalizedText };
  error?: { message: LocalizedText; action: 'edit' | 'openFile' };
  /** False for a hand-written id holding `/`; `notPickableReason` says why. */
  pickable: boolean;
  notPickableReason?: LocalizedText;
  /** Written by Settings with fresh sidecar metadata; false for hand-written or stale entries. */
  managed: boolean;
  preset?: EndpointPreset;
  location: EndpointLocation;
  baseUrl?: string;
  api?: string;
  /** Where the API key comes from; a hand-written literal, `$ENV` or `!command` in models.json reads as `file`. */
  apiKey: 'stored' | 'file' | 'none';
  keyless: boolean;
  /** pi's `authHeader` flag. */
  authHeader?: boolean;
  headers: UserModelHeaderView[];
  compat?: Record<string, unknown>;
  models: UserModelRowModel[];
  /** A llama.cpp router: `serverUrl` is the root its management calls use; `baseUrl` stays pi's chat URL. */
  router?: { kind: 'llama.cpp'; serverUrl: string };
}

export interface UserModelsFileError {
  line: number;
  column: number;
  message: LocalizedText;
  /** `Line <l>, column <c>: <message>`, the banner's detail line and the "Copy error" text. */
  detail: LocalizedText;
}

/** Published by core's one publisher `publishUserModels`. */
export interface UserModelsState {
  providers: UserModelProvider[];
  fileError?: UserModelsFileError;
  /** Providers whose sidecar metadata went stale because models.json changed outside Settings. */
  locationReset?: { providerIds: string[]; notice: LocalizedText };
  /** Every chat API pi registers. */
  chatApis: string[];
  /** Provider ids a new endpoint may not take: built-in, extension and existing definition ids. */
  reservedIds: string[];
  /** One per account whose built-in pi provider takes extra models, changed models and a gateway route. */
  builtins: BuiltinProviderModels[];
  /** pi's built-in providers outside the eleven accounts: `listed` ones are rows, the rest fill the chooser. */
  piProviders: PiProviderView[];
  /** Set when core could not read pi's providers; the chooser shows it with "Try again". */
  piProvidersError?: LocalizedText;
  /** Providers an installed pi package registered; read-only. */
  extensionProviders: ExtensionProviderView[];
  /** `host`: a remote engine's own list, shown in the settings overlay's host tab, which names the host as main does. */
  scope: 'thisComputer' | 'host';
  /** The Location field's host choices, or why only Direct can be chosen here. */
  locations: { hosts: { id: string; name: string }[] } | { unavailable: LocalizedText };
  /** Set in the User tab of a remote chat's settings: the chat's host and how this computer's models reach it. */
  chat?: UserModelsChatView;
}

/** A remote chat's view of this computer's list: the tab note and the reach line of each Location choice. */
export interface UserModelsChatView {
  hostId: string;
  host: string;
  /** `This chat runs on <host>.` */
  note: LocalizedText;
  /**
   * The reach line under each Location choice, as this chat's host would reach the endpoint. `hosts`: one line per saved host,
   * by host-store id; a list, so every page parses each line's LocalizedText.
   */
  reach: { direct: LocalizedText; directLoopback: LocalizedText; thisComputer: LocalizedText; hosts: { hostId: string; text: LocalizedText }[] };
}

/** Why this chat's host does not run a provider of this computer's list, as the picker reason line says it. */
export interface UserModelRowReason {
  reason: UserModelUnavailableReason;
  /** `hostId`: the host-store id of the endpoint's own host when the reason names it, which is not the chat's host. */
  detail: { host?: string; hostId?: string; computer?: string; field?: string; api?: string };
  text: LocalizedText;
}

/** How one of pi's other providers authenticates; its live status arrives as `providerAuthStatusChanged`. */
export interface PiProviderAuthView {
  /** `provider.auth.apiKey` */
  apiKey: boolean;
  /** `provider.auth.oauth`; the button reads "Sign in with <name>". */
  oauth?: { name: string };
  /** The environment variable pi reads this provider's key from. */
  envVar?: string;
}

/** One of pi's built-in providers outside the eleven accounts. Secret-free, every text core-built. */
export interface PiProviderView {
  id: string;
  name: string;
  /** A row in the list: Damocles stored a credential for it, or a shown selection is saved. */
  listed: boolean;
  auth: PiProviderAuthView;
  /** `<n> of <total> models shown` */
  meta: LocalizedText;
  shownCount: number;
  total: number;
}

export interface ExtensionModelView {
  id: string;
  /** `<provider>/<id>` */
  value: string;
  name: string;
  virtual: boolean;
  contextWindow?: number;
}

/** A provider an installed pi package registered: read-only in Settings, every model in the pickers. */
export interface ExtensionProviderView {
  id: string;
  name: string;
  packageName: string;
  /** `From <package>` and its tooltip. */
  badge: LocalizedText;
  badgeTooltip: LocalizedText;
  /** `Read-only` */
  status: LocalizedText;
  /** `<n> models` and, with virtual models, `· <k> virtual`. */
  meta: LocalizedText;
  models: ExtensionModelView[];
}

export const PROVIDER_CATALOG_FILTERS = ['all', 'free', 'priced', 'selected'] as const;
export type ProviderCatalogFilter = (typeof PROVIDER_CATALOG_FILTERS)[number];

/** The most rows one `requestProviderCatalog` returns. */
export const PROVIDER_CATALOG_PAGE_MAX = 100;

/** One model of a provider's catalog page. */
export interface ProviderCatalogRow {
  id: string;
  /** `<provider>/<id>` */
  value: string;
  name: string;
  contextWindow?: number;
  /** Dollars per million tokens; absent when every cost pi lists is zero, which the Free filter matches. */
  price?: { input: number; output: number };
  capabilities: { vision: boolean; thinking: boolean };
}

export type ProviderCatalogResult =
  | {
      ok: true;
      rows: ProviderCatalogRow[];
      /** Models matching the query and filter, for "Showing <n> of <total>". */
      total: number;
      /** Every model of the provider, for "Search <n> models". */
      providerTotal: number;
      /** The saved selection, which seeds the page's ticks. */
      shown: string[];
    }
  | { ok: false; error: LocalizedText };

/** One problem of the raw editor's text, from the same validation a save runs. */
export interface UserModelsTextProblem {
  line: number;
  column: number;
  message: LocalizedText;
}

/** What an export left out of one provider. */
export interface UserModelsExportLeftOut {
  providerName: string;
  apiKey: boolean;
  /** Names of the headers whose values were left out. */
  headers: string[];
  location: boolean;
}

export type UserModelsExportOutcome =
  | { kind: 'exported'; count: number; leftOut: UserModelsExportLeftOut[] }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: LocalizedText };

/** A `$NAME` or `!command` an imported file holds in a value pi resolves. */
export interface UserModelsImportReference {
  kind: 'env' | 'command';
  /** The env NAME or the whole command, control and bidi characters escaped. */
  value: string;
  /** Where it sits: `apiKey`, `headers.<name>`, `models.<i>.headers.<name>`, `modelOverrides.<id>.headers.<name>`. */
  field: string;
  /** The line the callout shows, e.g. `"apiKey": "$OPENROUTER_KEY"`, sanitized like `value`. */
  line: string;
}

export interface UserModelsImportProvider {
  id: string;
  name: string;
  baseUrl?: string;
  modelCount: number;
  preset?: EndpointPreset;
  /** The existing definition this id replaces. */
  replaces?: { name: string };
  references: UserModelsImportReference[];
  /** Needs a key or header values after import. */
  needsSetup: boolean;
  /** False when any reference is a command. */
  defaultChecked: boolean;
}

export interface UserModelsImportPreview {
  /** Names the parsed file core holds until `importUserModels`. */
  token: string;
  fileName: string;
  providers: UserModelsImportProvider[];
}

export type UserModelsImportPreviewOutcome =
  | { kind: 'preview'; preview: UserModelsImportPreview }
  | { kind: 'cancelled' }
  | { kind: 'invalid'; fileName: string; reason: LocalizedText };

/** A change Settings writes to a listed model of a built-in provider (`modelOverrides`). */
export interface BuiltinModelOverride {
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevelMap?: UserModelDefinitionModel['thinkingLevelMap'];
  input?: ('text' | 'image')[];
}

export type BuiltinModelsChange =
  | { kind: 'saveExtra'; model: UserModelDefinitionModel; previousId?: string }
  | { kind: 'removeExtra'; modelId: string }
  | { kind: 'saveOverride'; modelId: string; override: BuiltinModelOverride }
  | { kind: 'resetOverride'; modelId: string }
  | { kind: 'setRoute'; baseUrl: string }
  | { kind: 'stopRouting' };

/** A model pi lists for a built-in provider, with pi's values before any override. */
export interface BuiltinListedModel {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning: boolean;
  input: ('text' | 'image')[];
  effortLevels: EffortLevel[];
}

export interface BuiltinProviderModels {
  account: SettingsAccountId;
  /** The pi provider id the entries are written under. */
  provider: string;
  providerName: string;
  /** What pi honors for this provider in models.json; a sign-in that sets its own base URL takes no route. */
  supports: { extras: boolean; overrides: boolean; route: boolean };
  extras: UserModelRowModel[];
  listed: BuiltinListedModel[];
  overrides: { modelId: string; override: BuiltinModelOverride }[];
  /** The applied snapshot's provider-level baseUrl; `handWritten` when Settings did not write it. */
  route?: { baseUrl: string; hostPort: string; handWritten: boolean };
  /**
   * pi's own address of each API the provider's models use, its main API first, only when they use more than one; a route sends
   * each API to `gatewayAddress(route, apiAddresses[0].baseUrl, its baseUrl)`.
   */
  apiAddresses?: { api: string; name: string; baseUrl: string }[];
  /** The credential pi sends with this provider's requests now, the fragment after "your". */
  credential: LocalizedText;
  /** OpenRouter and TypeSafe: the panel holds "Models in the picker" over `provider`'s catalog. */
  shownModels?: true;
  /** Every credential bills a flat subscription, so an extra model's price counts nothing and its form offers none. */
  flatFee?: true;
  /**
   * Set in a remote chat's User tab. add-to-host: the chat's host lacks this provider's extra models and changes, `Not on <host>
   * yet` and Add to <host>. needs-update: the host's daemon predates the chat template variables they hold, so none is relayed to
   * it, `Needs a newer Damocles on <host>` and Update.
   */
  hostReason?: { reason: 'add-to-host' | 'needs-update'; host: string; text: LocalizedText; action: LocalizedText };
}

/** A save from the endpoint form. `isNew` providers may not take a reserved id; an existing id never changes. */
export interface UserModelProviderDraft {
  id: string;
  isNew: boolean;
  name: string;
  preset: EndpointPreset;
  location: EndpointLocation;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  /** Write-only. undefined keeps the stored key, null clears it, a string replaces it. */
  apiKey?: string | null;
  keyless: boolean;
  headers: UserModelHeaderDraft[];
  compat?: Record<string, unknown>;
  models: UserModelDraftModel[];
  /** From the last "Fetch models"; recorded in the sidecar. */
  toolCalling?: Record<string, ToolCallingReport>;
  /** A router draft's `baseUrl` is the server root; core derives pi's chat URL and fills `models` from discovery. */
  router?: 'llama.cpp';
}

/** One validation error; `field` is a form path (`id`, `baseUrl`, `models`, `headers`, `models.2.id`) the form focuses. */
export interface UserModelFieldError {
  field?: string;
  message: LocalizedText;
}

export type UserModelSecretSlot = { kind: 'apiKey' } | { kind: 'header'; name: string };

/** The endpoint a probe reaches: the form's current, possibly unsaved, values. Secrets the form has not changed come from the store. */
export interface UserModelProbeTarget {
  /** The saved provider whose stored secrets fill values the draft leaves undefined. */
  providerId?: string;
  /** Where the form's Location says the endpoint lives; a host's endpoint is probed by that host's engine. Absent: Direct. */
  location?: EndpointLocation;
  preset: EndpointPreset;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  apiKey?: string | null;
  headers: UserModelHeaderDraft[];
}

export type UserModelProbeAction = 'test' | 'fetch';

/** Test connection's six outcomes; `message` is the line the form shows. */
export type UserModelTestOutcome =
  | { kind: 'connected'; modelCount: number; message: LocalizedText }
  | { kind: 'refused'; hostPort: string; message: LocalizedText }
  | { kind: 'timedOut'; hostPort: string; message: LocalizedText }
  | { kind: 'redirects'; origin: string; message: LocalizedText }
  | { kind: 'keyRejected'; status: number; message: LocalizedText }
  | { kind: 'wrongApi'; api: string; message: LocalizedText };

export interface FetchedModel {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  /** Present only when the server reports capabilities. */
  capabilities?: { tools: boolean; vision: boolean; thinking: boolean };
}

export type UserModelFetchOutcome =
  | { kind: 'models'; models: FetchedModel[]; capabilitiesReported: boolean; message: LocalizedText }
  | { kind: 'failed'; message: LocalizedText };

export type UserModelProbeResult =
  | { action: 'test'; outcome: UserModelTestOutcome }
  | { action: 'fetch'; outcome: UserModelFetchOutcome };

/** pi-native definition a host receives from this computer. */
export interface RelayedDefinition {
  id: string;
  digest: string;
  name: string;
  api: string;
  route: EndpointRoute;
  baseUrl?: string;
  authHeader?: boolean;
  headerNames: string[];
  models: UserModelDefinitionModel[];
  builtinBaseUrl?: string;
  /** Set when the endpoint lives on a saved host: the receiving host itself on a direct route (connected), or another host on a relay route. */
  endpointHost?: { id: string; name: string; connected: boolean };
  /** A llama.cpp router's model kinds by model id, shown only; outside `digest`, so a kind change registers nothing anew. */
  routerKinds?: Record<string, RouterModelKind>;
}

/** One built-in provider's extra models and model changes in this computer's models.json; secret-free, never registered on a host. */
export interface RelayedBuiltinEntry {
  /** The built-in pi provider id. */
  provider: string;
  digest: string;
  models: UserModelDefinitionModel[];
  modelOverrides: Record<string, Record<string, unknown>>;
}

/**
 * A definition of this computer's list whose Location is a saved host, as main checks `endpoint.viaHost` against it: whether or
 * not it can be relayed to hosts. Secret-free: an address with a user name, password or query is left out.
 */
export interface LocatedDefinition {
  id: string;
  baseUrl: string;
  hostId: string;
}

/** A relayed definition before main classifies its route for one host. */
export type ClientModelsSourceDefinition = Omit<RelayedDefinition, 'route'> & { location: EndpointLocation; loopback: boolean };

/** What this computer's core offers every host; main derives each host's `clientModels` from it. */
export interface ClientModelsSource {
  definitions: ClientModelsSourceDefinition[];
  builtinEntries: RelayedBuiltinEntry[];
  /** The catalog models chosen to show in the pickers ("Models in the picker"), by pi provider id. */
  shown: Record<string, string[]>;
  /**
   * Every built-in provider this computer gives an address, its own or one model's, whether or not that route is among
   * `definitions`: a host that does not apply it never gets the provider's key from this computer.
   */
  routedBuiltins?: string[];
}

/** A remote engine's verdict on one relayed definition, or one model of it, it does not run for that client. */
export interface ClientModelVerdict {
  reason: UserModelUnavailableReason;
  /** `definition-conflict`: the field that differs from the registration another device holds; `route-unroutable-model-id`: the model id. */
  field?: string;
}

/** What a remote engine tells one client of its relayed models: only ids, reasons and a field name, never an address or a key. */
export interface ClientModelVerdicts {
  /** By relayed definition id; a definition the host runs for the client has no entry. */
  definitions: Record<string, ClientModelVerdict>;
  /** By provider id of each relayed built-in entry (`RelayedBuiltinEntry`): whether the host's own list holds it. */
  builtins: Record<string, 'add-to-host' | 'present'>;
}

/** Why the chat cannot run a user model; the arguments live in `ModelInfo.unavailableDetail`. */
export const USER_MODEL_UNAVAILABLE_REASONS = [
  'endpoint-host-offline',
  'endpoint-device-offline',
  'route-unsupported-api',
  'route-unroutable-model-id',
  'definition-conflict',
  'defined-on-host',
  'add-to-host',
  'needs-desktop',
  'needs-update',
  'router-unloaded',
] as const;
export type UserModelUnavailableReason = (typeof USER_MODEL_UNAVAILABLE_REASONS)[number];

export const LLAMA_MODEL_STATES = ['unloaded', 'loading', 'loaded', 'sleeping', 'failed'] as const;
export type LlamaModelState = (typeof LLAMA_MODEL_STATES)[number];

/** One model of a llama.cpp router; every text core-built. */
export interface LlamaRouterModelView {
  /** The router's model id. */
  id: string;
  /** `<provider>/<id>`; the model's value in pickers. */
  value: string;
  name: string;
  /** `<id> · <size> · <context> context`. */
  meta: LocalizedText;
  state: LlamaModelState;
  /** `Not loaded`, `Loading…`, `Loading… <p>%`, `Loaded`, `Sleeping`, `Failed: <reason>`. */
  stateText: LocalizedText;
  /** Sleeping: `Wakes on the next message.` */
  stateTooltip?: LocalizedText;
  /** 0 to 100 while loading, when the router reports it; absent means indeterminate. */
  progress?: number;
  /** Set by core when Load must ask first because other models are loaded. */
  unloadFirst?: { title: LocalizedText; body: LocalizedText };
}

export interface LlamaDownloadView {
  repo: string;
  file: string;
  state: 'downloading' | 'done' | 'failed';
  /** 0 to 100, when the router reports sizes. */
  progress?: number;
  /** `<done> of <total> · <rate>`, `Downloaded`, `Download failed: <reason>`. */
  text: LocalizedText;
}

export interface HuggingFaceFileView {
  /** The quantization the router downloads as `<repo>:<name>`. */
  name: string;
  /** `<name> · <size>`, or `<name>` when Hugging Face lists no size. */
  label: LocalizedText;
  /** The repository's meta line while this file is selected: `<size> · <downloads> downloads`. */
  meta: LocalizedText;
}

export interface HuggingFaceRepoView {
  repo: string;
  /** `<size> · <downloads> downloads`. */
  meta: LocalizedText;
  /** GGUF files; the first is the default. */
  files: HuggingFaceFileView[];
  /** Set for a gated repository: the dialog's title and body. */
  gated?: { title: LocalizedText; body: LocalizedText };
}

export type HuggingFaceSearchView =
  | { query: string; status: 'searching' }
  | { query: string; status: 'done'; results: HuggingFaceRepoView[]; empty?: LocalizedText }
  | { query: string; status: 'failed'; message: LocalizedText };

/** Published per router by core's one publisher; answers `llamaRouterRequest`. */
export interface LlamaRouterState {
  providerId: string;
  /** `loading` until the first discovery answers. */
  status: 'loading' | 'ready' | 'unreachable';
  /** Header status: `<n> loaded`, `No model loaded`, `Not reachable` or `Key rejected` (`warn`), or `Checking…` while `loading`. */
  summary: { text: LocalizedText; tone: 'ok' | 'off' | 'warn' };
  /** `<n> loaded of <total>`. */
  modelsMeta?: LocalizedText;
  /** Unreachable: `Can't reach the router at <url>: <reason>.`, or `The server rejected the key (<status>).` with `keyRejected`. */
  error?: LocalizedText;
  /** The router answered 401 or 403 to its listing: the key is missing or wrong. */
  keyRejected?: true;
  /** The last action the router refused while reachable, e.g. `Couldn't unload <model>: <reason>.`; cleared by the next action. */
  actionError?: LocalizedText;
  models: LlamaRouterModelView[];
  downloads: LlamaDownloadView[];
  search?: HuggingFaceSearchView;
  /** `Files download to <machine> with that computer's Hugging Face token.` */
  downloadNote: LocalizedText;
}

/** The chat picker may send only `load` without `unloadOthers`. `unload` is also Cancel while loading. */
export type LlamaRouterAction =
  | { kind: 'watch' }
  | { kind: 'unwatch' }
  | { kind: 'refresh' }
  | { kind: 'load'; modelId: string; unloadOthers?: boolean }
  | { kind: 'unload'; modelId: string }
  | { kind: 'search'; query: string }
  | { kind: 'download'; repo: string; file: string }
  | { kind: 'cancelDownload'; repo: string }
  | { kind: 'openAccessPage'; repo: string };

/** A sub-page of the Models & accounts section, as `openAppSettings.subPage` and the settings view carry it. */
export type AccountsSubPage =
  | { kind: 'addModel' }
  | { kind: 'endpoint'; providerId: string }
  | { kind: 'newEndpoint'; preset: EndpointPreset }
  | { kind: 'builtin'; account: SettingsAccountId }
  | { kind: 'json' }
  | { kind: 'import' }
  | { kind: 'piProviders' }
  | { kind: 'piProvider'; providerId: string }
  | { kind: 'extension'; providerId: string }
  | { kind: 'llama'; providerId: string }
  | { kind: 'newLlama' };

export function formatAccountsSubPage(page: AccountsSubPage): string {
  switch (page.kind) {
    case 'addModel':
    case 'json':
    case 'import':
    case 'piProviders':
    case 'newLlama':
      return page.kind;
    case 'llama':
      return `llama:${page.providerId}`;
    case 'piProvider':
      return `piProvider:${page.providerId}`;
    case 'extension':
      return `extension:${page.providerId}`;
    case 'endpoint':
      return `endpoint:${page.providerId}`;
    case 'newEndpoint':
      return `newEndpoint:${page.preset}`;
    case 'builtin':
      return `builtin:${page.account}`;
  }
}

export function parseAccountsSubPage(value: string): AccountsSubPage | undefined {
  if (value === 'addModel' || value === 'json' || value === 'import' || value === 'piProviders' || value === 'newLlama') return { kind: value };
  const colon = value.indexOf(':');
  if (colon < 0) return undefined;
  const kind = value.slice(0, colon);
  const arg = value.slice(colon + 1);
  // A hand-written provider id may take any form, so an existing endpoint's id is not checked against USER_MODEL_PROVIDER_ID.
  if (kind === 'endpoint' && arg.length > 0 && arg.length <= USER_MODEL_ID_MAX_CHARS) return { kind: 'endpoint', providerId: arg };
  if (kind === 'newEndpoint' && isEndpointPreset(arg)) return { kind: 'newEndpoint', preset: arg };
  if (kind === 'builtin' && isSettingsAccountId(arg)) return { kind: 'builtin', account: arg };
  if ((kind === 'piProvider' || kind === 'extension' || kind === 'llama') && arg.length > 0 && arg.length <= USER_MODEL_ID_MAX_CHARS) return { kind, providerId: arg };
  return undefined;
}
