import { describe, expect, it } from 'vitest';
import type { ShellProject, ShellRelocation } from '../../preload/shell-channels';
import { RelocationNotices } from '../relocation-notice';

type Listed = Pick<ShellProject, 'key' | 'name' | 'presence' | 'relocation'>;

const REFUSED: ShellRelocation = { state: 'refused', reason: { code: 'sameFolder', text: "You picked the project's own folder." } };
const RUNNING: ShellRelocation = { state: 'running', step: 'sessions', done: 1, total: 3, to: '/w/new' };
const PAUSED: ShellRelocation = { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'The move paused.' }, to: '/w/new' };
const missing = (key: string, relocation?: ShellRelocation): Listed => ({ key, name: key, presence: 'missing', ...(relocation ? { relocation } : {}) });

describe('the notice of a Locate… or Retry whose project is not selected', () => {
  it('says a refused Locate… of a project that is not selected, until that project is selected', () => {
    const notices = new RelocationNotices();
    notices.started('beta', 'locate');
    // the folder picker is still open
    expect(notices.notice([missing('alpha'), missing('beta')], 'alpha')).toBeUndefined();
    const notice = notices.notice([missing('alpha'), missing('beta', REFUSED)], 'alpha');
    expect(notice).toEqual({ id: 1, projectKey: 'beta', name: 'beta', state: 'refused', reason: REFUSED.reason });
    // the same state gives the same notice
    expect(notices.notice([missing('alpha'), missing('beta', REFUSED)], 'alpha')).toBe(notice);
    expect(notices.notice([missing('alpha'), missing('beta', REFUSED)], 'beta')).toBeUndefined();
    expect(notices.notice([missing('alpha'), missing('beta', REFUSED)], 'alpha')).toBeUndefined();
  });

  it('says nothing for the selected project, whose folder card says it', () => {
    const notices = new RelocationNotices();
    notices.started('alpha', 'locate');
    expect(notices.notice([missing('alpha', REFUSED)], 'alpha')).toBeUndefined();
    expect(notices.notice([missing('alpha', REFUSED)], 'beta')).toBeUndefined();
  });

  it('says a pause of a located move, and of a retried move only once it ran again', () => {
    const notices = new RelocationNotices();
    notices.started('beta', 'locate');
    expect(notices.notice([missing('beta', RUNNING)], 'alpha')).toBeUndefined();
    expect(notices.notice([missing('beta', PAUSED)], 'alpha')).toMatchObject({ id: 1, state: 'paused', reason: PAUSED.reason });
    notices.started('beta', 'retry');
    expect(notices.notice([missing('beta', PAUSED)], 'alpha')).toBeUndefined();
    expect(notices.notice([missing('beta', RUNNING)], 'alpha')).toBeUndefined();
    expect(notices.notice([missing('beta', PAUSED)], 'alpha')).toMatchObject({ id: 2, state: 'paused' });
  });

  it('forgets a project whose folder is back or that left the list, and a notice whose move ended', () => {
    const notices = new RelocationNotices();
    notices.started('beta', 'locate');
    expect(notices.notice([{ key: 'beta', name: 'beta' }], 'alpha')).toBeUndefined();
    expect(notices.notice([missing('beta', REFUSED)], 'alpha')).toBeUndefined();
    notices.started('beta', 'locate');
    expect(notices.notice([missing('beta', REFUSED)], 'alpha')).toMatchObject({ id: 1 });
    expect(notices.notice([], 'alpha')).toBeUndefined();
    notices.started('gamma', 'locate');
    expect(notices.notice([missing('gamma', PAUSED)], 'alpha')).toMatchObject({ id: 2 });
    expect(notices.notice([missing('gamma', RUNNING)], 'alpha')).toBeUndefined();
  });
});
