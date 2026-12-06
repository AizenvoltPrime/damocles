import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { realFolder, resolvesInPlace } from '../in-place';
import { ownFileMatcher, type OwnFile } from '../own-file';
import { candidateOf, ignoreFileRules, matchRules, pathBytes, type IgnoreRules } from './rg-ignore';
import type { Walk } from './walk';

/**
 * A checkpoint's listing of a work tree (docs/checkpoints.md "Links in the project"), run in the walk process: the files git
 * would take from it, decided as git decides them, and nothing read through a link.
 */
export interface TreeSpec {
  readonly root: string;
  // gitignore lines below every .gitignore of the tree, as a repository's info/exclude
  readonly excludes: readonly string[];
  // paths below the root, '/'-separated, neither listed nor entered, whatever an ignore file says
  readonly skip: readonly OwnFile[];
  // git's core.ignorecase: names and patterns compare with ASCII letters in either case
  readonly ignoreCase: boolean;
}

/**
 * What the listing says of a path: a regular file or a link git would take; a file or a folder an ignore rule leaves out; a folder
 * whose `.git` git takes for a repository of its own; a folder that could not be listed; an entry whose name is not valid text
 * (invalid UTF-8, a lone surrogate), so no path opens it, spelled with U+FFFD; an entry git never takes and never enters, a `.git`
 * in any case below the root that makes no repository or one that is no file, folder or link (a socket, a FIFO, a device). A link
 * is never entered.
 */
export type TreeKind = 'file' | 'link' | 'ignored' | 'ignoredFolder' | 'repository' | 'unreadable' | 'unnamed' | 'other';

// One character a kind on the wire.
export const TREE_KIND_CODES: Readonly<Record<TreeKind, string>> = { file: 'f', link: 'l', ignored: 'i', ignoredFolder: 'I', repository: 'r', unreadable: 'u', unnamed: 'n', other: 'o' };
const KIND_OF_CODE = new Map(Object.entries(TREE_KIND_CODES).map(([kind, code]) => [code, kind as TreeKind]));

/** The kind a code names, undefined for any other character. */
export const treeKindOf = (code: string | undefined): TreeKind | undefined => (code === undefined ? undefined : KIND_OF_CODE.get(code));

/** A listing's walk: `files` yields one batch a folder, and `kinds` holds each listed path's kind but a file's, set before its batch. */
export interface TreeWalk extends Walk {
  readonly kinds: Map<string, TreeKind>;
}

// Folders read at once; libuv's pool runs four file system calls at once.
const READ_AHEAD = 8;
// A listing gives the event loop a turn after this many entries of one folder.
const ENTRIES_PER_TURN = 1024;

const errnoCode = (err: unknown): string | undefined => (err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined);
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));

// One folder's .gitignore as an entry below it reads it: `strip` is the bytes of `<rel>/` of the folder, 0 at the root.
interface Level {
  readonly rules: IgnoreRules;
  readonly strip: number;
}

interface Folder {
  readonly abs: string;
  readonly rel: string;
  // the .gitignore rules above the folder, nearest first
  readonly levels: readonly Level[];
}

interface Read {
  readonly listed: readonly string[];
  readonly kinds: ReadonlyArray<readonly [string, TreeKind]>;
  readonly folders: readonly Folder[];
}

// The text of `file`, undefined where it cannot be read.
async function textOf(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if (errnoCode(err) === undefined) throw err;
    return undefined;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch (err) {
    if (errnoCode(err) === undefined) throw err;
    return false;
  }
}

// Whether `dir` is a git directory as git's is_git_directory finds one: a valid HEAD, and objects and refs here or in its commondir.
async function isGitDirectory(dir: string): Promise<boolean> {
  const head = await textOf(path.join(dir, 'HEAD'));
  if (head === undefined || !/^(ref: refs\/|[0-9a-f]{40}(?:[0-9a-f]{24})?\s*$)/.test(head)) return false;
  const common = (await textOf(path.join(dir, 'commondir')))?.trim();
  const base = common ? path.resolve(dir, common) : dir;
  return (await exists(path.join(base, 'objects'))) && (await exists(path.join(base, 'refs')));
}

/** Whether `dotGit` makes the folder `abs` a repository, as git decides before it leaves a folder to one: a git directory, or a file naming one with `gitdir:`. */
async function isRepository(abs: string, dotGit: Dirent): Promise<boolean> {
  const at = path.join(abs, dotGit.name);
  if (dotGit.isDirectory()) return isGitDirectory(at);
  const named = /^gitdir: (.+?)\s*$/.exec((await textOf(at)) ?? '')?.[1];
  // a link git follows as it reads one
  if (named === undefined) return dotGit.isSymbolicLink() && isGitDirectory(at);
  return isGitDirectory(path.resolve(abs, named));
}

/** Whether a listed name was not valid text, so Node gave it with U+FFFD and no path opens it. */
async function unnamed(name: string, abs: string): Promise<boolean> {
  if (!name.includes('\uFFFD')) return false;
  try {
    await fs.lstat(abs);
    return false;
  } catch (err) {
    const code = errnoCode(err);
    if (code === undefined) throw err;
    return code === 'ENOENT';
  }
}

/** Lists spec.root as `TreeSpec` says; rejects where the root cannot be listed or a read fails outside the file system. */
export function listTree(spec: TreeSpec, signal: AbortSignal | undefined): TreeWalk {
  const kinds = new Map<string, TreeKind>();
  const ahead = new Set<Promise<unknown>>();
  const fold = (text: string): string => (spec.ignoreCase ? asciiLower(text) : text);
  const own = ownFileMatcher(spec.skip, spec.ignoreCase);
  const rulesOf = (bytes: Buffer): IgnoreRules => ignoreFileRules(spec.ignoreCase ? Buffer.from(bytes.map((byte) => (byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte))) : bytes);
  const excludes = rulesOf(Buffer.from(spec.excludes.join('\n'), 'utf8'));
  // git's precedence: the nearest .gitignore that says anything, then the excludes
  const ignored = (rel: string, isDir: boolean, levels: readonly Level[]): boolean => {
    const bytes = pathBytes(fold(rel));
    const candidate = candidateOf(bytes);
    for (const level of levels) {
      const matched = matchRules(level.rules, { ...candidate, path: bytes.slice(level.strip) }, isDir);
      if (matched !== undefined) return matched === 'ignore';
    }
    return matchRules(excludes, candidate, isDir) === 'ignore';
  };
  // Windows marks every reparse point a link in a listing; one that resolves to itself is walked as what it is (`resolvesInPlace`)
  const linkKind = async (real: () => Promise<string | undefined>, name: string, abs: string): Promise<'file' | 'folder' | 'link' | undefined> => {
    if (process.platform !== 'win32') return 'link';
    let type: 'file' | 'folder' | 'link' | undefined;
    try {
      const stats = await fs.lstat(abs);
      type = stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'folder' : stats.isFile() ? 'file' : undefined;
    } catch (err) {
      if (errnoCode(err) === undefined) throw err;
      return 'link';
    }
    if (type === 'link' || type === undefined) return type;
    const parentReal = await real();
    return parentReal !== undefined && (await resolvesInPlace(parentReal, name, abs)) ? type : 'link';
  };
  const gitignore = async (folder: Folder, entries: readonly Dirent[]): Promise<readonly Level[]> => {
    const file = entries.find((entry) => fold(entry.name) === '.gitignore' && entry.isFile());
    if (file === undefined) return folder.levels;
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(path.join(folder.abs, file.name));
    } catch (err) {
      // git reads a .gitignore it cannot open as empty
      if (errnoCode(err) === undefined) throw err;
      return folder.levels;
    }
    const rules = rulesOf(bytes);
    return rules.globs.length === 0 ? folder.levels : [{ rules, strip: folder.rel === '' ? 0 : pathBytes(folder.rel).length + 1 }, ...folder.levels];
  };
  const read = async (folder: Folder): Promise<Read> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(folder.abs, { withFileTypes: true });
    } catch (err) {
      const code = errnoCode(err);
      if (code === undefined || folder.rel === '') throw err;
      return code === 'ENOENT' || code === 'ENOTDIR' ? { listed: [], kinds: [], folders: [] } : { listed: [folder.rel], kinds: [[folder.rel, 'unreadable']], folders: [] };
    }
    const dotGit = folder.rel === '' ? undefined : entries.find((entry) => fold(entry.name) === '.git');
    if (dotGit !== undefined && (await isRepository(folder.abs, dotGit))) return { listed: [folder.rel], kinds: [[folder.rel, 'repository']], folders: [] };
    const levels = await gitignore(folder, entries);
    const listed: string[] = [];
    const found: Array<readonly [string, TreeKind]> = [];
    const folders: Folder[] = [];
    let folderReal: Promise<string | undefined> | undefined;
    const real = (): Promise<string | undefined> => (folderReal ??= realFolder(folder.abs));
    for (const [k, entry] of entries.entries()) {
      if (k > 0 && k % ENTRIES_PER_TURN === 0) await turn();
      // git refuses `.git` in any case as a name on every platform; the root's own is the project's repository
      const gitName = asciiLower(entry.name) === '.git';
      if (gitName && folder.rel === '') continue;
      const rel = folder.rel === '' ? entry.name : `${folder.rel}/${entry.name}`;
      if (own(rel)) continue;
      const abs = path.join(folder.abs, entry.name);
      const type = gitName ? undefined : entry.isDirectory() ? 'folder' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? await linkKind(real, entry.name, abs) : undefined;
      if (type === undefined) {
        listed.push(rel);
        found.push([rel, 'other']);
        continue;
      }
      const left = ignored(rel, type === 'folder', levels);
      const kind: TreeKind | undefined = left ? (type === 'folder' ? 'ignoredFolder' : 'ignored') : (await unnamed(entry.name, abs)) ? 'unnamed' : type === 'folder' ? undefined : type;
      if (kind === undefined) {
        folders.push({ abs, rel, levels });
        continue;
      }
      listed.push(rel);
      if (kind !== 'file') found.push([rel, kind]);
    }
    return { listed, kinds: found, folders };
  };
  async function* files(): AsyncGenerator<readonly string[], void, undefined> {
    const pending: Folder[] = [{ abs: spec.root, rel: '', levels: [] }];
    const started: Array<Promise<Read | { readonly failed: unknown }>> = [];
    const start = (): void => {
      while (started.length < READ_AHEAD && pending.length > 0 && !signal?.aborted) {
        const reading = read(pending.pop()!).catch((failed: unknown) => ({ failed }));
        started.push(reading);
        ahead.add(reading);
        void reading.then(() => ahead.delete(reading));
      }
    };
    start();
    for (let next = started.shift(); next !== undefined; next = started.shift()) {
      const done = await next;
      if (signal?.aborted) throw new Error('Operation aborted');
      if ('failed' in done) throw done.failed;
      pending.push(...done.folders);
      start();
      for (const [rel, kind] of done.kinds) kinds.set(rel, kind);
      yield done.listed;
    }
  }
  return { files: files(), errors: [], modified: new Map(), kinds, readsAhead: () => ahead.size, readsSettled: () => Promise.all(ahead).then(() => undefined) };
}
