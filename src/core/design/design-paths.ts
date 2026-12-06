import * as path from 'node:path';
import { hasUnsafeWindowsSegment, isRelativeFilePath, isUnsafeWindowsName } from '../../shared/relative-path';
import { designFolderSegments, MAX_DESIGN_ID_CHARS, OWN_DESIGN_NAME } from '../../shared/design-paths';
import { pageFolderId } from '../../shared/page-folder-id';
import { asciiFolded, CASELESS } from '../name-case';
import { DAMOCLES_DESIGNS_DIR } from '../paths';

export const MANIFEST_FILE = 'manifest.json';
export const DECISIONS_FILE = 'decisions.md';
export const INVENTORY_FILE = 'inventory.json';
export const TOKENS_FILE = 'tokens.css';
export const DESIGN_DOC_FILE = 'design.md';
export const ASSETS_DIR = 'assets';
export const SCREENS_DIR = 'screens';
export const REFERENCES_DIR = 'references';

/** At most this many screens and files per design. */
export const MAX_DESIGN_SCREENS = 64;
export const MAX_DESIGN_FILES = 256;
/** The largest screen DesignCheck, the preview and a question preview read. */
export const MAX_SCREEN_BYTES: number = 2 * 1024 * 1024;
export const MAX_DESIGN_DOC_BYTES: number = 256 * 1024;

const quoted = (id: string): string => JSON.stringify(id.slice(0, MAX_DESIGN_ID_CHARS + 1));

function segmentsOf(designId: string): readonly [chatId: string, name: string] {
  const segments = designFolderSegments(designId);
  if (!segments) throw new Error(`Not a design folder id: ${quoted(designId)}`);
  return segments;
}

/** `~/.damocles/designs/<chat id>/<name>`; throws for an id that names no folder (`isDesignFolderId`). */
export function designFolderOf(designId: string): string {
  return path.join(DAMOCLES_DESIGNS_DIR, ...segmentsOf(designId));
}

/** `~/.damocles/designs/<chat id>/.state/<name>`, core's own: link, outboxes, version records. */
export function designStateDirOf(designId: string): string {
  const [chatId, name] = segmentsOf(designId);
  // `.state` is never a design name, since it fails PAGE_NAME.
  return path.join(DAMOCLES_DESIGNS_DIR, chatId, '.state', name);
}

function designIdIn(chatId: string, name: string): string {
  const designId = pageFolderId(chatId, name);
  if (designId === undefined) throw new Error(`The chat id ${quoted(chatId)} cannot name a design folder.`);
  return designId;
}

/** The design StartDesign opens for chat `parentSessionId`: `<parent>.design`. */
export function newDesignId(parentSessionId: string): string {
  return designIdIn(parentSessionId, OWN_DESIGN_NAME);
}

/** A design fork's own design (PD-37, D71): `<fork>.design`, so two forks never share one. */
export function forkDesignId(forkSessionId: string): string {
  return designIdIn(forkSessionId, OWN_DESIGN_NAME);
}

const VARIANTS_DIR = 'variants';
export const SHARED_DIR = 'shared';
const HTML_EXTENSION = '.html';
const SHARED_EXTENSIONS: readonly string[] = ['.css', '.js'];

/** `target` relative to `folder` with forward slashes, as spelled: '' for the folder itself, undefined when it is outside it. */
export function relativeWithin(folder: string, target: string): string | undefined {
  const relative = path.relative(folder, target);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
  return relative.split(path.sep).join('/');
}

/** Whether `name`, one ASCII-lowercased segment, ends in one of `extensions` after a non-empty stem. */
const hasStemAndExtension = (name: string, extensions: readonly string[]): boolean =>
  extensions.some((extension) => name.length > extension.length && name.endsWith(extension));

/**
 * Whether a design-folder-relative path (forward slashes) is a file the designer writes (D65): `design.md`, `screens/<name>.html`,
 * `shared/<name>.css`, `shared/<name>.js` or a file below `variants/`, ASCII case folded where `caseless` (by default where the
 * file system compares names without case), with no empty, `.` or `..` segment, no `\` and none Windows resolves to another entry
 * (a trailing dot or space, a device name, a `:` stream). Every other file of a design folder is core's.
 */
export function isDesignerRelative(relative: string, caseless: boolean = CASELESS): boolean {
  const segments = relative.split('/');
  // Windows reads `\` as a separator, so a segment holding one could climb out of the folder
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.includes('\\') || isUnsafeWindowsName(segment))) return false;
  const [first, ...rest] = segments.map((segment) => asciiFolded(segment, caseless));
  if (rest.length === 0) return first === DESIGN_DOC_FILE;
  if (first === SCREENS_DIR) return rest.length === 1 && hasStemAndExtension(rest[0]!, [HTML_EXTENSION]);
  if (first === SHARED_DIR) return rest.length === 1 && hasStemAndExtension(rest[0]!, SHARED_EXTENSIONS);
  return first === VARIANTS_DIR;
}

/** A designs-folder-relative path `<chat id>/<name>/<rest>` split into its design id and its design-folder-relative rest. */
export function inDesignFolder(relative: string): { readonly designId: string; readonly rest: string } | undefined {
  const [chatId, name, ...rest] = relative.split('/');
  const designId = chatId === undefined || name === undefined ? undefined : pageFolderId(chatId, name);
  return designId === undefined || rest.length === 0 ? undefined : { designId, rest: rest.join('/') };
}

// A design-kind question preview names a screen of the chat's own design: an .html file below screens/ or variants/ (PD-18).
const DESIGN_PREVIEW_PATH = /^(?:screens|variants)\/(?:[^/]+\/)*[^/]+\.html$/i;

/** Whether `relPath` may be a design-kind preview's path; the file itself is checked by `readFolderFile`. */
export function isDesignPreviewPath(relPath: string): boolean {
  return DESIGN_PREVIEW_PATH.test(relPath) && isRelativeFilePath(relPath) && !hasUnsafeWindowsSegment(relPath);
}
