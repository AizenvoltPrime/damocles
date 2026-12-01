import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';

/** The default server install folder and every daemon's run folder (`run-<machine key>`) under a home; stage1's scripts spell it too. */
export function serverDirIn(home: string): string {
  return path.join(home, '.damocles', 'server');
}

export const RUN_FOLDER_PREFIX = 'run-';
export const PID_FILE = 'daemon.pid';
export const TOKEN_NAME = 'token';

export interface RunPaths {
  readonly serverDir: string;
  readonly runDir: string;
  readonly lockFile: string;
  // beside the lock, since proper-lockfile removes the lock folder with rmdir: `<hostname> <pid>` of its holder
  readonly lockOwnerFile: string;
  // held while a start takes the lock or replaces a gone holder's, so no start reads a lock before its owner file is written
  readonly lockTakeover: string;
  readonly pidFile: string;
  readonly logsDir: string;
  // each live terminal host's record <pid>.json, its terminals <pid>.terminals and, on Windows, its token <pid>.token
  readonly terminalHostsDir: string;
  // zsh's ZDOTDIR for the daemon's integrated shells
  readonly zshDotDir: string;
}

export interface PidRecord {
  readonly version: string;
  readonly pid: number;
  // the name another machine sharing the home shows for this daemon; absent from an older daemon's file
  readonly hostname?: string;
  // the socket path or the pipe name
  readonly endpoint: string;
  // POSIX: the mkdtemp folder holding the socket and the token; null on Windows
  readonly socketFolder: string | null;
  readonly updatedAt: number;
}

export function runPaths(home: string, runKey: string): RunPaths {
  return runPathsIn(path.join(serverDirIn(home), `${RUN_FOLDER_PREFIX}${runKey}`));
}

/** The paths of a run folder a daemon made, for a terminal host it started with that folder. */
export function runPathsIn(runDir: string): RunPaths {
  return {
    serverDir: path.dirname(runDir),
    runDir,
    lockFile: path.join(runDir, 'daemon.lock'),
    lockOwnerFile: path.join(runDir, 'daemon.lock.owner'),
    lockTakeover: path.join(runDir, 'daemon.lock.takeover'),
    pidFile: path.join(runDir, PID_FILE),
    logsDir: path.join(runDir, 'logs'),
    terminalHostsDir: path.join(runDir, 'terminal-hosts'),
    zshDotDir: path.join(runDir, 'shell-integration', 'zsh'),
  };
}

// POSIX: beside the socket; Windows: in the run folder.
export function tokenPath(paths: RunPaths, record: Pick<PidRecord, 'socketFolder'>): string {
  return record.socketFolder === null ? path.join(paths.runDir, TOKEN_NAME) : path.join(record.socketFolder, TOKEN_NAME);
}

// a terminal host's record and, on Windows, its token, by the host's pid
export const HOST_RECORD_NAME: RegExp = /^([1-9][0-9]{0,14})\.json$/;
const HOST_TOKEN_NAME = /^([1-9][0-9]{0,14})\.token$/;

// POSIX: beside the host's socket; Windows: beside its record.
export function hostTokenPath(paths: RunPaths, record: Pick<PidRecord, 'pid' | 'socketFolder'>): string {
  return record.socketFolder === null ? path.join(paths.terminalHostsDir, `${record.pid}.token`) : path.join(record.socketFolder, TOKEN_NAME);
}

export function parsePidRecord(raw: unknown): PidRecord | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  const { version, pid, hostname, endpoint, socketFolder, updatedAt } = value;
  if (typeof version !== 'string' || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || typeof endpoint !== 'string' || endpoint === '') return undefined;
  if (!(socketFolder === null || (typeof socketFolder === 'string' && path.isAbsolute(socketFolder))) || typeof updatedAt !== 'number') return undefined;
  return { version, pid, ...(typeof hostname === 'string' && hostname !== '' ? { hostname } : {}), endpoint, socketFolder, updatedAt };
}

const absent = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');

// undefined: no such file, or one that does not parse; another read failure throws
async function pidRecordIn(file: string): Promise<PidRecord | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (absent(err) || (err as NodeJS.ErrnoException).code === 'EISDIR') return undefined;
    throw err;
  }
  try {
    return parsePidRecord(JSON.parse(text));
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (err) {
    if (absent(err)) return [];
    throw err;
  }
}

/**
 * Every token that signs a client in to a daemon or a terminal host of this home, found as the bridge and the daemon find it
 * (`attach.ts`, `terminal-hosts.ts`): each run folder's and, on Windows, each terminal host's beside its record, where Windows
 * writes them; on POSIX the one in the socket folder each run folder's pid file and each terminal host record names. A folder
 * or record that cannot be read for another reason than its absence throws.
 */
export async function daemonTokenFiles(home: string): Promise<string[]> {
  const files: string[] = [];
  for (const name of await namesIn(serverDirIn(home))) {
    if (!name.startsWith(RUN_FOLDER_PREFIX)) continue;
    const paths = runPaths(home, name.slice(RUN_FOLDER_PREFIX.length));
    files.push(tokenPath(paths, { socketFolder: null }));
    const hostNames = await namesIn(paths.terminalHostsDir);
    // a Windows daemon or host names no socket folder, and its record may be mid-rename (EBUSY, EPERM)
    if (process.platform === 'win32') {
      const pids = new Set(hostNames.map((entry) => (HOST_RECORD_NAME.exec(entry) ?? HOST_TOKEN_NAME.exec(entry))?.[1]).filter((pid) => pid !== undefined));
      for (const pid of pids) files.push(hostTokenPath(paths, { pid: Number(pid), socketFolder: null }));
      continue;
    }
    const record = await pidRecordIn(paths.pidFile);
    if (record?.socketFolder) files.push(tokenPath(paths, record));
    for (const entry of hostNames) {
      if (!HOST_RECORD_NAME.test(entry)) continue;
      const host = await pidRecordIn(path.join(paths.terminalHostsDir, entry));
      if (host?.socketFolder) files.push(hostTokenPath(paths, host));
    }
  }
  return files;
}
