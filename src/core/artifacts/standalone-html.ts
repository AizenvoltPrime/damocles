// An artifact as one standalone HTML file (docs/artifacts.md "Export and import"): its local stylesheets, scripts, images and
// fonts inlined as data URLs, a meta CSP that keeps the network off in any browser, a `window.damocles` whose saved state lives in
// memory, starting at each load from the artifact's saved state when the export carries it, and the theme's variables with font
// family names only. The CSP is what keeps the network off; inlining only keeps the page whole.
import type { ArtifactStateSnapshot } from '../../shared/artifact-check';
import { ARTIFACT_THEME_VARS } from '../../shared/artifact-theme-vars';
import {
  ARTIFACT_PAGE_API_VERSION, ARTIFACT_PAGE_OPS, MAX_STATE_DEPTH, MAX_STATE_KEY_CHARS, MAX_STATE_KEYS, pageApiChecks, QUOTA_EXCEEDED_ERROR_NAME, STATE_QUOTA_BYTES,
  type PageApiChecks,
} from '../../shared/artifact-page-api';
import type { LocalizedText } from '../../shared/localized-text';
import { parsePageFolderId } from '../../shared/page-folder-id';
import { isValidTokenValue } from '../../shared/themes/tokens';
import type { ArtifactExportLook } from '../../shared/types/bundles';
import { MAX_SERVED_FILE_BYTES, PageTooLarge, readFolderFile, scriptJson, STANDALONE_CSP, standalonePage } from '../page-folders';
import { artifactFolderOf, INDEX_FILE, isAgentArtifactRelative } from './artifact-paths';
import { exportedState, releaseArtifactState } from './artifact-state';
import { underLock } from './artifact-versions';

const NOT_AVAILABLE = 'not available outside Damocles';

interface StubConfig {
  readonly version: number;
  readonly ops: readonly string[];
  readonly maxKeyChars: number;
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly quotaBytes: number;
  readonly quotaErrorName: string;
  readonly unavailable: string;
}

/**
 * Defines a frozen `window.damocles` whose saved state lives in memory with the app's limits, starting from each entry of `seed`
 * that `set` would take; every other call rejects. The page runs this function from its source text, so its body names nothing
 * outside itself but the page's globals.
 */
function installStandaloneApi(makeChecks: (maxKeyChars: number) => PageApiChecks, config: StubConfig, seed: ArtifactStateSnapshot = []): void {
  const { isStateKey, jsonDepthWithin, stateEntryBytes } = makeChecks(config.maxKeyChars);
  const freeze = Object.freeze;
  const { parse, stringify } = JSON;
  const values = new Map<string, string>();
  let bytes = 0;
  const keyOf = (key: unknown): string => {
    if (!isStateKey(key)) throw new TypeError('The saved state key or value is not allowed.');
    return key;
  };
  // the depth is checked before the parse, as JSON.stringify of the parsed value recurses
  const put = (name: string, json: string): void => {
    if (!jsonDepthWithin(json, config.maxDepth)) throw new TypeError('The saved state key or value is not allowed.');
    const kept = stringify(parse(json));
    const before = values.get(name);
    const next = bytes - (before === undefined ? 0 : stateEntryBytes(name, before)) + stateEntryBytes(name, kept);
    if (next > config.quotaBytes || (before === undefined && values.size >= config.maxKeys)) {
      throw new DOMException('The artifact\'s saved state has no room for this value.', config.quotaErrorName);
    }
    values.set(name, kept);
    bytes = next;
  };
  for (const [key, json] of seed) {
    try {
      put(keyOf(key), json);
    } catch {
      // an entry set would refuse is left out
    }
  }
  const state: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    get: async (key) => {
      const json = values.get(keyOf(key));
      return json === undefined ? undefined : parse(json);
    },
    set: async (key, value) => {
      const name = keyOf(key);
      let json: string | undefined;
      try {
        json = stringify(value);
      } catch (err) {
        throw new TypeError('The value has no JSON form.', { cause: err });
      }
      if (json === undefined) throw new TypeError('The value has no JSON form.');
      put(name, json);
    },
    remove: async (key) => {
      const name = keyOf(key);
      const before = values.get(name);
      if (before !== undefined) bytes -= stateEntryBytes(name, before);
      values.delete(name);
    },
    keys: async () => [...values.keys()],
  };
  const unavailable = async (): Promise<never> => Promise.reject(new Error(config.unavailable));
  const api: Record<string, unknown> = { version: config.version };
  const groups: Record<string, Record<string, unknown>> = {};
  // `group.call` sits in a group object, a call with no dot on window.damocles itself
  for (const op of config.ops) {
    const [group = '', call] = op.split('.');
    if (call === undefined) {
      api[group] = freeze(unavailable);
      continue;
    }
    const local = group === 'state' ? state[call] : undefined;
    (groups[group] ??= (api[group] = {}) as Record<string, unknown>)[call] = freeze(local ?? unavailable);
  }
  for (const calls of Object.values(groups)) freeze(calls);
  Object.defineProperty(globalThis, 'damocles', { value: freeze(api), enumerable: true });
}

/**
 * The stub's script text for the page API's calls `ops`, its saved state starting from `seedJson` (`scriptJson` of the entries)
 * when given; it holds no `</script` or `<!--`, which would end or bend the element it sits in.
 */
function stubScript(ops: readonly string[], seedJson: string | undefined): string {
  const config: StubConfig = {
    version: ARTIFACT_PAGE_API_VERSION, ops, maxKeyChars: MAX_STATE_KEY_CHARS, maxDepth: MAX_STATE_DEPTH, maxKeys: MAX_STATE_KEYS,
    quotaBytes: STATE_QUOTA_BYTES, quotaErrorName: QUOTA_EXCEEDED_ERROR_NAME, unavailable: NOT_AVAILABLE,
  };
  const seed = seedJson === undefined ? '' : `, ${seedJson}`;
  const script = `(${installStandaloneApi.toString()})((${pageApiChecks.toString()}), ${JSON.stringify(config)}${seed});`;
  if (/<\/script|<!--/i.test(script)) throw new Error('The standalone stub holds text that would end its script element');
  return script;
}

/** The stub's script text for the page API's calls `ops`, its saved state starting from `seed`'s entries. */
export function standaloneStub({ ops = ARTIFACT_PAGE_OPS, seed }: { readonly ops?: readonly string[]; readonly seed?: ArtifactStateSnapshot } = {}): string {
  return stubScript(ops, seed === undefined ? undefined : scriptJson(seed));
}

/** The theme's `:root` rule: `color-scheme` and every --damocles-* variable; throws when a value is outside its token's strict format. */
export function standaloneThemeCss(look: ArtifactExportLook): string {
  const declarations = ARTIFACT_THEME_VARS.map(([name, token]) => {
    const value = look.palette[token];
    if (value === undefined || !isValidTokenValue(token, value)) throw new Error(`${token}: ${JSON.stringify(value)} is not a valid token value`);
    return `${name}: ${value};`;
  });
  return `:root { color-scheme: ${look.kind === 'dark' ? 'dark' : 'light'}; ${declarations.join(' ')} }`;
}

/** A file of artifact `folder` a standalone page may inline: an agent file, through the confined read. */
const artifactRead = (folder: string) => async (relPath: string): Promise<Buffer | undefined> => {
  if (!isAgentArtifactRelative(relPath)) return undefined;
  const file = await readFolderFile(folder, relPath, MAX_SERVED_FILE_BYTES);
  if (file.kind === 'tooLarge') throw new PageTooLarge();
  return file.kind === 'file' ? file.bytes : undefined;
};

/** The artifact's saved state read as a bundle reads it, under its lock once its pending change was written; undefined when it has none. */
async function savedState(artifactId: string): Promise<ArtifactStateSnapshot | undefined> {
  await releaseArtifactState(artifactId);
  return underLock(artifactId, () => exportedState(artifactId));
}

export interface StandaloneOptions {
  /** The window's look, for the theme's variables. */
  readonly look?: ArtifactExportLook;
  /** The page's saved state starts at each load from the artifact's. */
  readonly includeState: boolean;
}

/**
 * Artifact `artifactId`'s index.html as one standalone file, from its files as they are now and, with `includeState`, its saved
 * state; undefined when it has no index.html; refused past MAX_STANDALONE_HTML_BYTES.
 */
export async function standaloneHtml(artifactId: string, options: StandaloneOptions): Promise<{ readonly bytes: Uint8Array; readonly fileName: string } | { readonly refused: LocalizedText } | undefined> {
  const folder = artifactFolderOf(artifactId);
  const seed = options.includeState ? await savedState(artifactId) : undefined;
  const index = await readFolderFile(folder, INDEX_FILE, MAX_SERVED_FILE_BYTES);
  if (index.kind !== 'file') return undefined;
  const themeCss = options.look === undefined ? undefined : standaloneThemeCss(options.look);
  const seedJson = seed === undefined ? undefined : scriptJson(seed);
  const made = await standalonePage(index.bytes.toString('utf8'), {
    read: artifactRead(folder),
    entry: INDEX_FILE,
    csp: STANDALONE_CSP,
    runsScripts: true,
    // the stub runs before any page script
    head: [`<script>${stubScript(ARTIFACT_PAGE_OPS, seedJson)}</script>`, ...(themeCss === undefined ? [] : [`<style>${themeCss}</style>`])],
    charged: index.bytes.length + (seedJson === undefined ? 0 : Buffer.byteLength(seedJson)),
  });
  if ('refused' in made) return made;
  return { bytes: made.bytes, fileName: `${parsePageFolderId(artifactId)!.name}.html` };
}
