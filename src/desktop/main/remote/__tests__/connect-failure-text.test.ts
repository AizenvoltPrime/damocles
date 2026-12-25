import { describe, expect, it } from 'vitest';
import { SSH_FAILURE_CODES, type ConnectFailure } from '../../../../shared/connect-failure';
import { connectFailureText } from '../connect-failure-text';

describe('a failed attempt as the damocles command words it', () => {
  it('says why, in the app\'s language', () => {
    const failure: ConnectFailure = { code: 'glibcxxMissing', params: {} };
    expect(connectFailureText(failure, 'damocles-e2e-smoke', 'en')).toBe('damocles-e2e-smoke has no usable libstdc++ (GLIBCXX_3.4.25), which Damocles needs.');
    expect(connectFailureText(failure, 'damocles-e2e-smoke', 'el')).toBe('Το damocles-e2e-smoke δεν έχει χρησιμοποιήσιμο libstdc++ (GLIBCXX_3.4.25), που χρειάζεται το Damocles.');
    expect(connectFailureText({ code: 'glibcTooOld', params: { found: '2.17', needed: '2.28' } }, 'prod', 'en')).toBe('prod runs glibc 2.17. Damocles needs 2.28 or newer.');
    expect(connectFailureText({ code: 'cancelled', params: {} }, 'prod', 'en')).toBe('The connection was cancelled.');
  });

  it('picks the plural form for the hosts a pending repair names', () => {
    const pending = (hosts: string): string => connectFailureText({ code: 'repairPending', params: { folder: '/home/ci/.damocles', hosts } }, 'build-01', 'en');
    expect(pending('build-02')).toContain('build-02 still runs Damocles');
    expect(pending('build-02 build-03')).toContain('build-02 and build-03 still run Damocles');
  });

  it('has a text for every code in both languages', () => {
    const codes: readonly ConnectFailure['code'][] = [...SSH_FAILURE_CODES, 'handshakeFailed', 'containerFolderFailed'];
    for (const language of ['en', 'el']) for (const code of codes) expect(connectFailureText({ code, params: {} }, 'prod', language), `${language} ${code}`).not.toMatch(/[{}|]/);
  });

  it('escapes hidden characters of the host\'s own text, and never reads it as a template', () => {
    expect(connectFailureText({ code: 'noexec', params: { folder: '/opt/\u202e$& {name}' } }, 'prod', 'en')).toBe('Programs cannot run from /opt/\\u{202E}$& {name} on prod. Choose another install folder.');
  });
});
