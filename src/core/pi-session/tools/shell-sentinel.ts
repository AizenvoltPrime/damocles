/**
 * The POSIX half of shell process cleanup, run as its own process, one per panel.
 *
 * EOF on the stdin the host holds is the only trigger of the sweep, and a `k` record acts once, as it
 * arrives, so nothing here may add a timer, an interval or a poll. This bundle must depend on nothing
 * outside the Node standard library, because it has to keep working with the extension host gone.
 */
import { darwinProbe, groupAnchored, groupMembers, linuxProbe, type MemberAnchor, type ProcessEntry, type ProcessProbe } from './process-table';

/** Signal one process group. The real wiring sends SIGKILL to the negated pgid. */
export type KillGroup = (pgid: number) => void;

/** Everything known about one registered group. */
export interface GroupAnchors {
  /** The leader's stamp read at registration, or null when no process held that pid by then. */
  readonly leaderStartedAt: string | null;
  /** The group's members at the moment its shell exited. Empty until that record arrives. */
  readonly members: readonly MemberAnchor[];
}

/**
 * Whether `pgid` still names the group that was registered: its leader alive under the stamp read at registration, or a
 * member anchored at the shell's exit alive under its stamp and still in the group. Neither kernel hands out a pid in use
 * as a process group id, so that member proves the number was never reissued; a member that left the group proves nothing.
 */
function identified(table: readonly ProcessEntry[], pgid: number, anchors: GroupAnchors): boolean {
  const leader = table.find((entry) => entry.pid === pgid);
  // A null stamp never equals a live one, so a group registered after its leader died fails here.
  return (leader !== undefined && leader.startedAt === anchors.leaderStartedAt) || groupAnchored(table, pgid, anchors.members);
}

/** Signal one group, reporting a failure on stderr; true when the signal went out. */
function killOrReport(pgid: number, killGroup: KillGroup): boolean {
  try {
    killGroup(pgid);
    return true;
  } catch (error) {
    process.stderr.write(`[sentinel] could not signal process group ${pgid}: ${String(error)}\n`);
    return false;
  }
}

/**
 * Decide which registered groups are still the groups that were registered, and signal those.
 *
 * A pid can be recycled between registration and here, and signalling a recycled group id would kill an
 * unrelated process of the user's, so every group is re-identified (`identified`) against a process the
 * sentinel saw itself. A group that matches nothing is left alone.
 */
export function sweep(
  groups: ReadonlyMap<number, GroupAnchors>,
  probe: ProcessProbe,
  killGroup: KillGroup,
): readonly number[] {
  const table = probe.list();
  const signalled: number[] = [];
  for (const [pgid, anchors] of groups) {
    // One group that cannot be signalled must not stop the groups after it in this loop.
    if (identified(table, pgid, anchors) && killOrReport(pgid, killGroup)) signalled.push(pgid);
  }
  return signalled;
}

/**
 * One record: `r<pgid>` to register a group, `x<pgid>` when its shell exited, `k<pgid>` to kill a registered group now if
 * it is still identified. Anything else is ignored.
 */
function applyRecord(line: string, groups: Map<number, GroupAnchors>, probe: ProcessProbe, killGroup: KillGroup): void {
  if (!/^[rxk][0-9]+$/.test(line)) return;
  const pgid = Number(line.slice(1));
  if (pgid <= 0) return;
  if (line.startsWith('r')) {
    // Read the stamp here rather than at sweep time, because the leader is alive now and may not be later.
    groups.set(pgid, { leaderStartedAt: probe.startedAt(pgid), members: [] });
    return;
  }
  const known = groups.get(pgid);
  if (known === undefined) return;
  if (line.startsWith('k')) {
    // The group stays registered, so the sweep at EOF still reaches what this kill missed.
    if (identified(probe.list(), pgid, known)) killOrReport(pgid, killGroup);
    return;
  }
  // Every process still in the group when its shell exits is ours, so this one read names them all; a failed read
  // answers an empty table and leaves nothing to identify the group by.
  const members = groupMembers(probe.list(), pgid);
  // With no anchor, the leader stamp is the only rule that could still fire and it can only match a stranger from
  // here, so the entry is dropped rather than carried to EOF.
  if (members.length === 0) {
    groups.delete(pgid);
    return;
  }
  // This record proves the leader is dead, so its stamp must never be consulted again.
  groups.set(pgid, { leaderStartedAt: null, members });
}

/** Run the sweep on a path that must not throw, reporting a probe failure on stderr instead. */
function sweepOrReport(
  groups: ReadonlyMap<number, GroupAnchors>,
  probe: ProcessProbe,
  killGroup: KillGroup,
): readonly number[] {
  try {
    return sweep(groups, probe, killGroup);
  } catch (error) {
    process.stderr.write(`[sentinel] the sweep failed: ${String(error)}\n`);
    return [];
  }
}

/**
 * Read records off `input` until EOF, then sweep once.
 *
 * A shell exiting is not an unregistration. A process the user backgrounded with `&` outlives the shell
 * call that started it, and panel close still has to reach it. A caller that passes `groups` keeps a
 * reference it can sweep from itself if this process dies before EOF arrives.
 */
export function runSentinel(
  input: NodeJS.ReadableStream,
  probe: ProcessProbe,
  killGroup: KillGroup,
  groups: Map<number, GroupAnchors> = new Map(),
): Promise<readonly number[]> {
  let pending = '';
  return new Promise((resolve) => {
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      pending += chunk;
      for (let cut = pending.indexOf('\n'); cut >= 0; cut = pending.indexOf('\n')) {
        applyRecord(pending.slice(0, cut), groups, probe, killGroup);
        pending = pending.slice(cut + 1);
      }
    });
    // A read error means the host end of the pipe is gone, which is the same news as EOF.
    input.on('error', () => resolve(sweepOrReport(groups, probe, killGroup)));
    input.on('end', () => resolve(sweepOrReport(groups, probe, killGroup)));
  });
}

export function killGroupWithSigkill(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (error) {
    // ESRCH means the last member exited between the check and here, so there is nothing left to kill.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function main(): Promise<void> {
  const probe = process.platform === 'darwin' ? darwinProbe : linuxProbe;
  const groups = new Map<number, GroupAnchors>();
  // Dying without sweeping is the one outcome this process must never have, so the last handler still tries.
  process.on('uncaughtException', (error) => {
    process.stderr.write(`[sentinel] sweeping after an unhandled failure: ${String(error)}\n`);
    sweepOrReport(groups, probe, killGroupWithSigkill);
    process.exit(1);
  });
  await runSentinel(process.stdin, probe, killGroupWithSigkill, groups);
  process.exit(0);
}

// Importing this module must attach nothing to stdin, so the real run starts only when it is the entry.
if (typeof require !== 'undefined' && require.main === module) void main();
