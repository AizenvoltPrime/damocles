// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import type { KeyReplacementBatch, KeyReplacementRow } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { addSettingsMessages } from '../overlay/settings/settings-messages';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi, type FakeOverlayApi } from './fakes';

// the overlay's catalogs, as its page merges them at start
addSettingsMessages();

// S17's four sample hosts
const FILE = '/home/ci/.ssh/authorized_keys';
const row = (hostId: string, name: string, destinationLabel: string, rest: Partial<KeyReplacementRow> = {}): KeyReplacementRow => ({ hostId, name, destinationLabel, os: 'linux', state: 'waiting', ...rest });
const HOSTS: readonly KeyReplacementRow[] = [
  row('h1', 'build-01', 'ci@build-01.lan'),
  row('h2', 'build-02', 'ci@build-02.lan'),
  row('h3', 'gpu-01', 'alexios@10.0.4.31'),
  row('h4', 'mac-mini', 'alexios@mac-mini.local', { os: 'darwin' }),
];
const batchOf = (phase: KeyReplacementBatch['phase'], rows: readonly KeyReplacementRow[], rest: Partial<KeyReplacementBatch> = {}): KeyReplacementBatch => ({ batchId: 'b1', revision: 1, phase, rows, ...rest });
const PROMPT = { attemptId: 'a2', promptId: 'p1', kind: 'secret', secretKind: 'password', text: "ci@build-02.lan's password:" } as const;
const MIXED: readonly KeyReplacementRow[] = [
  { ...HOSTS[0]!, state: 'replaced', file: FILE },
  { ...HOSTS[1]!, state: 'replaced', file: FILE },
  { ...HOSTS[2]!, state: 'pending', reason: 'timedOut' },
  { ...HOSTS[3]!, state: 'failed', failure: { kind: 'setup', code: 'installFailed', params: {} } },
];

let api: FakeOverlayApi;
const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  api = fakeOverlayApi();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function open(batch: KeyReplacementBatch): Promise<void> {
  mounted.push(mount(OverlayApp, {
    props: { api, settingsBridge: createOverlaySettingsBridge(api) },
    global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  }));
  await flushPromises();
  api.request('q1', { kind: 'replaceKeys', batch });
  await flushPromises();
}

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="replace-keys"]')!;
const button = (id: string): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>(`[data-testid="replace-keys-${id}"]`);
const rowsShown = (): Array<{ readonly host: string; readonly state: string; readonly word: string }> => [...document.querySelectorAll<HTMLElement>('[data-testid="replace-keys-host"]')].map((shown) => ({ host: shown.dataset['host']!, state: shown.dataset['state']!, word: shown.querySelector('[data-testid="replace-keys-state"]')!.textContent!.trim() }));
const text = (selector: string): string => document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const push = async (batch: KeyReplacementBatch): Promise<void> => {
  api.replaceKeysState(batch);
  await flushPromises();
};

describe('the key replacement batch (S17)', () => {
  it('default: names the hosts in order, waits, focuses Start; Cancel answers dismissed with nothing run', async () => {
    await open(batchOf('ready', HOSTS));
    expect(dialog().getAttribute('role')).toBe('dialog');
    expect(text('[data-testid="replace-keys"] h2')).toBe('Replace the keys on 4 hosts');
    expect(text('[data-testid="replace-keys"]')).toContain('One host at a time: each gets a new key, then Damocles removes the old one. Hosts stay connected or not, as they were.');
    expect(document.querySelector('[data-testid="replace-keys-hosts"]')!.getAttribute('aria-label')).toBe('Hosts');
    expect(rowsShown()).toEqual(HOSTS.map((host) => ({ host: host.hostId, state: 'waiting', word: 'Waiting' })));
    expect(text('[data-testid="replace-keys-count"]')).toBe('4 hosts');
    expect([button('cancel')?.textContent?.trim(), button('start')?.textContent?.trim()]).toEqual(['Cancel', 'Start']);
    expect([button('cancel')!.classList.contains('border'), button('start')!.classList.contains('border')]).toEqual([true, false]);
    await vi.waitFor(() => expect(document.activeElement).toBe(button('start')));
    button('cancel')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q1', { kind: 'dismissed' }));
    expect(api.startReplaceKeys).not.toHaveBeenCalled();
  });

  it('Start asks main to run the batch', async () => {
    await open(batchOf('ready', HOSTS));
    button('start')!.click();
    await flushPromises();
    expect(api.startReplaceKeys).toHaveBeenCalledWith('b1');
  });

  it('running: the row shows the five steps and the password prompt, whose answer goes through the host\'s attempt; Escape stops after this host', async () => {
    await open(batchOf('ready', HOSTS));
    await push(batchOf('running', [{ ...HOSTS[0]!, state: 'replaced', file: FILE }, { ...HOSTS[1]!, state: 'running', step: 'connect', prompt: PROMPT }, HOSTS[2]!, HOSTS[3]!], { revision: 2 }));
    expect(rowsShown().map((shown) => shown.word)).toEqual(['Replaced', 'Connecting', 'Waiting', 'Waiting']);
    const running = document.querySelector<HTMLElement>('[data-host="h2"]')!;
    expect([...running.querySelectorAll<HTMLElement>('[data-testid="replace-keys-step"]')].map((step) => `${step.children[1]!.textContent!.trim()} ${step.children[2]!.textContent!.trim()}`)).toEqual([
      'Connect to build-02 in progress',
      'Create a key just for Damocles (ed25519) waiting',
      'Add it to ~/.ssh/authorized_keys waiting',
      'Sign in again with the key waiting',
      'Remove the old key from ~/.ssh/authorized_keys waiting',
    ]);
    expect(running.querySelector('[aria-label="Steps on build-02"]')).not.toBeNull();
    expect(text('[data-host="h1"] [data-testid="replace-keys-removed"]')).toBe(`Removed the old key from ${FILE}.`);
    const field = running.querySelector<HTMLInputElement>('input[aria-label="Password"]')!;
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.type).toBe('password');
    running.querySelector<HTMLButtonElement>('[data-testid="secret-show"]')!.click();
    await flushPromises();
    expect(field.type).toBe('text');
    expect(running.querySelector('[data-testid="secret-show"]')!.getAttribute('aria-pressed')).toBe('true');
    field.value = 'hunter2';
    field.dispatchEvent(new Event('input'));
    await flushPromises();
    running.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushPromises();
    expect(api.answerConnect).toHaveBeenCalledWith('a2', 'p1', 'hunter2', false);
    expect(text('[data-testid="replace-keys-count"]')).toBe('1 of 4 done');
    expect(button('stop')!.textContent!.trim()).toBe('Cancel after this host');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(api.stopReplaceKeys).toHaveBeenCalledWith('b1');
    expect(api.answer).not.toHaveBeenCalled();
    await push(batchOf('running', [{ ...HOSTS[0]!, state: 'replaced', file: FILE }, { ...HOSTS[1]!, state: 'running', step: 'verify' }, HOSTS[2]!, HOSTS[3]!], { revision: 3, stopping: true }));
    expect(button('stop')!.textContent!.trim()).toBe('Stopping after build-02...');
    expect(button('stop')!.getAttribute('aria-disabled')).toBe('true');
    expect(rowsShown()[1]!.word).toBe('Checking the key');
    expect(text('[data-testid="replace-keys-host-said"]')).toBe('build-01: replaced.');
  });

  it('mixed: the warning summary counts each outcome; the pending and failed rows say why, and Try again runs that host alone', async () => {
    await open(batchOf('ready', HOSTS));
    await push(batchOf('ended', MIXED, { revision: 2 }));
    const summary = document.querySelector<HTMLElement>('[data-testid="replace-keys-summary"]')!;
    expect(summary.className).toContain('warning');
    expect([...summary.querySelectorAll('p')].map((line) => line.textContent!.trim())).toEqual([
      '2 of 4 hosts now sign in with new keys.',
      '1 host is not reachable: Damocles removes its old key the next time you connect to it.',
      '1 host failed: Try again in its row, or Show log for the details.',
    ]);
    expect(rowsShown().map((shown) => shown.word)).toEqual(['Replaced', 'Replaced', 'Later', 'Failed']);
    expect(text('[data-host="h3"] [data-testid="replace-keys-pending"]')).toBe('gpu-01 is not reachable: Connection timed out. Damocles removes the old key the next time you connect to gpu-01.');
    expect(text('[data-host="h4"] [data-testid="replace-keys-failure"] p')).toBe('The Damocles server on mac-mini could not add the key. Show log has the details.');
    expect(document.querySelector('[data-host="h4"] [aria-label="Show log for mac-mini"] svg.lucide-file-text')).not.toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(button('close')));
    expect(button('start')).toBeNull();
    expect(button('count')).toBeNull();
    document.querySelector<HTMLButtonElement>('[aria-label="Try again on mac-mini"]')!.click();
    await flushPromises();
    expect(api.retryReplaceKey).toHaveBeenCalledWith('b1', 'h4');
    document.querySelector<HTMLButtonElement>('[aria-label="Show log for mac-mini"]')!.click();
    await flushPromises();
    expect(api.showHostLog).toHaveBeenCalledWith('h4');
  });

  it('a failed removal names its cause, with the command that fixes it when main gave one', async () => {
    await open(batchOf('ended', [
      { ...HOSTS[0]!, state: 'failed', failure: { kind: 'oldKey', code: 'ownership', params: { file: FILE, command: `sudo chown ci '${FILE}'` } } },
      { ...HOSTS[1]!, state: 'failed', failure: { kind: 'oldKey', code: 'writeFailed', params: { file: FILE, reason: 'EACCES' } } },
    ]));
    const shown = (id: string): string => `[data-host="${id}"] [data-testid="replace-keys-failure"]`;
    expect(text(`${shown('h1')} p`)).toBe(`${FILE} on build-01 belongs to another account, so Damocles could not remove the old key. Ask the host's admin to run this, then try again:`);
    expect(text(`${shown('h1')} p span[dir="ltr"].font-mono`)).toBe(FILE);
    expect(document.querySelector(shown('h1'))!.textContent).toContain(`sudo chown ci '${FILE}'`);
    expect(text(`${shown('h2')} p`)).toBe(`Damocles could not change ${FILE} on build-02: EACCES. Fix that on build-02, then try again.`);
  });

  it('a check that failed names its cause as the host card does: the host\'s admin for a folder root owns, the jump host, or the connection', async () => {
    const failed = (at: number, code: 'unsafeWritable' | 'verifyUnanswered', params: Readonly<Record<string, string>>): KeyReplacementRow => ({ ...HOSTS[at]!, state: 'failed', failure: { kind: 'setup', code, params } });
    await open(batchOf('ended', [
      failed(0, 'unsafeWritable', { path: '/srv', owner: 'root', command: "sudo chmod go-w '/srv'" }),
      failed(1, 'verifyUnanswered', { hop: 'ops@bastion' }),
      failed(2, 'verifyUnanswered', { cause: 'timedOut' }),
      failed(3, 'verifyUnanswered', {}),
    ]));
    const cause = (id: string): string => text(`[data-host="${id}"] [data-testid="replace-keys-failure"] p`);
    expect(cause('h1')).toBe("sshd on build-01 refuses the key because other users can write to /srv, which belongs to root. Damocles changed nothing there, and your password still works. Ask the host's admin to run this, then try again:");
    expect(document.querySelector('[data-host="h1"] [data-testid="command-box"] code')!.textContent).toBe("sudo chmod go-w '/srv'");
    expect(cause('h2')).toBe('Damocles could not check whether build-02 takes the key, because ops@bastion, a jump host on the way to it, refused the sign-in. The check asks you nothing, so a jump host that needs a password or a code always refuses it. Show log has the details.');
    expect(text('[data-host="h2"] [data-testid="replace-keys-failure"] p span[dir="ltr"]')).toBe('ops@bastion');
    expect(cause('h3')).toBe('Damocles could not check whether gpu-01 takes the key. The connection to gpu-01 timed out. Show log has the details.');
    expect(cause('h4')).toBe('Damocles could not check whether mac-mini takes the key. Show log has the details.');
  });

  it('done: the success summary, said once, and Close answers dismissed', async () => {
    await open(batchOf('ready', HOSTS));
    await push(batchOf('ended', HOSTS.map((host) => ({ ...host, state: 'replaced' as const, file: FILE })), { revision: 2 }));
    const summary = document.querySelector<HTMLElement>('[data-testid="replace-keys-summary"]')!;
    expect(summary.className).toContain('success');
    expect(summary.textContent!.trim()).toBe('All 4 hosts now sign in with new keys.');
    expect(text('[data-testid="replace-keys-summary-said"]')).toBe('All 4 hosts now sign in with new keys.');
    button('close')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q1', { kind: 'dismissed' }));
  });

  it('cancelled: the stopped summary, and the rows after it read Not started', async () => {
    await open(batchOf('ready', HOSTS));
    await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'replaced', file: FILE }, { ...HOSTS[1]!, state: 'replaced', file: FILE }, HOSTS[2]!, HOSTS[3]!], { revision: 2, stoppedAfter: 'h2' }));
    expect(text('[data-testid="replace-keys-summary"]')).toBe('Stopped after build-02. 2 of 4 hosts now sign in with new keys; the hosts it did not reach still trust their old keys, and the banner stays.');
    expect(rowsShown().map((shown) => shown.word)).toEqual(['Replaced', 'Replaced', 'Not started', 'Not started']);
  });

  it('a stopped batch whose unreached hosts were all forgotten names none that still trusts its old key', async () => {
    await open(batchOf('ended', [{ ...HOSTS[0]!, state: 'replaced', file: FILE }, { ...HOSTS[1]!, state: 'pending', reason: 'timedOut' }], { stoppedAfter: 'h2' }));
    expect(document.querySelector('[data-testid="replace-keys-summary"] p')!.textContent!.trim()).toBe('1 of 2 hosts now sign in with new keys.');
  });

  it('a stopped batch still says what became of each host it reached', async () => {
    const hosts = [...HOSTS, row('h5', 'build-05', 'ci@build-05.lan')];
    await open(batchOf('ended', [
      { ...hosts[0]!, state: 'failed', failure: { kind: 'setup', code: 'installFailed', params: {}, oldKey: { ok: true, file: FILE } } },
      { ...hosts[1]!, state: 'pending', reason: 'timedOut' },
      { ...hosts[2]!, state: 'pending', reason: 'cancelled' },
      { ...hosts[3]!, state: 'failed', failure: { kind: 'threw' } },
      hosts[4]!,
    ], { stoppedAfter: 'h4' }));
    expect([...document.querySelectorAll<HTMLElement>('[data-testid="replace-keys-summary"] p')].map((line) => line.textContent!.trim())).toEqual([
      'Stopped after mac-mini. 0 of 5 hosts now sign in with new keys; the hosts it did not reach still trust their old keys, and the banner stays.',
      '1 host is not reachable: Damocles removes its old key the next time you connect to it.',
      '1 host was not connected: Damocles removes its old key the next time you connect to it.',
      '1 host failed: Try again in its row, or Show log for the details.',
      '1 host does not sign in with a new key yet, and its old key is gone: set up passwordless login from its card, or Show log for the details.',
    ]);
  });

  it('a replaced row with no file named says only that it was replaced', async () => {
    await open(batchOf('ended', [{ ...HOSTS[0]!, state: 'replaced' }]));
    expect(rowsShown()[0]!.word).toBe('Replaced');
    const shown = document.querySelector<HTMLElement>('[data-host="h1"]')!;
    expect(shown.querySelector('[data-testid="replace-keys-removed"]')).toBeNull();
    expect(shown.children).toHaveLength(1);
  });

  it('shows the control characters of a path the host sent, in a failure and in a removed line', async () => {
    const file = '/home/ci/\u202e.ssh/authorized_keys';
    const shown = '/home/ci/\\u{202E}.ssh/authorized_keys';
    await open(batchOf('ended', [
      { ...HOSTS[0]!, state: 'replaced', file },
      { ...HOSTS[1]!, state: 'failed', failure: { kind: 'oldKey', code: 'otherFile', params: { file, other: `${file}2` } } },
      { ...HOSTS[2]!, state: 'failed', failure: { kind: 'setup', code: 'ownership', params: { path: file }, oldKey: { ok: true, file } } },
    ]));
    const paths = (id: string): string[] => [...document.querySelectorAll<HTMLElement>(`[data-host="${id}"] [data-testid="replace-keys-failure"] span[dir="ltr"].font-mono`)].map((path) => path.textContent!);
    expect(text('[data-host="h1"] [data-testid="replace-keys-removed"] [dir="ltr"]')).toBe(shown);
    expect(paths('h2')).toEqual([`${shown}2`, shown, shown]);
    expect(paths('h3')).toEqual([shown, shown]);
  });

  describe('a row tried again', () => {
    const failed: KeyReplacementRow = { ...HOSTS[0]!, state: 'failed', failure: { kind: 'threw' } };
    const other: KeyReplacementRow = { ...HOSTS[1]!, state: 'failed', failure: { kind: 'threw' } };
    const again = (name: string): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>(`[aria-label="Try again on ${name}"]`);
    const cancel = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('[aria-label="Cancel on build-01"]');
    const connecting = (rest: Partial<KeyReplacementRow> = {}): KeyReplacementRow => ({ ...HOSTS[0]!, state: 'running', step: 'connect', attemptId: 'a7', ...rest });

    it('is busy from the press, and every Try again waits with it', async () => {
      let answer!: () => void;
      vi.mocked(api.retryReplaceKey).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({ ok: true, value: undefined }))));
      await open(batchOf('ended', [failed, other]));
      expect(again('build-01')!.getAttribute('aria-busy')).toBeNull();
      again('build-01')!.click();
      await flushPromises();
      expect(again('build-01')!.getAttribute('aria-busy')).toBe('true');
      expect(again('build-01')!.querySelector('svg.d-spinning')).not.toBeNull();
      expect(again('build-02')!.getAttribute('aria-busy')).toBeNull();
      expect(again('build-02')!.querySelector('svg.d-spinning')).toBeNull();
      for (const name of ['build-01', 'build-02']) {
        expect(again(name)!.getAttribute('aria-disabled')).toBe('true');
        expect(again(name)!.className).toContain('aria-disabled:opacity-50');
      }
      expect(button('close')!.getAttribute('aria-disabled')).toBe('true');
      again('build-02')!.click();
      await flushPromises();
      expect(api.retryReplaceKey).toHaveBeenCalledTimes(1);
      answer();
      await flushPromises();
      expect(again('build-01')!.getAttribute('aria-busy')).toBeNull();
      expect(button('close')!.getAttribute('aria-disabled')).toBeNull();
    });

    it('has a Cancel that ends its connect while that is under way, as Escape does, and Close waits', async () => {
      await open(batchOf('ended', [failed, other]));
      expect(cancel()).toBeNull();
      await push(batchOf('ended', [connecting(), other], { revision: 2 }));
      expect(cancel()!.textContent!.trim()).toBe('Cancel');
      expect(button('close')!.getAttribute('aria-disabled')).toBe('true');
      button('close')!.click();
      await flushPromises();
      expect(api.answer).not.toHaveBeenCalled();
      cancel()!.click();
      await flushPromises();
      expect(api.cancelConnect).toHaveBeenCalledWith('a7');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushPromises();
      expect(api.cancelConnect).toHaveBeenCalledTimes(2);
      // a secret prompt has its own Cancel
      await push(batchOf('ended', [connecting({ prompt: { ...PROMPT, attemptId: 'a7' } }), other], { revision: 3 }));
      expect(cancel()).toBeNull();
      expect(document.querySelector('[data-testid="secret-cancel"]')).not.toBeNull();
      // past its connect nothing is left to end
      await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'running', step: 'install' }, other], { revision: 4 }));
      expect(cancel()).toBeNull();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushPromises();
      expect(api.cancelConnect).toHaveBeenCalledTimes(2);
      expect(api.answer).not.toHaveBeenCalled();
      await push(batchOf('ended', [failed, other], { revision: 5 }));
      button('close')!.click();
      await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q1', { kind: 'dismissed' }));
    });

    it('says a failed end again once it runs again, and nothing of it meanwhile', async () => {
      const said = (): string => text('[data-testid="replace-keys-host-said"]');
      await open(batchOf('ended', [connecting(), other]));
      expect(said()).toBe('');
      await push(batchOf('ended', [failed, other], { revision: 2 }));
      const words = said();
      expect(words).toContain('build-01');
      await push(batchOf('ended', [connecting(), other], { revision: 3 }));
      expect(said()).toBe('');
      await push(batchOf('ended', [failed, other], { revision: 4 }));
      expect(said()).toBe(words);
    });

    it('says a cancelled host was not connected', async () => {
      await open(batchOf('ended', [connecting(), other]));
      await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'pending', reason: 'cancelled' }, other], { revision: 2 }));
      expect(text('[data-host="h1"] [data-testid="replace-keys-pending"]')).toBe('build-01 was not connected: the connection was cancelled. Damocles removes the old key the next time you connect to build-01.');
    });

    it('hands focus to Close as it starts, as its Cancel goes and as it ends', async () => {
      await open(batchOf('ended', [failed, other]));
      again('build-01')!.focus();
      again('build-01')!.click();
      await push(batchOf('ended', [connecting(), other], { revision: 2 }));
      await vi.waitFor(() => expect(document.activeElement).toBe(button('close')));
      cancel()!.focus();
      await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'running', step: 'generate' }, other], { revision: 3 }));
      await vi.waitFor(() => expect(document.activeElement).toBe(button('close')));
      await push(batchOf('ended', [connecting({ prompt: { ...PROMPT, attemptId: 'a7' } }), other], { revision: 4 }));
      await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector('input[aria-label="Password"]')));
      await push(batchOf('ended', [failed, other], { revision: 5 }));
      await vi.waitFor(() => expect(document.activeElement).toBe(button('close')));
    });
  });

  it('hands focus to Cancel after this host once Start, or a prompt\'s Continue, leaves the page', async () => {
    await open(batchOf('ready', HOSTS));
    await vi.waitFor(() => expect(document.activeElement).toBe(button('start')));
    await push(batchOf('running', [{ ...HOSTS[0]!, state: 'running', step: 'connect' }, ...HOSTS.slice(1)], { revision: 2 }));
    await vi.waitFor(() => expect(document.activeElement).toBe(button('stop')));
    await push(batchOf('running', [{ ...HOSTS[0]!, state: 'running', step: 'connect', prompt: PROMPT }, ...HOSTS.slice(1)], { revision: 3 }));
    await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector('input[aria-label="Password"]')));
    await push(batchOf('running', [{ ...HOSTS[0]!, state: 'running', step: 'generate' }, ...HOSTS.slice(1)], { revision: 4 }));
    await vi.waitFor(() => expect(document.activeElement).toBe(button('stop')));
  });

  it('Cancel in a row\'s password prompt ends that host\'s attempt; the row then says the host was not connected', async () => {
    await open(batchOf('ready', HOSTS));
    await push(batchOf('running', [{ ...HOSTS[0]!, state: 'running', step: 'connect', prompt: { ...PROMPT, text: "ci@build-01.lan's password:" } }, HOSTS[1]!, HOSTS[2]!, HOSTS[3]!], { revision: 2 }));
    document.querySelector<HTMLButtonElement>('[data-host="h1"] [data-testid="secret-cancel"]')!.click();
    await flushPromises();
    expect(api.cancelConnect).toHaveBeenCalledWith('a2');
    expect(api.stopReplaceKeys).not.toHaveBeenCalled();
    await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'pending', reason: 'cancelled' }, { ...HOSTS[1]!, state: 'replaced', file: FILE }], { revision: 3 }));
    expect(rowsShown()[0]!.word).toBe('Later');
    expect(text('[data-host="h1"] [data-testid="replace-keys-pending"]')).toBe('build-01 was not connected: the connection was cancelled. Damocles removes the old key the next time you connect to build-01.');
    expect([...document.querySelectorAll<HTMLElement>('[data-testid="replace-keys-summary"] p')].map((line) => line.textContent!.trim())).toEqual([
      '1 of 2 hosts now sign in with new keys.',
      '1 host was not connected: Damocles removes its old key the next time you connect to it.',
    ]);
  });

  it('asks about an unknown host key as the Connect dialog does: Connect answers ssh, Cancel or Escape refuses it and the row reads Later', async () => {
    const question = { attemptId: 'a1', promptId: 'k1', kind: 'hostKey', host: 'build-01.lan', keyType: 'ED25519', fingerprint: 'SHA256:q3V8k1Lr9yGf' } as const;
    const asked = (revision: number): KeyReplacementBatch => batchOf('running', [{ ...HOSTS[0]!, state: 'running', step: 'connect', prompt: question }, HOSTS[1]!, HOSTS[2]!, HOSTS[3]!], { revision });
    const shown = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="host-key-unknown"]');
    const press = (label: string): void => [...shown()!.querySelectorAll('button')].find((candidate) => candidate.textContent!.trim() === label)!.click();
    await open(batchOf('ready', HOSTS));
    await push(asked(2));
    expect(shown()!.textContent).toContain('First connection to build-01');
    expect(text('[data-testid="host-key-fingerprint"]')).toBe('ED25519 SHA256:q3V8k1Lr9yGf');
    // the batch is a modal layer: the question paints over it, later in the page at the same layer, and takes the focus
    expect(Number(shown()!.style.zIndex)).toBeGreaterThanOrEqual(Number(dialog().closest<HTMLElement>('[style*="z-index"]')!.style.zIndex));
    expect(dialog().compareDocumentPosition(shown()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(shown()!.contains(document.activeElement)).toBe(true);
    expect(document.querySelector('[data-testid="secret-prompt"]')).toBeNull();
    press('Connect');
    await flushPromises();
    expect(api.answerConnect).toHaveBeenLastCalledWith('a1', 'k1', 'connect', false);
    press('Cancel');
    await flushPromises();
    expect(api.answerConnect).toHaveBeenLastCalledWith('a1', 'k1', 'cancel', false);
    // Escape answers the question alone; the batch goes on
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(api.answerConnect).toHaveBeenCalledTimes(3);
    expect(api.stopReplaceKeys).not.toHaveBeenCalled();
    await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'pending', reason: 'hostKeyRefused' }, { ...HOSTS[1]!, state: 'replaced', file: FILE }], { revision: 3 }));
    await vi.waitFor(() => expect(shown()).toBeNull());
    expect(rowsShown()[0]!.word).toBe('Later');
    expect(text('[data-host="h1"] [data-testid="replace-keys-pending"]')).toBe('build-01 was not connected: its host key was not accepted. Damocles removes the old key the next time you connect to build-01.');
    expect([...document.querySelectorAll<HTMLElement>('[data-testid="replace-keys-summary"] p')].map((line) => line.textContent!.trim())).toEqual([
      '1 of 2 hosts now sign in with new keys.',
      '1 host was not connected: Damocles removes its old key the next time you connect to it.',
    ]);
  });

  it('sums up failed hosts by whether their row can be tried again', async () => {
    const setupFailed = (host: KeyReplacementRow, oldKey: 'gone' | 'kept'): KeyReplacementRow => ({ ...host, state: 'failed', failure: { kind: 'setup', code: 'installFailed', params: {}, oldKey: oldKey === 'gone' ? { ok: true, file: FILE } : { ok: false, code: 'removeFailed', params: { file: FILE } } } });
    const summary = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-testid="replace-keys-summary"] p')].map((line) => line.textContent!.trim());
    await open(batchOf('ended', [setupFailed(HOSTS[0]!, 'gone')]));
    expect(document.querySelector('[aria-label="Try again on build-01"]')).toBeNull();
    expect(summary()).toEqual(['0 of 1 hosts now sign in with new keys.', '1 host does not sign in with a new key yet, and its old key is gone: set up passwordless login from its card, or Show log for the details.']);
    await push(batchOf('ended', [setupFailed(HOSTS[0]!, 'gone'), setupFailed(HOSTS[1]!, 'gone'), setupFailed(HOSTS[2]!, 'kept')], { revision: 2 }));
    expect(summary()).toEqual([
      '0 of 3 hosts now sign in with new keys.',
      '1 host failed: Try again in its row, or Show log for the details.',
      '2 hosts do not sign in with new keys yet, and their old keys are gone: set up passwordless login from their cards, or Show log for the details.',
    ]);
  });

  it('keeps focus on a failed row\'s Try again while another row runs, which then does nothing', async () => {
    await open(batchOf('ready', HOSTS));
    await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'running', step: 'connect' }, { ...HOSTS[1]!, state: 'failed', failure: { kind: 'threw' } }], { revision: 2 }));
    const again = document.querySelector<HTMLButtonElement>('[aria-label="Try again on build-02"]')!;
    expect(again.disabled).toBe(false);
    expect(again.getAttribute('aria-disabled')).toBe('true');
    again.focus();
    again.click();
    await flushPromises();
    expect(api.retryReplaceKey).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(again);
  });

  it('a failed key setup says whether the old line went: removed, the row offers no Try again; kept, its cause and fix follow', async () => {
    await open(batchOf('ended', [
      { ...HOSTS[0]!, state: 'failed', failure: { kind: 'setup', code: 'installFailed', params: {}, oldKey: { ok: true, file: FILE } } },
      { ...HOSTS[1]!, state: 'failed', failure: { kind: 'setup', code: 'installFailed', params: {}, oldKey: { ok: false, code: 'ownership', params: { file: FILE, command: `sudo chown ci '${FILE}'` } } } },
    ]));
    expect([...document.querySelectorAll<HTMLElement>('[data-host="h1"] [data-testid="replace-keys-failure"] p')].map((line) => line.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'The Damocles server on build-01 could not add the key. Show log has the details.',
      `Removed the old key from ${FILE}.`,
    ]);
    expect(document.querySelector('[aria-label="Try again on build-01"]')).toBeNull();
    expect([...document.querySelectorAll<HTMLElement>('[data-host="h2"] [data-testid="replace-keys-failure"] p')].map((line) => line.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'The Damocles server on build-02 could not add the key. Show log has the details.',
      `${FILE} on build-02 belongs to another account, so Damocles could not remove the old key. Ask the host's admin to run this, then try again:`,
    ]);
    expect(document.querySelector('[data-host="h2"] [data-testid="replace-keys-failure"]')!.textContent).toContain(`sudo chown ci '${FILE}'`);
    expect(document.querySelector('[aria-label="Try again on build-02"]')).not.toBeNull();
    // a record Damocles could not save names the store's reason
    await push(batchOf('ended', [{ ...HOSTS[0]!, state: 'failed', failure: { kind: 'setup', code: 'recordFailed', params: { path: FILE, reason: 'EPERM' } } }], { revision: 2 }));
    expect(document.querySelector('[data-host="h1"] [data-testid="replace-keys-failure"] p')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(`Damocles could not save its record of build-01 on this computer: EPERM. The shared key was not removed from ${FILE} there. Try again to finish the setup.`);
  });

  it('reads in Greek', async () => {
    vi.mocked(api.getState).mockResolvedValue({ locale: 'el', platform: 'win32' } as never);
    await open(batchOf('ready', HOSTS));
    await vi.waitFor(() => expect(text('[data-testid="replace-keys"] h2')).toBe('Αντικατάσταση των κλειδιών σε 4 υπολογιστές'));
    expect(button('start')!.textContent!.trim()).toBe('Έναρξη');
  });
});
