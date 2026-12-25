import { describe, expect, it } from 'vitest';
import type { ConnectFailure } from '../../../shared/connect-failure';
import { createDesktopLocalizationService } from '../../local-services/localization-service';
import { transportOutputDocument } from '../host-output';
import type { HostRecord } from '../remote/host-store';
import type { PasswordlessReport } from '../remote/ssh/key-setup';

const SSH = { id: 'h1', kind: 'ssh', destination: { kind: 'alias', alias: 'box' }, name: 'box', recentFolders: [], settings: {} } as unknown as HostRecord;
const WSL = { id: 'h2', kind: 'wsl', distro: 'Ubuntu-24.04', name: 'ubuntu', recentFolders: [], settings: {} } as unknown as HostRecord;
const CONTAINER = { id: 'h3', kind: 'container', key: 'k', engine: 'podman', origin: 'attach', name: 'api', recentFolders: [], settings: {} } as unknown as HostRecord;

describe('Show log\'s transport output', () => {
  const en = createDesktopLocalizationService(process.cwd(), 'en', () => undefined);
  const el = createDesktopLocalizationService(process.cwd(), 'el', () => undefined);

  it('titles the output by the program that wrote it, never ssh for a host ssh never reached', () => {
    expect(transportOutputDocument(SSH, 'box', '', en.t)).toEqual({ title: 'box: ssh output', text: 'ssh wrote nothing.', fileName: 'ssh-output.log' });
    expect(transportOutputDocument(WSL, 'ubuntu', '', en.t)).toEqual({ title: 'ubuntu: wsl.exe output', text: 'wsl.exe wrote nothing.', fileName: 'wsl-output.log' });
    expect(transportOutputDocument(CONTAINER, 'api', '', en.t)).toEqual({ title: 'api: podman exec output', text: 'podman exec wrote nothing.', fileName: 'container-output.log' });
    expect(transportOutputDocument(WSL, 'ubuntu', 'Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\n', en.t).text).toBe('Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\n');
  });

  it('ends with the latest repair\'s lines under their own heading, in either language', () => {
    const repair = ['2026-07-14T14:32:07.000Z Make private (read) of /home/ci/.damocles on box', '2026-07-14T14:32:08.000Z connected'];
    expect(transportOutputDocument(SSH, 'box', 'debug1: x\n', en.t, repair).text).toBe(`debug1: x\n\n== Make private ==\n${repair.join('\n')}\n`);
    expect(transportOutputDocument(SSH, 'box', '', el.t, repair).text).toBe(`Το ssh δεν έγραψε τίποτα.\n\n== Ιδιωτικός φάκελος ==\n${repair.join('\n')}\n`);
    expect(transportOutputDocument(SSH, 'box', '', en.t, []).text).toBe('ssh wrote nothing.');
  });

  it('ends with the old key removals\' lines under their own heading, after the repair\'s, each on one line, in either language', () => {
    const repair = ['2026-07-14T14:32:07.000Z connected'];
    const lines = ['2026-07-14T14:33:01.000Z removing 1 old key line from box', '2026-07-14T14:33:02.000Z the own key line stays in /home/ci\n== x ==/authorized_keys: ownership'];
    const shown = `${lines[0]}\n"2026-07-14T14:33:02.000Z the own key line stays in /home/ci\\n== x ==/authorized_keys: ownership"\n`;
    expect(transportOutputDocument(SSH, 'box', 'debug1: x\n', en.t, repair, undefined, lines).text).toBe(`debug1: x\n\n== Make private ==\n${repair[0]}\n\n== Remove the old key ==\n${shown}`);
    expect(transportOutputDocument(SSH, 'box', '', el.t, [], undefined, lines).text).toBe(`Το ssh δεν έγραψε τίποτα.\n\n== Αφαίρεση του παλιού κλειδιού ==\n${shown}`);
    expect(transportOutputDocument(SSH, 'box', '', en.t, [], undefined, []).text).toBe('ssh wrote nothing.');
  });

  describe('the latest passwordless setup (S10)', () => {
    const at = new Date(2026, 6, 14, 14, 32, 7).getTime();
    const failedCheck: PasswordlessReport = {
      at,
      steps: { generate: 'done', install: 'done', verify: 'failed' },
      result: { ok: false, step: 'verify', code: 'unsafeWritable', params: { path: '/home/dev', command: "chmod go-w '/home/dev'" } },
      installed: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath: { path: '/home/dev', problem: 'writable', mode: 0o777 } },
      check: { exit: 255, output: 'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13 30 Jan 2024\ndebug1: ...\n' },
    };
    const DEV_BOX = { ...SSH, name: 'dev-box', platform: { os: 'linux' } } as unknown as HostRecord;

    it('follows ssh\'s output after one blank line: each step with its state, what the install found, and ssh -v\'s output of the check', () => {
      const document = transportOutputDocument(DEV_BOX, 'dev-box', 'debug1: channel 0: new session\n', en.t, [], { report: failedCheck, locale: 'en' });
      expect(document.text).toBe([
        'debug1: channel 0: new session',
        '',
        '── Set up passwordless login, 14:32:07 ──',
        'Create a key just for Damocles (ed25519) ......... done',
        'Add it to ~/.ssh/authorized_keys on dev-box ...... done',
        '  The key was added to /home/dev/.ssh/authorized_keys.',
        '  sshd StrictModes: other users can write to /home/dev (mode 0777), so sshd ignores keys under it.',
        'Sign in again with the key ....................... failed',
        '',
        'ssh -v output of the check (exit 255):',
        'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13 30 Jan 2024',
        'debug1: ...',
        '',
      ].join('\n'));
      // the line Show log reveals: the section's heading
      expect(document.line).toBe(3);
      // the editor breaks lines at \r\n, \r and \n alike
      expect(transportOutputDocument(DEV_BOX, 'dev-box', 'a\r\nb\rc\n', en.t, [], { report: failedCheck, locale: 'en' }).line).toBe(5);
    });

    it('says when the key was already there, a folder another account owns, and each way the check ended', () => {
      const report: PasswordlessReport = { ...failedCheck, installed: { result: 'present', path: '/home/dev/.ssh/authorized_keys', unsafePath: { path: '/home/dev/.ssh', problem: 'owner', mode: 0o700 } }, check: { exit: null, output: '' } };
      const text = transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report, locale: 'en' }).text;
      expect(text).toContain('\n  The key was already in /home/dev/.ssh/authorized_keys.\n  sshd StrictModes: /home/dev/.ssh belongs to neither you nor root (mode 0700), so sshd ignores keys under it.\n');
      expect(text).toContain('\n\nssh -v output of the check (stopped after the timeout):\nssh wrote nothing.\n');
      expect(transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: { ...failedCheck, check: { exit: 'SIGTERM', output: 'x\n' } }, locale: 'en' }).text).toContain('\nssh -v output of the check (ended by SIGTERM):\nx\n');
      // a path's line break stays on its line, so it cannot start a line of its own
      const odd = transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: { ...failedCheck, installed: { result: 'installed', path: '/home/dev/x\n── Set up' } }, locale: 'en' }).text;
      expect(odd).toContain('  The key was added to "/home/dev/x\\n── Set up".\n');
      // JSON leaves a DEL as it is, and it breaks no line, so it alone quotes nothing
      const del = transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: { ...failedCheck, installed: { result: 'installed', path: '/home/dev/x\u007f' } }, locale: 'en' }).text;
      expect(del).toContain('  The key was added to /home/dev/x\u007f.\n');
    });

    it('leaves the StrictModes line out once the check passed, since that sshd does not apply StrictModes', () => {
      const passed: PasswordlessReport = { ...failedCheck, steps: { generate: 'done', install: 'done', verify: 'done' }, result: { ok: true }, check: { exit: 0, output: 'debug1: ...\n' } };
      const text = transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: passed, locale: 'en' }).text;
      expect(text).toContain('\n  The key was added to /home/dev/.ssh/authorized_keys.\nSign in again with the key ....................... done\n');
      expect(text).not.toContain('StrictModes');
    });

    it('leaves out what a run that stopped early never reached, and names a Windows host\'s file as the card does', () => {
      const early: PasswordlessReport = { at, steps: { generate: 'pending', install: 'failed', verify: 'pending' }, result: { ok: false, step: 'install', code: 'notConnected', params: {} } };
      const windows = { ...DEV_BOX, platform: { os: 'win32' } } as unknown as HostRecord;
      expect(transportOutputDocument(windows, 'dev-box', 'x\n', en.t, [], { report: early, locale: 'en' }).text).toBe([
        'x',
        '',
        '── Set up passwordless login, 14:32:07 ──',
        'Create a key just for Damocles (ed25519) ...... waiting',
        'Add it to the authorized keys on dev-box ...... failed',
        'Sign in again with the key .................... waiting',
        '',
      ].join('\n'));
    });

    it('adds the fourth step, and under it what became of each old key line, once the record held one', () => {
      const removed: PasswordlessReport = {
        at,
        steps: { generate: 'done', install: 'done', verify: 'done' },
        remove: { key: 'shared', state: 'unfinished' },
        result: { ok: true, removals: [
          { key: 'shared', file: '/home/dev/.ssh/authorized_keys', outcome: 'removed' },
          { key: 'own', file: '/home/dev/.ssh/authorized_keys', outcome: 'kept', code: 'writeFailed', reason: 'EACCES: permission denied' },
        ] },
        installed: { result: 'installed', path: '/home/dev/.ssh/authorized_keys' },
      };
      const text = transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: removed, locale: 'en' }).text;
      // the longest label, the fourth step's, takes six dots
      const led = (label: string): string => `${label} ${'.'.repeat('Remove the shared key from ~/.ssh/authorized_keys'.length + 6 - label.length)}`;
      expect(text).toContain(`\n${led('Sign in again with the key')} done\n${led('Remove the shared key from ~/.ssh/authorized_keys')} not finished\n  The shared key was removed from /home/dev/.ssh/authorized_keys.\n  The old key is still in /home/dev/.ssh/authorized_keys: EACCES: permission denied.\n`);
      const own: PasswordlessReport = { ...removed, remove: { key: 'own', state: 'done' }, result: { ok: true, removals: [{ key: 'own', file: '/home/dev/.ssh/authorized_keys', outcome: 'absent' }] } };
      expect(transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: own, locale: 'en' }).text).toContain('Remove the old key from ~/.ssh/authorized_keys ...... done\n  The old key was no longer in /home/dev/.ssh/authorized_keys.\n');
      const older: PasswordlessReport = { ...removed, result: { ok: true, removals: [{ key: 'shared', file: '/home/dev/.ssh/authorized_keys', outcome: 'kept', code: 'unsupported' }] } };
      expect(transportOutputDocument(DEV_BOX, 'dev-box', '', en.t, [], { report: older, locale: 'en' }).text).toContain('\n  The shared key is still in /home/dev/.ssh/authorized_keys: the Damocles server there is too old to remove keys.\n');
      // a run whose check failed leaves the step waiting
      const waiting: PasswordlessReport = { ...failedCheck, remove: { key: 'shared', state: 'pending' } };
      expect(transportOutputDocument(DEV_BOX, 'dev-box', '', el.t, [], { report: waiting, locale: 'el' }).text).toMatch(/\nΑφαίρεση του κοινόχρηστου κλειδιού από το ~\/\.ssh\/authorized_keys \.+ σε αναμονή\n/);
    });

    it('sits before the latest repair\'s lines, and says it in Greek', () => {
      const repair = ['2026-07-14T14:32:07.000Z connected'];
      const text = transportOutputDocument(DEV_BOX, 'dev-box', '', el.t, repair, { report: failedCheck, locale: 'el' }).text;
      expect(text.startsWith('Το ssh δεν έγραψε τίποτα.\n\n── Ρύθμιση σύνδεσης χωρίς κωδικό, 14:32:07 ──\nΔημιουργία κλειδιού μόνο για το Damocles (ed25519) ')).toBe(true);
      expect(text).toContain(' ολοκληρώθηκε\n');
      expect(text).toContain(' απέτυχε\n');
      expect(text.endsWith(`\n== Ιδιωτικός φάκελος ==\n${repair[0]}\n`)).toBe(true);
    });
  });

  describe('why the latest connection attempt failed', () => {
    const GLIBCXX: ConnectFailure = { code: 'glibcxxMissing', params: {} };
    const page = (record: HostRecord, name: string, stderr: string, failure: ConnectFailure, language: 'en' | 'el' = 'en') => transportOutputDocument(record, name, stderr, language === 'el' ? el.t : en.t, [], undefined, [], { failure, language });

    it('comes first, in the Connect dialog\'s words, then what the program wrote or that it wrote nothing, for each kind of host', () => {
      expect(page(WSL, 'ubuntu', '', GLIBCXX).text).toBe('ubuntu has no usable libstdc++ (GLIBCXX_3.4.25), which Damocles needs.\n\nwsl.exe wrote nothing.');
      expect(page(SSH, 'box', 'ssh: connect to host box port 22: Connection refused\n', { code: 'refused', params: {} }).text).toBe('box refused the connection.\n\nssh: connect to host box port 22: Connection refused\n');
      expect(page(CONTAINER, 'api', '', { code: 'containerPaused', params: { container: 'api', engine: 'podman' } }).text).toBe('The container api is paused. Run podman unpause api, then connect again.\n\npodman exec wrote nothing.');
    });

    it('is in the app\'s language', () => {
      expect(page(WSL, 'ubuntu', '', GLIBCXX, 'el').text).toBe('Το ubuntu δεν έχει χρησιμοποιήσιμο libstdc++ (GLIBCXX_3.4.25), που χρειάζεται το Damocles.\n\nΤο wsl.exe δεν έγραψε τίποτα.');
    });

    it('adds the reason as Damocles\' log has it where those words leave it out, on one line', () => {
      expect(page(SSH, 'box', '', { code: 'unknown', params: { reason: 'sshExited', exitCode: 255 } }).text).toBe('The connection to box failed. Show log has the details.\nunknown {"reason":"sshExited","exitCode":255}\n\nssh wrote nothing.');
      expect(page(WSL, 'ubuntu', '', { code: 'handshakeFailed', params: { reason: 'closed\n== y ==\u202e' } }).text).toBe('The Damocles server on ubuntu did not answer as expected.\nhandshakeFailed {"reason":"closed\\n== y ==\\u{202E}"}\n\nwsl.exe wrote nothing.');
      expect(page(SSH, 'box', '', { code: 'floorUnreadable', params: { reason: 'EACCES' } }).text).not.toContain('{"reason"');
      expect(page(WSL, 'ubuntu', '', { code: 'unknown', params: { reason: 'wslExited', exitCode: -1 } }).text).toBe('wsl.exe ended before Damocles started on ubuntu (exit code -1). Show log has the details.\n\nwsl.exe wrote nothing.');
    });

    it('names the file or folder a refused ~/.damocles was refused for, on a line under it', () => {
      const failure: ConnectFailure = { code: 'folderNotPrivate', params: { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles/x\n== y ==', access: 'read', whoKind: 'group', whoName: 'developers', acl: 0 } };
      expect(page(SSH, 'box', '', failure).text).toBe('Other accounts on box can read /home/ci/.damocles, so Damocles did not start there.\nCause: /home/ci/.damocles/x\\u{A}== y == can be read by group developers.\n\nssh wrote nothing.');
    });

    it('stays on one line whatever the host\'s own text holds, so it starts no section of its own', () => {
      const text = page(CONTAINER, 'api', '', { code: 'devcontainerFailed', params: { message: 'no\r\n\r\n== Make private ==\u2028connected' } }).text;
      expect(text).toBe('The dev container did not start: no\\u{D}\\u{A}\\u{D}\\u{A}== Make private ==\\u{2028}connected\n\npodman exec wrote nothing.');
    });

    it('moves the line the editor reveals down with the setup\'s heading', () => {
      const report: PasswordlessReport = { at: 0, steps: { generate: 'pending', install: 'failed', verify: 'pending' }, result: { ok: false, step: 'install', code: 'notConnected', params: {} } };
      const document = transportOutputDocument(SSH, 'box', 'debug1: x\n', en.t, [], { report, locale: 'en' }, [], { failure: { code: 'timedOut', params: {} }, language: 'en' });
      expect(document.line).toBe(5);
      expect(document.text.split('\n').slice(0, 5)).toEqual(['The connection to box timed out.', '', 'debug1: x', '', expect.stringMatching(/^── Set up passwordless login, /)]);
    });
  });

  it('says it in Greek too', () => {
    expect(transportOutputDocument(WSL, 'ubuntu', '', el.t)).toMatchObject({ title: 'ubuntu: Έξοδος wsl.exe', text: 'Το wsl.exe δεν έγραψε τίποτα.' });
    expect(transportOutputDocument(CONTAINER, 'api', '', el.t)).toMatchObject({ title: 'api: Έξοδος podman exec', text: 'Το podman exec δεν έγραψε τίποτα.' });
  });
});
