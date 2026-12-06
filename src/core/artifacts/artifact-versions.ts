// An artifact's versions (docs/artifacts.md "Versions"): `versions/v<n>.json` manifests naming the agent files' objects in the
// content store `versions/objects/`. Every number taken, manifest written, object put, restore, prune and sweep runs under the
// artifact's lock (write lane and proper-lockfile), so two processes sharing a home never take one number or sweep an object a
// manifest being written names. Manifests and objects are read as hostile: a shell can write them too.
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { MAX_DATE_MS } from '../../shared/date-range';
import { parsePageFolderId } from '../../shared/page-folder-id';
import { ARTIFACT_VERSION_SOURCES, MAX_ARTIFACT_HISTORY_ROWS, MAX_ARTIFACT_TITLE_CHARS, type ArtifactHistory, type ArtifactPruneResult, type ArtifactVersionRow, type ArtifactVersionSource } from '../../shared/types/artifacts';
import { log } from '../logger';
import { contentStore, hashFolderFile, isSha256, MAX_SERVED_FILE_BYTES, readFolderFile, writeNewFile, writeTextAtomic, type ContentStore } from '../page-folders';
import { artifactListChanged } from './artifact-list';
import { holdsIndex, pageTitleOf, updateMetaLocked, withArtifactLock } from './artifact-meta';
import { artifactFolderOf, ASSETS_DIR, INDEX_FILE, isAgentArtifactRelative, isArtifactFolderInPlace } from './artifact-paths';
import { releaseArtifactState } from './artifact-state';

export const VERSIONS_DIR = 'versions';
export const OBJECTS_DIR = 'objects';
/** At most this many agent files a version holds. */
export const MAX_VERSION_FILES = 256;
/** At most this many bytes a version's files hold together. */
export const MAX_VERSION_TREE_BYTES: number = 64 * 1024 * 1024;
/** The largest manifest written or read. */
export const MAX_MANIFEST_BYTES: number = 128 * 1024;
const MAX_ID_CHARS = 128;
/** The bytes of index.html a title is looked for in. */
const TITLE_SCAN_BYTES = 64 * 1024;
/** The highest version number. All nines, so MANIFEST_NAME's digit count lists every number up to it and none past it. */
export const MAX_ARTIFACT_VERSION = 999_999_999_999_999;
const MANIFEST_NAME = new RegExp(`^v([1-9][0-9]{0,${String(MAX_ARTIFACT_VERSION).length - 1}})\\.json$`);

export interface VersionFile {
  /** An agent file, '/' separated below the artifact folder. */
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ArtifactManifest {
  readonly v: 1;
  readonly version: number;
  /** Sorted by path. */
  readonly files: readonly VersionFile[];
  /** ms since the epoch. */
  readonly createdAt: number;
  readonly chatId: string;
  readonly chatTitle: string;
  readonly userEntryId?: string;
  readonly source: ArtifactVersionSource;
  readonly restoredFrom?: number;
}

/** The chat a version is recorded for, and the user message whose run made it. */
export interface VersionAuthor {
  readonly chatId: string;
  readonly chatTitle: string;
  readonly userEntryId?: string;
}

/** The artifact's latest version after a record; `recorded` when this call wrote it. */
export interface VersionRecord {
  readonly version: number;
  readonly recorded: boolean;
}

type Tree = ReadonlyMap<string, { readonly sha256: string; readonly bytes: number }>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
// ASCII only, as the write rule compares paths: a case-insensitive volume reads `Index.html` as `index.html`
const foldCase = (relPath: string): string => relPath.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const byPath = (a: VersionFile, b: VersionFile): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function fileOf(value: unknown): VersionFile | undefined {
  if (!isRecord(value)) return undefined;
  const { path: relPath, sha256, bytes } = value;
  // a manifest travels in a bundle and a fork, so its names read alike on every host
  return typeof relPath === 'string' && relPath.length <= 4096 && isAgentArtifactRelative(relPath, true) && isSha256(sha256) && isCount(bytes, 0, MAX_SERVED_FILE_BYTES) ? { path: relPath, sha256, bytes } : undefined;
}

/** `raw` as manifest `version`, or undefined when it is not one whole, within every bound. */
export function manifestOf(raw: unknown, version: number): ArtifactManifest | undefined {
  if (!isRecord(raw) || raw['v'] !== 1 || raw['version'] !== version) return undefined;
  const { files, createdAt, chatId, chatTitle, userEntryId, source, restoredFrom } = raw;
  if (!Array.isArray(files) || files.length > MAX_VERSION_FILES || !isCount(createdAt, 0, MAX_DATE_MS)) return undefined;
  if (!isText(chatId, MAX_ID_CHARS) || !isText(chatTitle, MAX_ARTIFACT_TITLE_CHARS) || (userEntryId !== undefined && !isText(userEntryId, MAX_ID_CHARS))) return undefined;
  if (!ARTIFACT_VERSION_SOURCES.includes(source as ArtifactVersionSource) || (restoredFrom !== undefined && !isCount(restoredFrom, 1, Number.MAX_SAFE_INTEGER))) return undefined;
  const parsed = files.map(fileOf);
  if (parsed.some((file) => file === undefined)) return undefined;
  const checked = parsed as VersionFile[];
  const folded = new Set(checked.map((file) => foldCase(file.path)));
  if (folded.size !== checked.length || checked.reduce((sum, file) => sum + file.bytes, 0) > MAX_VERSION_TREE_BYTES) return undefined;
  return {
    v: 1, version, files: checked, createdAt, chatId, chatTitle,
    ...(userEntryId !== undefined ? { userEntryId } : {}),
    source: source as ArtifactVersionSource,
    ...(restoredFrom !== undefined ? { restoredFrom } : {}),
  };
}

const versionsOf = (folder: string): string => path.join(folder, VERSIONS_DIR);
/** The artifact folder's content store, `versions/objects/`. */
export const storeOf = (folder: string): ContentStore => contentStore(path.join(versionsOf(folder), OBJECTS_DIR));
const manifestRel = (version: number): string => `${VERSIONS_DIR}/v${version}.json`;

/** Why `versions/` or `versions/objects/` is no folder of its own (a link, a junction, a file); `create` makes a missing one. */
export async function versionsFoldersRefusal(folder: string, create: boolean): Promise<string | undefined> {
  for (const dir of [versionsOf(folder), path.join(versionsOf(folder), OBJECTS_DIR)]) {
    let stat;
    try {
      stat = await fs.lstat(dir);
    } catch (err) {
      if (!isMissing(err)) throw err;
      if (!create) return undefined;
      // not recursive, so a removed artifact folder is never made again
      await fs.mkdir(dir, { mode: 0o700 });
      continue;
    }
    if (!stat.isDirectory()) return `${dir} is not a folder of its own`;
  }
  return undefined;
}

/** Every manifest number `versions/` names, ascending, whatever the files hold. */
export async function manifestNumbers(folder: string): Promise<number[]> {
  let names: string[];
  try {
    names = await fs.readdir(versionsOf(folder));
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  return names.flatMap((name) => {
    const match = MANIFEST_NAME.exec(name);
    return match ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
}

/** Manifest `version` through the confined read and the bounded parse; undefined when it is missing or no manifest. */
export async function readManifest(folder: string, version: number): Promise<ArtifactManifest | undefined> {
  const file = await readFolderFile(folder, manifestRel(version), MAX_MANIFEST_BYTES);
  if (file.kind !== 'file') return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(file.bytes.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
  return manifestOf(raw, version);
}

/** The highest-numbered manifest that parses. */
async function latestManifest(folder: string, numbers: readonly number[]): Promise<ArtifactManifest | undefined> {
  for (let at = numbers.length - 1; at >= 0; at--) {
    const manifest = await readManifest(folder, numbers[at]!);
    if (manifest) return manifest;
  }
  return undefined;
}

/** The number of artifact `artifactId`'s newest version that parses, read without the lock; undefined while it has none. */
export async function latestArtifactVersion(artifactId: string): Promise<number | undefined> {
  const folder = artifactFolderOf(artifactId);
  return (await latestManifest(folder, await manifestNumbers(folder)))?.version;
}

/** The agent files (index.html, assets/**) below `folder` as they are spelled there; links are skipped, never followed. */
async function agentFiles(folder: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory() && (prefix !== '' || foldCase(entry.name) === ASSETS_DIR)) await walk(path.join(dir, entry.name), relative);
      else if (entry.isFile() && isAgentArtifactRelative(relative) && !entry.name.endsWith('.tmp')) files.push(relative);
    }
  };
  await walk(folder, '');
  return files;
}

/** Why a version could no longer record `folder` once agent file `relPath` holds `bytes` bytes: too many files or bytes; else undefined. */
export async function versionRoomRefusal(folder: string, relPath: string, bytes: number): Promise<string | undefined> {
  const others = (await agentFiles(folder)).filter((file) => foldCase(file) !== foldCase(relPath));
  if (others.length + 1 > MAX_VERSION_FILES) return `the artifact would hold more than ${MAX_VERSION_FILES} files, the most a version records`;
  let total = bytes;
  for (const file of others) total += (await fs.lstat(path.join(folder, ...file.split('/')))).size;
  return total > MAX_VERSION_TREE_BYTES ? `the artifact's files would hold more than ${MAX_VERSION_TREE_BYTES / 1024 / 1024} MiB, the most a version records` : undefined;
}

/** The agent files' hashes and sizes, or why none is recorded: too many, too large, or no index.html. */
async function readTree(folder: string): Promise<{ readonly tree: Tree } | { readonly refused: string }> {
  const files = await agentFiles(folder);
  if (files.length > MAX_VERSION_FILES) return { refused: `more than ${MAX_VERSION_FILES} agent files` };
  // a case-sensitive volume holds both; no manifest may (manifestOf), as a case-insensitive one cannot restore them
  const folded = new Map<string, string>();
  for (const relPath of files) {
    const twin = folded.get(foldCase(relPath));
    if (twin !== undefined) return { refused: `${twin} and ${relPath} differ only in case` };
    folded.set(foldCase(relPath), relPath);
  }
  const tree = new Map<string, { sha256: string; bytes: number }>();
  let total = 0;
  for (const relPath of files) {
    const hashed = await hashFolderFile(folder, relPath, MAX_SERVED_FILE_BYTES);
    if (hashed.kind === 'tooLarge') return { refused: `${relPath} is larger than ${MAX_SERVED_FILE_BYTES} bytes` };
    if (hashed.kind !== 'file') continue;
    total += hashed.bytes;
    if (total > MAX_VERSION_TREE_BYTES) return { refused: `its files hold more than ${MAX_VERSION_TREE_BYTES} bytes` };
    tree.set(relPath, { sha256: hashed.hash, bytes: hashed.bytes });
  }
  if (![...tree.keys()].some((relPath) => foldCase(relPath) === INDEX_FILE)) return { refused: 'it has no index.html' };
  return { tree };
}

function sameTree(tree: Tree, manifest: ArtifactManifest): boolean {
  return manifest.files.length === tree.size && manifest.files.every((file) => tree.get(file.path)?.sha256 === file.sha256);
}

/** Puts every file's bytes the store lacks, read through the confined read; the files as stored, which a change since the hash may alter. */
async function storeTree(folder: string, store: ContentStore, tree: Tree): Promise<VersionFile[]> {
  const files: VersionFile[] = [];
  for (const [relPath, hashed] of tree) {
    if (await store.has(hashed.sha256)) {
      files.push({ path: relPath, ...hashed });
      continue;
    }
    const read = await readFolderFile(folder, relPath, MAX_SERVED_FILE_BYTES);
    if (read.kind === 'tooLarge') throw new Error(`${relPath} of ${folder} grew past ${MAX_SERVED_FILE_BYTES} bytes while it was recorded`);
    if (read.kind !== 'file') continue;
    files.push({ path: relPath, sha256: await store.put(read.bytes), bytes: read.bytes.length });
  }
  return files.sort(byPath);
}

/** meta.json's title from the version's index.html, else the artifact's name; the listing hears of a new one. */
async function refreshTitle(artifactId: string, folder: string, store: ContentStore, files: readonly VersionFile[]): Promise<void> {
  const index = files.find((file) => foldCase(file.path) === INDEX_FILE)!;
  const bytes = await store.read(index.sha256, MAX_SERVED_FILE_BYTES);
  if (!bytes) throw new Error(`The object of ${index.path} of artifact ${artifactId} is gone`);
  const title = pageTitleOf(bytes.subarray(0, TITLE_SCAN_BYTES).toString('utf8')) ?? parsePageFolderId(artifactId)!.name;
  let retitled = false;
  const meta = await updateMetaLocked(folder, (current) => {
    retitled = current.title !== title;
    return retitled ? { title } : undefined;
  });
  if (retitled && meta.kind === 'meta') artifactListChanged([meta.meta.project.key]);
}

/**
 * Records the agent files as a new version unless they equal the latest, which a restore records all the same; undefined when
 * they cannot be one (logged). Under the lock.
 */
async function recordLocked(artifactId: string, folder: string, author: VersionAuthor, source: ArtifactVersionSource, restoredFrom?: number): Promise<VersionRecord | undefined> {
  const read = await readTree(folder);
  if ('refused' in read) {
    log('[ArtifactVersions] artifact %s gets no version: %s', artifactId, read.refused);
    return undefined;
  }
  const numbers = await manifestNumbers(folder);
  const latest = source === 'restore' ? undefined : await latestManifest(folder, numbers);
  if (latest && sameTree(read.tree, latest)) return { version: latest.version, recorded: false };
  const version = (numbers.at(-1) ?? 0) + 1;
  if (version > MAX_ARTIFACT_VERSION) {
    log('[ArtifactVersions] artifact %s gets no version: its versions reach number %d', artifactId, MAX_ARTIFACT_VERSION);
    return undefined;
  }
  const refusal = await versionsFoldersRefusal(folder, true);
  if (refusal !== undefined) {
    log('[ArtifactVersions] artifact %s gets no version: %s', artifactId, refusal);
    return undefined;
  }
  const store = storeOf(folder);
  const files = await storeTree(folder, store, read.tree);
  if (!files.some((file) => foldCase(file.path) === INDEX_FILE)) {
    log('[ArtifactVersions] artifact %s gets no version: its index.html went while it was recorded', artifactId);
    return undefined;
  }
  const manifest: ArtifactManifest = {
    v: 1, version, files, createdAt: Date.now(), chatId: author.chatId, chatTitle: author.chatTitle.slice(0, MAX_ARTIFACT_TITLE_CHARS),
    ...(author.userEntryId !== undefined ? { userEntryId: author.userEntryId } : {}),
    source,
    ...(restoredFrom !== undefined ? { restoredFrom } : {}),
  };
  if (!(await writeManifestLocked(folder, manifest))) {
    log('[ArtifactVersions] artifact %s gets no version: its manifest would pass %d bytes', artifactId, MAX_MANIFEST_BYTES);
    return undefined;
  }
  await refreshTitle(artifactId, folder, store, files);
  return { version, recorded: true };
}

/**
 * Writes `manifest` as `versions/v<n>.json` in a `versions/` of its own, never over one there (EEXIST); false when it would pass
 * MAX_MANIFEST_BYTES. Under the lock.
 */
export async function writeManifestLocked(folder: string, manifest: ArtifactManifest): Promise<boolean> {
  if (!isCount(manifest.version, 1, MAX_ARTIFACT_VERSION)) throw new Error(`Version ${manifest.version} of ${folder} is past the numbers a manifest name holds`);
  const text = `${JSON.stringify(manifest)}\n`;
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) return false;
  const refusal = await versionsFoldersRefusal(folder, true);
  if (refusal !== undefined) throw new Error(`${refusal}, so version ${manifest.version} of ${folder} is not written`);
  const file = path.join(folder, ...manifestRel(manifest.version).split('/'));
  // a temp file and a hard link: a reader never sees half a manifest, and a number is never written twice
  if (!(await writeNewFile(file, Buffer.from(text), { mode: 0o600 }))) throw Object.assign(new Error(`The manifest ${file} is there already`), { code: 'EEXIST' });
  return true;
}

/** Runs `body` under the artifact's lock while its folder is in place and holds index.html; undefined otherwise, creating nothing. */
export async function underLock<T>(artifactId: string, body: (folder: string) => Promise<T>): Promise<T | undefined> {
  if (!isArtifactFolderInPlace(artifactId)) return undefined;
  const folder = artifactFolderOf(artifactId);
  // checked before the lock too, which a removed chat folder fails
  if (!(await holdsIndex(folder))) return undefined;
  return withArtifactLock(folder, async () => (isArtifactFolderInPlace(artifactId) && (await holdsIndex(folder)) ? body(folder) : undefined));
}

/** Records artifact `artifactId`'s agent files as a version by `author`; undefined when it has no index.html or cannot be versioned (logged). */
export async function recordArtifactVersion(artifactId: string, author: VersionAuthor, source: 'agent' | 'user' | 'import'): Promise<VersionRecord | undefined> {
  return underLock(artifactId, async (folder) => recordLocked(artifactId, folder, author, source));
}

/** What `versions/` holds on disk: the sizes of the regular files in it and in `objects/`. */
async function versionsBytes(folder: string): Promise<number> {
  let total = 0;
  for (const dir of [versionsOf(folder), path.join(versionsOf(folder), OBJECTS_DIR)]) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) continue;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        total += (await fs.lstat(path.join(dir, entry.name))).size;
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    }
  }
  return total;
}

/**
 * Artifact `artifactId`'s versions, newest first, each with its chat's current title (`chatTitles`), else the one it recorded;
 * undefined when the artifact has no index.html.
 */
export async function artifactVersionHistory(artifactId: string, chatTitles: (chatIds: readonly string[]) => Promise<ReadonlyMap<string, string>>): Promise<ArtifactHistory | undefined> {
  const read = await underLock(artifactId, async (folder) => {
    const numbers = await manifestNumbers(folder);
    const manifests: ArtifactManifest[] = [];
    for (let at = numbers.length - 1; at >= 0 && manifests.length < MAX_ARTIFACT_HISTORY_ROWS; at--) {
      const manifest = await readManifest(folder, numbers[at]!);
      if (manifest) manifests.push(manifest);
    }
    return { count: numbers.length, oldest: numbers[0] ?? 0, bytes: await versionsBytes(folder), manifests };
  });
  if (!read) return undefined;
  const titles = await chatTitles([...new Set(read.manifests.map((manifest) => manifest.chatId))]);
  const rows = read.manifests.map((manifest): ArtifactVersionRow => ({
    version: manifest.version,
    createdAt: manifest.createdAt,
    source: manifest.source,
    chatId: manifest.chatId,
    chatTitle: titles.get(manifest.chatId) ?? manifest.chatTitle,
    ...(manifest.restoredFrom !== undefined ? { restoredFrom: manifest.restoredFrom } : {}),
  }));
  return { count: read.count, oldest: read.oldest, bytes: read.bytes, rows };
}

/** Throws when `relPath` resolves outside `folder` or a folder on its way is a link, so a write never lands outside the artifact. */
async function refuseLinkedParents(folder: string, relPath: string): Promise<void> {
  const below = path.relative(folder, path.resolve(folder, ...relPath.split('/')));
  if (below === '' || below === '..' || below.startsWith(`..${path.sep}`) || path.isAbsolute(below)) throw new Error(`${relPath} does not lie in ${folder}, so it is not restored`);
  const segments = relPath.split('/').slice(0, -1);
  let dir = folder;
  for (const segment of segments) {
    dir = path.join(dir, segment);
    try {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory()) throw new Error(`${dir} is not a folder, so ${relPath} is not restored`);
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
  }
}

/**
 * Puts version `version` of artifact `artifactId` back, saved state untouched: under its lock, after its pending saved state was
 * written, it first records the files as a version of their own ('unrecorded') unless the latest holds them, then removes the
 * agent files the version lacks, writes its files back (temp file and rename each), and records the result ('restore').
 */
export async function restoreArtifactVersion(artifactId: string, version: number, author: VersionAuthor): Promise<{ readonly version: number; readonly unrecorded?: number } | 'missing'> {
  await releaseArtifactState(artifactId);
  const result = await underLock(artifactId, async (folder) => {
    const target = await readManifest(folder, version);
    if (!target) return 'missing' as const;
    const store = storeOf(folder);
    // every object is read and checked before anything changes, so a broken version changes nothing
    const contents: Buffer[] = [];
    for (const file of target.files) {
      const bytes = await store.read(file.sha256, MAX_SERVED_FILE_BYTES);
      if (!bytes || bytes.length !== file.bytes) throw new Error(`The object of ${file.path} of version ${version} of artifact ${artifactId} is gone or wrong`);
      contents.push(bytes);
    }
    const unrecorded = await recordLocked(artifactId, folder, author, 'unrecorded');
    if (!unrecorded) throw new Error(`The changes of artifact ${artifactId} since its latest version could not be recorded, so version ${version} is not restored`);
    // removed by exact path before the writes, so a case twin goes on a case-sensitive volume and a renamed case comes back
    const kept = new Set(target.files.map((file) => file.path));
    for (const relPath of await agentFiles(folder)) {
      if (!kept.has(relPath)) await fs.rm(path.join(folder, ...relPath.split('/')), { force: true });
    }
    for (const [at, file] of target.files.entries()) {
      await refuseLinkedParents(folder, file.path);
      await writeTextAtomic(path.join(folder, ...file.path.split('/')), contents[at]!);
    }
    const restored = await recordLocked(artifactId, folder, author, 'restore', version);
    if (!restored) throw new Error(`Version ${version} of artifact ${artifactId} was written back but could not be recorded`);
    log('[ArtifactVersions] restored version %d of artifact %s as version %d', version, artifactId, restored.version);
    return { version: restored.version, ...(unrecorded.recorded ? { unrecorded: unrecorded.version } : {}) };
  });
  return result ?? 'missing';
}

/**
 * Deletes artifact `artifactId`'s versions older than `olderThan`, then every object no remaining manifest names, under its lock.
 * An unreadable remaining manifest keeps every object. `latest`: the newest version left.
 */
export async function pruneArtifactVersions(artifactId: string, olderThan: number): Promise<(Exclude<ArtifactPruneResult, 'missing'> & { readonly latest: number }) | 'missing'> {
  const result = await underLock(artifactId, async (folder) => {
    const refusal = await versionsFoldersRefusal(folder, false);
    if (refusal !== undefined) throw new Error(`${refusal}, so no version of artifact ${artifactId} is deleted`);
    if (!(await readManifest(folder, olderThan))) return 'missing' as const;
    const numbers = await manifestNumbers(folder);
    let deleted = 0;
    for (const version of numbers) {
      if (version >= olderThan) continue;
      await fs.rm(path.join(folder, ...manifestRel(version).split('/')), { force: true });
      deleted++;
    }
    const keep = new Set<string>();
    let readable = true;
    for (const version of numbers.filter((number) => number >= olderThan)) {
      const manifest = await readManifest(folder, version);
      if (!manifest) readable = false;
      for (const file of manifest?.files ?? []) keep.add(file.sha256);
    }
    if (readable) await storeOf(folder).sweep(keep);
    else log('[ArtifactVersions] a manifest of artifact %s does not parse, so no object is swept', artifactId);
    return { deleted, bytes: await versionsBytes(folder), latest: numbers.at(-1)! };
  });
  return result ?? 'missing';
}
