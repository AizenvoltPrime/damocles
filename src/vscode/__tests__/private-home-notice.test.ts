import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as vscode from 'vscode';
import { installLogSink } from '../../core/logger';
import type { HomeEvidence, HomeFinding, PrivatizeOutcome, RepairOutcome } from '../../core/private-home';
import type { ExposedSecret } from '../../shared/exposed-secrets';
import { FRESH_START_KEY, PrivateHomeNotice, type PrivateHomeDeps } from '../private-home-notice';

const FOLDER = '/home/alexios/.damocles';
const WIN = 'C:\\Users\\alexios\\.damocles';
const QUARANTINE = '/home/alexios/.damocles-quarantine-20260714-143207';
const evidence: HomeEvidence = { folder: FOLDER, exposure: 'read', entry: FOLDER, access: 'read', whoKind: 'group', whoName: 'staff', acl: 0, sshKeys: 1 };
const read: HomeFinding = { kind: 'open', folder: FOLDER, exposure: 'read', evidence };
const write: HomeFinding = { kind: 'open', folder: FOLDER, exposure: 'write', evidence: { ...evidence, exposure: 'write', entry: `${FOLDER}/settings.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 } };
// what the check found, as a confirmed request keeps it across the reload
const BOB = { entry: `${FOLDER}/settings.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 } as const;
const REQUEST = { at: 1_000_000, evidence: BOB };
const KEY: ExposedSecret = { secret: 'sshKey', entry: 'ssh/id_ed25519' };
const EXPOSED: readonly ExposedSecret[] = [KEY, { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }, { secret: 'mcp', entry: 'mcp/oauth/a' }, { secret: 'mcp', entry: 'mcp/oauth/b' }];

type Shown = { readonly api: 'warning' | 'info' | 'error'; readonly message: string; readonly buttons: readonly string[]; readonly modal?: string };
let shown: Shown[];
// what the user presses on each notification in turn; undefined closes it (Escape, its X, or never)
let presses: Array<string | undefined>;
let lines: string[];
let channelShown: number;
let copied: MockInstance;
let ran: MockInstance;

/**
 * VS Code's three message calls: a modal is `{ modal: true, detail }` with items. Enter takes the button VS Code focuses, which in
 * its own dialog and in the system's is the first item that is no close affordance, wherever the close affordance stands (seen in
 * VS Code 1.150 on Windows with window.dialogStyle custom, by the focused button and Enter's answer, and native, by the message
 * box's defaultId).
 */
function answer(api: Shown['api'], args: readonly unknown[]): unknown {
  const [message, ...rest] = args as [string, ...unknown[]];
  const first = rest[0];
  const modal = typeof first === 'object' && first !== null && 'modal' in first ? String((first as { readonly detail?: unknown }).detail) : undefined;
  const items = (modal === undefined ? rest : rest.slice(1)) as Array<string | vscode.MessageItem>;
  const titleOf = (item: string | vscode.MessageItem): string => (typeof item === 'string' ? item : item.title);
  shown.push({ api, message, buttons: items.map(titleOf), ...(modal !== undefined ? { modal } : {}) });
  const pressed = presses.shift();
  if (pressed === undefined) return undefined;
  if (pressed === 'Enter') return items.find((item) => typeof item === 'string' || item.isCloseAffordance !== true);
  const item = items.find((candidate) => titleOf(candidate) === pressed);
  if (item === undefined) throw new Error(`no button ${pressed} among ${items.map(titleOf).join(', ')}`);
  return item;
}

beforeEach(() => {
  shown = [];
  presses = [];
  lines = [];
  channelShown = 0;
  installLogSink({ appendLine: (line) => lines.push(line.replace(/^\[[^\]]*\] /, '')), show: () => void channelShown++, dispose: () => undefined });
  vi.spyOn(vscode.window, 'showWarningMessage').mockImplementation(async (...args: unknown[]) => answer('warning', args) as never);
  vi.spyOn(vscode.window, 'showInformationMessage').mockImplementation(async (...args: unknown[]) => answer('info', args) as never);
  vi.spyOn(vscode.window, 'showErrorMessage').mockImplementation(async (...args: unknown[]) => answer('error', args) as never);
  copied = vi.spyOn(vscode.env.clipboard, 'writeText').mockResolvedValue(undefined);
  ran = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

function setupNotice(options: Partial<PrivateHomeDeps> & { values?: Map<string, unknown> } = {}) {
  const values = options.values ?? new Map<string, unknown>();
  const quarantine = vi.fn(options.quarantine ?? (async (): Promise<RepairOutcome> => ({ ok: true, quarantine: QUARANTINE, left: [] })));
  const notice = new PrivateHomeNotice({
    folder: FOLDER,
    platform: 'linux',
    check: async () => read,
    isRepaired: async () => false,
    privatize: async () => ({ ok: true, exposed: [] }),
    sshKeys: async () => ['id_ed25519'],
    now: () => 1_000_000,
    ...options,
    quarantine,
    state: {
      get: <T>(key: string, fallback?: T) => (values.has(key) ? values.get(key) : fallback) as T,
      update: async (key: string, value: unknown) => void (value === undefined ? values.delete(key) : values.set(key, value)),
    },
  });
  return { notice, values, quarantine };
}

const setup = setupNotice;

describe('the warning about a folder other accounts can read', () => {
  it('names the cause, and Not Now or closing it leaves it until the next reload', async () => {
    presses = ['Not Now'];
    await setup().notice.show(undefined);
    expect(shown).toEqual([{ api: 'warning', message: `Other accounts on this computer can read ${FOLDER}, where Damocles keeps sign-ins and keys. Cause: ${FOLDER} can be read by group staff.`, buttons: ['Make Private', 'Not Now'] }]);
    await setup({ check: async () => undefined }).notice.show(undefined);
    expect(shown).toHaveLength(1);
  });

  it('says what it deleted, and Show Details lists each with its next step, the key files by name', async () => {
    presses = ['Make Private', 'Show Details'];
    await setup({ privatize: async () => ({ ok: true, exposed: EXPOSED }) }).notice.show(undefined);
    expect(shown[1]).toEqual({
      api: 'info',
      message: `${FOLDER} is private now. Damocles deleted 3 sign-ins and keys other accounts could read; Show Details says what to do for each. The Damocles desktop app lists the hosts that still trust the deleted SSH keys and replaces the keys there when you next open it.`,
      buttons: ['Show Details'],
    });
    expect(channelShown).toBe(1);
    expect(lines).toEqual([
      'Deleted because other accounts could read them:',
      '- GitHub Copilot sign-in: Sign in to GitHub Copilot again and revoke the old sign-in there.',
      '- SSH key ~/.damocles/ssh/id_ed25519: The Damocles desktop app replaces it on the hosts that trust it when you next open it.',
      '- MCP authorizations: Authorize each MCP server again.',
    ]);
  });

  it('says nothing of the desktop app when no SSH key was deleted, counts one item alone, and has no button when none was', async () => {
    presses = ['Make Private', undefined, 'Make Private'];
    await setup({ privatize: async () => ({ ok: true, exposed: EXPOSED.slice(1, 2) }) }).notice.show(undefined);
    expect(shown[1]!.message).toBe(`${FOLDER} is private now. Damocles deleted 1 sign-in or key other accounts could read; Show Details says what to do about it.`);
    await setup().notice.show(undefined);
    expect(shown[3]).toEqual({ api: 'info', message: `${FOLDER} is private now. No sign-ins or keys were readable.`, buttons: [] });
  });

  it('gives the command when it failed, which Copy Command copies, and Try Again runs it again', async () => {
    const outcomes: PrivatizeOutcome[] = [{ ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' } }, { ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '1' } }];
    presses = ['Make Private', 'Try Again', 'Copy Command'];
    await setup({ privatize: async () => outcomes.shift()! }).notice.show(undefined);
    expect(shown.slice(1)).toEqual([
      { api: 'error', message: `Damocles could not make ${FOLDER} private: Operation not permitted. Run chmod 700 '${FOLDER}' in a terminal, then try again.`, buttons: ['Try Again', 'Copy Command'] },
      { api: 'error', message: `Damocles could not make ${FOLDER} private: its script exited with code 1. Run chmod 700 '${FOLDER}' in a terminal, then try again.`, buttons: ['Try Again', 'Copy Command'] },
    ]);
    expect(copied.mock.calls).toEqual([[`chmod 700 '${FOLDER}'`]]);
  });

  // icacls passes a folder's change on to a file inside with a second name elsewhere, so only Try Again's own pass closes it
  it('gives no command on Windows, naming what failed and that Try Again closes it', async () => {
    presses = ['Make Private'];
    await setup({ folder: WIN, platform: 'win32', check: async () => ({ ...read, folder: WIN }), privatize: async () => ({ ok: false, code: 'notMadePrivate', params: { folder: WIN, reason: `${WIN}\\ssh\\id_ed25519 still grants another account access` } }) }).notice.show(undefined);
    expect(shown[1]).toEqual({ api: 'error', message: `Damocles could not make ${WIN} private: ${WIN}\\ssh\\id_ed25519 still grants another account access. Try Again closes each entry of it that another account can reach.`, buttons: ['Try Again'] });
    expect(copied).not.toHaveBeenCalled();
  });

  it('says in words what a cause of the stage is, with what lifts it, and no command that cannot', async () => {
    const failed = async (params: { readonly reason: string; readonly cause?: string }): Promise<Shown> => {
      shown = [];
      presses = ['Make Private'];
      await setup({ privatize: async () => ({ ok: false, code: 'notMadePrivate', params: { folder: FOLDER, ...params } } as PrivatizeOutcome) }).notice.show(undefined);
      return shown[1]!;
    };
    const could = `Damocles could not make ${FOLDER} private: `;
    expect(await failed({ reason: 'find', cause: 'toolMissing' })).toEqual({ api: 'error', message: `${could}the program find is not installed. Install the findutils package, then try again.`, buttons: ['Try Again'] });
    expect(await failed({ reason: 'root', cause: 'notEntered' })).toEqual({ api: 'error', message: `${could}the folder belongs to root, and you cannot open it. Ask an administrator to make you its owner, then try again.`, buttons: ['Try Again'] });
    expect((await failed({ reason: '/home', cause: 'leadsToHome' })).message).toBe(`${could}the folder leads to /home, which holds your home folder. Make it a folder of its own, then try again.`);
    const command = `Run chmod 700 '${FOLDER}' in a terminal, then try again.`;
    expect(await failed({ reason: '', cause: 'stillOpen' })).toEqual({ api: 'error', message: `${could}the folder is still open to other accounts, as on a drive that keeps no permissions. ${command}`, buttons: ['Try Again', 'Copy Command'] });
    expect((await failed({ reason: '', cause: 'script' })).message).toBe(`${could}a step of its script failed; the Damocles output has the details. ${command}`);
    expect((await failed({ reason: ' ' })).message).toBe(`${could}the operating system gave no reason. ${command}`);
  });

  it('keeps what a failed run had deleted, and what it could not, one press away, and in the result of Try Again', async () => {
    const kept: readonly ExposedSecret[] = [{ secret: 'sshKey', entry: 'ssh/id_ed25519-h2' }];
    const outcomes: PrivatizeOutcome[] = [{ ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: '' }, exposed: [KEY], kept }, { ok: true, exposed: kept }];
    presses = ['Make Private', 'Try Again', 'Show Details'];
    await setup({ privatize: async () => outcomes.shift()! }).notice.show(undefined);
    expect(shown[1]!.buttons).toEqual(['Try Again', 'Copy Command', 'Show Details']);
    expect(lines.slice(0, 4)).toEqual([
      'Not deleted yet:',
      '- SSH key ~/.damocles/ssh/id_ed25519-h2: The Damocles desktop app lists the hosts that trust it once it is deleted.',
      'Deleted because other accounts could read them:',
      '- SSH key ~/.damocles/ssh/id_ed25519: The Damocles desktop app replaces it on the hosts that trust it when you next open it.',
    ]);
    expect(shown[2]!.message).toContain('Damocles deleted 2 sign-ins and keys other accounts could read');
    expect(channelShown).toBe(1);
  });

  it('says what a program kept open, and Try Again deletes it once that ended', async () => {
    const kept: readonly ExposedSecret[] = [{ secret: 'browserProfile', entry: 'browser-profile' }];
    const outcomes: PrivatizeOutcome[] = [{ ok: false, code: 'notDeleted', params: {}, exposed: [], kept }, { ok: true, exposed: kept }];
    presses = ['Make Private', 'Try Again', undefined];
    await setup({ privatize: async () => outcomes.shift()! }).notice.show(undefined);
    expect(shown[1]).toEqual({ api: 'error', message: `${FOLDER} is private now, but Damocles could not delete everything other accounts could read. Close the agent's browser and other programs that have it open, then try again.`, buttons: ['Try Again', 'Show Details'] });
    expect(lines[0]).toBe('Not deleted yet:');
    expect(shown[2]!.message).toContain('Damocles deleted 1 sign-in or key');
  });

  it('lists at most 60 of what it could not delete, sign-ins and API keys first, then how many more there are', async () => {
    const kept: readonly ExposedSecret[] = [
      ...Array.from({ length: 62 }, (_, index): ExposedSecret => ({ secret: 'browserProfile', entry: `browser-profiles/p${index}` })),
      { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
    ];
    presses = ['Make Private', 'Show Details'];
    await setup({ privatize: async () => ({ ok: false, code: 'notDeleted', params: {}, exposed: [], kept }) }).notice.show(undefined);
    expect(lines).toHaveLength(62);
    expect([lines[0], lines.at(-1)]).toEqual(['Not deleted yet:', '- and 4 more']);
    expect(lines[1]).toContain('GitHub Copilot sign-in');
    expect(lines[2]).toContain('Anthropic API key');
  });

  it('lists a config file others could read on its own, never as deleted, and never says then that nothing was readable', async () => {
    const config: ExposedSecret = { secret: 'configTokens', entry: 'pi/agent/models.json' };
    presses = ['Make Private', undefined, 'Make Private'];
    await setup({ privatize: async () => ({ ok: true, exposed: [config] }) }).notice.show(undefined);
    expect(shown[1]).toEqual({ api: 'info', message: `${FOLDER} is private now. Other accounts could read config files you may have typed tokens into; Show Details names them.`, buttons: ['Show Details'] });
    expect(lines).toEqual(['Config files other accounts could read:', '- ~/.damocles/pi/agent/models.json: If you typed tokens or keys into this file, revoke them where they were issued and put new ones in. Damocles kept the file.']);
    await setup({ privatize: async () => ({ ok: true, exposed: [KEY, config] }) }).notice.show(undefined);
    expect(shown[3]!.message).toMatch(/Damocles deleted 1 sign-in or key .* Other accounts could also read config files you may have typed tokens into; Show Details names them\./);
  });

  it('turns into the write warning once another account can change the folder', async () => {
    presses = ['Make Private', 'Not Now'];
    await setup({ privatize: async () => ({ ok: false, code: 'needsFullRepair', params: { ...evidence, exposure: 'write', access: 'change', whoKind: 'everyone', whoName: '' } }) }).notice.show(undefined);
    expect(shown[1]).toMatchObject({ api: 'warning', message: expect.stringContaining(`Another account on this computer can change files in ${FOLDER}`), buttons: ['Make Private and Start Fresh...', 'Not Now'] });
    expect(shown[1]!.message).toContain(`Cause: ${FOLDER} can be changed by every account.`);
  });
});

describe('the warning about a folder another account can change', () => {
  it('says what may have changed and why, and confirms in a modal that names what moves and starts over', async () => {
    presses = ['Make Private and Start Fresh...', undefined];
    const { notice, values } = setup({ check: async () => write });
    await notice.show(undefined);
    expect(shown[0]).toEqual({ api: 'warning', message: `Another account on this computer can change files in ${FOLDER}, so Damocles' settings, extensions and keys may have been changed. Cause: ${FOLDER}/settings.json can be changed by user bob (ACL).`, buttons: ['Make Private and Start Fresh...', 'Not Now'] });
    expect(shown[1]).toEqual({
      api: 'warning',
      message: `Make ${FOLDER} private and start fresh?`,
      buttons: ['Show Details', 'Stop and Start Fresh', 'Cancel'],
      modal: `Damocles restarts and running chats stop. This window reloads. ${FOLDER} moves to ${FOLDER}-quarantine-<time>, kept private for your review. Chats' git worktrees move too, with their unsaved work: Damocles reconnects them to their projects, and Show Details lists each afterwards. SSH keys, sign-ins, MCP authorizations, settings, chats and memories start over. Damocles' SSH keys move with it. The Damocles desktop app lists the hosts that still trust them and replaces the keys there when you next open it. Close other Damocles windows first.`,
    });
    // Escape: nothing changed, and nothing asks again until the next reload
    expect(shown).toHaveLength(2);
    expect(values.size).toBe(0);
    expect(ran).not.toHaveBeenCalled();
  });

  it('never starts fresh on Enter alone, and Cancel changes nothing', async () => {
    presses = ['Make Private and Start Fresh...', 'Enter', 'Make Private and Start Fresh...', 'Cancel'];
    const { notice, values, quarantine } = setup({ check: async () => write });
    await notice.show(undefined);
    // Enter took Show Details, which shows them and comes back to the warning
    expect(channelShown).toBe(1);
    expect(lines).toContain('- ~/.damocles/ssh/id_ed25519');
    expect(shown.map((each) => each.buttons[0])).toEqual(['Make Private and Start Fresh...', 'Show Details', 'Make Private and Start Fresh...', 'Show Details']);
    expect(values.size).toBe(0);
    expect(quarantine).not.toHaveBeenCalled();
    expect(ran).not.toHaveBeenCalled();
  });

  it('leaves the keys out of the question when the folder holds none', async () => {
    presses = ['Make Private and Start Fresh...', 'Cancel'];
    await setup({ check: async () => write, sshKeys: async () => [] }).notice.show(undefined);
    expect(shown[1]!.modal).not.toContain('SSH keys move with it');
  });

  it('says that a marked folder still needs its repair, and which other machines still ran Damocles when one did not finish', async () => {
    presses = ['Not Now', undefined];
    await setup({ check: async () => ({ kind: 'pending', folder: FOLDER, hosts: [] }) }).notice.show(undefined);
    await setup({ check: async () => ({ kind: 'pending', folder: FOLDER, hosts: ['build-02', 'build-03'] }) }).notice.show(undefined);
    expect(shown.map((each) => each.message)).toEqual([
      `A repair of ${FOLDER} is still needed. Make Private and Start Fresh does it.`,
      `A repair of ${FOLDER} is not finished: Damocles still ran from it on build-02, build-03. Stop Damocles there, then run it again here.`,
    ]);
  });

  it('reloads the window, whose next activation moves the folder before anything opens it, once', async () => {
    presses = ['Make Private and Start Fresh...', 'Stop and Start Fresh'];
    const values = new Map<string, unknown>();
    const before = setup({ check: async () => write, values });
    await before.notice.show(undefined);
    expect(values.get(FRESH_START_KEY)).toEqual({ at: 1_000_000, evidence: BOB });
    expect(ran.mock.calls).toEqual([['workbench.action.reloadWindow']]);
    expect(before.quarantine).not.toHaveBeenCalled();

    const quarantine = vi.fn(async (): Promise<RepairOutcome> => {
      expect(values.size).toBe(0);
      return { ok: true, quarantine: QUARANTINE, left: [] };
    });
    const after = setup({ values, quarantine, now: () => 1_010_000 });
    expect(await after.notice.runRequested()).toMatchObject({ ok: true });
    expect(await after.notice.runRequested()).toBeUndefined();
    expect(quarantine).toHaveBeenCalledTimes(1);
  });

  it('drops a request whose window never came back in time, and moves nothing another window has repaired', async () => {
    const stale = setup({ values: new Map([[FRESH_START_KEY, REQUEST]]), now: () => 1_000_000 + 6 * 60_000 });
    expect(await stale.notice.runRequested()).toBeUndefined();
    expect(stale.quarantine).not.toHaveBeenCalled();
    // found private by this window, or by the stage
    for (const options of [{ isRepaired: async () => true }, { quarantine: async (): Promise<RepairOutcome> => ({ ok: true, already: true, left: [] }) }]) {
      shown = [];
      const repaired = setup({ values: new Map([[FRESH_START_KEY, REQUEST]]), check: async () => undefined, ...options });
      const outcome = await repaired.notice.runRequested();
      if ('isRepaired' in options) expect(repaired.quarantine).not.toHaveBeenCalled();
      await repaired.notice.show(outcome);
      expect(shown).toEqual([{ api: 'info', message: `${FOLDER} is private already: another Damocles window repaired it.`, buttons: [] }]);
    }
  });

  it('goes on with the activation and starts nothing fresh when the request cannot be taken, which it logs', async () => {
    const { quarantine } = setup();
    const notice = new PrivateHomeNotice({ folder: FOLDER, quarantine, now: () => 1_000_000, state: { get: () => REQUEST as never, update: () => Promise.reject(new Error('the state database is locked')) } });
    await expect(notice.runRequested()).resolves.toBeUndefined();
    expect(quarantine).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('the state database is locked');
  });
});

describe('the result of a fresh start', () => {
  const setup = (options: Parameters<typeof setupNotice>[0] = {}) => setupNotice({ check: async () => undefined, ...options });

  it('is followed by the warning about a fresh folder that is not private, and by none where nothing moved', async () => {
    presses = [undefined, 'Not Now'];
    await setup({ check: async () => read }).notice.show({ ok: true, quarantine: QUARANTINE, left: [] });
    expect(shown.map(({ api, message }) => [api, message])).toEqual([['info', expect.stringMatching(/^Damocles started fresh\./)], ['warning', expect.stringMatching(/^Other accounts on this computer can read/)]]);
    await setup({ check: async () => ({ kind: 'pending', folder: FOLDER, hosts: [] }) }).notice.show({ ok: false, code: 'daemonRunning', params: {} });
    expect(shown.slice(2).map(({ api }) => api)).toEqual(['error']);
  });

  it('names the old folder, whose path Copy Path copies', async () => {
    presses = ['Copy Path'];
    await setup().notice.show({ ok: true, quarantine: QUARANTINE, left: [KEY] });
    expect(shown).toEqual([{ api: 'info', message: `Damocles started fresh. The old folder is in ${QUARANTINE}. The Damocles desktop app lists the hosts that still trust the moved SSH keys and replaces the keys there when you next open it.`, buttons: ['Copy Path', 'Show Details'] }]);
    expect(copied.mock.calls).toEqual([[QUARANTINE]]);
  });

  it('lists what to revoke, the cause and each worktree\'s new place behind Show Details', async () => {
    presses = ['Show Details'];
    await setup().notice.show({
      ok: true,
      quarantine: QUARANTINE,
      left: EXPOSED.slice(1, 2),
      evidence: { entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 0 },
      worktrees: [
        { from: 'a', to: `${QUARANTINE}/worktrees/app/a`, project: '/src/app', branch: 'feat/a', state: 'reconnected' },
        { from: 'b', to: `${QUARANTINE}/worktrees/app/b`, project: '/src/app', record: '/src/app/.git/worktrees/b', branch: 'feat/b', state: 'review', cause: 'changed' },
        { from: 'c', to: `${QUARANTINE}/worktrees/app/c`, state: 'review', cause: 'gone' },
      ],
      moreWorktrees: 1,
    });
    expect(channelShown).toBe(1);
    expect(shown[0]!.message).not.toContain('desktop app');
    expect(lines).toEqual([
      `The old folder, kept private for your review: ${QUARANTINE}`,
      `Cause: ${FOLDER}/hooks.json could be changed by user bob.`,
      'Revoke these sign-ins and keys left in the old folder:',
      '- GitHub Copilot sign-in: Revoke it in GitHub under Settings, Applications, then sign in again.',
      'Git worktrees that moved with the old folder:',
      'Another account could have changed their files: check them before you run, build or merge anything.',
      `- ${QUARANTINE}/worktrees/app/a (/src/app feat/a): Reconnected to its project, with its branch and unsaved work.`,
      expect.stringMatching(/^- .*\/b \(\/src\/app feat\/b\): Locked for review: its \.git file names another record\. .* names its own record:$/),
      `  rm -f '${QUARANTINE}/worktrees/app/b/.git' && printf 'gitdir: %s\\n' '/src/app/.git/worktrees/b' > '${QUARANTINE}/worktrees/app/b/.git' && git -C '/src/app' worktree repair '${QUARANTINE}/worktrees/app/b' && git -C '/src/app' worktree unlock '${QUARANTINE}/worktrees/app/b'`,
      expect.stringContaining('Damocles found no record of it in your projects: the project was deleted.'),
      expect.stringContaining('1 more moved too.'),
      expect.stringContaining('is in its new place'),
    ]);
  });

  it('lists the config files in the old folder on their own', async () => {
    presses = ['Show Details'];
    await setup().notice.show({ ok: true, quarantine: QUARANTINE, left: [EXPOSED[1]!, { secret: 'configTokens', entry: 'mcp.json' }] });
    expect(lines.slice(1)).toEqual([
      'Revoke these sign-ins and keys left in the old folder:',
      expect.stringContaining('GitHub Copilot sign-in'),
      'Config files in the old folder:',
      '- .damocles/mcp.json: If you typed tokens or keys into this file, revoke them where they were issued. It moved with the old folder, so set up what it held again with new ones.',
    ]);
  });

  it('names PowerShell for the command of a Windows worktree, and a terminal for another', async () => {
    presses = ['Show Details'];
    const review = (to: string, cause: 'changed' | 'ambiguous' | 'failed') => ({ from: 'a', to, project: '/src/app', record: '/src/app/.git/worktrees/b', state: 'review' as const, cause });
    await setup().notice.show({ ok: true, quarantine: QUARANTINE, left: [], worktrees: [review('C:\\q\\a', 'changed'), review('C:\\q\\b', 'ambiguous'), review('C:\\q\\c', 'failed'), review('/q/d', 'failed')] });
    expect(lines.filter((line) => line.includes('then run this in')).map((line) => /then run this in (PowerShell|a terminal)/.exec(line)?.[1])).toEqual(['PowerShell', 'PowerShell', 'PowerShell', 'a terminal']);
  });

  it('keeps the evidence and the warning about the permissions across the reloads of Try Again, whose stage finds only its own marker', async () => {
    const values = new Map<string, unknown>([[FRESH_START_KEY, REQUEST]]);
    presses = ['Try Again'];
    const first = setup({ values, quarantine: async () => ({ ok: false, code: 'daemonRunning', params: {}, heldOpen: true }) });
    await first.notice.show(await first.notice.runRequested());
    expect(values.get(FRESH_START_KEY)).toEqual({ ...REQUEST, heldOpen: true });
    const again = setup({ values, quarantine: async () => ({ ok: true, quarantine: QUARANTINE, left: [], evidence: { ...BOB, entry: `${FOLDER}/server/repair-pending`, whoName: 'alexios', acl: 0 } }) });
    await again.notice.show(await again.notice.runRequested());
    expect(shown[1]!.message).toContain('Another account may still change the old folder\'s permissions');
    expect(lines).toContain(`Cause: ${FOLDER}/settings.json could be changed by user bob (ACL).`);
  });

  it('says why it failed and that nothing moved, and Try Again reloads for another run without asking', async () => {
    presses = ['Try Again'];
    const { notice, values } = setup({ platform: 'win32' });
    await notice.show({ ok: false, code: 'quarantineFailed', params: { folder: FOLDER, quarantine: QUARANTINE, reason: 'Access is denied.' } });
    expect(shown).toEqual([{ api: 'error', message: 'Damocles could not start fresh: Access is denied. Nothing was moved. The folder is private now. An open terminal, editor or program in it stops the move: close them and other Damocles and VS Code windows, then try again.', buttons: ['Try Again', 'Show Log'] }]);
    expect(values.get(FRESH_START_KEY)).toEqual({ at: 1_000_000 });
    expect(ran.mock.calls).toEqual([['workbench.action.reloadWindow']]);
  });

  it('opens the log on Show Log, and names servers and machines that still run', async () => {
    presses = ['Show Log', undefined];
    await setup().notice.show({ ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } });
    expect(channelShown).toBe(1);
    expect(shown[0]!.message).toBe('Damocles could not start fresh: Damocles servers still run here (4121, 4188). Nothing was moved. Run kill -9 4121 4188 in a terminal, then try again. A process that stays needs a restart of the computer.');
    await setup().notice.show({ ok: false, code: 'otherMachines', params: { hosts: 'build-02 ?' } });
    expect(shown[1]!.message).toBe('Damocles could not start fresh: Damocles still runs from this folder on build-02, another machine. Nothing was moved. The folder is private now. Stop Damocles there, then try again.');
  });

  it('never says nothing moved once the folder did, and offers its new path instead of another run', async () => {
    presses = [undefined];
    await setup().notice.show({ ok: false, code: 'stageFailed', params: { code: 'killed' }, quarantine: QUARANTINE, left: [] });
    expect(shown).toEqual([{ api: 'error', message: `Damocles could not start fresh: it ended before its script did. The old folder had already moved to ${QUARANTINE}, so Damocles runs from a fresh one.`, buttons: ['Copy Path', 'Show Details'] }]);
  });

  // a handle another account opened before the repair stays on the old folder (Windows)
  it('says that another account may still change the old folder, in the message and behind Show Details, and never that it is private', async () => {
    const heldOpen = 'Another account may still change the old folder\'s permissions until it signs out or Windows restarts. Restart Windows, then check them before you use anything in that folder.';
    const move = { quarantine: QUARANTINE, left: [], heldOpen: true } as const;
    await setup({ platform: 'win32' }).notice.show({ ok: true, ...move, left: [KEY] });
    await setup({ platform: 'win32' }).notice.show({ ok: false, code: 'stageFailed', params: { code: 'killed' }, ...move });
    expect(shown).toEqual([
      { api: 'info', message: `Damocles started fresh. The old folder is in ${QUARANTINE}. ${heldOpen} The Damocles desktop app lists the hosts that still trust the moved SSH keys and replaces the keys there when you next open it.`, buttons: ['Copy Path', 'Show Details'] },
      { api: 'error', message: `Damocles could not start fresh: it ended before its script did. The old folder had already moved to ${QUARANTINE}, so Damocles runs from a fresh one. ${heldOpen}`, buttons: ['Copy Path', 'Show Details'] },
    ]);
    expect(lines.filter((line) => /old folder/i.test(line) && !line.startsWith('Revoke'))).toEqual(Array.from({ length: 2 }, () => [`The old folder, kept for your review: ${QUARANTINE}`, heldOpen]).flat());
  });

  it('says before the move that another account may still change the folder, in place of calling it private', async () => {
    await setup({ platform: 'win32' }).notice.show({ ok: false, code: 'daemonRunning', params: {}, heldOpen: true });
    expect(shown.map(({ message }) => message)).toEqual(['Damocles could not start fresh: a Damocles server started again meanwhile. Nothing was moved. Another account may still change the folder\'s permissions until it signs out or Windows restarts; then try again.']);
    expect(lines).toEqual([]);
  });

  it('is told though the repair could not run at all', async () => {
    const { notice } = setup({ values: new Map([[FRESH_START_KEY, REQUEST]]), quarantine: () => Promise.reject(new Error('spawn powershell.exe ENOENT')) });
    await notice.show(await notice.runRequested());
    expect(shown[0]!.message).toBe('Damocles could not start fresh: spawn powershell.exe ENOENT. Nothing was moved.');
  });

  it('words each failure of the stage itself, and what lifts a cause of its own', async () => {
    const failed = async (outcome: RepairOutcome): Promise<string> => {
      shown = [];
      await setup().notice.show(outcome);
      return shown[0]!.message;
    };
    expect(await failed({ ok: false, code: 'stageFailed', params: { code: 'runKey' } })).toBe('Damocles could not start fresh: its script could not read this computer\'s id. Nothing was moved.');
    expect(await failed({ ok: false, code: 'stageFailed', params: { code: 'userName' } })).toBe('Damocles could not start fresh: your account reported no user name. Nothing was moved.');
    expect(await failed({ ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: '/', cause: 'leadsToHome' } })).toBe('Damocles could not start fresh: the folder leads to /, which holds your home folder. Nothing was moved. Make it a folder of its own, then try again.');
  });
});
