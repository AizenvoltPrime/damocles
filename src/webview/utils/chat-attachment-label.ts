import type { ChatAttachmentInfo, CiAttachmentInfo, CommitAttachmentInfo, McpResourceAttachmentInfo } from "@shared/types/chat-attachment";
import { terminalAttachmentLabel } from "./terminal-attachment-label";

type Translate = (key: string, values?: Record<string, unknown>) => string;

// git's short hash length, as the Graph shows it.
const SHORT_HASH = 7;

export const shortHash = (hash: string): string => hash.slice(0, SHORT_HASH);

/** A commit chip's whole label, "Commit 1a2b3c4 · Subject", as screen readers and the chip's title read it. */
export function commitAttachmentLabel(attachment: CommitAttachmentInfo, t: Translate): string {
  return t("commitAttachment.label", { hash: shortHash(attachment.hash), subject: attachment.subject });
}

/** An MCP resource chip's whole label, "Name · server". */
export function mcpResourceAttachmentLabel(attachment: McpResourceAttachmentInfo, t: Translate): string {
  return t("mcp.resourceChip.label", { name: attachment.name, serverName: attachment.server });
}

/** A CI chip's name: the job's, else the pipeline's ("Pipeline #42", or GitHub's "Checks"). */
export function ciAttachmentName(attachment: CiAttachmentInfo, t: Translate): string {
  if (attachment.job !== undefined) return attachment.job;
  return attachment.pipelineNumber > 0 ? t("ciAttachment.pipeline", { n: attachment.pipelineNumber }) : t("ciAttachment.checks");
}

// A state a newer core names that this webview has no word for shows as the server's own word.
export function ciAttachmentState(attachment: CiAttachmentInfo, t: Translate, te: (key: string) => boolean): string {
  const key = `ciAttachment.state.${attachment.state}`;
  return te(key) ? t(key) : attachment.state;
}

/** A CI chip's whole label, "Pipeline #42 · failed", as screen readers and the chip's title read it. */
export function ciAttachmentLabel(attachment: CiAttachmentInfo, t: Translate, te: (key: string) => boolean): string {
  return t("ciAttachment.label", { name: ciAttachmentName(attachment, t), state: ciAttachmentState(attachment, t, te) });
}

export function chatAttachmentLabel(attachment: ChatAttachmentInfo, t: Translate, te: (key: string) => boolean): string {
  if (attachment.kind === "mcpResource") return mcpResourceAttachmentLabel(attachment, t);
  if (attachment.kind === "artifact") return attachment.title;
  if (attachment.kind === "ci") return ciAttachmentLabel(attachment, t, te);
  return attachment.kind === "commit" ? commitAttachmentLabel(attachment, t) : terminalAttachmentLabel(attachment, t);
}
