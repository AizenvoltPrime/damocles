// What a chat's composer can hold as a pending attachment: terminal output, a commit the Graph attached, CI or an artifact
// (desktop only), or an MCP resource the MCP panel attached (both hosts). All travel one path: core holds them, sends them as data blocks
// before the typed text, and the webview shows chips.
import type { CiState } from '../forge/ci';
import type { LocalizedText } from '../localized-text';
import type { TerminalAttachmentInfo, TerminalAttachmentInput } from './terminal-attachment';

/** A commit as core read it: bounded, its start kept, and every control or bidi character but tab escaped (visibleLines). */
export interface CommitAttachmentInput {
  readonly kind: 'commit';
  // full object name
  readonly hash: string;
  // git's %s, escaped (visibleText) and cut at MAX_COMMIT_LABEL_CHARS
  readonly subject: string;
  readonly author: string;
  // ms since the epoch
  readonly authorDate: number;
  // the header, the message, the stat and the patch against the first parent, or the empty tree for a root commit
  readonly text: string;
  // lines cut from the end; 0 when the text is whole
  readonly omittedLines: number;
  // omittedLines is a floor: git printed more than the reader counted
  readonly omittedAtLeast?: true;
}

export interface CommitAttachmentInfo {
  readonly id: string;
  readonly kind: 'commit';
  readonly hash: string;
  readonly subject: string;
  readonly author: string;
  readonly authorDate: number;
  readonly lineCount: number;
  readonly omittedLines: number;
  readonly omittedAtLeast?: true;
  // the first COMMIT_ATTACHMENT_PREVIEW_LINES lines, at most COMMIT_ATTACHMENT_PREVIEW_CHARS characters
  readonly preview: string;
}

/** An MCP resource by reference: core reads it when the message is sent, so its content never waits in the composer. */
export interface McpResourceAttachmentInput {
  readonly kind: 'mcpResource';
  // the server and URI exactly as the server listed them, which the deny rules match
  readonly server: string;
  readonly uri: string;
  // server text flattened to one line (oneLine) and cut at MAX_MCP_RESOURCE_LABEL_CHARS
  readonly name: string;
  readonly mimeType?: string;
  // the serving manager's identity at attach (`McpResourceServer.serverId`); the read at send refuses another server
  readonly serverId: string;
}

/** A resource attachment as its prompt block records it, which keeps no server identity. */
export type McpResourceReference = Omit<McpResourceAttachmentInput, 'serverId'>;

export interface McpResourceAttachmentInfo {
  readonly id: string;
  readonly kind: 'mcpResource';
  readonly server: string;
  readonly uri: string;
  readonly name: string;
  readonly mimeType?: string;
}

/**
 * An artifact by id, with the title core read at attach (desktop only). Core makes it itself, from an id the user named; at send
 * it reads the title, paths and saved state size again.
 */
export interface ArtifactAttachmentInput {
  readonly kind: 'artifact';
  readonly artifactId: string;
  readonly title: string;
  // the artifact's newest version at attach; absent before its first version and from a core that reads none
  readonly version?: number;
}

export interface ArtifactAttachmentInfo {
  readonly id: string;
  readonly kind: 'artifact';
  readonly artifactId: string;
  readonly title: string;
  readonly version?: number;
}

/**
 * A CI pipeline with its jobs' states, or one job with the end of its log (desktop only), as main read it from this computer's
 * core: every server text escaped (visibleText, line by line), the log's tail kept within MAX_CI_ATTACHMENT_LINES and _CHARS.
 * Core redacts secret shapes and its known tokens from it when it takes it (`redactAttachment`).
 */
export interface CiAttachmentInput {
  readonly kind: 'ci';
  readonly provider: 'github' | 'gitlab';
  // the server's host label, as the job list names it
  readonly serverName: string;
  // GitLab's pipeline number (iid); 0 for a GitHub commit's checks
  readonly pipelineNumber: number;
  // the job's name; absent for the whole pipeline
  readonly job?: string;
  readonly state: CiState;
  readonly ref?: string;
  readonly sha?: string;
  // the pipeline's or job's page, https on the server's web origin
  readonly url?: string;
  // a pipeline: one line per job, "<stage> / <job>: <state>"; a job: its log's last lines as plain text
  readonly text: string;
  // lines cut from the start; 0 when the text is whole
  readonly omittedLines: number;
  // omittedLines is a floor: the log main held was already cut
  readonly omittedAtLeast?: true;
}

/** The daemon feature whose core takes a CI attachment and whose app renders its info; neither side sends one to a peer without it. */
export const CI_ATTACHMENT_FEATURE = 'attachments.ci';

export interface CiAttachmentInfo {
  readonly id: string;
  readonly kind: 'ci';
  readonly provider: 'github' | 'gitlab';
  readonly serverName: string;
  readonly pipelineNumber: number;
  readonly job?: string;
  readonly state: CiState;
  readonly ref?: string;
  readonly lineCount: number;
  readonly omittedLines: number;
  readonly omittedAtLeast?: true;
  // the last CI_ATTACHMENT_PREVIEW_LINES lines, at most CI_ATTACHMENT_PREVIEW_CHARS characters
  readonly preview: string;
}

export type ChatAttachmentInput = TerminalAttachmentInput | CommitAttachmentInput | McpResourceAttachmentInput | ArtifactAttachmentInput | CiAttachmentInput;
export type ChatAttachmentInfo = TerminalAttachmentInfo | CommitAttachmentInfo | McpResourceAttachmentInfo | ArtifactAttachmentInfo | CiAttachmentInfo;

/**
 * An attachment core refused to re-add when a chat's draft was restored. Core holds its input until it is resolved:
 * re-attached, retried, removed, dismissed or sent.
 */
export interface RestoredAttachmentRefusal {
  readonly id: string;
  // what the chip shows; its id is `id`
  readonly attachment: ChatAttachmentInfo;
  // core's reason; absent for an MCP resource whose server restarted, which only needs re-attaching
  readonly reason?: LocalizedText;
  // reattach: Re-attach through attachMcpResource; retry: Retry once the composer has room; null: Remove only
  readonly retry: 'reattach' | 'retry' | null;
  // the last Re-attach or Retry was refused, and reason is core's refusal
  readonly failed?: true;
}

// Pending attachments one composer holds; a terminal, commit, CI or artifact add past it drops the oldest, while an MCP attach,
// a restore, a Retry or a Re-attach is refused.
export const MAX_PENDING_TERMINAL_ATTACHMENTS = 8;
// Refused inputs one composer keeps from restores, which a stored draft holds as many of; a restore keeps none past it.
export const MAX_RESTORED_REFUSALS: number = 4 * MAX_PENDING_TERMINAL_ATTACHMENTS;

export const MAX_MCP_RESOURCE_LABEL_CHARS = 200;

// The one bound on terminal text attached to a chat: the shell applies it before sending, main again on receipt, core after redaction.
export const MAX_TERMINAL_ATTACHMENT_LINES = 2000;
export const MAX_TERMINAL_ATTACHMENT_CHARS = 64_000;
// The terminal attachment's bounds; a commit keeps its start.
export const MAX_COMMIT_ATTACHMENT_LINES = 2000;
export const MAX_COMMIT_ATTACHMENT_CHARS = 64_000;
export const MAX_COMMIT_LABEL_CHARS = 200;
export const COMMIT_ATTACHMENT_PREVIEW_LINES = 40;
export const COMMIT_ATTACHMENT_PREVIEW_CHARS = 4000;
// The terminal attachment's bounds too; a job's log keeps its end.
export const MAX_CI_ATTACHMENT_LINES = 2000;
export const MAX_CI_ATTACHMENT_CHARS = 64_000;
export const MAX_CI_LABEL_CHARS = 200;
export const CI_ATTACHMENT_PREVIEW_LINES = 40;
export const CI_ATTACHMENT_PREVIEW_CHARS = 4000;
