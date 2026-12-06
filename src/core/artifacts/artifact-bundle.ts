// An artifact as a `.damocles-artifact` bundle (docs/artifacts.md "Export and import"): bundle.json, files/** (the latest
// version's files), versions/v<n>.json, versions/objects/<sha256> (raw bytes) and, when the user opted in, state.json. A bundle
// is hostile: it is read whole and checked before anything is written, and an import writes only a new folder.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { MAX_DATE_MS } from '../../shared/date-range';
import type { LocalizedText } from '../../shared/localized-text';
import { pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { MAX_ARTIFACT_TITLE_CHARS } from '../../shared/types/artifacts';
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_TOOL_NAME_CHARS, MAX_BUNDLE_TOOLS, type BundleTool, type NewerBundleSummary } from '../../shared/types/bundles';
import { visibleText } from '../../shared/visible-text';
import {
  ArchiveRefusedError, BUNDLE_LIMITS, entryText, isUncarried, MAX_ENTRY_NAME_BYTES, openZip, pathClash, uncarriedRefusal, writeZip, type ZipRefusal, type ZipWriteEntry,
} from '../bundles';
import { l, verbatim } from '../l10n';
import { log } from '../logger';
import { MAX_SERVED_FILE_BYTES, readFolderFile, sha256Of, writeJsonAtomic, writeTextAtomic } from '../page-folders';
import { artifactListChanged } from './artifact-list';
import { pageTitleOf, readArtifactMeta, withArtifactLock, type ArtifactProject } from './artifact-meta';
import { artifactFolderOf, chatArtifactsFolderOf, INDEX_FILE, isAgentArtifactRelative, isArtifactFolderInPlace, isChatArtifactsFolderInPlace, MAX_ARTIFACTS_PER_CHAT, META_FILE, STATE_FILE } from './artifact-paths';
import { MAX_STATE_FILE_BYTES, releaseArtifactState, savedStateText } from './artifact-state';
import { reserveNew } from './artifact-write-rule';
import {
  manifestNumbers, manifestOf, MAX_ARTIFACT_VERSION, MAX_MANIFEST_BYTES, MAX_VERSION_TREE_BYTES, OBJECTS_DIR, readManifest, storeOf, underLock, VERSIONS_DIR,
  versionsFoldersRefusal, writeManifestLocked, type ArtifactManifest, type VersionAuthor,
} from './artifact-versions';

/** The bundle format this Damocles writes and reads; a bundle of a higher number is refused as newer. */
export const ARTIFACT_BUNDLE_SCHEMA_VERSION = 1;
const BUNDLE_FILE = 'bundle.json';
const FILES_PREFIX = 'files/';
const MAX_BUNDLE_JSON_BYTES = 64 * 1024;
const MAX_BUNDLE_TITLE_CHARS = 1024;
const TITLE_SCAN_BYTES = 64 * 1024;
const MANIFEST_ENTRY = new RegExp(`^versions/v([1-9][0-9]{0,${String(MAX_ARTIFACT_VERSION).length - 1}})\\.json$`);
const OBJECT_ENTRY = /^versions\/objects\/([0-9a-f]{64})$/;
const APP_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
// A tool or server name: what an MCP server or Damocles names a tool, never text that could read as something else.
const TOOL_NAME = new RegExp(`^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,${MAX_BUNDLE_TOOL_NAME_CHARS - 1}}$`);
// Types already compressed are stored as they are.
const STORED_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|woff2?|mp[34]|webm|zip|gz)$/i;

/** Why a bundle is refused: the zip's own checks, then the bundle's. */
export type ArtifactBundleRefusal = ZipRefusal | 'badBundle' | 'badManifest' | 'hashMismatch' | 'missingObject' | 'filesMismatch' | 'badState' | 'controlFile';

/** A bundle read whole and checked: what an import writes. */
export interface ArtifactBundle {
  /** The page's `<title>`, else bundle.json's title, one line; empty when it has neither. */
  readonly title: string;
  /** bundle.json's title as written, one line. */
  readonly originalTitle: string;
  readonly exportedAt: number;
  readonly appVersion: string;
  readonly tools: readonly BundleTool[];
  /** Ascending by version; the last one's files are files/. */
  readonly manifests: readonly ArtifactManifest[];
  /** Raw bytes by SHA-256, each hashing to its name. */
  readonly objects: ReadonlyMap<string, Uint8Array>;
  /** state.json's text as core writes it; absent when the bundle carries none. */
  readonly state?: string;
}

const refused = (reason: ArtifactBundleRefusal, text: LocalizedText, cause?: unknown): ArchiveRefusedError<ArtifactBundleRefusal> =>
  new ArchiveRefusedError(reason, text, cause === undefined ? undefined : { cause });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const oneLine = (text: string, max: number): string => visibleText(text.replace(/\s+/g, ' ').trim()).slice(0, max).trim();
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
// The importing chat at its longest: manifestOf's 128-character chat id and a full title, each character one JSON may write as 6 bytes.
const WIDEST_AUTHOR = { chatId: '\u0000'.repeat(128), chatTitle: '\u0000'.repeat(MAX_ARTIFACT_TITLE_CHARS) };
// as writeManifestLocked writes it
const manifestBytes = (manifest: ArtifactManifest): number => Buffer.byteLength(`${JSON.stringify(manifest)}\n`);
const tooLargeManifest = (version: number): ArchiveRefusedError<ArtifactBundleRefusal> =>
  refused('badManifest', l('Version {0} in this bundle is larger than a version Damocles imports.', String(version)));

/** The `import` version a commit records on top of the bundle's latest, naming the importing chat. */
const importVersionOf = (latest: ArtifactManifest, author: Pick<VersionAuthor, 'chatId' | 'chatTitle'>, now: number): ArtifactManifest => ({
  v: 1, version: latest.version + 1, files: latest.files, createdAt: now, chatId: author.chatId, chatTitle: author.chatTitle, source: 'import',
});

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The tools a bundle lists, kept when well formed, once each, at most MAX_BUNDLE_TOOLS; grants never travel with them. */
export function sanitizedTools(raw: readonly unknown[]): BundleTool[] {
  const tools: BundleTool[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (tools.length >= MAX_BUNDLE_TOOLS) break;
    if (!isRecord(value)) continue;
    let tool: BundleTool | undefined;
    if (value['kind'] === 'model') tool = { kind: 'model' };
    else if (value['kind'] === 'tool' && typeof value['name'] === 'string' && TOOL_NAME.test(value['name'])) {
      const server = value['server'];
      if (server === undefined) tool = { kind: 'tool', name: value['name'] };
      else if (typeof server === 'string' && TOOL_NAME.test(server)) tool = { kind: 'tool', name: value['name'], server };
    }
    const key = tool === undefined ? undefined : JSON.stringify(tool);
    if (tool === undefined || key === undefined || seen.has(key)) continue;
    seen.add(key);
    tools.push(tool);
  }
  return tools;
}

/** A manifest as a bundle carries it: no user message id, chat id or chat title, none of which leaves the machine. */
function exportedManifest(manifest: ArtifactManifest): ArtifactManifest {
  const { userEntryId: _dropped, ...kept } = manifest;
  return { ...kept, chatId: '', chatTitle: '' };
}

export interface ArtifactExportOptions {
  readonly includeState: boolean;
  readonly appVersion: string;
  readonly now: number;
}

/**
 * Artifact `artifactId` as a bundle: every version whose objects are all there (one whose object is missing is left out,
 * logged; an object that fails its hash fails the export), the latest one's files as files/, and its saved state when asked for
 * and it has one. Read under its lock once its pending saved state was written; undefined when it is gone. A file whose name no
 * import reads is refused, so an export never writes a bundle its own import refuses; so is a history whose objects pass the
 * unpacked bound, as soon as those read pass it.
 */
export async function exportArtifactBundle(artifactId: string, options: ArtifactExportOptions): Promise<{ readonly bytes: Uint8Array; readonly fileName: string } | { readonly refused: LocalizedText } | undefined> {
  await releaseArtifactState(artifactId);
  const read = await underLock(artifactId, async (folder) => {
    const manifests: ArtifactManifest[] = [];
    const objects = new Map<string, Uint8Array>();
    const store = storeOf(folder);
    // the bytes of the distinct objects kept and being read, which the archive holds once each
    let objectBytes = 0;
    for (const version of await manifestNumbers(folder)) {
      const manifest = await readManifest(folder, version);
      if (!manifest) continue;
      const read = new Map<string, Uint8Array>();
      let readBytes = 0;
      for (const file of manifest.files) {
        if (objects.has(file.sha256) || read.has(file.sha256)) continue;
        const bytes = await store.read(file.sha256, MAX_SERVED_FILE_BYTES);
        if (!bytes) break;
        read.set(file.sha256, bytes);
        readBytes += bytes.length;
        if (objectBytes + readBytes > BUNDLE_LIMITS.uncompressedBytes) return 'tooLarge' as const;
      }
      if (!manifest.files.every((file) => objects.has(file.sha256) || read.has(file.sha256))) {
        log('[ArtifactBundle] version %d of artifact %s names an object that is gone, so the bundle leaves it out', version, artifactId);
        continue;
      }
      for (const [sha256, bytes] of read) objects.set(sha256, bytes);
      objectBytes += readBytes;
      manifests.push(manifest);
    }
    const state = options.includeState ? await readFolderFile(folder, STATE_FILE, MAX_STATE_FILE_BYTES) : undefined;
    const stateText = state?.kind === 'file' ? savedStateText(state.bytes) : undefined;
    if (state?.kind === 'file' && stateText === undefined) log('[ArtifactBundle] the state.json of artifact %s is no saved state, so the bundle leaves it out', artifactId);
    const meta = await readArtifactMeta(folder);
    return { manifests, objects, stateText, meta };
  });
  if (!read) return undefined;
  if (read === 'tooLarge') return tooLargeRefusal();
  const latest = read.manifests.at(-1);
  if (!latest) return { refused: l('This artifact has no version to export yet.') };
  if (!latest.files.some((file) => file.path === INDEX_FILE)) return { refused: l('This artifact\'s index.html is spelled in another case, which a bundle cannot carry. Rename it to index.html, then export again.') };
  const uncarried = read.manifests.flatMap((manifest) => manifest.files).find((file) => isUncarried(file.path));
  if (uncarried) return { refused: l('A version of this artifact holds {0}, a settings, hooks, MCP, pi or git file, which a bundle never carries. Delete the file and the versions that hold it in its history, then export again.', shownName(uncarried.path)) };
  const respelled = read.manifests.flatMap((manifest) => manifest.files).find((file) => !isAgentArtifactRelative(file.path, false));
  if (respelled) return { refused: l('A version of this artifact holds {0}, spelled in another case than index.html or assets/, which a bundle never carries. Rename it and delete the versions that hold it in its history, then export again.', shownName(respelled.path)) };
  const name = parsePageFolderId(artifactId)!.name;
  const title = read.meta.kind === 'meta' ? read.meta.meta.title : name;
  const tools = read.meta.kind === 'meta' ? sanitizedTools(read.meta.meta.grants) : [];
  const encoder = new TextEncoder();
  const bundleJson = {
    kind: 'artifact', schemaVersion: ARTIFACT_BUNDLE_SCHEMA_VERSION, title, exportedAt: options.now, appVersion: options.appVersion,
    versions: read.manifests.length, includesState: read.stateText !== undefined, tools,
  };
  const entries: ZipWriteEntry[] = [{ name: BUNDLE_FILE, bytes: encoder.encode(`${JSON.stringify(bundleJson, null, 2)}\n`) }];
  for (const file of latest.files) entries.push({ name: `${FILES_PREFIX}${file.path}`, bytes: read.objects.get(file.sha256)!, stored: STORED_EXTENSIONS.test(file.path) });
  for (const manifest of read.manifests) entries.push({ name: `${VERSIONS_DIR}/v${manifest.version}.json`, bytes: encoder.encode(`${JSON.stringify(exportedManifest(manifest))}\n`) });
  for (const [sha256, bytes] of read.objects) entries.push({ name: `${VERSIONS_DIR}/${OBJECTS_DIR}/${sha256}`, bytes });
  if (read.stateText !== undefined) entries.push({ name: STATE_FILE, bytes: encoder.encode(read.stateText) });
  const unreadable = entries.find((entry) => Buffer.byteLength(entry.name) > MAX_ENTRY_NAME_BYTES || entryText(Buffer.from(entry.name, 'utf8').toString('latin1')) === undefined);
  if (unreadable) return { refused: l('This artifact has a file named {0}, which a bundle cannot carry. Rename it, then export again.', shownName(unreadable.name)) };
  const unpacked = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
  if (entries.length > BUNDLE_LIMITS.entries || unpacked > BUNDLE_LIMITS.uncompressedBytes) return tooLargeRefusal();
  const bytes = await writeZip(entries);
  if (bytes.length > MAX_BUNDLE_BYTES) {
    return { refused: l('This artifact\'s bundle would be larger than {0} MB, the most Damocles writes. Delete older versions in its history, then export again.', String(MAX_BUNDLE_BYTES / 1024 / 1024)) };
  }
  return { bytes, fileName: `${name}.damocles-artifact` };
}

const shownName = (name: string): LocalizedText => verbatim(visibleText(name).slice(0, 200));

const tooLargeRefusal = (): { readonly refused: LocalizedText } => ({
  refused: l('This artifact and its versions hold more than a bundle carries ({0} files, {1} MB). Delete older versions in its history, then export again.', String(BUNDLE_LIMITS.entries), String(BUNDLE_LIMITS.uncompressedBytes / 1024 / 1024)),
});

/** bundle.json's fields, or why it is no artifact bundle's; a newer schema returns before any other field is read. */
function bundleJsonOf(bytes: Uint8Array): { readonly newer: NewerBundleSummary } | { readonly title: string; readonly exportedAt: number; readonly appVersion: string; readonly versions: number; readonly includesState: boolean; readonly tools: BundleTool[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof TypeError) throw refused('badBundle', l('bundle.json in this file is not JSON.'), err);
    throw err;
  }
  if (!isRecord(raw) || raw['kind'] !== 'artifact') throw refused('badBundle', l('This file is not an artifact bundle.'));
  const { schemaVersion, title, exportedAt, appVersion, versions, includesState, tools } = raw;
  if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) throw refused('badBundle', l('bundle.json in this file names no format version.'));
  if (schemaVersion > ARTIFACT_BUNDLE_SCHEMA_VERSION) {
    return { newer: { kind: 'newer', schemaVersion, supported: ARTIFACT_BUNDLE_SCHEMA_VERSION, ...(typeof appVersion === 'string' && APP_VERSION.test(appVersion) ? { appVersion } : {}) } };
  }
  const valid = typeof title === 'string' && title.length <= MAX_BUNDLE_TITLE_CHARS
    && typeof exportedAt === 'number' && Number.isSafeInteger(exportedAt) && exportedAt >= 0 && exportedAt <= MAX_DATE_MS
    && typeof appVersion === 'string' && APP_VERSION.test(appVersion) && typeof versions === 'number' && Number.isSafeInteger(versions) && versions >= 1
    && typeof includesState === 'boolean' && Array.isArray(tools);
  if (!valid) throw refused('badBundle', l('bundle.json in this file is not an artifact bundle\'s.'));
  return { title: oneLine(title, MAX_ARTIFACT_TITLE_CHARS), exportedAt, appVersion, versions, includesState, tools: sanitizedTools(tools.slice(0, 4 * MAX_BUNDLE_TOOLS)) };
}

/**
 * `bytes` read whole as an artifact bundle and checked before anything uses it: every bound, each entry's name and kind, each
 * object against its SHA-256, each manifest whole and naming only objects present, files/ equal to the latest manifest's files,
 * and the saved state's bounds. A newer format answers what it is. Throws ArchiveRefusedError naming the first refusal.
 */
export async function readArtifactBundle(bytes: Uint8Array): Promise<ArtifactBundle | NewerBundleSummary> {
  const zip = openZip(bytes, BUNDLE_LIMITS);
  const bundleBytes = await zip.read(BUNDLE_FILE, MAX_BUNDLE_JSON_BYTES);
  if (!bundleBytes) throw refused('badBundle', l('This file holds no bundle.json, so it is not an artifact bundle.'));
  const head = bundleJsonOf(bundleBytes);
  if ('newer' in head) return head.newer;
  const files = new Map<string, string>();
  const manifestEntries = new Map<number, string>();
  const objectEntries = new Map<string, string>();
  let stateEntry: string | undefined;
  for (const name of zip.names) {
    const text = entryText(name);
    if (text === undefined) throw refused('badName', l('This bundle holds an entry named {0}, which could reach outside it.', shownName(Buffer.from(name, 'latin1').toString('utf8'))));
    if (text === BUNDLE_FILE) continue;
    const manifest = MANIFEST_ENTRY.exec(text);
    const object = OBJECT_ENTRY.exec(text);
    if (text === STATE_FILE) stateEntry = name;
    else if (manifest) manifestEntries.set(Number(manifest[1]), name);
    else if (object) objectEntries.set(object[1]!, name);
    // a bundle travels between hosts, so it carries an agent file only as spelled, which the agent can edit on any host
    else if (text.startsWith(FILES_PREFIX) && isAgentArtifactRelative(text.slice(FILES_PREFIX.length), false)) {
      const relPath = text.slice(FILES_PREFIX.length);
      if (isUncarried(relPath)) throw refused('controlFile', uncarriedRefusal(shownName(text)));
      files.set(relPath, name);
    } else throw refused('unexpectedEntry', l('This bundle holds {0}; an artifact bundle holds only bundle.json, files/, versions/ and state.json.', shownName(text)));
  }
  const clash = pathClash(files.keys(), (relPath) => shownName(`${FILES_PREFIX}${relPath}`));
  if (clash) throw refused('duplicate', clash);
  const objects = new Map<string, Uint8Array>();
  for (const [sha256, name] of objectEntries) {
    await tick();
    const content = (await zip.read(name, MAX_SERVED_FILE_BYTES))!;
    if (sha256Of(content) !== sha256) throw refused('hashMismatch', l('{0} in this bundle does not match its SHA-256.', shownName(`versions/objects/${sha256}`)));
    objects.set(sha256, content);
  }
  const manifests: ArtifactManifest[] = [];
  for (const version of [...manifestEntries.keys()].sort((a, b) => a - b)) {
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode((await zip.read(manifestEntries.get(version)!, MAX_MANIFEST_BYTES))!));
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof TypeError) throw refused('badManifest', l('Version {0} in this bundle is not JSON.', String(version)), err);
      throw err;
    }
    const parsed = manifestOf(raw, version);
    if (!parsed) throw refused('badManifest', l('Version {0} in this bundle is not a version Damocles reads.', String(version)));
    // a restore of the version writes each of its files
    const uncarried = parsed.files.find((file) => isUncarried(file.path));
    if (uncarried) throw refused('controlFile', uncarriedRefusal(shownName(uncarried.path)));
    const respelled = parsed.files.find((file) => !isAgentArtifactRelative(file.path, false));
    if (respelled) throw refused('badManifest', l('Version {0} in this bundle names {1}, which a bundle never carries.', String(version), shownName(respelled.path)));
    for (const file of parsed.files) {
      if (objects.get(file.sha256)?.length !== file.bytes) throw refused('missingObject', l('Version {0} in this bundle names {1}, which the bundle does not hold.', String(version), shownName(file.path)));
    }
    const kept = exportedManifest(parsed);
    // the commit writes it naming the importing chat
    if (manifestBytes({ ...kept, ...WIDEST_AUTHOR }) > MAX_MANIFEST_BYTES) throw tooLargeManifest(version);
    manifests.push(kept);
  }
  const latest = manifests.at(-1);
  if (!latest || manifests.length !== head.versions) throw refused('badManifest', l('This bundle holds {0} versions where bundle.json lists {1}.', String(manifests.length), String(head.versions)));
  // the commit records the import version one past it
  if (latest.version >= MAX_ARTIFACT_VERSION) throw refused('badManifest', l('Version {0} in this bundle is not a version Damocles reads.', String(latest.version)));
  if (manifestBytes(importVersionOf(latest, WIDEST_AUTHOR, MAX_DATE_MS)) > MAX_MANIFEST_BYTES) throw tooLargeManifest(latest.version);
  const named = new Set(manifests.flatMap((manifest) => manifest.files.map((file) => file.sha256)));
  const unnamed = [...objects.keys()].find((sha256) => !named.has(sha256));
  if (unnamed !== undefined) throw refused('unexpectedEntry', l('{0} in this bundle belongs to no version.', shownName(`versions/objects/${unnamed}`)));
  if (files.size !== latest.files.length) throw refused('filesMismatch', l('The files in this bundle are not its latest version\'s.'));
  for (const file of latest.files) {
    const name = files.get(file.path);
    const content = name === undefined ? undefined : await zip.read(name, MAX_SERVED_FILE_BYTES);
    if (!content || content.length !== file.bytes || sha256Of(content) !== file.sha256) throw refused('filesMismatch', l('The files in this bundle are not its latest version\'s.'));
  }
  // spelled exactly, as a case-sensitive volume serves and lists it
  const index = latest.files.find((file) => file.path === INDEX_FILE);
  if (!index) throw refused('badBundle', l('This bundle\'s latest version has no index.html.'));
  if (latest.files.reduce((sum, file) => sum + file.bytes, 0) > MAX_VERSION_TREE_BYTES) throw refused('badManifest', l('This bundle\'s latest version is larger than an artifact may be.'));
  if ((stateEntry !== undefined) !== head.includesState) throw refused('badState', l('This bundle\'s saved state is not what bundle.json says.'));
  let state: string | undefined;
  if (stateEntry !== undefined) {
    state = savedStateText(Buffer.from((await zip.read(stateEntry, MAX_STATE_FILE_BYTES))!));
    if (state === undefined) throw refused('badState', l('The saved state in this bundle is not one Damocles reads.'));
  }
  const pageTitle = pageTitleOf(Buffer.from(objects.get(index.sha256)!.subarray(0, TITLE_SCAN_BYTES)).toString('utf8'));
  return {
    title: pageTitle ?? head.title, originalTitle: head.title, exportedAt: head.exportedAt, appVersion: head.appVersion, tools: head.tools,
    manifests, objects, ...(state !== undefined ? { state } : {}),
  };
}

/** The artifact folders chat `chatId` holds now. */
async function chatArtifactCount(chatId: string): Promise<number> {
  try {
    const entries = await fs.readdir(chatArtifactsFolderOf(chatId), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && pageFolderId(chatId, entry.name) !== undefined).length;
  } catch (err) {
    if (isMissing(err)) return 0;
    throw err;
  }
}

const chatFullText = (): LocalizedText => l('This chat holds {0} artifacts, the most a chat may. Delete one, then import again.', String(MAX_ARTIFACTS_PER_CHAT));

/** Why chat `chatId` cannot take one more artifact, or undefined when it can; the commit checks again with a reservation. */
export async function chatArtifactsFull(chatId: string): Promise<LocalizedText | undefined> {
  return (await chatArtifactCount(chatId)) >= MAX_ARTIFACTS_PER_CHAT ? chatFullText() : undefined;
}

export interface ArtifactImportTarget {
  readonly chatId: string;
  /** The new folder's name, `importedName`'s. */
  readonly name: string;
  readonly project: ArtifactProject;
  /** The importing chat, which the `import` version names. */
  readonly author: VersionAuthor;
  /** The bundle file's name, kept in meta.json. */
  readonly file: string;
  readonly now: number;
}

/**
 * Writes `bundle` as the new artifact folder `<chat>/<name>`, under its lock: meta.json first, with `imported` and no grants, so
 * a commit cut short never leaves the bundle's page reading as the user's own; then the latest version's files, every object and
 * version under its own number naming the importing chat, an `import` version on top, and the saved state when the bundle carries one. A folder already
 * there, or a chat at its cap (the write rule's reservations counted), is refused; a failed write leaves no folder.
 */
export async function commitArtifactBundle(bundle: ArtifactBundle, target: ArtifactImportTarget): Promise<{ readonly artifactId: string; readonly title: string } | { readonly refused: LocalizedText }> {
  const artifactId = pageFolderId(target.chatId, target.name);
  if (artifactId === undefined || !isChatArtifactsFolderInPlace(target.chatId) || !isArtifactFolderInPlace(artifactId)) {
    return { refused: l('This chat\'s artifacts folder is not where Damocles keeps it, so nothing was imported.') };
  }
  if (!(await reserveNew(target.chatId, artifactId))) return { refused: chatFullText() };
  const folder = artifactFolderOf(artifactId);
  await fs.mkdir(chatArtifactsFolderOf(target.chatId), { recursive: true, mode: 0o700 });
  try {
    await fs.mkdir(folder, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return { refused: l('An artifact folder named {0} is already there, so nothing was imported. Import the bundle again.', verbatim(target.name)) };
    throw err;
  }
  const latest = bundle.manifests.at(-1)!;
  const title = bundle.title || target.name;
  try {
    await withArtifactLock(folder, async () => {
      const at = new Date(target.now).toISOString();
      await writeJsonAtomic(path.join(folder, META_FILE), {
        schemaVersion: 1, title, project: target.project, chatId: target.chatId, createdAt: at, updatedAt: at,
        imported: { at, file: target.file, originalTitle: bundle.originalTitle }, grants: [],
      });
      for (const file of latest.files) {
        await fs.mkdir(path.dirname(path.join(folder, ...file.path.split('/'))), { recursive: true });
        await fs.writeFile(path.join(folder, ...file.path.split('/')), bundle.objects.get(file.sha256)!, { flag: 'wx' });
      }
      const refusal = await versionsFoldersRefusal(folder, true);
      if (refusal !== undefined) throw new Error(`${refusal}, so the bundle for ${artifactId} is not imported`);
      const store = storeOf(folder);
      for (const bytes of bundle.objects.values()) await store.put(bytes);
      // a bundle names no chat, so its versions name the importing chat, as the history's wire needs a chat id
      const author = { chatId: target.author.chatId, chatTitle: target.author.chatTitle.slice(0, MAX_ARTIFACT_TITLE_CHARS) };
      for (const manifest of bundle.manifests) {
        if (!(await writeManifestLocked(folder, { ...manifest, ...author }))) throw new Error(`Version ${manifest.version} of the bundle for ${artifactId} passes the manifest bound`);
      }
      if (!(await writeManifestLocked(folder, importVersionOf(latest, author, target.now)))) throw new Error(`The import version of ${artifactId} passes the manifest bound`);
      if (bundle.state !== undefined) await writeTextAtomic(path.join(folder, STATE_FILE), bundle.state, { mode: 0o600, createFolder: false });
    });
  } catch (err) {
    await fs.rm(folder, { recursive: true, force: true });
    throw err;
  }
  log('[ArtifactBundle] imported %d versions as artifact %s at %s', bundle.manifests.length, artifactId, folder);
  artifactListChanged([target.project.key]);
  return { artifactId, title };
}
