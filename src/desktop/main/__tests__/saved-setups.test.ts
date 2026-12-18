import { describe, expect, it } from 'vitest';
import { SavedSetups, type KeptSetup } from '../saved-setups';

const SAVED: KeptSetup = { setup: { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: true }, model: 'openai/gpt-5', effort: 'high', thinkingDisabled: true }, permissionMode: 'plan' };

describe('SavedSetups', () => {
  it('saves a restored new chat\'s saved setup and mode, not the empty ones its first entry names, until core took them back', () => {
    const setups = new SavedSetups();
    setups.restoring('view-1', SAVED);
    expect(setups.toSave('view-1', {})).toEqual(SAVED);
    // core's own steps of the restore publish part of it
    setups.changed('view-1');
    expect(setups.toSave('view-1', { setup: { model: 'openai/gpt-5' }, permissionMode: 'plan' })).toEqual(SAVED);
    setups.settled('view-1', true);
    expect(setups.toSave('view-1', { setup: { model: 'openai/gpt-5' }, permissionMode: 'plan' })).toEqual({ setup: { model: 'openai/gpt-5' }, permissionMode: 'plan' });
  });

  it('keeps the saved setup after a restore that never reached core, until core publishes another one', () => {
    const setups = new SavedSetups();
    setups.restoring('view-1', SAVED);
    setups.settled('view-1', false);
    expect(setups.toSave('view-1', {})).toEqual(SAVED);
    // the reopen around the setup's restore settles too
    setups.settled('view-1', true);
    expect(setups.toSave('view-1', {})).toEqual(SAVED);
    setups.changed('view-1');
    expect(setups.toSave('view-1', { setup: { effort: 'low' } })).toEqual({ setup: { effort: 'low' } });
  });

  it('saves what core publishes for a chat with no restore, and forgets a closed chat', () => {
    const setups = new SavedSetups();
    expect(setups.toSave('view-2', { setup: { effort: 'low' } })).toEqual({ setup: { effort: 'low' } });
    setups.restoring('view-3', SAVED);
    setups.closed('view-3');
    expect(setups.toSave('view-3', {})).toEqual({});
  });
});
