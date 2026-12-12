/**
 * POSIX process-table reads and the start-stamp anchors that tell a process group apart from a reused group id.
 *
 * dist/sentinel.js bundles this module, so it may import nothing outside the Node standard library.
 */
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- /bin/ps reads the macOS table: on the sentinel, a launcher worker, or a host's process 'exit' handler or non-awaiting deactivate
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

/** One live process, as the platform probe reports it. */
export interface ProcessEntry {
  readonly pid: number;
  readonly pgid: number;
  /** Opaque. Comparable only against another stamp from the same probe on the same boot. */
  readonly startedAt: string;
}

/** The two process-table reads the sentinel needs, injected so the sweep runs on any platform. */
export interface ProcessProbe {
  /** The start stamp of one pid, or null when no process holds that pid. */
  startedAt(pid: number): string | null;
  /** Every process this uid can see. */
  list(): readonly ProcessEntry[];
}

/** One process pinned to a moment, so the same process can be told apart from a pid that was reused. */
export interface MemberAnchor {
  readonly pid: number;
  readonly startedAt: string;
}

/** The members of group `pgid` once its leader has exited; a process holding the leader's pid by then is a stranger. */
export function groupMembers(table: readonly ProcessEntry[], pgid: number): readonly MemberAnchor[] {
  return table.filter((entry) => entry.pgid === pgid && entry.pid !== pgid).map(({ pid, startedAt }) => ({ pid, startedAt }));
}

/**
 * True while one anchored member is alive under the same stamp and still in group `pgid`. No kernel hands out a pid in use
 * as a group id, so that member proves the number still names the group it was read from.
 */
export function groupAnchored(table: readonly ProcessEntry[], pgid: number, members: readonly MemberAnchor[]): boolean {
  return members.some((anchor) => table.some((entry) => entry.pid === anchor.pid && entry.startedAt === anchor.startedAt && entry.pgid === pgid));
}

/** Fields of `/proc/<pid>/stat` after the command name, which is the only field that can hold spaces. */
const LINUX_PGID_FIELD = 2;
const LINUX_STARTTIME_FIELD = 19;

export function readLinuxEntry(pid: number): ProcessEntry | null {
  let stat: string;
  try {
    // eslint-disable-next-line damocles/no-sync -- the sentinel, a launcher worker, or a host's process 'exit' handler or non-awaiting deactivate, none of which may wait
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    // A pid that vanished between the directory read and here is the answer, not a failure.
    return null;
  }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const pgid = Number(fields[LINUX_PGID_FIELD]);
  const startedAt = fields[LINUX_STARTTIME_FIELD];
  if (startedAt === undefined || !Number.isInteger(pgid)) return null;
  return { pid, pgid, startedAt };
}

export const linuxProbe: ProcessProbe = {
  startedAt: (pid: number): string | null => readLinuxEntry(pid)?.startedAt ?? null,
  list: (): readonly ProcessEntry[] => {
    let names: readonly string[];
    try {
      // eslint-disable-next-line damocles/no-sync -- the sentinel, a launcher worker, or a host's process 'exit' handler or non-awaiting deactivate, none of which may wait
      names = readdirSync('/proc');
    } catch (error) {
      // Every non-darwin POSIX platform lands here, and several have no /proc at all to read.
      process.stderr.write(`[process-table] /proc could not be read, so no group can be identified: ${String(error)}\n`);
      return [];
    }
    const entries: ProcessEntry[] = [];
    for (const name of names) {
      if (!/^[0-9]+$/.test(name)) continue;
      const entry = readLinuxEntry(Number(name));
      if (entry) entries.push(entry);
    }
    return entries;
  },
};

const PS = '/bin/ps';
const PS_LIST_ARGS = ['-A', '-o', 'pid=,pgid=,lstart='];
// bounds a ps that never answers, after which the read counts as failed
const PS_TIMEOUT_MS = 5_000;

/** `ps` exits non-zero when it matched no process, which is how a dead pid reports itself. */
function runPs(args: readonly string[]): string | null {
  try {
    // eslint-disable-next-line damocles/no-sync -- the sentinel, or a host's process 'exit' handler or non-awaiting deactivate, none of which may wait; a launcher worker uses listProcesses
    return execFileSync(PS, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PS_TIMEOUT_MS });
  } catch {
    return null;
  }
}

/** `lstart` is `%c`, so it holds spaces and is the last column. */
export function parseDarwinRow(row: string): ProcessEntry | null {
  const parts = row.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const pid = Number(parts[0]);
  const pgid = Number(parts[1]);
  if (!Number.isInteger(pid) || !Number.isInteger(pgid)) return null;
  return { pid, pgid, startedAt: parts.slice(2).join(' ') };
}

function parseDarwinTable(out: string): readonly ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const row of out.split('\n')) {
    const entry = parseDarwinRow(row);
    if (entry) entries.push(entry);
  }
  return entries;
}

export const darwinProbe: ProcessProbe = {
  startedAt: (pid: number): string | null => {
    const out = runPs(['-o', 'lstart=', '-p', String(pid)]);
    // `lstart` pads a single-digit day, so both stamps have to collapse runs of spaces or they never match.
    const stamp = out?.trim().split(/\s+/).join(' ');
    return stamp ? stamp : null;
  },
  list: (): readonly ProcessEntry[] => {
    const out = runPs(PS_LIST_ARGS);
    return out === null ? [] : parseDarwinTable(out);
  },
};

/** The whole table, blocking the calling thread; empty when the read failed. Only for a moment that cannot wait for a callback. */
export function listProcessesSync(): readonly ProcessEntry[] {
  return process.platform === 'darwin' ? darwinProbe.list() : linuxProbe.list();
}

/** The whole table without blocking the calling thread on `ps`; empty when the read failed. Linux reads /proc synchronously. */
export function listProcesses(): Promise<readonly ProcessEntry[]> {
  if (process.platform !== 'darwin') return Promise.resolve(linuxProbe.list());
  return new Promise((resolve) => {
    execFile(PS, PS_LIST_ARGS, { encoding: 'utf8', timeout: PS_TIMEOUT_MS }, (error, stdout) => resolve(error ? [] : parseDarwinTable(stdout)));
  });
}
