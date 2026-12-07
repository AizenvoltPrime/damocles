/**
 * Pure logic behind `McpServerFormDialog.vue` — form state, validation and config assembly.
 *
 * Extracted from the component because nothing in this repo unit-tests a `.vue` script block;
 * keeping the rules here means they are covered by ordinary unit tests.
 *
 * The rules mirror `mcp-config-validate.ts` exactly. The extension re-validates and is the source
 * of truth — this layer exists so the user sees an inline error on the offending field instead of a
 * notification arriving after the fact.
 */
import { mcpServerNamespaceKey, SHADOWING_SOURCES } from '@shared/types/mcp';
import type {
  McpProtocolSetting,
  McpServerConfig,
  McpServerStatusInfo,
  McpStdioServerConfig,
  McpHttpServerConfig,
  McpOAuthConfig,
} from '@shared/types/mcp';

/** Which half of the `McpServerConfig` union the form is editing. */
export type McpFormMode = 'stdio' | 'remote';

/**
 * The remote transport discriminant, kept as read so an edit writes back the spelling the file had,
 * absence included. `stdio` needs no discriminant: `command` identifies it.
 */
export type McpRemoteType = McpHttpServerConfig['type'];

/**
 * Row identity, minted once per row and never reused.
 *
 * `v-for` needs a key that follows the row rather than its position: keyed by index, deleting a middle
 * row makes Vue re-use the DOM nodes under a different identity, so focus lands in the wrong field and
 * an in-flight IME composition commits into it.
 */
let nextRowId = 0;
function mintRowId(): string {
  return `row-${++nextRowId}`;
}

/** One editable row of an `env` / `headers` map. Kept as a list so rows can be blank while typing. */
export interface McpKeyValueRow {
  id: string;
  key: string;
  value: string;
}

/** One editable argument. Wrapped for the same stable-identity reason as `McpKeyValueRow`. */
export interface McpArgRow {
  id: string;
  value: string;
}

export function createKeyValueRow(key = '', value = ''): McpKeyValueRow {
  return { id: mintRowId(), key, value };
}

export function createArgRow(value = ''): McpArgRow {
  return { id: mintRowId(), value };
}

/** Everything the form binds to. Strings are raw user input; nothing here is trimmed. */
export interface McpServerFormState {
  name: string;
  mode: McpFormMode;
  command: string;
  args: McpArgRow[];
  env: McpKeyValueRow[];
  cwd: string;
  url: string;
  remoteType: McpRemoteType;
  headers: McpKeyValueRow[];
  bearerTokenEnv: string;
  description: string;
  /** Seconds, as typed. */
  timeout: string;
  /** No control edits this; a stored value is written back unchanged so Edit never drops it. */
  enabled: boolean | null;
  /** Null when unset; a stored `auto` is kept until another choice replaces it. */
  protocol: McpProtocolSetting | null;
  oauthClientName: string;
  oauthAuthServerMetadataUrl: string;
  oauthCallbackUrl: string;
  oauthCallbackPort: string;
}

/** Fields that can carry an inline error. */
export type McpFormField =
  | 'name'
  | 'command'
  | 'env'
  | 'url'
  | 'headers'
  | 'bearerTokenEnv'
  | 'timeout'
  | 'oauthAuthServerMetadataUrl'
  | 'oauthCallbackUrl'
  | 'oauthCallbackPort';

/** An inline error as an i18n key plus its interpolation params, so no English lives in this file. */
export interface McpFormFieldError {
  key: string;
  params?: Record<string, string>;
}

export type McpFormErrors = Partial<Record<McpFormField, McpFormFieldError>>;

/**
 * The servers the form checks names against, the merged list the panel already renders. `untrusted`
 * is part of the collision question, not decoration: it is what tells the form the host demoted this
 * entry below `~/.damocles/mcp.json` and will accept the write.
 */
export type McpCollisionServer = Pick<McpServerStatusInfo, 'name' | 'source' | 'untrusted'>;

/** `mcp-write-contract` §3: server names are file-map keys, so they stay boring on purpose. */
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const MAX_NAME_LENGTH = 64;

/** `mcp-write-contract` §3: `bearerTokenEnv` is an environment-variable NAME, never a token. */
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** RFC 9110 token — what a header name may contain before undici refuses the request. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&*+.^_|~-]+$/;

/** A blank form: a local stdio server, which is what nearly every MCP server is. */
export function createEmptyFormState(): McpServerFormState {
  return {
    name: '',
    mode: 'stdio',
    command: '',
    args: [],
    env: [],
    cwd: '',
    url: '',
    remoteType: 'http',
    headers: [],
    bearerTokenEnv: '',
    description: '',
    timeout: '',
    enabled: null,
    protocol: null,
    oauthClientName: '',
    oauthAuthServerMetadataUrl: '',
    oauthCallbackUrl: '',
    oauthCallbackPort: '',
  };
}

function recordToRows(record: Record<string, string> | undefined): McpKeyValueRow[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => createKeyValueRow(key, value));
}

/**
 * Populate the form from a stored definition for editing. Only the keys the form owns are read; the
 * extension only ever sends a config whose key set the form can represent, so nothing is dropped.
 */
export function formStateFromConfig(name: string, config: McpServerConfig): McpServerFormState {
  const state = createEmptyFormState();
  state.name = name;
  state.description = config.description ?? '';
  state.timeout = config.timeout === undefined ? '' : String(config.timeout);
  state.enabled = config.enabled ?? null;
  state.protocol = config.protocol ?? null;
  if ('url' in config) {
    state.mode = 'remote';
    state.url = config.url;
    state.remoteType = config.type;
    state.headers = recordToRows(config.headers);
    state.bearerTokenEnv = config.bearerTokenEnv ?? '';
    const oauth = config.oauth === false ? undefined : config.oauth;
    state.oauthClientName = oauth?.clientName ?? '';
    state.oauthAuthServerMetadataUrl = oauth?.authServerMetadataUrl ?? '';
    state.oauthCallbackUrl = oauth?.callbackUrl ?? '';
    state.oauthCallbackPort = oauth?.callbackPort === undefined ? '' : String(oauth.callbackPort);
    return state;
  }
  state.mode = 'stdio';
  state.command = config.command;
  state.args = (config.args ?? []).map((arg) => createArgRow(arg));
  state.env = recordToRows(config.env);
  state.cwd = config.cwd ?? '';
  return state;
}

/** A row the user has not started filling in. Dropped silently; a half-filled row is an error. */
function isBlankRow(row: McpKeyValueRow): boolean {
  return row.key.trim() === '' && row.value.trim() === '';
}

/**
 * Validate the `env` / `headers` rows. A row with a value but no key would be silently discarded by
 * `rowsToRecord`, and a duplicate key would silently overwrite its twin — both are data loss, so
 * both are errors rather than something the form quietly swallows.
 */
function validateRows(
  rows: readonly McpKeyValueRow[],
  missingKeyErrorKey: string,
  duplicateKeyErrorKey: string,
  keyPattern: RegExp,
  invalidKeyErrorKey: string,
): McpFormFieldError | null {
  const seen = new Set<string>();
  for (const row of rows) {
    if (isBlankRow(row)) continue;
    const key = row.key.trim();
    if (key === '') return { key: missingKeyErrorKey };
    // Mirrors the extension's key rules. An `env` key containing `=` produces a server that cannot
    // spawn, and a header name with CR/LF fails inside undici as an opaque ERR_INVALID_HTTP_TOKEN —
    // both far better caught on the field than as a rejected write.
    if (!keyPattern.test(key)) return { key: invalidKeyErrorKey, params: { name: key } };
    if (seen.has(key)) return { key: duplicateKeyErrorKey, params: { name: key } };
    seen.add(key);
  }
  return null;
}

/**
 * Mirror of `mcp-write-contract` §4's collision policy, evaluated against the merged server list the
 * panel already holds. A name owned by a source in `SHADOWING_SOURCES` outranks `~/.damocles/mcp.json`,
 * so writing it would produce a server the user can never see. A name already in `~/.damocles/mcp.json`
 * would overwrite a different server. The form rejects both. A name imported from Claude (user or
 * local scope) or Codex is deliberately overridable and produces no error.
 *
 * `servers` is this panel's own folder merge, and the host refuses per folder too: the write path
 * checks the name against the acting panel's folder, so a name only another folder defines is accepted
 * by both.
 *
 * `SHADOWING_SOURCES` is the STATIC precedence, which holds only while the workspace is trusted. An
 * untrusted workspace folds the repo-authored sources below `~/.damocles/mcp.json` instead of at their
 * rank, so they stop outranking it and the host's `getShadowingServerNames(folderKey)` omits them.
 * `untrusted` marks exactly those demoted entries, which is why it is checked before the static set.
 *
 * `SHADOWING_SOURCES` is derived from the source order in `@shared/types/mcp`, and the host's
 * `assertNotShadowed` rejects against the folder's fold that actually ran, so this inline hint cannot
 * drift from the rule the write path enforces.
 */
function validateNameCollision(
  name: string,
  originalName: string | null,
  servers: readonly McpCollisionServer[],
): McpFormFieldError | null {
  if (originalName !== null && name === originalName) return null;
  // Names with one namespace key are one server to the merge, so a key clash is a name clash.
  const key = mcpServerNamespaceKey(name);
  for (const clash of servers) {
    if (clash.name === originalName || mcpServerNamespaceKey(clash.name) !== key) continue;
    const error = collisionError(clash, clash.name === name);
    if (error) return error;
  }
  return null;
}

/** A clash under a different spelling names the other server, or the refusal reads as baffling. */
function collisionError(clash: McpCollisionServer, sameName: boolean): McpFormFieldError | null {
  // Demoted below `~/.damocles/mcp.json`, so it cannot hide the write. It cannot be the write's own
  // target either: only repo-authored sources are ever marked untrusted, and `damocles` is not one.
  // Both of those follow from the source, so a flag arriving without one earns no allowance and falls
  // through to the refusal below.
  if (clash.untrusted === true && clash.source !== undefined) return null;
  if (clash.source !== undefined && SHADOWING_SOURCES.has(clash.source)) {
    return sameName
      ? { key: 'mcp.form.errors.nameShadowedByProject' }
      : { key: 'mcp.form.errors.namespaceShadowedByProject', params: { other: clash.name } };
  }
  // `source` is optional on `McpServerStatusInfo`, and a clash whose provenance is unknown is still a
  // clash, so the form refuses rather than submitting a name the merged list already holds.
  if (clash.source === 'damocles' || clash.source === undefined) {
    return sameName
      ? { key: 'mcp.form.errors.nameExists' }
      : { key: 'mcp.form.errors.namespaceExists', params: { other: clash.name } };
  }
  return null;
}

function validateName(
  raw: string,
  originalName: string | null,
  servers: readonly McpCollisionServer[],
): McpFormFieldError | null {
  const name = raw.trim();
  if (name === '') return { key: 'mcp.form.errors.nameRequired' };
  if (name.length > MAX_NAME_LENGTH) {
    return { key: 'mcp.form.errors.nameTooLong', params: { max: String(MAX_NAME_LENGTH) } };
  }
  if (!NAME_PATTERN.test(name)) return { key: 'mcp.form.errors.nameInvalid' };
  return validateNameCollision(name, originalName, servers);
}

function validateUrl(raw: string): McpFormFieldError | null {
  const url = raw.trim();
  if (url === '') return { key: 'mcp.form.errors.urlRequired' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { key: 'mcp.form.errors.urlInvalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { key: 'mcp.form.errors.urlProtocol' };
  }
  return null;
}

/** The hosts pi's OAuth rules treat as loopback (`pi-coding-agent/src/core/mcp-servers.ts`). */
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** Null for text that is not an absolute URL. */
function parseUrl(text: string): URL | null {
  return URL.canParse(text) ? new URL(text) : null;
}

function validateTimeout(raw: string): McpFormFieldError | null {
  const text = raw.trim();
  if (text === '') return null;
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds > 0 ? null : { key: 'mcp.form.errors.timeoutInvalid' };
}

/** Ported from `validateOAuth` in `pi-coding-agent/src/core/mcp-servers.ts`; blank fields are omitted. */
function validateOAuthFields(state: McpServerFormState, errors: McpFormErrors): void {
  const metadataText = state.oauthAuthServerMetadataUrl.trim();
  if (metadataText !== '') {
    const url = parseUrl(metadataText);
    const allowed =
      url !== null &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname)));
    if (!allowed) errors.oauthAuthServerMetadataUrl = { key: 'mcp.form.errors.authServerMetadataUrlInvalid' };
  }

  const portText = state.oauthCallbackPort.trim();
  const port = /^\d+$/.test(portText) ? Number(portText) : null;
  const portValid = port !== null && port >= 1 && port <= 65535;
  if (portText !== '' && !portValid) errors.oauthCallbackPort = { key: 'mcp.form.errors.callbackPortInvalid' };

  const callbackText = state.oauthCallbackUrl.trim();
  if (callbackText === '') return;
  const url = parseUrl(callbackText);
  const loopback =
    url !== null &&
    url.protocol === 'http:' &&
    LOOPBACK_HOSTS.includes(url.hostname) &&
    url.search === '' &&
    url.hash === '';
  if (!loopback) {
    errors.oauthCallbackUrl = { key: 'mcp.form.errors.callbackUrlInvalid' };
    return;
  }
  if (portValid && url.port !== '' && Number(url.port) !== port) {
    errors.oauthCallbackPort = { key: 'mcp.form.errors.callbackPortMismatch' };
  }
}

/**
 * Full form validation. An empty result means the form is submittable; anything else blocks submit,
 * so an invalid definition is never sent to the extension.
 */
export function validateMcpServerForm(
  state: McpServerFormState,
  originalName: string | null,
  servers: readonly McpCollisionServer[],
): McpFormErrors {
  const errors: McpFormErrors = {};

  const nameError = validateName(state.name, originalName, servers);
  if (nameError) errors.name = nameError;
  const timeoutError = validateTimeout(state.timeout);
  if (timeoutError) errors.timeout = timeoutError;

  if (state.mode === 'stdio') {
    if (state.command.trim() === '') errors.command = { key: 'mcp.form.errors.commandRequired' };
    const envError = validateRows(
      state.env,
      'mcp.form.errors.envKeyRequired',
      'mcp.form.errors.envDuplicateKey',
      ENV_VAR_NAME_PATTERN,
      'mcp.form.errors.envKeyInvalid',
    );
    if (envError) errors.env = envError;
    return errors;
  }

  const urlError = validateUrl(state.url);
  if (urlError) errors.url = urlError;
  const headerError = validateRows(
    state.headers,
    'mcp.form.errors.headerKeyRequired',
    'mcp.form.errors.headerDuplicateKey',
    HEADER_NAME_PATTERN,
    'mcp.form.errors.headerKeyInvalid',
  );
  if (headerError) errors.headers = headerError;
  const bearerTokenEnv = state.bearerTokenEnv.trim();
  if (bearerTokenEnv !== '' && !ENV_VAR_NAME_PATTERN.test(bearerTokenEnv)) {
    errors.bearerTokenEnv = { key: 'mcp.form.errors.bearerTokenEnvInvalid' };
  }
  validateOAuthFields(state, errors);
  return errors;
}

export function isMcpFormValid(errors: McpFormErrors): boolean {
  return Object.keys(errors).length === 0;
}

/**
 * A legal name whose namespace key matches a lower-precedence server's under a different spelling.
 * The write is accepted and the merge drops that other server (a `nameCollision` row), so the form
 * says so up front. Clashes that would refuse the write are `validateNameCollision`'s errors and
 * take the field's place first.
 */
export function mcpToolPrefixCollision(
  name: string,
  originalName: string | null,
  servers: readonly McpCollisionServer[],
): McpCollisionServer | null {
  const trimmed = name.trim();
  if (trimmed === '') return null;
  const key = mcpServerNamespaceKey(trimmed);
  return (
    servers.find(
      (server) =>
        server.name !== trimmed &&
        server.name !== originalName &&
        mcpServerNamespaceKey(server.name) === key,
    ) ?? null
  );
}

function rowsToRecord(rows: readonly McpKeyValueRow[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (const row of rows) {
    if (isBlankRow(row)) continue;
    record[row.key.trim()] = row.value;
  }
  return record;
}

/**
 * Arguments and `cwd` are stored VERBATIM. Trimming them would silently rewrite stored data on an
 * untouched edit: `"--prefix= "` would come back as `"--prefix="`, and an argument of `"  "` would
 * vanish from the list entirely. An argument and a path can legitimately carry significant
 * whitespace, unlike the identifiers this form does trim (the server name, which the extension
 * rejects when padded, and `bearerTokenEnv`, whose pattern forbids whitespace outright). Reported by
 * mcp-backend, who reproduced both cases against the real validator.
 *
 * Trimming still decides INCLUSION, exactly as `isBlankRow` does for `env`/`headers`: "is there a
 * value here?" is a trimmed question, "what is the value?" is a verbatim one. That is why a
 * whitespace-only `cwd` is omitted rather than sent — the extension requires a non-empty-after-trim
 * working directory, so emitting `"   "` would push a plain typing slip onto the rejection path.
 * An argument is the one exception: the extension accepts any non-empty string, and `"  "` may be a
 * deliberate space argument, so only an untouched (exactly `""`) row is dropped.
 */
function buildStdioConfig(state: McpServerFormState): McpStdioServerConfig {
  const config: McpStdioServerConfig = { command: state.command.trim() };
  const args = state.args.map((arg) => arg.value).filter((arg) => arg !== '');
  if (args.length > 0) config.args = args;
  const env = rowsToRecord(state.env);
  if (Object.keys(env).length > 0) config.env = env;
  if (state.cwd.trim() !== '') config.cwd = state.cwd;
  return config;
}

/** OAuth URLs are trimmed like `url`; the client name is prose and stays verbatim. */
function buildOAuthConfig(state: McpServerFormState): McpOAuthConfig | null {
  const oauth: McpOAuthConfig = {};
  if (state.oauthClientName.trim() !== '') oauth.clientName = state.oauthClientName;
  const metadataUrl = state.oauthAuthServerMetadataUrl.trim();
  if (metadataUrl !== '') oauth.authServerMetadataUrl = metadataUrl;
  const callbackUrl = state.oauthCallbackUrl.trim();
  if (callbackUrl !== '') oauth.callbackUrl = callbackUrl;
  const callbackPort = state.oauthCallbackPort.trim();
  if (callbackPort !== '') oauth.callbackPort = Number(callbackPort);
  return Object.keys(oauth).length > 0 ? oauth : null;
}

function buildRemoteConfig(state: McpServerFormState): McpHttpServerConfig {
  const config: McpHttpServerConfig = { ...(state.remoteType !== undefined ? { type: state.remoteType } : {}), url: state.url.trim() };
  const headers = rowsToRecord(state.headers);
  if (Object.keys(headers).length > 0) config.headers = headers;
  const bearerTokenEnv = state.bearerTokenEnv.trim();
  if (bearerTokenEnv !== '') config.bearerTokenEnv = bearerTokenEnv;
  const oauth = buildOAuthConfig(state);
  if (oauth) config.oauth = oauth;
  return config;
}

/** Description is prose and stays verbatim, like `cwd`; trimming decides only whether it is sent. */
function withCommonFields<T extends McpServerConfig>(config: T, state: McpServerFormState): T {
  if (state.description.trim() !== '') config.description = state.description;
  const timeout = state.timeout.trim();
  if (timeout !== '') config.timeout = Number(timeout);
  if (state.enabled !== null) config.enabled = state.enabled;
  if (state.protocol !== null) config.protocol = state.protocol;
  return config;
}

/** The Protocol select's value: an unset protocol is Automatic. */
export function protocolChoice(state: McpServerFormState): McpProtocolSetting {
  return state.protocol ?? 'auto';
}

/** Choosing Automatic leaves the protocol unset, which Damocles treats exactly like a stored `auto`. */
export function chooseProtocol(state: McpServerFormState, choice: McpProtocolSetting): void {
  state.protocol = choice === 'auto' ? null : choice;
}

/**
 * Assemble the config the extension receives. Only the keys `mcp-config-validate.ts` accepts are produced
 * and empty optionals are omitted entirely, so the JSON written to `~/.damocles/mcp.json` stays
 * minimal and the extension's reject-unknown-keys check never trips on our own output.
 *
 * `type` is deliberately omitted for stdio: it is optional on `McpStdioServerConfig`, `command` is
 * what discriminates the union everywhere else in this repo (`coerceServerConfig`), and omitting it
 * keeps the written file in the shape every other MCP tool writes.
 *
 * `bearerToken` is not produced here and has no field in the form — the only token-shaped thing the
 * form accepts is `bearerTokenEnv`, the NAME of an environment variable, so no credential can ever
 * reach `~/.damocles/mcp.json` through this path.
 */
export function buildMcpServerConfig(state: McpServerFormState): McpServerConfig {
  return withCommonFields(state.mode === 'stdio' ? buildStdioConfig(state) : buildRemoteConfig(state), state);
}

/** The trimmed name the config will be stored under. */
export function submittedServerName(state: McpServerFormState): string {
  return state.name.trim();
}

/**
 * Whether the panel may offer Delete for a server, per `mcp-write-contract` §7.1.
 *
 * `readonly === false` is the primary gate and is checked with `===` so an absent `readonly` (the
 * field is optional on `McpServerStatusInfo`) fails closed rather than reading as falsy-editable.
 * Damocles ownership is a second, strictly narrowing condition: the brief forbids editing the
 * workspace `.mcp.json` "in any form", yet `READONLY_BY_SOURCE` marks workspace servers
 * `readonly: false` because Damocles owns that file at the merge layer. Requiring `damocles` can
 * only ever remove affordances, and it makes the UI agree with the extension's backstop, which
 * refuses to mutate any name absent from `~/.damocles/mcp.json`.
 */
export function canDeleteMcpServer(server: McpServerStatusInfo): boolean {
  return server.readonly === false && server.source === 'damocles';
}

/**
 * Whether the panel may offer Edit. Everything Delete requires, plus a stored definition to
 * populate the form from. The extension omits `editableConfig` for any server whose stored config
 * uses keys the form cannot represent, so a config can never be silently rewritten without them.
 */
export function canEditMcpServer(server: McpServerStatusInfo): boolean {
  return canDeleteMcpServer(server) && server.editableConfig !== undefined;
}
