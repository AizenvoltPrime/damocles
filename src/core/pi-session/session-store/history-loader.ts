import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AuthFailure, ExtensionToWebviewMessage } from '@shared/types/messages';
import type { ContentBlock, HistoryAgentMessage, HistoryToolCall, ImageBlock } from '@shared/types/content';
import { initPiLoader, loadPiAi } from '../pi-loader';
import { log } from '../../logger';
import { errorTextOf, l, verbatim } from '../../l10n';
import type { LocalizedText } from '../../../shared/localized-text';
import { approxStringLength, perfDebugEnabled, perfSpan } from '../../perf';
import { mapPiToolName, normalizeToolInput, normalizeToolDetails } from '../tool-normalization';
import { persistedQuestionInput } from '../../../shared/question-preview';
import { piMessagesToHistoryAgentMessages } from '../subagents/message-mapper';
import { failedCallError } from '../nested-call-failures';
import { failureCard } from '../provider-account';
import { abandonReasonOf, skippedToolCalls } from '../abandoned-tool-calls';
import {
  agentInvocationsOnBranch,
  indexAgentFiles,
  injectedAgentResultsOnBranch,
  isAgentToolDetails,
  readAgentFile,
  resolveAgentStatus,
  segmentForInvocation,
  subagentsDir,
  type AgentFile,
  type AgentInvocationData,
} from '../agent-records';
import { TOOL_AGENT, TOOL_ASK_USER_QUESTION } from '../../../shared/tool-names';
import * as path from 'path';
import { piSessionDirOf, resolvePiSessionFile } from './reading';
import { readSessionFileEntries } from './session-file-entries';
import { promptUserIdsOnBranch, rewindableUserIdsOnBranch } from './rewind';
import { promptTest } from './prompt-index';
import { extractOriginalInputs } from './original-input';
import { extractMidStreamEntryIds } from './mid-stream';
import { stoppedOnBranch } from './turn-stopped';
import { isSteerData } from './steer';
import { DAMOCLES_STEER_ENTRY } from './constants';
import { artifactToolMetaOnBranch } from '../../artifacts/artifact-turns';
import { artifactCheckMessage } from '../../artifacts/artifact-check';
import { artifactAccessMessage } from '../../artifacts/artifact-access';
import { designEntryMessage } from '../../design/design-entries';
import { markupEntriesOnBranch } from '../../design/markup';
import { referencesOnBranch } from '../../design/references';
import type { DesignReferenceNote } from '../../../shared/types/design';
import type { DesignMarkupNote } from '../../../shared/design-markup';
import { storedTypedText } from './prompt-context';
import { extractAttachmentImageCounts, extractTerminalAttachmentCounts } from './terminal-attachments';
import { attachmentInfo, splitTerminalAttachments } from '../../terminal-attachment';
import type { ChatAttachmentInfo } from '../../../shared/types/chat-attachment';
import { toImageBlocks } from '../branch-text';
import { resultImageCount } from '../tool-result-text';
import { sessionUsageMessage, type ConversationEntrySource, type SessionUsageMessage } from '../session-usage';
import { contextSnapshotOf, emptyContextSnapshot, type ContextSnapshot } from '../context-snapshot';
import { publishedEffort, type EffortBadgeLevel } from '../../../shared/effort-badge';
import { NOTICE_DEFAULTS, type NoticeSettings } from '../../../shared/types/settings';
import { CACHE_WARM_USAGE, cacheWarmingNoticeOf, compactionBilling } from '../transcript-notices';

/** Whether the registry's model of that provider and id reasons; undefined when it is not in the registry. */
export type ModelReasonsLookup = (provider: string, modelId: string) => boolean | undefined;

/** pi-ai's `isContextOverflow` for a failed call, the test pi used to choose overflow recovery over auto-retry. */
export type OverflowTest = (message: AssistantMessage) => boolean;

interface PiToolResult {
  text: string;
  isError: boolean;
  imageCount?: number;
  details?: Record<string, unknown>;
  durationMs?: number;
}

interface ReplayUser {
  kind: 'user';
  entryId: string;
  content: string;
  contentBlocks?: ContentBlock[];
  terminalAttachments?: ChatAttachmentInfo[];
  designMarkup?: DesignMarkupNote;
  designReferences?: DesignReferenceNote[];
  isMidStream?: boolean;
  /** Present on a prompt only; a user entry delivered mid-run consumes no index. */
  promptIndex?: number;
  sentAt?: number;
}
interface ReplayAssistant {
  kind: 'assistant';
  content: string;
  thinking: string;
  tools: HistoryToolCall[];
  contentBlocks: ContentBlock[];
  effort?: EffortBadgeLevel;
}
interface ReplayError {
  kind: 'error';
  content: LocalizedText;
  authFailure?: AuthFailure;
}
interface ReplayCompaction {
  kind: 'compaction';
  summary: string;
  preTokens: number;
  timestamp: number;
  entryId: string;
  billedTokens?: number;
  billedCost?: number;
}
interface ReplaySteer {
  kind: 'steer';
  agentId: string;
  agentType?: string;
  description?: string;
  message: string;
  images?: ImageBlock[];
  sentAt?: number;
}
/** A delivered design result or brief, replayed at its place in the branch. */
interface ReplayDesign {
  kind: 'design';
  message: NonNullable<ReturnType<typeof designEntryMessage>>;
}
/** An end-of-turn check of artifact pages, replayed at its place in the branch. */
interface ReplayArtifactCheck {
  kind: 'artifactCheck';
  message: NonNullable<ReturnType<typeof artifactCheckMessage>>;
}
/** An answer to a page's access prompt, replayed at its place in the branch. */
interface ReplayArtifactAccess {
  kind: 'artifactAccess';
  message: NonNullable<ReturnType<typeof artifactAccessMessage>>;
}
/** A cache warm's notice, replayed at its place in the branch. */
interface ReplayCacheWarming {
  kind: 'cacheWarming';
  message: NonNullable<ReturnType<typeof cacheWarmingNoticeOf>>;
}
type ReplayMessage = ReplayUser | ReplayAssistant | ReplayError | ReplayCompaction | ReplaySteer | ReplayDesign | ReplayArtifactCheck | ReplayArtifactAccess | ReplayCacheWarming;

/** A failed call's replay: the live card's account and the provider's text, else the live error card's text. */
function replayedFailure(message: { provider?: unknown; model?: unknown } | undefined, text: string): ReplayError {
  const card = failureCard(typeof message?.provider === 'string' ? message.provider : undefined, typeof message?.model === 'string' ? message.model : undefined, text);
  return card.type === 'authFailure' ? { kind: 'error', content: verbatim(text), authFailure: { account: card.account, reason: card.reason } } : { kind: 'error', content: card.message };
}

// When the entry was written: pi's message time (epoch ms), else the entry's ISO time; undefined when neither parses.
function sentAtOf(entry: SessionEntry): number | undefined {
  const messageTime = (entry as { message?: { timestamp?: unknown } }).message?.timestamp;
  if (typeof messageTime === 'number' && Number.isFinite(messageTime)) return messageTime;
  const entryTime = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(entryTime) ? entryTime : undefined;
}

/**
 * Entries whose latest `context_edit` takes them out of model context. pi omits a failed call it
 * re-runs (auto-retry or overflow recovery, `_omitRecoveryAttempt`), and the latest edit of a target wins (`buildSessionProjection`).
 * pi omits an overflow before it knows the recovery compaction will run, so only that compaction shows it was recovered.
 */
function omittedEntryIds(branch: readonly SessionEntry[]): Set<string> {
  const omitted = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== 'context_edit') continue;
    if (entry.replacement === null) omitted.add(entry.targetId);
    else omitted.delete(entry.targetId);
  }
  return omitted;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => !!b && (b as { type?: string }).type === 'text')
    .map((b) => b.text)
    .join('');
}

function userVisibleText(content: unknown, attachmentCount: number): string {
  return storedTypedText(textOf(content), attachmentCount);
}

/** Reverse-map pi image blocks to the webview `{ source: { base64 } }` shape, with the user text.
 *  `overrideText` substitutes the displayed text (the original typed input when a slash command was expanded).
 *  The last `attachmentImages` images are the attachments' own, shown by their chips as in the live transcript; the
 *  sidecar records that count only when pi stored every image the prompt was given (`PiSession.recordPromptSidecars`). */
function userContentBlocks(content: unknown, attachmentCount: number, attachmentImages: number, overrideText?: string): ContentBlock[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const all = toImageBlocks(content);
  const images = all.slice(0, Math.max(0, all.length - attachmentImages));
  if (images.length === 0) return undefined;
  const text = overrideText ?? userVisibleText(content, attachmentCount);
  return [...images, ...(text ? [{ type: 'text' as const, text }] : [])];
}

/** What a live run still decides of the branch a joining view replays (`PiStreamAdapter.liveSnapshot`). */
export interface LiveRunClaims {
  /** The calls whose outcome the live run still owns, which the replay posts `live`. */
  readonly liveToolCallIds: ReadonlySet<string>;
  /** The failed calls, by the message pi stored, whose card the live view does not show, which the replay leaves out. */
  readonly liveFailedCalls: ReadonlySet<object>;
}

const NO_LIVE_RUN: LiveRunClaims = { liveToolCallIds: new Set(), liveFailedCalls: new Set() };

/**
 * Reconstruct the displayable replay messages from a pi session's active branch (root→leaf order),
 * pairing assistant `toolCall` blocks with their `toolResult` message entries and skipping inert
 * custom entries (`damocles-checkpoint` / `damocles-user-renamed` / `damocles-original-input` /
 * `damocles-mid-stream` / `damocles-terminal-attachments`) and non-message entry types. A user message whose typed slash command was
 * expanded is shown as the original text from its `damocles-original-input` sidecar, not the stored
 * expansion; a user message flagged by `damocles-mid-stream` carries `isMidStream` for replay styling;
 * a user message named by `damocles-terminal-attachments` shows that many leading attachment blocks as chips, not text.
 * Every prompt carries its index (`promptTest`, counted over the whole branch, so the prompts a
 * compaction hid still count). The `damocles-steer` custom entry is NOT skipped — it is mapped in
 * position to a replayed amber injected "You steered" chip.
 */
export function reconstructMessages(
  branch: readonly SessionEntry[],
  modelReasons: ModelReasonsLookup = () => undefined,
  isContextOverflow: OverflowTest = () => false,
  { liveToolCallIds, liveFailedCalls }: LiveRunClaims = NO_LIVE_RUN,
  notices: Readonly<NoticeSettings> = NOTICE_DEFAULTS,
): { messages: ReplayMessage[]; usage: ContextSnapshot } {
  const originalInputs = extractOriginalInputs(branch);
  const attachmentCounts = extractTerminalAttachmentCounts(branch);
  const attachmentImageCounts = extractAttachmentImageCounts(branch);
  const midStreamIds = extractMidStreamEntryIds(branch);
  const markups = markupEntriesOnBranch(branch);
  const references = referencesOnBranch(branch);
  const stopped = stoppedOnBranch(branch);
  const omitted = omittedEntryIds(branch);
  const artifactTools = artifactToolMetaOnBranch(branch);
  const isPrompt = promptTest(branch);
  let promptCount = 0;
  const toolResults = new Map<string, PiToolResult>();
  for (const entry of branch) {
    if (entry.type !== 'message') continue;
    const message = (entry as { message?: { role?: string; toolCallId?: string; content?: unknown; details?: unknown; isError?: boolean; durationMs?: unknown } }).message;
    if (message?.role !== 'toolResult' || !message.toolCallId) continue;
    const isError = message.isError === true;
    const imageCount = isError ? 0 : resultImageCount(message);
    toolResults.set(message.toolCallId, {
      text: textOf(message.content),
      isError,
      ...(imageCount > 0 ? { imageCount } : {}),
      ...(message.details && typeof message.details === 'object' ? { details: message.details as Record<string, unknown> } : {}),
      ...(typeof message.durationMs === 'number' ? { durationMs: message.durationMs } : {}),
    });
  }

  const messages: ReplayMessage[] = [];
  let usage = emptyContextSnapshot();
  /** The tool calls of the latest assistant entry, which an aborted one that follows may have cut short. */
  let batch: HistoryToolCall[] = [];

  for (const entry of branch) {
    if (entry.type === 'compaction') {
      // pi compaction summarizes every preceding message, earlier summaries included, and the live view
      // clears them all (`clearCompactMarkers`). Mirror that on replay: only the latest marker survives.
      messages.length = 0;
      // pi reads the context size as unknown until a response lands after the compaction.
      usage = emptyContextSnapshot();
      const c = entry as { summary?: unknown; tokensBefore?: unknown; timestamp?: unknown };
      messages.push({
        kind: 'compaction',
        summary: typeof c.summary === 'string' ? c.summary : '',
        preTokens: typeof c.tokensBefore === 'number' ? c.tokensBefore : 0,
        timestamp: typeof c.timestamp === 'string' ? Date.parse(c.timestamp) : 0,
        entryId: entry.id,
        ...(notices.compactionCosts ? compactionBilling(entry) : {}),
      });
      continue;
    }
    if (entry.type === 'usage') {
      const warm = entry.kind === CACHE_WARM_USAGE && notices.cacheWarming ? cacheWarmingNoticeOf(entry) : undefined;
      if (warm) messages.push({ kind: 'cacheWarming', message: warm });
      continue;
    }
    const check = artifactCheckMessage(entry, true);
    if (check) {
      messages.push({ kind: 'artifactCheck', message: check });
      continue;
    }
    const access = artifactAccessMessage(entry, true);
    if (access) {
      messages.push({ kind: 'artifactAccess', message: access });
      continue;
    }
    if (entry.type === 'custom' && entry.customType === DAMOCLES_STEER_ENTRY) {
      const data = (entry as { data?: unknown }).data;
      const sentAt = sentAtOf(entry);
      if (isSteerData(data))
        messages.push({
          kind: 'steer',
          agentId: data.agentId,
          ...(data.agentType ? { agentType: data.agentType } : {}),
          ...(data.description ? { description: data.description } : {}),
          message: data.message,
          ...(data.images ? { images: data.images } : {}),
          ...(sentAt !== undefined ? { sentAt } : {}),
        });
      continue;
    }
    if (entry.type === 'custom_message') {
      const design = designEntryMessage(entry, true);
      if (design) messages.push({ kind: 'design', message: design });
      continue;
    }
    if (entry.type !== 'message') continue;
    const message = (entry as {
      message?: {
        role?: string;
        content?: unknown;
        usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
        stopReason?: string;
        errorMessage?: string;
        provider?: unknown;
        model?: unknown;
        thinkingLevel?: unknown;
      };
    }).message;
    const role = message?.role;

    if (role === 'user') {
      const promptIndex = isPrompt(entry) ? promptCount++ : undefined;
      // A prompt starts a run, and an abort cuts only its own run's batch.
      if (promptIndex !== undefined) batch = [];
      const original = originalInputs.get(entry.id);
      const attachmentCount = attachmentCounts.get(entry.id) ?? 0;
      const content = original ?? userVisibleText(message?.content, attachmentCount);
      if (!content && !Array.isArray(message?.content)) continue;
      const blocks = userContentBlocks(message?.content, attachmentCount, attachmentImageCounts.get(entry.id) ?? 0, original);
      const sentAt = sentAtOf(entry);
      const attachments = splitTerminalAttachments(textOf(message?.content), attachmentCount).attachments.map((attachment, index) => attachmentInfo(`${entry.id}:${index}`, attachment));
      const markup = markups.get(entry.id);
      const saved = references.get(entry.id);
      messages.push({
        kind: 'user',
        entryId: entry.id,
        content,
        ...(blocks ? { contentBlocks: blocks } : {}),
        ...(attachments.length > 0 ? { terminalAttachments: attachments } : {}),
        ...(markup !== undefined ? { designMarkup: markup } : {}),
        ...(saved !== undefined ? { designReferences: saved } : {}),
        ...(midStreamIds.has(entry.id) ? { isMidStream: true } : {}),
        ...(promptIndex !== undefined ? { promptIndex } : {}),
        ...(sentAt !== undefined ? { sentAt } : {}),
      });
      continue;
    }

    // Drops mid-conversation system entries with every other non-assistant role: a pi 0.86 system entry
    // patches prompt sections rather than carrying chat, so rendering it shows text the user never saw.
    if (role !== 'assistant') continue;

    // The last assistant message pi's `getContextUsage` trusts gives the context-window occupancy. Billing
    // totals are summed over the whole file in `loadPiSessionHistory`, never from this snapshot.
    const snapshot = message ? contextSnapshotOf(message) : undefined;
    if (snapshot) usage = snapshot;

    const failed = message?.stopReason === 'error';
    // An abort's wind-down error shows no card, as it showed none live; the turn-stopped record names it.
    const windDown = stopped.entryIds.has(entry.id);
    const errorText = failed && !windDown ? failedCallError(message.errorMessage) : undefined;
    // The live view showed this card, from the same classifier.
    const errorRow: ReplayError | undefined = errorText === undefined ? undefined : replayedFailure(message, errorText);
    // pi returns from a turn whose call failed or was aborted before it executes any tool that call named.
    const unexecuted = windDown ? 'stopped' : abandonReasonOf(message?.stopReason);
    if (message?.stopReason === 'aborted' || windDown) {
      for (const tool of skippedToolCalls(batch, (id) => toolResults.has(id))) tool.abandoned = 'stopped';
    }
    batch = [];
    // The live run still decides this call's card, and the live snapshot posts what a watching view shows of it.
    if (failed && !windDown && liveFailedCalls.has(message)) continue;
    // pi re-ran an omitted call, and the live view took back what it streamed. A retried call shows no card, as it
    // showed none live; an omitted overflow's card is cleared by the recovery compaction that follows it.
    if (failed && !windDown && omitted.has(entry.id)) {
      if (errorRow && isContextOverflow(message as unknown as AssistantMessage)) messages.push(errorRow);
      continue;
    }

    let text = '';
    let thinking = '';
    const tools: HistoryToolCall[] = [];
    const contentBlocks: ContentBlock[] = [];
    const blocks = Array.isArray(message?.content) ? message.content : [];
    for (const block of blocks) {
      const b = block as { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
      if (b.type === 'text' && typeof b.text === 'string') {
        text += b.text;
        contentBlocks.push({ type: 'text', text: b.text });
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        thinking = thinking ? `${thinking}\n\n${b.thinking}` : b.thinking;
      } else if (b.type === 'toolCall' && b.id && b.name) {
        const toolName = mapPiToolName(b.name);
        const normalized = normalizeToolInput(b.name, b.arguments ?? {});
        const input = toolName === TOOL_ASK_USER_QUESTION ? persistedQuestionInput(normalized) : normalized;
        const recorded = toolResults.get(b.id);
        if (!recorded && liveToolCallIds.has(b.id)) {
          tools.push({ id: b.id, name: toolName, input, live: true });
          contentBlocks.push({ type: 'tool_use', id: b.id, name: toolName, input });
          continue;
        }
        // A Stop abandons the calls it cut short, and the live view shows the late end only of one pi executed.
        const stoppedUnexecuted = stopped.toolCallIds.has(b.id) && recorded?.durationMs === undefined;
        const abandoned = stoppedUnexecuted ? 'stopped' : unexecuted;
        const result = stoppedUnexecuted ? undefined : recorded;
        const tool: HistoryToolCall = { id: b.id, name: toolName, input, ...(abandoned ? { abandoned } : {}) };
        if (result) {
          tool.result = result.text;
          tool.isError = result.isError;
          if (result.imageCount !== undefined) tool.imageCount = result.imageCount;
          if (result.details) tool.metadata = normalizeToolDetails(result.details);
          // A live card got it as toolMetadata; the turn's entry carries it after a reload.
          const artifact = artifactTools.get(b.id);
          if (artifact) tool.metadata = { ...tool.metadata, artifact };
          if (result.durationMs !== undefined) tool.durationMs = result.durationMs;
        }
        tools.push(tool);
        batch.push(tool);
        contentBlocks.push({ type: 'tool_use', id: b.id, name: toolName, input });
      }
    }

    if (text || thinking || tools.length > 0) {
      const effort = message && typeof message.provider === 'string' && typeof message.model === 'string'
        ? publishedEffort(message.thinkingLevel, modelReasons(message.provider, message.model))
        : undefined;
      messages.push({ kind: 'assistant', content: text, thinking, tools, contentBlocks, ...(effort ? { effort } : {}) });
    }
    // The live view shows a failed call's card after what the call streamed.
    if (errorRow) messages.push(errorRow);
  }

  return { messages, usage };
}

const AGENT_FILE_READ_CONCURRENCY = 8;

/** Each file read once, at most `AGENT_FILE_READ_CONCURRENCY` at a time; a failed read maps to null. */
async function readAgentFiles(paths: readonly string[]): Promise<Map<string, AgentFile | null>> {
  const results = new Map<string, AgentFile | null>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const path = paths[next++]!;
      const file = await readAgentFile(path).catch((err: unknown) => {
        log('[session-store] reading subagent file %s failed: %O', path, err);
        return null;
      });
      results.set(path, file);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AGENT_FILE_READ_CONCURRENCY, paths.length) }, worker));
  return results;
}

function countToolUses(messages: readonly HistoryAgentMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_use') count++;
    }
  }
  return count;
}

/**
 * Attach each replayed `Agent` tool call to its subagent's pi session file, found through the parent
 * branch's invocation entries, so the card rehydrates its nested conversation and outcome. A resume
 * call gets its own card holding only the segment it opened. A call with no invocation entry (sessions
 * recorded before agent files existed) stays a bare tool card. A running run's card takes its transcript from
 * `liveTranscripts`, read from memory with the live snapshot, never from its file, which its run still writes.
 */
async function hydrateSubagentCards(
  sessionDir: string,
  sessionId: string,
  branch: readonly SessionEntry[],
  messages: ReplayMessage[],
  liveTranscripts: ReadonlyMap<string, HistoryAgentMessage[]> = new Map(),
): Promise<number> {
  const invocations = new Map<string, AgentInvocationData>();
  for (const inv of agentInvocationsOnBranch(branch)) {
    if (inv.kind === 'subagent') invocations.set(inv.toolCallId, inv);
  }
  if (invocations.size === 0) return 0;
  const injected = injectedAgentResultsOnBranch(branch);

  let files: Map<string, string>;
  try {
    files = (await indexAgentFiles(subagentsDir(sessionDir, sessionId))).paths;
  } catch (err) {
    log('[session-store] indexing subagent files failed for %s: %O', sessionId, err);
    files = new Map();
  }
  const paths = new Set<string>();
  for (const msg of messages) {
    if (msg.kind !== 'assistant') continue;
    for (const tool of msg.tools) {
      const inv = tool.name === TOOL_AGENT ? invocations.get(tool.id) : undefined;
      const path = inv && files.get(inv.id);
      if (path) paths.add(path);
    }
  }
  const agentFiles = await readAgentFiles([...paths]);

  for (const msg of messages) {
    if (msg.kind !== 'assistant') continue;
    for (const tool of msg.tools) {
      if (tool.name !== TOOL_AGENT) continue;
      const inv = invocations.get(tool.id);
      if (!inv) continue;
      tool.sdkAgentId = inv.id;
      if (inv.resume) tool.agentResumedFrom = inv.id;
      const path = files.get(inv.id);
      const file = path ? (agentFiles.get(path) ?? null) : null;
      const segment = file ? segmentForInvocation(file, inv) : undefined;
      if (file?.launch.kind === 'subagent') {
        const { agentType, description, prompt, background } = file.launch;
        tool.agentLaunch = { agentType, description, prompt, background };
        if (file.launch.modelLabel) tool.agentModel = file.launch.modelLabel;
        if (file.launch.templatePath) tool.agentTemplatePath = file.launch.templatePath;
        // A resume segment records the billing of the model it ran on, which a launch written earlier may lack.
        const billing = segment?.dollarBilled !== undefined ? segment : file.launch;
        if (billing.dollarBilled !== undefined) tool.agentDollarBilled = billing.dollarBilled;
        if (billing.dollarBilled === true && billing.estimatedCharge === true) tool.agentEstimatedCharge = true;
        // The launch's effort describes the launch run only; a resume card shows only what its own segment recorded.
        const effort = inv.resume ? segment?.effort : file.launch.effort;
        if (effort !== undefined) tool.agentEffort = effort;
      }
      const agentMessages = liveTranscripts.get(tool.id) ?? (file && segment ? piMessagesToHistoryAgentMessages(segment.messages, file.stoppedToolCallIds, file.windDownMessages) : undefined);
      if (agentMessages) {
        if (agentMessages.length > 0) tool.agentMessages = agentMessages;
        tool.agentToolCount = countToolUses(agentMessages);
      }
      if (file && segment) {
        tool.agentUsage = segment.usage;
        if (segment.startTimestamp !== undefined) tool.agentStartTimestamp = segment.startTimestamp;
        if (segment.endTimestamp !== undefined) tool.agentEndTimestamp = segment.endTimestamp;
      }
      const resolved = resolveAgentStatus({
        file: segment?.status,
        toolResult: isAgentToolDetails(tool.metadata) ? tool.metadata : undefined,
        injection: injected.get(tool.id),
      });
      tool.agentStatus = resolved.status;
      if (resolved.status === 'stopped' && resolved.stopReason) tool.agentStopReason = resolved.stopReason;
      if (resolved.result !== undefined) tool.agentResultText = resolved.result;
    }
  }
  return invocations.size;
}

// a host whose posts never back up toward its page
const unpaced = (): Promise<void> => Promise.resolve();

/**
 * Replay a resumed pi session's transcript into a webview host using the existing replay contract
 * (`sessionCleared` → `userReplay`/`assistantReplay`/`errorReplay` → `tokenUsageUpdate` + `sessionUsage` + `done`).
 * Each `userReplay.sdkMessageId` is the pi entry id — the stable rewind/checkpoint key (FR-3). A
 * `compaction` entry on the branch replays as a historical `compactBoundary` + `compactSummary`, mirroring
 * the live post-compaction view (preceding messages hidden, summary marker shown).
 * Resolves to the user entry ids with a rewind control, or null when the file was not read: those with a
 * checkpoint (`rewindableUserIdsOnBranch`), or every prompt when `fileCheckpoints` is false (a chat with no
 * project folder, which can rewind only its conversation). Rejects with `signal`'s reason when it aborts before the
 * file was read, so the caller neither shows the conversation nor lets go of it.
 */
export async function loadPiSessionHistory(
  cwd: string,
  sessionId: string,
  post: (m: ExtensionToWebviewMessage) => void,
  signal?: AbortSignal,
  modelReasons?: ModelReasonsLookup | Promise<ModelReasonsLookup | undefined>,
  fileCheckpoints = true,
  paced: () => Promise<void> = unpaced,
  notices: Readonly<NoticeSettings> = NOTICE_DEFAULTS,
): Promise<string[] | null> {
  return replaySession(sessionId, post, signal, modelReasons, fileCheckpoints, paced, notices, async (pi) => {
    const resolveSpan = perfSpan('replay.resolve');
    const filePath = await resolvePiSessionFile(cwd, sessionId);
    resolveSpan.end();
    if (!filePath) return l("This conversation's file could not be found. It may have been deleted.");
    return {
      open: (stop) => pi.SessionManager.openAsync(filePath, path.dirname(filePath), undefined, stop ? { signal: stop } : undefined),
      sessionDir: () => piSessionDirOf(cwd, sessionId),
    };
  });
}

/**
 * The replay of a session file read for viewing only, a session mirror's copy: pi's open repairs a torn last line and
 * migrates an old file in place, so the entries are read here and handed to an in-memory session that never writes.
 * Its subagent cards come from the agent files beside it. Resolves whether the file was read; rejects as `loadPiSessionHistory`
 * does once `signal` aborts.
 */
export async function replaySessionFileReadOnly(filePath: string, sessionId: string, post: (m: ExtensionToWebviewMessage) => void, signal: AbortSignal, modelReasons?: ModelReasonsLookup | Promise<ModelReasonsLookup | undefined>, notices: Readonly<NoticeSettings> = NOTICE_DEFAULTS): Promise<boolean> {
  const ids = await replaySession(sessionId, post, signal, modelReasons, false, unpaced, notices, async (pi) => {
    let entries: unknown[];
    try {
      entries = await readSessionFileEntries(filePath, signal);
    } catch (err) {
      signal.throwIfAborted();
      log('[session-store] reading the transcript %s failed: %O', filePath, err);
      return l("This conversation's file could not be found. It may have been deleted.");
    }
    const sessionDir = path.dirname(filePath);
    return {
      open: async () => pi.SessionManager.inMemory(sessionDir, undefined, entries as Parameters<typeof pi.SessionManager.inMemory>[2]),
      sessionDir: () => sessionDir,
    };
  });
  return ids !== null;
}

type PiLoaded = NonNullable<Awaited<ReturnType<typeof initPiLoader>>>;
// What a replay reads: the session, opened once the loader is up and stopped by the replay's signal, and the folder its agent
// files sit in; or why it cannot.
type SessionSource = {
  readonly open: (signal: AbortSignal | undefined) => ReturnType<PiLoaded['SessionManager']['openAsync']>;
  readonly sessionDir: () => string;
} | LocalizedText;

async function replaySession(
  sessionId: string,
  post: (m: ExtensionToWebviewMessage) => void,
  signal: AbortSignal | undefined,
  modelReasons: ModelReasonsLookup | Promise<ModelReasonsLookup | undefined> | undefined,
  fileCheckpoints: boolean,
  paced: () => Promise<void>,
  notices: Readonly<NoticeSettings>,
  source: (pi: PiLoaded) => Promise<SessionSource>,
): Promise<string[] | null> {
  // A superseding replay already aborted us — leave the panel to the newer load, don't blank it.
  signal?.throwIfAborted();
  const totalSpan = perfSpan('replay.total');
  // Named, so a send made while the replay runs still names the conversation it replays.
  post({ type: 'sessionCleared', sessionId });

  // Resolve the webview's replaying state on EVERY terminal path. Without a `done`, a failed/empty
  // load leaves a blank, permanently-spinning panel — the "silent failure that masks the issue" the
  // quality bar forbids. Failures additionally surface an `errorReplay` so the user sees the cause.
  const finish = (): void => post({ type: 'done', data: { type: 'result', session_id: sessionId, is_done: true } });
  const fail = (reason: LocalizedText): void => {
    // Checked here because every call follows an await, during which a newer replay may have taken the panel.
    signal?.throwIfAborted();
    // Every failure comes before any replayed message: the panel shows none of the conversation, so sends stop naming it.
    post({ type: 'sessionCleared' });
    post({ type: 'errorReplay', content: reason });
    finish();
  };

  const pi = await initPiLoader();
  if (!pi) {
    fail(l('The pi runtime is unavailable, so this conversation could not be loaded.'));
    return null;
  }
  const resolved = await source(pi);
  if ('message' in resolved) {
    fail(resolved);
    return null;
  }
  const reasons = await modelReasons;
  const piAi = await loadPiAi();
  const isContextOverflow: OverflowTest | undefined = piAi ? (message) => piAi.isContextOverflow(message) : undefined;

  let messages: ReplayMessage[];
  let usage: ContextSnapshot;
  let sessionUsage: SessionUsageMessage;
  let branch: SessionEntry[];
  let checkpointUserIds: string[];
  try {
    const openSpan = perfSpan('replay.open');
    const sm = await resolved.open(signal);
    openSpan.end();
    const reconstructSpan = perfSpan('replay.reconstruct');
    const leafId = sm.getLeafId();
    branch = sm.getBranch(leafId ?? undefined);
    ({ messages, usage } = reconstructMessages(branch, reasons, isContextOverflow, NO_LIVE_RUN, notices));
    reconstructSpan.end({ entries: branch.length, items: messages.length });
    const usageSpan = perfSpan('replay.usage');
    sessionUsage = sessionUsageMessage(sm);
    usageSpan.end();
    // Read from the file on every resume path, so replayed turns are rewindable without waiting on the live
    // session. The userEntryId is the same pi entry id used as `userReplay.sdkMessageId`, so the webview links them.
    checkpointUserIds = fileCheckpoints ? rewindableUserIdsOnBranch(branch) : promptUserIdsOnBranch(branch);
  } catch (err) {
    signal?.throwIfAborted();
    log('[session-store] loadPiSessionHistory failed for %s: %O', sessionId, err);
    fail(l('This conversation could not be opened: {0}', errorTextOf(err)));
    return null;
  }
  // A newer replay superseded us mid-load; stop silently (it owns the panel and emits its own done).
  if (signal?.aborted) return checkpointUserIds;

  const hydrateSpan = perfSpan('replay.hydrate');
  const agents = await hydrateSubagentCards(resolved.sessionDir(), sessionId, branch, messages);
  hydrateSpan.end({ agents });
  if (signal?.aborted) return checkpointUserIds;

  const approxChars = perfDebugEnabled() ? approxStringLength(messages) : undefined;
  const postSpan = perfSpan('replay.post');
  await postReplayMessages(messages, post, paced, signal);
  postSpan.end({ items: messages.length, approxChars });
  if (signal?.aborted) return checkpointUserIds;

  postReplayTotals(usage, sessionUsage, checkpointUserIds, post);
  finish();
  totalSpan.end({ items: messages.length });
  return checkpointUserIds;
}

// A host whose posts back up toward its page (a remote client) gets each message once the ones before are within its window.
async function postReplayMessages(messages: readonly ReplayMessage[], post: (m: ExtensionToWebviewMessage) => void, paced: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  for (const msg of messages) {
    await paced();
    if (signal?.aborted) return;
    if (msg.kind === 'user') {
      post({
        type: 'userReplay',
        content: msg.content,
        ...(msg.contentBlocks ? { contentBlocks: msg.contentBlocks } : {}),
        ...(msg.terminalAttachments ? { terminalAttachments: msg.terminalAttachments } : {}),
        ...(msg.designMarkup ? { designMarkup: msg.designMarkup } : {}),
        ...(msg.designReferences ? { designReferences: msg.designReferences } : {}),
        isSynthetic: false,
        sdkMessageId: msg.entryId,
        ...(msg.isMidStream ? { isMidStream: true } : {}),
        ...(msg.promptIndex !== undefined ? { promptIndex: msg.promptIndex } : {}),
        ...(msg.sentAt !== undefined ? { timestamp: msg.sentAt } : {}),
      });
    } else if (msg.kind === 'steer') {
      post({
        type: 'userReplay',
        content: msg.message,
        ...(msg.images ? { contentBlocks: msg.images } : {}),
        isSynthetic: false,
        isInjected: true,
        steerTarget: {
          agentId: msg.agentId,
          ...(msg.agentType ? { agentType: msg.agentType } : {}),
          ...(msg.description ? { description: msg.description } : {}),
        },
        ...(msg.sentAt !== undefined ? { timestamp: msg.sentAt } : {}),
      });
    } else if (msg.kind === 'design' || msg.kind === 'artifactCheck' || msg.kind === 'artifactAccess' || msg.kind === 'cacheWarming') {
      post(msg.message);
    } else if (msg.kind === 'error') {
      post({ type: 'errorReplay', content: msg.content, ...(msg.authFailure ? { authFailure: msg.authFailure } : {}) });
    } else if (msg.kind === 'compaction') {
      post({
        type: 'compactBoundary',
        preTokens: msg.preTokens,
        trigger: 'manual',
        isHistorical: true,
        ...(msg.summary ? { summary: msg.summary } : {}),
        ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        ...(msg.entryId ? { entryId: msg.entryId } : {}),
        ...(msg.billedTokens !== undefined ? { billedTokens: msg.billedTokens } : {}),
        ...(msg.billedCost !== undefined ? { billedCost: msg.billedCost } : {}),
      });
      if (msg.summary) post({ type: 'compactSummary', summary: msg.summary });
    } else {
      post({
        type: 'assistantReplay',
        content: msg.content,
        ...(msg.thinking ? { thinking: msg.thinking } : {}),
        ...(msg.tools.length > 0 ? { tools: msg.tools } : {}),
        ...(msg.contentBlocks.length > 0 ? { contentBlocks: msg.contentBlocks } : {}),
        ...(msg.effort ? { effort: msg.effort } : {}),
      });
    }
  }
}

function postReplayTotals(usage: ContextSnapshot, sessionUsage: SessionUsageMessage, checkpointUserIds: readonly string[], post: (m: ExtensionToWebviewMessage) => void): void {
  post({
    type: 'tokenUsageUpdate',
    inputTokens: usage.input,
    cacheCreationTokens: usage.cacheWrite,
    cacheReadTokens: usage.cacheRead,
  });
  post(sessionUsage);
  if (checkpointUserIds.length > 0) post({ type: 'checkpointInfo', userMessageIds: [...checkpointUserIds] });
}

/** What reconstructing a branch needs that loads asynchronously; read before a live branch is captured. */
export interface ReplayContext {
  readonly reasons: ModelReasonsLookup | undefined;
  readonly isContextOverflow: OverflowTest | undefined;
}

export async function replayContext(modelReasons?: ModelReasonsLookup | Promise<ModelReasonsLookup | undefined>): Promise<ReplayContext> {
  const piAi = await loadPiAi();
  return { reasons: await modelReasons, isContextOverflow: piAi ? (message) => piAi.isContextOverflow(message) : undefined };
}

/**
 * A live conversation's transcript, from the branch pi holds in memory, posted as a replay of its file posts it. The branch
 * and its usage are read before the first await, so the caller's capture and this replay describe one moment. A call in
 * `live.liveToolCallIds` with no stored result is posted `live` and a failed call in `live.liveFailedCalls` is left out, since
 * the live snapshot and events decide their cards, and a running subagent's card takes its transcript from `liveTranscripts`
 * (`AgentsLiveSnapshot.transcripts`).
 */
export async function replayLiveBranch(
  context: ReplayContext,
  cwd: string,
  sessionId: string,
  sm: ConversationEntrySource,
  branch: readonly SessionEntry[],
  post: (m: ExtensionToWebviewMessage) => void,
  fileCheckpoints: boolean,
  live: LiveRunClaims,
  paced: () => Promise<void> = unpaced,
  liveTranscripts: ReadonlyMap<string, HistoryAgentMessage[]> = new Map(),
  notices: Readonly<NoticeSettings> = NOTICE_DEFAULTS,
): Promise<string[]> {
  const { messages, usage } = reconstructMessages(branch, context.reasons, context.isContextOverflow, live, notices);
  const sessionUsage = sessionUsageMessage(sm);
  const checkpointUserIds = fileCheckpoints ? rewindableUserIdsOnBranch(branch) : promptUserIdsOnBranch(branch);
  post({ type: 'sessionCleared', sessionId });
  await hydrateSubagentCards(piSessionDirOf(cwd, sessionId), sessionId, branch, messages, liveTranscripts);
  await postReplayMessages(messages, post, paced);
  postReplayTotals(usage, sessionUsage, checkpointUserIds, post);
  post({ type: 'done', data: { type: 'result', session_id: sessionId, is_done: true } });
  return checkpointUserIds;
}
