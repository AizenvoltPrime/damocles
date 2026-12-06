// Deleting artifacts (docs/artifacts.md "Deleting"): one artifact under its lock, or a deleted chat's whole folder. A link anywhere
// in what would be removed (a symlink, a junction, a file with another hard link) refuses the delete, which then removes nothing.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pageFolderId } from '../../shared/page-folder-id';
import type { ArtifactDeleteResult } from '../../shared/types/artifacts';
import { log } from '../logger';
import { forceRemoveDir } from '../pi-session/fs-remove';
import { artifactListChanged, chatArtifacts } from './artifact-list';
import { readArtifactMeta, withArtifactLock } from './artifact-meta';
import { artifactFolderOf, chatArtifactsFolderOf, isArtifactFolderInPlace, isChatArtifactsFolderInPlace } from './artifact-paths';
import { releaseArtifactState } from './artifact-state';


function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The first link below real folder `folder`, a link or junction or a file with another hard link, by its path; undefined when none. */
async function linkIn(folder: string): Promise<string | undefined> {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const target = path.join(folder, entry.name);
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && stat.nlink > 1)) return target;
    if (stat.isDirectory()) {
      const nested = await linkIn(target);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/** Removes `folder` and everything below it unless it, or anything below it, is a link; a link is never followed. */
async function removeTree(folder: string): Promise<ArtifactDeleteResult> {
  let stat;
  try {
    stat = await fs.lstat(folder);
  } catch (err) {
    if (isMissing(err)) return 'missing';
    throw err;
  }
  const link = stat.isSymbolicLink() || !stat.isDirectory() ? folder : await linkIn(folder);
  if (link !== undefined) {
    log('[ArtifactDelete] %s is a link, so %s was not deleted', link, folder);
    return 'refused';
  }
  // rm unlinks a link swapped in after the walk instead of following it
  await forceRemoveDir(folder);
  return 'deleted';
}

/**
 * Deletes artifact `artifactId`'s folder under its lock, after its pending saved state was written, so nothing recreates it, and
 * announces the listing's change. A folder that resolves elsewhere through a link is refused.
 */
export async function deleteArtifactFolder(artifactId: string): Promise<ArtifactDeleteResult> {
  if (!isArtifactFolderInPlace(artifactId)) {
    log('[ArtifactDelete] the folder of artifact %s resolves elsewhere, so it was not deleted', artifactId);
    return 'refused';
  }
  const folder = artifactFolderOf(artifactId);
  // told before the lock, which a removed chat folder fails
  if (!(await exists(folder))) return 'missing';
  const meta = await readArtifactMeta(folder);
  await releaseArtifactState(artifactId);
  const result = await withArtifactLock(folder, async () => (isArtifactFolderInPlace(artifactId) ? removeTree(folder) : 'refused'));
  if (result === 'deleted') {
    log('[ArtifactDelete] deleted artifact %s at %s', artifactId, folder);
    if (meta.kind === 'meta') artifactListChanged([meta.meta.project.key]);
  }
  return result;
}

/**
 * After chat `chatId`'s session file was deleted: removes its artifacts folder when `deleteArtifacts` (answering how that went;
 * 'missing' when not asked), each artifact under its lock, nothing at all when a link is found anywhere in it. Either way it
 * announces the change of every project its artifacts name, whose listings now show them as a deleted chat's or not at all.
 */
export async function chatDeletedArtifacts(chatId: string, deleteArtifacts: boolean): Promise<ArtifactDeleteResult> {
  if (pageFolderId(chatId, 'a') === undefined) return 'missing';
  const { projectKeys } = await chatArtifacts(chatId);
  try {
    if (!deleteArtifacts) return 'missing';
    const folder = chatArtifactsFolderOf(chatId);
    if (!isChatArtifactsFolderInPlace(chatId)) {
      log('[ArtifactDelete] the artifacts folder of chat %s resolves elsewhere, so it was not deleted', chatId);
      return 'refused';
    }
    let stat;
    try {
      stat = await fs.lstat(folder);
    } catch (err) {
      if (isMissing(err)) return 'missing';
      throw err;
    }
    const link = stat.isSymbolicLink() || !stat.isDirectory() ? folder : await linkIn(folder);
    if (link !== undefined) {
      log('[ArtifactDelete] %s is a link, so the artifacts of chat %s were not deleted', link, chatId);
      return 'refused';
    }
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const artifactId = entry.isDirectory() ? pageFolderId(chatId, entry.name) : undefined;
      if (artifactId === undefined) continue;
      await releaseArtifactState(artifactId);
      const removed = await withArtifactLock(artifactFolderOf(artifactId), () => removeTree(artifactFolderOf(artifactId)));
      if (removed === 'refused') return 'refused';
    }
    const result = await removeTree(folder);
    if (result === 'deleted') log('[ArtifactDelete] deleted the artifacts of chat %s at %s', chatId, folder);
    return result;
  } finally {
    artifactListChanged(projectKeys);
  }
}
