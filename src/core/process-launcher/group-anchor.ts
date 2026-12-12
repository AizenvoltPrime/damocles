// Signals a detached POSIX start's process group after its leader exited, only while that group id is provably still its own.
import { log } from '../logger';
import { groupAnchored, groupMembers, listProcessesSync, type MemberAnchor, type ProcessEntry } from '../pi-session/tools/process-table';
import type { LaunchedProcess } from './launcher';

/** Resolves an empty table when the read failed; never rejects. */
export type ListProcesses = () => Promise<readonly ProcessEntry[]>;
/** Answers an empty table when the read failed; never throws. */
export type ListProcessesSync = () => readonly ProcessEntry[];
export type SignalGroup = (pgid: number, signal: NodeJS.Signals) => void;

const signalGroup: SignalGroup = (pgid, signal) => process.kill(-pgid, signal);

/** Read at the leader's exit: who is still in its group, each pinned by its start stamp. */
export async function anchorGroup(list: ListProcesses, pgid: number): Promise<readonly MemberAnchor[]> {
  const table = await list();
  // the table holds this process whenever the read worked
  if (table.length === 0) log('[ProcessLauncher] could not read the process table at the exit of %d, so its group gets no signal after it', pgid);
  return groupMembers(table, pgid);
}

/** True when sent; ESRCH means the last member exited after the read. */
function send(pgid: number, signal: NodeJS.Signals, sendSignal: SignalGroup): boolean {
  try {
    sendSignal(pgid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') log('[ProcessLauncher] could not signal the process group %d: %O', pgid, err);
    return false;
  }
}

/** Sends `signal` to the group only while a member read at the exit is alive in it under the same stamp; true when sent. */
export async function signalAnchoredGroup(list: ListProcesses, pgid: number, anchors: Promise<readonly MemberAnchor[]>, signal: NodeJS.Signals, sendSignal: SignalGroup = signalGroup): Promise<boolean> {
  const members = await anchors;
  if (members.length === 0 || !groupAnchored(await list(), pgid, members)) return false;
  return send(pgid, signal, sendSignal);
}

/** A detached POSIX start's group as a host thread last heard of it; `anchors` stays undefined until the exit's read arrives. */
export interface TrackedGroup {
  readonly pgid: number;
  exited: boolean;
  anchors: readonly MemberAnchor[] | undefined;
}

/** Follows `child` from its start; a worker that died counts as an exit no read vouches for. */
export function trackGroup(child: LaunchedProcess, pgid: number): TrackedGroup {
  const group: TrackedGroup = { pgid, exited: false, anchors: undefined };
  const exited = (): void => {
    group.exited = true;
  };
  child.exited.then(exited, exited);
  child.exitAnchors.then((anchors) => {
    group.anchors = anchors;
  }, () => undefined);
  return group;
}

/**
 * The synchronous form of `signalAnchoredGroup`, for a process 'exit' handler or a deactivate that does not await. A group
 * whose leader has not exited is signalled without a read; the table is read once, only when a tracked leader has exited,
 * and such a group is signalled only while a member read at its exit is alive in it, never before that read arrived.
 */
export function signalGroupsSync(groups: Iterable<TrackedGroup>, signal: NodeJS.Signals, list: ListProcessesSync = listProcessesSync, sendSignal: SignalGroup = signalGroup): void {
  let table: readonly ProcessEntry[] | undefined;
  for (const group of groups) {
    if (!group.exited) {
      send(group.pgid, signal, sendSignal);
      continue;
    }
    if (group.anchors === undefined || group.anchors.length === 0) continue;
    table ??= list();
    if (groupAnchored(table, group.pgid, group.anchors)) send(group.pgid, signal, sendSignal);
  }
}
