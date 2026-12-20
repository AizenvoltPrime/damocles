// This computer's user scope as a remote core reaches it (docs/invariants.md "Remote daemon and wire"): the broker's
// credentials, which the local core resolves and main checks, and the clientAuth, clientUser, clientPolicy, clientMcp,
// clientForges and clientModels mirrors each attach publishes. Nothing here ever carries a refresh token, this computer's environment, a
// settings file's env, apiKeyHelper, hooks or a stored secret.
import * as path from 'node:path';
import type { ContributedConfiguration } from '../../../core/config/contributed-configuration';
import { parseSettingsText, type SettingsObject } from '../../../core/config/settings-file';
import { userConfigBase, type ConfigNotices } from '../../../core/config/local-config-path';
import { keptRulesText, readRuleFileText, unreadableRulesText } from '../../../core/permission-handler/rule-file-read';
import { PREFER_API_KEY_SETTINGS } from '../../../core/pi-session/provider-auth';
import { ARTIFACTS_ENABLED_SETTING, THEMES_AGENT_TOOLS_SETTING } from '../../local-services/desktop-configuration';
import type { Disposable } from '../../../platform/disposable';
import { englishText } from '../../../shared/localized-text';
import type { UnreadableRuleFile } from '../../../shared/types/permissions';
import { PROVIDER_ID_PATTERN } from '../../../shared/types/messages';
import { CLIENT_FORGES_FEATURE, GIT_HOST, type ClientForges, type ClientForgeServer } from '../../../shared/git-credential';
import type { ClientModelsSource, ClientModelVerdicts, EndpointLocation, EndpointRoute } from '../../../shared/user-models';
import { ENDPOINT_TOKEN_PATTERN, type EndpointAsker } from '../../../shared/endpoint-relay';
import { builtinsNeedingUpdate, CLIENT_MODEL_TEMPLATE_VARS_FEATURE, CLIENT_MODELS_FEATURE, carriesTemplateVar, clientModelsOf, type ClientModels, type RelayedClientModels, brokerEnvOf, carriesAnyTag, GLOBAL_MEMORY_APPLY_TIMEOUT_MS, GLOBAL_MEMORY_READ_TIMEOUT_MS, listedAfter, listedMemoryBytes, MAX_BROKER_EXPIRES_IN_MS, MAX_GLOBAL_MEMORY_LIST_BYTES, MAX_RELAYED_MEMORIES, MAX_STANDING_GLOBALS, planModelIdsOf, relayedDigestOf, sentClientAuth, type BrokerAnswer, type ClientAuth, type ClientGlobalProfile, type ClientMcp, type ClientPending, type ClientPolicy, type ClientUser, type GlobalMemoryListPage, type GlobalMemoryListRequest, type GlobalMemoryResolution, type GlobalMemorySearchFilters, type GlobalMemoryWrite, type HeldAuth, type HeldAuthEntry, type PermissionRuleLists, type RelayedMcpServer, type SearchedGlobalMemory, type UserRulesDir } from '../../../shared/remote-user';

// an access token or API key; pi's JWTs are a few KB
export const MAX_SECRET_CHARS: number = 64 * 1024;
// one non-secret extra string (an OAuth client id, an enterprise URL, a scope, a model id)
export const MAX_EXTRA_CHARS: number = 2048;
export const MAX_EXTRA_ITEMS: number = 512;
// one permission rule, and the rules one list carries
export const MAX_RULE_CHARS: number = 4096;
export const MAX_RULES: number = 2000;
// how often an unknown provider id may re-read this computer's snapshot
export const AUTH_REREAD_MS: number = 5000;
// how often the user rules files are read again while one fails, as a local chat's rules cache expires
export const RULES_REREAD_MS: number = 5000;
// a daemon whose welcome does not list it closes the connection on a clientMcp mirror as a violation
export const CLIENT_MCP_FEATURE = 'clientMcp';
// a daemon whose welcome does not list it parses no env in an API key answer
export const BROKER_ENV_FEATURE = 'user.credentials.env';
// a daemon whose welcome does not list it drops `pending` and reads the empty values as none, so its attach waits for the reads
export const CLIENT_PENDING_FEATURE = 'client.pending';

/** A user settings file read for its permission rules, and the folder it is in. */
export interface UserRulesFile {
  readonly dir: UserRulesDir;
  readonly settings: SettingsObject;
}

/** The four user files whose permission rules a remote core layers under its host's own, most specific first (permission-settings.ts). */
export function userPermissionFiles(homedir: string): ReadonlyArray<{ readonly dir: UserRulesDir; readonly file: string }> {
  return ([['.damocles', 'settings.local.json'], ['.claude', 'settings.local.json'], ['.damocles', 'settings.json'], ['.claude', 'settings.json']] as const)
    .map(([dir, name]) => ({ dir, file: path.join(homedir, dir, name) }));
}

/** The contributed keys a remote core reads from this computer's user layer: no machine scoped key, and no Prefer API key flag, whose one copy there is clientAuth's. */
export function relayedUserSettingKeys(contributed: Pick<ContributedConfiguration, 'keys' | 'clientMachineKeys' | 'hostKeys'>): string[] {
  const prefer = new Set(PREFER_API_KEY_SETTINGS);
  // a remote core reaches the theme tools only while this computer has them on (UserScopeReach.theme), and writes artifacts
  // only while this computer has artifacts on
  return [...contributed.keys.filter((key) => !contributed.clientMachineKeys.has(key) && !contributed.hostKeys.has(key) && !prefer.has(key)), THEMES_AGENT_TOOLS_SETTING, ARTIFACTS_ENABLED_SETTING];
}

const boundedString = (value: unknown, max: number, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new Error(`The credential answer's ${what} is not a bounded string`);
  return value;
};

const boundedStrings = (value: unknown, what: string): readonly string[] => {
  if (!Array.isArray(value) || value.length > MAX_EXTRA_ITEMS) throw new Error(`The credential answer's ${what} is not a bounded list`);
  return value.map((item) => boundedString(item, MAX_EXTRA_CHARS, what));
};

/** A provider id the broker may ask for: one this computer's pi lists in its clientAuth snapshot. */
export function checkProvider(provider: string, known: HeldAuth): void {
  if (!PROVIDER_ID_PATTERN.test(provider) || !Object.hasOwn(known.providers, provider)) throw new Error(`${JSON.stringify(provider.slice(0, 64))} is not a provider this computer knows`);
}

/**
 * The answer main sends a daemon, built field by field from the local core's: one of the three types, bounded strings, a
 * bounded non-negative expiresIn (clamped to MAX_BROKER_EXPIRES_IN_MS), and an empty refresh; anything else throws. An API
 * key's env (`brokerEnvOf`) goes only with withEnv, the daemon listing BROKER_ENV_FEATURE; its forDigest, a definition digest, only
 * with the env it was read with, since it vouches for the header values the env carries.
 */
export function brokerAnswerOf(raw: unknown, withEnv = false): BrokerAnswer {
  const answer = raw as Record<string, unknown> | null;
  if (typeof answer !== 'object' || answer === null) throw new Error('The credential answer is not an object');
  switch (answer['type']) {
    case 'none':
      return { type: 'none' };
    case 'api_key': {
      const key = boundedString(answer['key'], MAX_SECRET_CHARS, 'key');
      const forDigest = answer['forDigest'] === undefined ? undefined : relayedDigestOf(answer['forDigest']);
      if (answer['forDigest'] !== undefined && forDigest === undefined) throw new Error("The credential answer's forDigest is not a definition digest");
      const bound = forDigest === undefined ? {} : { forDigest };
      if (answer['env'] === undefined) return { type: 'api_key', key, ...bound };
      const env = brokerEnvOf(answer['env']);
      if (!env) throw new Error("The credential answer's env is not a bounded set of variables");
      return withEnv ? { type: 'api_key', key, env, ...bound } : { type: 'api_key', key };
    }
    case 'oauth': {
      if (answer['refresh'] !== '') throw new Error('The credential answer carries a refresh token');
      const expiresIn = answer['expiresIn'];
      if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn < 0) throw new Error('The credential answer has no valid expiresIn');
      const optional = <T>(name: string, read: (value: unknown) => T): Record<string, T> => (answer[name] === undefined ? {} : { [name]: read(answer[name]) });
      return {
        type: 'oauth',
        access: boundedString(answer['access'], MAX_SECRET_CHARS, 'access token'),
        expiresIn: Math.min(Math.floor(expiresIn), MAX_BROKER_EXPIRES_IN_MS),
        refresh: '',
        ...optional('clientId', (value) => boundedString(value, MAX_EXTRA_CHARS, 'clientId')),
        ...optional('scopes', (value) => boundedStrings(value, 'scopes')),
        ...optional('enterpriseUrl', (value) => boundedString(value, MAX_EXTRA_CHARS, 'enterpriseUrl')),
        ...optional('accountId', (value) => boundedString(value, MAX_EXTRA_CHARS, 'accountId')),
        ...optional('availableModelIds', (value) => {
          const ids = planModelIdsOf(value);
          if (!ids) throw new Error("The credential answer's availableModelIds is not a plan list");
          return ids;
        }),
      };
    }
    default:
      throw new Error('The credential answer has an unknown type');
  }
}

/** The non-secret snapshot a daemon gets: per provider its type, OAuth expiry, whether pi holds a key, whether a key is saved, whether the applied key bills flat, whether the provider bills the sign-in by tokens, whether an OAuth sign-in bills the allowance and the models it lists, whether the saved key is preferred over a sign-in, nothing else. */
export function clientAuthOf(raw: HeldAuth): HeldAuth {
  const providers: Record<string, HeldAuthEntry> = {};
  for (const [provider, entry] of Object.entries(raw.providers)) {
    if (!PROVIDER_ID_PATTERN.test(provider)) continue;
    const plan = entry.type === 'oauth' ? planModelIdsOf(entry.availableModelIds) : undefined;
    providers[provider] = {
      type: entry.type,
      ...(entry.type === 'oauth' && typeof entry.expires === 'number' && Number.isFinite(entry.expires) ? { expires: entry.expires } : {}),
      hasKey: entry.hasKey === true,
      ...(typeof entry.keySaved === 'boolean' ? { keySaved: entry.keySaved } : {}),
      flatFee: entry.flatFee === true,
      ...(entry.tokenBilled === true ? { tokenBilled: true } : {}),
      ...(entry.type === 'oauth' && entry.allowance === true ? { allowance: true } : {}),
      ...(plan ? { availableModelIds: plan } : {}),
      ...(entry.preferApiKey === true ? { preferApiKey: true } : {}),
    };
  }
  return { providers };
}

const ruleList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((rule): rule is string => typeof rule === 'string' && rule.length > 0 && rule.length <= MAX_RULE_CHARS) : [];

/**
 * The clientUser allowlist: per user file, in loadPermissionsByPriority's order, only its allow, ask
 * and deny rules and its folder, so a `!` carve-out stays inside its file; only the given contributed keys' user values; and
 * the first user file whose rules cannot be known. Built up from those fields, so env, apiKeyHelper, hooks or anything else
 * never cross.
 */
export function clientUserOf(files: readonly UserRulesFile[], userValues: ReadonlyMap<string, unknown>, unreadable?: UnreadableRuleFile): ClientUser {
  const permissionRules: PermissionRuleLists[] = [];
  for (const { dir, settings: file } of files) {
    const permissions = file['permissions'];
    if (typeof permissions !== 'object' || permissions === null) continue;
    const lists = permissions as Record<string, unknown>;
    const rules = { allow: ruleList(lists['allow']).slice(0, MAX_RULES), ask: ruleList(lists['ask']).slice(0, MAX_RULES), deny: ruleList(lists['deny']).slice(0, MAX_RULES), dir };
    if (rules.allow.length + rules.ask.length + rules.deny.length > 0) permissionRules.push(rules);
  }
  const settings: Record<string, unknown> = {};
  for (const [key, value] of userValues) if (value !== undefined) settings[key] = value;
  return { settings, permissionRules, ...(unreadable !== undefined ? { unreadable } : {}) };
}

/** The three mirrors a remote core attaches with, as values. */
export interface ClientMirrorValues {
  readonly clientAuth: ClientAuth;
  readonly clientUser: ClientUser;
  readonly clientPolicy: ClientPolicy;
}

/** The mirrors an attach publishes: the three it starts from, then the relayed MCP servers and the managed git servers right after it. */
export interface PublishedMirrors extends ClientMirrorValues {
  readonly clientMcp: ClientMcp;
  readonly clientForges: ClientForges;
  readonly clientModels: ClientModels;
}

/**
 * The clientForges a daemon gets, rebuilt field by field: each server's id, URL, the git hosts the takeover can name and whether
 * an account exists. The daemon's parser refuses any other git host, which would close the connection.
 */
export function clientForgesOf(servers: readonly ClientForgeServer[]): ClientForges {
  return { servers: servers.map(({ id, webUrl, gitHosts, hasAccount }) => ({ id, webUrl, gitHosts: gitHosts.filter((host) => GIT_HOST.test(host)), hasAccount })) };
}

/**
 * How the engine of the host hostId (this computer's host-store id; undefined for an authority with no saved host) reaches an
 * endpoint at location: directly for a non-loopback address, an endpoint on that host, or this computer's own endpoint or
 * loopback address when the host shares this computer's loopback; through another machine otherwise, a loopback address
 * included, which reaches only the machine running the request.
 */
export function routeFor(location: EndpointLocation, loopback: boolean, hostId: string | undefined, sharedLoopback: boolean): EndpointRoute {
  switch (location.kind) {
    case 'direct':
      return loopback && !sharedLoopback ? 'relay' : 'direct';
    case 'host':
      return hostId !== undefined && location.hostId === hostId ? 'direct' : 'relay';
    case 'thisComputer':
      return sharedLoopback ? 'direct' : 'relay';
  }
}

/** A saved host an endpoint lives on, as this computer names it, and whether this computer's core reaches it now. */
export type EndpointHostOf = (hostId: string) => { readonly name: string; readonly connected: boolean } | undefined;

/**
 * What a daemon's core takes of this computer's models: templateVars, its welcome lists CLIENT_MODEL_TEMPLATE_VARS_FEATURE;
 * builtinsNeedUpdate, the built-in providers whose extra models and gateway route it refuses (builtinsNeedingUpdate).
 */
export interface DaemonModelSupport {
  readonly templateVars: boolean;
  readonly builtinsNeedUpdate: readonly string[];
}

function daemonModelSupport(features: readonly string[]): DaemonModelSupport {
  return { templateVars: features.includes(CLIENT_MODEL_TEMPLATE_VARS_FEATURE), builtinsNeedUpdate: builtinsNeedingUpdate(features) };
}

const CURRENT_DAEMON: DaemonModelSupport = { templateVars: true, builtinsNeedUpdate: [] };

/**
 * One host's clientModels from this computer's source: each definition's route for that host, location and loopback dropped,
 * rebuilt by clientModelsOf. A definition located on a saved host names that host (endpointHost): the receiving host itself on
 * its direct route, connected, and another host on a relay route, as this computer reaches it now; a host this computer no
 * longer saves reads as its id, never connected. What the daemon refuses (support) is withheld: a definition or entry holding a
 * chat template variable, and of a provider in builtinsNeedUpdate its gateway route and its entry when that holds an extra
 * model, which that daemon's picker would offer as Add to <host>; an entry of model changes alone still goes.
 */
export function clientModelsFor(source: ClientModelsSource, hostId: string | undefined, sharedLoopback: boolean, endpointHostOf: EndpointHostOf = () => undefined, support: DaemonModelSupport = CURRENT_DAEMON): RelayedClientModels {
  const refusesBuiltin = (provider: string): boolean => support.builtinsNeedUpdate.includes(provider);
  const taken = <T>(parts: readonly T[], refused: (part: T) => boolean): T[] => parts.filter((part) => (support.templateVars || !carriesTemplateVar(part)) && !refused(part));
  const definitions = taken(source.definitions, (part) => part.builtinBaseUrl !== undefined && refusesBuiltin(part.id)).map(({ location, loopback, endpointHost: _endpointHost, ...definition }) => {
    const route = routeFor(location, loopback, hostId, sharedLoopback);
    if (location.kind !== 'host' || definition.baseUrl === undefined) return { ...definition, route };
    const host = endpointHostOf(location.hostId);
    const connected = route === 'direct' || host?.connected === true;
    return { ...definition, route, endpointHost: { id: location.hostId, name: host?.name ?? location.hostId, connected } };
  });
  const relayed = clientModelsOf({ definitions, builtinEntries: taken(source.builtinEntries, (entry) => entry.models.length > 0 && refusesBuiltin(entry.provider)), shown: source.shown });
  if (relayed === undefined) throw new Error("This computer's model definitions are not a clientModels value");
  return relayed;
}

/**
 * The built-in providers whose key a host of this support never gets from this computer, since a request with it there would
 * pass this computer's route: each this computer routes whose route that host's core refuses (`builtinsNeedUpdate`) or that no
 * host receives. With the definitions not read yet, every provider whose route that host's core would refuse.
 */
export function withheldBuiltins(source: ClientModelsSource | undefined, support: DaemonModelSupport): ReadonlySet<string> {
  if (source === undefined) return new Set(support.builtinsNeedUpdate);
  const relayed = new Set(source.definitions.filter((definition) => definition.builtinBaseUrl !== undefined).map((definition) => definition.id));
  const routed = new Set([...(source.routedBuiltins ?? []), ...relayed]);
  return new Set([...routed].filter((provider) => support.builtinsNeedUpdate.includes(provider) || !relayed.has(provider)));
}

/** The providers of `withheldBuiltins` that an update of the host's Damocles would give their key again: their route crosses. */
function untilUpdateOf(source: ClientModelsSource | undefined, support: DaemonModelSupport): string[] {
  if (source === undefined) return [];
  return [...withheldBuiltins(source, support)].filter((provider) => source.definitions.some((definition) => definition.id === provider && definition.builtinBaseUrl !== undefined)).sort();
}

const sameMembers = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((member) => b.has(member));

function withoutProviders(auth: ClientAuth, withheld: ReadonlySet<string>): ClientAuth {
  if (withheld.size === 0) return auth;
  return { ...auth, providers: Object.fromEntries(Object.entries(auth.providers).filter(([provider]) => !withheld.has(provider))) };
}

/** The ids a host was sent with route relay, a built-in provider's gateway route included, sorted. */
export function relayRouteIds(models: ClientModels | undefined): string[] {
  return (models?.definitions ?? []).filter((definition) => definition.route === 'relay').map((definition) => definition.id).sort();
}

/** The local core's global memory and personal MCP servers, which a remote core reaches only through these checks. */
export interface LocalUserScope {
  readonly memorySearch: (query: string, k: number, tiers: readonly ('global' | 'note')[], injection: boolean, filters: GlobalMemorySearchFilters) => Promise<readonly SearchedGlobalMemory[]>;
  readonly memoryProfile: () => Promise<ClientGlobalProfile>;
  readonly memoryResolve: (ids: readonly string[]) => Promise<readonly GlobalMemoryResolution[]>;
  readonly memoryApply: (writes: readonly GlobalMemoryWrite[]) => Promise<{ readonly applied: number; readonly ids?: readonly string[] }>;
  readonly memoryList: (request: GlobalMemoryListRequest) => Promise<GlobalMemoryListPage>;
  readonly mcpServers: () => Promise<readonly RelayedMcpServer[]>;
  readonly mcpCall: (server: string, tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<unknown>;
  readonly mcpResources: (server: string, kind: 'resources' | 'templates', cursor: string | undefined, signal: AbortSignal) => Promise<unknown>;
  readonly mcpReadResource: (server: string, uri: string, signal: AbortSignal) => Promise<unknown>;
  // what every host's clientModels is built from
  readonly modelsSource: () => Promise<ClientModelsSource>;
}

/**
 * The servers a remote host learns of, rebuilt field by field from the local core's answer: names, descriptions, timeouts,
 * tool schemas and exposures and the resources flag, so nothing else a server's config holds (env, headers, a command or
 * url) can cross.
 */
export function relayedServersOf(raw: readonly RelayedMcpServer[]): RelayedMcpServer[] {
  return raw.map((server) => ({
    name: server.name,
    ...(server.description !== undefined ? { description: server.description } : {}),
    tools: server.tools.map((tool) => ({
      name: tool.name,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
      ...(tool.exposure !== undefined ? { exposure: tool.exposure } : {}),
    })),
    resources: server.resources,
    ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
  }));
}

/**
 * Refuses a user.memory.list page that is not what was asked: more rows than the bound, a row that is not a note or lacks every
 * tag asked for, more bytes than the budget unless it is one row, a row not strictly after the cursor and the row before it, or a
 * next that is not the last row's key, so the remote core's paging always advances.
 */
export function checkListPage(request: GlobalMemoryListRequest, page: GlobalMemoryListPage): void {
  const { rows, next } = page;
  if (rows.length > MAX_RELAYED_MEMORIES) throw new Error(`The global memory list answered ${rows.length} rows, over its bound`);
  let bytes = 0;
  let previous = request.cursor;
  for (const row of rows) {
    if (row.kind !== 'note') throw new Error('The global memory list answered a row that is not a note');
    if (request.tags !== undefined && request.tags.length > 0 && !carriesAnyTag(row.tags, request.tags)) throw new Error('The global memory list answered a row without a tag it was asked for');
    if (previous !== undefined && !listedAfter(row, previous)) throw new Error('The global memory list answered a row out of order');
    bytes += listedMemoryBytes(row);
    previous = row;
  }
  if (rows.length > 1 && bytes > MAX_GLOBAL_MEMORY_LIST_BYTES) throw new Error(`The global memory list answered ${bytes} bytes, over its budget`);
  const last = rows.at(-1);
  if (next !== undefined && (last === undefined || next.createdAt !== last.createdAt || next.id !== last.id)) throw new Error("The global memory list's next is not its last row");
}

/** What `answer` settles to, or a rejection once ms pass first; the remote core treats that as a failure of its call. */
async function withinTimeout<T>(what: string, ms: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`This computer's core did not answer ${what} within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** An MCP result a personal server answered: an object, as every MCP result is. */
function mcpResultOf(raw: unknown, what: string): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`The answer of ${what} is not an MCP result`);
  return raw;
}

export interface UserRelaysDeps {
  // the local core's requests, run on the running core (they wait through its restart)
  readonly resolveCredential: (provider: string) => Promise<BrokerAnswer>;
  readonly clientAuth: () => Promise<HeldAuth>;
  // this computer's voice capability (HostCapabilities.voice)
  readonly voice: boolean;
  readonly homedir: string;
  // the contributed keys core reads from the user layer, and their values in this computer's user settings
  readonly userSettingKeys: () => readonly string[];
  readonly userValue: (key: string) => unknown;
  // the authority's configured policy from this computer's host store: YOLO, the default mode and agent forwarding
  readonly hostPolicy: (authorityKey: string) => Pick<ClientPolicy, 'allowBypass' | 'defaultPermissionMode' | 'agentForwarding'>;
  // the host store has a record for the authority; the git relay answers nothing to one without
  readonly savedHost: (authorityKey: string) => boolean;
  // the authority's host-store id, which an endpoint's location names; undefined for one with no saved host (the loopback daemon)
  readonly hostIdOf: (authorityKey: string) => string | undefined;
  // a saved host's latest verdicts on this computer's relayed models, which this computer's core shows; undefined: none known
  readonly hostVerdicts: (hostId: string, verdicts: ClientModelVerdicts | undefined) => Promise<void>;
  readonly local: LocalUserScope;
  // the local core's managed servers once it read its forge files or failed to: never a login or a token
  readonly forges: () => Promise<readonly ClientForgeServer[]>;
  // the saved host an endpoint lives on and whether this computer reaches it now (EndpointRelay.connected)
  readonly endpointHost: EndpointHostOf;
  // this computer's core: the ids an attach was sent with route relay (endpoint.serve.relayed), and the token it answers that
  // attach's broker for one of them instead of the key (endpoint.serve.token)
  readonly relayed: (asker: EndpointAsker, definitionIds: readonly string[]) => Promise<void>;
  readonly relayToken: (asker: EndpointAsker, definitionId: string) => Promise<BrokerAnswer>;
  // this computer's engine is halted, so no read of its sign-ins lands before Restart Engine
  readonly engineHalted: () => boolean;
  // withheldUntilUpdate(authorityKey) may answer differently
  readonly withheldChanged?: (authorityKey: string) => void;
  // where a user rules file that starts failing to read is told
  readonly notifications: ConfigNotices;
  readonly log: (line: string) => void;
}

type Publish = <K extends keyof PublishedMirrors>(topic: K, value: PublishedMirrors[K]) => void;

// pending: its daemon lists CLIENT_PENDING_FEATURE; mcp: CLIENT_MCP_FEATURE; forges: CLIENT_FORGES_FEATURE and the authority is
// a saved host; models: CLIENT_MODELS_FEATURE, with the clientModels last published to it; modelSupport: what its core takes of
// them; withheld: the providers its last clientAuth left out (withheldBuiltins), and those of them an update gives back;
// hostId: the saved host's id; asker: who the attach is to this computer's core, with the relay route ids last reported for it
interface RelayAttach {
  readonly authorityKey: string;
  readonly sharedLoopback: boolean;
  readonly pending: boolean;
  readonly mcp: boolean;
  readonly forges: boolean;
  policy: string;
  readonly models: boolean;
  readonly modelSupport: DaemonModelSupport;
  withheld: ReadonlySet<string>;
  untilUpdate: readonly string[];
  readonly hostId: string | undefined;
  sentModels: ClientModels | undefined;
  readonly asker: EndpointAsker;
  sentRelayed: string | undefined;
}

/**
 * Serves a remote core's user.credentials and keeps each attach's client mirrors current: a sign-in or out in the User tab
 * (the local core's user.clientAuthChanged) and a change of the user files publish a delta to every attached authority.
 */
export class UserRelays implements Disposable {
  private readonly deps: UserRelaysDeps;
  // expiries on this computer's clock; each send turns them into the ms left
  private auth: HeldAuth = { providers: {} };
  private user: ClientUser = { settings: {}, permissionRules: [] };
  // why each is not known yet; undefined once a read of it landed
  private authPending: ClientPending | undefined = 'reading';
  private userPending: ClientPending | undefined = 'reading';
  // each attach's publish, by the authority it attached
  private readonly attached = new Map<Publish, RelayAttach>();
  // this computer's definitions as last read, and why they are not known yet (undefined once a read of them landed)
  private modelsSource: ClientModelsSource | undefined;
  private modelsPending: ClientPending | undefined = 'reading';
  private modelsRefresh: Promise<void> = Promise.resolve();
  // each saved host's latest verdicts, which a new local core is told again
  private readonly verdicts = new Map<string, ClientModelVerdicts>();
  // the managed servers as last published, and whether a read of them landed
  private forges: ClientForges = { servers: [] };
  private forgesKnown = false;
  private forgesRefresh: Promise<void> = Promise.resolve();
  private lastAuthRead = Number.NEGATIVE_INFINITY;
  // the personal MCP servers marked available on remote hosts, as last published; each relayed request is checked against them
  private mcp: readonly RelayedMcpServer[] = [];
  // why they are not known yet; undefined once a read of them landed
  private mcpPending: ClientPending | undefined = 'reading';
  private mcpRefresh: Promise<void> = Promise.resolve();
  // settles once the first read of them landed or failed, which a relayed request waits for
  private readonly mcpRead: Promise<void>;
  private mcpReadSettled!: () => void;
  // one refresh of each mirror at a time, so the last to publish read after every earlier one
  private authRefresh: Promise<void> = Promise.resolve();
  private userRefresh: Promise<void> = Promise.resolve();
  // settle once the first read of each landed or failed, which an older daemon's attach waits for
  private readonly authRead: Promise<void>;
  private authReadSettled!: () => void;
  private readonly userRead: Promise<void>;
  private userReadSettled!: () => void;
  private readonly forgesRead: Promise<void>;
  private forgesReadSettled!: () => void;
  // the definitions decide which providers an older daemon's clientAuth leaves out (withheldBuiltins)
  private readonly modelsRead: Promise<void>;
  private modelsReadSettled!: () => void;
  // per user rules file: the settings of its last successful read, and why its latest read failed (undefined: it read)
  private readonly ruleFiles = new Map<string, { readonly lastGood: SettingsObject | undefined; readonly failure: string | undefined }>();
  private rulesReread: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(deps: UserRelaysDeps) {
    this.deps = deps;
    this.forgesRead = new Promise((resolve) => (this.forgesReadSettled = resolve));
    this.mcpRead = new Promise((resolve) => (this.mcpReadSettled = resolve));
    this.authRead = new Promise((resolve) => (this.authReadSettled = resolve));
    this.userRead = new Promise((resolve) => (this.userReadSettled = resolve));
    this.modelsRead = new Promise((resolve) => (this.modelsReadSettled = resolve));
  }

  /**
   * The values an attach of authorityKey starts from; its publish hears every later change until disposed. A daemon listing
   * CLIENT_PENDING_FEATURE starts at once, with the sign-ins and user files marked pending until read, and hears the personal
   * MCP servers and managed servers marked pending, then once read. Any other daemon would read those empty values as none, so its attach waits
   * until the first read of each of the four, and of this computer's definitions, settled. sharedLoopback: ClientPolicy's. features: the daemon's
   * welcome.features, which decide the topics it hears. asker: who this attach is to this computer's core (EndpointRelay).
   */
  attach(publish: Publish, authorityKey: string, sharedLoopback: boolean, features: readonly string[], asker: EndpointAsker): { readonly mirrors: Promise<ClientMirrorValues>; readonly subscription: Disposable } {
    let disposed = false;
    const subscription = {
      dispose: () => {
        disposed = true;
        const attach = this.attached.get(publish);
        this.attached.delete(publish);
        // the host's verdicts were about this connection's mirror; none are known until another attach hears new ones
        if (attach?.hostId !== undefined && ![...this.attached.values()].some((other) => other.hostId === attach.hostId)) this.forgetVerdicts(attach.hostId);
        if (attach !== undefined && attach.untilUpdate.length > 0) this.deps.withheldChanged?.(authorityKey);
      },
    };
    if (features.includes(CLIENT_PENDING_FEATURE)) return { mirrors: Promise.resolve(this.register(publish, authorityKey, sharedLoopback, features, true, asker)), subscription };
    const mirrors = Promise.all([this.authRead, this.userRead, this.mcpRead, this.forgesRead, this.modelsRead])
      .then(() => (disposed ? this.valuesOf(authorityKey, sharedLoopback, false, features) : this.register(publish, authorityKey, sharedLoopback, features, false, asker)));
    return { mirrors, subscription };
  }

  /** The engine halted or started: sign-ins whose last read failed are pending for the reason that holds now; a read under way stays reading. */
  engineHaltedChanged(): void {
    const reason = this.deps.engineHalted() ? 'engineStopped' : 'readFailed';
    if (this.authPending !== undefined && this.authPending !== 'reading') this.authPendingBecause(reason);
    if (this.modelsPending !== undefined && this.modelsPending !== 'reading') this.modelsPendingBecause(reason);
  }

  private clientAuthFor(withheld: ReadonlySet<string>): ClientAuth {
    return withoutProviders(sentClientAuth(this.auth, Date.now()), withheld);
  }

  private valuesOf(authorityKey: string, sharedLoopback: boolean, pending: boolean, features: readonly string[]): ClientMirrorValues {
    return {
      clientAuth: pending && this.authPending !== undefined ? { providers: {}, pending: this.authPending } : this.clientAuthFor(withheldBuiltins(this.modelsSource, daemonModelSupport(features))),
      clientUser: pending && this.userPending !== undefined ? { settings: {}, permissionRules: [], pending: this.userPending } : this.user,
      clientPolicy: this.policyOf(authorityKey, sharedLoopback),
    };
  }

  // registered with the values it starts from, so no delta reaches it before them
  private register(publish: Publish, authorityKey: string, sharedLoopback: boolean, features: readonly string[], pending: boolean, asker: EndpointAsker): ClientMirrorValues {
    const values = this.valuesOf(authorityKey, sharedLoopback, pending, features);
    const mcp = features.includes(CLIENT_MCP_FEATURE);
    // a takeover there could never be answered, so its git keeps the user's own helpers
    const forges = features.includes(CLIENT_FORGES_FEATURE) && this.deps.savedHost(authorityKey);
    // every build that lists it lists CLIENT_PENDING_FEATURE too, so a pending value always has a parser there
    const models = features.includes(CLIENT_MODELS_FEATURE);
    const modelSupport = daemonModelSupport(features);
    const attach: RelayAttach = {
      authorityKey, sharedLoopback, pending, mcp, forges, policy: JSON.stringify(values.clientPolicy), models, modelSupport,
      withheld: withheldBuiltins(this.modelsSource, modelSupport), untilUpdate: untilUpdateOf(this.modelsSource, modelSupport),
      hostId: this.deps.hostIdOf(authorityKey), sentModels: undefined, asker, sentRelayed: undefined,
    };
    this.attached.set(publish, attach);
    if (attach.untilUpdate.length > 0) this.deps.withheldChanged?.(authorityKey);
    // an empty list included: a core keeps a detached client's last list, which a reattach must replace; each is marked
    // pending until its first read lands
    if (mcp) publish('clientMcp', pending && this.mcpPending !== undefined ? { servers: [], pending: this.mcpPending } : { servers: this.mcp });
    if (forges) publish('clientForges', !pending || this.forgesKnown ? this.forges : { servers: [], pending: true });
    if (models) this.publishModels(publish, attach);
    return values;
  }

  // the attach's clientModels as this computer's definitions stand, unless it already holds that value
  private publishModels(publish: Publish, attach: RelayAttach): void {
    const next: ClientModels = this.modelsPending !== undefined || this.modelsSource === undefined
      ? { definitions: [], builtinEntries: [], shown: {}, pending: this.modelsPending ?? 'reading' }
      : clientModelsFor(this.modelsSource, attach.hostId, attach.sharedLoopback, this.deps.endpointHost, attach.modelSupport).models;
    if (attach.sentModels !== undefined && JSON.stringify(next) === JSON.stringify(attach.sentModels)) return;
    attach.sentModels = next;
    publish('clientModels', next);
    this.reportRelayed(attach);
  }

  // this computer's core serves an attach only the definitions it was sent with route relay, so it hears each change of them
  private reportRelayed(attach: RelayAttach, again = false): void {
    const ids = relayRouteIds(attach.sentModels);
    const text = JSON.stringify(ids);
    if (!again && text === attach.sentRelayed) return;
    attach.sentRelayed = text;
    this.deps.relayed(attach.asker, ids).catch((err: unknown) => this.deps.log(`[remote] telling the engine the relayed models of ${attach.asker.hostId} failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** A host's attach started or ended, or its connection changed: each attach whose definitions name a host hears its connected state. */
  endpointHostsChanged(): void {
    for (const [publish, attach] of this.attached) if (attach.models) this.publishModels(publish, attach);
  }

  /** A new local core knows no attach: it is told each one's relay route ids again. */
  resendRelayed(): void {
    for (const attach of this.attached.values()) if (attach.models) this.reportRelayed(attach, true);
  }

  /** This computer's definitions or shown selection changed (or the local core started): re-reads them, and each attach whose daemon lists userModels hears its own clientModels where it differs. */
  modelsChanged(): Promise<void> {
    const refresh = this.modelsRefresh.then(async () => {
      this.modelsPendingBecause('reading');
      let next: ClientModelsSource;
      try {
        next = await this.deps.local.modelsSource();
        // what a refusal leaves out does not depend on the host, so one build tells the count
        const { refused, dropped } = clientModelsFor(next, undefined, false);
        if (refused.length > 0 || dropped > 0) this.deps.log(`[remote] clientModels: ${refused.length} definitions, entries or shown lists refused, ${dropped} dropped past the size bound`);
      } catch (err) {
        this.modelsPendingBecause(this.deps.engineHalted() ? 'engineStopped' : 'readFailed');
        throw err;
      }
      this.modelsSource = next;
      this.modelsPending = undefined;
      for (const [publish, attach] of this.attached) if (attach.models) this.publishModels(publish, attach);
      this.publishWithheld();
    }).finally(() => this.modelsReadSettled());
    this.modelsRefresh = refresh.catch(() => undefined);
    return refresh;
  }

  // each attach whose withheld providers changed hears its clientAuth again, unless it holds a pending one the next read replaces
  private publishWithheld(): void {
    for (const [publish, attach] of this.attached) {
      const withheld = withheldBuiltins(this.modelsSource, attach.modelSupport);
      const untilUpdate = untilUpdateOf(this.modelsSource, attach.modelSupport);
      if (JSON.stringify(untilUpdate) !== JSON.stringify(attach.untilUpdate)) {
        attach.untilUpdate = untilUpdate;
        this.deps.withheldChanged?.(attach.authorityKey);
      }
      if (sameMembers(withheld, attach.withheld)) continue;
      attach.withheld = withheld;
      if (!(attach.pending && this.authPending !== undefined)) publish('clientAuth', this.clientAuthFor(withheld));
    }
  }

  /**
   * The built-in providers whose key this computer withholds from the authority's latest attach until its Damocles is updated:
   * this computer routes them and that host's core ignores the route. None while it has no attach.
   */
  withheldUntilUpdate(authorityKey: string): readonly string[] {
    return [...this.attached.values()].filter((attach) => attach.authorityKey === authorityKey).at(-1)?.untilUpdate ?? [];
  }

  /**
   * Whether a credential of provider pushed to the authority would pass this computer's route there, judged as credentials()
   * judges an ask, against the authority's latest attach, or as the oldest daemon's when it has none.
   */
  async keyWithheld(authorityKey: string, provider: string): Promise<boolean> {
    await this.modelsRefresh;
    if (this.modelsSource === undefined) await this.modelsChanged();
    const attach = [...this.attached.values()].filter((candidate) => candidate.authorityKey === authorityKey).at(-1);
    return withheldBuiltins(this.modelsSource, attach?.modelSupport ?? daemonModelSupport([])).has(provider);
  }

  private modelsPendingBecause(reason: ClientPending): void {
    if (this.modelsPending === undefined || this.modelsPending === reason) return;
    this.modelsPending = reason;
    for (const [publish, attach] of this.attached) if (attach.models) this.publishModels(publish, attach);
  }

  /**
   * A remote core's verdicts on this computer's relayed models: only ids of definitions and entries this attach was sent cross to
   * this computer's core, as the host's latest. A host with no saved record has no id the local core could name it by.
   */
  async modelVerdicts(authorityKey: string, verdicts: ClientModelVerdicts): Promise<void> {
    const attach = [...this.attached.values()].find((candidate) => candidate.authorityKey === authorityKey && candidate.models);
    if (attach === undefined) throw new Error(`${authorityKey} is not attached with userModels`);
    if (attach.hostId === undefined) return;
    const sent = attach.sentModels;
    const definitionIds = new Set(sent?.definitions.map((definition) => definition.id));
    const providers = new Set(sent?.builtinEntries.map((entry) => entry.provider));
    const checked: ClientModelVerdicts = {
      definitions: Object.fromEntries(Object.entries(verdicts.definitions).filter(([id]) => definitionIds.has(id))),
      builtins: Object.fromEntries(Object.entries(verdicts.builtins).filter(([provider]) => providers.has(provider))),
    };
    this.verdicts.set(attach.hostId, checked);
    await this.deps.hostVerdicts(attach.hostId, checked);
  }

  /** A new local core starts with no verdicts: it is told each attached host's latest again. */
  resendVerdicts(): Promise<void> {
    return Promise.all([...this.verdicts].map(([hostId, verdicts]) => this.deps.hostVerdicts(hostId, verdicts))).then(() => undefined);
  }

  private forgetVerdicts(hostId: string): void {
    if (!this.verdicts.delete(hostId)) return;
    this.deps.hostVerdicts(hostId, undefined).catch((err: unknown) => this.deps.log(`[remote] clearing the model verdicts of ${hostId} failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  // a pending value reaches only the attaches whose daemon reads it
  private authPendingBecause(reason: ClientPending): void {
    if (this.authPending === undefined || this.authPending === reason) return;
    this.authPending = reason;
    for (const [publish, attach] of this.attached) if (attach.pending) publish('clientAuth', { providers: {}, pending: reason });
  }

  private userPendingBecause(reason: ClientPending): void {
    if (this.userPending === undefined || this.userPending === reason) return;
    this.userPending = reason;
    for (const [publish, attach] of this.attached) if (attach.pending) publish('clientUser', { settings: {}, permissionRules: [], pending: reason });
  }

  private mcpPendingBecause(reason: ClientPending): void {
    if (this.mcpPending === undefined || this.mcpPending === reason) return;
    this.mcpPending = reason;
    for (const [publish, attach] of this.attached) if (attach.pending && attach.mcp) publish('clientMcp', { servers: [], pending: reason });
  }

  /** The authority's host settings changed: each attach of it whose clientPolicy differs hears the new one. */
  policyChanged(authorityKey: string): void {
    for (const [publish, attach] of this.attached) {
      if (attach.authorityKey !== authorityKey) continue;
      const next = this.policyOf(authorityKey, attach.sharedLoopback);
      const text = JSON.stringify(next);
      if (text === attach.policy) continue;
      attach.policy = text;
      publish('clientPolicy', next);
    }
  }

  private policyOf(authorityKey: string, sharedLoopback: boolean): ClientPolicy {
    const { allowBypass, defaultPermissionMode, agentForwarding } = this.deps.hostPolicy(authorityKey);
    return {
      voice: this.deps.voice,
      allowBypass,
      ...(defaultPermissionMode !== undefined ? { defaultPermissionMode } : {}),
      ...(agentForwarding === true ? { agentForwarding } : {}),
      ...(sharedLoopback ? { sharedLoopback } : {}),
    };
  }

  /** The local core's credentials changed (or it started): re-reads its snapshot and publishes it where it differs. */
  authChanged(): Promise<void> {
    const refresh = this.authRefresh.then(() => this.refreshAuth()).finally(() => this.authReadSettled());
    this.authRefresh = refresh.catch(() => undefined);
    return refresh;
  }

  /** The user files or settings changed: re-reads the allowlist and publishes it where it differs. */
  userChanged(): Promise<void> {
    const refresh = this.userRefresh.then(() => this.refreshUser()).finally(() => this.userReadSettled());
    this.userRefresh = refresh.catch(() => undefined);
    return refresh;
  }

  /** The marked personal servers or their tools changed (or the local core started): re-reads and publishes them where they differ. */
  mcpChanged(): Promise<void> {
    const refresh = this.mcpRefresh.then(async () => {
      this.mcpPendingBecause('reading');
      let next: RelayedMcpServer[];
      try {
        next = relayedServersOf(await this.deps.local.mcpServers());
      } catch (err) {
        this.mcpPendingBecause('readFailed');
        throw err;
      }
      const first = this.mcpPending !== undefined;
      this.mcpPending = undefined;
      if (!first && JSON.stringify(next) === JSON.stringify(this.mcp)) return;
      this.mcp = next;
      for (const [publish, attach] of this.attached) if (attach.mcp) publish('clientMcp', { servers: next });
    }).finally(() => this.mcpReadSettled());
    this.mcpRefresh = refresh.catch(() => undefined);
    return refresh;
  }

  /** The local core's forge mirror changed (or it started): re-reads the servers, and each attach whose daemon lists clientForges hears them where they differ. */
  forgesChanged(): Promise<void> {
    const refresh = this.forgesRefresh.then(async () => {
      const next = clientForgesOf(await this.deps.forges());
      const first = !this.forgesKnown;
      this.forgesKnown = true;
      if (!first && JSON.stringify(next) === JSON.stringify(this.forges)) return;
      this.forges = next;
      for (const [publish, attach] of this.attached) if (attach.forges) publish('clientForges', next);
    }).finally(() => this.forgesReadSettled());
    this.forgesRefresh = refresh.catch(() => undefined);
    return refresh;
  }

  /** A remote core's search of this computer's global memory (injection: its injection's gate): at most k rows, each of a tier it asked for. */
  async memorySearch(authority: string, query: string, k: number, tiers: readonly ('global' | 'note')[], injection = false, filters: GlobalMemorySearchFilters = {}): Promise<readonly SearchedGlobalMemory[]> {
    const found = await withinTimeout('user.memory.search', GLOBAL_MEMORY_READ_TIMEOUT_MS, this.deps.local.memorySearch(query, k, tiers, injection, filters));
    if (found.length > k) throw new Error(`The global memory search answered ${found.length} rows for ${k}`);
    for (const memory of found) {
      if (!tiers.includes(memory.kind === 'note' ? 'note' : 'global')) throw new Error('The global memory search answered a row of a tier it was not asked for');
    }
    this.deps.log(`[remote] user.memory.search for ${authority}: ${found.length} rows`);
    return found;
  }

  /** This computer's global profile, pinned globals and global preferences: at most the bound each, each of its own kind. */
  async memoryProfile(): Promise<ClientGlobalProfile> {
    const answer = await withinTimeout('user.memory.profile', GLOBAL_MEMORY_READ_TIMEOUT_MS, this.deps.local.memoryProfile());
    if (answer.pinned.length > MAX_STANDING_GLOBALS || answer.preferences.length > MAX_STANDING_GLOBALS) throw new Error('The global profile answer lists more memories than its bound');
    if (answer.pinned.some((memory) => memory.kind === 'note') || answer.preferences.some((memory) => memory.kind !== 'preference')) throw new Error('The global profile answer lists a memory of the wrong kind');
    return answer;
  }

  /** The current version of global memories a remote core named by id: one answer per id it asked about, no other. */
  async memoryResolve(ids: readonly string[]): Promise<readonly GlobalMemoryResolution[]> {
    const answers = await withinTimeout('user.memory.resolve', GLOBAL_MEMORY_READ_TIMEOUT_MS, this.deps.local.memoryResolve(ids));
    if (answers.length > ids.length || answers.some((answer) => !ids.includes(answer.id))) throw new Error('The global memory answer names an id it was not asked about');
    return answers;
  }

  /** Applies a remote core's writes in order and acknowledges the byte offset after the last one applied, and the row of each. */
  async memoryApply(authority: string, entries: readonly { readonly end: number; readonly write: GlobalMemoryWrite }[]): Promise<{ readonly through: number; readonly ids?: readonly string[] }> {
    const { applied, ids } = await withinTimeout('user.memory.apply', GLOBAL_MEMORY_APPLY_TIMEOUT_MS, this.deps.local.memoryApply(entries.map((entry) => entry.write)));
    if (!Number.isInteger(applied) || applied < 0 || applied > entries.length) throw new Error(`The global memory apply answered ${applied} for ${entries.length} writes`);
    if (ids !== undefined && ids.length !== applied) throw new Error(`The global memory apply answered ${ids.length} rows for ${applied} writes`);
    this.deps.log(`[remote] user.memory.apply for ${authority}: ${applied} of ${entries.length} writes`);
    return { through: applied === 0 ? 0 : entries[applied - 1]!.end, ...(ids !== undefined ? { ids } : {}) };
  }

  /** One page of this computer's latest global rows a remote core lists, checked before it leaves (checkListPage). */
  async memoryList(authority: string, request: GlobalMemoryListRequest): Promise<GlobalMemoryListPage> {
    const page = await withinTimeout('user.memory.list', GLOBAL_MEMORY_READ_TIMEOUT_MS, this.deps.local.memoryList(request));
    checkListPage(request, page);
    this.deps.log(`[remote] user.memory.list for ${authority}: ${page.rows.length} rows${page.next !== undefined ? ', more to come' : ''}`);
    return page;
  }

  /** A server published now; a request that arrives before the first read waits for it, as a credential ask waits for its snapshot. */
  private async relayedServer(server: string): Promise<RelayedMcpServer> {
    await this.mcpRead;
    const found = this.mcp.find((candidate) => candidate.name === server);
    if (!found) throw new Error(`MCP server ${JSON.stringify(server.slice(0, 64))} is not available on remote hosts`);
    return found;
  }

  /** A remote core's call of a personal server: only a server marked available, and only a tool it lists; its caller's abort ends it. */
  async mcpCall(authority: string, server: string, tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
    if (!(await this.relayedServer(server)).tools.some((candidate) => candidate.name === tool)) throw new Error(`MCP server ${JSON.stringify(server.slice(0, 64))} has no tool ${JSON.stringify(tool.slice(0, 64))}`);
    this.deps.log(`[remote] user.mcp.call for ${authority}: ${server}`);
    return mcpResultOf(await this.deps.local.mcpCall(server, tool, args, signal), `MCP server ${server}`);
  }

  /** A remote core's resource listing of a personal server: only a server marked available that offers resources. */
  async mcpResources(authority: string, server: string, kind: 'resources' | 'templates', cursor: string | undefined, signal: AbortSignal): Promise<unknown> {
    if (!(await this.relayedServer(server)).resources) throw new Error(`MCP server ${JSON.stringify(server.slice(0, 64))} offers no resources`);
    this.deps.log(`[remote] user.mcp.resources for ${authority}: ${server}`);
    return mcpResultOf(await this.deps.local.mcpResources(server, kind, cursor, signal), `MCP server ${server}`);
  }

  async mcpReadResource(authority: string, server: string, uri: string, signal: AbortSignal): Promise<unknown> {
    if (!(await this.relayedServer(server)).resources) throw new Error(`MCP server ${JSON.stringify(server.slice(0, 64))} offers no resources`);
    this.deps.log(`[remote] user.mcp.readResource for ${authority}: ${server}`);
    return mcpResultOf(await this.deps.local.mcpReadResource(server, uri, signal), `MCP server ${server}`);
  }

  // a failed read keeps a pending value pending, with why, until a read lands; a known value stays as last read
  private async refreshAuth(): Promise<void> {
    this.lastAuthRead = Date.now();
    this.authPendingBecause('reading');
    let next: HeldAuth;
    try {
      next = clientAuthOf(await this.deps.clientAuth());
    } catch (err) {
      this.authPendingBecause(this.deps.engineHalted() ? 'engineStopped' : 'readFailed');
      throw err;
    }
    const wasPending = this.authPending !== undefined;
    this.authPending = undefined;
    const changed = JSON.stringify(next) !== JSON.stringify(this.auth);
    if (!changed && !wasPending) return;
    this.auth = next;
    for (const [publish, attach] of this.attached) if (changed || attach.pending) publish('clientAuth', this.clientAuthFor(attach.withheld));
  }

  private async refreshUser(): Promise<void> {
    this.userPendingBecause('reading');
    let next: ClientUser;
    try {
      const reads = await Promise.all(userPermissionFiles(this.deps.homedir).map(async ({ dir, file }) => ({ dir, read: await this.readRulesFile(file) })));
      this.scheduleRulesReread();
      const files = reads.flatMap(({ dir, read }) => ('settings' in read ? [{ dir, settings: read.settings }] : []));
      const unreadable = reads.flatMap(({ read }) => ('unreadable' in read ? [read.unreadable] : []))[0];
      const values = new Map(this.deps.userSettingKeys().map((key) => [key, this.deps.userValue(key)] as const));
      next = clientUserOf(files, values, unreadable);
    } catch (err) {
      this.userPendingBecause('readFailed');
      throw err;
    }
    const wasPending = this.userPending !== undefined;
    this.userPending = undefined;
    const changed = JSON.stringify(next) !== JSON.stringify(this.user);
    if (!changed && !wasPending) return;
    this.user = next;
    for (const [publish, attach] of this.attached) if (changed || attach.pending) publish('clientUser', next);
  }

  /**
   * A remote core's broker asks for a provider's credential: always this computer's, checked before it leaves. features: the
   * daemon's welcome.features; attachId: the attach the ask arrived on, whose clientModels and token decide a relayed definition.
   */
  async credentials(authority: string, provider: string, features: readonly string[] = [], attachId?: string): Promise<BrokerAnswer> {
    // a read under way (the one each local core start makes) lands before an ask is judged against the snapshot
    await this.authRefresh;
    // a provider signed in since the last snapshot is listed once it is re-read; an id that cannot be one never asks
    if (PROVIDER_ID_PATTERN.test(provider) && !Object.hasOwn(this.auth.providers, provider) && Date.now() - this.lastAuthRead >= AUTH_REREAD_MS) await this.authChanged();
    checkProvider(provider, this.auth);
    await this.modelsRefresh;
    // which ids are this computer's own definitions is unknown until a read lands, so no credential is answered before
    if (this.modelsSource === undefined) await this.modelsChanged();
    if (withheldBuiltins(this.modelsSource, daemonModelSupport(features)).has(provider)) {
      this.deps.log(`[remote] user.credentials ${provider} for ${authority}: answered none, a host that would send it past this computer's ${provider} route`);
      return { type: 'none' };
    }
    const attach = [...this.attached.values()].find((candidate) => candidate.authorityKey === authority && candidate.models && (attachId === undefined || candidate.asker.attachId === attachId));
    const route = this.relayedRouteTo(attach, provider);
    if (route === 'relay') {
      // the host gets this computer's token for the attach, which the machine running the request swaps for the key
      this.deps.log(`[remote] user.credentials ${provider} for ${authority}: a relay route's token`);
      const answer = brokerAnswerOf(await this.deps.relayToken(attach!.asker, provider));
      // only a token leaves for a relay route, so an engine that answered anything else never hands the host a key
      if (answer.type !== 'none' && !(answer.type === 'api_key' && ENDPOINT_TOKEN_PATTERN.test(answer.key))) throw new Error(`This computer's engine answered the relay route ${provider} with something other than a token`);
      return answer;
    }
    if (route === 'none') {
      this.deps.log(`[remote] user.credentials ${provider} for ${authority}: answered none, a definition that host was not sent`);
      return { type: 'none' };
    }
    this.deps.log(`[remote] user.credentials ${provider} for ${authority}`);
    return brokerAnswerOf(await this.deps.resolveCredential(provider), features.includes(BROKER_ENV_FEATURE));
  }

  // A user definition's key and header values go only to a host whose clientModels carried it with route direct; one carried
  // with route relay gets a token, and any other host none. Any other provider id is no user definition's and passes.
  private relayedRouteTo(attach: RelayAttach | undefined, provider: string): 'direct' | 'relay' | 'none' | 'other' {
    const definedHere = this.modelsSource?.definitions.some((definition) => definition.id === provider && definition.baseUrl !== undefined) === true;
    if (!definedHere) return 'other';
    const definition = attach?.sentModels?.definitions.find((candidate) => candidate.id === provider && candidate.baseUrl !== undefined);
    return definition?.route ?? 'none';
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.rulesReread);
    this.attached.clear();
  }

  // a file whose read failed may answer again with no change a watcher reports (a drive back online), so it is read again
  private scheduleRulesReread(): void {
    clearTimeout(this.rulesReread);
    this.rulesReread = undefined;
    if (this.disposed || ![...this.ruleFiles.values()].some((record) => record.failure !== undefined)) return;
    this.rulesReread = setTimeout(() => {
      this.userChanged().catch((err: unknown) => this.deps.log(`[remote] reading the user settings for remote chats failed: ${err instanceof Error ? err.message : String(err)}`));
    }, RULES_REREAD_MS);
    this.rulesReread.unref();
  }

  /**
   * A user rules file's settings: a missing file's, and one that does not parse, are empty; one that cannot be checked or read
   * gives those of its last successful read, else its unreadable marker. The user gets a notice each time it starts failing, and
   * the log a line then and when it fails for another reason, so the reads again while it fails add none.
   */
  private async readRulesFile(file: string): Promise<{ readonly settings: SettingsObject } | { readonly unreadable: UnreadableRuleFile }> {
    const read = await readRuleFileText(file, userConfigBase(file, this.deps.homedir));
    if ('unreadable' in read) {
      const previous = this.ruleFiles.get(file);
      const lastGood = previous?.lastGood;
      const failure = englishText(read.unreadable);
      if (previous?.failure !== failure) this.deps.log(`[remote] ${file} could not be read (${failure}); ${lastGood ? 'remote chats keep the rules it last read' : 'it was never read, so remote chats cannot know its rules'}`);
      if (previous?.failure === undefined) void this.deps.notifications.warn(lastGood ? keptRulesText(file, read.unreadable) : unreadableRulesText(file, read.unreadable));
      this.ruleFiles.set(file, { lastGood, failure });
      return lastGood ? { settings: lastGood } : { unreadable: { file, reason: read.unreadable } };
    }
    let settings: SettingsObject = {};
    if ('text' in read) {
      try {
        settings = parseSettingsText(read.text, file);
      } catch (err) {
        this.deps.log(`[remote] ${file} is not a settings object, so remote chats get none of its rules: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.ruleFiles.set(file, { lastGood: settings, failure: undefined });
    return { settings };
  }
}
