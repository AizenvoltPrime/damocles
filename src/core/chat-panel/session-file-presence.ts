import { promises as fs } from 'node:fs';
import { piSessionIdFromFile } from '../pi-session/session-store/meta-index/protocol';
import { sessionLookupDirs } from '../pi-session/session-store/reading';

/** Whether a file of `sessionId` lies in one of `dirs`; a directory that does not exist holds none, one that cannot be read rejects. */
export async function sessionFileIn(dirs: readonly string[], sessionId: string): Promise<boolean> {
  for (const dir of dirs) {
    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (files.some((file) => file.endsWith('.jsonl') && piSessionIdFromFile(file) === sessionId)) return true;
  }
  return false;
}

/** sessionFileIn the session directories a session of `cwd` can live in (sessionLookupDirs). */
export function sessionFileExistsFrom(cwd: string, sessionId: string): Promise<boolean> {
  return sessionFileIn(sessionLookupDirs(cwd), sessionId);
}
