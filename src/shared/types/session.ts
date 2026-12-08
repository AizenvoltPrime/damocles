import type { ContentBlock, UserContentBlock } from './content';
import type { AgentUsageTotals } from '../usage-accounting';
import type { EffortBadgeLevel } from '../effort-badge';
import type { ChatAttachmentInfo } from './chat-attachment';
import type { AuthFailure, ChatPlace } from './messages';
import type { LocalizedText } from '../localized-text';
import type { DesignDecisionView, DesignReferenceNote } from './design';
import type { DesignMarkupNote } from '../design-markup';
import type { ArtifactCheckNote } from '../artifact-check';
import type { ArtifactAccessNote } from './artifacts';

// A chat's state as the sidebar, the chat header and their theme hooks show it; waiting = the chat needs the user (requires_action)
export type ChatStatus = 'running' | 'waiting' | 'idle';

export interface SystemInitData {
  model: string;
  tools: string[];
  mcpServers: { name: string; status: string }[];
  permissionMode: string;
  slashCommands: string[];
  cwd: string;
  outputStyle?: string;
}

export interface QueuedMessage {
  id: string;
  content: string | UserContentBlock[];
  timestamp: number;
}

export interface IdeContextDisplayInfo {
  type: "selection" | "opened_file";
  filePath: string;
  fileName: string;
  lineCount?: number;
}

/** What started a compaction. The webview branches its trigger hint on all three. */
export type CompactionTrigger = "manual" | "threshold" | "overflow";

export interface CompactMarker {
  id: string;
  timestamp: number;
  trigger: CompactionTrigger;
  preTokens: number;
  postTokens?: number;
  summary?: string;
  messageCutoffTimestamp?: number;
  entryId?: string;
  billedTokens?: number;
  billedCost?: number;
}

export interface CacheMissNotice {
  id: string;
  missedTokens: number;
  missedCost: number;
  idleMs: number;
  modelChanged: boolean;
  timestamp: number;
}

export interface CacheWarmingNotice {
  id: string;
  /** USD */
  cost: number;
  /** pi's qualifier for the warm, such as "extension override" */
  note?: LocalizedText;
  timestamp: number;
  /** The transcript message it follows, null before the first; a replayed assistant message is stamped when replayed, so time cannot place it. */
  afterMessageId: string | null;
}

export interface CompactionAbortedNotice {
  id: string;
  trigger: CompactionTrigger;
  willRetry: boolean;
  errorMessage?: string;
  timestamp: number;
}

/** One reason the provider gave for dropping reasoning, and how many of the notice's blocks it dropped. */
export interface ThinkingDroppedReason {
  text: LocalizedText;
  count: number;
}

/** A provider that reports the reasoning it withheld from a request. */
export type ReasoningDropProvider = 'anthropic' | 'openai';

export interface ThinkingDroppedNotice {
  id: string;
  provider: ReasoningDropProvider;
  count: number;
  // each distinct reason once, in the order the provider first gave it
  reasons: ThinkingDroppedReason[];
  timestamp: number;
}

export interface ContextUsageData {
  model: string;
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens: number;
  percentage: number;
  categories: { name: string; tokens: number; color: string; isDeferred?: boolean }[];
  memoryFiles: { path: string; type: string; tokens: number }[];
  mcpTools: { name: string; serverName: string; tokens: number; isLoaded?: boolean }[];
  agents: { agentType: string; source: string; tokens: number; filePath?: string }[];
  deferredBuiltinTools?: { name: string; tokens: number; isLoaded: boolean }[];
  systemTools?: { name: string; tokens: number }[];
  systemPromptSections?: { name: string; tokens: number }[];
  skills?: { totalSkills: number; includedSkills: number; tokens: number; skillFrontmatter: { name: string; source: string; tokens: number; filePath?: string }[] };
  slashCommands?: { totalCommands: number; includedCommands: number; tokens: number; commands?: { name: string; source: string; filePath: string; tokens: number }[] };
  autoCompactThreshold?: number;
  isAutoCompactEnabled?: boolean;
  messageBreakdown?: {
    toolCallTokens: number; toolResultTokens: number; attachmentTokens: number;
    assistantMessageTokens: number; userMessageTokens: number;
    toolCallsByType: { name: string; callTokens: number; resultTokens: number }[];
    attachmentsByType: { name: string; tokens: number }[];
  };
  apiUsage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number } | null;
}

export interface RewindHistoryItem {
  /** Discriminates a normal turn anchor (`prompt`, default) from a compaction-point anchor. A
   *  compaction item branches the tree at the compaction entry's parent (conversation-only, no file
   *  restore); `messageId` carries the pi compaction entry id, `content` the summary. */
  kind?: "prompt" | "compaction";
  messageId: string;
  content: string;
  timestamp: number;
  filesAffected: number;
  files?: Array<{ path: string; displayName: string }>;
  linesChanged?: { added: number; removed: number };
  /** Files this checkpoint left out; a rewind to it never modifies, deletes or restores them. */
  skipped?: SkippedSummary;
  /** Set when the turn's files cannot be restored: it has no usable baseline, or the chat takes no file checkpoints (`CheckpointsOffReason`). */
  notRewindable?: { reason: NotRewindableReason | CheckpointsOffReason; params: NotRewindableParams };
  /** A hand-off (D61) came after this turn: its files are in the other folder, so a rewind restores the conversation only. */
  crossesHandOff?: boolean;
  /** Design chat only: the decisions on the branch recorded at or after this turn's user entry, which a conversation rewind removes. */
  designDecisionsAfter?: DesignDecisionView[];
}

/** `unreadable`: a file that could not be read or checked for another name, a name that is not valid text, a folder that could not be listed. */
export type SkipReason = "size" | "category" | "lfs" | "unreadable";

/**
 * One row of a checkpoint's full skipped list. `path` is relative to the conversation's folder,
 * `/`-separated; a directory skipped as a whole ends in `/` and has `bytes: null`, as has a file
 * whose size was not read.
 */
export interface SkippedFile {
  path: string;
  bytes: number | null;
  reason: SkipReason;
}

export interface SkippedTally {
  count: number;
  bytes: number;
}

/** What one category or LFS exclude pattern matched; directories count 1 and 0 bytes. */
export interface SkippedPattern {
  pattern: string;
  reason: "category" | "lfs";
  count: number;
  bytes: number;
}

/**
 * What a snapshot left out. `manifest` is the object id of the full list in the folder repo (read with
 * `requestSkippedFiles`), null when nothing was skipped. `patterns` counts what the folder's exclude
 * rules matched; `byReason` and the manifest count every skip.
 */
export interface SkippedSummary {
  totalCount: number;
  totalBytes: number;
  byReason: { size?: SkippedTally; category?: SkippedTally; lfs?: SkippedTally; unreadable?: SkippedTally };
  patterns: SkippedPattern[];
  manifest: string | null;
}

export type NotRewindableReason = "baseline-timeout" | "baseline-failed";
/**
 * Why a chat takes no file checkpoints: it has no project folder, its project folder is the home folder, holds it or is a
 * filesystem root, or its project folder lies in a folder where Damocles keeps its own state.
 */
export type CheckpointsOffReason = "no-project" | "home-folder" | "state-folder";

/** Rendered by the webview in the user's language; `error` is raw git text. */
export interface NotRewindableParams {
  tool?: string;
  waitSeconds?: number;
  error?: string;
}

/** What a pre-rewind snapshot was taken before: a rewind to a turn, or an undo of another snapshot. */
export type PreRewindTarget = { kind: "turn"; userEntryId: string } | { kind: "undo"; preRewindId: string };

/** A pre-rewind snapshot the rewind view offers as "Undo rewind"; the file fields are the live diff an undo applies. */
export interface RestorePoint {
  id: string;
  createdAt: number;
  target: PreRewindTarget;
  skipped: SkippedSummary;
  filesAffected: number;
  files?: Array<{ path: string; displayName: string }>;
  linesChanged?: { added: number; removed: number };
}

/** Whose full skipped list `requestSkippedFiles` reads: a turn's checkpoint or a restore point. */
export type SkippedFilesTarget = { kind: "turn"; userEntryId: string } | { kind: "restore-point"; id: string };

export type RewindOption =
  | 'fork-conversation'
  | 'code-only'
  | 'fork-and-rewind-code'
  | 'cancel';

/** Arguments passed when spawning a forked panel from a rewind action */
export interface ForkSpawnArgs {
  sourceSdkSessionId: string;
  /** Parent UUID of the user message — used as the SDK `resumeSessionAt` anchor. May be null when forking from the very first message. */
  forkAtUuid: string | null;
  /** UUID of the user message that was rewound TO — used to slice the source-session history (always present in displayable entries). */
  userMessageId: string;
  promptContent?: string;
  sourcePanelId: string;
  /** pi path: header id of the already-truncated branched session file the forked panel resumes (US-013c). */
  piBranchedSessionId?: string;
}

/** Per-panel fork lineage carried by the forked panel until its first SDK call */
export interface ForkContext {
  sourceSdkSessionId: string;
  forkAtUuid: string | null;
  consumed: boolean;
  /** pi path: header id of the branched session file the forked panel resumes on start (US-013c). */
  piBranchedSessionId?: string;
}

export interface AssistantMessage {
  type: "assistant";
  message: {
    id: string;
    role: "assistant";
    content: ContentBlock[];
    model: string;
    stop_reason: string | null;
    /** The level pi ran this reply at, published only for a reasoning model. */
    effort?: EffortBadgeLevel;
  };
  session_id: string;
}

export interface PartialMessage {
  type: "partial";
  content: ContentBlock[];
  session_id: string;
  messageId: string | null;
  streamingThinking?: string;
  streamingText?: string;
  isThinking?: boolean;
  thinkingDuration?: number;
}

export interface RefusalStopDetails {
  category: 'cyber' | 'bio' | null;
  explanation: string | null;
  type: 'refusal';
}

export interface ResultMessage {
  type: "result";
  session_id: string;
  is_done: boolean;
  stop_reason?: string | null;
  stop_details?: RefusalStopDetails | null;
}

export interface ChatMessage {
  id: string;
  sdkMessageId?: string;
  correlationId?: string;
  role: "user" | "assistant" | "error" | "refusal";
  content: string;
  /** An error row's text core sent, which the view renders where it shows the row; `content` is then empty. */
  error?: LocalizedText;
  refusalExplanation?: string | null;
  refusalCategory?: 'cyber' | 'bio' | null;
  /** On a replayed error: the credential refusal the live view showed as that account's card. */
  authFailure?: AuthFailure;
  contentBlocks?: ContentBlock[];
  /** A user message's attachments (terminal output, commits, MCP resources), shown as chips. */
  terminalAttachments?: ChatAttachmentInfo[];
  /** A user message that is a preview's markup (PD-12), shown as its card; its files are feedback/<feedbackId>.png and .json. */
  designMarkup?: DesignMarkupNote;
  /** A user message's images core saved as the design's references (PD-40). */
  designReferences?: DesignReferenceNote[];
  /** An end-of-turn check's notice row (`artifactCheck` message), rendered from this data alone; its `content` is empty. */
  artifactCheck?: ArtifactCheckNote;
  /** An artifact access answer's note row (`artifactAccess` message), rendered from this data alone; its `content` is empty. */
  artifactAccess?: ArtifactAccessNote;
  toolCalls?: ToolCall[];
  timestamp: number;
  isPartial?: boolean;
  isThinkingPhase?: boolean;
  isReplay?: boolean;
  checkpointId?: string;
  thinking?: string;
  thinkingDuration?: number;
  /** An assistant reply's effort; which rows show it is derived at render time (`useVirtualizedMessages.ts`). */
  effort?: EffortBadgeLevel;
  parentToolUseId?: string | null;
  isQueued?: boolean;
  isInjected?: boolean;
  /** An injected row echoing a slash command that commits no user entry, so it is not a mid-stream delivery. */
  isCommandEcho?: boolean;
  isCombinedQueue?: boolean;
  isBackgroundResult?: boolean;
  backgroundTaskLabel?: string;
  thinkingContent?: string;
  /** The prompt index the extension stamped (`session-store/prompt-index.ts`); never re-derive it in the webview. A row `USER_PROMPT_FILTER` rejects names no prompt of its own: an injected echo carries the latest prompt's index, and a replayed mid-run delivery or steer chip carries none. */
  promptIndex?: number;
  /** Present on amber "You steered <agent>" chips produced by /steer. Chips carry isInjected:true so they stay excluded from prompt counting. */
  steerTarget?: { agentId: string; agentType?: string; description?: string };
}

/**
 * Marks a tool result stopped mid-run. Set on the result's `details`, which is persisted and re-read on
 * reload, so a reloaded transcript still shows the cancelled state instead of a success or a failure.
 * The extension is the only writer: the shell cancel wrapper, and `stopped-tool-result.ts` for an error
 * result that ended while its run was aborted.
 */
export const CANCELLED_TOOL_DETAIL_KEY = "damoclesCancelled";

/**
 * The note the user sent with that cancel, on the same `details`, which pi never sends to the model.
 * It is how a run the note itself starts is told apart from a prompt (`session-store/prompt-index.ts`).
 */
export const CANCEL_NOTE_DETAIL_KEY = "damoclesCancelNote";

/** A `ControlFileBlock` (types/permissions.ts) on a blocked call's result metadata, which the tool card shows as its reason line. */
export const CONTROL_FILE_BLOCK_DETAIL_KEY = "damoclesControlFileBlock";

/**
 * The input a call ran with after a PreToolUse hook rewrote it, in the card's shape (`normalizeToolInput`), on its result
 * metadata. The call's own arguments stay the model's, so the card shows both.
 */
export const HOOK_INPUT_DETAIL_KEY = "damoclesHookInput";

/**
 * An `ExitPlanMode` call's plan version: its ordinal among the `ExitPlanMode` calls on its branch, stamped by
 * core on the result's `details` and on the plan approval request. A call recorded without one has no version.
 */
export const PLAN_VERSION_DETAIL_KEY = "planVersion";

/** Why a call never ran to an outcome: its turn was stopped, or the model call that named it failed. */
export type ToolAbandonReason = "stopped" | "failed";

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /**
   * `unrecorded` is terminal: the call ran and no outcome survived, so nothing may render it as live.
   * `cancelled` is derived in the webview from `metadata[CANCELLED_TOOL_DETAIL_KEY]`, never sent as a status.
   * `blocked` is derived in the webview from a POLICY_BLOCK_MARKER result, never sent as a status.
   */
  status: "pending" | "running" | "awaiting_approval" | "approved" | "denied" | "blocked" | "completed" | "failed" | "abandoned" | "cancelled" | "unrecorded";
  result?: string;
  isError?: boolean;
  errorMessage?: string;
  metadata?: Record<string, unknown>;
  feedback?: string;
  elapsedTimeSeconds?: number;
  summary?: string;
  durationMs?: number;
  /** Live shell output while a Bash/PowerShell call runs. Cleared at terminal status. */
  liveOutput?: string;
  /** Whether pi's accumulator dropped earlier output from the snapshot above. */
  liveOutputTruncated?: boolean;
  /** Optimistic webview-owned flag, cleared at terminal status alongside liveOutput. */
  cancelRequested?: boolean;
  /** Success results only; the images load on demand. */
  imageCount?: number;
  /** Set with status `abandoned`. */
  abandonReason?: ToolAbandonReason;
}

/** Where a tool call's result is stored. */
export type ToolResultOwner =
  | { kind: "session" }
  | { kind: "subagent"; agentId: string }
  | { kind: "team"; teamId: string; agentId: string };

/** Cumulative usage of the conversation's own entries, plus the context meter's last-request snapshot. */
export interface SessionStats extends AgentUsageTotals {
  numTurns: number;
  /** Snapshot of the last request, for the context meter only. Never a billing figure. */
  contextInputTokens: number;
  contextCacheReadTokens: number;
  contextCacheWriteTokens: number;
  contextWindowSize: number;
  contextTotalTokens?: number;
  contextMaxTokens?: number;
  contextPercentage?: number;
}

export interface StoredSession {
  id: string;
  timestamp: number;
  preview: string;
  customTitle?: string;
  aiTitle?: string;
  messageCount?: number;
  tag?: string;
  createdAt?: number;
  /**
   * The model the conversation resumes on: its branch's latest model change or assistant reply. `name`: its label in the
   * model lists, which the desktop core adds as it answers a chat list (`withRecordedModelNames`); never stored.
   */
  model?: { provider: string; id: string; name?: string };
  /** The open folder whose session dir holds this session, with that folder's disambiguated label. */
  workspaceFolder?: { key: string; label: string };
  /** The session's latest worktree entry (AD12), when it has one. */
  worktree?: { worktreeId: string; place: ChatPlace };
  /** The registry folder whose session dir it was listed from, when that is not the project's own (AD12 Listing). */
  listedFrom?: string;
  /**
   * A design chat's design and parent (PD-23), from its role entry, and the highest version its branch finished; a forked design
   * chat has no parent. `superseded` (D70) comes from the design's `link.json` as the list read it, never from the session file,
   * so the session metadata index never holds it.
   */
  design?: { designId: string; parentSessionId?: string; finishedVersion?: number; superseded?: boolean };
}
