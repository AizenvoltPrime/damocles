import { describe, expect, it } from 'vitest';
import { restoreHeld, showRestored } from '../restored-show';
import { SavedSetups } from '../saved-setups';

const WORKTREE = { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false } };

describe('showRestored', () => {
  it('shows a restored chat at once when its setup holds no worktree choice', async () => {
    const shown: string[] = [];
    let finish: () => void = () => undefined;
    const restore = new Promise<void>((resolve) => (finish = resolve));
    const showing = showRestored({ setup: { model: 'm' }, restore, show: () => shown.push('shown'), current: () => true, report: () => undefined });
    expect(shown).toEqual(['shown']);
    finish();
    await showing;
    expect(shown).toEqual(['shown']);
  });

  it('shows a chat whose worktree choice comes back only once its restore settled, so no send reaches the project folder first', async () => {
    const shown: string[] = [];
    let finish: () => void = () => undefined;
    const restore = new Promise<void>((resolve) => (finish = resolve));
    const showing = showRestored({ setup: WORKTREE, restore, show: () => shown.push('shown'), current: () => true, report: () => undefined });
    await Promise.resolve();
    expect(shown).toEqual([]);
    finish();
    await showing;
    expect(shown).toEqual(['shown']);
  });

  it('shows nothing once another selection overtook it, and a chat whose restore failed once the failure is reported', async () => {
    const shown: string[] = [];
    await showRestored({ setup: WORKTREE, restore: Promise.resolve(), show: () => shown.push('shown'), current: () => false, report: () => undefined });
    const failures: unknown[] = [];
    await showRestored({ setup: WORKTREE, restore: Promise.reject(new Error('refused')), show: () => shown.push('shown'), current: () => true, report: (err) => failures.push(err) });
    expect(shown).toEqual(['shown']);
    expect(failures).toHaveLength(1);
  });

  it('reports a show that throws, at once and after the restore', async () => {
    const failures: unknown[] = [];
    const show = (): void => {
      throw new Error('closing');
    };
    await showRestored({ setup: undefined, restore: Promise.resolve(), show, current: () => true, report: (err) => failures.push(err) });
    await showRestored({ setup: WORKTREE, restore: Promise.resolve(), show, current: () => true, report: (err) => failures.push(err) });
    expect(failures).toHaveLength(2);
  });
});

describe('restoreHeld', () => {
  const view = { panelId: 'p1' };

  // a retention pass skips a held chat, so it never parks while core takes its setup back
  it('holds the chat from retention until its restore, its setup\'s included, settled', async () => {
    const held = new Set<object>();
    let finish: () => void = () => undefined;
    const restoring = restoreHeld({ held, setups: new SavedSetups() }, view, () => new Promise<void>((resolve) => (finish = resolve)));
    expect(held.has(view)).toBe(true);
    await Promise.resolve();
    expect(held.has(view)).toBe(true);
    finish();
    await restoring;
    expect(held.has(view)).toBe(false);
  });

  it('settles the saved setup of a restore that failed, so the chat\'s next setup is its own', async () => {
    const held = new Set<object>();
    const setups = new SavedSetups();
    setups.restoring('p1', { setup: { model: 'saved' }, permissionMode: 'plan' });
    await expect(restoreHeld({ held, setups }, view, () => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
    expect(held.has(view)).toBe(false);
    setups.changed('p1');
    expect(setups.toSave('p1', { permissionMode: 'default' })).toEqual({ permissionMode: 'default' });
  });
});
