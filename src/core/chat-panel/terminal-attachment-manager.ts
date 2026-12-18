import { randomUUID } from "crypto";
import { MAX_PENDING_TERMINAL_ATTACHMENTS, MAX_RESTORED_REFUSALS, type ArtifactAttachmentInput, type ChatAttachmentInfo, type ChatAttachmentInput, type RestoredAttachmentRefusal } from "@shared/types/chat-attachment";
import type { LocalizedText } from "@shared/localized-text";
import { l } from "../l10n";
import { attachmentInfo } from "../terminal-attachment";
import { redactAttachment } from "./attachment-redaction";

export { MAX_PENDING_TERMINAL_ATTACHMENTS };
// Characters of text (terminal output and commits) one composer's pending attachments hold in total; an add past it is refused.
// The text of attached MCP resources, read at send, counts against it then.
// It counts text before neutralization and without block framing or attributes, so a sent prompt carries somewhat more.
export const MAX_PENDING_TERMINAL_ATTACHMENT_CHARS = 128_000;

interface PendingAttachment {
  readonly id: string;
  readonly attachment: ChatAttachmentInput;
  readonly info: ChatAttachmentInfo;
}

export interface TakenAttachment {
  readonly attachment: ChatAttachmentInput;
  readonly info: ChatAttachmentInfo;
}

/** The text an attachment holds while pending; an MCP resource holds none until it is read at send, and an artifact none. */
export const heldChars = (attachment: ChatAttachmentInput): number => (attachment.kind === "mcpResource" || attachment.kind === "artifact" ? 0 : attachment.text.length);

/** Why an artifact's Attach added nothing, for the chat to show; undefined when it was added. */
export function artifactAttachNotice(outcome: "added" | "attached", title: string): LocalizedText | undefined {
  return outcome === "attached" ? l("{0} is already attached.", title) : undefined;
}

const pendingChars = (entries: readonly PendingAttachment[]): number => entries.reduce((total, entry) => total + heldChars(entry.attachment), 0);

/** An input a restore refused, with what the restore notice offers for it. */
interface Refusal extends PendingAttachment {
  readonly reason?: LocalizedText;
  readonly retry: RestoredAttachmentRefusal["retry"];
  readonly failed?: true;
}

/** One input a draft's restore hands back: re-added under both bounds, unless `refused` already says why it cannot be. */
export interface RestoringAttachment {
  readonly attachment: ChatAttachmentInput;
  readonly refused?: { readonly reason?: LocalizedText; readonly retry: RestoredAttachmentRefusal["retry"] };
}

/** Why an input past either bound was refused; removing an attachment can make room, so it can be retried. */
function capReason(chars: boolean): LocalizedText {
  return chars
    ? l("With this attachment the message would pass {0} characters of attached text. Remove an attachment first.", { number: MAX_PENDING_TERMINAL_ATTACHMENT_CHARS })
    : l("A message holds at most {0} attachments. Remove one to attach another.", MAX_PENDING_TERMINAL_ATTACHMENTS);
}

/**
 * A panel's pending attachments, terminal output, commits, MCP resources and artifacts: the host or the MCP panel adds them, the
 * composer removes them or sends them with a message. It also holds what a draft's restore refused, until each is resolved.
 */
export class TerminalAttachmentManager {
  private pending: PendingAttachment[] = [];
  private refusals: Refusal[] = [];
  // added: the change is an attachment the user just added, whose composer then takes focus
  private readonly onChange: (attachments: ChatAttachmentInfo[], added: boolean, refusals: RestoredAttachmentRefusal[]) => void;

  constructor(onChange: (attachments: ChatAttachmentInfo[], added: boolean, refusals: RestoredAttachmentRefusal[]) => void) {
    this.onChange = onChange;
  }

  /**
   * False, changing nothing, when the pending text would pass MAX_PENDING_TERMINAL_ATTACHMENT_CHARS. `focusComposer`: the
   * composer takes focus. Text is redacted here, so the chip and the prompt read the same text.
   */
  add(captured: ChatAttachmentInput, focusComposer = true): boolean {
    const id = randomUUID();
    const attachment = redactAttachment(captured);
    const next = [...this.pending, { id, attachment, info: attachmentInfo(id, attachment) }].slice(-MAX_PENDING_TERMINAL_ATTACHMENTS);
    if (pendingChars(next) > MAX_PENDING_TERMINAL_ATTACHMENT_CHARS) return false;
    this.pending = next;
    this.publish(focusComposer);
    return true;
  }

  /**
   * Adds an artifact unless one with its id is pending already. It holds no text, so the character bound never refuses it. An
   * attach from the chat's own view passes `focusComposer` false, since moving focus would close the picker or panel it came from.
   */
  addArtifact(attachment: ArtifactAttachmentInput, focusComposer: boolean): "added" | "attached" {
    if (this.holdsArtifact(attachment.artifactId)) return "attached";
    this.add(attachment, focusComposer);
    return "added";
  }

  remove(id: string): void {
    const next = this.pending.filter((entry) => entry.id !== id);
    if (next.length === this.pending.length) return;
    this.pending = next;
    this.publish();
  }

  /** Removes and returns the named pending attachments in the order they were added; an unknown id names nothing. */
  take(ids: readonly string[]): TakenAttachment[] {
    const wanted = new Set(ids);
    const taken = this.pending.filter((entry) => wanted.has(entry.id));
    if (taken.length === 0) return [];
    this.pending = this.pending.filter((entry) => !wanted.has(entry.id));
    this.publish();
    return taken.map(({ attachment, info }) => ({ attachment, info }));
  }

  /**
   * Puts back attachments a send took but never delivered, in their order and ahead of any added since. They fit both
   * bounds when taken, so past either bound the ones added since go, newest first. Returns how many went.
   */
  restore(taken: readonly TakenAttachment[]): number {
    if (taken.length === 0) return 0;
    const restored = taken.map(({ attachment, info }) => ({ id: info.id, attachment, info }));
    let added = this.pending;
    const fits = (): boolean =>
      restored.length + added.length <= MAX_PENDING_TERMINAL_ATTACHMENTS && pendingChars([...restored, ...added]) <= MAX_PENDING_TERMINAL_ATTACHMENT_CHARS;
    while (added.length > 0 && !fits()) added = added.slice(0, -1);
    const dropped = this.pending.length - added.length;
    this.pending = [...restored, ...added];
    this.publish();
    return dropped;
  }

  /**
   * A draft's attachments, in order, after the panel's own, or in their place when `replace`: each is re-added, redacted, while
   * both bounds hold, and refused past either, never dropping another; an artifact already pending is not added again. A refused
   * one stays listed with its reason until it is resolved, up to MAX_RESTORED_REFUSALS.
   */
  restoreDraft(entries: readonly RestoringAttachment[], replace = false): void {
    if (replace) {
      if (entries.length === 0 && this.pending.length === 0 && this.refusals.length === 0) return;
      this.pending = [];
      this.refusals = [];
    } else if (entries.length === 0) return;
    for (const { attachment: captured, refused } of entries) {
      if (!refused && captured.kind === "artifact" && this.holdsArtifact(captured.artifactId)) continue;
      const id = randomUUID();
      const attachment = redactAttachment(captured);
      const entry = { id, attachment, info: attachmentInfo(id, attachment) };
      const cap = refused ? undefined : this.capRefusal(entry);
      if (refused) this.refusals.push({ ...entry, ...(refused.reason ? { reason: refused.reason } : {}), retry: refused.retry });
      else if (cap) this.refusals.push({ ...entry, reason: cap, retry: "retry" });
      else this.pending.push(entry);
    }
    this.refusals = this.refusals.slice(0, MAX_RESTORED_REFUSALS);
    this.publish();
  }

  /** Re-adds a cap refusal once both bounds hold; else it stays, failed with the reason. An id no Retry is offered for changes nothing. */
  retryRefused(id: string): void {
    const refusal = this.refusals.find((entry) => entry.id === id);
    if (!refusal || refusal.retry !== "retry") return;
    const entry = { id: refusal.id, attachment: refusal.attachment, info: refusal.info };
    const cap = this.capRefusal(entry);
    this.refusals = cap
      ? this.refusals.map((other) => (other === refusal ? { ...refusal, reason: cap, failed: true as const } : other))
      : this.refusals.filter((other) => other !== refusal);
    if (!cap) this.pending.push(entry);
    this.publish();
  }

  removeRefused(id: string): void {
    const next = this.refusals.filter((entry) => entry.id !== id);
    if (next.length === this.refusals.length) return;
    this.refusals = next;
    this.publish();
  }

  /** Dismiss, or a send: every refusal left leaves the draft. */
  dropRefused(): void {
    if (this.refusals.length === 0) return;
    this.refusals = [];
    this.publish();
  }

  /**
   * The resource picker's attach, which takes a refusal the restore notice lists for the resource with it, in one change. The page
   * that attached moves focus itself, so core asks for none.
   */
  addReattached(attachment: Extract<ChatAttachmentInput, { kind: "mcpResource" }>): void {
    this.refusals = this.refusals.filter((entry) => !reattaches(entry, attachment.server, attachment.uri));
    this.add(attachment, false);
  }

  /** A refused attach of a resource the restore notice lists: its chip stays, failed, with core's reason. */
  refuseReattach(server: string, uri: string, reason: LocalizedText): void {
    if (!this.refusals.some((entry) => reattaches(entry, server, uri))) return;
    this.refusals = this.refusals.map((entry) => (reattaches(entry, server, uri) ? { ...entry, reason, failed: true as const } : entry));
    this.publish();
  }

  /** What a stored draft keeps: the pending inputs and the refused ones, each in order. */
  heldInputs(): { readonly pending: ChatAttachmentInput[]; readonly refused: ChatAttachmentInput[] } {
    return { pending: this.pending.map((entry) => entry.attachment), refused: this.refusals.map((entry) => entry.attachment) };
  }

  displayInfo(): ChatAttachmentInfo[] {
    return this.pending.map((entry) => entry.info);
  }

  refusalInfo(): RestoredAttachmentRefusal[] {
    return this.refusals.map(({ id, info, reason, retry, failed }) => ({ id, attachment: info, ...(reason ? { reason } : {}), retry, ...(failed ? { failed } : {}) }));
  }

  private holdsArtifact(artifactId: string): boolean {
    return this.pending.some((entry) => entry.attachment.kind === "artifact" && entry.attachment.artifactId === artifactId);
  }

  private capRefusal(entry: PendingAttachment): LocalizedText | undefined {
    if (this.pending.length >= MAX_PENDING_TERMINAL_ATTACHMENTS) return capReason(false);
    return pendingChars([...this.pending, entry]) > MAX_PENDING_TERMINAL_ATTACHMENT_CHARS ? capReason(true) : undefined;
  }

  private publish(added = false): void {
    this.onChange(this.displayInfo(), added, this.refusalInfo());
  }
}

const reattaches = (entry: Refusal, server: string, uri: string): boolean =>
  entry.retry === "reattach" && entry.attachment.kind === "mcpResource" && entry.attachment.server === server && entry.attachment.uri === uri;
