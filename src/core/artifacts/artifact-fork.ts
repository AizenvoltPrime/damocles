// A conversation fork's copies of the artifacts its branch knows (docs/artifacts.md "Forks"): each one of the parent's own, its
// versions included, copied under its lock after its pending saved state was written, through the confined read, so no link is
// followed or copied.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { log } from '../logger';
import { asciiFolded } from '../name-case';
import { DEFLATE_SLACK_BYTES, MAX_SERVED_FILE_BYTES, readFolderFile } from '../page-folders';
import { forceRemoveDir } from '../pi-session/fs-remove';
import { artifactListChanged } from './artifact-list';
import { metaOf, withArtifactLock } from './artifact-meta';
import { artifactFolderOf, isArtifactFolderInPlace, META_FILE, STATE_FILE } from './artifact-paths';
import { releaseArtifactState } from './artifact-state';
import { manifestNumbers, manifestOf, MAX_MANIFEST_BYTES, OBJECTS_DIR, VERSIONS_DIR } from './artifact-versions';

/** The most files and bytes one artifact's copy takes, its versions apart; a larger one is not copied. */
const MAX_COPY_FILES = 1024;
const MAX_COPY_BYTES = 64 * 1024 * 1024;
const MAX_OBJECT_BYTES = MAX_SERVED_FILE_BYTES + DEFLATE_SLACK_BYTES;

export interface ForkCopies {
  /** The names copied into the fork's folder. */
  readonly copied: readonly string[];
  /** The names whose copy failed or was refused, each logged. */
  readonly failed: readonly string[];
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// core's temp files and moved-aside states are no part of an artifact
const isScratch = (name: string): boolean => name.endsWith('.tmp') || name.startsWith('state.corrupt-');

/** The '/' separated paths of the regular directories and files below `folder` but `versions/`; links are skipped, never followed. */
async function treeOf(folder: string): Promise<{ readonly dirs: string[]; readonly files: string[] }> {
  const dirs: string[] = [];
  const files: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      // a volume that ignores case opens `Versions/` as versions/, which copyVersions copies
      if (asciiFolded(relative) === VERSIONS_DIR) continue;
      if (entry.isDirectory()) {
        dirs.push(relative);
        await walk(path.join(dir, entry.name), relative);
      } else if (entry.isFile() && !isScratch(entry.name)) {
        if (files.length >= MAX_COPY_FILES) throw new Error(`The artifact at ${folder} holds more than ${MAX_COPY_FILES} files`);
        files.push(relative);
      }
    }
  };
  await walk(folder, '');
  return { dirs, files };
}

/** `bytes` of a meta.json with the fork's chat id and no grants, as an import's, its other fields kept; undefined when it is no artifact's meta. */
function forkedMeta(bytes: Buffer, chatId: string): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
  return metaOf(raw) ? `${JSON.stringify({ ...(raw as Record<string, unknown>), chatId, grants: [] }, null, 2)}\n` : undefined;
}

/** Copies `from` into the new, empty folder `to`; a file that is a link, has another hard link or is too large is left out. */
async function copyTree(from: string, to: string, toChatId: string): Promise<string | undefined> {
  const { dirs, files } = await treeOf(from);
  for (const dir of dirs) await fs.mkdir(path.join(to, ...dir.split('/')));
  let projectKey: string | undefined;
  let total = 0;
  for (const relPath of files) {
    const read = await readFolderFile(from, relPath, MAX_SERVED_FILE_BYTES);
    if (read.kind !== 'file') {
      log('[ArtifactFork] %s of %s is %s, so the fork does not copy it', relPath, from, read.kind);
      continue;
    }
    total += read.bytes.length;
    if (total > MAX_COPY_BYTES) throw new Error(`The artifact at ${from} holds more than ${MAX_COPY_BYTES} bytes`);
    let bytes: Buffer | string = read.bytes;
    if (relPath === META_FILE) {
      const meta = forkedMeta(read.bytes, toChatId);
      if (meta === undefined) continue;
      bytes = meta;
      projectKey = metaOf(JSON.parse(meta))?.project.key;
    }
    await fs.writeFile(path.join(to, ...relPath.split('/')), bytes, { flag: 'wx', mode: relPath === META_FILE || relPath === STATE_FILE ? 0o600 : 0o666 });
  }
  await copyVersions(from, to);
  return projectKey;
}

/**
 * Copies `from`'s versions to `to`, newest first, each manifest with the objects it names, while the copy stays within
 * MAX_COPY_FILES files and MAX_COPY_BYTES bytes of its own; older versions past that are left out (logged). A manifest that does
 * not parse, or names an object that cannot be read, is left out with it.
 */
async function copyVersions(from: string, to: string): Promise<void> {
  const versions = (await manifestNumbers(from)).reverse();
  const copied = new Set<string>();
  let files = 0;
  let total = 0;
  const fits = (moreFiles: number, moreBytes: number): boolean => files + moreFiles <= MAX_COPY_FILES && total + moreBytes <= MAX_COPY_BYTES;
  for (const [at, version] of versions.entries()) {
    const manifestRel = `${VERSIONS_DIR}/v${version}.json`;
    const manifest = await readFolderFile(from, manifestRel, MAX_MANIFEST_BYTES);
    let parsed: ReturnType<typeof manifestOf>;
    try {
      parsed = manifest.kind === 'file' ? manifestOf(JSON.parse(manifest.bytes.toString('utf8')), version) : undefined;
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      parsed = undefined;
    }
    if (!parsed || manifest.kind !== 'file') {
      log('[ArtifactFork] version %d of %s does not parse, so the fork does not copy it', version, from);
      continue;
    }
    const objects: { readonly rel: string; readonly bytes: Buffer }[] = [];
    let adds = manifest.bytes.length;
    let outcome: 'fits' | 'unreadable' | 'over' = 'fits';
    // counted before each read (the object and the manifest), so at most one object past the bounds is ever held
    for (const sha256 of new Set(parsed.files.map((file) => file.sha256))) {
      if (copied.has(sha256)) continue;
      if (!fits(objects.length + 2, adds)) {
        outcome = 'over';
        break;
      }
      const rel = `${VERSIONS_DIR}/${OBJECTS_DIR}/${sha256}`;
      const object = await readFolderFile(from, rel, MAX_OBJECT_BYTES);
      if (object.kind !== 'file') {
        outcome = 'unreadable';
        break;
      }
      adds += object.bytes.length;
      objects.push({ rel, bytes: object.bytes });
    }
    if (outcome === 'fits' && !fits(objects.length + 1, adds)) outcome = 'over';
    if (outcome === 'unreadable') {
      log('[ArtifactFork] an object of version %d of %s cannot be read, so the fork does not copy that version', version, from);
      continue;
    }
    if (outcome === 'over') {
      log('[ArtifactFork] %d versions of %s older than version %d pass the fork copy\'s bounds, so the fork does not copy them', versions.length - at, from, version + 1);
      return;
    }
    await fs.mkdir(path.join(to, VERSIONS_DIR, OBJECTS_DIR), { recursive: true, mode: 0o700 });
    for (const object of objects) {
      await fs.writeFile(path.join(to, ...object.rel.split('/')), object.bytes, { flag: 'wx', mode: 0o600 });
      copied.add(path.basename(object.rel));
    }
    await fs.writeFile(path.join(to, ...manifestRel.split('/')), manifest.bytes, { flag: 'wx', mode: 0o600 });
    files += objects.length + 1;
    total += adds;
  }
}

/**
 * Copies chat `fromChatId`'s artifacts `names` into chat `toChatId`'s folder under the same names, saved state included: each
 * under its lock once its pending saved state was written, with meta.json naming the new chat and no grants. A folder that
 * resolves elsewhere is refused; a copy that fails removes the folders it made, the fork chat's included.
 */
export async function copyArtifactsToFork(fromChatId: string, toChatId: string, names: readonly string[]): Promise<ForkCopies> {
  const copied: string[] = [];
  const failed: string[] = [];
  const projectKeys = new Set<string>();
  for (const name of names) {
    const fromId = pageFolderId(fromChatId, name);
    const toId = pageFolderId(toChatId, name);
    if (fromId === undefined || toId === undefined || !isArtifactFolderInPlace(fromId) || !isArtifactFolderInPlace(toId)) {
      log('[ArtifactFork] artifact %s of chat %s resolves elsewhere, so the fork %s does not copy it', name, fromChatId, toChatId);
      failed.push(name);
      continue;
    }
    const from = artifactFolderOf(fromId);
    const to = artifactFolderOf(toId);
    // the folder this call made, the fork chat's when it made that too
    let made: string | undefined;
    try {
      // a gone artifact is skipped, not failed, and its removed chat folder would fail the lock
      if (!(await fs.lstat(from).then((stat) => stat.isDirectory(), (err: unknown) => (isMissing(err) ? false : Promise.reject(err))))) {
        log('[ArtifactFork] artifact %s is gone, so the fork %s does not copy it', fromId, toChatId);
        continue;
      }
      await releaseArtifactState(fromId);
      const projectKey = await withArtifactLock(from, async () => {
        if ((await fs.mkdir(path.dirname(to), { recursive: true, mode: 0o700 })) !== undefined) made = path.dirname(to);
        // a folder already there is not this fork's to fill
        await fs.mkdir(to, { mode: 0o700 });
        made ??= to;
        return copyTree(from, to, toChatId);
      });
      if (projectKey !== undefined) projectKeys.add(projectKey);
      copied.push(name);
    } catch (err) {
      log('[ArtifactFork] copying artifact %s to %s failed: %O', fromId, to, err);
      failed.push(name);
      if (made !== undefined) await forceRemoveDir(made);
    }
  }
  artifactListChanged(projectKeys);
  return { copied, failed };
}

/** The names of chat `chatId`'s own artifacts among `artifactIds`. */
export function ownArtifactNames(artifactIds: readonly string[], chatId: string): string[] {
  return artifactIds.flatMap((artifactId) => {
    const parsed = parsePageFolderId(artifactId);
    return parsed?.chatId === chatId ? [parsed.name] : [];
  });
}
