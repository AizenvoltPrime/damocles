// A page folder's listing and content hash (docs/invariants.md "Design mode", "Artifacts").
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';

export interface FolderFileInfo {
  /** Relative to the folder, forward slashes. */
  readonly path: string;
  readonly bytes: number;
}

/**
 * Every regular file below `folder`, relative with forward slashes and sorted; links and `.tmp` files are skipped, as no page
 * file is one. A missing folder lists nothing. Throws past `maxFiles`.
 */
export async function listFolderFiles(folder: string, maxFiles: number): Promise<FolderFileInfo[]> {
  const files: FolderFileInfo[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && prefix === '') return;
      throw err;
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relative);
      else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
        if (files.length >= maxFiles) throw new Error(`The folder ${folder} holds more than ${maxFiles} files`);
        files.push({ path: relative, bytes: (await fs.stat(path.join(dir, entry.name))).size });
      }
    }
  };
  await walk(folder, '');
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The SHA-256 of one file's bytes, streamed, so no file is held whole. */
export async function fileHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** The hash of every file `listFolderFiles` lists but those `skip` names: each path and its bytes' hash, in path order. */
export async function folderContentHash(folder: string, maxFiles: number, skip: (relPath: string) => boolean): Promise<string> {
  const hash = createHash('sha256');
  for (const file of await listFolderFiles(folder, maxFiles)) {
    if (skip(file.path)) continue;
    hash.update(`${file.path}\0${await fileHash(path.join(folder, ...file.path.split('/')))}\n`);
  }
  return hash.digest('hex');
}
