// Artifact pages' shared contract (docs/artifacts.md).
import type { LocalizedText } from '../localized-text';
import { parsePageFolderId } from '../page-folder-id';
import { visibleText } from '../visible-text';

/** What a Write or Edit card of an artifact file carries as `artifact` in its tool metadata, live and after a reload. */
export interface ArtifactToolMeta {
  readonly artifactId: string;
  readonly title: string;
  /** '/' separated below the artifact folder: `index.html` or `assets/...`. */
  readonly relPath: string;
  readonly bytes: number;
  /** The write that created the artifact's index.html: the rich first card; false is an update card. */
  readonly created: boolean;
  /** The artifact's latest version once the run that wrote it ended; absent until then. */
  readonly version?: number;
  /** The artifact came from a bundle (meta.json's `imported`). */
  readonly imported?: true;
}

/** An artifact as its tab shows it; `path` is its index.html on the chat's machine. */
export interface ArtifactInfo {
  readonly title: string;
  readonly path: string;
  /** The artifact came from a bundle (meta.json's `imported`). */
  readonly imported?: true;
}

/** The FEATURES name of every artifacts.* wire message. */
export const ARTIFACTS_FEATURE = 'artifacts';

/** The FEATURES name of the gallery's messages: the listing, thumbnails, delete, attach, a chat's artifacts and the gallery tab. */
export const ARTIFACTS_GALLERY_FEATURE = 'artifacts.gallery';

/** The FEATURES name of the version messages: history, restore, prune, a user's save and the versions' change event. */
export const ARTIFACTS_VERSIONS_FEATURE = 'artifacts.versions';

/** Who made a version: an agent's run, the user's editor save, a restore, an import, or the changes a restore found unrecorded. */
export const ARTIFACT_VERSION_SOURCES = ['agent', 'user', 'restore', 'import', 'unrecorded'] as const;
export type ArtifactVersionSource = (typeof ARTIFACT_VERSION_SOURCES)[number];

/** At most this many rows a history answers, newest first. */
export const MAX_ARTIFACT_HISTORY_ROWS = 500;

/** One version of an artifact, as the history popover shows it. */
export interface ArtifactVersionRow {
  readonly version: number;
  /** ms since the epoch. */
  readonly createdAt: number;
  readonly source: ArtifactVersionSource;
  readonly chatId: string;
  /** The chat's current title, else the one the version recorded. */
  readonly chatTitle: string;
  /** A restore's: the version it put back. */
  readonly restoredFrom?: number;
}

export interface ArtifactHistory {
  /** Every version kept. */
  readonly count: number;
  /** The lowest version number kept, an unreadable manifest's included; 0 when none is kept. */
  readonly oldest: number;
  /** What `versions/` holds on disk. */
  readonly bytes: number;
  /** At most MAX_ARTIFACT_HISTORY_ROWS, newest first. */
  readonly rows: readonly ArtifactVersionRow[];
}

/** version: the restore's new version; unrecorded: the version that kept the changes found unrecorded; missing: no such version. */
export type ArtifactRestoreResult = { readonly version: number; readonly unrecorded?: number } | 'missing';

/** deleted: the versions removed; bytes: what `versions/` holds after it; missing: no such version. */
export type ArtifactPruneResult = { readonly deleted: number; readonly bytes: number } | 'missing';

/** One artifact of a project's listing, as the gallery panel, the gallery tab and the `@` picker show it. */
export interface ArtifactListRow {
  /** `<chat id>.<name>`. */
  readonly artifactId: string;
  /** One line, at most MAX_ARTIFACT_TITLE_CHARS. */
  readonly title: string;
  readonly chatId: string;
  /** Absent when the chat is deleted or has no title. */
  readonly chatTitle?: string;
  /** The chat's session file is gone; the row reads *deleted chat*. */
  readonly chatDeleted?: true;
  /** ms since the epoch. */
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly imported?: true;
  /** In the asking chat's touched set: created, edited, attached or copied in by a fork there. */
  readonly thisChat?: true;
}

export interface ArtifactList {
  /** The project's name, as "Artifacts in <project>" shows it. */
  readonly projectName: string;
  /** At most MAX_ARTIFACT_LIST_ROWS, newest `updatedAt` first. */
  readonly rows: readonly ArtifactListRow[];
  /** More than MAX_ARTIFACT_LIST_SCANNED artifacts were there, or more than MAX_ARTIFACT_LIST_ROWS rows matched. */
  readonly truncated?: true;
}

/** deleted: the artifact's folder is gone; missing: there was none; refused: a link, or a chat that may not open it; nothing removed. */
export type ArtifactDeleteResult = 'deleted' | 'missing' | 'refused';

/** A chat's own artifacts, which deleting the chat may delete with it. */
export interface SessionArtifactsSummary {
  readonly count: number;
  /** At most MAX_SESSION_ARTIFACT_TITLES. */
  readonly titles: readonly string[];
}

/** At most this many artifacts are scanned per core for one listing. */
export const MAX_ARTIFACT_LIST_SCANNED = 2000;
/** At most this many rows a listing answers. */
export const MAX_ARTIFACT_LIST_ROWS = 500;
/** At most this many matches the `@` picker gets. */
export const MAX_ARTIFACT_MENTIONS = 20;
/** At most this many titles a chat's summary names. */
export const MAX_SESSION_ARTIFACT_TITLES = 20;

/** The largest thumbnail core stores and sends, in bytes and in pixels. */
export const MAX_ARTIFACT_THUMBNAIL_BYTES: number = 64 * 1024;
export const MAX_ARTIFACT_THUMBNAIL_WIDTH = 480;
export const MAX_ARTIFACT_THUMBNAIL_HEIGHT = 300;

/** The longest title core stores and sends. */
export const MAX_ARTIFACT_TITLE_CHARS = 120;

/** The FEATURES name of a page's actions: send to chat, open file, model calls and their access prompt. */
export const ARTIFACTS_ACTIONS_FEATURE = 'artifacts.actions';

/** The FEATURES name of a page's tool calls: artifacts.toolCall, artifacts.toolAccessRequest and artifacts.access's `tools`. */
export const ARTIFACTS_LIVE_DATA_FEATURE = 'artifacts.liveData';

/** Model calls, as meta.json's `grants` keeps the access. */
export type ArtifactModelAccess = { readonly kind: 'model' };
/** One read-only tool: a GitHub or GitLab read by its name, or an MCP tool by its server's own name and its config name (`server`). */
export type ArtifactToolAccess = { readonly kind: 'tool'; readonly name: string; readonly server?: string };
/** An access a page asks for and meta.json's `grants` keeps; only the user's Allow grants it. */
export type ArtifactAccess = ArtifactModelAccess | ArtifactToolAccess;

/** The longest tool name or MCP server name an access names, in UTF-16 units. */
export const MAX_ARTIFACT_TOOL_NAME_CHARS = 128;

/** A tool or server name an access may name: 1 to MAX_ARTIFACT_TOOL_NAME_CHARS units, every one visible (`visibleText` keeps it as written). */
export function isArtifactToolName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ARTIFACT_TOOL_NAME_CHARS && visibleText(value) === value;
}

/** The two accesses name the same thing: model calls, or one tool of one server. */
export function sameAccess(a: ArtifactAccess, b: ArtifactAccess): boolean {
  if (a.kind === 'model' || b.kind === 'model') return a.kind === b.kind;
  return a.name === b.name && a.server === b.server;
}

/**
 * A tool call's access prompt as main shows it: an MCP tool with its server, or a GitHub or GitLab read with the host it reads
 * (`forge`, resolved by core), and whether a settings ask rule asks on every call, so its Allow stores no grant (`everyCall`).
 */
export type ArtifactToolAsk =
  | { readonly access: ArtifactToolAccess & { readonly server: string }; readonly forge?: undefined; readonly everyCall?: true }
  | { readonly access: ArtifactToolAccess & { readonly server?: undefined }; readonly forge: 'github' | 'gitlab'; readonly everyCall?: true };

/** An access prompt as main shows it: model calls, or a tool call's ask. */
export type ArtifactAsk = { readonly access: ArtifactModelAccess; readonly forge?: undefined; readonly everyCall?: undefined } | ArtifactToolAsk;

/** Whether the ask is a tool call's. */
export const isToolAsk = (ask: ArtifactAsk): ask is ArtifactToolAsk => ask.access.kind === 'tool';

/** A page's tool call's answer: the tool's text (at most MAX_ARTIFACT_TOOL_RESULT_BYTES, images dropped), or why it did not run. */
export type ArtifactToolAnswer = { readonly text: string; readonly isError?: true } | { readonly refused: LocalizedText };

/** The most text a page's tool call returns, in UTF-8 bytes; a longer result is cut. */
export const MAX_ARTIFACT_TOOL_RESULT_BYTES: number = 256 * 1024;

/** A page's model call. */
export interface ArtifactModelRequest {
  readonly prompt: string;
  readonly system?: string;
  readonly maxTokens?: number;
}

/** denied: the user denied; refused: no run may start (no model, the budget); failed: the model errored; timeout: the run passed its time. */
export type ArtifactModelAnswer = { readonly reply: string } | { readonly refused: 'denied' | 'refused' | 'failed' | 'timeout' };

/** sent: the text of a page that was not imported, queued as the chat's prompt; composer: an imported page's text put in the composer; refused: no run may start. */
export type ArtifactSendAnswer = 'sent' | 'composer' | 'refused';

/** refused: outside the host chat's project, a network path, or no file there. */
export type ArtifactOpenFileAnswer = 'opened' | 'refused';

/** An access answer as the host chat's note shows it (`damocles.artifact-access`). */
export interface ArtifactAccessNote {
  readonly artifactId: string;
  readonly title: string;
  readonly access: ArtifactAccess;
  readonly allowed: boolean;
}

/** The most output tokens a page's model call asks for; a larger `maxTokens` is clamped to it. */
export const MAX_ARTIFACT_MODEL_TOKENS = 4096;
/** The longest reply a page's model call returns, in UTF-8 bytes; a longer one is cut. */
export const MAX_ARTIFACT_MODEL_REPLY_BYTES: number = 64 * 1024;
/** How long a page's model call may run once access is granted. */
export const ARTIFACT_MODEL_TIMEOUT_MS = 120_000;

/** An artifact id, `<chat id>.<name>` (`parsePageFolderId`). */
export function isArtifactId(value: unknown): value is string {
  return typeof value === 'string' && parsePageFolderId(value) !== undefined;
}
