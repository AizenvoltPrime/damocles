import type { LocalizedText } from '@shared/localized-text';
import type { ChatAttachmentInfo, RestoredAttachmentRefusal } from '@shared/types/chat-attachment';
import { ciAttachmentName, shortHash } from '@/utils/chat-attachment-label';
import { terminalCommandOf } from '@/utils/terminal-attachment-label';

type Translate = (key: string, values?: Record<string, unknown>, plural?: number) => string;

/** A refused attachment's chip text: its name, and the qualifier after it (the MCP server, or what kind of thing it is). */
export function refusalLabel(attachment: ChatAttachmentInfo, t: Translate): { readonly name: string; readonly qualifier: string } {
  switch (attachment.kind) {
    case 'mcpResource': return { name: attachment.name, qualifier: attachment.server };
    case 'artifact': return { name: attachment.title, qualifier: t('restoreNotice.kind.artifact') };
    case 'ci': return { name: ciAttachmentName(attachment, t), qualifier: t(attachment.job !== undefined ? 'restoreNotice.kind.ciJob' : 'restoreNotice.kind.ciPipeline') };
    case 'commit': return { name: `${shortHash(attachment.hash)} ${attachment.subject}`, qualifier: t('restoreNotice.kind.commit') };
    case 'terminal': return { name: terminalCommandOf(attachment) ?? attachment.terminalTitle, qualifier: t('restoreNotice.kind.terminal') };
  }
}

/** The notice's heading and second line, counted from the chips left: MCP resources alone have their own wording. */
export function refusalHeading(refusals: readonly RestoredAttachmentRefusal[], t: Translate): { readonly heading: string; readonly detail: string } {
  const n = refusals.length;
  return refusals.every((refusal) => refusal.attachment.kind === 'mcpResource')
    ? { heading: t('restoreNotice.headingMcp', { n }, n), detail: t('restoreNotice.detailMcp') }
    : { heading: t('restoreNotice.heading', { n }, n), detail: t('restoreNotice.detail') };
}

/** What the composer's status region says of an update: the heading of a notice that appears, or core's reason for a refused Re-attach or Retry. */
export type RefusalNews = { readonly appeared: readonly RestoredAttachmentRefusal[] } | { readonly refused: LocalizedText };

/** The news in core's update from `before` to `after`; a chip that leaves is none, since focus moving on speaks for it. */
export function refusalNews(before: readonly RestoredAttachmentRefusal[], after: readonly RestoredAttachmentRefusal[]): RefusalNews | undefined {
  if (after.length === 0) return undefined;
  if (before.length === 0) return { appeared: after };
  const sameReason = (a: LocalizedText | undefined, b: LocalizedText | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);
  const refused = after.find((refusal) => refusal.failed && !before.some((earlier) => earlier.id === refusal.id && earlier.failed && sameReason(earlier.reason, refusal.reason)));
  return refused?.reason ? { refused: refused.reason } : undefined;
}

/** Where focus goes once chip `id`, at `index` before, has left: the chip now at its place, else the one before, else none. */
export function focusAfter(refusals: readonly RestoredAttachmentRefusal[], index: number): string | undefined {
  return refusals[Math.min(index, refusals.length - 1)]?.id;
}
