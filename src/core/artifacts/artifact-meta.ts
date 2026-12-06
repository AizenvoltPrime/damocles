// An artifact's meta.json, which core alone writes (docs/artifacts.md). A shell can write it too, so every read is hostile: the
// confined read, then a bounded parse.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { MAX_ARTIFACT_TITLE_CHARS } from '../../shared/types/artifacts';
import { boundedVisible, visibleText } from '../../shared/visible-text';
import { readFolderFile, withFolderLock, withFolderWrite, writeTextAtomic } from '../page-folders';
import { INDEX_FILE, META_FILE } from './artifact-paths';

/** The largest meta.json core reads. */
export const MAX_META_BYTES: number = 64 * 1024;
const MAX_KEY_CHARS = 32_767;

export interface ArtifactProject {
  /** `folderKey` of the creating chat's project folder; relocation keeps it current. */
  readonly key: string;
  readonly path: string;
  readonly name: string;
}

export interface ArtifactMeta {
  readonly schemaVersion: 1;
  readonly title: string;
  readonly project: ArtifactProject;
  readonly chatId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** meta.json holds an `imported` object (`{at, file, originalTitle}`), which only an import writes and nothing clears. */
  readonly imported?: true;
  readonly grants: readonly unknown[];
}

export type ArtifactMetaRead = { readonly kind: 'meta'; readonly meta: ArtifactMeta } | { readonly kind: 'missing' } | { readonly kind: 'invalid' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

function projectOf(value: unknown): ArtifactProject | undefined {
  if (!isRecord(value)) return undefined;
  const { key, path: projectPath, name } = value;
  return isText(key, MAX_KEY_CHARS) && key !== '' && isText(projectPath, MAX_KEY_CHARS) && isText(name, MAX_KEY_CHARS) ? { key, path: projectPath, name } : undefined;
}

/** meta.json's fields core reads, or undefined for anything else; other fields stay in the file. */
export function metaOf(value: unknown): ArtifactMeta | undefined {
  if (!isRecord(value) || value['schemaVersion'] !== 1) return undefined;
  const { title, chatId, createdAt, updatedAt, grants } = value;
  const project = projectOf(value['project']);
  if (!project || !isText(title, MAX_ARTIFACT_TITLE_CHARS) || !isText(chatId, 128) || !isText(createdAt, 64) || !isText(updatedAt, 64) || !Array.isArray(grants)) return undefined;
  // the form pageTitleOf writes, so every reader gets one line of visible characters whoever wrote the file
  const shown = boundedVisible(title.replace(/\s+/g, ' ').trim(), MAX_ARTIFACT_TITLE_CHARS).trim();
  return { schemaVersion: 1, title: shown, project, chatId, createdAt, updatedAt, ...(isRecord(value['imported']) ? { imported: true as const } : {}), grants };
}

/** The page's `<title>`: visible characters on one line, at most MAX_ARTIFACT_TITLE_CHARS; undefined when it has none. */
export function pageTitleOf(html: string): string | undefined {
  // indexOf scans, never a regex over page text, so a hostile page costs linear time
  // ASCII-only, so an index found in `lower` is the same in `html` ('İ'.toLowerCase() is two characters)
  const lower = html.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  let open = lower.indexOf('<title');
  while (open !== -1 && !/[\s>/]/.test(lower[open + 6] ?? '')) open = lower.indexOf('<title', open + 6);
  const start = open === -1 ? -1 : lower.indexOf('>', open);
  const end = start === -1 ? -1 : lower.indexOf('</title', start);
  if (end === -1) return undefined;
  const decoded = html.slice(start + 1, end).replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[name]!);
  const title = visibleText(decoded.replace(/\s+/g, ' ').trim()).slice(0, MAX_ARTIFACT_TITLE_CHARS).trim();
  return title === '' ? undefined : title;
}

/** The raw object and the parsed fields of `folder`'s meta.json, read through the confined read. */
async function readRaw(folder: string): Promise<{ readonly kind: 'meta'; readonly raw: Record<string, unknown>; readonly meta: ArtifactMeta } | { readonly kind: 'missing' } | { readonly kind: 'invalid' }> {
  const file = await readFolderFile(folder, META_FILE, MAX_META_BYTES);
  if (file.kind === 'missing') return { kind: 'missing' };
  if (file.kind !== 'file') return { kind: 'invalid' };
  let raw: unknown;
  try {
    raw = JSON.parse(file.bytes.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return { kind: 'invalid' };
    throw err;
  }
  const meta = metaOf(raw);
  return meta && isRecord(raw) ? { kind: 'meta', raw, meta } : { kind: 'invalid' };
}

/** `folder`'s meta.json: missing, or invalid when it is a link, too large, or not an artifact's meta. */
export async function readArtifactMeta(folder: string): Promise<ArtifactMetaRead> {
  const read = await readRaw(folder);
  return read.kind === 'meta' ? { kind: 'meta', meta: read.meta } : read;
}

/**
 * Runs `body` holding the artifact folder's write lane and its cross-process lock, which creates no folder: `body` finds a
 * removed artifact's folder missing, and a removed chat folder fails the lock.
 */
export function withArtifactLock<T>(folder: string, body: () => Promise<T>): Promise<T> {
  return withFolderWrite(folder, () => withFolderLock(folder, body, { create: false }));
}

/** Whether `folder` holds its index.html as a regular file. */
export async function holdsIndex(folder: string): Promise<boolean> {
  try {
    return (await fs.lstat(path.join(folder, INDEX_FILE))).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

// createFolder: false, so a write racing a delete never brings the folder back
const writeMeta = (folder: string, value: unknown): Promise<void> =>
  writeTextAtomic(path.join(folder, META_FILE), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, createFolder: false });

/** Creates `folder`'s meta.json unless one is there or the folder holds no index.html, under the artifact's lock; true when this call wrote it. */
export function createArtifactMeta(folder: string, meta: Omit<ArtifactMeta, 'schemaVersion' | 'createdAt' | 'updatedAt' | 'grants'>): Promise<boolean> {
  return withArtifactLock(folder, async () => {
    if (!(await holdsIndex(folder)) || (await readRaw(folder)).kind !== 'missing') return false;
    const now = new Date().toISOString();
    await writeMeta(folder, { schemaVersion: 1, ...meta, createdAt: now, updatedAt: now, grants: [] });
    return true;
  });
}

/** Replaces meta.json's fields with what `change` makes of them, keeping the others; `updatedAt` too unless `touch`. Under the lock. */
async function changeMetaLocked(folder: string, change: (current: ArtifactMeta) => Record<string, unknown> | undefined, touch: boolean): Promise<ArtifactMetaRead> {
  const read = await readRaw(folder);
  if (read.kind !== 'meta') return read;
  const fields = change(read.meta);
  if (fields === undefined) return { kind: 'meta', meta: read.meta };
  const next = { ...read.raw, ...fields, ...(touch ? { updatedAt: new Date().toISOString() } : {}) };
  await writeMeta(folder, next);
  return { kind: 'meta', meta: metaOf(next)! };
}

/**
 * Replaces `folder`'s meta.json fields with what `change` makes of them, keeping the fields core does not read, under the
 * artifact's lock; nothing is written when `change` returns undefined, or when the file is missing or invalid.
 */
export function updateArtifactMeta(folder: string, change: (current: ArtifactMeta) => Partial<Pick<ArtifactMeta, 'title' | 'project'>> | undefined): Promise<ArtifactMetaRead> {
  return withArtifactLock(folder, () => updateMetaLocked(folder, change));
}

/**
 * Replaces `folder`'s meta.json project with what `change` makes of it, under the artifact's lock, keeping every other field and
 * `updatedAt`, which orders the gallery; nothing is written when `change` returns undefined, or when the file is missing or invalid.
 */
export function updateArtifactProject(folder: string, change: (current: ArtifactMeta) => ArtifactProject | undefined): Promise<ArtifactMetaRead> {
  return withArtifactLock(folder, () => changeMetaLocked(folder, (current) => {
    const project = change(current);
    return project && { project };
  }, false));
}

/**
 * Replaces `folder`'s meta.json `grants` with what `change` makes of them, under the artifact's lock, keeping every other field
 * and `updatedAt`, which orders the gallery; false, writing nothing, when the file is missing or invalid.
 */
export async function updateArtifactGrants(folder: string, change: (current: readonly unknown[]) => readonly unknown[]): Promise<boolean> {
  const read = await withArtifactLock(folder, () => changeMetaLocked(folder, (current) => ({ grants: change(current.grants) }), false));
  return read.kind === 'meta';
}

/** `updateArtifactMeta`'s change, for a caller that holds the artifact's lock already. */
export function updateMetaLocked(folder: string, change: (current: ArtifactMeta) => Partial<Pick<ArtifactMeta, 'title' | 'project'>> | undefined): Promise<ArtifactMetaRead> {
  return changeMetaLocked(folder, change, true);
}
