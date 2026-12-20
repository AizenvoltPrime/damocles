// What one design page renders from (D86): the hash width checks reuse a probe at, a journey vouches for, and DesignParity
// compares with the delivered version's.
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { hashFolderFile, MAX_SERVED_FILE_BYTES, pageRefPath, pageRefs, readFolderFile, stylesheetRefs } from '../page-folders';
import { designContentHash, listDesignFiles } from './design-files';
import { ASSETS_DIR, SHARED_DIR, TOKENS_FILE } from './design-paths';

/**
 * The scheme every render input hash starts with. A hash without it was made by an earlier formula, so it matches no hash
 * made now; a version record holding one is judged by its folder content hash instead (`renderInputsMatch`).
 */
export const RENDER_HASH_SCHEME = 'r2:';

const CSS_FILE = /\.css$/i;
// an @import chain is followed this deep and this many stylesheets a page, so a cycle or a long chain costs a bounded read
const MAX_IMPORT_DEPTH = 8;
const MAX_STYLESHEETS = 64;

interface InputRead {
  readonly hash: string;
  readonly text?: string;
}

/** One call's reads, so an input many pages load is read and hashed once. */
export interface InputCache {
  readonly reads: Map<string, Promise<InputRead>>;
  scripted?: Promise<readonly string[]>;
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * One input's hash through the confined read, or what kept it from being read, so a file that appears, goes or turns into a
 * link changes the hash; a stylesheet's text too, whose own refs are inputs, and any other file streamed.
 */
function inputRead(folder: string, relPath: string, cache: InputCache): Promise<InputRead> {
  let read = cache.reads.get(relPath);
  if (!read) {
    read = CSS_FILE.test(relPath)
      ? readFolderFile(folder, relPath, MAX_SERVED_FILE_BYTES).then((file) => (file.kind === 'file' ? { hash: sha256(file.bytes), text: file.bytes.toString('utf8') } : { hash: file.kind }))
      : hashFolderFile(folder, relPath, MAX_SERVED_FILE_BYTES).then((file) => ({ hash: file.kind === 'file' ? file.hash : file.kind }));
    cache.reads.set(relPath, read);
  }
  return read;
}

/** Every file below shared/ and assets/, which a page that runs script may load by any name it builds. */
function scriptReachable(folder: string, cache: InputCache): Promise<readonly string[]> {
  cache.scripted ??= Promise.all([SHARED_DIR, ASSETS_DIR].map(async (dir) => (await listDesignFiles(path.join(folder, dir))).map((file) => `${dir}/${file.path}`))).then((lists) => lists.flat());
  return cache.scripted;
}

/**
 * Each render input of page `page` by design-folder-relative path, with its bytes' hash: the page, tokens.css, every local file
 * the page loads, every file under shared/ and assets/ when the page runs any script, and what each stylesheet among those
 * loads: its `@import`s, followed transitively (MAX_IMPORT_DEPTH deep, MAX_STYLESHEETS a page, each once), and the files its
 * declarations load.
 */
export async function screenRenderInputs(folder: string, page: string, cache: InputCache = { reads: new Map() }): Promise<ReadonlyMap<string, string>> {
  const pageRead = await readFolderFile(folder, page, MAX_SERVED_FILE_BYTES);
  const reads = new Map<string, InputRead>([[page, { hash: pageRead.kind === 'file' ? sha256(pageRead.bytes) : pageRead.kind }]]);
  const queue: QueuedInput[] = [{ file: TOKENS_FILE, sheet: true, depth: 0 }];
  if (pageRead.kind === 'file') {
    const loaded = enqueuePage(queue, page, pageRead.bytes.toString('utf8'));
    if (loaded.scripted) for (const file of await scriptReachable(folder, cache)) queue.push({ file, sheet: false, depth: 0 });
  }
  await walkInputs(folder, queue, reads, cache, false);
  return new Map([...reads].map(([file, read]) => [file, read.hash]));
}

/**
 * The stylesheets that apply on page `page`, whose text is `html`, by design-folder-relative path, with their text where it was
 * read: what its stylesheet `<link>`s and its `<style>`s' `@import`s load, and their `@import`s, followed as `screenRenderInputs`
 * follows them.
 */
export async function pageStylesheets(folder: string, page: string, html: string, cache: InputCache = { reads: new Map() }): Promise<ReadonlyMap<string, string | undefined>> {
  const queue: QueuedInput[] = [];
  const loaded = pageRefs(html);
  enqueueRefs(queue, page, [...loaded.stylesheets, ...loaded.imports], true, 0);
  const reads = new Map<string, InputRead>();
  await walkInputs(folder, queue, reads, cache, true);
  return new Map([...reads].map(([file, read]) => [file, read.text]));
}

/** A file to read; a stylesheet's @imports are followed, and any other file is an input only. */
interface QueuedInput {
  readonly file: string;
  readonly sheet: boolean;
  readonly depth: number;
}

/** Queues each of `refs` of design file `from` that names a file of the folder; `sheet` undefined: a stylesheet by its extension. */
function enqueueRefs(queue: QueuedInput[], from: string, refs: readonly string[], sheet: boolean | undefined, depth: number): void {
  for (const ref of refs) {
    const file = pageRefPath(from, ref);
    if (file !== undefined) queue.push({ file, sheet: sheet ?? CSS_FILE.test(file), depth });
  }
}

/** Queues what page `page`, whose text is `html`, loads itself; answers its refs. */
function enqueuePage(queue: QueuedInput[], page: string, html: string): ReturnType<typeof pageRefs> {
  const loaded = pageRefs(html);
  enqueueRefs(queue, page, loaded.refs, undefined, 0);
  enqueueRefs(queue, page, loaded.imports, true, 0);
  return loaded;
}

/**
 * Reads each file of `queue` not in `reads` once, into `reads`, queueing what each stylesheet among them loads: its `@import`s
 * (MAX_IMPORT_DEPTH deep, MAX_STYLESHEETS a walk) and, unless `sheetsOnly`, the files its declarations load. With
 * `sheetsOnly` a file queued as no stylesheet is not read.
 */
async function walkInputs(folder: string, queue: QueuedInput[], reads: Map<string, InputRead>, cache: InputCache, sheetsOnly: boolean): Promise<void> {
  let sheets = 0;
  for (let at = 0; at < queue.length; at++) {
    const { file, sheet, depth } = queue[at]!;
    if (reads.has(file) || (sheetsOnly && !sheet)) continue;
    const read = await inputRead(folder, file, cache);
    reads.set(file, read);
    if (!sheet || read.text === undefined || ++sheets > MAX_STYLESHEETS) continue;
    const refs = stylesheetRefs(read.text);
    if (!sheetsOnly) enqueueRefs(queue, file, refs.resources, false, depth);
    if (depth < MAX_IMPORT_DEPTH) enqueueRefs(queue, file, refs.imports, true, depth + 1);
  }
}

/** Each screen's render inputs (`screenRenderInputs`) hashed into one value, by screen file, each starting RENDER_HASH_SCHEME. */
export async function renderInputHashes(folder: string, screenFiles: readonly string[]): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  const cache: InputCache = { reads: new Map() };
  for (const file of screenFiles) {
    const inputs = await screenRenderInputs(folder, file, cache);
    const hash = createHash('sha256').update(`${file}\n`);
    for (const relPath of [...inputs.keys()].sort()) hash.update(`${relPath}\0${inputs.get(relPath)!}\n`);
    hashes[file] = `${RENDER_HASH_SCHEME}${hash.digest('hex')}`;
  }
  return hashes;
}

/**
 * Whether page `file` renders now from what a version record with `renderHashes` and `contentHash` was made at: by its render
 * input hash when the record holds one of the current scheme, else by the folder's content hash, which covers every render input,
 * so a record of an earlier scheme, or of none, still matches an unchanged design.
 */
export async function renderInputsMatch(folder: string, file: string, renderHashes: Readonly<Record<string, string>> | undefined, contentHash: string): Promise<boolean> {
  const recorded = renderHashes?.[file];
  if (recorded?.startsWith(RENDER_HASH_SCHEME)) return recorded === (await renderInputHashes(folder, [file]))[file];
  return contentHash === (await designContentHash(folder));
}
