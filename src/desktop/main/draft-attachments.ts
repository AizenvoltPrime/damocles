import { CI_ATTACHMENT_FEATURE, type ChatAttachmentInput } from '../../shared/types/chat-attachment';
import { DRAFTS_FEATURE, type ChatDrafts, type DraftPanel, type HeldAttachments } from './chat-drafts';

/** What the hand-back asks of the chat's core (CoreClient). */
export interface DraftAttachmentsCore {
  readonly servesDrafts: boolean;
  readonly takesCiAttachments: boolean;
  chatOfView(viewId: string): { readonly panelId: string } | undefined;
  chatAttachments(panelId: string): HeldAttachments | undefined;
  restoreAttachments(panelId: string, pending: readonly ChatAttachmentInput[], refused: readonly ChatAttachmentInput[], replace?: boolean): Promise<void>;
}

export interface DraftView extends DraftPanel {
  readonly isDisposed: boolean;
}

export interface DraftAttachmentsDeps {
  readonly drafts: Pick<ChatDrafts, 'attachments' | 'holdAttachments' | 'storedAttachments' | 'resumedAttachments' | 'owedAttachments' | 'releaseAttachments' | 'dropAttachments'>;
  readonly log: (line: string) => void;
}

interface Attachments {
  readonly pending: readonly ChatAttachmentInput[];
  readonly refused: readonly ChatAttachmentInput[];
}

/**
 * Core holds a chat's pending and refused attachments per panel, and the stored draft keeps a copy of them. Whenever a core
 * panel starts on a conversation it does not hold the attachments of (a fresh panel's restore, a resume), the conversation's
 * stored set goes back to core, which re-adds it under its cap and redaction and lists what it refuses. Until core has it,
 * the set core publishes does not replace the stored one: a hand-back that fails is owed, and tried again at the chat's next
 * publish or bind.
 */
export class DraftAttachments {
  private readonly deps: DraftAttachmentsDeps;

  constructor(deps: DraftAttachmentsDeps) {
    this.deps = deps;
  }

  /** A fresh core panel of the view opens `chatKey`, main's own record of the chat, never its page's. */
  open(client: DraftAttachmentsCore, view: DraftView, chatKey: string, open: () => Promise<void>): Promise<void> {
    return this.holding(client, view, async () => {
      await open();
      return this.handBack(client, view, chatKey, this.deps.drafts.storedAttachments(view.authority, chatKey), false);
    });
  }

  /** The view's core panel resumed `chatKey`: its composer's set takes the place of the one core kept from the conversation before. */
  resumed(client: DraftAttachmentsCore, view: DraftView, chatKey: string): Promise<void> {
    return this.holding(client, view, () => this.handBack(client, view, chatKey, this.deps.drafts.resumedAttachments(view), true));
  }

  /** Core published the chat's attachments, or bound it: copied into its draft, or, while a hand-back is owed, handed back again. */
  copy(client: DraftAttachmentsCore, view: DraftView): Promise<void> {
    const { drafts } = this.deps;
    const owed = drafts.owedAttachments(view.panelId);
    if (owed === undefined) {
      const held = this.held(client, view);
      if (held) drafts.attachments(view, held);
      return Promise.resolve();
    }
    return this.holding(client, view, () => this.handBack(client, view, owed, drafts.storedAttachments(view.authority, owed), false));
  }

  // Core's publishes wait until the hand-back settled, then the set core holds, which has the attachments when it took them, is the draft's.
  private async holding(client: DraftAttachmentsCore, view: DraftView, handBack: () => Promise<boolean>): Promise<void> {
    this.deps.drafts.holdAttachments(view);
    let handed = false;
    try {
      handed = await handBack();
    } finally {
      this.deps.drafts.releaseAttachments(view, this.held(client, view), handed);
    }
  }

  private held(client: DraftAttachmentsCore, view: DraftView): HeldAttachments | undefined {
    const entry = client.chatOfView(view.panelId);
    return entry ? client.chatAttachments(entry.panelId) : undefined;
  }

  // false when core did not take them
  private async handBack(client: DraftAttachmentsCore, view: DraftView, chatKey: string, { pending, refused }: Attachments, replace: boolean): Promise<boolean> {
    const { drafts, log } = this.deps;
    const corePanelId = client.chatOfView(view.panelId)?.panelId;
    if (corePanelId === undefined || view.isDisposed) return true;
    const held = client.chatAttachments(corePanelId);
    const coreHolds = (held?.pending.length ?? 0) + (held?.refused?.length ?? 0) > 0;
    if (pending.length + refused.length === 0 && !(replace && coreHolds)) return true;
    if (!client.servesDrafts) {
      log(`[drafts] ${view.authority} does not serve ${DRAFTS_FEATURE}, so chat ${view.panelId} drops ${pending.length + refused.length} stored attachments`);
      drafts.dropAttachments(view.authority, chatKey);
      return true;
    }
    const takes = (input: ChatAttachmentInput): boolean => input.kind !== 'ci' || client.takesCiAttachments;
    const dropped = [...pending, ...refused].filter((input) => !takes(input)).length;
    if (dropped > 0) log(`[drafts] ${view.authority} does not serve ${CI_ATTACHMENT_FEATURE}, so chat ${view.panelId} drops ${dropped} stored CI attachments`);
    try {
      await client.restoreAttachments(corePanelId, pending.filter(takes), refused.filter(takes), replace);
      return true;
    } catch (err) {
      log(`[drafts] handing the attachments of chat ${view.panelId} back to its core failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
