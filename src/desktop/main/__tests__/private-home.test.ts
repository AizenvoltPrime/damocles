import { describe, expect, it, vi } from 'vitest';
import type { HomeEvidence, HomeFinding, LocalRepairOutcome, PrivatizeOutcome, RepairOutcome } from '../../../core/private-home';
import { leaveFolder, PrivateHome, type PrivateHomeDeps } from '../private-home';

const FOLDER = '/home/alexios/.damocles';
const QUARANTINE = '/home/alexios/.damocles-quarantine-20260714-143207';
const evidence: HomeEvidence = { folder: FOLDER, exposure: 'read', entry: FOLDER, access: 'read', whoKind: 'group', whoName: 'staff', acl: 0, sshKeys: 1 };
const shownEvidence = { entry: FOLDER, access: 'read', whoKind: 'group', whoName: 'staff', acl: 0 };
const writeEvidence: HomeEvidence = { ...evidence, exposure: 'write', entry: `${FOLDER}/settings.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 };
const read: HomeFinding = { kind: 'open', folder: FOLDER, exposure: 'read', evidence };
const write: HomeFinding = { kind: 'open', folder: FOLDER, exposure: 'write', evidence: writeEvidence };
const moved = { quarantine: QUARANTINE, left: [{ secret: 'sshKey' as const, entry: 'ssh/id_ed25519' }] };
// what the launch check found stands beside the moved folder in every result
const cause = { evidence: { entry: `${FOLDER}/settings.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 } } as const;
const freshOpen = { code: 'freshOpen', params: {} } as const;

describe('an app started inside the folder', () => {
  it('works beside it, so the folder can move, and one started anywhere else stays where it is', () => {
    const started = (cwd: string | Error, platform: NodeJS.Platform, folder: string) => {
      const chdir = vi.fn();
      leaveFolder(folder, { platform, chdir, cwd: () => {
        if (cwd instanceof Error) throw cwd;
        return cwd;
      } });
      return chdir.mock.calls;
    };
    const windows = 'C:\\Users\\ada\\.damocles';
    expect(started(`${windows}\\worktrees\\one`, 'win32', windows)).toEqual([['C:\\Users\\ada']]);
    expect(started(windows.toUpperCase(), 'win32', windows)).toEqual([['C:\\Users\\ada']]);
    expect(started(`${windows}-quarantine-1`, 'win32', windows)).toEqual([]);
    expect(started(`${FOLDER}/worktrees/one`, 'linux', FOLDER)).toEqual([['/home/alexios']]);
    expect(started('/srv/app', 'linux', FOLDER)).toEqual([]);
    // the working folder was deleted
    expect(started(new Error('ENOENT: uv_cwd'), 'linux', FOLDER)).toEqual([]);
  });
});

/** The controller over fakes that record, in order, what it asks for and what it publishes. */
function setup(options: { found?: HomeFinding; repaired?: boolean | (() => boolean | Promise<boolean>); privatize?: () => Promise<PrivatizeOutcome>; quarantine?: () => Promise<LocalRepairOutcome>; confirmed?: boolean; release?: () => Promise<void>; startCore?: () => Promise<void>; stopCore?: () => Promise<void>; quitting?: boolean } = {}) {
  const events: string[] = [];
  const logged: string[] = [];
  // the folder needs no repair once this one moved it
  let fresh = false;
  const questions: Parameters<PrivateHomeDeps['confirm']>[0][] = [];
  const home = new PrivateHome({
    folder: FOLDER,
    check: async () => options.found,
    isRepaired: async () => (typeof options.repaired === 'function' ? options.repaired() : options.repaired ?? fresh),
    privatize: options.privatize ?? (async () => ({ ok: true, exposed: [] })),
    quarantine: async () => {
      events.push('quarantine');
      const outcome = await (options.quarantine ?? (async (): Promise<RepairOutcome> => ({ ok: true, ...moved })))();
      fresh = outcome.ok || outcome.quarantine !== undefined;
      return outcome;
    },
    sshKeys: async () => 2,
    terminals: () => 1,
    confirm: async (question) => {
      questions.push(question);
      return options.confirmed ?? true;
    },
    withoutCore: async (work) => {
      if (options.quitting) return false;
      await options.stopCore?.();
      events.push('core stopped');
      await work();
      events.push('core starts');
      await options.startCore?.();
      return true;
    },
    release: async () => {
      events.push('released');
      await options.release?.();
      return async (fresh) => void events.push(fresh ? 'reads the fresh folder' : 'reads the folder again');
    },
    checkKeyFiles: async () => void events.push('key files checked'),
    changed: () => void events.push(home.state()?.phase ?? 'none'),
    log: (line) => void logged.push(line),
  });
  return { home, events, questions, logged };
}

describe('this computer\'s private folder banner in main', () => {
  it('publishes what the launch check found, and nothing for a private folder but a log line', async () => {
    const open = setup({ found: read });
    await open.home.check();
    expect(open.home.state()).toEqual({ folder: FOLDER, phase: 'read', evidence: shownEvidence });
    expect(open.logged).toEqual([]);
    const pending = setup({ found: { kind: 'pending', folder: FOLDER, hosts: ['build-02'] } });
    await pending.home.check();
    expect(pending.home.state()).toEqual({ folder: FOLDER, phase: 'pending', hosts: ['build-02'] });
    const fine = setup();
    await fine.home.check();
    expect(fine.home.state()).toBeUndefined();
    expect(fine.events).toEqual([]);
    expect(fine.logged).toEqual([`[home] ${FOLDER} needs no repair`]);
  });

  it('hides a found folder on Not now, for this run, and never brings it back by itself', async () => {
    const { home } = setup({ found: read });
    await home.check();
    await home.act('dismiss');
    expect(home.state()).toBeUndefined();
    await home.check();
    expect(home.state()).toBeUndefined();
  });

  describe('Make private', () => {
    it('runs without stopping Damocles Core, then marks the hosts of the deleted keys before it shows the result', async () => {
      const exposed = [{ secret: 'sshKey' as const, entry: 'ssh/id_ed25519' }];
      const { home, events } = setup({ found: read, privatize: async () => ({ ok: true, exposed }) });
      await home.check();
      await home.act('makePrivate');
      expect(events).toEqual(['read', 'readRunning', 'key files checked', 'readDone']);
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readDone', exposed });
      await home.act('dismiss');
      expect(home.state()).toBeUndefined();
    });

    it('turns into the write notice once another account can change the folder, which nothing repaired yet', async () => {
      const { home, questions } = setup({ found: read, privatize: async () => ({ ok: false, code: 'needsFullRepair', params: { ...writeEvidence, exposure: 'write' } }) });
      await home.check();
      await home.act('makePrivate');
      expect(home.state()).toMatchObject({ phase: 'write', evidence: { entry: `${FOLDER}/settings.json`, whoName: 'bob' } });
      await home.act('startFresh');
      expect(questions).toHaveLength(1);
    });

    it('fails with the stage\'s reason and what it had deleted, which the result of Try again still names', async () => {
      const exposed = [{ secret: 'mcp' as const, entry: 'mcp/oauth/a' }];
      const outcomes: PrivatizeOutcome[] = [{ ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' }, exposed }, { ok: true, exposed: [] }];
      const { home, events } = setup({ found: read, privatize: async () => outcomes.shift()! });
      await home.check();
      await home.act('makePrivate');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readFailed', failure: { code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' } }, exposed });
      expect(events).toContain('key files checked');
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readDone', exposed });
    });

    it('names what it could not delete on every failure, until Try again deletes it, beside what it did delete', async () => {
      const key = { secret: 'sshKey' as const, entry: 'ssh/id_ed25519' };
      const kept = [{ secret: 'browserProfile' as const, entry: 'browser-profile' }];
      const notMade = { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'no' } } as const;
      const outcomes: Array<PrivatizeOutcome | Error> = [{ ok: false, code: 'notDeleted', params: {}, exposed: [key], kept }, { ...notMade, kept }, new Error('spawn powershell.exe ENOENT'), { ok: true, exposed: kept }];
      const { home } = setup({ found: read, privatize: async () => {
        const outcome = outcomes.shift()!;
        if (outcome instanceof Error) throw outcome;
        return outcome;
      } });
      await home.check();
      await home.act('makePrivate');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readFailed', failure: { code: 'notDeleted', params: {} }, exposed: [key], kept });
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readFailed', failure: { code: 'notMadePrivate', params: notMade.params }, exposed: [key], kept });
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readFailed', failure: { code: 'threw', params: { reason: 'spawn powershell.exe ENOENT' } }, exposed: [key], kept });
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'readDone', exposed: [key, ...kept] });
    });

    it('still names what it deleted once another account could change the folder and it started fresh', async () => {
      const exposed = [{ secret: 'mcp' as const, entry: 'mcp/oauth/a' }];
      const outcomes: PrivatizeOutcome[] = [{ ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'no' }, exposed }, { ok: false, code: 'needsFullRepair', params: { ...writeEvidence, exposure: 'write' } }];
      const { home } = setup({ found: read, privatize: async () => outcomes.shift()! });
      await home.check();
      await home.act('makePrivate');
      await home.act('tryAgain');
      await home.act('startFresh');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeDone', exposed, ...moved, ...cause });
    });
  });

  describe('Make private and start fresh', () => {
    it('asks first, naming the keys and the terminals in the folder, and changes nothing on Cancel', async () => {
      const { home, events, questions } = setup({ found: write, confirmed: false });
      await home.check();
      await home.act('startFresh');
      expect(questions).toEqual([{ folder: FOLDER, sshKeys: 2, terminals: 1 }]);
      expect(events).toEqual(['write']);
      expect(home.state()?.phase).toBe('write');
    });

    it('stops Damocles Core, lets go of the folder, moves it, reads the fresh one and starts Core again, in that order', async () => {
      const { home, events } = setup({ found: write });
      await home.check();
      await home.act('startFresh');
      expect(events).toEqual(['write', 'writeRunning', 'core stopped', 'released', 'quarantine', 'reads the fresh folder', 'core starts', 'key files checked', 'writeDone']);
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeDone', ...moved, ...cause });
    });

    it('takes up the fresh folder too when the stage found none to move, or one another app had repaired', async () => {
      for (const [outcome, phase] of [[{ ok: true, left: [] }, 'writeDone'], [{ ok: true, left: [], already: true }, 'repaired']] as const) {
        const { home, events } = setup({ found: write, quarantine: async () => outcome });
        await home.check();
        await home.act('startFresh');
        expect(events).toContain('reads the fresh folder');
        expect(home.state()).toEqual({ folder: FOLDER, phase });
      }
    });

    it('starts Damocles Core again whichever step fails, and says whether the folder moved', async () => {
      const failures: ReadonlyArray<readonly [Parameters<typeof setup>[0], unknown]> = [
        [{ quarantine: async () => ({ ok: false, code: 'quarantineFailed', params: { folder: FOLDER, quarantine: QUARANTINE, reason: 'Access is denied.' } }) }, { failure: { code: 'quarantineFailed' } }],
        [{ quarantine: () => Promise.reject(new Error('the launcher died')) }, { failure: { code: 'threw', params: { reason: 'the launcher died' } } }],
        [{ release: () => Promise.reject(new Error('a terminal did not end')) }, { failure: { code: 'threw', params: { reason: 'a terminal did not end' } } }],
        [{ quarantine: async () => ({ ok: false, code: 'stageFailed', params: { code: 'killed' }, ...moved }) }, { failure: { code: 'stageFailed' }, quarantine: QUARANTINE }],
      ];
      for (const [options, state] of failures) {
        const { home, events } = setup({ found: write, ...options });
        await home.check();
        await home.act('startFresh');
        expect(events).toContain('core starts');
        expect(home.state()).toMatchObject({ phase: 'writeFailed', ...(state as object) });
        expect('quarantine' in home.state()!, JSON.stringify(state)).toBe('quarantine' in (state as object));
      }
    });

    it('shows the result though the new Damocles Core did not start, which the crash path starts again', async () => {
      const { home } = setup({ found: write, startCore: () => Promise.reject(new Error('Damocles Core stopped before it was ready')) });
      await home.check();
      await home.act('startFresh');
      expect(home.state()?.phase).toBe('writeDone');
    });

    it('runs again on Try again without asking', async () => {
      const outcomes: RepairOutcome[] = [{ ok: false, code: 'daemonRunning', params: {} }, { ok: true, ...moved }];
      const { home, questions } = setup({ found: { kind: 'pending', folder: FOLDER, hosts: [] }, quarantine: async () => outcomes.shift()! });
      await home.check();
      await home.act('startFresh');
      expect(home.state()?.phase).toBe('writeFailed');
      await home.act('tryAgain');
      expect(home.state()?.phase).toBe('writeDone');
      expect(questions).toHaveLength(1);
    });

    it('moves nothing and stops nothing once another app has repaired the folder', async () => {
      const { home, events } = setup({ found: write, repaired: true });
      await home.check();
      await home.act('startFresh');
      expect(events).toEqual(['write', 'writeRunning', 'key files checked', 'repaired']);
    });

    it('leaves the fresh folder of another app that finished its repair while Core drained', async () => {
      const answers = [false, true];
      const { home, events } = setup({ found: write, repaired: () => answers.shift() ?? true });
      await home.check();
      await home.act('startFresh');
      expect(events).toEqual(['write', 'writeRunning', 'core stopped', 'released', 'reads the fresh folder', 'core starts', 'key files checked', 'repaired']);
    });

    it('never says the fresh folder is private while it is not, and Try again looks again instead of moving it aside, showing that it looks', async () => {
      for (const outcome of [{ ok: true, ...moved }, { ok: true, left: [] }] as const) {
        let open = true;
        const { home, events } = setup({ found: write, repaired: () => !open, quarantine: async () => outcome });
        await home.check();
        await home.act('startFresh');
        const told = 'quarantine' in outcome ? { ...moved, ...cause } : {};
        const failed = { folder: FOLDER, phase: 'writeFailed', failure: freshOpen, ...told };
        expect(home.state()).toEqual(failed);
        events.length = 0;
        await home.act('tryAgain');
        expect(home.state()).toEqual(failed);
        open = false;
        await home.act('tryAgain');
        expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeDone', ...told });
        expect(events).toEqual(['checking', 'writeFailed', 'checking', 'writeDone']);
      }
    });

    it('only looks at the fresh folder on Try again once the folder moved, whatever failed after it, keeping the move', async () => {
      const outcome: RepairOutcome = { ok: false, code: 'stageFailed', params: { code: 'killed' }, ...moved };
      const { home, events } = setup({ found: write, quarantine: async () => outcome });
      await home.check();
      await home.act('startFresh');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeFailed', failure: { code: 'stageFailed', params: { code: 'killed' } }, ...moved, ...cause });
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeDone', ...moved, ...cause });
      expect(events.filter((event) => event === 'quarantine')).toHaveLength(1);
    });

    it('leaves the notice closed when Not now comes while the fresh folder is looked at', async () => {
      let looked: ((repaired: boolean) => void) | undefined;
      const { home, events } = setup({ found: write, repaired: () => (events.includes('checking') ? new Promise<boolean>((resolve) => (looked = resolve)) : false) });
      await home.check();
      await home.act('startFresh');
      const checking = home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'checking' });
      await vi.waitFor(() => expect(looked).toBeDefined());
      await home.act('dismiss');
      looked!(true);
      await checking;
      expect(home.state()).toBeUndefined();
      expect(events.slice(-2)).toEqual(['checking', 'none']);
    });

    it('names the move a lost stage had planned once Try again finds the folder fresh', async () => {
      let lost = false;
      const { home } = setup({ found: write, repaired: () => lost, quarantine: async () => {
        lost = true;
        return { ok: false, code: 'stageFailed', params: { code: 'killed' }, planned: moved };
      } });
      await home.check();
      await home.act('startFresh');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeFailed', failure: { code: 'stageFailed', params: { code: 'killed' } } });
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeDone', ...moved, ...cause });
    });

    it('carries that another account may still change the permissions: with the move, through a fresh folder that is open, and before the move', async () => {
      const held = { ...moved, heldOpen: true as const };
      const states: ReadonlyArray<readonly [RepairOutcome, object]> = [
        [{ ok: true, ...held }, { phase: 'writeDone', ...held, ...cause }],
        [{ ok: false, code: 'deleteFailed', params: { quarantine: QUARANTINE, installFolder: 'D:\\dam' }, ...held }, { phase: 'writeFailed', failure: { code: 'deleteFailed', params: { quarantine: QUARANTINE, installFolder: 'D:\\dam' } }, ...held, ...cause }],
        [{ ok: false, code: 'daemonRunning', params: {}, heldOpen: true }, { phase: 'writeFailed', failure: { code: 'daemonRunning', params: {} }, heldOpen: true }],
      ];
      for (const [outcome, state] of states) {
        const { home } = setup({ found: write, quarantine: async () => outcome });
        await home.check();
        await home.act('startFresh');
        expect(home.state()).toEqual({ folder: FOLDER, ...state });
      }
      let open = true;
      const { home } = setup({ found: write, repaired: () => !open, quarantine: async () => ({ ok: true, ...held }) });
      await home.check();
      await home.act('startFresh');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeFailed', failure: freshOpen, ...held, ...cause });
      open = false;
      await home.act('tryAgain');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeDone', ...held, ...cause });
    });

    it('says why when Damocles Core could not be stopped for it, and that nothing moved', async () => {
      const { home, events } = setup({ found: write, stopCore: () => Promise.reject(new Error('the tab states could not be kept')) });
      await home.check();
      await home.act('startFresh');
      expect(home.state()).toEqual({ folder: FOLDER, phase: 'writeFailed', failure: { code: 'threw', params: { reason: 'the tab states could not be kept' } } });
      expect(events).not.toContain('quarantine');
    });

    it('leaves the notice as it was when the app quits before the repair', async () => {
      const { home, events } = setup({ found: write, quitting: true });
      await home.check();
      await home.act('startFresh');
      expect(events).toEqual(['write', 'writeRunning', 'write']);
    });
  });

  it('refuses an action its state does not offer, a second click of a running one included', async () => {
    let finish!: (outcome: PrivatizeOutcome) => void;
    const privatize = vi.fn(() => new Promise<PrivatizeOutcome>((resolve) => (finish = resolve)));
    const { home } = setup({ found: read, privatize });
    await expect(home.act('makePrivate')).rejects.toThrow('not offered');
    await home.check();
    await expect(home.act('startFresh')).rejects.toThrow('not offered');
    await expect(home.act('tryAgain')).rejects.toThrow('not offered');
    const running = home.act('makePrivate');
    for (const action of ['makePrivate', 'tryAgain', 'dismiss'] as const) await expect(home.act(action), action).rejects.toThrow('not offered');
    await vi.waitFor(() => expect(privatize).toHaveBeenCalledTimes(1));
    finish({ ok: true, exposed: [] });
    await running;
  });

  it('asks once when the button is clicked twice', async () => {
    let answer!: (confirmed: boolean) => void;
    const { home, questions } = setup({ found: write });
    await home.check();
    const deps = (home as unknown as { deps: { confirm: PrivateHomeDeps['confirm'] } }).deps;
    deps.confirm = (question) => {
      questions.push(question);
      return new Promise((resolve) => (answer = resolve));
    };
    const first = home.act('startFresh');
    await home.act('startFresh');
    await vi.waitFor(() => expect(questions).toHaveLength(1));
    answer(false);
    await first;
    expect(home.state()?.phase).toBe('write');
  });
});
