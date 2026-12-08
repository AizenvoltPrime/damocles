import * as path from 'path';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { ContentInput } from '../session-types';
import { isImageBlock, type ImageBlock, type UserContentBlock } from '../../shared/types/content';
import { HOOK_INPUT_DETAIL_KEY } from '../../shared/types/session';
import { withoutTerminalAttachments } from '../terminal-attachment';

/**
 * Generic, plan-mode-agnostic helpers that read pi message/branch content. `piMessageText` is the
 * most-shared helper in `pi-session.ts` — it is exported from here only and imported everywhere, never
 * duplicated. Pure over pi data shapes (no `Deps` interface, no `this`).
 */

/** Join the text blocks of a webview content input (string passes through). */
export function extractText(content: ContentInput): string {
  if (typeof content === 'string') return content;
  return content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/** Convert webview Anthropic-shaped image blocks to pi `ImageContent`. */
export function extractImages(content: ContentInput): ImageContent[] {
  if (typeof content === 'string') return [];
  return content
    .filter((b): b is Extract<UserContentBlock, { type: 'image' }> => b.type === 'image')
    .map((b) => ({ type: 'image', data: b.source.data, mimeType: b.source.media_type }));
}

/** The inverse of `extractImages` over a pi message's content: its image parts with a supported media type and non-empty data. */
export function toImageBlocks(content: unknown): ImageBlock[] {
  if (!Array.isArray(content)) return [];
  return content
    .map((part: unknown): unknown => {
      const p = part as { type?: unknown; data?: unknown; mimeType?: unknown } | null;
      return p?.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: p.mimeType, data: p.data } } : null;
    })
    .filter(isImageBlock);
}

/** Join the text blocks of a pi message's content (used for the title exchange). */
export function piMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => !!b && (b as { type?: string }).type === 'text')
    .map((b) => b.text)
    .join(' ');
}

/**
 * The user + assistant text of the turn opened by the prompt entry `userEntryId`, walking the active
 * branch forward from that entry: user-role messages (the prompt plus any mid-turn steers and notes)
 * and assistant-role messages (including held-continuation synthesis rounds) are joined separately.
 * Skips custom_message entries (subagent results / plan-mode nudge are display:false custom messages,
 * not user turns). Null when the entry is not on the branch. `files` are the turn's tool-call paths as the calls ran
 * (up to 20), so extraction can tell which repo the turn touched.
 */
export function turnExchangeFrom(
  session: AgentSession,
  userEntryId: string,
  cwd: string,
): { userText: string; assistantText: string; files: string[] } | null {
  const sm = session.sessionManager;
  const branch = sm.getBranch(sm.getLeafId() ?? undefined);
  const start = branch.findIndex((e) => e.id === userEntryId);
  if (start === -1) return null;
  const userParts: string[] = [];
  const assistantParts: string[] = [];
  const calls: TurnToolCall[] = [];
  // The calls of the latest assistant message: only its own results answer them, since a provider may reuse call ids across messages.
  let open: TurnToolCall[] = [];
  for (let i = start; i < branch.length; i++) {
    const entry = branch[i];
    if (!entry || entry.type !== 'message') continue;
    const message = (entry as { message?: { role?: string; content?: unknown; toolCallId?: unknown; details?: Record<string, unknown> } }).message;
    if (message?.role === 'user') {
      const t = withoutTerminalAttachments(piMessageText(message.content));
      if (t) userParts.push(t);
    } else if (message?.role === 'assistant') {
      const t = piMessageText(message.content);
      if (t) assistantParts.push(t);
      open = toolCallsOf(message.content);
      calls.push(...open);
    } else if (message?.role === 'toolResult') {
      const call = open.find((c) => c.id === message.toolCallId);
      const input = message.details?.[HOOK_INPUT_DETAIL_KEY];
      if (call !== undefined && input !== null && typeof input === 'object') call.input = input as Record<string, unknown>;
    }
  }
  return { userText: userParts.join('\n\n'), assistantText: assistantParts.join('\n\n'), files: toolCallPaths(calls, cwd) };
}

const MAX_TURN_FILES = 20;

/** A tool call of the turn, with the input it ran with once its result recorded a hook's rewrite. */
interface TurnToolCall {
  readonly id: unknown;
  input: Record<string, unknown> | undefined;
}

function toolCallsOf(content: unknown): TurnToolCall[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block): block is { type: 'toolCall'; id?: unknown; arguments?: Record<string, unknown> } => (block as { type?: unknown } | null)?.type === 'toolCall')
    .map((block) => ({ id: block.id, input: block.arguments }));
}

/** The `path`/`file_path` of the calls' inputs, resolved against `cwd`, in call order, at most `MAX_TURN_FILES`. */
function toolCallPaths(calls: readonly TurnToolCall[], cwd: string): string[] {
  const files = new Set<string>();
  for (const { input } of calls) {
    for (const key of ['path', 'file_path'] as const) {
      const value = input?.[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      files.add(path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value));
      if (files.size >= MAX_TURN_FILES) return [...files];
    }
  }
  return [...files];
}

/** The first user+assistant exchange (truncated) used as the title-generation input, or null. */
export function firstExchangeForTitle(session: AgentSession): string | null {
  const sm = session.sessionManager;
  const branch = sm.getBranch(sm.getLeafId() ?? undefined);
  let userText = '';
  let assistantText = '';
  for (const entry of branch) {
    if (entry.type !== 'message') continue;
    const message = (entry as { message?: { role?: string; content?: unknown } }).message;
    if (!userText && message?.role === 'user') userText = withoutTerminalAttachments(piMessageText(message.content));
    else if (!assistantText && message?.role === 'assistant') assistantText = piMessageText(message.content);
    if (userText && assistantText) break;
  }
  if (!userText) return null;
  return `User: ${userText.slice(0, 2000)}\n\nAssistant: ${assistantText.slice(0, 2000)}`;
}
