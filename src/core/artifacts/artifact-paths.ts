// Where artifacts live and which of their files a write tool may touch (docs/artifacts.md, docs/invariants.md "Artifacts").
import * as path from 'node:path';
import { isUnsafeWindowsName } from '../../shared/relative-path';
import { pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { canonicalPath, spelledPath, type PathQueries } from '../canonical-path';
import { asciiFolded, CASELESS } from '../name-case';
import { placedReads } from '../mapped-drives';
import { DAMOCLES_ARTIFACTS_DIR, hasOtherHardLink } from '../paths';

export const INDEX_FILE = 'index.html';
export const ASSETS_DIR = 'assets';
export const META_FILE = 'meta.json';
export const THUMBNAIL_FILE = 'thumbnail.jpg';
export const STATE_FILE = 'state.json';

/** At most this many artifacts in one chat's folder. */
export const MAX_ARTIFACTS_PER_CHAT = 100;
/** At most this many segments below `assets/`, the file's included: 3 folders. */
const MAX_ASSET_DEPTH = 4;

const quoted = (id: string): string => JSON.stringify(id.slice(0, 128));

/** `~/.damocles/artifacts/<chat id>`. */
export function chatArtifactsFolderOf(chatId: string): string {
  return path.join(DAMOCLES_ARTIFACTS_DIR, chatId);
}

/** `~/.damocles/artifacts/<chat id>/<name>`; throws for an id that names no folder (`parsePageFolderId`). */
export function artifactFolderOf(artifactId: string): string {
  const parsed = parsePageFolderId(artifactId);
  if (!parsed) throw new Error(`Not an artifact id: ${quoted(artifactId)}`);
  return path.join(DAMOCLES_ARTIFACTS_DIR, parsed.chatId, parsed.name);
}

/**
 * Whether an artifact-folder-relative path (forward slashes) is a file a write tool writes: `index.html` or `assets/` and 1 to 4
 * segments, ASCII case folded where `caseless` (by default where the file system compares names without case), with no empty,
 * `.` or `..` segment, no `\` and none Windows resolves to another entry (a trailing dot or space, a device name, a `:` stream).
 * Every other file of an artifact folder is core's.
 */
export function isAgentArtifactRelative(relPath: string, caseless: boolean = CASELESS): boolean {
  const segments = relPath.split('/');
  // Windows reads `\` as a separator, so a segment holding one could climb out of the folder
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.includes('\\') || isUnsafeWindowsName(segment))) return false;
  const [first, ...rest] = segments.map((segment) => asciiFolded(segment, caseless));
  if (rest.length === 0) return first === INDEX_FILE;
  return first === ASSETS_DIR && rest.length <= MAX_ASSET_DEPTH;
}

/** `target` relative to `folder` with forward slashes: '' for the folder itself, undefined when it is outside it. */
function relativeWithin(folder: string, target: string): string | undefined {
  const relative = path.relative(folder, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
  return relative.split(path.sep).join('/');
}

/** An artifacts-folder-relative path `<chat id>/<name>/<rest>` as its artifact id and an agent file `rest`, else undefined. */
function agentFileOf(relative: string): { readonly artifactId: string; readonly relPath: string } | undefined {
  const [chatId, name, ...rest] = relative.split('/');
  const artifactId = chatId === undefined || name === undefined ? undefined : pageFolderId(chatId, name);
  const relPath = rest.join('/');
  return artifactId !== undefined && isAgentArtifactRelative(relPath) ? { artifactId, relPath } : undefined;
}

/** Where `target` lies against the artifacts folder: by the path as written and by the path it resolves to. */
function placesOf(target: string, queries: PathQueries): { readonly spelled: string | undefined; readonly canonical: string | undefined; readonly canonicalPath: string } {
  const requested = path.resolve(target);
  const canonical = canonicalPath(requested, queries);
  return {
    spelled: relativeWithin(spelledPath(DAMOCLES_ARTIFACTS_DIR, queries), spelledPath(requested, queries)),
    canonical: relativeWithin(canonicalPath(DAMOCLES_ARTIFACTS_DIR, queries), canonical),
    canonicalPath: canonical,
  };
}

/**
 * Whether artifact `artifactId`'s folder resolves to `<chat id>/<name>` below the artifacts folder as it resolves, so no link at
 * the chat's folder or its own leads a read elsewhere. A folder not there yet is in place.
 */
export function isArtifactFolderInPlace(artifactId: string): boolean {
  const folder = artifactFolderOf(artifactId);
  const queries = placedReads().queries;
  const relative = relativeWithin(canonicalPath(DAMOCLES_ARTIFACTS_DIR, queries), canonicalPath(folder, queries));
  const parsed = parsePageFolderId(artifactId)!;
  return relative === `${parsed.chatId}/${parsed.name}`;
}

/** Whether chat `chatId`'s artifacts folder resolves to `<chat id>` below the artifacts folder as it resolves, through no link. */
export function isChatArtifactsFolderInPlace(chatId: string): boolean {
  const queries = placedReads().queries;
  return relativeWithin(canonicalPath(DAMOCLES_ARTIFACTS_DIR, queries), canonicalPath(chatArtifactsFolderOf(chatId), queries)) === chatId;
}

/** The forms of `artifactIdOf`, as a tool's `artifact` parameter and its refusals name them. */
export const ARTIFACT_NAMED_FORMS = 'its name, for one in the artifacts folder you write new artifacts to; its id <chat id>.<name>; or the path of its folder or its index.html';

/**
 * The artifact a tool names: a bare name (a page name, no `.`, `/` or `\`) in chat `chatId`'s folder, its id `<chat id>.<name>`,
 * or a path (against `cwd`) of its folder or a file in it, as written or as it resolves. Only a name; every read and write through
 * it still checks the chat may open or write the artifact.
 */
export function artifactIdOf(named: string, chatId: string | undefined, cwd: string): string | undefined {
  const own = chatId === undefined || /[./\\]/.test(named) ? undefined : pageFolderId(chatId, named);
  if (own) return own;
  if (!named.includes('/') && !named.includes('\\') && parsePageFolderId(named)) return named;
  const places = placesOf(path.resolve(cwd, named), placedReads().queries);
  const [placedChatId, name] = (places.spelled ?? places.canonical)?.split('/') ?? [];
  return placedChatId && name ? pageFolderId(placedChatId, name) : undefined;
}

/** Whether `target`, as written or as it resolves, lies in the artifacts folder (the folder itself included). */
export function isInArtifactsFolder(target: string, queries: PathQueries = placedReads().queries): boolean {
  const places = placesOf(target, queries);
  return places.spelled !== undefined || places.canonical !== undefined;
}

/**
 * The artifact and agent file `target` names when a write tool may write it: its path as written and the path it resolves to
 * both lie in the artifacts folder, both are `<chat id>/<name>/<agent file>` (`isAgentArtifactRelative`) of one artifact, and
 * the file has no other hard link. Undefined for anything else, a path outside the artifacts folder included. `queries` read the
 * paths, by default on the calling thread.
 */
export function agentArtifactFileOf(target: string, queries: PathQueries = placedReads().queries): { readonly artifactId: string; readonly relPath: string } | undefined {
  const places = placesOf(target, queries);
  if (places.spelled === undefined || places.canonical === undefined) return undefined;
  const spelled = agentFileOf(places.spelled);
  const canonical = agentFileOf(places.canonical);
  if (!spelled || !canonical || spelled.artifactId !== canonical.artifactId) return undefined;
  // A hard link shares its content with a core-owned file or one outside, which no path comparison sees.
  // a canonical path resolves every link, so its lstat is the file's
  return hasOtherHardLink(places.canonicalPath, (p) => queries.lstat(p)) ? undefined : canonical;
}
