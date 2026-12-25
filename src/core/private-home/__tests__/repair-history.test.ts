import { describe, expect, it } from 'vitest';
import { carryRepair, plannedMove, repairOutcome, toldSoFar } from '..';
import { damoclesSecretEntries } from '../../damocles-secrets';
import type { ExposedSecret } from '../../../shared/exposed-secrets';

const FOLDER = '/home/ci/.damocles';
const QUARANTINE = '/home/ci/.damocles-quarantine-20260714-143207';
const KEY: ExposedSecret = { secret: 'sshKey', entry: 'ssh/id_ed25519' };
const MCP: ExposedSecret = { secret: 'mcp', entry: 'mcp/oauth/a' };
const PROFILE: ExposedSecret = { secret: 'browserProfile', entry: 'browser-profile' };
const FILE: ExposedSecret = { secret: 'configTokens', entry: 'mcp.json' };
const EVIDENCE = { entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 } as const;
const worktree = { from: `${FOLDER}/worktrees/app/x1`, to: `${QUARANTINE}/worktrees/app/x1`, state: 'review', cause: 'failed' } as const;
const MOVE = { quarantine: QUARANTINE, left: [KEY], worktrees: [worktree], moreWorktrees: 2 };

describe('what the runs of one repair carry into the next result', () => {
  it('names each deleted entry once, whichever run deleted it, and never one that still stays', () => {
    const first = carryRepair({}, { ok: false, exposed: [KEY, FILE], kept: [PROFILE] });
    expect(first).toEqual({ exposed: [KEY, FILE], kept: [PROFILE] });
    // a run that said nothing of the kept entry leaves it kept
    const second = carryRepair(first, { ok: false, exposed: [FILE, MCP] });
    expect(second).toEqual({ exposed: [KEY, FILE, MCP], kept: [PROFILE] });
    expect(carryRepair(second, { ok: false, kept: [PROFILE] })).toEqual(second);
    expect(carryRepair(second, { ok: true, exposed: [PROFILE] })).toEqual({ exposed: [KEY, FILE, MCP, PROFILE] });
    // deleted once, then there again and kept
    expect(carryRepair({ exposed: [KEY] }, { ok: false, kept: [KEY] })).toEqual({ kept: [KEY] });
  });

  it('keeps the providers of a sign-in file it could not delete once a later run deleted it, which then names the file alone', () => {
    const file: ExposedSecret = { secret: 'piAuth', entry: 'pi/agent/auth.json' };
    const providers: ExposedSecret[] = [{ secret: 'signIn', entry: file.entry, provider: 'github-copilot' }, { secret: 'apiKey', entry: file.entry, provider: 'anthropic' }];
    expect(carryRepair({ exposed: [KEY], kept: providers }, { ok: true, exposed: [file, MCP] })).toEqual({ exposed: [KEY, ...providers, MCP] });
    // the file itself, kept beside them, stands for those past the stage's limit
    expect(carryRepair({ kept: [...providers, file] }, { ok: true, exposed: [file] })).toEqual({ exposed: [...providers, file] });
  });

  it('keeps the move of the run that moved the folder over a later one that found it fresh or missing, or moved the fresh one', () => {
    const moved = carryRepair({}, { ok: false, ...MOVE });
    expect(moved).toEqual(MOVE);
    expect(carryRepair(moved, { ok: true, left: [] })).toEqual(MOVE);
    const second = { ok: true, quarantine: `${QUARANTINE}-2`, left: [KEY, MCP], worktrees: [{ ...worktree, to: `${QUARANTINE}-2/worktrees/app/x1` }] };
    expect(carryRepair(moved, second)).toEqual({ ...MOVE, left: [KEY, MCP], worktrees: [worktree, ...second.worktrees] });
  });

  it('drops what stayed once the folder moved, whose own list names it', () => {
    expect(carryRepair({ exposed: [MCP], kept: [KEY] }, { ok: true, ...MOVE })).toEqual({ exposed: [MCP], ...MOVE });
    // the folder named for the rest of those in it
    expect(carryRepair({ kept: [MCP] }, { ok: true, ...MOVE, left: [{ secret: 'mcp', entry: 'mcp/oauth' }] })).not.toHaveProperty('exposed');
  });

  it('keeps naming what stayed and is not in the folder that moved, such as the sign-ins of a file emptied since, which others could still read', () => {
    const signIn: ExposedSecret = { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' };
    expect(carryRepair({ exposed: [MCP], kept: [KEY, signIn] }, { ok: true, ...MOVE })).toEqual({ exposed: [MCP, signIn], ...MOVE });
  });

  it('takes what a read repair that ran to its end says stays as all that does, though it named less of what is gone, and only such a run\'s word', () => {
    const [tokens, rest]: ExposedSecret[] = [{ secret: 'mcp', entry: 'mcp/oauth/b' }, { secret: 'mcp', entry: 'mcp/oauth' }];
    // the folder named for the rest of those in it
    const first = carryRepair({}, { ok: false, code: 'notDeleted', exposed: [], kept: [MCP, tokens!, rest!] });
    const second = carryRepair(first, { ok: false, code: 'notDeleted', exposed: [MCP], kept: [tokens!] });
    expect(second).toEqual({ exposed: [MCP], kept: [tokens] });
    expect(carryRepair(second, { ok: true, exposed: [] })).toEqual({ exposed: [MCP, tokens] });
    // a stage that was cut off, one that failed first and a write repair that moved nothing say nothing of the rest
    for (const run of [{ ok: false, code: 'stageFailed' }, { ok: false, code: 'notMadePrivate' }, { ok: true, left: [], already: true as const }]) expect(carryRepair(second, run)).toMatchObject({ exposed: [MCP], kept: [tokens] });
  });

  it('keeps the first real evidence, never the repair\'s own marker, which a rerun finds, and tells it beside the moved folder alone', () => {
    const marker = (entry: string) => ({ ...EVIDENCE, entry, whoName: 'ci' });
    const refused = carryRepair({ evidence: EVIDENCE }, { ok: false, heldOpen: true });
    expect(toldSoFar(refused)).toEqual({ heldOpen: true });
    const moved = carryRepair(refused, { ok: true, ...MOVE, evidence: marker(`${FOLDER}/server/repair-pending`) });
    expect(toldSoFar(moved)).toEqual({ ...MOVE, heldOpen: true, evidence: EVIDENCE });
    for (const entry of [`${FOLDER}/server/repair-pending`, 'C:\\Users\\ci\\.damocles\\server\\repair-pending']) expect(carryRepair({}, { ok: true, ...MOVE, evidence: marker(entry) })).toEqual(MOVE);
    expect(carryRepair({}, { ok: true, ...MOVE, evidence: EVIDENCE }).evidence).toEqual(EVIDENCE);
  });

  describe('of a run cut off right before it said that the folder moved', () => {
    const lines = [
      '{"kind":"step","step":"stop"}', '{"kind":"step","step":"private"}', '{"kind":"step","step":"quarantine"}', JSON.stringify({ kind: 'quarantine', path: QUARANTINE }),
      JSON.stringify({ kind: 'evidence', evidence: EVIDENCE }), JSON.stringify({ kind: 'left', ...KEY }),
    ];

    it('take the planned move once a later run finds the folder fresh or missing, and forget it once one moves the folder itself', () => {
      const cut = repairOutcome(lines, null, 'posix');
      expect(cut.quarantine).toBeUndefined();
      const planned = plannedMove(lines, 'posix', damoclesSecretEntries())!;
      expect(planned).toEqual({ quarantine: QUARANTINE, left: [KEY], evidence: EVIDENCE });
      const history = carryRepair({}, { ...cut, planned });
      // nothing tells of a move no one saw
      expect(toldSoFar(history)).toEqual({});
      const running = carryRepair(history, { ok: false });
      expect(toldSoFar(running)).toEqual({});
      expect(toldSoFar(carryRepair(running, { ok: true, left: [] }))).toEqual({ quarantine: QUARANTINE, left: [KEY], evidence: EVIDENCE });
      expect(toldSoFar(carryRepair(history, { ok: true, quarantine: `${QUARANTINE}-2`, left: [] }))).toEqual({ quarantine: `${QUARANTINE}-2`, left: [], evidence: EVIDENCE });
    });

    it('have none before the stage named the new place, nor after a failure of its own', () => {
      expect(plannedMove(lines.slice(0, 3), 'posix', damoclesSecretEntries())).toBeUndefined();
      expect(plannedMove([...lines, '{"kind":"fail","code":"daemonRunning","params":{}}'], 'posix', damoclesSecretEntries())).toBeUndefined();
    });
  });
});
