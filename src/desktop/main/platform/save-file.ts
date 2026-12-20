// A file a Save dialog answered is written through a temp file beside it and a rename, so the target is either as it was or
// whole, and the rename never crosses a volume. A session file or lease is never a target (docs/invariants.md "Session store").
import { promises as fs } from 'node:fs';
import { renameWithRetry } from '../../../core/config/json-config-write';
import { DAMOCLES_HOME_DIR } from '../../../core/paths';
import { isSessionFile } from '../../workspace/session-guard';
import { tempPathBeside } from './temp-path';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface SaveFileDeps {
  readonly platform: NodeJS.Platform;
  readonly log: (line: string) => void;
  // the Damocles home whose session store and leases are refused; DAMOCLES_HOME_DIR unless a test names another
  readonly damoclesHome?: string;
}

/** The target lies in a session store or its leases (isSessionFile), which only the engine that owns it writes. */
export class SessionFileRefusedError extends Error {
  constructor() {
    super('The target is a Damocles session file');
    this.name = 'SessionFileRefusedError';
  }
}

/** A temp file being written: one write at a time, then commit renames it onto the target or abort removes it. */
export interface SaveFileWriter {
  readonly temp: string;
  write(bytes: Uint8Array): Promise<void>;
  // `before` runs ahead of each rename attempt, after the session-file check; its throw ends the commit with the target untouched
  commit(before?: () => Promise<void>): Promise<void>;
  abort(): Promise<void>;
}

/** Creates the temp file beside `filePath`; nothing touches `filePath` until commit. Refuses a session file, again at the rename. */
export async function openSaveFile(filePath: string, deps: SaveFileDeps): Promise<SaveFileWriter> {
  const refuseSessionFile = async (): Promise<void> => {
    if (await isSessionFile(filePath, deps.damoclesHome ?? DAMOCLES_HOME_DIR)) throw new SessionFileRefusedError();
  };
  await refuseSessionFile();
  const temp = tempPathBeside(filePath, deps.platform);
  const out = await fs.open(temp, 'wx');
  let state: 'open' | 'writing' | 'closed' = 'open';
  const close = async (): Promise<void> => {
    if (state === 'closed') return;
    state = 'closed';
    await out.close();
  };
  return {
    temp,
    async write(bytes) {
      if (state !== 'open') throw new Error(state === 'writing' ? 'A write to the temp file is still under way' : 'The temp file is closed');
      state = 'writing';
      try {
        // writeFile loops until every byte is written; write() answers a short count, not an error, on a full disk
        await out.writeFile(bytes);
      } finally {
        if (state === 'writing') state = 'open';
      }
    },
    async commit(before) {
      if (state !== 'open') throw new Error('The temp file is not ready to commit');
      await close();
      await renameWithRetry(temp, filePath, async () => {
        await refuseSessionFile();
        await before?.();
      });
    },
    async abort() {
      try {
        await close();
      } finally {
        await fs.rm(temp, { force: true }).catch((err: unknown) => deps.log(`[save-file] removing ${JSON.stringify(temp)} failed: ${errorText(err)}`));
      }
    },
  };
}

/** saveFile's failure to open, write or rename the file, apart from a failure of the chunks' source; `cause` is the fs error. */
export class SaveFileError extends Error {
  constructor(cause: unknown) {
    super(errorText(cause), { cause });
    this.name = 'SaveFileError';
  }
}

const writing = async <T>(work: Promise<T>): Promise<T> => {
  try {
    return await work;
  } catch (err) {
    throw err instanceof SessionFileRefusedError ? err : new SaveFileError(err);
  }
};

/**
 * Writes `chunks` to `filePath` through openSaveFile; a failure or an aborted `signal` removes the temp file and leaves the target
 * as it was. Throws SessionFileRefusedError for a session file, and SaveFileError when the file itself fails.
 */
export async function saveFile(filePath: string, chunks: AsyncIterable<Uint8Array>, deps: SaveFileDeps, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const writer = await writing(openSaveFile(filePath, deps));
  try {
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      await writing(writer.write(chunk));
    }
    signal?.throwIfAborted();
    await writing(writer.commit());
  } catch (err) {
    await writer.abort();
    throw err;
  }
}
