import { describe, expect, it } from 'vitest';
import type { ChatSetup } from '../../core-protocol';
import { keptSetupOf, publishedSetupOf, SavedSetups, type KeptSetup } from '../saved-setups';

const SETUP: ChatSetup = { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: true }, model: 'openai/gpt-5', effort: 'high', thinkingDisabled: true };
const SAVED: KeptSetup = { setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true };

describe('a kept setup', () => {
  it('keeps what a new chat\'s entry publishes: its setup, its mode, and YOLO only while it is on', () => {
    expect(publishedSetupOf({ setup: SETUP, permissions: { permissionMode: 'plan', dangerouslySkipPermissions: true } })).toEqual(SAVED);
    expect(publishedSetupOf({ permissions: { permissionMode: 'default', dangerouslySkipPermissions: false } })).toEqual({ permissionMode: 'default' });
    expect(publishedSetupOf(undefined)).toEqual({});
  });

  it('takes only the setup, mode and YOLO of a saved chat or record', () => {
    expect(keptSetupOf({ ...SAVED, panelId: 'p-1', parked: true } as KeptSetup)).toEqual(SAVED);
    expect(keptSetupOf({})).toEqual({});
  });
});

describe('SavedSetups', () => {
  it('saves a restored new chat\'s saved setup, not the empty one its first entry names, until core took it back', () => {
    const setups = new SavedSetups();
    setups.restoring('view-1', SAVED);
    expect(setups.toSave('view-1', {})).toEqual(SAVED);
    // core's own steps of the restore publish part of it
    setups.changed('view-1');
    expect(setups.toSave('view-1', { setup: { model: 'openai/gpt-5' }, permissionMode: 'plan', dangerouslySkipPermissions: true })).toEqual(SAVED);
    setups.settled('view-1', true);
    expect(setups.toSave('view-1', { setup: { model: 'openai/gpt-5' }, permissionMode: 'plan' })).toEqual({ setup: { model: 'openai/gpt-5' }, permissionMode: 'plan' });
  });

  // core applies the handed mode and YOLO before its first entry, so a later entry is the chat's: a YOLO turned off, or one the
  // host's policy refused, is never saved back on while the setup's restore is pending or failed
  it('saves the mode and YOLO core publishes once it published any, while the setup stays held', () => {
    const setups = new SavedSetups();
    setups.restoring('view-1', SAVED);
    expect(setups.toSave('view-1', { permissionMode: 'plan' })).toEqual({ setup: SETUP, permissionMode: 'plan' });
    setups.settled('view-1', false);
    expect(setups.toSave('view-1', { permissionMode: 'default' })).toEqual({ setup: SETUP, permissionMode: 'default' });
    expect(setups.toSave('view-1', {})).toEqual(SAVED);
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
