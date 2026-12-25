// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { canonicalHostColor } from '@shared/host-colors';
import { createPinia } from 'pinia';
import { FOLDER_REPAIR_STEPS, HOST_PARSE_REFUSALS, SHARED_HOME_SEPARATOR, SSH_FAILURE_CODES, type ConnectStepEvent, type HostCardInfo, type HostOperations, type HostParseResult, type NameCheck, type OldKeyResult, type OverlayRequest, type PasswordlessResult, type PopupAnswer, type RemoteBrowseResult, type RemoveServerResult } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import HostNameField from '../overlay/components/HostNameField.vue';
import StepTimeline from '../overlay/components/StepTimeline.vue';
import RemoteFolderBrowser from '../overlay/components/RemoteFolderBrowser.vue';
import HostCard from '../overlay/components/HostCard.vue';
import InstallFolderField from '../overlay/components/InstallFolderField.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { failureEvidence, failureMessage, failureText, hostNotices, needsFolderRepair, needsInstallFolder, refusalText } from '../overlay/connect-text';
import { breadcrumbs, childPath } from '../overlay/remote-paths';
import { shellI18n } from '../i18n';
import { addSettingsMessages } from '../overlay/settings/settings-messages';
import { FakeResizeObserver, contentName, fakeOverlayApi, opened, type FakeOverlayApi } from './fakes';

// the overlay's catalogs, as its page merges them at start
addSettingsMessages();

const mounted: VueWrapper[] = [];
const track = <T extends VueWrapper>(wrapper: T): T => {
  mounted.push(wrapper);
  return wrapper;
};
const global = { plugins: [shellI18n] };
const t = (key: string, values?: Record<string, unknown>, plural?: number): string => (plural === undefined ? shellI18n.global.t(key, values ?? {}) : shellI18n.global.t(key, values ?? {}, plural));

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const PROD: HostCardInfo = {
  hostId: 'h1',
  kind: 'ssh',
  name: 'prod',
  destinationLabel: 'deploy@10.0.0.7:22',
  connection: 'offline',
  signInNeeded: false,
  recentFolders: ['/srv/app'],
  projectFolders: [],
  notices: [],
  allowBypass: false,
  passwordless: false,
  keyInstalledByDamocles: false,
  lingerEnabledByDamocles: false,
};

describe('host name field', () => {
  async function mountField(check: (name: string) => Promise<NameCheck | undefined>) {
    const wrapper = track(mount(HostNameField, { props: { label: 'Name', check, modelValue: 'billing-prod', 'onUpdate:modelValue': (value: string) => wrapper.setProps({ modelValue: value }) }, global, attachTo: document.body }));
    return wrapper;
  }

  it('shows main\'s refusal as the user types, names the clash, tints the field and shakes it on a refused Enter', async () => {
    const check = vi.fn(async (name: string): Promise<NameCheck> => (name.trim().toLowerCase() === 'prod' ? { ok: false, reason: 'taken', clashWith: 'prod' } : { ok: true, name: name.trim() }));
    const wrapper = await mountField(check);
    const input = wrapper.get('input');
    await input.setValue('Prod');
    await flushPromises();
    expect(check).toHaveBeenLastCalledWith('Prod');
    expect(wrapper.get('[role="alert"]').text()).toBe('Another host is already called prod');
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(input.attributes('aria-describedby')).toBe(wrapper.get('[role="alert"]').attributes('id'));
    expect(input.classes()).toContain('border-(--d-danger-fill)');
    expect(input.classes()).not.toContain('d-shake');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(input.classes()).toContain('d-shake');
    expect(wrapper.emitted('submit')).toBeUndefined();
    // the shake plays once per refusal: it comes off when it ends and goes back on at the next refused Enter
    await input.trigger('animationend');
    expect(input.classes()).not.toContain('d-shake');
    await input.setValue('billing');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(input.attributes('aria-invalid')).toBeUndefined();
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.emitted('submit')).toEqual([['billing']]);
  });

  it('localizes every refusal main gives, and ignores an answer to text the user has since replaced', async () => {
    for (const [reason, text] of [['empty', 'Enter a name.'], ['tooLong', 'Use at most 64 characters.'], ['controlChars', 'Remove the control characters.'], ['bidiChars', 'Remove the text direction characters.']] as const) {
      const wrapper = await mountField(async () => ({ ok: false, reason }));
      await wrapper.get('input').setValue('x');
      await flushPromises();
      expect(wrapper.get('[role="alert"]').text()).toBe(text);
    }
    let release: (check: NameCheck) => void = () => undefined;
    const slow = new Promise<NameCheck>((resolve) => { release = resolve; });
    const check = vi.fn().mockReturnValueOnce(slow).mockResolvedValue({ ok: true, name: 'ok' });
    const wrapper = await mountField(check);
    await wrapper.get('input').setValue('a\u202E');
    await wrapper.get('input').setValue('ok');
    await flushPromises();
    release({ ok: false, reason: 'bidiChars' });
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('says the name could not be checked when main\'s check fails, and Escape cancels', async () => {
    const wrapper = await mountField(async () => { throw new Error('ipc'); });
    await wrapper.get('input').setValue('x');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('The name could not be checked. Try again.');
    await wrapper.get('input').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('cancel')).toHaveLength(1);
  });
});

const step = (event: Partial<ConnectStepEvent>): ConnectStepEvent => ({ attemptId: 'a1', hostId: 'h1', transport: 'ssh', step: 'connecting', visited: ['connecting'], notices: [], ...event });

describe('step timeline', () => {
  const mountTimeline = (event: ConnectStepEvent) => track(mount(StepTimeline, { props: { event, hostName: 'prod', otherDevices: 0, setInstallFolder: vi.fn(async () => ({ ok: true as const })) }, global, attachTo: document.body }));
  const rows = (wrapper: VueWrapper) => wrapper.findAll('li[data-step]').map((row) => [row.attributes('data-step'), row.attributes('data-state')]);

  it('lists the steps with the current one active and gives the progressbar the current step and its download progress', async () => {
    const wrapper = mountTimeline(step({ step: 'installing', visited: ['connecting', 'authenticating', 'checking', 'installing'], progress: 0.42 }));
    expect(rows(wrapper)).toEqual([['connecting', 'done'], ['authenticating', 'done'], ['checking', 'done'], ['installing', 'active'], ['starting', 'pending']]);
    const bar = wrapper.get('[role="progressbar"]');
    expect(bar.attributes()).toMatchObject({ 'aria-label': 'Connecting to prod', 'aria-valuemin': '0', 'aria-valuemax': '5', 'aria-valuenow': '3', 'aria-valuetext': 'Installing, 42%' });
    expect(wrapper.get('[data-testid="install-progress"]').attributes('style')).toContain('scaleX(0.42)');
    // the progressbar holds no interactive child, which its role would hide
    expect(bar.findAll('button, input').length).toBe(0);
    expect(wrapper.find('li[data-state="active"] .timeline-spinner').exists()).toBe(true);
    expect(wrapper.find('li[data-state="active"] .timeline-ellipsis').text()).toBe('…');
  });

  it('drops Installing once the attempt went past it, and reads Connected when it finished', async () => {
    const wrapper = mountTimeline(step({ step: 'starting', visited: ['connecting', 'authenticating', 'checking', 'starting'] }));
    expect(rows(wrapper).map(([name]) => name)).toEqual(['connecting', 'authenticating', 'checking', 'starting']);
    await wrapper.setProps({ event: step({ step: 'connected', visited: ['connecting', 'authenticating', 'checking', 'starting'] }) });
    expect(rows(wrapper).every(([, state]) => state === 'done')).toBe(true);
    expect(wrapper.get('[role="progressbar"]').attributes()).toMatchObject({ 'aria-valuenow': '4', 'aria-valuetext': 'Connected' });
  });

  it('tints the failed step, says why in the user\'s language and offers Choose install folder after noexec', async () => {
    const wrapper = mountTimeline(step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure: { code: 'noexec', params: { folder: '/home/u/.damocles/server' } } }));
    expect(rows(wrapper)).toEqual([['connecting', 'done'], ['authenticating', 'done'], ['checking', 'failed']]);
    expect(wrapper.get('[role="alert"]').text()).toBe('Programs cannot run from /home/u/.damocles/server on prod. Choose another install folder.');
    expect(wrapper.get('[role="progressbar"]').attributes('aria-valuetext')).toBe('Failed at Checking server');
    const choose = wrapper.findAll('button').find((button) => button.text() === 'Choose install folder');
    await choose!.trigger('click');
    expect(wrapper.find('input[aria-label="Install folder"]').exists()).toBe(true);
  });

  it('localizes every failure code main sends, and a changed host key offers no retry', () => {
    for (const code of ['glibcTooOld', 'timedOut', 'permissionDenied', 'hashMismatch', 'handshakeFailed'] as const) {
      const wrapper = mountTimeline(step({ step: 'failed', failure: { code, params: { found: '2.17', needed: '2.28' } } }));
      expect(wrapper.get('[role="alert"]').text()).not.toContain('connectFailure');
    }
    const glibc = mountTimeline(step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure: { code: 'glibcTooOld', params: { found: '2.17', needed: '2.28' } } }));
    expect(glibc.get('[role="alert"]').text()).toBe('prod runs glibc 2.17. Damocles needs 2.28 or newer.');
    const changed = mountTimeline(step({ step: 'failed', failure: { code: 'hostKeyChanged', params: { host: 'prod' } } }));
    expect(changed.findAll('button').map((button) => button.text())).not.toContain('Retry');
  });

  it('refuses a folder that is not private with its cause on a line of its own, Retry first, and no install folder field', () => {
    const failure = { code: 'folderNotPrivate' as const, params: { folder: '/home/ci/.damocles', exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 0 } };
    const wrapper = mountTimeline(step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure }));
    const alert = wrapper.get('[data-testid="connect-failure"]');
    expect(alert.attributes('data-code')).toBe('folderNotPrivate');
    expect(alert.get('[data-testid="failure-evidence"]').text()).toBe('Cause: /home/ci/.damocles/hooks.json can be changed by user bob (ACL).');
    expect(alert.text().startsWith('Another account on prod can change files in /home/ci/.damocles, so its server, settings and extensions may have been changed. Damocles did not start there.')).toBe(true);
    // each path is a run of its own, so an entry named in a right-to-left script reorders nothing beside it
    expect(alert.findAll('span[dir="ltr"].font-mono').map((path) => path.text())).toEqual(['/home/ci/.damocles', '/home/ci/.damocles/hooks.json']);
    expect(wrapper.find('input[aria-label="Install folder"]').exists()).toBe(false);
    const pending = mountTimeline(step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure: { code: 'repairPending', params: { folder: '/home/ci/.damocles', hosts: '' } } }));
    expect(pending.get('[data-testid="connect-failure"]').text()).toBe('A repair of /home/ci/.damocles is still needed, so Damocles did not start on prod. Make private and start fresh does it.');
    expect(pending.find('[data-testid="failure-evidence"]').exists()).toBe(false);
  });

  it('offers Make private and start fresh... first for a folder another account can change, a pending repair by its hosts, and an interrupted one', async () => {
    const actions = (wrapper: VueWrapper) => wrapper.get('[data-failure-actions]').findAll('button');
    const variants = (wrapper: VueWrapper) => actions(wrapper).map((button) => (button.classes('bg-primary') ? 'default' : button.classes('border') ? 'outline' : 'ghost'));
    const refusal = (failure: NonNullable<ConnectStepEvent['failure']>) => mountTimeline(step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure }));
    const write = refusal({ code: 'folderNotPrivate', params: { folder: '/home/ci/.damocles', exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 0 } });
    expect(actions(write).map((button) => button.text())).toEqual(['Make private and start fresh...', 'Retry', 'Show log', 'Edit host']);
    expect(variants(write)).toEqual(['default', 'outline', 'outline', 'ghost']);
    // the same border as Show log's, which the outline variant's own border does not show on the card tone
    for (const demoted of actions(write).slice(1, 3)) expect(demoted.classes()).toContain('border-(--d-border2)');
    await actions(write)[0]!.trigger('click');
    expect(write.emitted('repair')).toEqual([['write']]);
    const pending = (hosts: string) => refusal({ code: 'repairPending', params: { folder: '/home/ci/.damocles', hosts } });
    const two = pending('build-02 build-03');
    expect(two.get('[data-testid="connect-failure"]').text()).toBe('A repair of /home/ci/.damocles is not finished, so Damocles did not start on prod. build-02 and build-03 still run Damocles from the folder: finish the repair from there, or run it again here once Damocles has stopped on build-02 and build-03.');
    expect(two.find('[data-testid="failure-evidence"]').exists()).toBe(false);
    expect(actions(two).map((button) => button.text())).toEqual(['Make private and start fresh...', 'Retry', 'Show log', 'Edit host']);
    expect(variants(two)).toEqual(['default', 'outline', 'outline', 'ghost']);
    await actions(two)[0]!.trigger('click');
    expect(two.emitted('repair')).toEqual([['write']]);
    expect(pending('build-02').get('[data-testid="connect-failure"]').text()).toContain('build-02 still runs Damocles from the folder');
    const alone = pending('');
    expect(alone.get('[data-testid="connect-failure"]').text()).toBe('A repair of /home/ci/.damocles is still needed, so Damocles did not start on prod. Make private and start fresh does it.');
    expect(actions(alone).map((button) => button.text())).toEqual(['Make private and start fresh...', 'Retry', 'Show log', 'Edit host']);
    await actions(alone)[0]!.trigger('click');
    expect(alone.emitted('repair')).toEqual([['write']]);
  });

  it('offers Make private... first for a folder others can only read, with Retry and Show log outlined and Edit host last', async () => {
    const failure = { code: 'folderNotPrivate' as const, params: { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles', access: 'read', whoKind: 'group', whoName: 'developers', acl: 0, sshKeys: 0 } };
    const wrapper = mountTimeline(step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure }));
    expect(wrapper.get('[data-testid="connect-failure"]').text()).toBe('Other accounts on prod can read /home/ci/.damocles, so Damocles did not start there. Cause: /home/ci/.damocles can be read by group developers.');
    const buttons = wrapper.get('[data-failure-actions]').findAll('button');
    expect(buttons.map((button) => button.text())).toEqual(['Make private...', 'Retry', 'Show log', 'Edit host']);
    expect(buttons.map((button) => (button.classes('bg-primary') ? 'default' : button.classes('border') ? 'outline' : 'ghost'))).toEqual(['default', 'outline', 'outline', 'ghost']);
    await buttons[0]!.trigger('click');
    expect(wrapper.emitted('repair')).toEqual([['read']]);
  });

  it('asks for a secret in its step and answers with what the user typed', async () => {
    const wrapper = mountTimeline(step({ step: 'authenticating', visited: ['connecting', 'authenticating'], prompt: { promptId: 'p1', kind: 'secret', secretKind: 'password', text: 'deploy@10.0.0.7\'s password:' } }));
    await flushPromises();
    const field = wrapper.get('input[aria-label="Password"]');
    expect(field.attributes('type')).toBe('password');
    expect(document.activeElement).toBe(field.element);
    await field.setValue('hunter2');
    await wrapper.get('[data-testid="secret-prompt"]').trigger('submit');
    expect(wrapper.emitted('answer')).toEqual([['p1', 'hunter2', false]]);
    expect(wrapper.find('[data-testid="secret-remember"]').exists()).toBe(false);
  });

  it('masks every kind of secret, a code and an unknown prompt included, until the user shows it', async () => {
    for (const secretKind of ['password', 'passphrase', 'pin', 'otp', 'other'] as const) {
      const wrapper = mountTimeline(step({ step: 'authenticating', visited: ['connecting', 'authenticating'], prompt: { promptId: 'p1', kind: 'secret', secretKind, text: 'Enter PIN for authenticator:' } }));
      await flushPromises();
      const field = wrapper.get('[data-testid="secret-prompt"] input:not([role="checkbox"])');
      expect(field.attributes('type'), secretKind).toBe('password');
      const toggle = wrapper.get('[data-testid="secret-show"]');
      expect(toggle.attributes('type')).toBe('button');
      expect(toggle.attributes('aria-label')).toBe('Show typed text');
      expect(toggle.attributes('aria-pressed')).toBe('false');
      await toggle.trigger('click');
      expect(field.attributes('type'), secretKind).toBe('text');
      expect(toggle.attributes('aria-pressed')).toBe('true');
      expect(toggle.attributes('title')).toBe('Hide typed text');
      await toggle.trigger('click');
      expect(field.attributes('type'), secretKind).toBe('password');
      wrapper.unmount();
    }
  });

  it('labels a PIN field, and names the show toggle in en and el', async () => {
    const wrapper = mountTimeline(step({ step: 'authenticating', visited: ['connecting', 'authenticating'], prompt: { promptId: 'p1', kind: 'secret', secretKind: 'pin', text: 'Enter PIN for ED25519-SK key /home/ada/.ssh/id_ed25519_sk:' } }));
    await flushPromises();
    expect(wrapper.find('input[aria-label="PIN"]').exists()).toBe(true);
    for (const locale of ['en', 'el'] as const) {
      for (const key of ['pin', 'show', 'hide']) expect(shellI18n.global.te(`remote.timeline.secret.${key}`, locale), `${locale} ${key}`).toBe(true);
    }
  });

  it('offers Remember on this computer only when main does, unchecked, and answers with the choice', async () => {
    const asked = { promptId: 'p1', kind: 'secret' as const, secretKind: 'password' as const, text: "deploy@10.0.0.7's password:" };
    const wrapper = mountTimeline(step({ step: 'authenticating', visited: ['connecting', 'authenticating'], prompt: { ...asked, offerRemember: true } }));
    await flushPromises();
    const box = wrapper.get('[data-testid="secret-prompt"] [role="checkbox"]');
    expect(box.attributes('aria-checked')).toBe('false');
    expect(wrapper.get(`label[for="${box.attributes('id')}"]`).text()).toBe('Remember on this computer');
    await box.trigger('click');
    await wrapper.get('input[aria-label="Password"]').setValue('hunter2');
    await wrapper.get('[data-testid="secret-prompt"]').trigger('submit');
    expect(wrapper.emitted('answer')).toEqual([['p1', 'hunter2', true]]);
  });
});

describe('remote folder browser', () => {
  const LISTING: Extract<RemoteBrowseResult, { ok: true }> = { ok: true, path: '/srv', parent: '/', home: '/home/u', separator: '/', folders: [{ name: 'app', projectKey: 'ssh:h1|/srv/app' }, { name: 'backups' }, { name: 'billing' }, { name: 'reports' }] };
  async function mountBrowser(browse = vi.fn(async (path?: string): Promise<RemoteBrowseResult> => (path === '/srv/billing' ? { ...LISTING, path: '/srv/billing', parent: '/srv', folders: [] } : LISTING))) {
    const wrapper = track(mount(RemoteFolderBrowser, { props: { hostName: 'prod', recentFolders: ['/srv/app'], browse }, global, attachTo: document.body }));
    await flushPromises();
    return { wrapper, browse };
  }
  const list = (wrapper: VueWrapper) => wrapper.get('[role="listbox"]');
  const active = (wrapper: VueWrapper) => wrapper.find(`#${CSS.escape(list(wrapper).attributes('aria-activedescendant') ?? '-')}`);

  it('lists the folders in a focused listbox and marks the one that is already a project', async () => {
    const { wrapper } = await mountBrowser();
    expect(document.activeElement).toBe(list(wrapper).element);
    expect(list(wrapper).attributes('aria-label')).toBe('Folders');
    const options = wrapper.findAll('[role="option"]');
    expect(options.map((option) => option.text())).toEqual(['appAlready a project', 'backups', 'billing', 'reports']);
    expect(options[0]!.attributes('data-project-key')).toBe('ssh:h1|/srv/app');
    expect(options.slice(1).every((option) => option.find('[data-testid="already-project"]').exists() === false)).toBe(true);
    // a double-click enters the folder, never selects its name
    expect(options.every((option) => option.classes('select-none'))).toBe(true);
    expect(wrapper.findAll('nav[aria-label="Path"] button').map((button) => button.text())).toEqual(['/', 'srv']);
  });

  it('jumps by type-ahead: a prefix typed quickly, and a repeated letter cycles', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { wrapper } = await mountBrowser();
      await list(wrapper).trigger('keydown', { key: 'b' });
      expect(active(wrapper).text()).toBe('backups');
      await list(wrapper).trigger('keydown', { key: 'b' });
      expect(active(wrapper).text()).toBe('billing');
      vi.advanceTimersByTime(600);
      await list(wrapper).trigger('keydown', { key: 'r' });
      expect(active(wrapper).text()).toBe('reports');
      vi.advanceTimersByTime(600);
      await list(wrapper).trigger('keydown', { key: 'b' });
      await list(wrapper).trigger('keydown', { key: 'i' });
      expect(active(wrapper).text()).toBe('billing');
      expect(active(wrapper).attributes('aria-selected')).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('picks the folder that is already a project, which main selects instead of adding it again', async () => {
    const { wrapper } = await mountBrowser();
    await list(wrapper).trigger('keydown', { key: 'a' });
    await list(wrapper).trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('pick')).toEqual([['/srv/app']]);
  });

  it('enters a folder on double-click and opens the current folder when nothing is selected', async () => {
    const { wrapper, browse } = await mountBrowser();
    await wrapper.findAll('[role="option"]')[2]!.trigger('dblclick');
    await flushPromises();
    expect(browse).toHaveBeenLastCalledWith('/srv/billing');
    expect(wrapper.get('[data-testid="folder-target"]').text()).toBe('/srv/billing');
    await wrapper.findAll('button').find((button) => button.text() === 'Open')!.trigger('click');
    expect(wrapper.emitted('pick')).toEqual([['/srv/billing']]);
  });

  it('shows the newest listing asked for, whichever answers last, and stays busy until it answers', async () => {
    const answers = new Map<string, (result: RemoteBrowseResult) => void>();
    const browse = vi.fn((path?: string): Promise<RemoteBrowseResult> => (path === undefined ? Promise.resolve(LISTING) : new Promise((resolve) => answers.set(path, resolve))));
    const { wrapper } = await mountBrowser(browse);
    const target = () => wrapper.get('[data-testid="folder-target"]').text();
    const listingOf = (path: string, parent: string): RemoteBrowseResult => ({ ...LISTING, path, parent, folders: [] });
    await wrapper.findAll('[role="option"]')[1]!.trigger('dblclick');
    await wrapper.findAll('[role="option"]')[2]!.trigger('dblclick');
    answers.get('/srv/backups')!(listingOf('/srv/backups', '/srv'));
    await flushPromises();
    expect(target()).toBe('/srv');
    expect(list(wrapper).attributes('aria-busy')).toBe('true');
    answers.get('/srv/billing')!(listingOf('/srv/billing', '/srv'));
    await flushPromises();
    expect(target()).toBe('/srv/billing');
    expect(list(wrapper).attributes('aria-busy')).toBeUndefined();
    // the newer request answers first; the older answer that follows changes nothing
    const crumbs = () => wrapper.findAll('nav[aria-label="Path"] button');
    await crumbs()[0]!.trigger('click');
    await crumbs()[1]!.trigger('click');
    answers.get('/srv')!(LISTING);
    await flushPromises();
    expect(target()).toBe('/srv');
    answers.get('/')!(listingOf('/', ''));
    await flushPromises();
    expect(target()).toBe('/srv');
    expect(list(wrapper).attributes('aria-busy')).toBeUndefined();
  });

  it('lists again once its host is back after a listing that failed, and keeps a listing that worked', async () => {
    const browse = vi.fn(async (): Promise<RemoteBrowseResult> => LISTING).mockResolvedValueOnce({ ok: false, error: 'notConnected' });
    const wrapper = track(mount(RemoteFolderBrowser, { props: { hostName: 'prod', recentFolders: [], browse, connected: false }, global, attachTo: document.body }));
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('prod is not connected.');
    await wrapper.setProps({ connected: true });
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.findAll('[role="option"]')).toHaveLength(4);
    await wrapper.setProps({ connected: false });
    await wrapper.setProps({ connected: true });
    await flushPromises();
    expect(browse).toHaveBeenCalledTimes(2);
  });

  it('names the folder and the helper macOS needs Full Disk Access for', async () => {
    const { wrapper } = await mountBrowser(vi.fn(async (path?: string): Promise<RemoteBrowseResult> => (path === '/Users/u/Documents' ? { ok: false, error: 'eperm-privacy', folder: '/Users/u/Documents' } : { ...LISTING, path: '/Users/u', folders: [{ name: 'Documents' }] })));
    await wrapper.get('[role="option"]').trigger('dblclick');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('macOS kept Damocles out of /Users/u/Documents. To open folders there, give /usr/libexec/sshd-keygen-wrapper Full Disk Access in System Settings, Privacy & Security, on that Mac.');
  });
});

describe('install folder field', () => {
  it('filters the folder browser on Enter without saving the path box', async () => {
    const save = vi.fn(async () => ({ ok: true as const }));
    const browse = vi.fn(async (): Promise<RemoteBrowseResult> => ({ ok: true, path: '/srv', parent: '/', home: '/home/u', separator: '/', folders: [{ name: 'opt' }] }));
    const wrapper = track(mount(InstallFolderField, { props: { current: '/srv/damocles', hostName: 'prod', save, browse }, global, attachTo: document.body }));
    await wrapper.get('[data-testid="install-folder-browse"]').trigger('click');
    await flushPromises();
    const filter = wrapper.get<HTMLInputElement>('[data-testid="install-folder-browser"] input[aria-label="Filter folders"]');
    await filter.setValue('op');
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    filter.element.dispatchEvent(enter);
    await flushPromises();
    // no form holds the filter, so Enter in it submits nothing
    expect(filter.element.form).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="install-folder-browser"]').exists()).toBe(true);
    await wrapper.get('[data-testid="install-folder-form"]').trigger('submit');
    expect(save).toHaveBeenCalledWith('/srv/damocles');
  });
});

describe('remote paths', () => {
  it('joins and splits POSIX and Windows paths at their own separator and root', () => {
    expect(childPath('/', 'srv', '/')).toBe('/srv');
    expect(childPath('/srv', 'app', '/')).toBe('/srv/app');
    expect(childPath('C:\\', 'Users', '\\')).toBe('C:\\Users');
    expect(breadcrumbs('/srv/app', '/')).toEqual([{ label: '/', path: '/' }, { label: 'srv', path: '/srv' }, { label: 'app', path: '/srv/app' }]);
    expect(breadcrumbs('C:\\Users\\u', '\\')).toEqual([{ label: 'C:\\', path: 'C:\\' }, { label: 'Users', path: 'C:\\Users' }, { label: 'u', path: 'C:\\Users\\u' }]);
  });
});

describe('host card', () => {
  it('shows a used-up watch limit with the inotify command, the probe notices, and warns about a clock skew past 2 minutes either way', () => {
    const views = hostNotices({ name: 'prod', notices: [{ code: 'watchLimit', params: { project: 'billing', suggested: 524288, limit: 8192 } }, { code: 'noGitBash', params: {} }], clockSkewMs: -185_000 }, t, 'en');
    expect(views).toEqual([
      { key: 'watchLimit', text: 'prod ran out of file watches for billing, so changes in some of its folders are not shown. Damocles changes nothing; to raise the limit, run:', command: 'sudo sysctl fs.inotify.max_user_watches=524288' },
      { key: 'noGitBash', text: 'Git Bash is not installed on prod, so the agent\'s Bash tool is unavailable there. The PowerShell tool still works.' },
      { key: 'clockSkew', text: 'prod\'s clock is 3 minutes behind this computer\'s. Sign-ins and file times may be wrong.' },
    ]);
    expect(hostNotices({ name: 'prod', notices: [], clockSkewMs: 119_000 }, t, 'en')).toEqual([]);
  });

  it('says when the host forwards the agent and no agent answers on this computer, in English and Greek', () => {
    const notice = () => hostNotices({ name: 'prod', notices: [{ code: 'agentNotRunning', params: {} }] }, t, shellI18n.global.locale.value);
    expect(notice()).toEqual([{ key: 'agentNotRunning', text: 'Forward my SSH agent is on, but no SSH agent answers on this computer, so git on prod cannot use your local keys. Start the agent, then connect again.' }]);
    shellI18n.global.locale.value = 'el';
    expect(notice()[0]!.text).toBe('Η Προώθηση του SSH agent μου είναι ενεργή, αλλά κανένας SSH agent δεν απαντά σε αυτόν τον υπολογιστή, οπότε το git στο prod δεν μπορεί να χρησιμοποιήσει τα τοπικά σας κλειδιά. Ξεκινήστε τον agent και συνδεθείτε ξανά.');
  });

  it('names the other machines sharing the home, with the plural for several, in English and Greek', () => {
    const shared = (hosts: string) => hostNotices({ name: 'prod', notices: [{ code: 'sharedHome', params: { hosts } }] }, t, shellI18n.global.locale.value);
    expect(shared('lab-03')).toEqual([{ key: 'sharedHome', text: 'lab-03 also runs Damocles in this home. Chats and memories are shared between them.' }]);
    expect(shared(['lab-03', 'lab-04', 'lab-05'].join(SHARED_HOME_SEPARATOR))[0]!.text).toBe('lab-03, lab-04, and lab-05 also run Damocles in this home. Chats and memories are shared between them.');
    shellI18n.global.locale.value = 'el';
    expect(shared('lab-03')[0]!.text).toBe('Το lab-03 εκτελεί επίσης το Damocles σε αυτόν τον αρχικό φάκελο. Οι συνομιλίες και οι μνήμες είναι κοινές μεταξύ τους.');
    expect(shared(['lab-03', 'lab-04'].join(SHARED_HOME_SEPARATOR))[0]!.text).toBe('Τα lab-03 και lab-04 εκτελούν επίσης το Damocles σε αυτόν τον αρχικό φάκελο. Οι συνομιλίες και οι μνήμες είναι κοινές μεταξύ τους.');
  });

  const mountCard = (rename = vi.fn(async (name: string): Promise<NameCheck> => ({ ok: true, name }))) => track(mount(HostCard, {
    props: { host: PROD, runs: [{ id: 'r1', title: 'npm run dev', state: 'running' as const, canOpen: false }, { id: 'r2', title: 'htop', state: 'background' as const, canOpen: true }], checkName: vi.fn(async (name: string): Promise<NameCheck> => (name === 'staging' ? { ok: false, reason: 'taken', clashWith: 'staging' } : { ok: true, name })), rename, setInstallFolder: vi.fn(async () => ({ ok: true as const })), browse: vi.fn(async () => undefined), allowBackgroundWork: vi.fn(async () => ({ result: 'enabled' as const })) },
    global,
    attachTo: document.body,
  }));

  it('shows a folder that is not private on the card with its cause, and no install folder field', async () => {
    const wrapper = mountCard();
    await wrapper.setProps({ host: { ...PROD, connection: 'failed', failure: { code: 'folderNotPrivate', params: { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles', access: 'read', whoKind: 'group', whoName: 'developers', acl: 0, sshKeys: 0 } } } });
    const failure = wrapper.get('[data-testid="host-card-failure"]');
    expect(failure.text().startsWith('Other accounts on prod can read /home/ci/.damocles, so Damocles did not start there.')).toBe(true);
    expect(failure.get('[data-testid="failure-evidence"]').text()).toBe('Cause: /home/ci/.damocles can be read by group developers.');
    expect(failure.findAll('span[dir="ltr"].font-mono').map((path) => path.text())).toEqual(['/home/ci/.damocles', '/home/ci/.damocles']);
    expect(wrapper.find('input[aria-label="Install folder"]').exists()).toBe(false);
  });

  it('puts Make private... under a read refusal on the card and turns Reconnect outline', async () => {
    const wrapper = mountCard();
    const reconnect = () => wrapper.get('[data-testid="host-card-connect"]');
    await wrapper.setProps({ host: { ...PROD, connection: 'failed', failure: { code: 'refused', params: {} } } });
    expect(reconnect().classes('border')).toBe(false);
    expect(wrapper.find('[data-testid="host-card-repair"]').exists()).toBe(false);
    await wrapper.setProps({ host: { ...PROD, connection: 'failed', failure: { code: 'folderNotPrivate', params: { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles', access: 'read', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 0 } } } });
    const repair = wrapper.get('[data-testid="host-card-repair"]');
    expect(repair.text()).toBe('Make private...');
    expect(repair.find('svg.lucide-lock').exists()).toBe(true);
    // it follows the failure line, before anything else the card shows
    expect(wrapper.get('[data-testid="host-card-failure"]').element.nextElementSibling).toBe(repair.element);
    expect(reconnect().text()).toBe('Reconnect');
    expect(reconnect().classes('border')).toBe(true);
    await repair.trigger('click');
    expect(wrapper.emitted('repair')).toEqual([['read']]);
  });

  it('puts Make private and start fresh... under a write refusal and a pending repair on the card, and turns Reconnect outline', async () => {
    const wrapper = mountCard();
    const reconnect = () => wrapper.get('[data-testid="host-card-connect"]');
    await wrapper.setProps({ host: { ...PROD, connection: 'failed', failure: { code: 'folderNotPrivate', params: { folder: '/home/ci/.damocles', exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 0 } } } });
    expect(wrapper.get('[data-testid="host-card-failure"]').text().startsWith('Another account on prod can change files in /home/ci/.damocles')).toBe(true);
    expect(wrapper.get('[data-testid="failure-evidence"]').text()).toBe('Cause: /home/ci/.damocles/hooks.json can be changed by user bob (ACL).');
    const repair = wrapper.get('[data-testid="host-card-repair"]');
    expect(repair.text()).toBe('Make private and start fresh...');
    expect(repair.find('svg.lucide-folder-lock').exists()).toBe(true);
    expect(wrapper.get('[data-testid="host-card-failure"]').element.nextElementSibling).toBe(repair.element);
    expect(reconnect().classes('border')).toBe(true);
    await repair.trigger('click');
    expect(wrapper.emitted('repair')).toEqual([['write']]);
    await wrapper.setProps({ host: { ...PROD, connection: 'failed', failure: { code: 'repairPending', params: { folder: '/home/ci/.damocles', hosts: '' } } } });
    expect(wrapper.get('[data-testid="host-card-repair"]').text()).toBe('Make private and start fresh...');
    expect(reconnect().classes('border')).toBe(true);
    await wrapper.get('[data-testid="host-card-repair"]').trigger('click');
    expect(wrapper.emitted('repair')).toEqual([['write'], ['write']]);
  });

  it('renames in place: Escape restores the old name, a clash shakes and stays open, Enter saves', async () => {
    const rename = vi.fn(async (name: string): Promise<NameCheck> => ({ ok: true, name }));
    const wrapper = mountCard(rename);
    await wrapper.get('button[aria-label="Rename prod"]').trigger('click');
    await flushPromises();
    const field = () => wrapper.get<HTMLInputElement>('input[aria-label="Host name"]');
    expect(document.activeElement).toBe(field().element);
    await field().setValue('prod-x');
    await field().trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('input[aria-label="Host name"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="host-card-name"]').text()).toBe('prod');
    expect(rename).not.toHaveBeenCalled();
    await wrapper.get('button[aria-label="Rename prod"]').trigger('click');
    await flushPromises();
    await field().setValue('staging');
    await field().trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(field().classes()).toContain('d-shake');
    expect(wrapper.get('[role="alert"]').text()).toBe('Another host is already called staging');
    expect(rename).not.toHaveBeenCalled();
    await field().setValue('prod-1');
    await field().trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(rename).toHaveBeenCalledWith('prod-1');
    expect(wrapper.find('input[aria-label="Host name"]').exists()).toBe(false);
  });

  it('keeps the card named by the host while its heading is the name field', async () => {
    const wrapper = mountCard();
    const section = wrapper.get('[data-testid="host-card"]');
    await wrapper.get('button[aria-label="Rename prod"]').trigger('click');
    await flushPromises();
    const label = document.getElementById(section.attributes('aria-labelledby')!);
    expect(label?.textContent).toBe('prod');
    expect(label?.classList.contains('sr-only')).toBe(true);
  });

  it('says in place that a rename was not saved when main\'s call fails, keeping the field open', async () => {
    const wrapper = mountCard(vi.fn(async (): Promise<NameCheck> => {
      throw new Error('store write failed');
    }));
    await wrapper.get('button[aria-label="Rename prod"]').trigger('click');
    await flushPromises();
    const field = wrapper.get<HTMLInputElement>('input[aria-label="Host name"]');
    await field.setValue('prod-1');
    await field.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(wrapper.get('[data-testid="host-name-error"]').text()).toBe('The name could not be saved. Try again.');
    expect(wrapper.find('input[aria-label="Host name"]').exists()).toBe(true);
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(wrapper.get('[data-testid="host-name-error"]').text()).toBe('Δεν ήταν δυνατή η αποθήκευση του ονόματος. Δοκιμάστε ξανά.');
  });

  it('says in its Safety section whether the host gets the SSH agent, and nothing for a host the agent cannot reach', async () => {
    const wrapper = mountCard();
    expect(wrapper.find('[data-testid="host-card-agent"]').exists()).toBe(false);
    await wrapper.setProps({ host: { ...PROD, agentForwarding: false } });
    expect(wrapper.get('[data-testid="host-card-agent"]').text()).toBe('Does not forward your SSH agent');
    await wrapper.setProps({ host: { ...PROD, kind: 'container', agentForwarding: true, container: { origin: 'attach', state: 'running', engine: 'docker', containerName: 'web', user: 'root' } } });
    expect(wrapper.get('[data-testid="host-card-safety"] [data-testid="host-card-agent"]').text()).toBe('Forwards your SSH agent');
    shellI18n.global.locale.value = 'el';
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="host-card-agent"]').text()).toBe('Προωθεί τον SSH agent σας');
  });

  it('draws an uncolored host\'s icon muted, as its badge is, and a colored one in its tone', async () => {
    const wrapper = mountCard();
    expect(wrapper.get('[data-testid="host-card-icon"]').classes()).toContain('d-tone-muted');
    await wrapper.setProps({ host: { ...PROD, color: 'danger' } });
    expect(wrapper.get('[data-testid="host-card-icon"]').classes()).toContain('d-hue-red');
    await wrapper.setProps({ host: { ...PROD, color: canonicalHostColor('#00809a99')! } });
    const icon = wrapper.get<HTMLElement>('[data-testid="host-card-icon"]');
    expect(icon.classes()).toContain('d-tone-custom');
    expect(icon.element.style.getPropertyValue('--host-rgb')).toBe('0 128 154');
  });

  it('shows a control or bidi character in a device name or a run title as its escape', () => {
    const wrapper = track(mount(HostCard, {
      props: { host: { ...PROD, connection: 'connected', devices: [{ deviceName: 'LAP\u202ETOP', self: true }] }, runs: [{ id: 'r1', title: 'top\u202Egol', state: 'running' as const, canOpen: false }], checkName: vi.fn(), rename: vi.fn(), setInstallFolder: vi.fn(), browse: vi.fn(), allowBackgroundWork: vi.fn() },
      global,
    }));
    expect(wrapper.get('[data-testid="host-device"]').text()).toContain('LAP\\u{202E}TOP');
    expect(wrapper.get('[data-testid="host-run"]').text()).toContain('top\\u{202E}gol');
    expect(wrapper.get('[data-testid="host-run"] button').attributes('aria-label')).toBe('Kill top\\u{202E}gol');
  });

  it('shows a used-up watch limit as a notice naming the project, with the sysctl command as code', () => {
    const wrapper = track(mount(HostCard, {
      props: { host: { ...PROD, connection: 'connected', notices: [{ code: 'watchLimit', params: { project: 'billing', suggested: 524288 } }] }, runs: [], checkName: vi.fn(), rename: vi.fn(), setInstallFolder: vi.fn(), browse: vi.fn(), allowBackgroundWork: vi.fn() },
      global,
    }));
    const notice = wrapper.get('[data-testid="host-notice"]');
    expect(notice.attributes('data-code')).toBe('watchLimit');
    expect(notice.text()).toContain('prod ran out of file watches for billing');
    expect(notice.get('code').text()).toBe('sudo sysctl fs.inotify.max_user_watches=524288');
  });

  it('shows the machines sharing the home as a notice with the people icon', () => {
    const wrapper = track(mount(HostCard, {
      props: { host: { ...PROD, connection: 'connected', notices: [{ code: 'sharedHome', params: { hosts: 'lab-03' } }] }, runs: [], checkName: vi.fn(), rename: vi.fn(), setInstallFolder: vi.fn(), browse: vi.fn(), allowBackgroundWork: vi.fn() },
      global,
    }));
    const notice = wrapper.get('[data-testid="host-notice"]');
    expect(notice.attributes('data-code')).toBe('sharedHome');
    expect(notice.text()).toBe('lab-03 also runs Damocles in this home. Chats and memories are shared between them.');
    expect(notice.find('svg.lucide-users').exists()).toBe(true);
    expect(notice.find('code').exists()).toBe(false);
  });

  it('lists the running terminals with Kill on each and Open on one this device can show, and asks for the log', async () => {
    const wrapper = mountCard();
    const rows = wrapper.findAll('[data-testid="host-run"]');
    expect(rows.map((row) => row.findAll('button').map((button) => [button.attributes('aria-label'), button.text()]))).toEqual([
      [['Kill npm run dev', 'Kill']],
      [['Open htop', 'Open'], ['Kill htop', 'Kill']],
    ]);
    await wrapper.get('button[aria-label="Kill npm run dev"]').trigger('click');
    expect(wrapper.emitted('kill')).toEqual([['r1']]);
    await wrapper.get('button[aria-label="Open htop"]').trigger('click');
    expect(wrapper.emitted('openRun')).toEqual([['r2']]);
    await wrapper.findAll('button').find((button) => button.text() === 'Show log')!.trigger('click');
    expect(wrapper.emitted('showLog')).toHaveLength(1);
  });
});

describe('connect dialog', () => {
  let api: FakeOverlayApi;
  beforeEach(() => {
    api = fakeOverlayApi();
    FakeResizeObserver.instances = [];
  });

  async function openConnect(request: Partial<Extract<OverlayRequest, { kind: 'connect' }>> = {}): Promise<VueWrapper> {
    const wrapper = track(mount(OverlayApp, {
      props: { api, settingsBridge: createOverlaySettingsBridge(api) },
      global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
      attachTo: document.body,
    }));
    await flushPromises();
    api.request('c1', { kind: 'connect', hosts: [PROD], distros: [], sshConfigAliases: ['lab'], ...request });
    await flushPromises();
    await flushPromises();
    return wrapper;
  }
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  // cancelable as a real key is: reka closes a dialog whose Escape nobody prevented
  const press = (key: string): void => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('opens on the host list with the search box focused, cards for saved hosts and ssh aliases, and arrow keys between them', async () => {
    await openConnect();
    expect(dialog().getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Connect to host');
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Search hosts or enter a new one'));
    const cards = [...dialog().querySelectorAll<HTMLElement>('[data-connect-card]')];
    // a saved host's card is named by its content: axe reads its parts with no space between them, which no aria-label can contain
    expect(cards.map((card) => card.getAttribute('aria-label') ?? contentName(card))).toEqual([
      'prod deploy@10.0.0.7:22 Not connected',
      'lab, from ~/.ssh/config',
      'Open a folder in a container Reads .devcontainer/devcontainer.json',
      'Attach to a running container On this computer or an SSH host',
    ]);
    press('ArrowDown');
    expect(document.activeElement).toBe(cards[0]);
    press('ArrowDown');
    expect(document.activeElement).toBe(cards[1]);
    press('ArrowUp');
    press('ArrowUp');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search hosts or enter a new one');
  });

  it('names each card\'s state as main publishes it, with the phrase its update pip shows, on saved hosts, distros and containers', async () => {
    const outdated = { source: 'otherProtocol', phase: 'appOutdated', outdated: 'runs', serverVersion: '3.9.0', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 0, terminalsSurvive: true, waitingSince: 0 } as const;
    const offer = { ...outdated, phase: 'offer', outdated: undefined, serverVersion: '3.7.0', targetVersion: '3.9.0', runningAgents: 1 } as const;
    const wsl: HostCardInfo = { ...PROD, hostId: 'w1', kind: 'wsl', name: 'ubuntu', destinationLabel: 'Ubuntu-24.04', update: offer, wsl: { distro: 'Ubuntu-24.04', version: 2, state: 'running', isDefault: false } };
    const container: HostCardInfo = { ...PROD, hostId: 'c1', kind: 'container', name: 'api-shell', destinationLabel: 'api', update: outdated, container: { origin: 'attach', state: 'running', engine: 'docker', containerName: 'api', user: 'root' } };
    // main publishes a host whose daemon is of another protocol as not connected
    await openConnect({ hosts: [{ ...PROD, update: outdated }, wsl, container], distros: [{ distro: 'Ubuntu-24.04', state: 'running', version: 2, isDefault: false, hostId: 'w1' }] });
    const card = (testId: string): HTMLElement => dialog().querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
    expect(contentName(card('host-card-button'))).toBe('prod deploy@10.0.0.7:22 Not connected, update this app');
    expect(contentName(card('distro-card'))).toBe('ubuntu Ubuntu-24.04 · WSL 2 · Not connected, update pending');
    expect(contentName(card('container-card'))).toBe('api-shell Attach · Not connected, update this app');
    for (const [testId, pip] of [['host-card-button', 'diamond'], ['distro-card', 'circle'], ['container-card', 'diamond']] as const) {
      expect(card(testId).querySelector('[data-testid="host-update-pip"]')?.getAttribute('data-pip')).toBe(pip);
      expect(card(testId).querySelector('[data-testid="host-status-dot"]')?.getAttribute('data-shape')).toBe('offline');
    }
    // a published failure reads as one on the dot and in the name alike
    api.connectHosts([{ ...PROD, connection: 'failed', update: outdated }]);
    await flushPromises();
    expect(contentName(card('host-card-button'))).toBe('prod deploy@10.0.0.7:22 Couldn\'t connect, update this app');
    expect(card('host-card-button').querySelector('[data-testid="host-status-dot"]')?.getAttribute('data-shape')).toBe('failed');
  });

  it('tints a saved host\'s card icon with its custom color', async () => {
    await openConnect({ hosts: [{ ...PROD, color: canonicalHostColor('#00809a99')! }] });
    const icon = dialog().querySelector<HTMLElement>('[data-connect-card] .d-tone-custom')!;
    expect(icon.style.getPropertyValue('--host-rgb')).toBe('0 128 154');
    expect(icon.style.getPropertyValue('--host-alpha')).toBe('0.6');
  });

  it('staggers the first 8 cards 40 ms apart, saved hosts, aliases then the dev container cards, and enters every later card with the eighth', async () => {
    const hosts = Array.from({ length: 6 }, (_, index) => ({ ...PROD, hostId: `h${index}`, name: `prod-${index}` }));
    await openConnect({ hosts, sshConfigAliases: ['a', 'b', 'c', 'd'] });
    const delays = [...dialog().querySelectorAll<HTMLElement>('.host-card')].map((card) => card.style.getPropertyValue('--card-index'));
    expect(delays).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '7', '7', '7', '7']);
  });

  it('parses a typed host live, shows its options as written and names a refused option', async () => {
    vi.mocked(api.parseHost).mockImplementation(async (input: string) => (input.includes('-F')
      ? opened({ ok: false as const, refused: '-F', reason: 'option' as const })
      : opened({ ok: true as const, destinationLabel: 'deploy@10.0.0.9', options: [{ name: '-J', value: 'jump@bastion:2222' }], prefillName: '10.0.0.9', nameCheck: { ok: true as const, name: '10.0.0.9' } })));
    await openConnect();
    const search = dialog().querySelector<HTMLInputElement>('input')!;
    search.value = 'ssh -J jump@bastion:2222 deploy@10.0.0.9';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-card"]')!.textContent).toContain('Connect to deploy@10.0.0.9');
    expect([...dialog().querySelectorAll('[data-testid="parsed-options"] li')].map((item) => item.textContent?.trim())).toEqual(['-J jump@bastion:2222']);
    search.value = 'ssh -F /tmp/x deploy@10.0.0.9';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-card"]')).toBeNull();
    expect(dialog().querySelector('[role="alert"]')!.textContent!.trim()).toBe('-F is not allowed. Damocles passes only -l, -p, -i, -J, -4, -6, -C and allowed -o options to ssh.');
  });

  it('opens with a query main filled in as if typed, its new host offered and nothing started', async () => {
    vi.mocked(api.parseHost).mockImplementation(async () => opened({ ok: true as const, destinationLabel: 'deploy@10.0.7.12', options: [], prefillName: '10.0.7.12', nameCheck: { ok: true as const, name: '10.0.7.12' } }));
    await openConnect({ query: 'deploy@10.0.7.12' });
    expect(dialog().querySelector<HTMLInputElement>('input')!.value).toBe('deploy@10.0.7.12');
    expect(api.parseHost).toHaveBeenCalledExactlyOnceWith('deploy@10.0.7.12');
    expect(dialog().querySelector('[data-testid="new-host-card"]')!.textContent).toContain('Connect to deploy@10.0.7.12');
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Search hosts or enter a new one'));
    expect(api.startConnect).not.toHaveBeenCalled();
  });

  it('holds back a missing value while the typed text still matches a card, and shows a refused value at once', async () => {
    let reason: 'missing' | 'value' = 'missing';
    vi.mocked(api.parseHost).mockImplementation(async () => opened({ ok: false as const, refused: 'Port', reason }));
    await openConnect();
    const search = dialog().querySelector<HTMLInputElement>('input')!;
    search.value = 'deploy@10.0.0.7';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-refused"]')).toBeNull();
    reason = 'value';
    search.value = 'deploy@10.0.0.';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-refused"]')!.textContent!.trim()).toBe('The value given to Port is not allowed.');
  });

  it('names a new host before saving it, prefilled, and starts the attempt with the name main accepted', async () => {
    vi.mocked(api.parseHost).mockResolvedValue(opened({ ok: true as const, destinationLabel: 'deploy@10.0.0.9', options: [], prefillName: '10.0.0.9', nameCheck: { ok: true as const, name: '10.0.0.9' } }));
    vi.mocked(api.checkHostName).mockImplementation(async (name: string) => opened(name.trim().toLowerCase() === 'prod' ? { ok: false as const, reason: 'taken' as const, clashWith: 'prod' } : { ok: true as const, name: name.trim() }));
    await openConnect();
    const search = dialog().querySelector<HTMLInputElement>('input')!;
    search.value = 'deploy@10.0.0.9';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    dialog().querySelector<HTMLElement>('[data-testid="new-host-card"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('input[aria-label="Name"]')).not.toBeNull());
    const name = dialog().querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    expect(name.value).toBe('10.0.0.9');
    await vi.waitFor(() => expect(document.activeElement).toBe(name));
    name.value = 'Prod';
    name.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('Another host is already called prod');
    name.value = 'billing-prod';
    name.dispatchEvent(new Event('input'));
    // main pushes the new attempt's first step before it answers the start
    vi.mocked(api.startConnect).mockImplementationOnce(async () => {
      api.connectStep(step({ attemptId: 'attempt-1', hostId: 'host-new' }));
      return opened({ ok: true as const, attemptId: 'attempt-1', hostId: 'host-new' });
    });
    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(api.startConnect).toHaveBeenCalledWith({ input: 'deploy@10.0.0.9', name: 'billing-prod' }));
    await vi.waitFor(() => expect(dialog().querySelector('[role="progressbar"]')).not.toBeNull());
  });

  it('offers a new host only for the text in the box now, never the parse of what was typed before', async () => {
    const pending = new Map<string, (result: PopupAnswer<HostParseResult>) => void>();
    vi.mocked(api.parseHost).mockImplementation((input: string) => new Promise((resolve) => pending.set(input, resolve)));
    const parsedAs = (destination: string) => opened({ ok: true as const, destinationLabel: destination, options: [], prefillName: destination, nameCheck: { ok: true as const, name: destination } });
    await openConnect();
    const search = dialog().querySelector<HTMLInputElement>('input')!;
    const type = (text: string) => {
      search.value = text;
      search.dispatchEvent(new Event('input'));
    };
    type('deploy@10.0.0.9');
    await flushPromises();
    pending.get('deploy@10.0.0.9')!(parsedAs('deploy@10.0.0.9'));
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-card"]')!.textContent).toContain('deploy@10.0.0.9');
    type('deploy@10.0.0.99');
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-card"]')).toBeNull();
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(dialog().querySelector('input[aria-label="Name"]')).toBeNull();
    pending.get('deploy@10.0.0.99')!(parsedAs('deploy@10.0.0.99'));
    await flushPromises();
    expect(dialog().querySelector('[data-testid="new-host-card"]')!.textContent).toContain('deploy@10.0.0.99');
  });

  it('opens a saved host\'s card with its name field open from the failed timeline\'s Edit host, and a new host\'s typed text from it', async () => {
    vi.mocked(api.startConnect).mockResolvedValue(opened({ ok: true as const, attemptId: 'a1', hostId: 'h1' }));
    await openConnect({ hostId: 'h1' });
    api.connectStep(step({ step: 'failed', failure: { code: 'refused', params: {} } }));
    await vi.waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe('Retry'));
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Edit host')!.click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Host name'));
    expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull();
    expect(api.hostRuns).toHaveBeenCalledWith('h1');

    vi.mocked(api.parseHost).mockResolvedValue(opened({ ok: true as const, destinationLabel: 'deploy@10.0.0.9', options: [], prefillName: '10.0.0.9', nameCheck: { ok: true as const, name: '10.0.0.9' } }));
    vi.mocked(api.startConnect).mockResolvedValue(opened({ ok: true as const, attemptId: 'a2', hostId: 'h2' }));
    dialog().querySelector<HTMLInputElement>('input[aria-label="Host name"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Back')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('input[aria-label="Search hosts or enter a new one"]')).not.toBeNull());
    const search = dialog().querySelector<HTMLInputElement>('input[aria-label="Search hosts or enter a new one"]')!;
    search.value = 'deploy@10.0.0.9';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    dialog().querySelector<HTMLElement>('[data-testid="new-host-card"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('input[aria-label="Name"]')).not.toBeNull());
    dialog().querySelector<HTMLInputElement>('input[aria-label="Name"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(api.startConnect).toHaveBeenLastCalledWith({ input: 'deploy@10.0.0.9', name: '10.0.0.9' }));
    api.connectStep(step({ attemptId: 'a2', hostId: 'h2', step: 'failed', failure: { code: 'refused', params: {} } }));
    await vi.waitFor(() => expect([...dialog().querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Edit host')).toBe(true));
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Edit host')!.click();
    await vi.waitFor(() => expect(dialog().querySelector<HTMLInputElement>('input[aria-label="Search hosts or enter a new one"]')?.value).toBe('deploy@10.0.0.9'));
  });

  it('runs a saved host\'s attempt in the timeline, and Escape cancels it and closes the dialog', async () => {
    vi.mocked(api.startConnect).mockResolvedValue(opened({ ok: true as const, attemptId: 'a1', hostId: 'h1' }));
    await openConnect({ hostId: 'h1' });
    expect(api.startConnect).toHaveBeenCalledWith({ hostId: 'h1' });
    api.connectStep(step({ step: 'authenticating', visited: ['connecting', 'authenticating'] }));
    await vi.waitFor(() => expect(dialog().querySelector('[role="progressbar"]')).not.toBeNull());
    expect(dialog().querySelector('[role="progressbar"]')!.getAttribute('aria-valuetext')).toBe('Authenticating');
    press('Escape');
    await flushPromises();
    expect(api.cancelConnect).toHaveBeenCalledWith('a1');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  it('moves focus from the vanished Cancel to the failed step\'s first action', async () => {
    vi.mocked(api.startConnect).mockImplementation(async () => {
      api.connectStep(step({}));
      return opened({ ok: true as const, attemptId: 'a1', hostId: 'h1' });
    });
    await openConnect({ hostId: 'h1' });
    await vi.waitFor(() => expect(document.activeElement?.textContent?.trim()).toMatch(/^Cancel/));
    api.connectStep(step({ step: 'failed', failure: { code: 'refused', params: {} } }));
    await vi.waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe('Retry'));
  });

  it('asks about an unknown host key in an alert dialog and answers ssh with Connect', async () => {
    await openConnect({ hostId: 'h1', attempt: step({ step: 'connecting', prompt: { promptId: 'k1', kind: 'hostKey', host: '10.0.0.7', keyType: 'ED25519', fingerprint: 'SHA256:q3V8k1Lr9yGfT0w2' } }) });
    const alert = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="host-key-unknown"]')!;
    expect(alert.textContent).toContain('First connection to prod');
    expect(alert.querySelector('[data-testid="host-key-fingerprint"]')!.textContent).toBe('ED25519 SHA256:q3V8k1Lr9yGfT0w2');
    expect(api.startConnect).not.toHaveBeenCalled();
    [...alert.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Connect')!.click();
    await flushPromises();
    expect(api.answerConnect).toHaveBeenCalledWith('a1', 'k1', 'connect', false);
  });

  it('shows a changed host key as a danger alert dialog with the ssh-keygen command to copy and no retry', async () => {
    await openConnect({ hostId: 'h1', attempt: step({ step: 'failed', visited: ['connecting'], failure: { code: 'hostKeyChanged', params: { host: '[10.0.0.7]:2222', command: 'ssh-keygen -R "[10.0.0.7]:2222"' } } }) });
    const alert = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="host-key-changed"]')!;
    expect(alert.textContent).toContain('prod\'s host key has changed');
    // opened with the dialog, the modal stacks over it: assistive tech finds the modal, not the dialog behind it
    expect(alert.closest('[aria-hidden="true"]')).toBeNull();
    expect(dialog().closest('[aria-hidden="true"]')).not.toBeNull();
    // main's command, quoted for this computer's shell, shown exactly as main copies it
    expect(alert.querySelector('[data-testid="host-key-command"]')!.textContent).toBe('ssh-keygen -R "[10.0.0.7]:2222"');
    expect(document.activeElement?.textContent?.trim()).toBe('Close');
    [...alert.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Copy command')!.click();
    await flushPromises();
    expect(api.copyHostKeyCommand).toHaveBeenCalledWith('h1');
    expect([...dialog().querySelectorAll('button')].map((button) => button.textContent?.trim())).not.toContain('Retry');
  });

  it('offers no command to copy when main names no known_hosts host for a changed key', async () => {
    await openConnect({ hostId: 'h1', attempt: step({ step: 'failed', visited: ['connecting'], failure: { code: 'hostKeyChanged', params: {} } }) });
    const alert = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="host-key-changed"]')!;
    expect(alert.querySelector('[data-testid="host-key-command"]')).toBeNull();
    expect([...alert.querySelectorAll('button')].map((button) => button.textContent?.trim())).toEqual(['Close']);
  });

  it('opens a connected host\'s folders straight away and picks one through main', async () => {
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }], hostId: 'h1' });
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Open a folder on prod');
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === '/srv/app')!.click();
    await flushPromises();
    expect(api.pickHostFolder).toHaveBeenCalledWith('h1', '/srv/app');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  // The finished timeline stays 450 ms before it moves on.
  async function connectsAfterTheTimelinePause(): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      api.connectStep(step({ step: 'connected', visited: ['connecting', 'authenticating'] }));
      await flushPromises();
      expect(api.browseHost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(450);
    } finally {
      vi.useRealTimers();
    }
  }

  it('goes on to the folders once the attempt it shows connects', async () => {
    await openConnect({ hostId: 'h1', attempt: step({ step: 'authenticating', visited: ['connecting', 'authenticating'] }) });
    await connectsAfterTheTimelinePause();
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Open a folder on prod');
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('closes once its host connects when a banner\'s Sign in opened it, showing no folders', async () => {
    const prompt = { promptId: 'p1', kind: 'secret' as const, secretKind: 'password' as const, text: 'deploy@10.0.0.7\'s password:' };
    await openConnect({ hostId: 'h1', purpose: 'signIn', attempt: step({ step: 'authenticating', visited: ['connecting', 'authenticating'], prompt }) });
    expect(dialog().querySelector('[role="progressbar"]')).not.toBeNull();
    await connectsAfterTheTimelinePause();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    expect(api.browseHost).not.toHaveBeenCalled();
    expect(api.cancelConnect).not.toHaveBeenCalled();
  });

  it('asks the waiting attempt\'s host key question in the dialog a banner\'s Sign in opened, follows only that attempt, and Connect answers it', async () => {
    const prompt = { promptId: 'k1', kind: 'hostKey' as const, host: '10.0.0.7', keyType: 'ED25519', fingerprint: 'SHA256:q3V8k1Lr9yGfT0w2' };
    await openConnect({ hostId: 'h1', purpose: 'signIn', attempt: step({ attemptId: 'loop-1', prompt }) });
    const alert = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="host-key-unknown"]')!;
    expect(alert.textContent).toContain('First connection to prod');
    // a step of another attempt of the host is not this dialog's
    api.connectStep(step({ attemptId: 'loop-2', step: 'failed', failure: { code: 'refused', params: {} } }));
    await flushPromises();
    expect(document.querySelector('[data-testid="host-key-unknown"]')).not.toBeNull();
    [...alert.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Connect')!.click();
    await flushPromises();
    expect(api.answerConnect).toHaveBeenCalledExactlyOnceWith('loop-1', 'k1', 'connect', false);
    expect(api.startConnect).not.toHaveBeenCalled();
  });

  it('starts a saved host\'s attempt only after main heard it shown, so a question the start asks stacks above it', async () => {
    await openConnect({ hostId: 'h1' });
    expect(api.startConnect).toHaveBeenCalledExactlyOnceWith({ hostId: 'h1' });
    expect(vi.mocked(api.shown).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.startConnect).mock.invocationCallOrder[0]!);
  });

  it('shows the folders of the host a banner\'s Sign in opened on when the user left its timeline and picks it connected', async () => {
    await openConnect({ hostId: 'h1', purpose: 'signIn', attempt: step({ step: 'failed', failure: { code: 'refused', params: {} } }) });
    await vi.waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe('Retry'));
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Edit host')!.click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Host name'));
    dialog().querySelector<HTMLInputElement>('input[aria-label="Host name"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Back')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('input[aria-label="Search hosts or enter a new one"]')).not.toBeNull());
    api.connectHosts([{ ...PROD, connection: 'connected' }]);
    await flushPromises();
    dialog().querySelector<HTMLElement>('[data-connect-card]')!.click();
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    expect(api.answer).not.toHaveBeenCalled();
    expect(api.startConnect).not.toHaveBeenCalled();
  });

  it('closes at once when a banner\'s Sign in finds its host connected as the dialog mounts', async () => {
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }], hostId: 'h1', purpose: 'signIn' });
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    expect(api.browseHost).not.toHaveBeenCalled();
    expect(api.startConnect).not.toHaveBeenCalled();
  });

  it('is a remote core\'s file picker: the same folder browser, inside its roots, listing files and answering the picked file', async () => {
    vi.mocked(api.browseHost).mockImplementation(async (_hostId: string, path?: string) => opened(path === '/srv/app/docs'
      ? { ok: true as const, path, parent: '/srv/app', home: '/srv/app', root: '/srv/app', separator: '/' as const, folders: [], files: ['plan.md'] }
      : { ok: true as const, path: '/srv/app', home: '/srv/app', root: '/srv/app', separator: '/' as const, folders: [{ name: 'docs' }], files: ['README.md'] }));
    await openConnect({ hosts: [], sshConfigAliases: [], hostId: 'h1', pick: { mode: 'file', hostName: 'prod', roots: ['/srv/app'], title: 'Select Plan File to Inject' } });
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    expect(dialog().getAttribute('data-testid')).toBe('connect-dialog');
    expect(dialog().getAttribute('data-pick-mode')).toBe('file');
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('prod: Select Plan File to Inject');
    expect(dialog().querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('Folders and files');
    const entries = () => [...dialog().querySelectorAll<HTMLElement>('[data-testid="folder-entry"]')];
    await vi.waitFor(() => expect(entries().map((entry) => [entry.dataset['kind'], entry.textContent?.trim()])).toEqual([['folder', 'docs'], ['file', 'README.md']]));
    // no crumb above the root, the roots as chips, and Choose waits for a file
    expect([...dialog().querySelectorAll('nav[aria-label="Path"] button')].map((button) => button.textContent?.trim())).toEqual(['app']);
    expect([...dialog().querySelectorAll('[data-testid="recent-folder"]')].map((chip) => chip.textContent?.trim())).toEqual(['/srv/app']);
    const confirm = () => dialog().querySelector<HTMLButtonElement>('[data-testid="folder-browser-confirm"]')!;
    expect(confirm().textContent?.trim()).toBe('Choose');
    expect(confirm().disabled).toBe(true);
    entries()[0]!.click();
    await flushPromises();
    expect(confirm().disabled).toBe(true);
    // one background class per state, so the pointer never takes the selected row's tint
    const grounds = (entry: HTMLElement): string[] => [...entry.classList].filter((name) => name.includes('bg-(--d-'));
    expect(entries().map(grounds)).toEqual([['bg-(--d-accent-soft)'], ['hover:bg-(--d-hover)']]);
    entries()[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await vi.waitFor(() => expect(entries().map((entry) => entry.textContent?.trim())).toEqual(['plan.md']));
    entries()[0]!.click();
    await flushPromises();
    confirm().click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'connect', path: '/srv/app/docs/plan.md' }));
    // a picker adds no project
    expect(api.pickHostFolder).not.toHaveBeenCalled();
  });

  it('is a remote core\'s folder picker with its button label, and Cancel answers nothing picked', async () => {
    await openConnect({ hosts: [], sshConfigAliases: [], hostId: 'h1', pick: { mode: 'folder', hostName: 'prod', roots: ['/home/u'], buttonLabel: 'Use Folder' } });
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Choose a folder on prod');
    expect(dialog().querySelector('[data-testid="folder-browser-confirm"]')?.textContent?.trim()).toBe('Use Folder');
    dialog().querySelector<HTMLButtonElement>('[data-testid="folder-browser-cancel"]')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  it('opens a host\'s card from its details button, kills a run and follows a rename main pushes', async () => {
    vi.mocked(api.hostRuns).mockResolvedValue(opened([{ id: 'r1', title: 'bash', state: 'running' as const, canOpen: false }]));
    await openConnect();
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await flushPromises();
    expect(api.hostRuns).toHaveBeenCalledWith('h1');
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Kill bash"]')).not.toBeNull());
    dialog().querySelector<HTMLElement>('button[aria-label="Kill bash"]')!.click();
    await flushPromises();
    expect(api.killHostRun).toHaveBeenCalledWith('h1', 'r1');
    api.connectHosts([{ ...PROD, name: 'prod-1' }]);
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card-name"]')!.textContent).toBe('prod-1'));
  });

  it('lists the runs again when the card\'s host connects or drops, as after Remove Damocles server', async () => {
    vi.mocked(api.hostRuns).mockResolvedValue(opened([{ id: 'r1', title: 'bash', state: 'running' as const, canOpen: false }]));
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Kill bash"]')).not.toBeNull());
    vi.mocked(api.hostRuns).mockResolvedValue(opened([]));
    api.connectHosts([{ ...PROD, connection: 'offline' }]);
    await vi.waitFor(() => expect(api.hostRuns).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Kill bash"]')).toBeNull());
    // a change that leaves the connection as it was lists nothing again
    api.connectHosts([{ ...PROD, name: 'prod-1', connection: 'offline' }]);
    await flushPromises();
    expect(api.hostRuns).toHaveBeenCalledTimes(2);
  });

  it('lists the runs again when this window\'s not-responding terminals of the host change, and after End terminal host', async () => {
    vi.mocked(api.hostRuns).mockResolvedValue(opened([{ id: 'term-1', title: 'bash', state: 'running' as const, canOpen: false }]));
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Kill bash"]')).not.toBeNull());
    vi.mocked(api.hostRuns).mockResolvedValue(opened([{ id: 'term-1', title: 'bash', state: 'running' as const, canOpen: false, notResponding: true as const }]));
    api.connectHosts([{ ...PROD, connection: 'connected', notRespondingTerminals: ['term-1'] }]);
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-run"]')?.getAttribute('data-state')).toBe('notResponding'));
    expect(api.hostRuns).toHaveBeenCalledTimes(2);
    vi.mocked(api.hostRuns).mockResolvedValue(opened([]));
    const end = dialog().querySelector<HTMLElement>('[data-testid="host-end-terminal-host"]')!;
    end.focus();
    end.click();
    await vi.waitFor(() => expect(api.hostRuns).toHaveBeenCalledTimes(3));
    expect(api.endTerminalHost).toHaveBeenCalledWith('h1');
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-terminal-host-not-responding"]')).toBeNull());
    // the notice took the focused button with it, so the card's heading holds the focus
    expect(document.activeElement).toBe(dialog().querySelector('[data-testid="host-card"] h2'));
  });

  it('opens another device\'s terminal from the card and makes way for its tab, listing the runs again when main refuses', async () => {
    vi.mocked(api.hostRuns).mockResolvedValue(opened([{ id: 'r2', title: 'htop', state: 'background' as const, canOpen: true }]));
    vi.mocked(api.openHostRun).mockRejectedValueOnce(new Error('gone'));
    await openConnect();
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Open htop"]')).not.toBeNull());
    dialog().querySelector<HTMLElement>('button[aria-label="Open htop"]')!.click();
    await vi.waitFor(() => expect(api.hostRuns).toHaveBeenCalledTimes(2));
    expect(api.openHostRun).toHaveBeenCalledWith('h1', 'r2');
    expect(dialog().querySelector('[role="alert"]')?.textContent?.trim()).toBe('That did not work. Try again, or see the log.');
    expect(api.answer).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Open htop"]')).not.toBeNull());
    dialog().querySelector<HTMLElement>('button[aria-label="Open htop"]')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    expect(api.openHostRun).toHaveBeenCalledTimes(2);
  });

  it('opens on a host card with its name field open when asked to rename, connecting nothing', async () => {
    await openConnect({ hostId: 'h1', card: 'rename' });
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Host name'));
    expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull();
    expect((document.activeElement as HTMLInputElement).value).toBe('prod');
    expect(api.startConnect).not.toHaveBeenCalled();
    // back on the list and into the card again, the card opens as usual
    dialog().querySelector<HTMLInputElement>('input[aria-label="Host name"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Back')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('button[aria-label="Details for prod"]')).not.toBeNull());
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card-name"]')).not.toBeNull());
    expect(dialog().querySelector('input[aria-label="Host name"]')).toBeNull();
  });

  describe('the host card opened from a host chip', () => {
    const ANCHOR = { x: 120, y: 6, width: 90, height: 28 };
    const scrim = (): Element | null => document.querySelector('.d-scrim');

    it('hangs from the chip with no scrim and no Back, connecting nothing, and Escape closes it', async () => {
      await openConnect({ hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      expect(dialog().hasAttribute('data-popover')).toBe(true);
      expect(dialog().style.left).toBe('120px');
      expect(dialog().style.top).toBe('40px');
      expect(scrim()).toBeNull();
      expect([...dialog().querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Back')).toBe(false);
      expect(api.hostRuns).toHaveBeenCalledWith('h1');
      expect(api.startConnect).not.toHaveBeenCalled();
      press('Escape');
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    });

    it('becomes the centered dialog once it moves on to another view', async () => {
      await openConnect({ hosts: [{ ...PROD, connection: 'connected' }], hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card-open-folder"]')).not.toBeNull());
      dialog().querySelector<HTMLElement>('[data-testid="host-card-open-folder"]')!.click();
      await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalled());
      await flushPromises();
      expect(dialog().hasAttribute('data-popover')).toBe(false);
      expect(dialog().style.left).toBe('');
      expect(scrim()).not.toBeNull();
    });

    it('stays the card while the host reconnects, and Escape closes it without cancelling the attempt', async () => {
      await openConnect({ hosts: [{ ...PROD, reconnect: { phase: 'running', since: 1 } }], hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      api.connectStep(step({}));
      await flushPromises();
      expect(dialog().hasAttribute('data-popover')).toBe(true);
      expect(dialog().querySelector('[data-testid="connect-progress"]')).toBeNull();
      expect(dialog().querySelector('[data-testid="host-card-status"]')!.textContent!.trim()).toBe('Reconnecting');
      // the status text says what the dot shows, so the dot is not read out too
      expect(dialog().querySelector('[data-testid="host-card-status"]')!.parentElement!.querySelector('[data-testid="host-status-dot"]')!.getAttribute('aria-hidden')).toBe('true');
      press('Escape');
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
      expect(api.cancelConnect).not.toHaveBeenCalled();
    });

    it('never asks a background attempt\'s host key question over the card, and Escape closes it answering nothing', async () => {
      await openConnect({ hosts: [{ ...PROD, signInNeeded: true, reconnect: { phase: 'running', since: 1 } }], hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      api.connectStep(step({ attemptId: 'loop-1', prompt: { promptId: 'k1', kind: 'hostKey', host: '10.0.0.7', keyType: 'ED25519', fingerprint: 'SHA256:q3V8k1Lr9yGfT0w2' } }));
      await flushPromises();
      expect(document.querySelector('[data-testid="host-key-unknown"]')).toBeNull();
      expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull();
      press('Escape');
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
      expect(api.answerConnect).not.toHaveBeenCalled();
      expect(api.cancelConnect).not.toHaveBeenCalled();
    });

    it('shows the waiting attempt\'s question once the card\'s Connect joins it, and Connect there answers it', async () => {
      const prompt = { promptId: 'k1', kind: 'hostKey' as const, host: '10.0.0.7', keyType: 'ED25519', fingerprint: 'SHA256:q3V8k1Lr9yGfT0w2' };
      // main binds the dialog to the joined attempt and pushes it before the start answers
      vi.mocked(api.startConnect).mockImplementationOnce(async () => {
        api.connectStep(step({ attemptId: 'loop-1', prompt }));
        return opened({ ok: true as const, attemptId: 'loop-1', hostId: 'h1' });
      });
      await openConnect({ hosts: [{ ...PROD, signInNeeded: true }], hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      api.connectStep(step({ attemptId: 'loop-1', prompt }));
      await flushPromises();
      expect(document.querySelector('[data-testid="host-key-unknown"]')).toBeNull();
      [...dialog().querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Connect')!.click();
      await vi.waitFor(() => expect(api.startConnect).toHaveBeenCalledWith({ hostId: 'h1' }));
      const alert = await vi.waitFor(() => {
        const shown = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="host-key-unknown"]');
        expect(shown).not.toBeNull();
        return shown!;
      });
      [...alert.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Connect')!.click();
      await flushPromises();
      expect(api.answerConnect).toHaveBeenCalledWith('loop-1', 'k1', 'connect', false);
    });

    it('hangs above the chip when there is more room there', async () => {
      const anchor = { x: 120, y: window.innerHeight - 40, width: 90, height: 28 };
      await openConnect({ hostId: 'h1', card: 'show', anchor });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      expect(dialog().style.top).toBe('auto');
      expect(dialog().style.bottom).toBe('46px');
      expect(dialog().style.left).toBe('120px');
    });

    it('closes on a click beside it, with no scrim to catch it', async () => {
      await openConnect({ hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      await pressPointer(document.body.appendChild(document.createElement('div')));
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    });

    it('closes when its host is forgotten, where the dialog would go back to the host list', async () => {
      await openConnect({ hostId: 'h1', card: 'show', anchor: ANCHOR });
      await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull());
      api.connectHosts([]);
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    });
  });

  // A pointer press reaches the page before its click; reka's dismissable layers decide on it.
  const pressPointer = async (element: HTMLElement): Promise<void> => {
    element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    element.click();
    await flushPromises();
  };
  const openCardOf = async (): Promise<void> => {
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"] [data-testid="forget-host"]')).not.toBeNull());
  };

  it('asks Forget host over the card as a nested alert dialog, whose buttons take the pointer and the keyboard and leave the Connect dialog open', async () => {
    await openConnect();
    await openCardOf();
    await pressPointer(dialog().querySelector<HTMLElement>('[data-testid="forget-host"]')!);
    const forget = await vi.waitFor(() => {
      const shown = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="forget-host-dialog"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    expect(forget.textContent).toContain('Forget prod?');
    // no container record runs on prod, so none is named
    expect(forget.textContent).not.toContain('every container opened through it');
    await vi.waitFor(() => expect(document.activeElement).toBe(forget.querySelector('[data-testid="forget-host-cancel"]')));
    // the Connect dialog's focus trap steps aside, so the keyboard reaches every button of the question
    const confirm = forget.querySelector<HTMLElement>('[data-testid="forget-host-confirm"]')!;
    confirm.focus();
    await flushPromises();
    expect(document.activeElement).toBe(confirm);
    await pressPointer(forget.querySelector<HTMLElement>('[data-testid="forget-host-cancel"]')!);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="forget-host-dialog"][data-state="open"]')).toBeNull());
    expect(api.forgetHost).not.toHaveBeenCalled();
    // a dismissed dialog leaves inert, and answers once its exit ends
    expect(dialog().closest('[inert]')).toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
    expect(dialog().querySelector('[data-testid="host-card"]')).not.toBeNull();

    await pressPointer(dialog().querySelector<HTMLElement>('[data-testid="forget-host"]')!);
    const again = await vi.waitFor(() => {
      const shown = document.querySelector<HTMLElement>('[data-testid="forget-host-dialog"][data-state="open"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    await pressPointer(again.querySelector<HTMLElement>('[data-testid="forget-host-confirm"]')!);
    expect(api.forgetHost).toHaveBeenCalledWith('h1');
    // a dismissed dialog leaves inert, and answers once its exit ends
    expect(dialog().closest('[inert]')).toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('says Forget host also forgets the containers only of an SSH host that container records run on', async () => {
    const container = { ...PROD, hostId: 'c1', kind: 'container', name: 'api-shell', destinationLabel: 'api', connection: 'offline', container: { origin: 'attach', state: 'running', engine: 'docker', containerName: 'api', user: 'root', via: { hostId: 'h1', name: 'prod' } } } satisfies HostCardInfo;
    await openConnect({ hosts: [PROD, container] });
    await openCardOf();
    await pressPointer(dialog().querySelector<HTMLElement>('[data-testid="forget-host"]')!);
    const forget = await vi.waitFor(() => {
      const shown = document.querySelector<HTMLElement>('[data-testid="forget-host-dialog"][data-state="open"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    expect(forget.textContent).toContain('every container opened through it');
  });

  it('gives main\'s question stacked over it, the trust question of a picked folder, the pointer and the keyboard, and stays open', async () => {
    await openConnect({ hosts: [], sshConfigAliases: [], hostId: 'h1', pick: { mode: 'folder', hostName: 'prod', roots: ['/home/u'] } });
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    api.request('m1', { kind: 'message', severity: 'warning', message: 'Do you trust the authors of the files in /srv/app?', actions: ['Trust Folder'], cancelLabel: 'Don\'t Trust' });
    const question = await vi.waitFor(() => {
      const shown = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="overlay-message"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(question.querySelector('[data-testid="overlay-message-cancel"]')));
    // the Connect dialog's focus trap steps aside, and its content takes no pointer while the question is up
    const trust = question.querySelector<HTMLElement>('[data-testid="overlay-message-action-0"]')!;
    trust.focus();
    await flushPromises();
    expect(document.activeElement).toBe(trust);
    expect(dialog().style.pointerEvents).toBe('none');
    await pressPointer(trust);
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m1', { kind: 'message', action: 0 }));
    expect(api.answer).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector('[data-testid="folder-browser-confirm"]')).not.toBeNull();
  });

  it('asks Remove Damocles server over the card as a nested alert dialog that Cancel and Remove server answer', async () => {
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    await openCardOf();
    const open = async (): Promise<HTMLElement> => {
      await pressPointer(dialog().querySelector<HTMLElement>('[data-testid="remove-server"]')!);
      return vi.waitFor(() => {
        const shown = [...document.querySelectorAll<HTMLElement>('[role="alertdialog"][data-testid="remove-server-dialog"]')].find((shown) => shown.dataset['state'] !== 'closed');
        expect(shown).not.toBeNull();
        return shown!;
      });
    };
    let removal = await open();
    await vi.waitFor(() => expect(document.activeElement).toBe(removal.querySelector('[data-testid="remove-server-cancel"]')));
    await pressPointer(removal.querySelector<HTMLElement>('[data-testid="remove-server-cancel"]')!);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="remove-server-dialog"][data-state="open"]')).toBeNull());
    expect(api.removeServer).not.toHaveBeenCalled();
    // a dismissed dialog leaves inert, and answers once its exit ends
    expect(dialog().closest('[inert]')).toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
    removal = await open();
    // main publishes the removal's end before it answers
    vi.mocked(api.removeServer).mockImplementationOnce(async () => {
      api.pushHostOperations({ hostId: 'h1', removal: { result: { ok: true, notices: [] } } });
      return opened({ ok: true, notices: [] });
    });
    await pressPointer(removal.querySelector<HTMLElement>('[data-testid="remove-server-confirm"]')!);
    expect(api.removeServer).toHaveBeenCalledWith('h1', { removeKey: false, disableLinger: false });
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="remove-server-result"]')?.textContent).toContain('prod'));
    // a dismissed dialog leaves inert, and answers once its exit ends
    expect(dialog().closest('[inert]')).toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('keeps the dialog open on a click beside it while a removal runs in the card, and closes on one once it is done', async () => {
    let finish!: (answer: PopupAnswer<RemoveServerResult>) => void;
    vi.mocked(api.removeServer).mockImplementationOnce(() => {
      api.pushHostOperations({ hostId: 'h1', removal: {} });
      return new Promise((resolve) => (finish = resolve));
    });
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    await openCardOf();
    await pressPointer(dialog().querySelector<HTMLElement>('[data-testid="remove-server"]')!);
    const removal = await vi.waitFor(() => {
      const shown = document.querySelector<HTMLElement>('[data-testid="remove-server-dialog"][data-state="open"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    await pressPointer(removal.querySelector<HTMLElement>('[data-testid="remove-server-confirm"]')!);
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="remove-server-progress"]')).not.toBeNull());
    await vi.waitFor(() => expect(document.querySelector('[data-testid="remove-server-dialog"][data-state="open"]')).toBeNull());
    const beside = document.body.appendChild(document.createElement('div'));
    await pressPointer(beside);
    // a dismissed dialog leaves inert, and answers once its exit ends
    expect(dialog().closest('[inert]')).toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
    api.pushHostOperations({ hostId: 'h1', removal: { result: { ok: true, notices: [] } } });
    finish(opened({ ok: true, notices: [] }));
    await flushPromises();
    await pressPointer(beside);
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  it('keeps the dialog open on a click beside it while a passwordless setup runs in the card', async () => {
    let finish!: (answer: PopupAnswer<PasswordlessResult>) => void;
    const steps = { generate: 'running', install: 'pending', verify: 'pending' } as const;
    vi.mocked(api.setUpPasswordless).mockImplementationOnce(() => {
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps } });
      return new Promise((resolve) => (finish = resolve));
    });
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    await openCardOf();
    await pressPointer(dialog().querySelector<HTMLElement>('[data-testid="passwordless-start"]')!);
    const beside = document.body.appendChild(document.createElement('div'));
    await pressPointer(beside);
    expect(dialog().closest('[inert]')).toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
    api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'done', verify: 'done' }, result: { ok: true } } });
    finish(opened({ ok: true }));
    await flushPromises();
    await pressPointer(beside);
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  it('shows a setup main runs on a card opened after it started, and keeps the dialog open on a click beside it', async () => {
    api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'running', verify: 'pending' } } });
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    await openCardOf();
    await vi.waitFor(() => expect([...dialog().querySelectorAll<HTMLElement>('[data-testid="passwordless-step"]')].map((step) => step.dataset.state)).toEqual(['done', 'running', 'pending']));
    expect(dialog().querySelector('[data-testid="passwordless-start"]')).toBeNull();
    const beside = document.body.appendChild(document.createElement('div'));
    await pressPointer(beside);
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('names the folder sshd refuses in the card with the command to run, and its Show log opens the host log behind the dialog', async () => {
    api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'done', verify: 'failed' }, result: { ok: false, step: 'verify', code: 'unsafeWritable', params: { path: '/home/deploy', command: "chmod go-w '/home/deploy'" } } } });
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    await openCardOf();
    const failure = await vi.waitFor(() => {
      const shown = dialog().querySelector<HTMLElement>('[data-testid="passwordless-failure"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    expect(failure.getAttribute('role')).toBe('alert');
    expect(failure.textContent).toContain('sshd on prod refuses the key because other users can write to /home/deploy.');
    expect(failure.querySelector('[data-testid="command-box"] code')!.textContent).toBe("chmod go-w '/home/deploy'");
    expect(dialog().querySelector('[data-testid="passwordless-start"]')).toBeNull();
    await pressPointer([...failure.querySelectorAll<HTMLElement>('button')].find((candidate) => candidate.textContent!.trim() === 'Try again')!);
    expect(api.setUpPasswordless).toHaveBeenCalledWith('h1');
    api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'done', verify: 'failed' }, result: { ok: false, step: 'verify', code: 'verifyRefused', params: {} } } });
    await flushPromises();
    const refused = dialog().querySelector<HTMLElement>('[data-testid="passwordless-failure"]')!;
    expect(refused.dataset.code).toBe('verifyRefused');
    await pressPointer([...refused.querySelectorAll<HTMLElement>('button')].find((candidate) => candidate.textContent!.trim() === 'Show log')!);
    expect(api.showHostLog).toHaveBeenCalledWith('h1');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  describe('the keyRefused notice (S8)', () => {
    const REFUSED: HostCardInfo = { ...PROD, connection: 'connected', passwordless: true, keyInstalledByDamocles: true, notices: [{ code: 'keyRefused', params: {} }] };
    const notice = () => dialog().querySelector<HTMLElement>('[data-testid="host-notice"][data-code="keyRefused"]');
    const safety = () => dialog().querySelector<HTMLElement>('[data-testid="host-card-safety"]')!;
    const buttonNamed = (root: HTMLElement, name: string) => [...root.querySelectorAll<HTMLElement>('button')].find((button) => button.textContent!.trim() === name);
    const RUNNING = { generate: 'done', install: 'running', verify: 'pending' } as const;

    it('says the host asked for a password, with the key icon and Set up again, and holds the only setup action', async () => {
      await openConnect({ hosts: [REFUSED] });
      await openCardOf();
      const shown = notice()!;
      expect(shown.closest('ul')!.getAttribute('aria-label')).toBe('Notices');
      expect(shown.textContent).toContain("prod asked for a password instead of taking Damocles' key, so passwordless login no longer works there.");
      expect(shown.textContent).not.toContain('Connect, then set it up again.');
      expect(shown.querySelector('svg.lucide-key-round')).not.toBeNull();
      expect(buttonNamed(shown, 'Set up again')).toBeDefined();
      expect(safety().querySelector('[data-testid="passwordless"]')).toBeNull();
      expect(safety().querySelector('[data-testid="host-card-sign-in"]')!.textContent!.trim()).toBe('Signs in with a password');
    });

    it('asks to connect first while the host is not connected, with no button', async () => {
      await openConnect({ hosts: [{ ...REFUSED, connection: 'offline' }] });
      await openCardOf();
      const shown = notice()!;
      expect(shown.textContent).toContain("prod asked for a password instead of taking Damocles' key, so passwordless login no longer works there. Connect, then set it up again.");
      expect(shown.querySelector('button')).toBeNull();
      expect(dialog().querySelector('[data-testid="passwordless"]')).toBeNull();
    });

    it('runs the setup inside the notice, with the failure box, Copy and Try again there, then leaves with focus on the card heading', async () => {
      await openConnect({ hosts: [REFUSED] });
      await openCardOf();
      const setUpAgain = buttonNamed(notice()!, 'Set up again')!;
      setUpAgain.focus();
      await pressPointer(setUpAgain);
      expect(api.setUpPasswordless).toHaveBeenCalledWith('h1');
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: RUNNING, notice: 'keyRefused' } });
      await flushPromises();
      const steps = notice()!.querySelector<HTMLElement>('ol[aria-label="Setting up passwordless login on prod"]')!;
      expect([...steps.querySelectorAll<HTMLElement>('[data-testid="passwordless-step"]')].map((step) => step.dataset.state)).toEqual(['done', 'running', 'pending']);
      expect(buttonNamed(notice()!, 'Set up again')).toBeUndefined();
      await vi.waitFor(() => expect(document.activeElement).toBe(steps));
      expect(safety().querySelector('[data-testid="passwordless"]')).toBeNull();

      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'done', verify: 'failed' }, notice: 'keyRefused', result: { ok: false, step: 'verify', code: 'unsafeWritable', params: { path: '/home/deploy', command: "chmod go-w '/home/deploy'" } } } });
      await flushPromises();
      const failure = notice()!.querySelector<HTMLElement>('[data-testid="passwordless-failure"]')!;
      expect(failure.getAttribute('role')).toBe('alert');
      expect(failure.querySelector('[data-testid="command-box"] code')!.textContent).toBe("chmod go-w '/home/deploy'");
      expect(buttonNamed(failure, 'Copy')).toBeDefined();
      await pressPointer(buttonNamed(failure, 'Try again')!);
      expect(api.setUpPasswordless).toHaveBeenCalledTimes(2);

      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'done', verify: 'done' }, notice: 'keyRefused', result: { ok: true } } });
      await flushPromises();
      // a done run never shows its own line in the notice: the polite status under Safety says it
      expect(notice()!.querySelector('[data-testid="passwordless-done"]')).toBeNull();
      notice()!.querySelector<HTMLElement>('ol')!.focus();
      api.connectHosts([{ ...REFUSED, notices: [] }]);
      await flushPromises();
      // focus moves as the notice starts to leave
      expect(document.activeElement).toBe(dialog().querySelector('[data-testid="host-card"] h2'));
      await vi.waitFor(() => expect(notice()).toBeNull());
      expect(dialog().querySelector('ul[aria-label="Notices"]')).toBeNull();
      expect(safety().querySelector('[data-testid="passwordless-done"]')!.textContent!.trim()).toBe('Passwordless login works on prod again.');
      expect(safety().querySelector('[data-testid="passwordless-step"]')).toBeNull();
      expect(safety().querySelector('[data-testid="host-card-sign-in"]')!.textContent!.trim()).toBe('Signs in with your SSH key');
    });

    it('hands focus on Set up again to the card heading when the host disconnects and the button goes', async () => {
      await openConnect({ hosts: [REFUSED] });
      await openCardOf();
      buttonNamed(notice()!, 'Set up again')!.focus();
      api.connectHosts([{ ...REFUSED, connection: 'offline' }]);
      await flushPromises();
      expect(buttonNamed(notice()!, 'Set up again')).toBeUndefined();
      expect(document.activeElement).toBe(dialog().querySelector('[data-testid="host-card"] h2'));
    });

    it('leaves a setup Safety started running there when the notice comes mid-run, and offers none in the notice', async () => {
      await openConnect({ hosts: [{ ...REFUSED, notices: [] }] });
      await openCardOf();
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: RUNNING } });
      await flushPromises();
      expect(safety().querySelectorAll('[data-testid="passwordless-step"]')).toHaveLength(3);
      api.connectHosts([REFUSED]);
      await flushPromises();
      expect(notice()).not.toBeNull();
      expect([...safety().querySelectorAll<HTMLElement>('[data-testid="passwordless-step"]')].map((step) => step.dataset.state)).toEqual(['done', 'running', 'pending']);
      expect(buttonNamed(notice()!, 'Set up again')).toBeUndefined();
      expect(notice()!.querySelector('[data-testid="passwordless"]')).toBeNull();
    });

    it('ships its strings in every locale', () => {
      for (const locale of ['en', 'el'] as const) {
        for (const key of ['remote.notice.keyRefused', 'remote.notice.keyRefusedOffline', 'remote.notice.setUpAgain', 'remote.passwordless.doneAgain']) expect(shellI18n.global.te(key, locale), `${locale} ${key}`).toBe(true);
      }
    });
  });

  describe('the sharedKey notice (S15)', () => {
    const SHARED: HostCardInfo = { ...PROD, connection: 'connected', passwordless: true, keyInstalledByDamocles: true, notices: [{ code: 'sharedKey', params: {} }] };
    const notice = () => dialog().querySelector<HTMLElement>('[data-testid="host-notice"][data-code="sharedKey"]');
    const safety = () => dialog().querySelector<HTMLElement>('[data-testid="host-card-safety"]')!;
    const buttonNamed = (root: HTMLElement, name: string) => [...root.querySelectorAll<HTMLElement>('button')].find((button) => button.textContent!.trim() === name);
    const FILE = '/home/deploy/.ssh/authorized_keys';
    const DONE = { generate: 'done', install: 'done', verify: 'done' } as const;

    it('says the host signs in with the shared key, in the info tint with the key icon, and holds the only setup action', async () => {
      await openConnect({ hosts: [SHARED] });
      await openCardOf();
      const shown = notice()!;
      expect(shown.textContent).toContain('prod signs in with a key that every host shared in older Damocles versions. Move it to a key of its own; Damocles then removes the shared key from this host.');
      expect(shown.className).toContain('text-(--d-info-text)');
      expect(shown.querySelector('svg.lucide-key-round')).not.toBeNull();
      expect(buttonNamed(shown, 'Move to its own key')).toBeDefined();
      expect(safety().querySelector('[data-testid="passwordless"]')).toBeNull();
      expect(safety().querySelector('[data-testid="host-card-sign-in"]')!.textContent!.trim()).toBe('Signs in with your SSH key');
    });

    it('asks to connect first while the host is not connected, with no button', async () => {
      await openConnect({ hosts: [{ ...SHARED, connection: 'offline' }] });
      await openCardOf();
      expect(notice()!.textContent).toContain('Damocles then removes the shared key from this host. Connect, then move it to its own key.');
      expect(notice()!.querySelector('button')).toBeNull();
    });

    it('says that another host may ask for a password after the move, only while another card shows the notice too', async () => {
      const line = () => notice()!.querySelector<HTMLElement>('[data-testid="shared-key-others"]');
      const other: HostCardInfo = { ...SHARED, hostId: 'h2', name: 'build-02', connection: 'offline' };
      await openConnect({ hosts: [SHARED, { ...other, notices: [{ code: 'keyRefused', params: {} }] }] });
      await openCardOf();
      expect(line()).toBeNull();
      api.connectHosts([SHARED, other]);
      await flushPromises();
      expect(line()!.textContent!.trim()).toBe('Another saved host signs in with this key too. If it signs in to the same account as prod, it asks for a password after this until you move it to its own key.');
    });

    it('keeps a failed run and its steps in the notice while the host is not connected, with no start button', async () => {
      await openConnect({ hosts: [SHARED] });
      await openCardOf();
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'failed', verify: 'pending' }, notice: 'sharedKey', remove: { key: 'shared', state: 'pending' }, result: { ok: false, step: 'install', code: 'notConnected', params: {} } } });
      api.connectHosts([{ ...SHARED, connection: 'offline' }]);
      await flushPromises();
      expect(notice()!.querySelector<HTMLElement>('[data-testid="passwordless-failure"]')!.dataset.code).toBe('notConnected');
      expect(notice()!.querySelectorAll('[data-testid="passwordless-step"]')).toHaveLength(4);
      expect(buttonNamed(notice()!, 'Move to its own key')).toBeUndefined();
    });

    it('runs the four steps inside the notice, says nothing was removed when one fails, and Try again runs them again', async () => {
      await openConnect({ hosts: [SHARED] });
      await openCardOf();
      await pressPointer(buttonNamed(notice()!, 'Move to its own key')!);
      expect(api.setUpPasswordless).toHaveBeenCalledWith('h1');
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'running', verify: 'pending' }, notice: 'sharedKey', remove: { key: 'shared', state: 'pending' } } });
      await flushPromises();
      const steps = notice()!.querySelector<HTMLElement>('ol[aria-label="Setting up passwordless login on prod"]')!;
      const rows = [...steps.querySelectorAll<HTMLElement>('[data-testid="passwordless-step"]')];
      expect(rows.map((step) => [step.dataset.step, step.dataset.state])).toEqual([['generate', 'done'], ['install', 'running'], ['verify', 'pending'], ['removeShared', 'pending']]);
      expect(rows[3]!.textContent).toContain('Remove the shared key from ~/.ssh/authorized_keys');
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: { generate: 'done', install: 'failed', verify: 'pending' }, notice: 'sharedKey', remove: { key: 'shared', state: 'pending' }, result: { ok: false, step: 'install', code: 'installFailed', params: {} } } });
      await flushPromises();
      const failure = notice()!.querySelector<HTMLElement>('[data-testid="passwordless-failure"]')!;
      expect(failure.querySelector('[data-testid="passwordless-shared-untouched"]')!.textContent!.trim()).toBe('Nothing was removed: prod still signs in with the shared key.');
      await pressPointer(buttonNamed(failure, 'Try again')!);
      expect(api.setUpPasswordless).toHaveBeenCalledTimes(2);
    });

    it('leaves once the run is done, with focus on the card heading and the status naming the removed line', async () => {
      await openConnect({ hosts: [SHARED] });
      await openCardOf();
      await pressPointer(buttonNamed(notice()!, 'Move to its own key')!);
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: DONE, notice: 'sharedKey', remove: { key: 'shared', state: 'running' } } });
      await flushPromises();
      expect(notice()!.querySelector<HTMLElement>('[data-step="removeShared"]')!.dataset.state).toBe('running');
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: DONE, notice: 'sharedKey', remove: { key: 'shared', state: 'done' }, result: { ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] } } });
      await flushPromises();
      notice()!.querySelector<HTMLElement>('ol')!.focus();
      api.connectHosts([{ ...SHARED, notices: [] }]);
      await flushPromises();
      expect(document.activeElement).toBe(dialog().querySelector('[data-testid="host-card"] h2'));
      await vi.waitFor(() => expect(notice()).toBeNull());
      const status = safety().querySelector<HTMLElement>('[data-testid="passwordless-result"]')!;
      expect(status.getAttribute('aria-live')).toBe('polite');
      expect(status.querySelector('[data-testid="passwordless-done"]')!.textContent!.trim()).toBe('prod now signs in with its own key.');
      expect(status.querySelector('[data-testid="passwordless-removed-shared"]')!.textContent!.trim()).toBe(`Removed the old key from ${FILE}.`);
      expect(status.querySelector('[data-testid="passwordless-removed-shared"] [dir="ltr"]')!.textContent).toBe(FILE);
    });

    it('leaves as on success when the shared line stayed, with the warning line in the same polite status and no alert', async () => {
      await openConnect({ hosts: [SHARED] });
      await openCardOf();
      await pressPointer(buttonNamed(notice()!, 'Move to its own key')!);
      api.pushHostOperations({ hostId: 'h1', passwordless: { steps: DONE, notice: 'sharedKey', remove: { key: 'shared', state: 'unfinished' }, result: { ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'writeFailed', reason: 'permission denied' }] } } });
      api.connectHosts([{ ...SHARED, notices: [] }]);
      await flushPromises();
      await vi.waitFor(() => expect(notice()).toBeNull());
      const status = safety().querySelector<HTMLElement>('[data-testid="passwordless-result"]')!;
      expect(status.querySelector('[data-testid="passwordless-done"]')!.textContent!.trim()).toBe('prod now signs in with its own key.');
      const kept = status.querySelector<HTMLElement>('[data-testid="passwordless-shared-kept"]')!;
      expect(kept.textContent!.trim()).toBe(`The shared key is still in ${FILE} on prod: permission denied. Remove Damocles server removes it later.`);
      expect(kept.querySelector('svg.lucide-triangle-alert')).not.toBeNull();
      expect(safety().querySelector('[role="alert"]')).toBeNull();
    });

    it('ships its strings in every locale', () => {
      for (const locale of ['en', 'el'] as const) {
        for (const key of ['remote.notice.sharedKey', 'remote.notice.sharedKeyOffline', 'remote.notice.sharedKeyOthers', 'remote.notice.moveToOwnKey', 'remote.passwordless.ownKey', 'remote.passwordless.sharedUntouched', 'remote.passwordless.removedShared', 'remote.passwordless.sharedKept', 'remote.passwordless.oldKept']) expect(shellI18n.global.te(key, locale), `${locale} ${key}`).toBe(true);
      }
    });
  });

  describe('the oldKeyTrusted and oldKeyRemoved notices (S18, D23)', () => {
    const FILE = '/home/ci/.ssh/authorized_keys';
    const MARKED: HostCardInfo = { ...PROD, connection: 'offline', passwordless: false, keyInstalledByDamocles: true, notices: [{ code: 'oldKeyTrusted', params: {} }] };
    const notice = (code = 'oldKeyTrusted') => dialog().querySelector<HTMLElement>(`[data-testid="host-notice"][data-code="${code}"]`);
    const safety = () => dialog().querySelector<HTMLElement>('[data-testid="host-card-safety"]')!;
    const buttonNamed = (root: HTMLElement, name: string) => [...root.querySelectorAll<HTMLElement>('button')].find((button) => button.textContent!.trim() === name);
    const failed = (params: Record<string, string>): HostCardInfo => ({ ...MARKED, connection: 'connected', notices: [{ code: 'oldKeyTrusted', params }] });

    it('offline: says the host still trusts the old key in the warning tint, offers no button, and Safety signs in with a password and offers no setup', async () => {
      await openConnect({ hosts: [MARKED] });
      await openCardOf();
      const shown = notice()!;
      expect(shown.textContent!.trim()).toBe('prod still trusts a key Damocles no longer has. Damocles removes it the next time you connect to prod.');
      expect(shown.className).toContain('text-(--d-warning-text)');
      expect(shown.querySelector('svg.lucide-key-round')).not.toBeNull();
      expect(shown.querySelector('button')).toBeNull();
      expect(safety().querySelector('[data-testid="host-card-sign-in"]')!.textContent!.trim()).toBe('Signs in with a password');
      expect(buttonNamed(safety(), 'Set up passwordless login')).toBeUndefined();
    });

    it('connected: Replace the key now opens the batch on this host alone', async () => {
      await openConnect({ hosts: [{ ...MARKED, connection: 'connected' }] });
      await openCardOf();
      await pressPointer(buttonNamed(notice()!, 'Replace the key now')!);
      expect(api.replaceHostKeys).toHaveBeenCalledWith('h1');
    });

    it('removed: the success line names the file, asks for the setup, and Safety offers it again', async () => {
      await openConnect({ hosts: [{ ...MARKED, connection: 'connected', notices: [{ code: 'oldKeyRemoved', params: { file: FILE } }] }] });
      await openCardOf();
      expect(notice()).toBeNull();
      const removed = notice('oldKeyRemoved')!;
      expect(removed.className).toContain('text-(--d-success-text)');
      expect(removed.querySelector('svg.lucide-check')).not.toBeNull();
      expect([...removed.querySelectorAll(':scope > span > span')].map((line) => line.textContent!.replace(/\s+/g, ' ').trim())).toEqual([`Removed the old key from ${FILE}.`, 'Set up passwordless login to sign in without a password again.']);
      expect(removed.querySelector('[dir="ltr"]')!.textContent).toBe(FILE);
      expect(buttonNamed(safety(), 'Set up passwordless login')).toBeDefined();
    });

    it('removed on a host that signs in with its own key: names the file alone, since there is nothing left to set up', async () => {
      await openConnect({ hosts: [{ ...MARKED, connection: 'connected', passwordless: true, notices: [{ code: 'oldKeyRemoved', params: { file: FILE } }] }] });
      await openCardOf();
      expect([...notice('oldKeyRemoved')!.querySelectorAll(':scope > span > span')].map((line) => line.textContent!.replace(/\s+/g, ' ').trim())).toEqual([`Removed the old key from ${FILE}.`]);
      expect(buttonNamed(safety(), 'Set up passwordless login')).toBeUndefined();
    });

    it('shows the control characters of a file the host named', async () => {
      const file = '/home/ci/\u202e.ssh/authorized_keys';
      await openConnect({ hosts: [{ ...MARKED, connection: 'connected', notices: [{ code: 'oldKeyTrusted', params: { failure: 'otherFile', file, other: `${file}2` } }] }] });
      await openCardOf();
      expect([...notice()!.querySelectorAll('[data-testid="old-key-failure-text"] [dir="ltr"]')].map((path) => path.textContent)).toEqual(['/home/ci/\\u{202E}.ssh/authorized_keys2', ...Array(2).fill('/home/ci/\\u{202E}.ssh/authorized_keys')]);
      api.connectHosts([{ ...MARKED, connection: 'connected', notices: [{ code: 'oldKeyRemoved', params: { file } }] }]);
      await flushPromises();
      expect(notice('oldKeyRemoved')!.querySelector('[dir="ltr"]')!.textContent).toBe('/home/ci/\\u{202E}.ssh/authorized_keys');
    });

    it('shows Try again at work, says a failure that came back anew, and keeps focus on the button', async () => {
      const kept = failed({ failure: 'writeFailed', file: FILE, reason: 'EACCES' });
      let answer!: (result: OldKeyResult) => void;
      vi.mocked(api.retryOldKey).mockImplementation(() => new Promise((resolve) => (answer = (value) => resolve({ ok: true, value }))));
      await openConnect({ hosts: [kept] });
      await openCardOf();
      const box = notice()!.querySelector<HTMLElement>('[data-testid="old-key-failure"]')!;
      const again = buttonNamed(box, 'Try again')!;
      const words = (): HTMLElement => box.querySelector<HTMLElement>('[data-testid="old-key-failure-text"]')!;
      const first = words();
      again.focus();
      await pressPointer(again);
      expect(again.getAttribute('aria-busy')).toBe('true');
      expect(again.getAttribute('aria-disabled')).toBe('true');
      expect(again.className).toContain('aria-disabled:opacity-50');
      expect(again.querySelector('svg.d-spinning')).not.toBeNull();
      await pressPointer(again);
      expect(api.retryOldKey).toHaveBeenCalledTimes(1);
      answer({ ok: false, code: 'writeFailed', params: { file: FILE, reason: 'EACCES' } });
      await flushPromises();
      expect([again.getAttribute('aria-busy'), again.getAttribute('aria-disabled'), again.querySelector('svg.d-spinning')]).toEqual([null, null, null]);
      // the same text as a new element, which an alert reads again
      const second = words();
      expect(second).not.toBe(first);
      expect(second.textContent).toBe(first.textContent);
      expect(document.activeElement).toBe(again);
      // a failure with another cause is said as its text changes, and once
      await pressPointer(again);
      api.connectHosts([failed({ failure: 'aclFailed', file: FILE, reason: 'icacls exited 5' })]);
      await flushPromises();
      const third = words();
      expect(third.textContent).toContain('icacls exited 5');
      answer({ ok: false, code: 'aclFailed', params: { file: FILE, reason: 'icacls exited 5' } });
      await flushPromises();
      expect(words()).toBe(third);
      // a call that failed left the notice as it was
      vi.mocked(api.retryOldKey).mockRejectedValueOnce(new Error('No handler'));
      await pressPointer(again);
      await flushPromises();
      expect(words()).not.toBe(third);
      expect(document.activeElement).toBe(again);
    });

    it('a failed removal shows its cause in the failure box, with the command, Try again for the removal alone and Show log', async () => {
      await openConnect({ hosts: [failed({ failure: 'ownership', file: FILE, command: `sudo chown ci '${FILE}'` })] });
      await openCardOf();
      const box = notice()!.querySelector<HTMLElement>('[data-testid="old-key-failure"]')!;
      expect(box.getAttribute('role')).toBe('alert');
      expect(box.dataset.code).toBe('ownership');
      expect(box.querySelector('[data-testid="old-key-failure-text"]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(`${FILE} on prod belongs to another account, so Damocles could not remove the old key. Ask the host's admin to run this, then try again:`);
      expect(box.textContent).toContain(`sudo chown ci '${FILE}'`);
      // the notice keeps its text and the mark: no Replace the key now beside the failure
      expect(notice()!.textContent).toContain('prod still trusts a key Damocles no longer has.');
      expect(buttonNamed(notice()!, 'Replace the key now')).toBeUndefined();
      await pressPointer(buttonNamed(box, 'Try again')!);
      expect(api.retryOldKey).toHaveBeenCalledWith('h1');
      await pressPointer(buttonNamed(box, 'Show log')!);
      expect(api.showHostLog).toHaveBeenCalledWith('h1');
    });

    it('words each removal failure code with its own fix', async () => {
      const cases: ReadonlyArray<readonly [Record<string, string>, string, string | undefined]> = [
        [{ failure: 'writeFailed', file: FILE, reason: 'EACCES' }, `Damocles could not change ${FILE} on prod: EACCES. Fix that on prod, then try again.`, undefined],
        [{ failure: 'writeFailed', file: FILE }, `Damocles could not change ${FILE} on prod: no reason was given. Fix that on prod, then try again.`, undefined],
        [{ failure: 'ownership', file: FILE }, `${FILE} on prod belongs to another account, so Damocles could not remove the old key. Ask the host's admin to give it back to your account, then try again.`, undefined],
        [{ failure: 'aclFailed', file: FILE, reason: 'icacls exited 5' }, `Damocles could not reset the permissions of ${FILE} on prod: icacls exited 5.`, undefined],
        [{ failure: 'accountFailed', file: FILE, reason: 'whoami failed' }, 'Damocles could not name your Windows account on prod: whoami failed.', undefined],
        [{ failure: 'notConnected', file: FILE }, 'The connection to prod closed before Damocles could remove the old key.', undefined],
        [{ failure: 'removeFailed', file: FILE }, 'The Damocles server on prod could not remove the old key. Show log has the details.', undefined],
        [{ failure: 'otherFile', file: FILE, other: `${FILE}2` }, `The Damocles server on prod now keeps keys in ${FILE}2, so it could not remove the old key from ${FILE}. Remove Damocles server with “Remove the key Damocles installed” ticked removes it from ${FILE}.`, undefined],
        [{ failure: 'homeUnreadable', file: '/home/ada/.damocles' }, 'Damocles could not read /home/ada/.damocles on this computer, so it left the old key on prod. Make that folder readable, then try again.', undefined],
      ];
      for (const [params, text, command] of cases) {
        await openConnect({ hosts: [failed(params)] });
        await openCardOf();
        const box = notice()!.querySelector<HTMLElement>('[data-testid="old-key-failure"]')!;
        expect(box.querySelector('[data-testid="old-key-failure-text"]')!.textContent!.replace(/\s+/g, ' ').trim(), params['failure']).toBe(text);
        expect(box.querySelector('[data-testid="command-box"], code')?.textContent?.includes(command ?? '\u0000') ?? false, params['failure']).toBe(command !== undefined);
        for (const wrapper of mounted.splice(0)) wrapper.unmount();
        document.body.innerHTML = '';
      }
    });

    it('an older server offers the update the card holds, and the mark stays', async () => {
      const update = { phase: 'offer', source: 'compatible', serverVersion: '0.9.0', targetVersion: '1.0.0', runningAgents: 0, runningTerminals: 0 } as const;
      await openConnect({ hosts: [{ ...failed({ failure: 'unsupported', file: FILE }), update } as HostCardInfo] });
      await openCardOf();
      const box = notice()!.querySelector<HTMLElement>('[data-testid="old-key-failure"]')!;
      expect(box.querySelector('[data-testid="old-key-failure-text"]')!.textContent!.trim()).toBe('The Damocles server on prod is too old to remove keys.');
      await pressPointer(buttonNamed(box, 'Update the Damocles server on prod')!);
      expect(api.hostUpdateAction).toHaveBeenCalledWith('h1', 'switchNow');
      expect(notice()).not.toBeNull();
    });

    it('ships its strings in every locale', () => {
      for (const locale of ['en', 'el'] as const) {
        for (const key of ['remote.notice.oldKeyTrusted', 'remote.notice.oldKeyRemoved', 'remote.notice.oldKeyRemovedNext', 'remote.notice.replaceKeyNow', 'remote.oldKey.update', 'remote.oldKey.noReason', ...['ownership', 'ownershipManual', 'writeFailed', 'aclFailed', 'accountFailed', 'unsupported', 'notConnected', 'removeFailed', 'otherFile', 'homeUnreadable'].map((code) => `remote.oldKey.failure.${code}`)]) expect(shellI18n.global.te(key, locale), `${locale} ${key}`).toBe(true);
      }
    });
  });

  it("keeps the card's Close in its header row after Rename, whatever the name's length, and closes on it", async () => {
    await openConnect({ hosts: [{ ...PROD, name: 'BOOKSCANNER10_ASTEFANOPOULOS_ADMINISTRATOR', connection: 'connected' }] });
    dialog().querySelector<HTMLElement>('button[aria-label="Details for BOOKSCANNER10_ASTEFANOPOULOS_ADMINISTRATOR"]')!.click();
    await flushPromises();
    const card = await vi.waitFor(() => {
      const shown = dialog().querySelector<HTMLElement>('[data-testid="host-card"]');
      expect(shown).not.toBeNull();
      return shown!;
    });
    const header = card.firstElementChild!;
    const buttons = [...header.querySelectorAll<HTMLElement>('button')].map((button) => button.getAttribute('aria-label'));
    expect(buttons).toEqual(['Rename BOOKSCANNER10_ASTEFANOPOULOS_ADMINISTRATOR', 'Close']);
    // nothing of the dialog lies over the card's corner
    expect(dialog().querySelectorAll('button[aria-label="Close"]')).toHaveLength(1);
    expect(dialog().querySelector('.absolute.top-0.right-0')).toBeNull();
    card.querySelector<HTMLElement>('[data-testid="host-card-close"]')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
  });

  it('puts the card footer in one order: Back, the secondary actions, then the primary at the trailing edge', async () => {
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await flushPromises();
    const footer = await vi.waitFor(() => {
      const primary = dialog().querySelector<HTMLElement>('[data-testid="host-card-open-folder"]');
      expect(primary).not.toBeNull();
      return primary!.parentElement!;
    });
    expect([...footer.querySelectorAll<HTMLElement>('button')].map((button) => button.textContent!.trim())).toEqual(['Back', 'Host settings', 'Show log', 'Open folder...']);
    expect(footer.lastElementChild!.className).toContain('ms-auto');
  });

  it('opens the folder browser of a connected host from its card', async () => {
    await openConnect({ hosts: [{ ...PROD, connection: 'connected' }] });
    dialog().querySelector<HTMLElement>('button[aria-label="Details for prod"]')!.click();
    await flushPromises();
    await vi.waitFor(() => expect(dialog().querySelector('[data-testid="host-card"] [data-testid="host-card-open-folder"]')).not.toBeNull());
    const button = dialog().querySelector<HTMLElement>('[data-testid="host-card"] [data-testid="host-card-open-folder"]')!;
    // the header names the host, so the label is short; its accessible name keeps the host
    expect(button.textContent?.trim()).toBe('Open folder...');
    expect(button.getAttribute('aria-label')).toBe('Open folder on prod...');
    button.click();
    await vi.waitFor(() => expect(api.browseHost).toHaveBeenCalledWith('h1', undefined));
    expect(api.startConnect).not.toHaveBeenCalled();
  });

  describe('Make private (S11, S12 and S13, read)', () => {
    const FOLDER = '/home/ci/.damocles';
    const readRefusal = (sshKeys = 0) => ({ code: 'folderNotPrivate' as const, params: { folder: FOLDER, exposure: 'read', entry: FOLDER, access: 'read', whoKind: 'group', whoName: 'developers', acl: 0, sshKeys } });
    const refused = (sshKeys = 0) => openConnect({ hostId: 'h1', hosts: [{ ...PROD, connection: 'failed', failure: readRefusal(sshKeys) }], attempt: step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure: readRefusal(sshKeys) }) });
    const confirm = () => [...document.querySelectorAll<HTMLElement>('[role="alertdialog"][data-testid="repair-confirm-dialog"]')].find((shown) => shown.dataset['state'] !== 'closed') ?? null;
    const button = (name: string, within: ParentNode = document): HTMLButtonElement | undefined => [...within.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent!.replace(/\s+/g, ' ').trim()) === name);
    const run = (repair: Partial<NonNullable<HostOperations['repair']>>) => api.pushHostOperations({ hostId: 'h1', repair: { mode: 'read', folder: FOLDER, steps: { private: 'running', replace: 'pending', connect: 'pending' }, ...repair } });
    const title = () => document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim();
    async function openRepair(sshKeys = 0): Promise<void> {
      await refused(sshKeys);
      button('Make private...')!.click();
      await flushPromises();
      button('Make private', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalled());
      await flushPromises();
    }

    it('confirms first in a warning dialog naming the folder, with Cancel focused; Escape answers Cancel and focus returns to Make private...', async () => {
      await refused();
      const opener = button('Make private...')!;
      opener.focus();
      opener.click();
      await flushPromises();
      const alert = confirm()!;
      expect(document.getElementById(alert.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe(`Make ${FOLDER} private?`);
      // described by what it does too, not only by the line that ends at "This:"
      const described = alert.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!);
      expect(described[0]!.textContent!.trim()).toBe('Damocles keeps running on prod. This:');
      expect(described[1]!.querySelectorAll('li')).toHaveLength(3);
      for (const part of [described[0]!, document.getElementById(alert.getAttribute('aria-labelledby')!)!]) expect(part.className).toContain('wrap-anywhere');
      expect(alert.textContent).toContain('Damocles keeps running on prod. This:');
      expect([...alert.querySelectorAll('li')].map((item) => item.textContent!.trim())).toEqual([
        `Makes ${FOLDER} and everything in it readable only by you.`,
        'Stops and restarts nothing.',
        'Deletes any sign-in, key or authorization stored there that other accounts could read, so you sign in again. The result lists them.',
      ]);
      expect(alert.querySelector('[data-testid="repair-keys-later"]')).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Cancel', alert)));
      press('Escape');
      await vi.waitFor(() => expect(confirm()).toBeNull());
      expect(api.makePrivate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Make private...')));
    });

    it('adds D22\'s keys line when the folder holds Damocles\' SSH keys', async () => {
      await refused(2);
      button('Make private...')!.click();
      await flushPromises();
      expect(confirm()!.querySelector('[data-testid="repair-keys-later"]')!.textContent!.trim()).toBe('These keys belong to the Damocles app on prod. When it next opens, it lists the hosts that trust them and replaces the keys there.');
    });

    it('runs the read repair in the dialog as three steps, with Cancel Esc ending the run, which closes the dialog once it ended having done nothing', async () => {
      await openRepair();
      expect(api.makePrivate).toHaveBeenCalledWith('h1', 'read', false);
      expect(title()).toBe('Repair prod');
      run({});
      await flushPromises();
      const bar = dialog().querySelector('[role="progressbar"]')!;
      expect(bar.getAttribute('aria-label')).toBe('Repairing prod');
      expect(bar.getAttribute('aria-valuetext')).toBe(`Make ${FOLDER} private`);
      expect([...dialog().querySelectorAll('[data-repair-step]')].map((row) => [row.getAttribute('data-repair-step'), row.getAttribute('data-state'), row.textContent!.replace('…', '').replace(/\s+/g, ' ').trim()])).toEqual([
        ['private', 'active', `Make ${FOLDER} private`],
        ['replace', 'pending', 'Replace exposed sign-ins and keys'],
        ['connect', 'pending', 'Connect'],
      ]);
      run({ steps: { private: 'done', replace: 'done', connect: 'running' }, connect: { step: 'checking', visited: ['connecting', 'authenticating', 'checking'] } });
      await flushPromises();
      expect([...dialog().querySelectorAll('[data-repair-connect] li')].map((row) => [row.textContent!.trim(), row.getAttribute('data-state')])).toEqual([['Connecting', 'done'], ['Authenticating', 'done'], ['Checking server', 'active'], ['Starting', 'pending']]);
      const cancel = button('Cancel Esc')!;
      expect(cancel).toBeDefined();
      cancel.click();
      await flushPromises();
      expect(api.cancelRepair).toHaveBeenCalledWith('h1');
      expect(cancel.textContent).toContain('Cancelling...');
      expect(cancel.getAttribute('aria-disabled')).toBe('true');
      // a second click ends nothing twice, and the dialog waits for the run's end
      cancel.click();
      await flushPromises();
      expect(api.cancelRepair).toHaveBeenCalledTimes(1);
      expect(api.answer).not.toHaveBeenCalled();
      run({ steps: { private: 'done', replace: 'done', connect: 'failed' }, result: { ok: false, code: 'cancelled', params: {} } });
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    });

    it('stays on a cancelled run that had deleted something, naming it, with Try again; Escape then closes', async () => {
      await openRepair();
      run({});
      await flushPromises();
      press('Escape');
      await flushPromises();
      expect(api.cancelRepair).toHaveBeenCalledWith('h1');
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'cancelled', params: {}, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] } });
      await flushPromises();
      expect(api.answer).not.toHaveBeenCalled();
      expect(dialog().querySelector('[data-testid="repair-failure"]')!.textContent!.trim()).toBe('The repair was cancelled before it finished.');
      expect(dialog().querySelector('[data-testid="repair-deleted"]')!.textContent).toContain('~/.damocles/ssh/id_ed25519');
      expect([...dialog().querySelectorAll('[data-failure-actions] button')].map((action) => action.textContent!.trim())).toEqual(['Try again', 'Show log']);
      press('Escape');
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
      expect(api.cancelRepair).toHaveBeenCalledTimes(1);
    });

    it('closes on a second Escape without waiting for the run, and stays cancellable when main could not be asked', async () => {
      await openRepair();
      vi.mocked(api.cancelRepair).mockRejectedValueOnce(new Error('ipc'));
      run({});
      await flushPromises();
      press('Escape');
      await flushPromises();
      expect(button('Cancel Esc')).toBeDefined();
      expect(api.answer).not.toHaveBeenCalled();
      press('Escape');
      await flushPromises();
      expect(api.cancelRepair).toHaveBeenCalledTimes(2);
      expect(api.answer).not.toHaveBeenCalled();
      press('Escape');
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
      expect(api.cancelRepair).toHaveBeenCalledTimes(2);
    });

    it('moves the focus Cancel held to what the ended run offers, and leaves focus that was elsewhere', async () => {
      await openRepair();
      run({});
      await flushPromises();
      button('Cancel Esc')!.focus();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'stageFailed', params: { code: 'killed' } } });
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Try again')));
      vi.mocked(api.makePrivate).mockImplementationOnce(() => new Promise(() => {}));
      button('Try again')!.click();
      run({});
      await flushPromises();
      button('Cancel Esc')!.focus();
      run({ steps: { private: 'done', replace: 'done', connect: 'done' }, result: { ok: true, exposed: [] } });
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Open folder on prod...')));
    });

    it('answers the stage\'s password in its active row', async () => {
      await openRepair();
      run({ prompt: { attemptId: 'r1', promptId: 'p1', kind: 'secret', secretKind: 'password', text: "ci@build-01's password:" } });
      await flushPromises();
      const field = dialog().querySelector<HTMLInputElement>('[data-repair-step="private"] input[aria-label="Password"]')!;
      field.value = 'hunter2';
      field.dispatchEvent(new Event('input'));
      await flushPromises();
      field.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await flushPromises();
      expect(api.answerConnect).toHaveBeenCalledWith('r1', 'p1', 'hunter2', false);
    });

    it('asks about an unknown host key the stage\'s ssh met, and answers it', async () => {
      await openRepair();
      run({ prompt: { attemptId: 'r1', promptId: 'k1', kind: 'hostKey', host: 'build-01.lan', keyType: 'ED25519', fingerprint: 'SHA256:abc' } });
      await flushPromises();
      const alert = document.querySelector<HTMLElement>('[role="alertdialog"][data-testid="host-key-unknown"]')!;
      expect(alert.textContent).toContain('First connection to prod');
      expect(document.querySelector('[data-testid="secret-prompt"]')).toBeNull();
      [...alert.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === 'Connect')!.click();
      await flushPromises();
      expect(api.answerConnect).toHaveBeenCalledWith('r1', 'k1', 'connect', false);
    });

    it('lists what it deleted with each next step when done, then Open folder... and Show log', async () => {
      await openRepair(1);
      run({ steps: { private: 'done', replace: 'done', connect: 'done' }, result: { ok: true, exposed: [
        { secret: 'sshKey', entry: 'ssh/id_ed25519' },
        { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
        { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
        { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
        { secret: 'mcp', entry: 'mcp/oauth/sha256-b' },
        { secret: 'browserProfile', entry: 'browser-profile' },
      ] } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe(`${FOLDER} on prod is private again.`);
      const list = dialog().querySelector('[data-testid="repair-deleted"]')!;
      expect(document.getElementById(list.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Deleted because other accounts could read them:');
      expect([...list.querySelectorAll('li')].map((item) => [...item.querySelectorAll('[data-item-part]')].map((part) => part.textContent!.trim()))).toEqual([
        ['GitHub Copilot sign-in', 'Sign in to GitHub Copilot again and revoke the old sign-in there.'],
        ['Anthropic API key', 'Revoke it in the Anthropic Console, then add a new one in Damocles.'],
        ['SSH key ~/.damocles/ssh/id_ed25519', 'Open Damocles on prod: it lists the hosts that trust this key and replaces it there.'],
        ['MCP authorizations', 'Authorize each MCP server again.'],
        ['The agent\'s browser profile', 'Sign in again on sites the agent\'s browser used, and sign out other sessions there.'],
      ]);
      expect(dialog().querySelector('[role="progressbar"]')!.getAttribute('aria-valuetext')).toBe('Repaired');
      expect(button('Show log')).toBeDefined();
      button('Open folder on prod...')!.click();
      await flushPromises();
      expect(title()).toBe('Open a folder on prod');
    });

    it('says nothing was readable when the stage deleted nothing', async () => {
      await openRepair();
      run({ steps: { private: 'done', replace: 'done', connect: 'done' }, result: { ok: true, exposed: [] } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe(`${FOLDER} on prod is private again. No sign-ins or keys were readable.`);
      expect(dialog().querySelector('[data-testid="repair-deleted"]')).toBeNull();
    });

    it('stops at needsFullRepair with the evidence, whose Make private and start fresh... opens the write confirmation over the run', async () => {
      await openRepair();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'needsFullRepair', params: { folder: FOLDER, exposure: 'write', entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 0 } } });
      await flushPromises();
      const failure = dialog().querySelector('[data-testid="repair-failure"]')!;
      expect(failure.getAttribute('data-code')).toBe('needsFullRepair');
      expect(failure.textContent).toContain(`Another account on prod can now change files in ${FOLDER}, not only read them, so making it private is not enough.`);
      expect(failure.querySelector('[data-testid="failure-evidence"]')!.textContent!.trim()).toBe(`Cause: ${FOLDER}/hooks.json can be changed by user bob (ACL).`);
      expect([...dialog().querySelectorAll('[data-repair-step]')].map((row) => row.getAttribute('data-repair-step'))).toEqual(['private']);
      const opener = button('Make private and start fresh...')!;
      opener.focus();
      opener.click();
      await flushPromises();
      expect(document.getElementById(confirm()!.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Make private and start fresh on prod?');
      button('Cancel', confirm()!)!.click();
      await vi.waitFor(() => expect(confirm()).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Make private and start fresh...')));
    });

    it('names the OS\'s reason and the command to run when the folder could not be made private, with Copy and Try again', async () => {
      await openRepair();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' } } });
      await flushPromises();
      const failure = dialog().querySelector('[data-testid="repair-failure"]')!;
      expect(failure.textContent).toContain(`${FOLDER} on prod could not be made private: Operation not permitted. Run this on prod, then try again:`);
      expect(failure.querySelector('code')!.textContent).toBe(`chmod 700 '${FOLDER}'`);
      // the page's copy hands its listeners the event whose data the clipboard takes
      const copied: string[] = [];
      const execCommand = vi.fn(() => {
        const event = new Event('copy', { cancelable: true }) as Event & { clipboardData: { setData(type: string, text: string): void } };
        event.clipboardData = { setData: (_type, text) => copied.push(text) };
        document.dispatchEvent(event);
        return true;
      });
      Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
      button('Copy', failure)!.click();
      await flushPromises();
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(copied).toEqual([`chmod 700 '${FOLDER}'`]);
      expect(button('Copied', failure)).toBeDefined();
      expect(dialog().querySelector('[data-testid="command-copied"]')!.textContent!.trim()).toBe('Command copied');
      button('Try again')!.click();
      await flushPromises();
      expect(api.makePrivate).toHaveBeenCalledTimes(2);
    });

    it('gives a macOS host each command in a box of its own, as this computer\'s banner does', async () => {
      await openConnect({ hostId: 'h1', hosts: [{ ...PROD, os: 'darwin', connection: 'failed', failure: readRefusal() }], attempt: step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure: readRefusal() }) });
      button('Make private...')!.click();
      await flushPromises();
      button('Make private', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalled());
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' } } });
      await flushPromises();
      expect([...dialog().querySelectorAll('[data-testid="repair-failure"] [data-testid="command-box"] code')].map((code) => code.textContent)).toEqual([`chmod 700 '${FOLDER}'`, `/bin/chmod -N '${FOLDER}'`]);
    });

    it('words each cause of the stage with what lifts it, and shows the command only where it can help', async () => {
      await openRepair();
      const failed = async (params: { readonly reason: string; readonly cause?: string }): Promise<{ readonly text: string; readonly commands: number }> => {
        run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, ...params } } });
        await flushPromises();
        const failure = dialog().querySelector('[data-testid="repair-failure"]')!;
        return { text: failure.querySelector('p')!.textContent!.trim(), commands: failure.querySelectorAll('[data-testid="command-box"]').length };
      };
      const could = `${FOLDER} on prod could not be made private: `;
      const run1 = 'Run this on prod, then try again:';
      expect(await failed({ reason: 'find', cause: 'toolMissing' })).toEqual({ text: `${could}the program find is not installed. Install the findutils package, then try again.`, commands: 0 });
      expect(await failed({ reason: 'root', cause: 'notEntered' })).toEqual({ text: `${could}the folder belongs to root, and you cannot open it. Ask an administrator to make you its owner, then try again.`, commands: 0 });
      expect(await failed({ reason: '/home/ci', cause: 'leadsToHome' })).toEqual({ text: `${could}the folder leads to /home/ci, which holds your home folder. Make it a folder of its own, then try again.`, commands: 0 });
      expect(await failed({ reason: '', cause: 'stillOpen' })).toEqual({ text: `${could}the folder is still open to other accounts, as on a drive that keeps no permissions. ${run1}`, commands: 1 });
      expect(await failed({ reason: '', cause: 'script' })).toEqual({ text: `${could}a step of the repair's script failed; the log has the details. ${run1}`, commands: 1 });
      // the system's own words end in the sentence's one full stop, and an empty text is said to be none
      expect(await failed({ reason: 'Access is denied.' })).toEqual({ text: `${could}Access is denied. ${run1}`, commands: 1 });
      expect(await failed({ reason: '' })).toEqual({ text: `${could}the operating system gave no reason. ${run1}`, commands: 1 });
    });

    it('names what could not be deleted apart from what was, on every failure, and a config file on its own, never as deleted', async () => {
      await openRepair();
      const kept = [{ secret: 'browserProfile', entry: 'browser-profile' }, { secret: 'sshKey', entry: 'ssh/id_ed25519' }] as const;
      const itemsOf = (testId: string) => [...dialog().querySelectorAll(`[data-testid="${testId}"] li`)].map((item) => [...item.querySelectorAll('[data-item-part]')].map((part) => part.textContent!.trim()));
      const headingOf = (testId: string) => document.getElementById(dialog().querySelector(`[data-testid="${testId}"]`)!.getAttribute('aria-labelledby')!)!.textContent!.trim();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notDeleted', params: {}, exposed: [{ secret: 'mcp', entry: 'mcp/oauth/a' }, { secret: 'configTokens', entry: 'mcp.json' }], kept } });
      await flushPromises();
      const failure = dialog().querySelector('[data-testid="repair-failure"]')!;
      expect(failure.getAttribute('data-code')).toBe('notDeleted');
      expect(failure.textContent!.trim()).toBe(`${FOLDER} on prod is private now, but Damocles could not delete everything other accounts could read. Close the agent's browser and other programs there that have it open, then try again.`);
      expect(headingOf('repair-kept')).toBe('Not deleted yet:');
      expect(itemsOf('repair-kept')).toEqual([
        ['The agent\'s browser profile', 'Sign in again on sites the agent\'s browser used, and sign out other sessions there.'],
        ['SSH key ~/.damocles/ssh/id_ed25519', 'Once it is deleted, open Damocles on prod: it lists the hosts that trust this key and replaces it there.'],
      ]);
      expect(itemsOf('repair-deleted').map(([name]) => name)).toEqual(['MCP authorizations']);
      expect(headingOf('repair-configs')).toBe('Config files other accounts could read:');
      expect(itemsOf('repair-configs')).toEqual([['Config file ~/.damocles/mcp.json', 'If you typed tokens or keys into this file, revoke them where they were issued and put new ones in. Damocles kept the file.']]);
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'stageFailed', params: { code: 'killed' }, kept } });
      await flushPromises();
      expect(itemsOf('repair-kept')).toHaveLength(2);
      // a config file alone was readable: the result does not say that nothing was
      run({ steps: { private: 'done', replace: 'done', connect: 'done' }, result: { ok: true, exposed: [{ secret: 'configTokens', entry: 'pi/agent/models.json' }] } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe(`${FOLDER} on prod is private again.`);
      expect(dialog().querySelector('[data-testid="repair-deleted"]')).toBeNull();
    });

    it('puts only the failure\'s sentences in the alert, and says the end of a run from a region no list or button is in', async () => {
      await openRepair();
      const said = () => dialog().querySelector('[data-testid="repair-said"]')!;
      const region = said();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'no' }, exposed: [{ secret: 'mcp', entry: 'mcp/oauth/a' }] } });
      await flushPromises();
      const failure = dialog().querySelector('[data-testid="repair-failure"]')!;
      expect(failure.getAttribute('role')).toBeNull();
      expect(failure.querySelector('[role="alert"]')!.textContent!.trim()).toMatch(/^\/home.*try again:$/);
      for (const live of ['[role="alert"]', '[aria-live]', '[role="status"]']) expect([...dialog().querySelectorAll(`${live} button, ${live} ul`)], live).toEqual([]);
      run({ steps: { private: 'done', replace: 'done', connect: 'done' }, result: { ok: true, exposed: [] } });
      await flushPromises();
      expect(said()).toBe(region);
      expect(region.getAttribute('aria-live')).toBe('polite');
      expect(region.textContent!.trim()).toBe(`${FOLDER} on prod is private again. No sign-ins or keys were readable.`);
    });

    it('says nothing was copied when the page copied nothing', async () => {
      await openRepair();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'no' } } });
      await flushPromises();
      Object.defineProperty(document, 'execCommand', { value: vi.fn(() => false), configurable: true });
      button('Copy')!.click();
      await flushPromises();
      expect(button('Copied')).toBeUndefined();
      expect(dialog().querySelector('[data-testid="command-copied"]')!.textContent).toBe('');
    });

    it('sets every path of the confirmation and the run in the mono face, left to right, and names the step plainly to assistive technology', async () => {
      const paths = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('span[dir="ltr"].font-mono')].map((path) => path.textContent);
      await refused();
      button('Make private...')!.click();
      await flushPromises();
      expect(paths(confirm()!)).toEqual([FOLDER, FOLDER]);
      button('Make private', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalled());
      await flushPromises();
      expect(paths(dialog().querySelector('[data-repair-step="private"]')!)).toEqual([FOLDER]);
      expect(dialog().querySelector('[data-testid="repair-progress"]')!.getAttribute('aria-valuetext')).toBe(`Make ${FOLDER} private`);
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'needsFullRepair', params: { ...readRefusal().params, exposure: 'write', entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 } } });
      await flushPromises();
      expect(paths(dialog().querySelector('[data-testid="repair-failure"]')!)).toEqual([FOLDER, `${FOLDER}/hooks.json`]);
      expect(dialog().querySelector('[data-testid="repair-progress"] > span')!.getAttribute('style')).toContain('scaleX(0.04)');
      run({ steps: { private: 'done', replace: 'done', connect: 'done' }, result: { ok: true, exposed: [] } });
      await flushPromises();
      expect(paths(dialog().querySelector('[data-testid="repair-done"]')!)).toEqual([FOLDER]);
    });

    it('lists what the stage deleted under the failure when the folder could not be made private afterwards', async () => {
      await openRepair();
      run({ steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' }, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-failure"]')!.getAttribute('data-code')).toBe('notMadePrivate');
      expect(dialog().querySelector('[data-testid="repair-done"]')).toBeNull();
      const list = dialog().querySelector('[data-testid="repair-deleted"]')!;
      expect(document.getElementById(list.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Deleted because other accounts could read them:');
      expect([...list.querySelectorAll('li')].map((item) => item.querySelector('[data-item-part]')!.textContent!.trim())).toEqual(['SSH key ~/.damocles/ssh/id_ed25519']);
    });

    // icacls passes a folder's change on to a file inside with a second name elsewhere, so only Try again's own pass closes it
    it('shows a Windows host no command, only that Try again closes the folder, in English and Greek', async () => {
      await openConnect({ hostId: 'h1', hosts: [{ ...PROD, os: 'win32', connection: 'failed', failure: readRefusal() }], attempt: step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure: readRefusal() }) });
      shellI18n.global.locale.value = 'el';
      await flushPromises();
      button('Να γίνει ιδιωτικός...')!.click();
      await flushPromises();
      button('Να γίνει ιδιωτικός', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalled());
      run({ folder: 'C:\\Users\\ci\\.damocles', steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: 'C:\\Users\\ci\\.damocles', reason: 'denied' } } });
      await flushPromises();
      const failure = dialog().querySelector('[data-testid="repair-failure"]')!;
      expect(failure.querySelector('code')).toBeNull();
      expect(failure.textContent).toContain('Το «Δοκιμάστε ξανά» κλείνει κάθε καταχώρισή του που μπορεί να φτάσει άλλος λογαριασμός.');
      expect(title()).toBe('Επισκευή του prod');
      shellI18n.global.locale.value = 'en';
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-failure"]')!.textContent).toContain('C:\\Users\\ci\\.damocles on prod could not be made private: denied. Try again closes each entry of it that another account can reach.');
    });
  });

  describe('Make private and start fresh (S11, S12 and S13, write)', () => {
    const FOLDER = '/home/ci/.damocles';
    const QUARANTINE = '/home/ci/.damocles-quarantine-20260714-143207';
    const WORKTREES_MOVE = "Chats' git worktrees move too, with their unsaved work: Damocles reconnects them to their projects, and the result lists each.";
    const writeRefusal = (sshKeys = 0) => ({ code: 'folderNotPrivate' as const, params: { folder: FOLDER, exposure: 'write', entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys } });
    const pendingRefusal = (hosts = '') => ({ code: 'repairPending' as const, params: { folder: FOLDER, hosts } });
    const refused = (failure: NonNullable<HostCardInfo['failure']> = writeRefusal(), host: Partial<HostCardInfo> = {}) => openConnect({ hostId: 'h1', hosts: [{ ...PROD, connection: 'failed', failure, ...host }], attempt: step({ step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure }) });
    const confirm = () => [...document.querySelectorAll<HTMLElement>('[role="alertdialog"][data-testid="repair-confirm-dialog"]')].find((shown) => shown.dataset['state'] !== 'closed') ?? null;
    const button = (name: string, within: ParentNode = document): HTMLButtonElement | undefined => [...within.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent!.replace(/\s+/g, ' ').trim()) === name);
    const STARTED = { stop: 'running', private: 'pending', quarantine: 'pending', connect: 'pending' } as const;
    const run = (repair: Partial<NonNullable<HostOperations['repair']>>) => api.pushHostOperations({ hostId: 'h1', repair: { mode: 'write', folder: FOLDER, steps: STARTED, ...repair } });
    const title = () => document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim();
    const rowsOf = () => [...dialog().querySelectorAll('[data-repair-step]')].map((row) => [row.getAttribute('data-repair-step'), row.getAttribute('data-state')]);
    const failureBox = () => dialog().querySelector<HTMLElement>('[data-testid="repair-failure"]')!;
    async function openRepair(failure: NonNullable<HostCardInfo['failure']> = writeRefusal(), host: Partial<HostCardInfo> = {}): Promise<void> {
      await refused(failure, host);
      button('Make private and start fresh...')!.click();
      await flushPromises();
      button('Stop and start fresh', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalled());
      await flushPromises();
    }
    // the page's copy hands its listeners the event whose data the clipboard takes
    function captureCopies(): string[] {
      const copied: string[] = [];
      const execCommand = vi.fn(() => {
        const event = new Event('copy', { cancelable: true }) as Event & { clipboardData: { setData(type: string, text: string): void } };
        event.clipboardData = { setData: (_type, text) => copied.push(text) };
        document.dispatchEvent(event);
        return true;
      });
      Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
      return copied;
    }

    it('confirms in a danger dialog listing what it does and the revoke note, Cancel focused; Escape answers Cancel and focus returns to the opener', async () => {
      const warned = vi.spyOn(console, 'warn');
      await refused();
      const opener = button('Make private and start fresh...')!;
      opener.focus();
      opener.click();
      await flushPromises();
      const alert = confirm()!;
      expect(alert.getAttribute('data-mode')).toBe('write');
      expect(alert.querySelector('header > span[aria-hidden="true"]')!.getAttribute('style')).toContain('var(--d-danger)');
      expect(document.getElementById(alert.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Make private and start fresh on prod?');
      expect(alert.textContent).toContain(`Another account could change files in ${FOLDER}, so Damocles does not trust what is in it. This:`);
      const steps = alert.querySelector('ol[data-testid="repair-write-steps"]')!;
      expect(alert.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id))).toEqual([expect.objectContaining({ textContent: expect.stringContaining('Another account could change files') }), steps]);
      expect([...steps.children].map((item) => item.querySelector('[data-step-text]')!.textContent!.trim())).toEqual([
        'Stops Damocles on prod: its terminals and running chats end.',
        `Makes ${FOLDER} private.`,
        `Moves it aside to ${FOLDER}-quarantine-<time>, kept private for your review. ${WORKTREES_MOVE}`,
        'Installs a fresh, checked server. Chats, memories and settings on prod no longer appear in Damocles; they stay in the moved folder.',
      ]);
      // vue-i18n takes a bare <time> in a message for HTML
      expect(warned.mock.calls.filter(([line]) => String(line).includes('HTML'))).toEqual([]);
      warned.mockRestore();
      // stage 1 refused, so no daemon connection holds running work to list
      expect(api.removalInfo).not.toHaveBeenCalled();
      expect(alert.querySelector('[data-testid="removal-run"]')).toBeNull();
      const note = alert.querySelector('[data-testid="repair-revoke-note"]')!;
      expect([...note.querySelectorAll('p')].map((paragraph) => paragraph.textContent!.trim())).toEqual(['Sign-ins and keys left in the moved folder may have been copied: revoke them. The result lists them.']);
      expect(button('Stop and start fresh', alert)!.className).toContain('destructive');
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Cancel', alert)));
      press('Escape');
      await vi.waitFor(() => expect(confirm()).toBeNull());
      expect(api.makePrivate).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(button('Make private and start fresh...')));
    });

    it('adds D22\'s keys paragraph to the revoke note only when the folder holds Damocles\' SSH keys', async () => {
      await refused(writeRefusal(2));
      button('Make private and start fresh...')!.click();
      await flushPromises();
      expect([...confirm()!.querySelectorAll('[data-testid="repair-revoke-note"] p')].map((paragraph) => paragraph.textContent!.trim())).toEqual([
        'Sign-ins and keys left in the moved folder may have been copied: revoke them. The result lists them.',
        'These keys belong to the Damocles app on prod. When it next opens, it lists the hosts that trust them and replaces the keys there.',
      ]);
    });

    it('lists a connected host\'s running work under the first step, as Remove Damocles server lists it', async () => {
      vi.mocked(api.removalInfo).mockResolvedValueOnce(opened({ runs: [{ kind: 'chat' as const, id: 'c9', title: 'Fix the flaky login test', state: 'running' as const }, { kind: 'terminal' as const, id: 't9', title: 'npm run dev', state: 'running' as const }], offerRemoveKey: false, offerDisableLinger: false, otherDevices: [], sharedKeyHosts: [], sharedKeyHostCount: 0 }));
      await refused(writeRefusal(), { connection: 'connected' });
      button('Make private and start fresh...')!.click();
      await vi.waitFor(() => expect(confirm()).not.toBeNull());
      expect(api.removalInfo).toHaveBeenCalledWith('h1');
      const list = confirm()!.querySelector('ol[data-testid="repair-write-steps"] > li:first-child ul')!;
      expect(list.getAttribute('aria-label')).toBe('Running on prod');
      expect([...list.querySelectorAll('[data-testid="removal-run"]')].map((item) => [item.getAttribute('data-kind'), ...[...item.querySelectorAll('span')].map((part) => part.textContent!.trim())])).toEqual([
        ['chat', 'Fix the flaky login test', 'agent'],
        ['terminal', 'npm run dev', 'terminal'],
      ]);
    });

    it('opens the write confirmation for a pending repair, with and without other hosts, and runs the write repair on its folder', async () => {
      await refused(pendingRefusal('build-02 build-03'));
      button('Make private and start fresh...')!.click();
      await flushPromises();
      expect(document.getElementById(confirm()!.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Make private and start fresh on prod?');
      expect(confirm()!.textContent).toContain(`Makes ${FOLDER} private.`);
      button('Stop and start fresh', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalledWith('h1', 'write', false));
      await flushPromises();
      expect(title()).toBe('Repair prod');
    });

    it('runs the write repair as four steps, naming where the old folder goes and which server versions it deletes, with the password in the active row', async () => {
      await openRepair(pendingRefusal());
      expect(api.makePrivate).toHaveBeenCalledWith('h1', 'write', false);
      run({ prompt: { attemptId: 'r1', promptId: 'p1', kind: 'secret', secretKind: 'password', text: "ci@build-01's password:" } });
      await flushPromises();
      const bar = dialog().querySelector('[role="progressbar"]')!;
      expect(bar.getAttribute('aria-label')).toBe('Repairing prod');
      expect(bar.getAttribute('aria-valuemax')).toBe('4');
      expect(bar.getAttribute('aria-valuetext')).toBe('Stop Damocles on prod');
      expect(rowsOf()).toEqual([['stop', 'active'], ['private', 'pending'], ['quarantine', 'pending'], ['connect', 'pending']]);
      expect([...dialog().querySelectorAll('[data-repair-step] [data-step-label]')].map((label) => label.textContent!.trim())).toEqual(['Stop Damocles on prod', `Make ${FOLDER} private`, 'Move the old folder aside', 'Connect and install a checked copy']);
      expect(dialog().querySelectorAll('[data-repair-step="quarantine"] [data-repair-sub]').length).toBe(0);
      const field = dialog().querySelector<HTMLInputElement>('[data-repair-step="stop"] input[aria-label="Password"]')!;
      field.value = 'hunter2';
      field.dispatchEvent(new Event('input'));
      await flushPromises();
      field.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await flushPromises();
      expect(api.answerConnect).toHaveBeenCalledWith('r1', 'p1', 'hunter2', false);
      const subs = () => [...dialog().querySelectorAll('[data-repair-step="quarantine"] [data-repair-sub]')].map((sub) => sub.textContent!.replace(/\s+/g, ' ').trim());
      const versions = { quarantine: QUARANTINE, installFolder: '/opt/damocles', versionsDeleted: true } as const;
      // deleted is said only once a version was, and its step is done
      run({ ...versions, steps: { stop: 'done', private: 'done', quarantine: 'running', connect: 'pending' } });
      await flushPromises();
      expect(subs()).toEqual([`To ${QUARANTINE}.`]);
      run({ quarantine: QUARANTINE, installFolder: '/opt/damocles', steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'running' } });
      await flushPromises();
      expect(subs()).toEqual([`To ${QUARANTINE}.`]);
      run({ ...versions, steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'running' } });
      await flushPromises();
      expect(subs()).toEqual([`To ${QUARANTINE}.`, 'Server versions in /opt/damocles are deleted.']);
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'running' }, quarantine: QUARANTINE, connect: { step: 'installing', visited: ['connecting', 'authenticating', 'checking', 'installing'] } });
      await flushPromises();
      expect([...dialog().querySelectorAll('[data-repair-connect] li')].map((row) => [row.textContent!.trim(), row.getAttribute('data-state')])).toEqual([['Connecting', 'done'], ['Authenticating', 'done'], ['Checking server', 'done'], ['Installing', 'active'], ['Starting', 'pending']]);
      // the old folder moved, so the cancelled run stays to name it
      button('Cancel Esc')!.click();
      await flushPromises();
      expect(api.cancelRepair).toHaveBeenCalledWith('h1');
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'failed' }, quarantine: QUARANTINE, result: { ok: false, code: 'cancelled', params: {}, quarantine: QUARANTINE, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] } });
      await flushPromises();
      expect(api.answer).not.toHaveBeenCalled();
      expect(dialog().querySelector('[data-testid="repair-quarantine"] code')!.textContent).toBe(QUARANTINE);
      expect(dialog().querySelector('[data-testid="repair-revoke"]')!.textContent).toContain('.damocles/ssh/id_ed25519');
      // it ended before its connect started, which shows no steps of one
      expect(dialog().querySelector('[data-repair-connect]')).toBeNull();
    });

    const DISTRO = { kind: 'wsl', wsl: { distro: 'Ubuntu', version: 2, state: 'running', isDefault: true } } satisfies Partial<HostCardInfo>;
    const DEVCONTAINER = { kind: 'container', container: { origin: 'devcontainer', state: 'running', engine: 'docker', workspaceFolder: '/work/app' } } satisfies Partial<HostCardInfo>;
    for (const [host, first] of [[DISTRO, 'Starting prod'], [DEVCONTAINER, 'Attaching']] as const) {
      it(`lists the connect of a ${host.kind} host with its own first step and no Authenticating`, async () => {
        await openRepair(writeRefusal(), host);
        run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'running' }, quarantine: QUARANTINE, connect: { step: 'checking', visited: ['connecting', 'checking'] } });
        await flushPromises();
        const steps = () => [...dialog().querySelectorAll('[data-repair-connect] li')].map((row) => [row.textContent!.trim(), row.getAttribute('data-state')]);
        expect(steps()).toEqual([[first, 'done'], ['Checking server', 'active'], ['Starting', 'pending']]);
        run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, result: { ok: true, exposed: [], left: [] } });
        await flushPromises();
        expect(steps()).toEqual([[first, 'done'], ['Checking server', 'done'], ['Starting', 'done']]);
      });
    }

    // the data volume keeps its place, so its entries move aside inside it; without the volume the folder itself moves
    it('names where the entries of a dev container\'s data volume go, and the folder\'s own move without the volume', async () => {
      await refused(writeRefusal(), DEVCONTAINER);
      button('Make private and start fresh...')!.click();
      await flushPromises();
      const moves = () => confirm()!.querySelectorAll('ol[data-testid="repair-write-steps"] [data-step-text]')[2]!.textContent!.trim();
      expect(moves()).toBe(`Moves it aside to ${FOLDER}/.damocles-quarantine-<time>-*, kept private for your review. ${WORKTREES_MOVE}`);
      api.connectHosts([{ ...PROD, ...DEVCONTAINER, container: { ...DEVCONTAINER.container, withoutDataVolume: true }, connection: 'failed', failure: writeRefusal() }]);
      await flushPromises();
      expect(moves()).toBe(`Moves it aside to ${FOLDER}-quarantine-<time>, kept private for your review. ${WORKTREES_MOVE}`);
    });

    it('when done names the old folder with Copy, the cause in the past, and what to revoke, then Open folder on prod... and Show log', async () => {
      await openRepair(writeRefusal(1));
      const copied = captureCopies();
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, quarantine: QUARANTINE, result: { ok: true, exposed: [], quarantine: QUARANTINE, evidence: { entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 }, left: [
        { secret: 'sshKey', entry: 'ssh/id_ed25519' },
        { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
        { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
        { secret: 'mcp', entry: 'mcp/oauth/sha256-b' },
        { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
        { secret: 'piAuth', entry: 'pi/agent/auth.json' },
        { secret: 'browserProfile', entry: 'browser-profile' },
      ] } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe('prod is private again and runs a fresh, checked server.');
      const quarantine = dialog().querySelector<HTMLElement>('[data-testid="repair-quarantine"]')!;
      expect(dialog().querySelector('[data-testid="repair-quarantine-heading"]')!.textContent!.trim()).toBe('The old folder, kept private for your review:');
      expect(quarantine.querySelector('code')!.textContent).toBe(QUARANTINE);
      button('Copy', quarantine)!.click();
      await flushPromises();
      expect(copied).toEqual([QUARANTINE]);
      expect(button('Copied', quarantine)).toBeDefined();
      expect(quarantine.querySelector('[data-testid="command-copied"]')!.textContent!.trim()).toBe('Path copied');
      expect(dialog().querySelector('[data-testid="repair-evidence"]')!.textContent!.trim()).toBe(`Cause: ${FOLDER}/hooks.json could be changed by user bob (ACL).`);
      const list = dialog().querySelector('[data-testid="repair-revoke"]')!;
      expect(document.getElementById(list.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Revoke these sign-ins and keys left in the old folder:');
      expect([...list.querySelectorAll('li')].map((item) => [...item.querySelectorAll('[data-item-part]')].map((part) => part.textContent!.trim()))).toEqual([
        ['GitHub Copilot sign-in', 'Revoke it in GitHub under Settings, Applications, then sign in again.'],
        ['Anthropic API key', 'Revoke it in the Anthropic Console, then add a new one in Damocles.'],
        ['The agent\'s sign-ins and API keys', 'Revoke them at each provider the agent used, then sign in again.'],
        ['SSH key .damocles/ssh/id_ed25519', 'Open Damocles on prod: it lists the hosts that trust this key and replaces it there.'],
        ['MCP authorizations', 'Revoke them in each MCP server\'s settings, then authorize each MCP server again.'],
        ['The agent\'s browser profile', 'Sign out the sessions of sites the agent\'s browser used, then sign in again.'],
      ]);
      expect(dialog().querySelector('[data-testid="repair-deleted"]')).toBeNull();
      expect(dialog().querySelector('[role="progressbar"]')!.getAttribute('aria-valuetext')).toBe('Repaired');
      expect(button('Show log')).toBeDefined();
      const open = button('Open folder on prod...')!;
      expect(open.textContent!.trim()).toBe('Open folder on prod...');
      open.click();
      await flushPromises();
      expect(title()).toBe('Open a folder on prod');
    });

    describe('the git worktrees that moved with the old folder', () => {
      const place = (id: string): string => `${QUARANTINE}/worktrees/app-0a1b2c/${id}`;
      const worktree = (id: string, more: object): object => ({ from: `${FOLDER}/worktrees/app-0a1b2c/${id}`, to: place(id), project: "/srv/ci's app", record: `/srv/ci's app/.git/worktrees/${id}`, branch: `damocles/${id}`, ...more });
      const list = () => dialog().querySelector<HTMLElement>('[data-testid="repair-worktrees"]');
      const itemsOf = () => [...list()!.querySelectorAll(':scope > li')].map((item) => ({
        state: item.getAttribute('data-state'),
        parts: [...item.querySelectorAll('[data-item-part]')].map((part) => part.textContent!.replace(/\s+/g, ' ').trim()),
        boxes: [...item.querySelectorAll('[data-testid="command-box"] code')].map((code) => code.textContent),
      }));
      const command = (id: string): string => `git -C '/srv/ci'\\''s app' worktree repair '${place(id)}' && git -C '/srv/ci'\\''s app' worktree unlock '${place(id)}'`;
      // first a .git file that names the worktree's own record, for one whose .git named another
      const relink = (id: string): string => `rm -f '${place(id)}/.git' && printf 'gitdir: %s\\n' '/srv/ci'\\''s app/.git/worktrees/${id}' > '${place(id)}/.git' && ${command(id)}`;
      const shown = async (result: object): Promise<void> => {
        run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, quarantine: QUARANTINE, result } as Partial<NonNullable<HostOperations['repair']>>);
        await flushPromises();
      };

      it('are listed with their project, branch and new path to copy: the reconnected, then each one locked for review with why and what to run', async () => {
        await openRepair();
        const copied = captureCopies();
        await shown({ ok: true, exposed: [], quarantine: QUARANTINE, left: [], moreWorktrees: 2, worktrees: [
          worktree('y1', { state: 'reconnected' }),
          worktree('d1', { state: 'reconnected', branch: undefined }),
          ...['changed', 'foreign', 'ambiguous', 'failed', 'unlocked'].map((cause) => worktree(cause, { state: 'review', cause })),
          { from: `${FOLDER}/worktrees/old-0a1b2c/g1`, to: place('g1'), state: 'review', cause: 'gone' },
        ] });
        expect(document.getElementById(list()!.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Git worktrees that moved with the old folder:');
        expect(dialog().querySelector('[data-testid="repair-worktrees-check"]')!.textContent!.trim()).toBe('Another account could have changed their files: check them before you run, build or merge anything.');
        const reconnected = 'Reconnected to its project, with its branch and unsaved work.';
        const review = (id: string, text: string, commands = [command(id)]): object => ({ state: 'review', parts: [`ci's app damocles/${id}`, text], boxes: [place(id), ...commands] });
        expect(itemsOf()).toEqual([
          { state: 'reconnected', parts: ["ci's app damocles/y1", reconnected], boxes: [place('y1')] },
          { state: 'reconnected', parts: ["ci's app", reconnected], boxes: [place('d1')] },
          review('changed', 'Locked for review: its .git file names another record. Damocles pointed the project\'s record at the new place and changed nothing in the folder. Check its files, then run this on prod, which first gives it a .git file that names its own record:', [relink('changed')]),
          review('foreign', 'Locked for review: the folder, a folder above it or an entry in it belongs to another account or can be changed by one, so the project\'s record still names the old place. Run no git command in it; copy only what you checked.', []),
          review('ambiguous', 'Locked for review: more than one record in your projects names it. Check which project it belongs to and its files, then run this on prod for that project:', [relink('ambiguous')]),
          review('failed', 'Locked for review: the repair ended before it pointed the project\'s record at the new place. Check its files, then run this on prod:'),
          review('unlocked', 'Another account owns the record of it in its project, so Damocles changed nothing there, and git may drop that record. Copy only what you checked.', []),
          { state: 'review', parts: ['Git worktree', 'Damocles found no record of it in your projects on prod: the project was deleted or is on another machine. Its files are in the moved folder: copy what you need.'], boxes: [place('g1')] },
        ]);
        expect(dialog().querySelector('[data-testid="repair-worktrees-more"]')!.textContent!.trim()).toBe('2 more worktrees moved too. Run git worktree list in your projects: those marked locked wait for your review.');
        const first = list()!.querySelector<HTMLElement>('[data-testid="command-box"]')!;
        button('Copy', first)!.click();
        await flushPromises();
        expect(copied).toEqual([place('y1')]);
        expect(first.querySelector('[data-testid="command-copied"]')!.textContent!.trim()).toBe('Path copied');
      });

      it('give a Windows host PowerShell\'s form of the command, and none for a path the stage could not report whole', async () => {
        await openRepair();
        const to = "C:\\Users\\o'neil\\.damocles-quarantine-20260714-143207\\worktrees\\app\\x1";
        await shown({ ok: true, exposed: [], quarantine: QUARANTINE, left: [], worktrees: [
          { from: 'C:\\x', to, project: 'C:\\work\\app', branch: 'b', state: 'review', cause: 'failed' },
          { from: 'x', to: `${place('x')}\uFFFD`, project: '/srv/app', branch: 'b', state: 'review', cause: 'failed' },
        ] });
        const [windows, mangled] = itemsOf();
        const quoted = "'C:\\Users\\o''neil\\.damocles-quarantine-20260714-143207\\worktrees\\app\\x1'";
        expect(windows).toMatchObject({ parts: [expect.stringMatching(/^app b/), expect.stringMatching(/ then run this in PowerShell on prod:$/)], boxes: [to, `git -C 'C:\\work\\app' worktree repair ${quoted}; if ($?) { git -C 'C:\\work\\app' worktree unlock ${quoted} }`] });
        expect(mangled!.boxes).toHaveLength(1);
        expect(dialog().querySelector('[data-testid="repair-worktrees-more"]')).toBeNull();
      });

      it('stay listed on a failure after the move, and the list is absent when none moved', async () => {
        await openRepair();
        run({ steps: { stop: 'done', private: 'done', quarantine: 'failed', connect: 'pending' }, quarantine: QUARANTINE, result: { ok: false, code: 'stageFailed', params: { code: 'killed' }, quarantine: QUARANTINE, left: [], worktrees: [worktree('x1', { state: 'review', cause: 'failed' })] } } as Partial<NonNullable<HostOperations['repair']>>);
        await flushPromises();
        expect(itemsOf().map(({ boxes }) => boxes)).toEqual([[place('x1'), command('x1')]]);
        await shown({ ok: true, exposed: [], quarantine: QUARANTINE, left: [] });
        expect(list()).toBeNull();
      });
    });

    // a handle another account opened before the repair stays on the old folder (Windows)
    describe('says that another account may still change the old folder, and never that it is private', () => {
      const WARNING = 'Another account on prod may still change the old folder\'s permissions until it signs out or Windows restarts. Restart Windows there, then check them before you use anything in that folder.';
      const KEPT = 'The old folder, kept for your review:';
      const heldOpen = () => dialog().querySelector<HTMLElement>('[data-testid="repair-held-open"]');
      const headings = () => [...dialog().querySelectorAll('[data-testid="repair-quarantine-heading"]')].map((heading) => heading.textContent!.trim());
      const shown = async (failedAt: 'private' | 'quarantine' | 'connect' | undefined, result: object): Promise<void> => {
        const order = FOLDER_REPAIR_STEPS.write;
        const at = failedAt === undefined ? order.length : order.indexOf(failedAt);
        run({ steps: Object.fromEntries(order.map((name, index) => [name, index < at ? 'done' : index === at ? 'failed' : 'pending'])), quarantine: QUARANTINE, result } as Partial<NonNullable<HostOperations['repair']>>);
        await flushPromises();
      };

      it('beside its path once the repair is done, and only then', async () => {
        await openRepair();
        await shown(undefined, { ok: true, exposed: [], quarantine: QUARANTINE, left: [], heldOpen: true });
        expect(heldOpen()!.textContent!.trim()).toBe(WARNING);
        expect(dialog().querySelector('[data-testid="repair-said"]')!.textContent!.trim()).toBe(`prod runs a fresh, checked server in a new private folder. ${WARNING}`);
        expect(headings()).toEqual([KEPT]);
        expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe('prod runs a fresh, checked server in a new private folder.');
        await shown(undefined, { ok: true, exposed: [], quarantine: QUARANTINE, left: [] });
        expect(heldOpen()).toBeNull();
      });

      it.each([
        ['deleteFailed', 'quarantine', { params: { quarantine: QUARANTINE, installFolder: '/opt/damocles' } }, `The old folder is in ${QUARANTINE}, but the server versions in /opt/damocles could not be deleted. Show log has the details.`, []],
        ['stageFailed', 'quarantine', { params: { code: 'killed' } }, 'The repair on prod stopped before its script ended. Show log has the details.', [KEPT]],
        ['connectFailed', 'connect', { params: {}, failure: { code: 'permissionDenied', params: {} } }, 'prod refused the sign-in. Check your key, agent or password.', [KEPT]],
        ['cancelled', 'connect', { params: {} }, 'The repair was cancelled before it finished.', [KEPT]],
      ] as const)('on %s after the move, whose own text says nothing of the folder before it', async (code, failedAt, rest, text, kept) => {
        await openRepair();
        await shown(failedAt, { ok: false, code, ...rest, quarantine: QUARANTINE, left: [], heldOpen: true });
        expect(failureBox().querySelector('p')!.textContent!.trim()).toBe(text);
        expect(heldOpen()!.textContent!.trim()).toBe(WARNING);
        expect(headings()).toEqual(kept);
      });

      it('and not where nothing moved: a cancelled run and a lost transport say only that', async () => {
        await openRepair();
        await shown('private', { ok: false, code: 'cancelled', params: {}, heldOpen: true });
        expect(failureBox().querySelector('p')!.textContent!.trim()).toBe('The repair was cancelled before it finished.');
        await shown('private', { ok: false, code: 'connectFailed', params: {}, failure: { code: 'permissionDenied', params: {} }, heldOpen: true });
        expect(failureBox().querySelector('p')!.textContent!.trim()).toBe('prod refused the sign-in. Check your key, agent or password.');
        expect(heldOpen()).toBeNull();
      });
    });

    it('leaves out the cause and the revoke list when the stage reports neither', async () => {
      await openRepair();
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, result: { ok: true, exposed: [], quarantine: QUARANTINE, left: [] } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe('prod is private again and runs a fresh, checked server.');
      expect(dialog().querySelector('[data-testid="repair-quarantine"] code')!.textContent).toBe(QUARANTINE);
      expect(dialog().querySelector('[data-testid="repair-evidence"]')).toBeNull();
      expect(dialog().querySelector('[data-testid="repair-revoke"]')).toBeNull();
    });

    it('says the host runs a fresh server with no old folder to name when the host had no ~/.damocles', async () => {
      await openRepair(pendingRefusal());
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, result: { ok: true, exposed: [], left: [] } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe('prod is private again and runs a fresh, checked server.');
      expect(dialog().querySelector('[data-testid="repair-quarantine"]')).toBeNull();
      expect(dialog().querySelector('[data-testid="repair-revoke"]')).toBeNull();
      expect(button('Open folder on prod...')).toBeDefined();
    });

    // each write failure: the step it hits, its params and its text
    const FAILURES = [
      ['stillRunning', 'stop', { pids: '4121 4188', os: 'posix' }, 'These Damocles processes still run on prod: 4121, 4188. End them, then try again; if one stays, restart prod:'],
      ['stillRunning', 'stop', { pids: '4121', os: 'posix' }, 'This Damocles process still runs on prod: 4121. End it, then try again; if it stays, restart prod:'],
      ['notMadePrivate', 'private', { folder: FOLDER, reason: 'Operation not permitted.' }, `${FOLDER} on prod could not be made private: Operation not permitted. Nothing was moved. Show log has the details.`],
      ['notMadePrivate', 'private', { folder: FOLDER, reason: 'root', cause: 'notEntered' }, `${FOLDER} on prod could not be made private: the folder belongs to root, and you cannot open it. Nothing was moved. Show log has the details. Ask an administrator to make you its owner, then try again.`],
      ['stageFailed', 'private', { code: 'exit', exitCode: 1 }, 'The repair on prod stopped: its script exited with code 1. Show log has the details.'],
      ['stageFailed', 'stop', { code: 'protocol' }, 'The repair on prod stopped: its script answered in a way Damocles does not read. Show log has the details.'],
      ['stageFailed', 'stop', { code: 'killed' }, 'The repair on prod stopped before its script ended. Show log has the details.'],
      ['stageFailed', 'stop', { code: 'runKey' }, 'The repair on prod could not read the machine\'s id, so nothing was changed. Show log has the details.'],
      ['stageFailed', 'stop', { code: 'userName' }, 'The account on prod reported no user name, so nothing was changed.'],
      ['otherMachines', 'quarantine', { hosts: 'build-02 build-03' }, 'The folder is private now, but build-02 and build-03 still run Damocles from it. Finish the repair from build-02 and build-03; until then no host starts Damocles there.'],
      ['otherMachines', 'quarantine', { hosts: 'build-02' }, 'The folder is private now, but build-02 still runs Damocles from it. Finish the repair from build-02; until then no host starts Damocles there.'],
      ['otherMachines', 'quarantine', { hosts: '? build-02' }, 'The folder is private now, but another machine and build-02 still run Damocles from it. Finish the repair from another machine and build-02; until then no host starts Damocles there.'],
      ['daemonRunning', 'quarantine', {}, 'Damocles started again on prod while the repair ran, so nothing was moved. Try again.'],
      ['installInProgress', 'quarantine', {}, 'Another device is installing the Damocles server on prod, so nothing was moved. Try again once it finishes.'],
      ['quarantineFailed', 'quarantine', { folder: FOLDER, quarantine: QUARANTINE, reason: 'Permission denied' }, `${FOLDER} is private now, but it could not be moved to ${QUARANTINE}: Permission denied. Nothing else changed. Show log has the details.`],
      ['deleteFailed', 'quarantine', { quarantine: QUARANTINE, installFolder: '/opt/damocles' }, `The old folder is in ${QUARANTINE}, but the server versions in /opt/damocles could not be deleted. Show log has the details.`],
      // another account may hold a handle that changes the permissions (Windows): no text says the folder is private
      ['otherMachines', 'quarantine', { hosts: 'build-02' }, `build-02 still runs Damocles from the folder. Finish the repair from build-02. Another account on prod may still change the permissions of ${FOLDER} until it signs out or Windows restarts; then try again.`, { heldOpen: true }],
      ['quarantineFailed', 'quarantine', { folder: FOLDER, quarantine: QUARANTINE, reason: 'in use' }, `${FOLDER} could not be moved to ${QUARANTINE}: in use. Show log has the details. Another account on prod may still change the permissions of ${FOLDER} until it signs out or Windows restarts; then try again.`, { heldOpen: true }],
      ['daemonRunning', 'quarantine', {}, `Damocles started again on prod while the repair ran, so nothing was moved. Try again. Another account on prod may still change the permissions of ${FOLDER} until it signs out or Windows restarts; then try again.`, { heldOpen: true }],
    ] as const;
    for (const [code, failedAt, params, text, rest] of FAILURES) {
      it(`says why at ${failedAt} for ${code} ${JSON.stringify({ ...params, ...rest })}, with Try again and Show log`, async () => {
        await openRepair();
        const steps = FOLDER_REPAIR_STEPS.write;
        const at = steps.indexOf(failedAt);
        run({ steps: Object.fromEntries(steps.map((name, index) => [name, index < at ? 'done' : index === at ? 'failed' : 'pending'])), quarantine: QUARANTINE, installFolder: '/opt/damocles', result: { ok: false, code, params, ...rest } } as Partial<NonNullable<HostOperations['repair']>>);
        await flushPromises();
        // the steps after the failed one are not shown
        expect(rowsOf()).toEqual(steps.slice(0, at + 1).map((name, index) => [name, index === at ? 'failed' : 'done']));
        const failure = failureBox();
        expect(failure.closest('[data-repair-step]')!.getAttribute('data-repair-step')).toBe(failedAt);
        expect(failure.getAttribute('data-code')).toBe(code);
        expect(failure.querySelector('p')!.textContent!.trim()).toBe(text);
        expect(failure.querySelector('[data-testid="command-box"]') !== null).toBe(code === 'stillRunning');
        expect(dialog().querySelector('[role="progressbar"]')!.getAttribute('aria-valuetext')).toBe(`Failed at ${[...dialog().querySelectorAll('[data-repair-step] [data-step-label]')].at(-1)!.textContent!.trim()}`);
        const actions = [...dialog().querySelectorAll<HTMLButtonElement>('[data-failure-actions] button')];
        expect(actions.map((action) => action.textContent!.trim())).toEqual(['Try again', 'Show log']);
        actions[0]!.click();
        await flushPromises();
        expect(api.makePrivate).toHaveBeenCalledTimes(2);
        expect(api.makePrivate).toHaveBeenLastCalledWith('h1', 'write', true);
      });
    }

    // its processes outlived the stage's own SIGKILL, which a plain kill would not even repeat
    it('gives stillRunning the kill -9 command, which Copy copies, and a Windows host taskkill', async () => {
      await openRepair();
      const copied = captureCopies();
      run({ steps: { stop: 'failed', private: 'pending', quarantine: 'pending', connect: 'pending' }, result: { ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(failureBox().querySelector('code')!.textContent).toBe('kill -9 4121 4188');
      button('Copy', failureBox())!.click();
      await flushPromises();
      expect(copied).toEqual(['kill -9 4121 4188']);
      expect(button('Copied', failureBox())).toBeDefined();
      expect(failureBox().querySelector('[data-testid="command-copied"]')!.textContent!.trim()).toBe('Command copied');
      run({ steps: { stop: 'failed', private: 'pending', quarantine: 'pending', connect: 'pending' }, result: { ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'win32' } } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(failureBox().querySelector('code')!.textContent).toBe('taskkill /F /PID 4121 /PID 4188');
    });

    it('says that the folder was private already, showing only the connect, when the refusal was out of date', async () => {
      await openRepair();
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, connect: { step: 'connected', visited: ['connecting', 'authenticating', 'checking', 'starting'] }, result: { ok: true, exposed: [], already: true } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-done"]')!.textContent!.trim()).toBe(`${FOLDER} on prod was private already, so the repair stopped and moved nothing.`);
      expect([...dialog().querySelectorAll('[data-repair-step] [data-step-label]')].map((label) => label.textContent!.trim())).toEqual(['Connect']);
      expect(dialog().querySelector('[data-testid="repair-quarantine"]')).toBeNull();
    });

    it('lists the config files in the old folder on their own, and what an earlier read repair had deleted', async () => {
      await openRepair();
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' }, result: { ok: true, exposed: [{ secret: 'mcp', entry: 'mcp/oauth/a' }], quarantine: QUARANTINE, left: [{ secret: 'configTokens', entry: 'mcp.json' }] } });
      await flushPromises();
      expect(dialog().querySelector('[data-testid="repair-revoke"]')).toBeNull();
      const files = dialog().querySelector('[data-testid="repair-moved-configs"]')!;
      expect(document.getElementById(files.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Config files in the old folder:');
      expect([...files.querySelectorAll('[data-item-part]')].map((part) => part.textContent!.trim())).toEqual(['Config file .damocles/mcp.json', 'If you typed tokens or keys into this file, revoke them where they were issued. It moved with the old folder, so set up what it held again with new ones.']);
      expect(dialog().querySelector('[data-testid="repair-deleted"]')!.textContent).toContain('MCP authorizations');
    });

    it('names the old folder when the connect after the move failed, and shows at which step that did', async () => {
      await openRepair();
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'failed' }, quarantine: QUARANTINE, connect: { step: 'failed', visited: ['connecting', 'authenticating', 'checking'] }, result: { ok: false, code: 'connectFailed', params: {}, failure: { code: 'timedOut', params: {} }, quarantine: QUARANTINE, left: [{ secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }] } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(failureBox().getAttribute('data-code')).toBe('connectFailed');
      expect([...dialog().querySelectorAll('[data-repair-connect] li')].map((row) => [row.textContent!.trim(), row.getAttribute('data-state')])).toEqual([['Connecting', 'done'], ['Authenticating', 'done'], ['Checking server, failed', 'failed'], ['Starting', 'pending']]);
      expect(dialog().querySelector('[data-repair-connect] li[data-state="failed"]')!.className).toContain('--d-danger-text');
      expect([...dialog().querySelectorAll('[data-repair-step="quarantine"] [data-repair-sub]')].map((sub) => sub.textContent!.replace(/\s+/g, ' ').trim())).toEqual([`To ${QUARANTINE}.`]);
      expect(dialog().querySelector('[data-testid="repair-quarantine"] code')!.textContent).toBe(QUARANTINE);
      expect([...dialog().querySelectorAll('[data-testid="repair-revoke"] li')].map((item) => item.querySelector('[data-item-part]')!.textContent!.trim())).toEqual(['Anthropic API key']);
      expect(dialog().querySelector('[data-testid="repair-done"]')).toBeNull();
    });

    it('Cancel Esc during a Try again run ends that run, then closes the dialog', async () => {
      await openRepair();
      run({ steps: { stop: 'done', private: 'done', quarantine: 'failed', connect: 'pending' }, result: { ok: false, code: 'daemonRunning', params: {} } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(button('Cancel Esc')).toBeUndefined();
      vi.mocked(api.makePrivate).mockImplementationOnce(() => new Promise(() => {}));
      button('Try again')!.click();
      await flushPromises();
      run({});
      await flushPromises();
      expect(rowsOf()).toEqual([['stop', 'active'], ['private', 'pending'], ['quarantine', 'pending'], ['connect', 'pending']]);
      button('Cancel Esc')!.click();
      await flushPromises();
      expect(api.cancelRepair).toHaveBeenCalledWith('h1');
      run({ steps: { stop: 'failed', private: 'pending', quarantine: 'pending', connect: 'pending' }, result: { ok: false, code: 'cancelled', params: {} } });
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'dismissed' }));
    });

    it('opens the write confirmation from needsFullRepair with the refusal\'s keys, and runs the write repair from it', async () => {
      const read = { ...writeRefusal(), params: { ...writeRefusal().params, exposure: 'read', entry: FOLDER, access: 'read', whoKind: 'everyone', whoName: '', acl: 0 } };
      await refused(read);
      button('Make private...')!.click();
      await flushPromises();
      button('Make private', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalledWith('h1', 'read', false));
      await flushPromises();
      api.pushHostOperations({ hostId: 'h1', repair: { mode: 'read', folder: FOLDER, steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'needsFullRepair', params: writeRefusal(1).params } } });
      await flushPromises();
      button('Make private and start fresh...')!.click();
      await flushPromises();
      expect(confirm()!.querySelectorAll('[data-testid="repair-revoke-note"] p').length).toBe(2);
      button('Stop and start fresh', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenLastCalledWith('h1', 'write', false));
      await flushPromises();
      expect(rowsOf().map(([name]) => name)).toEqual(['stop', 'private', 'quarantine', 'connect']);
    });

    it.each([
      ['read', 'Make private...', 'Make private'],
      ['write', 'Make private and start fresh...', 'Stop and start fresh'],
    ] as const)('offers the %s repair of a folder refused anew after the move, behind its confirmation, in place of Try again', async (mode, opener, confirmed) => {
      await refused(writeRefusal(1));
      button('Make private and start fresh...')!.click();
      await flushPromises();
      button('Stop and start fresh', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalledWith('h1', 'write', false));
      const failure = { ...writeRefusal(), params: { ...writeRefusal().params, exposure: mode } };
      run({ steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'failed' }, result: { ok: false, code: 'connectFailed', params: {}, failure, quarantine: '/home/ci/.damocles-quarantine-1', left: [] } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect([...dialog().querySelectorAll('[data-failure-actions] button')].map((action) => action.textContent!.trim())).toEqual([opener, 'Show log']);
      button(opener)!.click();
      await flushPromises();
      expect(api.makePrivate).toHaveBeenCalledTimes(1);
      button(confirmed, confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenLastCalledWith('h1', mode, false));
      expect(api.makePrivate).toHaveBeenCalledTimes(2);
    });

    it('words the write run in Greek', async () => {
      await refused(writeRefusal(1));
      shellI18n.global.locale.value = 'el';
      await flushPromises();
      button('Να γίνει ιδιωτικός, με νέα αρχή...')!.click();
      await flushPromises();
      expect(confirm()!.querySelectorAll('[data-testid="repair-revoke-note"] p').length).toBe(2);
      button('Διακοπή και νέα αρχή', confirm()!)!.click();
      await vi.waitFor(() => expect(api.makePrivate).toHaveBeenCalled());
      run({ steps: { stop: 'failed', private: 'pending', quarantine: 'pending', connect: 'pending' }, result: { ok: false, code: 'stillRunning', params: { pids: '4121 4188', os: 'posix' } } } as Partial<NonNullable<HostOperations['repair']>>);
      await flushPromises();
      expect(failureBox().querySelector('p')!.textContent).not.toMatch(/remote\.|These Damocles/);
      expect(title()).toBe('Επισκευή του prod');
    });
  });
});

describe('removing a remote project with live terminals', () => {
  it('asks in a danger dialog with Cancel focused, Keep running, and End terminals as the danger fill', async () => {
    const api = fakeOverlayApi();
    track(mount(OverlayApp, {
      props: { api, settingsBridge: createOverlaySettingsBridge(api) },
      global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
      attachTo: document.body,
    }));
    await flushPromises();
    api.request('m1', { kind: 'message', severity: 'danger', message: 'End its 2 terminals on prod-1?', actions: ['Keep running', 'End terminals'], cancelLabel: 'Cancel' });
    await flushPromises();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="overlay-message"] button')];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['Cancel', 'Keep running', 'End terminals']);
    await vi.waitFor(() => expect(document.activeElement).toBe(buttons[0]));
    expect(buttons[2]!.className).toContain('bg-(--d-danger-fill)');
    expect(buttons[1]!.className).not.toContain('bg-(--d-danger-fill)');
    buttons[1]!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m1', { kind: 'message', action: 0 }));
  });
});

describe('connect texts', () => {
  const keys = (value: unknown, prefix = ''): string[] => (typeof value === 'object' && value !== null
    ? Object.entries(value).flatMap(([key, inner]) => keys(inner, `${prefix}${key}.`))
    : [prefix.slice(0, -1)]);

  it('has an en and el text for every failure code main sends, and the same remote keys in both', () => {
    const notPrivate = (exposure: string, access: string, whoKind: string, acl: number) => ({ code: 'folderNotPrivate' as const, params: { folder: '/f', exposure, entry: '/f', access, whoKind, whoName: 'x', acl, sshKeys: 0 } });
    const variants = [
      notPrivate('read', 'read', 'user', 0), notPrivate('write', 'change', 'group', 1), notPrivate('read', 'read', 'everyone', 0),
      { code: 'repairPending' as const, params: { folder: '/f', hosts: 'a' } },
      { code: 'noexec' as const, params: { folder: '/f', reason: 'homeNotWritable' } },
    ];
    for (const locale of ['en', 'el'] as const) {
      shellI18n.global.locale.value = locale;
      for (const code of [...SSH_FAILURE_CODES, 'handshakeFailed'] as const) {
        const { key } = failureMessage({ code, params: {} }, 'prod');
        expect(shellI18n.global.te(key, locale), `${locale} ${code}`).toBe(true);
      }
      for (const failure of variants) {
        expect(shellI18n.global.te(failureMessage(failure, 'prod').key, locale), `${locale} ${JSON.stringify(failure)}`).toBe(true);
        expect(failureEvidence(failure, t) ?? '', `${locale} ${JSON.stringify(failure)}`).not.toContain('connectFailure');
      }
      for (const key of ['evidence_read', 'evidence_change', 'who_user', 'who_userAcl', 'who_group', 'who_groupAcl', 'who_everyone']) expect(shellI18n.global.te(`connectFailure.${key}`, locale), `${locale} ${key}`).toBe(true);
    }
    shellI18n.global.locale.value = 'en';
    // the overlay's catalogs, the shell's remote keys with the webview's merged in (the merge writes into the imported en)
    const remote = (locale: 'en' | 'el'): unknown => (shellI18n.global.getLocaleMessage(locale) as { remote: unknown }).remote;
    expect(keys(remote('el')).sort()).toEqual(keys(remote('en')).sort());
  });

  it('gives a reason that changes what the user does its own text', () => {
    expect(failureText({ code: 'noexec', params: { folder: '/opt/x', reason: 'notWritable' } }, 'prod', t)).toBe('Damocles cannot create or write /opt/x on prod. Choose another install folder.');
    // ~/.damocles is made whatever the install folder is, so no other one is offered
    const home = { code: 'noexec', params: { folder: '/home/ci/.damocles', reason: 'homeNotWritable' } } as const;
    expect(failureText(home, 'prod', t)).toBe('Damocles cannot create or write /home/ci/.damocles on prod, which it needs whatever the install folder is. Check the permissions of your home folder there, then try again.');
    expect([needsInstallFolder(home), needsInstallFolder({ code: 'noexec', params: { folder: '/opt/x', reason: 'notWritable' } })]).toEqual([false, true]);
    expect(failureText({ code: 'unknown', params: { reason: 'sshMissing' } }, 'prod', t)).toBe('No OpenSSH client was found on this computer. Install OpenSSH and try again.');
    expect(failureText({ code: 'unknown', params: { reason: 'installLocked' } }, 'prod', t)).toBe('The connection to prod failed. Show log has the details.');
    expect(failureText({ code: 'permissionDenied', params: { hop: 'jump@bastion' } }, 'prod', t)).toBe('jump@bastion, a jump host on the way to prod, refused the sign-in. Check your key, agent or password.');
    expect(failureText({ code: 'permissionDenied', params: {} }, 'prod', t)).toBe('prod refused the sign-in. Check your key, agent or password.');
    expect(failureText({ code: 'downloadAndUploadFailed', params: { reason: 'unpublished' } }, 'prod', t)).toBe('This build of Damocles was never published, so prod cannot download its server, and this computer holds no copy of it. Build the app again on this computer with npm run dist:local, then install it.');
    expect(failureText({ code: 'downloadAndUploadFailed', params: {} }, 'prod', t)).toBe('The server package could neither be downloaded on prod nor uploaded from this computer.');
    expect(refusalText({ refused: 'command', reason: 'command' }, t)).toBe('Remove the command after the host. Damocles starts its own server there.');
    expect(refusalText({ refused: '-p', reason: 'value' }, t)).toBe('The value given to -p is not allowed.');
    expect(refusalText({ refused: 'port', reason: 'destination' }, t)).toBe('The port must be a number from 1 to 65535.');
    expect(refusalText({ refused: 'destination', reason: 'destination' }, t)).toBe('Type a host as user@host, host:port or a pasted ssh command.');
    expect(failureText({ code: 'destinationRefused', params: { setting: 'IdentityFile' } }, 'prod', t)).toBe('Damocles no longer accepts the saved IdentityFile of prod, so ssh did not start. Forget the host and add it again.');
  });

  it('words a folder that is not private by its class, its cause apart, and a pending repair by its hosts', () => {
    const notPrivate = (evidence: Record<string, string | number>) => ({ code: 'folderNotPrivate' as const, params: { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles', access: 'read', whoKind: 'group', whoName: 'developers', acl: 0, sshKeys: 0, ...evidence } });
    expect(failureText(notPrivate({}), 'build-01', t)).toBe('Other accounts on build-01 can read /home/ci/.damocles, so Damocles did not start there.');
    expect(failureEvidence(notPrivate({}), t)).toBe('Cause: /home/ci/.damocles can be read by group developers.');
    const write = notPrivate({ exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 });
    expect(failureText(write, 'build-01', t)).toBe('Another account on build-01 can change files in /home/ci/.damocles, so its server, settings and extensions may have been changed. Damocles did not start there.');
    expect(failureEvidence(write, t)).toBe('Cause: /home/ci/.damocles/hooks.json can be changed by user bob (ACL).');
    expect(failureEvidence(notPrivate({ whoKind: 'user', whoName: 'bob' }), t)).toBe('Cause: /home/ci/.damocles can be read by user bob.');
    expect(failureEvidence(notPrivate({ acl: 1 }), t)).toBe('Cause: /home/ci/.damocles can be read by group developers (ACL).');
    expect(failureEvidence(notPrivate({ whoKind: 'everyone', whoName: '' }), t)).toBe('Cause: /home/ci/.damocles can be read by every account.');
    expect(failureEvidence({ code: 'noexec', params: { folder: '/x' } }, t)).toBeUndefined();
    const pending = (hosts: string) => ({ code: 'repairPending' as const, params: { folder: '/home/ci/.damocles', hosts } });
    expect(failureText(pending('build-02 build-03'), 'build-01', t, 'en')).toBe('A repair of /home/ci/.damocles is not finished, so Damocles did not start on build-01. build-02 and build-03 still run Damocles from the folder: finish the repair from there, or run it again here once Damocles has stopped on build-02 and build-03.');
    expect(failureText(pending('build-02'), 'build-01', t, 'en')).toBe('A repair of /home/ci/.damocles is not finished, so Damocles did not start on build-01. build-02 still runs Damocles from the folder: finish the repair from there, or run it again here once Damocles has stopped on build-02.');
    expect(failureText(pending(''), 'build-01', t)).toBe('A repair of /home/ci/.damocles is still needed, so Damocles did not start on build-01. Make private and start fresh does it.');
    shellI18n.global.locale.value = 'el';
    expect(failureText(pending('build-02 build-03'), 'build-01', t, 'el')).toContain('build-02 και build-03');
    expect(failureEvidence(write, t)).toBe('Αιτία: το /home/ci/.damocles/hooks.json μπορεί να αλλαχθεί από τον χρήστη bob (ACL).');
    shellI18n.global.locale.value = 'en';
  });

  it('names the repair a refusal needs, and none for any other failure', () => {
    const notPrivate = (exposure: string) => ({ code: 'folderNotPrivate' as const, params: { folder: '/f', exposure, entry: '/f', access: 'read', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 0 } });
    expect(needsFolderRepair(notPrivate('read'))).toBe('read');
    expect(needsFolderRepair(notPrivate('write'))).toBe('write');
    expect(needsFolderRepair({ code: 'repairPending', params: { folder: '/f', hosts: '' } })).toBe('pending');
    expect(needsFolderRepair({ code: 'noexec', params: { folder: '/f' } })).toBeUndefined();
    expect(needsFolderRepair(undefined)).toBeUndefined();
  });

  it('has an en and el text for every refusal main gives', () => {
    for (const locale of ['en', 'el'] as const) {
      for (const reason of HOST_PARSE_REFUSALS) expect(shellI18n.global.te(`remote.connect.refusal.${reason}`, locale), `${locale} ${reason}`).toBe(true);
      for (const part of ['host', 'user', 'port']) expect(shellI18n.global.te(`remote.connect.refusal.destination_${part}`, locale), `${locale} ${part}`).toBe(true);
      for (const code of ['publickeyNotPreferred', 'accountFailed', 'restricted', 'configUnreadable', 'installFailed', 'unsafeWritable', 'unsafeWritableManual', 'unsafeWritableRoot', 'unsafeWritableRootManual', 'unsafeOwner', 'verifyRefused', 'verifyUnanswered', 'verifyUnansweredCause', 'verifyUnansweredHop']) expect(shellI18n.global.te(`remote.passwordless.failure.${code}`, locale), `${locale} ${code}`).toBe(true);
    }
  });
});
