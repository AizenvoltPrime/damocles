// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import App from '../App.vue';
import PrivateHomeBanner from '../components/PrivateHomeBanner.vue';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { shellI18n } from '../i18n';
import el from '../locales/el.json' with { type: 'json' };
import extension from '../../../../l10n/bundle.l10n.el.json' with { type: 'json' };
import type { ShellHost, ShellPrivateHome, ShellState } from '../../preload/shell-channels';
import type { ExposedSecret } from '../../../shared/exposed-secrets';
import { FakeResizeObserver, STATE, fakeOverlayApi, fakeShellApi, type FakeOverlayApi } from './fakes';
import { installVisibilityObserver } from '../../../webview/__tests__/visibility-observer';

const FOLDER = '/home/alexios/.damocles';
const WIN = 'C:\\Users\\alexios\\.damocles';
const QUARANTINE = '/home/alexios/.damocles-quarantine-20260714-143207';
const HOSTS = ['build-01', 'build-02', 'gpu-01', 'mac-mini'].map((name, index) => ({ hostId: `h${index + 1}`, name }));
const EXPOSED: readonly ExposedSecret[] = [
  { secret: 'sshKey', entry: 'ssh/id_ed25519' },
  { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
  { secret: 'mcp', entry: 'mcp/oauth/a' },
  { secret: 'mcp', entry: 'mcp/oauth/b' },
  { secret: 'browserProfile', entry: 'browser-profile' },
];
const evidence = { entry: FOLDER, access: 'read', whoKind: 'group', whoName: 'staff', acl: 0 } as const;

const mounted: VueWrapper[] = [];
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  installVisibilityObserver();
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function banner(state: ShellPrivateHome, options: { platform?: ShellState['platform']; hosts?: readonly Pick<ShellHost, 'hostId' | 'name'>[] } = {}): VueWrapper {
  const wrapper = mount(PrivateHomeBanner, { props: { state, platform: options.platform ?? 'linux', hosts: options.hosts ?? [] }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}
const root = (w: VueWrapper) => w.get('[data-testid="local-private-banner"]');
const name = (w: VueWrapper): string => w.get(`#${root(w).attributes('aria-labelledby')}`).text();
// the banner's paragraphs, each on its own, one space apart
const text = (w: VueWrapper): string => root(w).findAll('p').map((part) => part.text()).join(' ').replace(/\s+/g, ' ');
const buttons = (w: VueWrapper): string[] => w.findAll('[data-home-actions] button').map((button) => button.text());
const commands = (w: VueWrapper): string[] => w.findAll('[data-testid="command-box"] code').map((code) => code.text());
const labelled = (w: VueWrapper, selector: string): string => w.get(`#${w.get(selector).attributes('aria-labelledby')}`).text();

describe('the banner about this computer\'s ~/.damocles (S14)', () => {
  it('says that others can read the folder and who, and offers to make it private or wait for the next launch', async () => {
    const w = banner({ folder: FOLDER, phase: 'read', evidence });
    expect(root(w).attributes()).toMatchObject({ role: 'region', tabindex: '-1' });
    expect(root(w).attributes('data-trusted')).toBeDefined();
    expect(name(w)).toBe(`Other accounts on this computer can read ${FOLDER}.`);
    expect(w.get('[data-testid="local-private-evidence"]').text()).toBe(`Cause: ${FOLDER} can be read by group staff.`);
    expect(buttons(w)).toEqual(['Make private', 'Not now']);
    for (const button of w.findAll('[data-home-actions] button')) await button.trigger('click');
    expect(w.emitted('act')).toEqual([['makePrivate'], ['dismiss']]);
  });

  it('names a Windows account as Windows does, and shows no cause when no stage could look', () => {
    const w = banner({ folder: WIN, phase: 'read', evidence: { ...evidence, entry: WIN, whoName: 'BUILTIN\\Users' } }, { platform: 'win32' });
    expect(name(w)).toBe(`Other accounts on this computer can read ${WIN}.`);
    expect(w.get('[data-testid="local-private-evidence"]').text()).toBe(`Cause: ${WIN} can be read by group BUILTIN\\Users.`);
    expect(banner({ folder: WIN, phase: 'read' }, { platform: 'win32' }).find('[data-testid="local-private-evidence"]').exists()).toBe(false);
  });

  it('says that another account can change files and what that may have changed, and offers to start fresh', async () => {
    const w = banner({ folder: FOLDER, phase: 'write', evidence: { entry: `${FOLDER}/settings.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 } });
    expect(name(w)).toBe(`Another account on this computer can change files in ${FOLDER}`);
    expect(text(w)).toContain(`in ${FOLDER}, so Damocles' settings, extensions and keys may have been changed.`);
    expect(w.get('[data-testid="local-private-evidence"]').text()).toBe(`Cause: ${FOLDER}/settings.json can be changed by user bob (ACL).`);
    expect(buttons(w)).toEqual(['Make private and start fresh...', 'Not now']);
    await w.get('[data-testid="local-private-fresh"]').trigger('click');
    expect(w.emitted('act')).toEqual([['startFresh']]);
  });

  it('says that a marked folder still needs its repair, naming the other machines that still ran Damocles when one did not finish', () => {
    expect(text(banner({ folder: FOLDER, phase: 'pending', hosts: [] }))).toContain(`A repair of ${FOLDER} is still needed. Make private and start fresh does it.`);
    const shared = banner({ folder: FOLDER, phase: 'pending', hosts: ['build-02', 'build-03'] });
    expect(text(shared)).toContain(`A repair of ${FOLDER} is not finished: build-02 and build-03 still ran Damocles from it. Stop Damocles on build-02 and build-03, then run it again here.`);
    expect(buttons(shared)).toEqual(['Make private and start fresh...', 'Not now']);
  });

  it('shows no button while a repair runs', () => {
    const reading = banner({ folder: FOLDER, phase: 'readRunning' });
    expect(name(reading)).toBe(`Making ${FOLDER} private...`);
    expect(reading.find('.d-spinning').exists()).toBe(true);
    expect(buttons(reading)).toEqual([]);
    const fresh = banner({ folder: FOLDER, phase: 'writeRunning' });
    expect(name(fresh)).toBe('Starting fresh: Damocles Core restarts...');
    expect(buttons(fresh)).toEqual([]);
  });

  it('says that it looks at the fresh folder again, which Not now may end, and says so again when that is still open', async () => {
    const open = { folder: FOLDER, phase: 'writeFailed', failure: { code: 'freshOpen', params: {} }, quarantine: QUARANTINE, left: [] } as const;
    const w = banner(open);
    const said = (): string => w.get('[data-testid="local-private-said"]').text();
    await w.setProps({ state: { folder: FOLDER, phase: 'checking' } });
    await flushPromises();
    expect(name(w)).toBe(`Checking ${FOLDER}...`);
    expect(w.find('.d-spinning').exists()).toBe(true);
    expect(said()).toBe(`Checking ${FOLDER}`);
    expect(buttons(w)).toEqual(['Not now']);
    await w.setProps({ state: open });
    await flushPromises();
    expect(said()).toBe(`Damocles started fresh, but the new ${FOLDER} is not private: other accounts may reach it.`);
  });

  it('sets every path in the mono face, left to right, and says it without the marks', async () => {
    const paths = (w: VueWrapper): string[] => root(w).findAll('p span[dir="ltr"].font-mono').map((path) => path.text());
    expect(paths(banner({ folder: FOLDER, phase: 'read', evidence }))).toEqual([FOLDER, FOLDER]);
    const w = banner({ folder: FOLDER, phase: 'readRunning' });
    await w.setProps({ state: { folder: FOLDER, phase: 'readFailed', failure: { code: 'notMadePrivate', params: { folder: FOLDER, reason: '/home', cause: 'leadsToHome' } }, exposed: [] } });
    await flushPromises();
    expect(paths(w)).toEqual([FOLDER, '/home']);
    expect(w.get('[data-testid="local-private-said"]').text()).toBe(`Damocles could not make ${FOLDER} private: the folder leads to /home, which holds your home folder.`);
    expect(w.html()).not.toMatch(/[\u2068\u2069]/);
    expect(paths(banner({ folder: FOLDER, phase: 'writeFailed', failure: { code: 'deleteFailed', params: { installFolder: '/opt/damocles' } } }))).toEqual(['/opt/damocles']);
  });

  it('lists what it deleted with each next step, then the hosts that trust the deleted key and their replacement', async () => {
    const w = banner({ folder: FOLDER, phase: 'readDone', exposed: EXPOSED }, { hosts: HOSTS });
    expect(name(w)).toBe(`${FOLDER} is private now.`);
    expect(labelled(w, '[data-testid="local-private-secrets"]')).toBe('Deleted because other accounts could read them:');
    expect(w.findAll('[data-testid="local-private-secrets"] li').map((item) => item.findAll('[data-item-part]').map((part) => part.text()))).toEqual([
      ['GitHub Copilot sign-in', 'Sign in to GitHub Copilot again and revoke the old sign-in there.'],
      ['SSH key ~/.damocles/ssh/id_ed25519', 'Replace it on the hosts below.'],
      ['MCP authorizations', 'Authorize each MCP server again.'],
      ['The agent\'s browser profile', 'Sign in again on sites the agent\'s browser used, and sign out other sessions there.'],
    ]);
    expect(labelled(w, '[data-testid="local-private-hosts"]')).toBe('These hosts still trust the deleted keys:');
    expect(w.findAll('[data-testid="local-private-hosts"] li').map((item) => item.text())).toEqual(HOSTS.map((host) => host.name));
    expect(buttons(w)).toEqual(['Replace the keys on 4 hosts', 'Close']);
    await w.get('[data-testid="local-private-replace-keys"]').trigger('click');
    expect(w.emitted('replace')).toHaveLength(1);
    await w.get('[data-testid="local-private-close"]').trigger('click');
    expect(w.emitted('act')).toEqual([['dismiss']]);
  });

  it('shows only Close when no SSH key was deleted, or no saved host trusts it, and says when nothing was readable', () => {
    const nothing = banner({ folder: FOLDER, phase: 'readDone', exposed: [] }, { hosts: HOSTS });
    expect(text(nothing)).toContain('is private now. No sign-ins or keys were readable.');
    expect(buttons(nothing)).toEqual(['Close']);
    const others = banner({ folder: FOLDER, phase: 'readDone', exposed: EXPOSED.slice(1) }, { hosts: HOSTS });
    expect(others.find('[data-testid="local-private-hosts"]').exists()).toBe(false);
    const alone = banner({ folder: FOLDER, phase: 'readDone', exposed: EXPOSED.slice(0, 1) });
    expect(alone.get('[data-testid="local-private-secrets"] li').text()).toContain('No saved host still trusts it.');
    expect(buttons(alone)).toEqual(['Close']);
  });

  it('gives the command to run on each OS when it could not be made private, with what was deleted before', async () => {
    const failure = { code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' } } as const;
    const linux = banner({ folder: FOLDER, phase: 'readFailed', failure, exposed: EXPOSED.slice(2, 3) });
    expect(name(linux)).toBe(`Damocles could not make ${FOLDER} private: Operation not permitted.`);
    expect(text(linux)).toContain('Run this in a terminal, then try again:');
    expect(commands(linux)).toEqual([`chmod 700 '${FOLDER}'`]);
    expect(linux.get('[data-testid="local-private-secrets"]').text()).toContain('MCP authorizations');
    expect(buttons(linux)).toEqual(['Try again', 'Not now']);
    await linux.get('[data-testid="local-private-try-again"]').trigger('click');
    expect(linux.emitted('act')).toEqual([['tryAgain']]);
    expect(commands(banner({ folder: "/Users/o'hara/.damocles", phase: 'readFailed', failure, exposed: [] }, { platform: 'darwin' }))).toEqual(["chmod 700 '/Users/o'\\''hara/.damocles'", "/bin/chmod -N '/Users/o'\\''hara/.damocles'"]);
    // icacls would pass the change on to a file inside with a second name elsewhere: Try again's own pass closes it
    const windows = banner({ folder: WIN, phase: 'readFailed', failure: { ...failure, params: { folder: WIN, reason: `${WIN}\\ssh\\id_ed25519 still grants another account access` } }, exposed: [] }, { platform: 'win32' });
    expect(name(windows)).toBe(`Damocles could not make ${WIN} private: ${WIN}\\ssh\\id_ed25519 still grants another account access.`);
    expect(text(windows)).toContain('Try again closes each entry of it that another account can reach.');
    expect(commands(windows)).toEqual([]);
    expect(buttons(windows)).toEqual(['Try again', 'Not now']);
  });

  it('shows Greek text and no command on Windows', () => {
    shellI18n.global.locale.value = 'el';
    const greek = banner({ folder: WIN, phase: 'readFailed', failure: { code: 'notMadePrivate', params: { folder: WIN, reason: 'x' } }, exposed: [] }, { platform: 'win32' });
    expect(text(greek)).toContain('Το «Δοκιμάστε ξανά» κλείνει κάθε καταχώρισή του που μπορεί να φτάσει άλλος λογαριασμός.');
    expect(commands(greek)).toEqual([]);
  });

  it('quotes in Greek the buttons it shows, and names them and the profile as the hosts\' repair and the extension do', () => {
    const { local: { private: texts }, remote: { repair } } = el;
    expect(texts.tryAgainCloses).toContain(`«${texts.tryAgain}»`);
    expect(texts.pendingRest).toContain(`«${texts.startFresh.replace('...', '')}»`);
    expect([texts.startFresh, extension['Make Private and Start Fresh...']]).toEqual([repair.startFresh, repair.startFresh]);
    expect(extension["The agent's browser profile"]).toBe(repair.item.browserProfile);
  });

  it('names apart what a program kept open, with no command to run', () => {
    const w = banner({ folder: WIN, phase: 'readFailed', failure: { code: 'notDeleted', params: {} }, exposed: EXPOSED.slice(2, 3), kept: EXPOSED.slice(4) }, { platform: 'win32' });
    expect(name(w)).toBe(`${WIN} is private now, but Damocles could not delete everything other accounts could read.`);
    expect(text(w)).toContain("Close the agent's browser and other programs that have it open, then try again.");
    expect(labelled(w, '[data-testid="local-private-kept"]')).toBe('Not deleted yet:');
    expect(w.get('[data-testid="local-private-kept"]').text()).toContain('browser profile');
    expect(w.get('[data-testid="local-private-secrets"]').text()).toContain('MCP authorizations');
    expect(commands(w)).toEqual([]);
    expect(buttons(w)).toEqual(['Try again', 'Not now']);
  });

  it('lists at most 60 of each list, sign-ins and API keys first, then how many more there are', () => {
    const keys = Array.from({ length: 62 }, (_, index) => ({ secret: 'sshKey', entry: `ssh/id_ed25519-${index}` }) as const);
    const signIns = [{ secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }] as const;
    const rows = (state: Partial<ShellPrivateHome>, testId: string): string[] => {
      const w = banner({ folder: FOLDER, phase: 'readFailed', failure: { code: 'notDeleted', params: {} }, exposed: [], ...state } as ShellPrivateHome);
      return w.findAll(`[data-testid="${testId}"] li`).map((row) => row.text());
    };
    const items = [...keys, ...signIns];
    const lists: Array<[string, Partial<ShellPrivateHome>]> = [
      ['local-private-kept', { kept: items }],
      ['local-private-secrets', { exposed: items }],
      ['local-private-revoke', { phase: 'writeDone', quarantine: `${FOLDER}-quarantine-1`, left: items } as Partial<ShellPrivateHome>],
    ];
    for (const [testId, state] of lists) {
      const shown = rows(state, testId);
      expect(shown, testId).toHaveLength(61);
      expect(shown[0], testId).toContain('GitHub Copilot sign-in');
      expect(shown[1], testId).toContain('Anthropic API key');
      expect(shown[2], testId).toContain('ssh/id_ed25519-0');
      expect(shown.at(-1), testId).toBe('4 more');
    }
    expect(rows({ kept: keys.slice(0, 60) }, 'local-private-kept')).toHaveLength(60);
  });

  it('never says that no host trusts a key it could not delete, whichever failure kept it', () => {
    const failure = { code: 'stageFailed', params: { code: 'killed' } } as const;
    for (const state of [{ folder: FOLDER, phase: 'readFailed', failure, exposed: [], kept: EXPOSED.slice(0, 1) }, { folder: FOLDER, phase: 'writeFailed', failure, kept: EXPOSED.slice(0, 1) }] as const) {
      const w = banner(state, { hosts: HOSTS });
      expect(w.get('[data-testid="local-private-kept"] li').text()).toBe('SSH key ~/.damocles/ssh/id_ed25519Damocles lists the hosts that trust it once it is deleted.');
      expect(w.find('[data-testid="local-private-hosts"]').exists()).toBe(false);
    }
  });

  it('lists a config file others could read on its own, never as deleted, and never says then that nothing was readable', async () => {
    const config: ExposedSecret = { secret: 'configTokens', entry: 'mcp.json' };
    const w = banner({ folder: FOLDER, phase: 'readRunning' });
    await w.setProps({ state: { folder: FOLDER, phase: 'readDone', exposed: [config] } });
    await flushPromises();
    expect(text(w)).not.toContain('No sign-ins or keys were readable.');
    expect(w.find('[data-testid="local-private-secrets"]').exists()).toBe(false);
    expect(labelled(w, '[data-testid="local-private-configs"]')).toBe('Config files other accounts could read:');
    expect(w.findAll('[data-testid="local-private-configs"] [data-item-part]').map((part) => part.text())).toEqual(['Config file ~/.damocles/mcp.json', 'If you typed tokens or keys into this file, revoke them where they were issued and put new ones in. Damocles kept the file.']);
    expect(w.get('[data-testid="local-private-said"]').text()).toBe(`${FOLDER} is private now. Other accounts could read 1 config file.`);
    const moved = banner({ folder: FOLDER, phase: 'writeDone', quarantine: QUARANTINE, left: [config], exposed: EXPOSED.slice(2, 3) });
    expect(moved.find('[data-testid="local-private-revoke"]').exists()).toBe(false);
    expect(labelled(moved, '[data-testid="local-private-moved-configs"]')).toBe('Config files in the old folder:');
    expect(moved.get('[data-testid="local-private-moved-configs"]').text()).toContain('It moved with the old folder, so set up what it held again with new ones.');
    // what an earlier read repair deleted stays named
    expect(labelled(moved, '[data-testid="local-private-secrets"]')).toBe('Deleted because other accounts could read them:');
  });

  it('shows the old folder, why it moved, what to revoke, its worktrees and the hosts after a fresh start', () => {
    const w = banner({
      folder: FOLDER,
      phase: 'writeDone',
      quarantine: QUARANTINE,
      left: EXPOSED.slice(0, 2),
      evidence: { entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 },
      worktrees: [
        { from: `${FOLDER}/worktrees/app/a`, to: `${QUARANTINE}/worktrees/app/a`, project: '/src/app', branch: 'feat/a', state: 'reconnected' },
        { from: `${FOLDER}/worktrees/app/b`, to: `${QUARANTINE}/worktrees/app/b`, project: '/src/app', record: '/src/app/.git/worktrees/b', branch: 'feat/b', state: 'review', cause: 'changed' },
      ],
      moreWorktrees: 2,
    }, { hosts: HOSTS });
    expect(name(w)).toBe(`${FOLDER} is private and Damocles started fresh.`);
    expect(text(w)).toContain('The old folder, kept private for your review:');
    expect(commands(w)[0]).toBe(QUARANTINE);
    expect(w.get('[data-testid="local-private-evidence"]').text()).toBe(`Cause: ${FOLDER}/hooks.json could be changed by user bob (ACL).`);
    expect(labelled(w, '[data-testid="local-private-revoke"]')).toBe('Revoke these sign-ins and keys left in the old folder:');
    expect(w.findAll('[data-testid="local-private-revoke"] li')[1]!.text()).toContain('.damocles/ssh/id_ed25519');
    expect(w.findAll('[data-testid="repair-worktrees"] > li').map((item) => item.attributes('data-state'))).toEqual(['reconnected', 'review']);
    expect(w.findAll('[data-testid="repair-worktrees"] > li')[1]!.text()).toContain('then run this in a terminal, which first gives it a .git file that names its own record:');
    expect(text(w)).toContain('2 more worktrees moved too.');
    expect(text(w)).toContain('use the project\'s Locate… to point it at its new place');
    expect(labelled(w, '[data-testid="local-private-hosts"]')).toBe('These hosts still trust the old keys:');
    expect(buttons(w)).toEqual(['Replace the keys on 4 hosts', 'Close']);
  });

  it('says when the fresh folder is not private, with the commands that make it so beside the old folder', () => {
    const open = (platform: ShellState['platform']): VueWrapper => banner({ folder: FOLDER, phase: 'writeFailed', failure: { code: 'freshOpen', params: {} }, quarantine: QUARANTINE, left: EXPOSED.slice(0, 1) }, { platform, hosts: HOSTS });
    const w = open('linux');
    expect(name(w)).toBe(`Damocles started fresh, but the new ${FOLDER} is not private: other accounts may reach it.`);
    expect(text(w)).toContain('Run this in a terminal, then try again:');
    expect(text(w)).not.toContain('Nothing was moved.');
    expect(commands(w)).toEqual([`chmod 700 '${FOLDER}'`, QUARANTINE]);
    expect(labelled(w, '[data-testid="local-private-revoke"]')).toBe('Revoke these sign-ins and keys left in the old folder:');
    expect(buttons(w)).toEqual(['Replace the keys on 4 hosts', 'Try again', 'Not now']);
    const windows = open('win32');
    expect(commands(windows)).toEqual([QUARANTINE]);
    expect(text(windows)).toContain('Restart Damocles: this banner then offers to make it private.');
  });

  it('words each reason a fresh start failed, with nothing moved unless the folder did, and what helps', () => {
    const failed = (failure: Extract<ShellPrivateHome, { phase: 'writeFailed' }>['failure'], platform: ShellState['platform'] = 'linux', rest = {}): VueWrapper => banner({ folder: FOLDER, phase: 'writeFailed', failure, ...rest }, { platform });
    const move = { folder: FOLDER, quarantine: QUARANTINE, reason: 'Access is denied.' };
    expect(text(failed({ code: 'quarantineFailed', params: move }))).toContain('Damocles could not start fresh: Access is denied. Nothing was moved. The folder is private now.');
    const windows = failed({ code: 'quarantineFailed', params: move }, 'win32');
    expect(text(windows)).toContain('An open terminal, editor or program in the folder stops the move: close them and other Damocles and VS Code windows, then try again.');
    expect(buttons(windows)).toEqual(['Try again', 'Not now']);
    const running = failed({ code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } });
    expect(text(running)).toContain('Damocles servers still run here (4121, 4188). Nothing was moved. End them, then try again; if one stays, restart this computer:');
    expect(commands(running)).toEqual(['kill -9 4121 4188']);
    expect(commands(failed({ code: 'stillRunning', params: { pids: '4121', os: 'win32' } }, 'win32'))).toEqual(['taskkill /F /PID 4121']);
    expect(text(failed({ code: 'otherMachines', params: { hosts: 'build-02 ?' } }))).toContain('build-02 and another machine still run Damocles from this folder. Nothing was moved. The folder is private now. Stop Damocles on build-02 and another machine, then try again.');
    expect(text(failed({ code: 'daemonRunning', params: {} }))).toContain('a Damocles server started again meanwhile. Nothing was moved.');
    // another account may hold a handle that changes the permissions (Windows): no text says the folder is private
    const heldOpen = 'Another account may still change the folder\'s permissions until it signs out or Windows restarts; then try again.';
    expect(text(failed({ code: 'stillRunning', params: { pids: '4121', os: 'win32' } }, 'win32', { heldOpen: true }))).toContain(`Nothing was moved. ${heldOpen} End it, then try again; if it stays, restart this computer:`);
    for (const failure of [{ code: 'quarantineFailed', params: move }, { code: 'otherMachines', params: { hosts: 'build-02' } }, { code: 'daemonRunning', params: {} }] as const) {
      const held = text(failed(failure, 'win32', { heldOpen: true }));
      expect(held).toContain(`Nothing was moved. ${heldOpen}`);
      expect(held).not.toContain('private now');
    }
    expect(text(failed({ code: 'notMadePrivate', params: { folder: FOLDER, reason: '' } }))).toContain('the operating system gave no reason. Nothing was moved.');
    expect(text(failed({ code: 'stageFailed', params: { code: 'exit', exitCode: '137' } }))).toContain('its script exited with code 137.');
    expect(text(failed({ code: 'stageFailed', params: { code: 'runKey' } }))).toContain('its script could not read this computer\'s id. Nothing was moved.');
    expect(text(failed({ code: 'stageFailed', params: { code: 'userName' } }))).toContain('your account reported no user name. Nothing was moved.');
    expect(text(failed({ code: 'quarantineFailed', params: { ...move, reason: '', cause: 'script' } }))).toContain('could not start fresh: a step of the repair\'s script failed; the log has the details. Nothing was moved.');
    const closed = failed({ code: 'notMadePrivate', params: { folder: FOLDER, reason: 'root', cause: 'notEntered' } });
    expect(text(closed)).toContain('the folder belongs to root, and you cannot open it. Nothing was moved. Ask an administrator to make you its owner, then try again.');
    expect(commands(closed)).toEqual([]);
    const missing = banner({ folder: FOLDER, phase: 'readFailed', failure: { code: 'notMadePrivate', params: { folder: FOLDER, reason: 'find', cause: 'toolMissing' } }, exposed: [] });
    expect(text(missing)).toContain(`could not make ${FOLDER} private: the program find is not installed. Install the findutils package, then try again.`);
    expect(commands(missing)).toEqual([]);
    expect(text(failed({ code: 'threw', params: { reason: 'spawn ENOENT' } }))).toContain('could not start fresh: spawn ENOENT.');
    const after = failed({ code: 'stageFailed', params: { code: 'killed' } }, 'linux', { quarantine: QUARANTINE, left: [], worktrees: [{ from: 'a', to: `${QUARANTINE}/worktrees/app/a`, state: 'review', cause: 'gone' }] });
    expect(text(after)).toContain('The old folder had already moved, so Damocles runs from a fresh one.');
    expect(text(after)).not.toContain('Nothing was moved.');
    expect(commands(after)[0]).toBe(QUARANTINE);
    expect(after.findAll('[data-testid="repair-worktrees"] > li')).toHaveLength(1);
  });

  // a handle another account opened before the repair stays on the old folder (Windows)
  it('says beside the old folder that another account may still change it, announces it, and never calls that folder private', async () => {
    const heldOpen = 'Another account may still change the old folder\'s permissions until it signs out or Windows restarts. Restart Windows, then check them before you use anything in that folder.';
    const move = { quarantine: QUARANTINE, left: EXPOSED.slice(0, 1), heldOpen: true } as const;
    const results: ReadonlyArray<readonly [ShellPrivateHome, string]> = [
      [{ folder: WIN, phase: 'writeDone', ...move }, `${WIN} is private and Damocles started fresh.`],
      [{ folder: WIN, phase: 'writeFailed', failure: { code: 'stageFailed', params: { code: 'killed' } }, ...move }, 'Damocles could not start fresh: it ended before its script did. The old folder had already moved, so Damocles runs from a fresh one.'],
      [{ folder: WIN, phase: 'writeFailed', failure: { code: 'freshOpen', params: {} }, ...move }, `Damocles started fresh, but the new ${WIN} is not private: other accounts may reach it.`],
    ];
    for (const [state, said] of results) {
      const w = banner({ folder: WIN, phase: 'writeRunning' }, { platform: 'win32', hosts: HOSTS });
      await w.setProps({ state });
      await flushPromises();
      expect(w.get('[data-testid="local-private-held-open"]').text()).toBe(heldOpen);
      expect(text(w)).toContain('The old folder, kept for your review:');
      expect(text(w)).not.toMatch(/kept private|private now|try again\./);
      expect(w.get('[data-testid="local-private-said"]').text()).toContain(`${said} ${heldOpen} 4 hosts still trust the old keys.`);
    }
    const nothingMoved = banner({ folder: WIN, phase: 'writeFailed', failure: { code: 'daemonRunning', params: {} }, heldOpen: true }, { platform: 'win32' });
    expect(nothingMoved.find('[data-testid="local-private-held-open"]').exists()).toBe(false);
  });

  it('says that another window had repaired the folder', () => {
    const w = banner({ folder: FOLDER, phase: 'repaired' });
    expect(name(w)).toBe(`${FOLDER} is private already: another Damocles window repaired it.`);
    expect(buttons(w)).toEqual(['Close']);
  });

  it('announces each change politely, and moves focus from the pressed button to the running banner, then to the result\'s first button', async () => {
    const w = banner({ folder: FOLDER, phase: 'read', evidence }, { hosts: HOSTS });
    const said = (): string => w.get('[data-testid="local-private-said"]').text();
    expect(w.get('[data-testid="local-private-said"]').attributes('aria-live')).toBe('polite');
    expect(said()).toBe('');
    w.get<HTMLElement>('[data-testid="local-private-make"]').element.focus();
    await w.setProps({ state: { folder: FOLDER, phase: 'readRunning' } });
    await flushPromises();
    expect(said()).toBe(`Making ${FOLDER} private`);
    expect(document.activeElement).toBe(root(w).element);
    await w.setProps({ state: { folder: FOLDER, phase: 'readDone', exposed: EXPOSED } });
    await flushPromises();
    expect(said()).toBe(`${FOLDER} is private now. 4 sign-ins and keys were deleted. 4 hosts still trust the deleted keys.`);
    expect(document.activeElement?.getAttribute('data-testid')).toBe('local-private-replace-keys');
  });

  it('says each change of what it is built from once, nothing for a change that leaves its text, and moves focus only with the phase', async () => {
    const w = banner({ folder: FOLDER, phase: 'readRunning' }, { hosts: HOSTS.slice(0, 1) });
    const said: string[] = [];
    const region = w.get('[data-testid="local-private-said"]').element;
    const observer = new MutationObserver(() => { said.push(region.textContent!.trim()); });
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    const done = { folder: FOLDER, phase: 'readDone', exposed: EXPOSED.slice(0, 1) } as const;
    const deleted = `${FOLDER} is private now. 1 sign-in or key was deleted.`;
    await w.setProps({ state: done });
    await flushPromises();
    w.get<HTMLElement>('[data-testid="local-private-banner"]').element.focus();
    // the key is replaced: no saved host trusts it any more
    await w.setProps({ hosts: [] });
    await flushPromises();
    await w.setProps({ state: { ...done }, hosts: [] });
    await flushPromises();
    await w.setProps({ state: { ...done, exposed: EXPOSED.slice(0, 2) } });
    await flushPromises();
    expect(document.activeElement).toBe(root(w).element);
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    observer.disconnect();
    expect(said).toEqual([
      `${deleted} 1 host still trusts the deleted key.`,
      deleted,
      `${FOLDER} is private now. 2 sign-ins and keys were deleted.`,
      expect.stringContaining('ιδιωτικός'),
    ]);
    expect(document.activeElement).toBe(root(w).element);
  });

  it('leaves focus the user put elsewhere', async () => {
    const w = banner({ folder: FOLDER, phase: 'readRunning' });
    const elsewhere = document.body.appendChild(document.createElement('input'));
    elsewhere.focus();
    await w.setProps({ state: { folder: FOLDER, phase: 'readDone', exposed: [] } });
    await flushPromises();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('reads in Greek', () => {
    shellI18n.global.locale.value = 'el';
    const w = banner({ folder: FOLDER, phase: 'read', evidence });
    expect(name(w)).toBe(`Άλλοι λογαριασμοί σε αυτόν τον υπολογιστή μπορούν να διαβάσουν τον φάκελο ${FOLDER}.`);
    expect(buttons(w)).toEqual(['Να γίνει ιδιωτικός', 'Όχι τώρα']);
  });
});

describe('the window with that banner', () => {
  const marked = HOSTS.map((host): ShellHost => ({ ...host, kind: 'ssh', authorityKey: `ssh+${host.hostId}`, color: 'accent', connection: 'offline', signInNeeded: false, revokePending: true }) as ShellHost);
  async function app(first: ShellPrivateHome | undefined) {
    const stateOf = (privateHome: ShellPrivateHome | undefined): ShellState => ({ ...STATE, hosts: marked, safeStart: { reason: 'launch' }, ...(privateHome !== undefined ? { privateHome } : {}) });
    let publish: ((state: ShellState) => void) | undefined;
    const api = fakeShellApi([], {
      getState: vi.fn(async (): Promise<ShellState> => stateOf(first)),
      onState: vi.fn((listener: (state: ShellState) => void) => {
        publish = listener;
        return () => undefined;
      }),
    });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    const push = async (privateHome: ShellPrivateHome | undefined): Promise<void> => {
      publish!(stateOf(privateHome));
      await flushPromises();
    };
    return { api, push, regions: () => [...document.querySelectorAll('[data-testid$="-banner"][role="region"]')].map((region) => region.getAttribute('data-testid')) };
  }

  it('shows it between safe start\'s and the marked hosts\', each with its own buttons (S18, both)', async () => {
    const { api, regions } = await app({ folder: FOLDER, phase: 'read', evidence });
    expect(regions()).toEqual(['safe-start-banner', 'local-private-banner', 'marked-hosts-banner']);
    document.querySelector<HTMLElement>('[data-testid="local-private-make"]')!.click();
    document.querySelector<HTMLElement>('[data-testid="local-private-not-now"]')!.click();
    expect(vi.mocked(api.privateHomeAction).mock.calls).toEqual([['makePrivate'], ['dismiss']]);
    document.querySelector<HTMLElement>('[data-testid="marked-hosts-not-now"]')!.click();
    await flushPromises();
    expect(regions()).toEqual(['safe-start-banner', 'local-private-banner']);
  });

  it('lists the marked hosts once: in the result that deleted their keys, whose button opens the batch on them all', async () => {
    const { api, regions } = await app({ folder: FOLDER, phase: 'readDone', exposed: EXPOSED });
    expect(regions()).toEqual(['safe-start-banner', 'local-private-banner']);
    document.querySelector<HTMLElement>('[data-testid="local-private-replace-keys"]')!.click();
    expect(api.replaceHostKeys).toHaveBeenCalledWith();
    const nothing = await app({ folder: FOLDER, phase: 'readDone', exposed: [] });
    expect(nothing.regions().filter((region) => region === 'marked-hosts-banner')).toHaveLength(1);
  });

  it('announces the banner that main\'s check brings from a region that was there before it', async () => {
    const { push } = await app(undefined);
    const region = document.querySelector('[data-testid="local-private-appeared"]')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent!.trim()).toBe('');
    await push({ folder: FOLDER, phase: 'read', evidence });
    expect(document.querySelector('[data-testid="local-private-appeared"]')).toBe(region);
    expect(region.textContent!.trim()).toBe(`Other accounts on this computer can read ${FOLDER}.`);
    const said = (): string | undefined => document.querySelector('[data-testid="local-private-said"]')?.textContent?.trim();
    expect(said()).toBe('');
    // the banner's own region takes over, so the first words are on the page no longer
    await push({ folder: FOLDER, phase: 'readRunning' });
    expect([region.textContent!.trim(), said()]).toEqual(['', `Making ${FOLDER} private`]);
    await push(undefined);
    await push({ folder: FOLDER, phase: 'read', evidence });
    expect(region.textContent!.trim()).toBe(`Other accounts on this computer can read ${FOLDER}.`);
    await push(undefined);
    expect(region.textContent!.trim()).toBe('');
  });

  it('gives the focus of a banner that goes to the Chats list, and leaves focus that was elsewhere', async () => {
    const { push } = await app({ folder: FOLDER, phase: 'read', evidence });
    const active = (): Element | null => document.activeElement;
    const sidebar = document.querySelector('[data-testid="sidebar"]')!;
    document.querySelector<HTMLElement>('[data-testid="local-private-not-now"]')!.focus();
    await push(undefined);
    expect(sidebar.contains(active())).toBe(true);
    document.querySelector<HTMLElement>('[data-testid="marked-hosts-not-now"]')!.focus();
    expect(sidebar.contains(active())).toBe(false);
    document.querySelector<HTMLElement>('[data-testid="marked-hosts-not-now"]')!.click();
    await flushPromises();
    expect(sidebar.contains(active())).toBe(true);
    await push({ folder: FOLDER, phase: 'read', evidence });
    const elsewhere = document.querySelector<HTMLElement>('[data-testid="safe-start-banner"] button')!;
    elsewhere.focus();
    await push(undefined);
    expect(active()).toBe(elsewhere);
  });
});

describe('the confirmation of starting fresh on this computer (S14)', () => {
  let overlay: FakeOverlayApi;
  async function ask(id: string, request: { sshKeys: number; terminals: number }): Promise<void> {
    if (!overlay) {
      overlay = fakeOverlayApi();
      mounted.push(mount(OverlayApp, {
        props: { api: overlay, settingsBridge: createOverlaySettingsBridge(overlay) },
        global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
        attachTo: document.body,
      }));
      await flushPromises();
    }
    overlay.request(id, { kind: 'startFresh', folder: FOLDER, ...request });
    await flushPromises();
  }
  beforeEach(() => {
    overlay = undefined as unknown as FakeOverlayApi;
  });
  const shown = (testId: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const steps = (): string[] => [...document.querySelectorAll('[data-testid="local-fresh-steps"] li')].map((item) => item.textContent!.trim());

  it('says what restarts, moves, with the worktrees in it, and starts over, with Cancel focused, and answers once it left', async () => {
    await ask('f1', { sshKeys: 2, terminals: 0 });
    const alert = document.querySelector('[role="alertdialog"]')!;
    const title = document.getElementById(alert.getAttribute('aria-labelledby')!)!;
    expect(title.textContent!.trim()).toBe(`Make ${FOLDER} private and start fresh?`);
    expect(title.querySelector('.font-mono')!.textContent).toBe(FOLDER);
    expect(document.getElementById(alert.getAttribute('aria-describedby')!)!.textContent).toContain('Close other Damocles windows first.');
    expect(steps()).toEqual([
      'Restarts Damocles Core: running chats stop.',
      `Moves ${FOLDER} aside to ${FOLDER}-quarantine-<time>, kept private for your review. Chats' git worktrees move too, with their unsaved work: Damocles reconnects them to their projects, and the result lists each.`,
      'Starts over with new SSH keys, sign-ins, MCP authorizations, settings, chats and memories.',
    ]);
    expect(shown('local-fresh-keys-later')!.textContent).toContain('Afterwards you can replace the keys on the hosts that trust them.');
    await vi.waitFor(() => expect(document.activeElement).toBe(shown('confirm-cancel')));
    shown('confirm-action')!.click();
    shown('confirm-action')!.click();
    await vi.waitFor(() => expect(overlay.answer).toHaveBeenCalled());
    expect(vi.mocked(overlay.answer).mock.calls).toEqual([['f1', { kind: 'startFresh', confirmed: true }]]);
  });

  it('names the terminals that end, leaves the keys out when the folder holds none, and takes Escape as Cancel', async () => {
    await ask('f1', { sshKeys: 0, terminals: 2 });
    expect(steps()[1]).toBe(`Ends the 2 terminals that work in ${FOLDER}.`);
    expect(shown('local-fresh-keys-later')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(shown('confirm-cancel')));
    shown('confirm-cancel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(overlay.answer).toHaveBeenCalledWith('f1', { kind: 'startFresh', confirmed: false }));
  });
});
