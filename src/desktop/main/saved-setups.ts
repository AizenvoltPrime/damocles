import type { PermissionMode } from '../../shared/types/settings';
import type { ChatSetup } from '../core-protocol';

/** A new chat's setup and mode as panels.json and remote-state.json keep them; YOLO is never part of it. */
export interface KeptSetup {
  readonly setup?: ChatSetup;
  readonly permissionMode?: PermissionMode;
}

/**
 * A restored new chat's saved setup and mode while core takes them back: its first entries name none or part of them, and
 * saving those would lose the rest to a failed restore, a quit or a crash. Until the restore settled, a save writes the saved
 * ones; after a restore that never reached core, until core publishes another setup for the chat.
 */
export class SavedSetups {
  // by view id; failed: the restore ended without core taking them back
  private readonly held = new Map<string, { readonly saved: KeptSetup; failed: boolean }>();

  /** A restore is about to re-apply the chat's saved setup and mode. */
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

  /** Core published another setup or mode for the chat; one after a failed restore is the chat's own. */
  changed(viewId: string): void {
    if (this.held.get(viewId)?.failed === true) this.held.delete(viewId);
  }

  /** What a save of the chat writes: the saved setup and mode while they are held, else the ones core published. */
  toSave(viewId: string, published: KeptSetup): KeptSetup {
    return this.held.get(viewId)?.saved ?? published;
  }

  closed(viewId: string): void {
    this.held.delete(viewId);
  }
}
