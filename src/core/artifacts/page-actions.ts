// A page's actions after a click main observed (docs/artifacts.md "Page actions"): text sent to its host chat, a project file
// opened in the editor, and a model call behind the user's access answer.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { MAX_ARTIFACT_MODEL_PROMPT_BYTES, MAX_ARTIFACT_MODEL_SYSTEM_BYTES, MAX_ARTIFACT_OPEN_LINE, MAX_ARTIFACT_SEND_BYTES, utf8Bytes } from '../../shared/artifact-page-api';
import { hasUnsafeWindowsSegment, isRelativeFilePath } from '../../shared/relative-path';
import {
  ARTIFACT_MODEL_TIMEOUT_MS, MAX_ARTIFACT_MODEL_REPLY_BYTES, MAX_ARTIFACT_MODEL_TOKENS,
  type ArtifactModelAnswer, type ArtifactModelRequest, type ArtifactOpenFileAnswer, type ArtifactSendAnswer,
} from '../../shared/types/artifacts';
import { visibleLines } from '../../shared/visible-text';
import { resolveMention, type MentionDeps } from '../chat-panel/mention-resolver';
import { log } from '../logger';
import { artifactFolderOf, INDEX_FILE } from './artifact-paths';

/** What a page's action reads of its artifact: its title, and whether its text only fills the composer (`fixTarget`). */
export interface PageTarget {
  readonly title: string;
  readonly composerOnly: boolean;
}

const refusedArtifact = (artifactId: string): Error => new Error(`The chat may not open artifact ${artifactId}`);

/** The text of a page that was not imported, as the chat's prompt: framed with the artifact it came from, its hidden characters made visible. */
export function pageSendText(artifactId: string, title: string, text: string): string {
  return `From the artifact "${title}" (${path.join(artifactFolderOf(artifactId), INDEX_FILE)}):\n${visibleLines(text)}`;
}

/** An imported page's text as the composer gets it, under its first line `From the artifact "<title>":`; the user sends it. */
export function importedSendText(title: string, text: string): string {
  return `From the artifact "${title}":\n${visibleLines(text)}`;
}

export interface PageSendDeps {
  readonly target: () => Promise<PageTarget | undefined>;
  /** Appends to the host chat's composer; nothing is sent. */
  readonly composer: (text: string) => Promise<void>;
  /** Queues the chat's own prompt through the busy-chat path; false when no run may start there. */
  readonly queue: (title: string, text: string) => Promise<boolean>;
}

/** Send to chat: core alone decides from meta.json, and an imported page's text never starts a run. Throws for an artifact the chat may not open. */
export async function sendToChat(deps: PageSendDeps, artifactId: string, text: string): Promise<ArtifactSendAnswer> {
  if (utf8Bytes(text) > MAX_ARTIFACT_SEND_BYTES) throw new Error(`A page's text is at most ${MAX_ARTIFACT_SEND_BYTES} bytes`);
  const page = await deps.target();
  if (!page) throw refusedArtifact(artifactId);
  if (page.composerOnly) {
    await deps.composer(importedSendText(page.title, text));
    return 'composer';
  }
  return (await deps.queue(page.title, pageSendText(artifactId, page.title, text))) ? 'sent' : 'refused';
}

export interface PageOpenFileDeps {
  readonly mayOpen: () => Promise<boolean>;
  /** The host chat's working folder, which the page's path is relative to. */
  readonly chatFolder: string;
  readonly mention: MentionDeps;
  readonly open: (file: string, line: number) => Promise<void>;
}

async function realFolder(folder: string): Promise<string | undefined> {
  try {
    return await fs.realpath(folder);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

/**
 * Open file: a '/' separated path relative to the host chat's folder, resolved by the mention rule (inside the folder, a link
 * followed only as the host's confinement allows, never onto a share), then opened at `line` when it is a regular file.
 */
export async function openPageFile(deps: PageOpenFileDeps, artifactId: string, relPath: string, line: number): Promise<ArtifactOpenFileAnswer> {
  if (!(await deps.mayOpen())) throw refusedArtifact(artifactId);
  if (!Number.isInteger(line) || line < 1 || line > MAX_ARTIFACT_OPEN_LINE) throw new Error(`A line is a whole number from 1 to ${MAX_ARTIFACT_OPEN_LINE}`);
  if (!isRelativeFilePath(relPath) || (process.platform === 'win32' && hasUnsafeWindowsSegment(relPath))) return 'refused';
  const chat = await realFolder(deps.chatFolder);
  if (chat === undefined) return 'refused';
  // the page's path, which an error names too, stays out of the log
  const unresolved = (why: string): void => log('[PageActions] a path artifact %s named could not be resolved: %s', artifactId, why);
  let file: string | undefined;
  try {
    const resolved = await resolveMention(deps.mention, { path: path.join(chat, ...relPath.split('/')) }, deps.chatFolder);
    if (!resolved.ok && resolved.reason === 'failed') unresolved('unreadable');
    file = resolved.ok && (await fs.stat(resolved.path)).isFile() ? resolved.path : undefined;
  } catch (err) {
    unresolved((err as NodeJS.ErrnoException).code ?? 'unreadable');
    return 'refused';
  }
  if (file === undefined) return 'refused';
  await deps.open(file, line);
  return 'opened';
}

/** A page's model call as core runs it: bounded, with `maxTokens` clamped. */
export interface PageModelCall {
  readonly prompt: string;
  readonly system?: string;
  readonly maxTokens: number;
}

export interface PageModelDeps {
  /** Whether no run may start on the host chat now (`runStartRefusal`: the model, the budget). */
  readonly refused: () => boolean;
  /** Whether meta.json grants model calls. */
  readonly granted: () => Promise<boolean>;
  /** The access prompt: true on the user's Allow; rejects once `signal` aborted. */
  readonly ask: (signal: AbortSignal) => Promise<boolean>;
  /** The tool-less run: its reply, or undefined when the model failed. */
  readonly run: (call: PageModelCall, signal: AbortSignal) => Promise<string | undefined>;
}

const PAGE_MODEL_PREAMBLE = 'You answer one request from an HTML page the user opened in Damocles. You have no tools, no files and no conversation. Reply with the answer only.';

/** A page's model call's system prompt: core's preamble, then the page's own system text. */
export function pageSystemPrompt(system?: string): string {
  return system ? `${PAGE_MODEL_PREAMBLE}

${system}` : PAGE_MODEL_PREAMBLE;
}

// one model call in flight per artifact in this core, whichever chat or device asked
const modelCallsInFlight = new Set<string>();

/** `text` cut to at most `max` UTF-8 bytes, never inside a code point. */
export function cutUtf8(text: string, max: number): string {
  if (utf8Bytes(text) <= max) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = utf8Bytes(char);
    if (bytes + size > max) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * A page's model call: refused while no run may start, then the grant or the user's answer (no timeout on that wait), then
 * refused again if the chat changed meanwhile, then the run within ARTIFACT_MODEL_TIMEOUT_MS. Rejects once `signal` aborted, and
 * while another call of the artifact is in flight in this core.
 */
export async function pageModelCall(deps: PageModelDeps, artifactId: string, request: ArtifactModelRequest, signal: AbortSignal): Promise<ArtifactModelAnswer> {
  if (utf8Bytes(request.prompt) > MAX_ARTIFACT_MODEL_PROMPT_BYTES) throw new Error(`A page's prompt is at most ${MAX_ARTIFACT_MODEL_PROMPT_BYTES} bytes`);
  if (request.system !== undefined && utf8Bytes(request.system) > MAX_ARTIFACT_MODEL_SYSTEM_BYTES) throw new Error(`A page's system text is at most ${MAX_ARTIFACT_MODEL_SYSTEM_BYTES} bytes`);
  if (request.maxTokens !== undefined && (!Number.isInteger(request.maxTokens) || request.maxTokens < 1)) throw new Error('maxTokens is a whole number of at least 1');
  if (modelCallsInFlight.has(artifactId)) throw new Error(`A model call of artifact ${artifactId} is already running`);
  modelCallsInFlight.add(artifactId);
  try {
    return await guardedModelCall(deps, artifactId, request, signal);
  } finally {
    modelCallsInFlight.delete(artifactId);
  }
}

async function guardedModelCall(deps: PageModelDeps, artifactId: string, request: ArtifactModelRequest, signal: AbortSignal): Promise<ArtifactModelAnswer> {
  if (deps.refused()) return { refused: 'refused' };
  if (!(await deps.granted()) && !(await deps.ask(signal))) return { refused: 'denied' };
  signal.throwIfAborted();
  if (deps.refused()) return { refused: 'refused' };
  const call: PageModelCall = {
    prompt: request.prompt,
    ...(request.system !== undefined ? { system: request.system } : {}),
    maxTokens: Math.min(request.maxTokens ?? MAX_ARTIFACT_MODEL_TOKENS, MAX_ARTIFACT_MODEL_TOKENS),
  };
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('The model call took too long')), ARTIFACT_MODEL_TIMEOUT_MS);
  let reply: string | undefined;
  try {
    reply = await deps.run(call, AbortSignal.any([signal, timeout.signal]));
  } catch (err) {
    signal.throwIfAborted();
    // the error can quote the provider's answer to the page's prompt, so only its name is logged
    if (!timeout.signal.aborted) log('[PageActions] the model call of artifact %s failed: %s', artifactId, err instanceof Error ? err.name : typeof err);
    reply = undefined;
  } finally {
    clearTimeout(timer);
  }
  signal.throwIfAborted();
  if (timeout.signal.aborted) return { refused: 'timeout' };
  if (reply === undefined) return { refused: 'failed' };
  return { reply: cutUtf8(reply, MAX_ARTIFACT_MODEL_REPLY_BYTES) };
}
