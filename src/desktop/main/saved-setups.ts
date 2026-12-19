import type { PermissionMode } from '../../shared/types/settings';
import type { ChatEntry, ChatSetup } from '../core-protocol';

/** A new chat's setup, mode and YOLO as panels.json and remote-state.json keep them; YOLO only while it is on. */
export interface KeptSetup {
  readonly setup?: ChatSetup;
  readonly permissionMode?: PermissionMode;
  readonly dangerouslySkipPermissions?: true;
}

/** The kept fields of a saved chat, a parked chat or a record, without the rest. */
export function keptSetupOf(saved: KeptSetup): KeptSetup {
  return {
    ...(saved.setup ? { setup: saved.setup } : {}),
    ...(saved.permissionMode ? { permissionMode: saved.permissionMode } : {}),
    ...(saved.dangerouslySkipPermissions === true ? { dangerouslySkipPermissions: true as const } : {}),
  };
}

/** What a new chat's core entry gives to keep; nothing for a chat core has not published. */
export function publishedSetupOf(entry: Pick<ChatEntry, 'setup' | 'permissions'> | undefined): KeptSetup {
  if (!entry) return {};
  return {
    ...(entry.setup ? { setup: entry.setup } : {}),
    permissionMode: entry.permissions.permissionMode,
    ...(entry.permissions.dangerouslySkipPermissions ? { dangerouslySkipPermissions: true as const } : {}),
  };
}

/**
 * A restored new chat's saved setup while core takes it back: its first entries name none or part of it, and saving those would
 * lose the rest to a failed restore, a quit or a crash. Until the restore settled, a save writes the saved setup; after a restore
 * that never reached core, until core publishes another setup for the chat. The saved mode and YOLO hold only until core
 * publishes any entry, since core applies them before its first one: what it publishes then, a refusal included, is the chat's.
 */
export class SavedSetups {
  // by view id; failed: the restore ended without core taking the setup back
  private readonly held = new Map<string, { readonly saved: KeptSetup; failed: boolean }>();

  /** A restore is about to re-apply the chat's saved setup, mode and YOLO. */
  restoring(viewId: string, saved: KeptSetup): void {
    this.held.set(viewId, { saved, failed: false });
  }

  /** The restore ended: core took the setup back, its refusals shown in the chat, or it never reached core, which a later settle does not undo. */
  settled(viewId: string, applied: boolean): void {
    const held = this.held.get(viewId);
    if (!held || held.failed) return;
    if (applied) this.held.delete(viewId);
    else held.failed = true;
  }

  /** Core published another setup for the chat; one after a failed restore is the chat's own. */
  changed(viewId: string): void {
    if (this.held.get(viewId)?.failed === true) this.held.delete(viewId);
  }

  /** What a save of the chat writes: what core published, with the saved setup while it is held and the saved mode and YOLO before core published any. */
  toSave(viewId: string, published: KeptSetup): KeptSetup {
    const held = this.held.get(viewId);
    if (!held) return published;
    const { setup: _setup, ...permissions } = published.permissionMode === undefined ? held.saved : published;
    return { ...(held.saved.setup ? { setup: held.saved.setup } : {}), ...permissions };
  }

  closed(viewId: string): void {
    this.held.delete(viewId);
  }
}
