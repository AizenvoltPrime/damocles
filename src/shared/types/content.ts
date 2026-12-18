import type { AgentUsageTotals } from '../usage-accounting';
import type { CONTROL_FILE_BLOCK_DETAIL_KEY, HOOK_INPUT_DETAIL_KEY, ToolAbandonReason } from './session';
import type { LocalizedText } from '../localized-text';
import type { ControlFileBlock } from './permissions';
import type { ArtifactToolMeta } from './artifacts';

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** Largest base64 payload one image may carry; the webview compresses an attachment until it fits. */
export const MAX_IMAGE_BASE64_LENGTH = 3_932_160;

export const MAX_IMAGES_PER_MESSAGE = 10;

/** Longest file name a composer image's draft keeps, in UTF-16 units: display text only, never a path. */
export const MAX_IMAGE_FILE_NAME_CHARS = 255;

export function isImageMediaType(value: unknown): value is ImageMediaType {
  return (IMAGE_MEDIA_TYPES as readonly unknown[]).includes(value);
}

export interface ImageBlock {
  type: "image";
  source: {
    type: "base64";
    media_type: ImageMediaType;
    data: string;
  };
}

/** A shape check only, so it also validates persisted entries; size limits belong to the caller. */
export function isImageBlock(block: unknown): block is ImageBlock {
  if (typeof block !== 'object' || block === null) return false;
  const b = block as { type?: unknown; source?: unknown };
  if (b.type !== 'image') return false;
  if (typeof b.source !== 'object' || b.source === null) return false;
  const src = b.source as { type?: unknown; media_type?: unknown; data?: unknown };
  return (
    src.type === 'base64' &&
    isImageMediaType(src.media_type) &&
    typeof src.data === 'string' &&
    src.data.length > 0
  );
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ThinkingBlock | ImageBlock;

/** Where a user image came from: `designPreview` is the design preview's Screenshot, never saved as a design reference (PD-40). */
export type UserImageOrigin = 'designPreview';

export interface UserImageBlock extends ImageBlock {
  origin?: UserImageOrigin;
}

export type UserContentBlock = TextBlock | UserImageBlock;

export type HistoryAgentContentBlock =
  | { type: 'thinking'; thinking: string }
  | { type: 'text'; text: string }
  | ImageBlock
  // `abandoned`: its model call failed or was aborted, or an abort skipped it in its batch, so pi never ran it.
  // `live`: a running run still owns its outcome, which the live snapshot and events after the replay set.
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; result?: string; isError?: boolean; imageCount?: number; metadata?: Record<string, unknown>; durationMs?: number; abandoned?: ToolAbandonReason; live?: true };

export interface HistoryAgentMessage {
  /** `error` carries a failed model call's error as one text block, in English, and as `error`, which the view renders. */
  role: 'user' | 'assistant' | 'error';
  contentBlocks: HistoryAgentContentBlock[];
  error?: LocalizedText;
}

export interface HistoryToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  /** Success results only; the images load on demand. */
  imageCount?: number;
  feedback?: string;
  /** The call never ran: a Stop cut it short before pi executed it, whatever result pi wrote while stopping, or its model call failed or was aborted, or an abort skipped it in its batch. */
  abandoned?: ToolAbandonReason;
  /** pi's measured `execute()` time; absent for a call that never ran and for sessions recorded before pi 1.1.0. */
  durationMs?: number;
  /** A joining view's replay only: the live run still owns the call, so its card is pending until the live messages settle it. */
  live?: true;
  agentToolCalls?: HistoryToolCall[];
  agentModel?: string;
  agentTemplatePath?: string;
  sdkAgentId?: string;
  agentMessages?: HistoryAgentMessage[];
  agentStartTimestamp?: number;
  agentEndTimestamp?: number;
  agentToolCount?: number;
  /** Subagent terminal status from `resolveAgentStatus`, or `interrupted` when none was recorded. */
  agentStatus?: string;
  /** Why a `stopped` subagent stopped (`AgentStopReason`), when its status recorded one. */
  agentStopReason?: string;
  /** Subagent final result text (raw result + status note) — the authoritative resumed-card content. */
  agentResultText?: string;
  /** The subagent's launch from its file. A resume call's own arguments carry none of it. */
  agentLaunch?: { agentType: string; description: string; prompt: string; background: boolean };
  /** Set on a resume call's card: the id of the agent it continued. */
  agentResumedFrom?: string;
  /** The usage of this invocation's own run, summed from the agent file's segment. */
  agentUsage?: AgentUsageTotals;
  /** Whether the agent's model bills real dollars; unset when its launch record predates the flag. */
  agentDollarBilled?: boolean;
  /** That charge is priced at the provider's own token rates (`CostBilling.estimatedCharge`). */
  agentEstimatedCharge?: true;
  /** The effort this invocation's own run ran at, from its segment record, else its launch record. */
  agentEffort?: import('../effort-badge').EffortBadgeLevel;
  metadata?: ToolResultMetadata;
}

/** A tool result's `details`, as `toolMetadata` and a replayed call carry them; the LocalizedText fields a tool puts there are named, so each page's bridge parses them. */
export type ToolResultMetadata = Record<string, unknown> & {
  /** DesignParity's refusal (D97). */
  refusal?: LocalizedText;
  /** DesignCheck's and FinishDesign's summary when the width checks did not run (D86). */
  widthChecks?: { skipped: LocalizedText };
  /** Why the gate refused the call on a control file. */
  [CONTROL_FILE_BLOCK_DETAIL_KEY]?: ControlFileBlock;
  /** The input the call ran with, when a PreToolUse hook rewrote the model's. */
  [HOOK_INPUT_DETAIL_KEY]?: Record<string, unknown>;
  /** A Write or Edit of an artifact file: the card the artifact's write shows. */
  artifact?: ArtifactToolMeta;
};

export interface HistoryMessage {
  type: "user" | "assistant" | "error";
  content: string;
  contentBlocks?: ContentBlock[];
  thinking?: string;
  tools?: HistoryToolCall[];
  sdkMessageId?: string;
  isInjected?: boolean;
  /** Source JSONL entry timestamp (ms) — used to interleave system notices during replay. */
  timestamp?: number;
}

export interface FileEditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface FileWriteInput {
  file_path: string;
  content: string;
}
