import { describe, expect, it, vi } from 'vitest';
import type { ProcessEntry } from '../../pi-session/tools/process-table';
import { anchorGroup, signalAnchoredGroup, type ListProcesses } from '../group-anchor';

vi.mock('../../logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logger')>()),
  log: vi.fn(),
}));

const LEADER = 600;
const row = (pid: number, pgid: number, startedAt: string): ProcessEntry => ({ pid, pgid, startedAt });
// the launcher's own process, present in every table a working read returns
const SELF = row(1, 1, 'self');

/** A probe that answers the exit's read with `atExit` and every later read with `later`. */
function probe(atExit: readonly ProcessEntry[], later: readonly ProcessEntry[]): ListProcesses {
  let reads = 0;
  return async () => (reads++ === 0 ? atExit : later);
}

async function signalAtClose(atExit: readonly ProcessEntry[], later: readonly ProcessEntry[]): Promise<{ sent: boolean; send: ReturnType<typeof vi.fn> }> {
  const list = probe(atExit, later);
  const send = vi.fn();
  const sent = await signalAnchoredGroup(list, LEADER, anchorGroup(list, LEADER), 'SIGTERM', send);
  return { sent, send };
}

describe('signalling a detached group after its leader exited', () => {
  it('signals the group while a member read at the exit still runs in it', async () => {
    const { sent, send } = await signalAtClose([SELF, row(601, LEADER, 'a')], [SELF, row(601, LEADER, 'a')]);
    expect(sent).toBe(true);
    expect(send).toHaveBeenCalledWith(LEADER, 'SIGTERM');
  });

  it('sends nothing when the group was empty at the exit, as when the only survivor left in a session of its own', async () => {
    const { sent, send } = await signalAtClose([SELF, row(601, 601, 'a')], [SELF, row(601, 601, 'a'), row(LEADER, LEADER, 'new')]);
    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing once every member read at the exit has exited', async () => {
    const { sent, send } = await signalAtClose([SELF, row(601, LEADER, 'a')], [SELF]);
    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing to a stranger that reuses the group id and a member\'s pid', async () => {
    const { sent, send } = await signalAtClose([SELF, row(601, LEADER, 'a')], [SELF, row(LEADER, LEADER, 'new'), row(601, LEADER, 'b')]);
    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing when the member read at the exit left the group since', async () => {
    const { sent, send } = await signalAtClose([SELF, row(601, LEADER, 'a')], [SELF, row(601, 601, 'a')]);
    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('never anchors a process that holds the leader\'s pid at the exit', async () => {
    const { sent, send } = await signalAtClose([SELF, row(LEADER, LEADER, 'new')], [SELF, row(LEADER, LEADER, 'new')]);
    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing when the exit\'s read failed', async () => {
    const { sent, send } = await signalAtClose([], [SELF, row(601, LEADER, 'a')]);
    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('reports the group gone rather than failing when it emptied after the read', async () => {
    const list = probe([SELF, row(601, LEADER, 'a')], [SELF, row(601, LEADER, 'a')]);
    const send = vi.fn(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    await expect(signalAnchoredGroup(list, LEADER, anchorGroup(list, LEADER), 'SIGKILL', send)).resolves.toBe(false);
    expect(send).toHaveBeenCalledWith(LEADER, 'SIGKILL');
  });
});
