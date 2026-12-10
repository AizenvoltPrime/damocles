// Add to Chat from a terminal, the Graph or CI, once main waited on a core (docs/invariants.md "Terminal output reaches a prompt
// only as a framed attachment block"): the attachment goes only to a chat of that same core, which it is checked against first.
import type { ChatAttachmentInput } from '../../shared/types/chat-attachment';
import type { CoreClient } from './core-client';
import type { AttachmentCore } from './forge/ci-chat-gate';

/** The core main waited on for the add. */
export interface AttachmentTaker extends AttachmentCore {
  readonly client: Pick<CoreClient, 'takesCiAttachments' | 'addAttachment'>;
}

export interface AttachmentAddDeps<P extends { readonly authority: string }> {
  readonly selected: () => P | undefined;
  // a new chat on core in the add's project, selected
  readonly newChat: (core: AttachmentTaker) => Promise<void>;
  // the chat's core panel id once core registered it; failed when core restored it without registering it
  readonly restored: (panel: P) => Promise<{ readonly corePanelId: string | undefined; readonly failed: boolean } | undefined>;
  readonly whenReady: (panel: P) => Promise<boolean>;
  readonly refusal: (attachment: ChatAttachmentInput, core: AttachmentTaker) => string | undefined;
  readonly selectionMoved: () => string;
  readonly warn: (message: string) => void;
  readonly log: (line: string) => void;
  readonly focusChat: () => void;
}

/**
 * Adds the attachment to the selected chat, else to a new chat it opens on core; the composer then takes focus. A refusal
 * comes before the new chat opens, so it leaves none behind. notLoaded: the warning when the chat could not be loaded.
 */
export async function addAttachmentOnCore<P extends { readonly authority: string }>(deps: AttachmentAddDeps<P>, core: AttachmentTaker, attachment: ChatAttachmentInput, notLoaded: string, prompt?: string): Promise<void> {
  const refusal = deps.refusal(attachment, core);
  if (refusal !== undefined) {
    deps.warn(refusal);
    return;
  }
  if (!deps.selected()) await deps.newChat(core);
  const panel = deps.selected();
  // A chat still restoring is the chat the attachment goes to, once core registered it.
  const restored = panel ? await deps.restored(panel) : undefined;
  if (restored?.failed) {
    deps.warn(notLoaded);
    return;
  }
  const corePanelId = restored?.corePanelId;
  if (!panel || corePanelId === undefined || !(await deps.whenReady(panel)) || deps.selected() !== panel) {
    deps.log(`[${attachment.kind}] Add to Chat: the chat closed before it was ready`);
    return;
  }
  // the selection can move to another host's chat while the add waits on this core, which holds no such chat
  if (panel.authority !== core.authority) {
    deps.warn(deps.selectionMoved());
    return;
  }
  if (!(await core.client.addAttachment(corePanelId, attachment, prompt))) return;
  deps.focusChat();
}
