// A project's artifacts as the gallery and the `@` picker list them, read from every chat folder's meta.json (docs/artifacts.md
// "The gallery"). meta.json is hostile: each is read through the confined read and the bounded parse, and kept by its identity.
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { Disposable } from '../../platform/disposable';
import { pageFolderId } from '../../shared/page-folder-id';
import {
  MAX_ARTIFACT_LIST_ROWS, MAX_ARTIFACT_LIST_SCANNED, MAX_ARTIFACT_TITLE_CHARS, MAX_SESSION_ARTIFACT_TITLES,
  type ArtifactList, type ArtifactListRow, type SessionArtifactsSummary,
} from '../../shared/types/artifacts';
import { visibleText } from '../../shared/visible-text';
import { DAMOCLES_ARTIFACTS_DIR } from '../paths';
import { readArtifactMeta, type ArtifactMeta } from './artifact-meta';
import { chatArtifactsFolderOf, INDEX_FILE, isChatArtifactsFolderInPlace, META_FILE } from './artifact-paths';

/** What a listing knows of an artifact's chat: deleted (its session file is gone), or listed with its title when it has one. */
export type ArtifactChat = { readonly deleted: true } | { readonly deleted?: undefined; readonly title?: string };

export interface ArtifactListQuery {
  readonly projectKey: string;
  readonly projectName: string;
  /** The asking chat's touched set (`touchedArtifactIds`), whose rows are its "This chat". */
  readonly touched: ReadonlySet<string>;
  readonly chats: (chatIds: readonly string[]) => Promise<ReadonlyMap<string, ArtifactChat>>;
}

interface ScannedArtifact {
  readonly artifactId: string;
  readonly chatId: string;
  readonly folder: string;
  readonly meta: ArtifactMeta;
}

// meta.json by path: its identity when read, and what it parsed to
let metaCache = new Map<string, { readonly stamp: string; readonly meta: ArtifactMeta | undefined }>();
const listeners = new Set<(projectKey: string) => void>();

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The real folders below `dir` (a link or junction is no folder here), sorted by name; none when `dir` is missing. */
async function foldersIn(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await fs.lstat(file)).isFile();
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/** `folder`'s meta.json, read again only when its identity changed since `previous` read it. */
async function metaOf(folder: string, previous: typeof metaCache, next: typeof metaCache): Promise<ArtifactMeta | undefined> {
  const file = path.join(folder, META_FILE);
  let stamp: string;
  try {
    const stat = await fs.lstat(file, { bigint: true });
    stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  const kept = previous.get(file);
  const meta = kept?.stamp === stamp ? kept.meta : await readArtifactMeta(folder).then((read) => (read.kind === 'meta' ? read.meta : undefined));
  next.set(file, { stamp, meta });
  return meta;
}

/** Every artifact below the artifacts folder with a meta.json core can read, at most MAX_ARTIFACT_LIST_SCANNED folders. */
async function scan(): Promise<{ readonly artifacts: ScannedArtifact[]; readonly truncated: boolean }> {
  const previous = metaCache;
  const next = new Map<string, { readonly stamp: string; readonly meta: ArtifactMeta | undefined }>();
  const artifacts: ScannedArtifact[] = [];
  let scanned = 0;
  for (const chatId of await foldersIn(DAMOCLES_ARTIFACTS_DIR)) {
    for (const name of await foldersIn(chatArtifactsFolderOf(chatId))) {
      const artifactId = pageFolderId(chatId, name);
      if (artifactId === undefined) continue;
      if (++scanned > MAX_ARTIFACT_LIST_SCANNED) {
        metaCache = next;
        return { artifacts, truncated: true };
      }
      const folder = path.join(DAMOCLES_ARTIFACTS_DIR, chatId, name);
      const meta = await metaOf(folder, previous, next);
      if (meta) artifacts.push({ artifactId, chatId, folder, meta });
    }
  }
  metaCache = next;
  return { artifacts, truncated: false };
}

const oneLine = (text: string, max: number): string => visibleText(text.replace(/\s+/g, ' ').trim()).slice(0, max).trim();

// the wire takes no time before 1970
function timeOf(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= 0 ? ms : 0;
}

/** The project's artifacts that still have their index.html, newest change first, joined with their chats. */
export async function listArtifacts(query: ArtifactListQuery): Promise<ArtifactList> {
  const { artifacts, truncated } = await scan();
  const ofProject: ScannedArtifact[] = [];
  for (const artifact of artifacts) {
    if (artifact.meta.project.key === query.projectKey && (await isRegularFile(path.join(artifact.folder, INDEX_FILE)))) ofProject.push(artifact);
  }
  const chats = await query.chats([...new Set(ofProject.map((artifact) => artifact.chatId))]);
  const rows = ofProject.map((artifact): ArtifactListRow => {
    const chat = chats.get(artifact.chatId);
    const chatTitle = chat && !chat.deleted && chat.title !== undefined ? oneLine(chat.title, MAX_ARTIFACT_TITLE_CHARS) : '';
    return {
      artifactId: artifact.artifactId,
      title: oneLine(artifact.meta.title, MAX_ARTIFACT_TITLE_CHARS) || artifact.artifactId.slice(artifact.chatId.length + 1),
      chatId: artifact.chatId,
      ...(chatTitle !== '' ? { chatTitle } : {}),
      ...(chat?.deleted ? { chatDeleted: true as const } : {}),
      createdAt: timeOf(artifact.meta.createdAt),
      updatedAt: timeOf(artifact.meta.updatedAt),
      ...(artifact.meta.imported ? { imported: true as const } : {}),
      ...(query.touched.has(artifact.artifactId) ? { thisChat: true as const } : {}),
    };
  }).sort((a, b) => b.updatedAt - a.updatedAt || (a.artifactId < b.artifactId ? -1 : 1));
  return {
    projectName: query.projectName,
    rows: rows.slice(0, MAX_ARTIFACT_LIST_ROWS),
    ...(truncated || rows.length > MAX_ARTIFACT_LIST_ROWS ? { truncated: true as const } : {}),
  };
}

async function isRealFolder(dir: string): Promise<boolean> {
  try {
    return (await fs.lstat(dir)).isDirectory();
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/**
 * Chat `chatId`'s own artifacts: their count, at most MAX_SESSION_ARTIFACT_TITLES titles, and the projects they name; none when
 * its folder is a link or lies elsewhere.
 */
export async function chatArtifacts(chatId: string): Promise<SessionArtifactsSummary & { readonly projectKeys: ReadonlySet<string> }> {
  const titles: string[] = [];
  const projectKeys = new Set<string>();
  let count = 0;
  if (!isChatArtifactsFolderInPlace(chatId) || !(await isRealFolder(chatArtifactsFolderOf(chatId)))) return { count, titles, projectKeys };
  for (const name of await foldersIn(chatArtifactsFolderOf(chatId))) {
    if (pageFolderId(chatId, name) === undefined) continue;
    count++;
    const read = await readArtifactMeta(path.join(chatArtifactsFolderOf(chatId), name));
    if (read.kind === 'meta') projectKeys.add(read.meta.project.key);
    if (titles.length < MAX_SESSION_ARTIFACT_TITLES) titles.push(read.kind === 'meta' ? oneLine(read.meta.title, MAX_ARTIFACT_TITLE_CHARS) || name : name);
  }
  return { count, titles, projectKeys };
}

/** Listens for a change of the listing of a project (its folder key): an artifact created, retitled, copied or deleted. */
export function onArtifactListChanged(listener: (projectKey: string) => void): Disposable {
  listeners.add(listener);
  return { dispose: () => listeners.delete(listener) };
}

export function artifactListChanged(projectKeys: Iterable<string>): void {
  for (const projectKey of new Set(projectKeys)) for (const listener of [...listeners]) listener(projectKey);
}
