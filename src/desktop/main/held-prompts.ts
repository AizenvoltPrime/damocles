// Rule 6: a chat holding its first prompt for its worktree keeps it in panels.json across a window close, a quit and a host
// reload, and puts it back in its composer on the next start, where its stored draft (chat-drafts.ts) keeps it from then on.
import type { UserContentBlock } from '../../shared/types/content';

export interface HeldPromptsDeps {
  // the loaded chats, each with its core panel id once core registered it
  readonly chats: () => ReadonlyArray<{ readonly panelId: string; readonly corePanelId: string | undefined }>;
  // the prompt core holds for the chat's worktree
  readonly held: (corePanelId: string) => readonly UserContentBlock[] | undefined;
  readonly store: { setHeldPrompt(panelId: string, heldPrompt: readonly UserContentBlock[] | undefined): void };
  // puts the prompt into the chat's stored draft and resolves whether that write landed; undefined, keeping nothing, when it does not fit
  readonly keepInDraft: (panelId: string, held: readonly UserContentBlock[]) => Promise<boolean> | undefined;
  // core puts the prompt in the chat's composer once its page listens
  readonly returnToComposer: (corePanelId: string, held: readonly UserContentBlock[]) => Promise<void>;
  readonly report: (label: string) => (err: unknown) => void;
}

export class HeldPrompts {
  private readonly deps: HeldPromptsDeps;
  // chats whose kept prompt is not back in their composer yet; core holds nothing for them meanwhile
  private readonly pending = new Set<string>();
  // by panel id: a kept prompt its draft could not hold, which goes back to the composer through core once the chat restored
  private readonly returning = new Map<string, readonly UserContentBlock[]>();

  constructor(deps: HeldPromptsDeps) {
    this.deps = deps;
  }

  /** Before the chats close: what core holds is kept, and a chat that holds nothing drops a kept prompt it already put back. */
  keep(): void {
    for (const chat of this.deps.chats()) {
      const held = chat.corePanelId === undefined ? undefined : this.deps.held(chat.corePanelId);
      if (held === undefined && this.pending.has(chat.panelId)) continue;
      this.deps.store.setHeldPrompt(chat.panelId, held);
    }
  }

  /**
   * A start puts the chat's kept prompt back, before its page reads its draft: into the draft, else, when the draft cannot hold it,
   * into the composer once the chat restored (chatRestored), where the page shows the draft too large to keep. Until then, and for
   * the run when the draft's write does not land, keep leaves it stored.
   */
  restore(panelId: string, held: readonly UserContentBlock[]): void {
    this.pending.add(panelId);
    const kept = this.deps.keepInDraft(panelId, held);
    if (kept) {
      kept.then((landed) => {
        if (landed) this.restored(panelId);
      }, this.deps.report('Keeping a held prompt in its draft'));
    } else this.returning.set(panelId, held);
  }

  /** The chat's kept prompt is not back in its composer yet, so nothing but panels.json holds it. */
  isRestoring(panelId: string): boolean {
    return this.pending.has(panelId);
  }

  /** Core restored the chat: a kept prompt its draft could not hold goes back to its composer. */
  chatRestored(panelId: string, corePanelId: string): void {
    const held = this.returning.get(panelId);
    if (!held) return;
    this.returning.delete(panelId);
    this.deps.returnToComposer(corePanelId, held).then(() => this.restored(panelId), this.deps.report('Putting a held prompt back in its composer'));
  }

  // The kept prompt is in the chat's draft or its composer, so the store forgets it.
  private restored(panelId: string): void {
    this.pending.delete(panelId);
    this.deps.store.setHeldPrompt(panelId, undefined);
  }
}
