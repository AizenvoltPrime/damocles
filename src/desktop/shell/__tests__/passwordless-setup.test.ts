// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { PasswordlessFailureCode, PasswordlessRun } from '../../preload/overlay-channels';
import PasswordlessSetup from '../overlay/components/PasswordlessSetup.vue';
import { shellI18n } from '../i18n';
import { addSettingsMessages } from '../overlay/settings/settings-messages';
import { fakeOverlayApi, type FakeOverlayApi } from './fakes';

// the overlay's catalogs, as its page merges them at start
addSettingsMessages();

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  api = fakeOverlayApi();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const failedAtVerify = (code: PasswordlessFailureCode, params: Record<string, string> = {}): PasswordlessRun => ({
  steps: { generate: 'done', install: 'done', verify: 'failed' },
  result: { ok: false, step: 'verify', code, params },
});

function mountSetup(run: PasswordlessRun | undefined): VueWrapper {
  const wrapper = mount(PasswordlessSetup, { props: { api, hostId: 'h1', hostName: 'dev-box', run }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}

const button = (wrapper: VueWrapper, name: string) => wrapper.findAll('button').find((candidate) => candidate.text() === name);

describe('passwordless setup failure box', () => {
  it('names each verify cause with the host and the path, the path in mono and left to right', () => {
    const texts: Array<[PasswordlessFailureCode, Record<string, string>, string]> = [
      ['unsafeWritable', { path: '/home/dev', command: "chmod go-w '/home/dev'" }, 'sshd on dev-box refuses the key because other users can write to /home/dev. Damocles changed nothing there, and your password still works. Run this on dev-box, then try again:'],
      ['unsafeOwner', { path: '/home/dev/.ssh' }, "/home/dev/.ssh on dev-box belongs to another user, and sshd takes a key only when authorized_keys and each folder above it up to your home belong to you or root. Damocles changed nothing there, and your password still works. Ask the host's admin to give /home/dev/.ssh to your account, then try again."],
      ['unsafeWritable', { path: '/srv', owner: 'root', command: "sudo chmod go-w '/srv'" }, "sshd on dev-box refuses the key because other users can write to /srv, which belongs to root. Damocles changed nothing there, and your password still works. Ask the host's admin to run this, then try again:"],
      ['verifyRefused', {}, "Damocles found nothing wrong with the folders on dev-box, yet sshd there refused the key. Your password still works, and Show log has ssh's account of the check."],
      ['verifyFailed', {}, 'dev-box did not accept the key. Your password still works, and Show log has the details.'],
      ['verifyUnanswered', {}, 'Damocles could not check whether dev-box takes the key. Show log has the details.'],
      ['verifyUnanswered', { cause: 'timedOut' }, 'Damocles could not check whether dev-box takes the key. The connection to dev-box timed out. Show log has the details.'],
      ['verifyUnanswered', { cause: 'refused' }, 'Damocles could not check whether dev-box takes the key. dev-box refused the connection. Show log has the details.'],
    ];
    for (const [code, params, text] of texts) {
      const wrapper = mountSetup(failedAtVerify(code, params));
      const box = wrapper.get('[data-testid="passwordless-failure"]');
      expect(box.attributes('role')).toBe('alert');
      expect(box.attributes('data-code')).toBe(code);
      expect(box.get('[data-testid="passwordless-failure-text"]').text()).toBe(text);
      const paths = box.findAll('[data-testid="passwordless-failure-text"] [dir="ltr"]');
      expect(paths.map((path) => path.text())).toEqual(params['path'] === undefined ? [] : Array(code === 'unsafeOwner' ? 2 : 1).fill(params['path']));
      for (const path of paths) expect(path.classes()).toContain('font-mono');
      // the steps stay: the key was made and installed, the check failed
      expect(wrapper.findAll('[data-testid="passwordless-step"]').map((step) => step.attributes('data-state'))).toEqual(['done', 'done', 'failed']);
      expect(wrapper.find('[data-testid="passwordless-start"]').exists()).toBe(false);
    }
  });

  it('names the jump host that refused the check, and that the check asks nothing', () => {
    const text = mountSetup(failedAtVerify('verifyUnanswered', { hop: 'ops@bastion' })).get('[data-testid="passwordless-failure-text"]');
    expect(text.text()).toBe('Damocles could not check whether dev-box takes the key, because ops@bastion, a jump host on the way to it, refused the sign-in. The check asks you nothing, so a jump host that needs a password or a code always refuses it. Show log has the details.');
    expect(text.get('[dir="ltr"]').text()).toBe('ops@bastion');
  });

  it('shows the command box only when main gave a command, and words a writable folder without one as a manual change', () => {
    const withCommand = mountSetup(failedAtVerify('unsafeWritable', { path: '/home/dev', command: "chmod go-w '/home/dev'" }));
    expect(withCommand.get('[data-testid="command-box"] code').text()).toBe("chmod go-w '/home/dev'");
    expect(button(withCommand, 'Copy')).toBeDefined();
    for (const [code, params] of [['unsafeOwner', { path: '/home/dev' }], ['verifyRefused', {}], ['verifyFailed', {}]] as const) {
      expect(mountSetup(failedAtVerify(code, params)).find('[data-testid="command-box"]').exists(), code).toBe(false);
    }
    // main gives no command for a path it cannot quote, whose hidden characters the text shows
    const without = mountSetup(failedAtVerify('unsafeWritable', { path: '/home/dev\nx' }));
    expect(without.find('[data-testid="command-box"]').exists()).toBe(false);
    expect(without.get('[data-testid="passwordless-failure-text"]').text()).toBe('sshd on dev-box refuses the key because other users can write to /home/dev\\u{A}x. Damocles changed nothing there, and your password still works. Take write access to /home/dev\\u{A}x away from other users on dev-box, then try again.');
    expect(without.findAll('[data-testid="passwordless-failure-text"] [dir="ltr"]')).toHaveLength(2);
    const root = mountSetup(failedAtVerify('unsafeWritable', { path: '/srv\nx', owner: 'root' }));
    expect(root.find('[data-testid="command-box"]').exists()).toBe(false);
    expect(root.get('[data-testid="passwordless-failure-text"]').text()).toBe("sshd on dev-box refuses the key because other users can write to /srv\\u{A}x, which belongs to root. Damocles changed nothing there, and your password still works. Ask the host's admin to take write access to /srv\\u{A}x away from other users, then try again.");
  });

  it('reads Copied for 2 s after Copy, then Copy again', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => true), configurable: true });
    const wrapper = mountSetup(failedAtVerify('unsafeWritable', { path: '/home/dev', command: "chmod go-w '/home/dev'" }));
    await button(wrapper, 'Copy')!.trigger('click');
    expect(button(wrapper, 'Copied')).toBeDefined();
    expect(wrapper.get('[data-testid="command-copied"]').text()).toBe('Command copied');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(button(wrapper, 'Copied')).toBeDefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(button(wrapper, 'Copy')).toBeDefined();
    expect(wrapper.get('[data-testid="command-copied"]').text()).toBe('');
  });

  it('offers Try again, which runs the three steps again, and Show log, which asks for the host log', async () => {
    const wrapper = mountSetup(failedAtVerify('verifyRefused'));
    const actions = wrapper.findAll('[data-testid="passwordless-failure"] button');
    expect(actions.map((action) => action.text())).toEqual(['Try again', 'Show log']);
    await button(wrapper, 'Show log')!.trigger('click');
    expect(wrapper.emitted('showLog')).toEqual([[]]);
    expect(api.setUpPasswordless).not.toHaveBeenCalled();
    await button(wrapper, 'Try again')!.trigger('click');
    expect(api.setUpPasswordless).toHaveBeenCalledWith('h1');
  });

  it('hides the box while the steps run again, busy and focused, and brings the result back with Try again focused', async () => {
    let finish!: () => void;
    vi.mocked(api.setUpPasswordless).mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ ok: true, value: failedAtVerify('unsafeOwner', { path: '/home/dev' }).result! }))));
    const wrapper = mountSetup(failedAtVerify('unsafeOwner', { path: '/home/dev' }));
    await button(wrapper, 'Try again')!.trigger('click');
    // the old result goes at once, before main's first snapshot of the new run
    expect(wrapper.find('[data-testid="passwordless-failure"]').exists()).toBe(false);
    const list = wrapper.get('ol');
    expect(list.attributes('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(list.element);
    await wrapper.setProps({ run: { steps: { generate: 'done', install: 'running', verify: 'pending' } } });
    expect(wrapper.find('[data-testid="passwordless-failure"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="passwordless-start"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="passwordless-step"]').map((step) => step.attributes('data-state'))).toEqual(['done', 'running', 'pending']);
    expect(wrapper.findAll('[data-testid="passwordless-step"] .sr-only').map((state) => state.text())).toEqual(['done', 'in progress', 'waiting']);
    await wrapper.setProps({ run: failedAtVerify('unsafeOwner', { path: '/home/dev' }) });
    finish();
    await flushPromises();
    expect(wrapper.get('ol').attributes('aria-busy')).toBeUndefined();
    expect(wrapper.get('[data-testid="passwordless-failure"]').attributes('data-code')).toBe('unsafeOwner');
    expect(document.activeElement).toBe(button(wrapper, 'Try again')!.element);
  });

  it('has the new texts in en and el', () => {
    for (const locale of ['en', 'el'] as const) {
      for (const key of ['failure.unsafeWritable', 'failure.unsafeWritableManual', 'failure.unsafeWritableRoot', 'failure.unsafeWritableRootManual', 'failure.unsafeOwner', 'failure.verifyRefused', 'failure.verifyUnanswered', 'failure.verifyUnansweredCause', 'failure.verifyUnansweredHop', 'retry']) expect(shellI18n.global.te(`remote.passwordless.${key}`, locale), `${locale} ${key}`).toBe(true);
    }
  });
});

describe('passwordless setup removing the old key (S7 done and partial)', () => {
  const FILE = '/home/dev/.ssh/authorized_keys';
  const DONE = { generate: 'done', install: 'done', verify: 'done' } as const;
  const stepRows = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="passwordless-step"]');

  it('shows the fourth step waiting from the start of a run on the shared key, and leaves it waiting when a step before it fails', async () => {
    const wrapper = mountSetup({ steps: { generate: 'running', install: 'pending', verify: 'pending' }, remove: { key: 'shared', state: 'pending' } });
    expect(stepRows(wrapper).map((step) => [step.attributes('data-step'), step.attributes('data-state')])).toEqual([['generate', 'running'], ['install', 'pending'], ['verify', 'pending'], ['removeShared', 'pending']]);
    expect(stepRows(wrapper)[3]!.text()).toBe('Remove the shared key from ~/.ssh/authorized_keyswaiting');
    await wrapper.setProps({ run: { ...failedAtVerify('verifyFailed'), remove: { key: 'shared', state: 'pending' } } });
    expect(stepRows(wrapper)[3]!.attributes('data-state')).toBe('pending');
    // nothing about the shared key in Safety's own box: the notice says it
    expect(wrapper.find('[data-testid="passwordless-shared-untouched"]').exists()).toBe(false);
  });

  it('says it works, then which file lost the old line', async () => {
    const wrapper = mountSetup({ steps: DONE, remove: { key: 'shared', state: 'done' }, result: { ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] } });
    expect(stepRows(wrapper)[3]!.attributes('data-state')).toBe('done');
    const status = wrapper.get('[data-testid="passwordless-result"]');
    expect(status.attributes('aria-live')).toBe('polite');
    expect(status.get('[data-testid="passwordless-done"]').text()).toBe('Passwordless login works on dev-box.');
    expect(status.get('[data-testid="passwordless-removed-shared"]').text()).toBe(`Removed the old key from ${FILE}.`);
    expect(status.get('[data-testid="passwordless-removed-shared"] .font-mono').attributes('dir')).toBe('ltr');
  });

  it('shows the control characters of a file the host named, removed or kept', () => {
    const file = '/home/dev/\u202e.ssh/authorized_keys';
    const wrapper = mountSetup({ steps: DONE, remove: { key: 'own', state: 'unfinished' }, result: { ok: true, removals: [{ key: 'shared', file, outcome: 'removed' }, { key: 'own', file, outcome: 'kept', code: 'unsupported' }] } });
    expect(wrapper.findAll('[data-testid="passwordless-result"] [dir="ltr"]').map((path) => path.text())).toEqual(Array(2).fill('/home/dev/\\u{202E}.ssh/authorized_keys'));
  });

  it('gives the fourth step its warning badge when the line stayed, and says where and why without an alert', async () => {
    const wrapper = mountSetup({ steps: DONE, remove: { key: 'shared', state: 'unfinished' }, result: { ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'unsupported' }] } });
    const step = stepRows(wrapper)[3]!;
    expect(step.attributes('data-state')).toBe('unfinished');
    expect(step.find('svg.lucide-triangle-alert').exists()).toBe(true);
    expect(step.get('.sr-only').text()).toBe('not finished');
    expect(wrapper.get('[data-testid="passwordless-shared-kept"]').text()).toBe(`The shared key is still in ${FILE} on dev-box: the Damocles server there is too old to remove keys. Remove Damocles server removes it later.`);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('names the record\'s own earlier key in S7\'s layout, and a Windows host\'s file as the install step does', async () => {
    const wrapper = mountSetup({ steps: DONE, remove: { key: 'own', state: 'unfinished' }, result: { ok: true, removals: [{ key: 'own', file: FILE, outcome: 'kept', code: 'writeFailed', reason: 'EACCES: permission denied' }] } });
    expect(stepRows(wrapper)[3]!.attributes('data-step')).toBe('removeOld');
    expect(stepRows(wrapper)[3]!.text()).toContain('Remove the old key from ~/.ssh/authorized_keys');
    expect(wrapper.get('[data-testid="passwordless-old-kept"]').text()).toBe(`The old key is still in ${FILE} on dev-box: EACCES: permission denied. Remove Damocles server removes it later.`);
    await wrapper.setProps({ os: 'win32', run: { steps: DONE, remove: { key: 'shared', state: 'running' } } });
    expect(stepRows(wrapper)[3]!.text()).toContain('Remove the shared key from the authorized keys on dev-box');
  });

  it('says why no new key is made while the host holds as many old keys as the record names', async () => {
    const wrapper = mountSetup({ steps: { generate: 'failed', install: 'pending', verify: 'pending' }, result: { ok: false, step: 'generate', code: 'oldKeysFull', params: {} } });
    expect(wrapper.get('[data-testid="passwordless-failure-text"]').text()).toContain('dev-box still holds as many older Damocles keys as Damocles keeps track of, so it makes no new one.');
  });

  it('says why the setup stopped when Damocles could not record the shared key\'s line, that the line was not removed, and to try again', () => {
    const wrapper = mountSetup({ steps: { generate: 'done', install: 'failed', verify: 'pending' }, remove: { key: 'shared', state: 'pending' }, result: { ok: false, step: 'install', code: 'recordFailed', params: { path: FILE, reason: 'EPERM: operation not permitted' } } });
    expect(wrapper.get('[data-testid="passwordless-failure-text"]').text()).toBe(`Damocles could not save its record of dev-box on this computer: EPERM: operation not permitted. The shared key was not removed from ${FILE} there. Try again to finish the setup.`);
    expect(button(wrapper, 'Try again')).toBeDefined();
    expect(wrapper.text()).not.toContain('Remove Damocles server');
  });

  it('has the fourth step\'s texts in en and el', () => {
    for (const locale of ['en', 'el'] as const) {
      for (const key of ['step.removeShared', 'step.removeSharedWindows', 'step.removeOld', 'step.removeOldWindows', 'state.unfinished', 'removedShared', 'sharedKept', 'oldKept', 'failure.oldKeysFull', 'failure.recordFailed', 'keptReason.ownership', 'keptReason.writeFailed', 'keptReason.aclFailed', 'keptReason.accountFailed', 'keptReason.unsupported', 'keptReason.notConnected', 'keptReason.removeFailed', 'keptReason.otherFile']) expect(shellI18n.global.te(`remote.passwordless.${key}`, locale), `${locale} ${key}`).toBe(true);
    }
  });
});
