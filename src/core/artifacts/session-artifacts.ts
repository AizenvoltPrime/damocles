// One chat's artifacts (docs/artifacts.md): who it may let write, what its Write and Edit calls did, the prompt sections, and the
// reads its tabs make. A subagent or team member works under its parent chat's scope.
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { Platform } from '../../platform/platform';
import type { LocalizedText } from '../../shared/localized-text';
import { importedName, pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { MAX_BUNDLE_FILE_NAME_CHARS, MAX_BUNDLE_TOOLS, type ArtifactBundleSummary, type ArtifactExportLook, type ArtifactImportCommit, type ArtifactImportSummary } from '../../shared/types/bundles';
import { boundedVisible, visibleText } from '../../shared/visible-text';
import { ArchiveRefusedError } from '../bundles';
import { chatArtifactsFull, commitArtifactBundle, exportArtifactBundle, readArtifactBundle, type ArtifactBundle } from './artifact-bundle';
import { standaloneHtml } from './standalone-html';
import { MAX_ARTIFACT_THUMBNAIL_BYTES, MAX_ARTIFACT_THUMBNAIL_HEIGHT, MAX_ARTIFACT_THUMBNAIL_WIDTH, MAX_ARTIFACT_TITLE_CHARS, type ArtifactAccess, type ArtifactDeleteResult, type ArtifactHistory, type ArtifactInfo, type ArtifactList, type ArtifactPruneResult, type ArtifactRestoreResult, type ArtifactToolMeta } from '../../shared/types/artifacts';
import type { ArtifactAttachmentInput } from '../../shared/types/chat-attachment';
import { TOOL_GROUP_SETTINGS } from '../../shared/types/tools';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import { l } from '../l10n';
import { log } from '../logger';
import { MAX_SERVED_FILE_BYTES, readFolderFile, sha256Of, writeTextAtomic } from '../page-folders';
import type { RunLifecycle } from '../pi-session/run-lifecycle';
import { folderKey } from '../workspace-folders/folder-key';
import { identityFolder } from '../worktrees/personal-config';
import { deleteArtifactFolder } from './artifact-delete';
import { touchedArtifactIds } from './artifact-entries';
import { copyArtifactsToFork, ownArtifactNames, type ForkCopies } from './artifact-fork';
import { agentArtifactGuidanceSection, artifactListSection, artifactGuidanceSection, MAX_PROMPT_ARTIFACTS, type ArtifactGuidanceTools, type ArtifactPromptRow } from './artifact-guidance';
import { mapPiToolName } from '../pi-session/tool-normalization';
import { TOOL_ARTIFACT_SCREENSHOT, TOOL_EDIT, TOOL_IMPORT_ASSET, TOOL_OPEN_ARTIFACT, TOOL_TOOL_SEARCH, TOOL_WRITE } from '../../shared/tool-names';
import { artifactListChanged, listArtifacts, type ArtifactChat } from './artifact-list';
import { accessGrantsOf, holdsAccess, withAccess } from './artifact-access';
import { clearApprovedWrites, recordApprovedWrite, takeApprovedWrite, type ApprovedArtifactWrite } from './approved-writes';
import { AssetRefusedError, AssetRefusedSentenceError, storeAsset, type AssetBytes } from '../design/assets';
import type { ImportAssetDetails } from '../../shared/types/design';
import { englishText } from '../../shared/localized-text';
import { createArtifactMeta, pageTitleOf, readArtifactMeta, updateArtifactGrants, updateArtifactMeta } from './artifact-meta';
import { agentArtifactFileOf, ARTIFACT_NAMED_FORMS, artifactFolderOf, artifactIdOf, ASSETS_DIR, chatArtifactsFolderOf, INDEX_FILE, isAgentArtifactRelative, isArtifactFolderInPlace, STATE_FILE, THUMBNAIL_FILE } from './artifact-paths';
import { artifactStateClear, artifactStateGet, artifactStateKeys, artifactStateRemove, artifactStateSet, artifactStateSnapshot, peekArtifactStateBytes } from './artifact-state';
import { MAX_ARTIFACT_TURN_PATHS, MAX_ARTIFACT_TURN_ROWS, type ArtifactTurnData, type ArtifactTurnRow, type ArtifactTurnTool } from './artifact-turns';
import { artifactVersionHistory, latestArtifactVersion, pruneArtifactVersions, recordArtifactVersion, restoreArtifactVersion, underLock, versionRoomRefusal, type VersionAuthor } from './artifact-versions';
import { artifactWriteBlock, type ArtifactGateScope, type ArtifactScope } from './artifact-write-rule';
import { ARTIFACT_CHECK_ROUNDS, MAX_CHECKED_ARTIFACTS, type ArtifactStateSnapshot } from '../../shared/artifact-check';
import { artifactCheckMessage } from './artifact-check';

/** The bytes of index.html a title is looked for in. */
const TITLE_SCAN_BYTES = 64 * 1024;
const JPEG_START = [0xff, 0xd8, 0xff];
// a file system's mtime may lag the clock this much (FAT keeps 2 s), so a file written as a run starts still counts
const MTIME_SLACK_MS = 2000;

export interface SessionArtifactsDeps {
  readonly platform: Pick<Platform, 'artifactPages' | 'settings'>;
  /** The chat's working folder, which a relative tool path resolves against. */
  readonly cwd: () => string;
  /** The chat's session id, its artifacts' folder name; undefined before a session is bound. */
  readonly chatId: () => string | undefined;
  readonly isDesignChat: () => boolean;
  /** The chat panel's id, which main opens its tabs beside; undefined where no desktop app shows the chat. */
  readonly panelId: () => string | undefined;
  readonly emit: (message: ExtensionToWebviewMessage) => void;
  /** The session's current branch; empty before a session is bound. */
  readonly branch: () => readonly unknown[];
  /** The chat's name now, which a version records; undefined while it has none. */
  readonly chatTitle: () => string | undefined;
  /**
   * Appends a run's `damocles.artifact-turn` entry to session `sessionId`, only while it is still the panel's live session with
   * its lease held; false when it refused, so nothing reaches a deleted, switched or lost session file.
   */
  readonly appendTurn: (sessionId: string, data: ArtifactTurnData) => boolean;
}

/** What a message's `<artifact>` block says of an attached artifact, read when the message is sent. */
export interface ArtifactAttachmentRead {
  readonly artifactId: string;
  readonly title: string;
  readonly indexPath: string;
  readonly statePath: string;
  /** The saved state's size as its page counts it (`peekArtifactStateBytes`), this process's pending change included; 0 while it holds no key. */
  readonly stateBytes: number;
  /** The artifact's latest version; absent while it has none. */
  readonly version?: number;
}

/** What `exportArtifact` makes: a bundle, or a standalone page in the window's look, each with its saved state when asked for. */
export type ArtifactExportRequest =
  | { readonly format: 'bundle'; readonly includeState: boolean; readonly appVersion: string }
  | { readonly format: 'html'; readonly includeState: boolean; readonly look?: ArtifactExportLook };

/** A bundle checked for an import into one chat, with the folder name its summary showed. */
export interface PreparedArtifactImport {
  readonly chatId: string;
  readonly name: string;
  /** The bundle file's name as meta.json keeps it. */
  readonly file: string;
  readonly bundle: ArtifactBundle;
}

/** The two artifacts sections' inputs: the guidance names the chat's folder, the list its rows. */
export interface ArtifactPromptInputs {
  readonly guidance: string;
  readonly list: string | undefined;
}

type ArtifactFile = { readonly artifactId: string; readonly relPath: string };

interface TurnRecord {
  // the run's first user message, and the entry pi persisted it as
  userMessage: unknown;
  userEntryId: string | undefined;
  // when the run's agent loop started; undefined until then
  startedAt: number | undefined;
  readonly rows: Map<string, { created: boolean; readonly added: Set<string>; readonly touched: Set<string> }>;
  readonly tools: ArtifactTurnTool[];
  // the writes still being recorded, which the turn's entry waits for
  readonly pending: Promise<void>[];
  // the artifacts written since the run's last check, in write order
  readonly unchecked: Set<string>;
  // the checks this run ran, and when its last one took its pages
  checks: number;
  checkedAt: number | undefined;
}

const emptyTurn = (): TurnRecord => ({ userMessage: undefined, userEntryId: undefined, startedAt: undefined, rows: new Map(), tools: [], pending: [], unchecked: new Set(), checks: 0, checkedAt: undefined });

/** The pages one end-of-turn check loads, and which check of the run it is. */
export interface ArtifactCheckCandidates {
  readonly round: number;
  readonly pages: readonly { readonly artifactId: string; readonly title: string; readonly imported?: true }[];
  /** The check took `artifactIds`: they wait for no later check of this run unless written again; `ran` counts it as one of the run's checks. */
  readonly taken: (artifactIds: readonly string[], ran: boolean) => void;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

async function indexTitle(folder: string): Promise<string | undefined> {
  const file = await readFolderFile(folder, INDEX_FILE, MAX_SERVED_FILE_BYTES);
  return file.kind === 'file' ? pageTitleOf(file.bytes.subarray(0, TITLE_SCAN_BYTES).toString('utf8')) : undefined;
}

/** The width and height a JPEG's first frame header declares, or undefined when none is found before the data runs out. */
function jpegSize(bytes: Uint8Array): { readonly width: number; readonly height: number } | undefined {
  let at = 2;
  while (at + 9 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    // SOF0 to SOF15, but DHT (C4), JPG (C8) and DAC (CC), which share the range
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[at + 5]! << 8) | bytes[at + 6]!, width: (bytes[at + 7]! << 8) | bytes[at + 8]! };
    }
    if (length < 2) return undefined;
    at += 2 + length;
  }
  return undefined;
}

/** Whether `bytes` is a whole JPEG (its start and end markers) whose frame is at most MAX_ARTIFACT_THUMBNAIL_WIDTH by MAX_ARTIFACT_THUMBNAIL_HEIGHT. */
function isJpeg(bytes: Uint8Array): boolean {
  if (bytes.length <= 4 || !JPEG_START.every((byte, at) => bytes[at] === byte) || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false;
  const size = jpegSize(bytes);
  return size !== undefined && size.width > 0 && size.height > 0 && size.width <= MAX_ARTIFACT_THUMBNAIL_WIDTH && size.height <= MAX_ARTIFACT_THUMBNAIL_HEIGHT;
}

export class SessionArtifacts {
  private readonly deps: SessionArtifactsDeps;
  private turn: TurnRecord = emptyTurn();
  // the artifacts whose tab this chat opened at their first index.html write
  private readonly opened = new Set<string>();
  // the artifacts nested agents wrote during the bound chat's run, which its end records
  private nestedWrites = new Map<string, ArtifactScope>();

  constructor(deps: SessionArtifactsDeps) {
    this.deps = deps;
  }

  /** `damocles.desktop.artifacts.enabled`. */
  enabled(): boolean {
    return this.deps.platform.settings.get<boolean>(TOOL_GROUP_SETTINGS.artifacts, true) === true;
  }

  /** Which artifacts the chat and its agents may write, or why none. */
  scope(): ArtifactGateScope {
    if (!this.deps.platform.artifactPages) return { refused: l('Only the Damocles desktop app shows artifacts, so this chat writes none.') };
    if (!this.enabled()) return { refused: l('Artifacts are turned off in Settings, so this chat writes none.') };
    if (this.deps.isDesignChat()) return { refused: l('A design chat writes only its own design, so it writes no artifacts.') };
    const chatId = this.deps.chatId();
    if (chatId === undefined || pageFolderId(chatId, 'a') === undefined) return { refused: l("This chat's id cannot name an artifact folder, so it writes no artifacts.") };
    return { chatId, projectKey: folderKey(identityFolder(this.deps.cwd())) };
  }

  private writable(): ArtifactScope | undefined {
    const scope = this.scope();
    return 'refused' in scope ? undefined : scope;
  }

  /**
   * The artifact a tool's `artifact` parameter names (`artifactIdOf`), a bare name in the folder the chat and its nested agents
   * write; undefined for none. Names only: every caller still checks the chat may open or write it.
   */
  artifactNamed(named: string): string | undefined {
    return artifactIdOf(named, this.writable()?.chatId, this.deps.cwd());
  }

  /**
   * ImportAsset into the artifact `request.artifact` names (`artifactNamed`): `read`'s file is
   * written to its assets/ under the artifact's lock, the name it writes judged by the artifact write rule as a Write of it would
   * be, once assets/ is in place, and kept within what a version records, then recorded as that call's write, so its card, check
   * and version follow as for a Write. The artifact must hold its page; nothing is read before the chat is known to write it.
   * The details carry the sha256 of the bytes read, the integrity record of a library.
   */
  async importAsset(request: { readonly artifact: string; readonly sessionId: string; readonly toolCallId: string }, read: () => Promise<AssetBytes>): Promise<Required<ImportAssetDetails>> {
    const scope = this.scope();
    if ('refused' in scope) throw new AssetRefusedSentenceError(englishText(scope.refused));
    const { artifact } = request;
    const artifactId = this.artifactNamed(artifact);
    if (!artifactId) throw new AssetRefusedError(`${JSON.stringify(artifact.slice(0, 200))} names no artifact: name it by ${ARTIFACT_NAMED_FORMS}`);
    const folder = artifactFolderOf(artifactId);
    const refusal = async (relPath: string): Promise<void> => {
      const target = path.join(folder, ...relPath.split('/'));
      const refused = await artifactWriteBlock({ written: target, local: target }, scope, false);
      if (refused !== undefined) throw new AssetRefusedSentenceError(englishText(refused));
    };
    if (!(await exists(path.join(folder, INDEX_FILE)))) throw new AssetRefusedError(`${artifactId} has no index.html yet: write its page first, then import into it`);
    await refusal(`${ASSETS_DIR}/${INDEX_FILE}`);
    const asset = await read();
    const stored = await underLock(artifactId, (locked) => storeAsset(locked, asset, async (relPath) => {
      await refusal(relPath);
      const room = await versionRoomRefusal(locked, relPath, asset.bytes.length);
      if (room !== undefined) throw new AssetRefusedError(room);
    }));
    if (stored === undefined) throw new AssetRefusedError(`${artifactId} has no index.html: write its page first, then import into it`);
    const { asset: relPath, bytes, source, written } = stored;
    if (written) await recordApprovedWrite(request.sessionId, request.toolCallId, path.join(folder, ...relPath.split('/')), { artifactId, relPath }, false);
    return { asset: relPath, bytes, source, sha256: sha256Of(asset.bytes) };
  }

  /** Whether the chat may open `artifactId`: its own, or one whose meta.json names its project. */
  async mayOpen(artifactId: string): Promise<boolean> {
    const scope = this.writable();
    const parsed = parsePageFolderId(artifactId);
    // a link at the chat's folder or the artifact's own would lead every read below it elsewhere
    if (!scope || !parsed || !isArtifactFolderInPlace(artifactId)) return false;
    if (parsed.chatId === scope.chatId) return true;
    const meta = await readArtifactMeta(artifactFolderOf(artifactId));
    return meta.kind === 'meta' && meta.meta.project.key === scope.projectKey;
  }

  /** A file of an artifact the chat may open: index.html or one below assets/, through the confined read. */
  async read(artifactId: string, relPath: string): Promise<{ readonly bytes: Uint8Array } | 'tooLarge' | undefined> {
    if (!isAgentArtifactRelative(relPath) || !(await this.mayOpen(artifactId))) return undefined;
    const file = await readFolderFile(artifactFolderOf(artifactId), relPath, MAX_SERVED_FILE_BYTES);
    if (file.kind === 'file') return { bytes: file.bytes };
    return file.kind === 'tooLarge' ? 'tooLarge' : undefined;
  }

  /** The artifact's title and index.html path; undefined when the chat may not open it or its index.html is gone. */
  async info(artifactId: string): Promise<ArtifactInfo | undefined> {
    if (!(await this.mayOpen(artifactId))) return undefined;
    const folder = artifactFolderOf(artifactId);
    const index = path.join(folder, INDEX_FILE);
    if (!(await exists(index))) return undefined;
    const { title, imported } = await this.shownOf(artifactId);
    return { title, path: index, ...(imported ? { imported } : {}) };
  }

  /**
   * What Fix with agent and a page's send to chat read of an artifact the chat may open: its title, and whether its text only
   * fills the composer, as an imported page's does and a page's whose meta.json something other than core changed (`invalid`);
   * undefined when it is gone.
   */
  async fixTarget(artifactId: string): Promise<{ readonly title: string; readonly composerOnly: boolean } | undefined> {
    if (!(await this.mayOpen(artifactId)) || !(await exists(path.join(artifactFolderOf(artifactId), INDEX_FILE)))) return undefined;
    const meta = await readArtifactMeta(artifactFolderOf(artifactId));
    // a shell can write meta.json, so its title reaches the chat's framing and notes only as visible text
    if (meta.kind === 'meta') return { title: boundedVisible(meta.meta.title, MAX_ARTIFACT_TITLE_CHARS), composerOnly: meta.meta.imported !== undefined };
    return { title: parsePageFolderId(artifactId)!.name, composerOnly: meta.kind === 'invalid' };
  }

  /**
   * Stores the tab's capture as thumbnail.jpg (temp file and rename; the last writer wins) under the artifact's lock, while it
   * holds its index.html, and shows it on the chat's cards.
   */
  async putThumbnail(artifactId: string, jpeg: Uint8Array): Promise<void> {
    if (jpeg.byteLength > MAX_ARTIFACT_THUMBNAIL_BYTES || !isJpeg(jpeg)) throw new Error(`The thumbnail is not a JPEG of at most ${MAX_ARTIFACT_THUMBNAIL_WIDTH} by ${MAX_ARTIFACT_THUMBNAIL_HEIGHT} pixels and ${MAX_ARTIFACT_THUMBNAIL_BYTES / 1024} KiB`);
    if (!(await this.mayOpen(artifactId))) throw new Error(`The chat may not open artifact ${artifactId}`);
    // createFolder: false, so a late capture never brings back a removed artifact's folder
    const stored = await underLock(artifactId, async (folder) => {
      await writeTextAtomic(path.join(folder, THUMBNAIL_FILE), jpeg, { createFolder: false });
      return true;
    });
    if (stored) this.deps.emit({ type: 'artifactThumbnail', artifactId, dataUrl: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}` });
  }

  /** The artifact's thumbnail as a data URL; undefined when it has none yet, or it is not a JPEG within bounds. */
  async thumbnail(artifactId: string): Promise<string | undefined> {
    const jpeg = await this.thumbnailBytes(artifactId);
    return jpeg === undefined ? undefined : `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`;
  }

  /** The artifact's thumbnail.jpg; undefined when it has none yet, or it is not a JPEG within bounds. */
  async thumbnailBytes(artifactId: string): Promise<Uint8Array | undefined> {
    if (!(await this.mayOpen(artifactId))) return undefined;
    const file = await readFolderFile(artifactFolderOf(artifactId), THUMBNAIL_FILE, MAX_ARTIFACT_THUMBNAIL_BYTES);
    return file.kind === 'file' && isJpeg(file.bytes) ? file.bytes : undefined;
  }

  /**
   * The saved state (`artifact-state.ts`) of an artifact the chat may open; every call throws for one it may not. The check runs
   * in the artifact's call order, so it is called synchronously here.
   */
  stateGet(artifactId: string, key: string): Promise<{ readonly json: string } | undefined> {
    return artifactStateGet(artifactId, key, () => this.mustOpen(artifactId));
  }

  stateSet(artifactId: string, key: string, json: string): Promise<{ readonly bytes: number } | 'quotaExceeded'> {
    return artifactStateSet(artifactId, key, json, () => this.mustOpen(artifactId));
  }

  stateRemove(artifactId: string, key: string): Promise<{ readonly bytes: number }> {
    return artifactStateRemove(artifactId, key, () => this.mustOpen(artifactId));
  }

  stateKeys(artifactId: string): Promise<{ readonly keys: readonly string[]; readonly bytes: number }> {
    return artifactStateKeys(artifactId, () => this.mustOpen(artifactId));
  }

  stateClear(artifactId: string): Promise<{ readonly bytes: number }> {
    return artifactStateClear(artifactId, () => this.mustOpen(artifactId));
  }

  /** The whole saved state, which a checked or rendered page reads instead of the file. */
  stateSnapshot(artifactId: string): Promise<ArtifactStateSnapshot> {
    return artifactStateSnapshot(artifactId, () => this.mustOpen(artifactId));
  }

  /** The access meta.json grants an artifact the chat may open; throws for one it may not. */
  async access(artifactId: string): Promise<{ readonly grants: readonly ArtifactAccess[] }> {
    await this.mustOpen(artifactId);
    const meta = await readArtifactMeta(artifactFolderOf(artifactId));
    return { grants: meta.kind === 'meta' ? accessGrantsOf(meta.meta.grants) : [] };
  }

  /** Adds `access` to meta.json's grants under the artifact's lock, after the user's Allow; throws for an artifact the chat may not open. */
  async grantAccess(artifactId: string, access: ArtifactAccess): Promise<void> {
    await this.mustOpen(artifactId);
    let full = false;
    const stored = await updateArtifactGrants(artifactFolderOf(artifactId), (grants) => {
      const next = withAccess(grants, access);
      full = next === grants && !holdsAccess(grants, access);
      return next;
    });
    if (!stored) log('[SessionArtifacts] the %s grant of artifact %s was not stored: its meta.json is missing or invalid', access.kind, artifactId);
    else if (full) log('[SessionArtifacts] the %s grant of artifact %s was not stored: meta.json holds %d grants already', access.kind, artifactId, MAX_BUNDLE_TOOLS);
  }

  /** Empties meta.json's grants under the artifact's lock; throws for an artifact the chat may not open. */
  async resetAccess(artifactId: string): Promise<void> {
    await this.mustOpen(artifactId);
    await updateArtifactGrants(artifactFolderOf(artifactId), () => []);
  }

  private async mustOpen(artifactId: string): Promise<void> {
    if (!(await this.mayOpen(artifactId))) throw new Error(`The chat may not open artifact ${artifactId}`);
  }

  /** Opens the artifact's tab beside this chat; why not, when the chat may not open it. */
  async openTab(artifactId: string): Promise<LocalizedText | undefined> {
    const host = this.deps.platform.artifactPages;
    const panelId = this.deps.panelId();
    if (!host || panelId === undefined || !(await this.mayOpen(artifactId))) return l('This chat cannot open that artifact.');
    await host.open(panelId, artifactId);
    return undefined;
  }

  /** The project's artifacts, its "This chat" rows those the chat's folder holds or its branch knows; none while it writes none. */
  async list(chats: (chatIds: readonly string[]) => Promise<ReadonlyMap<string, ArtifactChat>>): Promise<ArtifactList> {
    const scope = this.writable();
    const projectName = path.basename(identityFolder(this.deps.cwd()));
    if (!scope) return { projectName, rows: [] };
    const touched = new Set([...await this.ownArtifactIds(scope.chatId), ...touchedArtifactIds(this.deps.branch(), scope.chatId)]);
    return listArtifacts({ projectKey: scope.projectKey, projectName, touched, chats });
  }

  /** Deletes an artifact the chat may open, under its lock, and closes its tabs' pages; refused for one it may not open. */
  async delete(artifactId: string): Promise<ArtifactDeleteResult> {
    if (!(await this.mayOpen(artifactId))) return 'refused';
    const result = await deleteArtifactFolder(artifactId);
    if (result === 'deleted') this.deps.platform.artifactPages?.changed({ artifactId, removed: true });
    return result;
  }

  /** The pending attachment of an artifact the chat may open, with its title and latest version now; undefined for one it may not open. */
  async attachment(artifactId: string): Promise<ArtifactAttachmentInput | undefined> {
    if (!(await this.mayOpen(artifactId)) || !(await exists(path.join(artifactFolderOf(artifactId), INDEX_FILE)))) return undefined;
    const version = await latestArtifactVersion(artifactId);
    return { kind: 'artifact', artifactId, title: await this.titleOf(artifactId), ...(version !== undefined ? { version } : {}) };
  }

  /** What a sent message's `<artifact>` block says of an attached artifact; undefined when the chat may not open it or it is gone. */
  async attachmentRead(artifactId: string): Promise<ArtifactAttachmentRead | undefined> {
    if (!(await this.mayOpen(artifactId))) return undefined;
    const folder = artifactFolderOf(artifactId);
    const indexPath = path.join(folder, INDEX_FILE);
    if (!(await exists(indexPath))) return undefined;
    const stateBytes = await peekArtifactStateBytes(artifactId);
    const version = await latestArtifactVersion(artifactId);
    return { artifactId, title: await this.titleOf(artifactId), indexPath, statePath: path.join(folder, STATE_FILE), stateBytes, ...(version !== undefined ? { version } : {}) };
  }

  /**
   * Copies the chat's own artifacts that `branch` (a fork's, up to its fork point) knows into fork `forkChatId`'s folder. A chat
   * that writes no artifacts (a design chat, VS Code, the setting off) copies none.
   */
  async copyToFork(branch: readonly unknown[], forkChatId: string): Promise<ForkCopies & { readonly fromChatId: string }> {
    const scope = this.writable();
    if (!scope) return { fromChatId: '', copied: [], failed: [] };
    const names = ownArtifactNames(touchedArtifactIds(branch, scope.chatId), scope.chatId);
    return { fromChatId: scope.chatId, ...await copyArtifactsToFork(scope.chatId, forkChatId, names) };
  }

  /**
   * The system prompt's artifacts sections; undefined when the chat writes no artifacts (a design chat, VS Code, the setting off).
   * The guidance reads no file; a list that cannot be read now is left out (logged).
   */
  async promptInputs(branch: readonly unknown[]): Promise<ArtifactPromptInputs | undefined> {
    const scope = this.writable();
    if (!scope) return undefined;
    const list = await this.promptList(scope, branch).catch((err: unknown) => {
      log('[SessionArtifacts] the artifacts list of chat %s could not be read: %O', scope.chatId, err);
      return undefined;
    });
    return { guidance: artifactGuidanceSection(chatArtifactsFolderOf(scope.chatId)), list };
  }

  /**
   * The artifacts section of a nested agent that can load the artifacts group, naming the chat's folder and only the tools among
   * `held`, the agent's final names. Undefined when the chat writes no artifacts.
   */
  agentPromptSection(held: readonly string[]): string | undefined {
    const scope = this.writable();
    const names = new Set(held.map(mapPiToolName));
    const tools: ArtifactGuidanceTools = {
      writes: names.has(TOOL_WRITE) || names.has(TOOL_EDIT),
      importAsset: names.has(TOOL_IMPORT_ASSET),
      screenshot: names.has(TOOL_ARTIFACT_SCREENSHOT),
      openArtifact: names.has(TOOL_OPEN_ARTIFACT),
      toolSearch: names.has(TOOL_TOOL_SEARCH),
    };
    return scope && `# Artifacts\n${agentArtifactGuidanceSection(chatArtifactsFolderOf(scope.chatId), tools)}`;
  }

  private async promptList(scope: ArtifactScope, branch: readonly unknown[]): Promise<string | undefined> {
    const ids = [...new Set([...await this.ownArtifactIds(scope.chatId), ...touchedArtifactIds(branch, scope.chatId)])];
    const rows: ArtifactPromptRow[] = [];
    for (const artifactId of ids) {
      if (rows.length >= MAX_PROMPT_ARTIFACTS) break;
      const folder = artifactFolderOf(artifactId);
      if (!(await exists(path.join(folder, INDEX_FILE)))) continue;
      const own = parsePageFolderId(artifactId)!.chatId === scope.chatId;
      const meta = await readArtifactMeta(folder);
      if (!own && (meta.kind !== 'meta' || meta.meta.project.key !== scope.projectKey)) continue;
      rows.push({
        title: meta.kind === 'meta' ? meta.meta.title : parsePageFolderId(artifactId)!.name,
        path: path.join(folder, INDEX_FILE),
        ...(meta.kind === 'meta' && meta.meta.imported ? { imported: true as const } : {}),
      });
    }
    return artifactListSection(rows);
  }

  /**
   * Watches `session`'s Write and Edit calls of artifact files and, as `run` reports each run ended (a stopped one too), records
   * the versions and the turn's entry.
   */
  track(session: AgentSession, run: RunLifecycle): () => void {
    const writes = this.writeListener(session, (toolCallId, write) => {
      const turn = this.turn;
      turn.pending.push(this.written(turn, toolCallId, write).catch((err: unknown) => log('[SessionArtifacts] recording the write of %s failed: %O', write.target, err)));
    });
    const unsubscribe = session.subscribe((event) => {
      writes(event);
      // a failed check's draft, once pi committed it
      const check = event.type === 'entry_appended' ? artifactCheckMessage(event.entry, false) : undefined;
      if (check) this.deps.emit(check);
      const turn = this.turn;
      if (event.type === 'message_end' && event.message.role === 'user' && turn.userMessage === undefined) {
        const message = event.message;
        turn.userMessage = message;
        // pi persists a user message right after its message_end listeners return, and emits no entry_appended for it
        queueMicrotask(() => {
          turn.userEntryId = entryIdOf(session.sessionManager.getBranch(), message);
        });
      }
    });
    // a run's end-of-turn rounds continue it, so its one agent_settled records them all
    const offRun = run.onChange((event) => {
      if (event.type === 'agent_start') this.turn.startedAt ??= Date.now();
      if (event.type !== 'agent_settled') return;
      const turn = this.turn;
      this.turn = emptyTurn();
      const nested = this.takeNestedWrites();
      // the chat and session the run ended in, read before any await, so a switch during the recording moves neither
      const ended = { sessionId: session.sessionId, scope: this.writable(), chatTitle: this.deps.chatTitle() ?? '' };
      void this.runEnded(session, ended, turn, nested).catch((err: unknown) => log("[SessionArtifacts] recording the run's artifacts failed: %O", err));
    });
    return () => {
      unsubscribe();
      offRun();
      clearApprovedWrites(session.sessionId);
      this.turn = emptyTurn();
      const left = this.takeNestedWrites();
      if (left.size === 0) return;
      const chatTitle = this.deps.chatTitle() ?? '';
      for (const [artifactId, scope] of left) void this.versionAtOnce(artifactId, { chatId: scope.chatId, chatTitle });
    };
  }

  private takeNestedWrites(): Map<string, ArtifactScope> {
    const nested = this.nestedWrites;
    this.nestedWrites = new Map();
    return nested;
  }

  /**
   * Watches a subagent's or team member's artifact writes, ImportAsset's included, as writes of the chat it was started for: an
   * artifact it starts in that chat's folder gets its meta.json, and its tab while that chat is bound. A write during that chat's
   * run joins the run's version and check; any other is versioned at once, with no turn entry and no check. Its cards and turns
   * are its own transcript's, which records no artifact turn.
   */
  trackNested(session: AgentSession): () => void {
    const started = this.writable();
    const unsubscribe = session.subscribe(this.writeListener(session, (_toolCallId, write) => {
      const scope = started ?? this.writable();
      if (scope) this.nestedWritten(scope, write);
    }));
    return () => {
      unsubscribe();
      clearApprovedWrites(session.sessionId);
    };
  }

  private nestedWritten(scope: ArtifactScope, { target, file, existed }: ApprovedArtifactWrite): void {
    const { artifactId } = file;
    const bound = this.deps.chatId() === scope.chatId;
    // a run is open from its agent_start until its agent_settled
    const inRun = bound && this.turn.startedAt !== undefined;
    const claim = (async () => {
      await this.ensureMeta(file, file.relPath.toLowerCase() === INDEX_FILE && !existed, scope);
      if (bound) await this.openAtFirstIndex(file);
    })().catch((err: unknown) => log("[SessionArtifacts] recording an agent's write of %s failed: %O", target, err));
    if (inRun) {
      this.nestedWrites.set(artifactId, scope);
      this.turn.unchecked.add(artifactId);
      this.turn.pending.push(claim);
      return;
    }
    const author: VersionAuthor = { chatId: scope.chatId, chatTitle: bound ? this.deps.chatTitle() ?? '' : '' };
    void claim.then(() => this.versionAtOnce(artifactId, author));
  }

  /** Records a version of `artifactId` outside any run's end, under the artifact's lock as every version is. */
  private async versionAtOnce(artifactId: string, author: VersionAuthor): Promise<void> {
    const record = await recordArtifactVersion(artifactId, author, 'agent').catch((err: unknown) => {
      log('[SessionArtifacts] recording a version of artifact %s failed: %O', artifactId, err);
      return undefined;
    });
    if (record?.recorded) this.deps.platform.artifactPages?.versionsChanged({ artifactId, version: record.version });
  }

  /** A listener of `session` that calls `onWritten` for each recorded write of an agent artifact file (Write, Edit, GenerateImage, ImportAsset) that ran without an error. */
  private writeListener(session: AgentSession, onWritten: (toolCallId: string, write: ApprovedArtifactWrite) => void): (event: AgentSessionEvent) => void {
    return (event) => {
      if (event.type !== 'tool_execution_end') return;
      const write = takeApprovedWrite(session.sessionId, event.toolCallId);
      if (write && !event.isError) onWritten(event.toolCallId, write);
    };
  }

  /** The meta.json of an artifact in `scope`'s chat folder, created at its first write, its title read again when its index.html is created. */
  private async ensureMeta(file: ArtifactFile, created: boolean, scope: ArtifactScope): Promise<void> {
    const parsed = parsePageFolderId(file.artifactId)!;
    if (parsed.chatId !== scope.chatId) return;
    const folder = artifactFolderOf(file.artifactId);
    const projectFolder = identityFolder(this.deps.cwd());
    const title = (await indexTitle(folder)) ?? parsed.name;
    const made = await createArtifactMeta(folder, { title, project: { key: scope.projectKey, path: projectFolder, name: path.basename(projectFolder) }, chatId: scope.chatId });
    let retitled = false;
    if (!made && created) {
      await updateArtifactMeta(folder, (current) => {
        retitled = current.title !== title;
        return retitled ? { title } : undefined;
      });
    }
    if (made || retitled) artifactListChanged([scope.projectKey]);
  }

  /** Opens the artifact's tab beside the chat at the chat's first write of its index.html. */
  private async openAtFirstIndex(file: ArtifactFile): Promise<void> {
    const { artifactId } = file;
    const host = this.deps.platform.artifactPages;
    const panelId = this.deps.panelId();
    if (file.relPath.toLowerCase() === INDEX_FILE && host && panelId !== undefined && !this.opened.has(artifactId)) {
      this.opened.add(artifactId);
      await host.open(panelId, artifactId);
    }
  }

  private async titleOf(artifactId: string): Promise<string> {
    return (await this.shownOf(artifactId)).title;
  }

  /** The title a tab or card shows, and whether the artifact came from a bundle. */
  private async shownOf(artifactId: string): Promise<{ readonly title: string; readonly imported?: true }> {
    const meta = await readArtifactMeta(artifactFolderOf(artifactId));
    if (meta.kind !== 'meta') return { title: parsePageFolderId(artifactId)!.name };
    return { title: meta.meta.title, ...(meta.meta.imported ? { imported: true as const } : {}) };
  }

  private async written(turn: TurnRecord, toolCallId: string, { target, file, existed }: ApprovedArtifactWrite): Promise<void> {
    const scope = this.writable();
    if (!scope) return;
    const { artifactId } = file;
    const created = file.relPath.toLowerCase() === INDEX_FILE && !existed;
    await this.ensureMeta(file, created, scope);
    const { title, imported } = await this.shownOf(artifactId);
    const artifact: ArtifactToolMeta = { artifactId, title, relPath: file.relPath, bytes: (await fs.stat(target)).size, created, ...(imported ? { imported } : {}) };
    this.deps.emit({ type: 'toolMetadata', toolUseId: toolCallId, metadata: { artifact } });
    const row = turn.rows.get(artifactId) ?? { created: false, added: new Set<string>(), touched: new Set<string>() };
    row.created ||= created;
    if (!existed) row.added.add(file.relPath);
    row.touched.add(file.relPath);
    turn.rows.set(artifactId, row);
    turn.unchecked.add(artifactId);
    turn.tools.push({ toolCallId, artifact });
    await this.openAtFirstIndex(file);
  }

  /**
   * A run of `ended.scope`'s chat ended: versions for the artifacts its Write and Edit calls touched, those nested agents wrote
   * during it, and the chat's own with an agent file changed since the run started (a shell's write); then the turn's entry, and
   * each card's version to the webview.
   */
  private async runEnded(session: AgentSession, ended: { readonly sessionId: string; readonly scope: ArtifactScope | undefined; readonly chatTitle: string }, turn: TurnRecord, nested: ReadonlyMap<string, ArtifactScope>): Promise<void> {
    await Promise.all(turn.pending);
    const { sessionId, scope } = ended;
    if (!scope) return;
    const changed = turn.startedAt === undefined ? [] : await this.ownChangedSince(scope.chatId, turn.startedAt - MTIME_SLACK_MS);
    const ids = [...new Set([...turn.rows.keys(), ...nested.keys(), ...changed])];
    if (ids.length === 0) return;
    const userEntryId = turn.userEntryId ?? latestUserEntryId(session.sessionManager.getBranch());
    const author: VersionAuthor = { chatId: scope.chatId, chatTitle: ended.chatTitle, ...(userEntryId !== undefined ? { userEntryId } : {}) };
    const versions = new Map<string, number>();
    for (const artifactId of ids) {
      const record = await recordArtifactVersion(artifactId, author, 'agent').catch((err: unknown) => {
        log('[SessionArtifacts] recording a version of artifact %s failed: %O', artifactId, err);
        return undefined;
      });
      if (!record) continue;
      versions.set(artifactId, record.version);
      if (record.recorded) this.deps.platform.artifactPages?.versionsChanged({ artifactId, version: record.version });
    }
    if (userEntryId === undefined) {
      log('[SessionArtifacts] a run changed artifacts with no user message on its branch, so no entry records it');
      return;
    }
    const artifacts: ArtifactTurnRow[] = [];
    for (const [artifactId, row] of turn.rows) {
      const folder = artifactFolderOf(artifactId);
      const present = new Set<string>();
      for (const relPath of row.touched) if (await exists(path.join(folder, ...relPath.split('/')))) present.add(relPath);
      const version = versions.get(artifactId);
      artifacts.push({
        artifactId,
        ...(version !== undefined ? { version } : {}),
        created: row.created,
        added: [...row.added].filter((relPath) => present.has(relPath)).slice(0, MAX_ARTIFACT_TURN_PATHS),
        removed: [...row.touched].filter((relPath) => !row.added.has(relPath) && !present.has(relPath)).slice(0, MAX_ARTIFACT_TURN_PATHS),
      });
    }
    for (const [artifactId, version] of versions) {
      if (!turn.rows.has(artifactId)) artifacts.push({ artifactId, version, created: false, added: [], removed: [] });
    }
    if (artifacts.length === 0) return;
    const tools = turn.tools.map((tool): ArtifactTurnTool => {
      const version = versions.get(tool.artifact.artifactId);
      return version === undefined ? tool : { toolCallId: tool.toolCallId, artifact: { ...tool.artifact, version } };
    });
    // the reader refuses a longer entry whole, so the run's last tools are kept
    if (artifacts.length > MAX_ARTIFACT_TURN_ROWS || tools.length > MAX_ARTIFACT_TURN_ROWS) {
      log('[SessionArtifacts] session %s keeps %d of its run\'s %d artifacts and %d of its %d tools in the entry', sessionId, Math.min(artifacts.length, MAX_ARTIFACT_TURN_ROWS), artifacts.length, Math.min(tools.length, MAX_ARTIFACT_TURN_ROWS), tools.length);
    }
    const data: ArtifactTurnData = { userEntryId, artifacts: artifacts.slice(0, MAX_ARTIFACT_TURN_ROWS), tools: tools.slice(-MAX_ARTIFACT_TURN_ROWS) };
    if (!this.deps.appendTurn(sessionId, data)) {
      log('[SessionArtifacts] session %s left the panel before its run\'s artifacts were recorded, so no entry records them', sessionId);
      return;
    }
    for (const tool of tools) if (tool.artifact.version !== undefined) this.deps.emit({ type: 'toolMetadata', toolUseId: tool.toolCallId, metadata: { artifact: tool.artifact } });
  }

  /**
   * The artifacts this run changed since its last check that the chat may open and that still have their index.html, at most
   * MAX_CHECKED_ARTIFACTS; undefined when there are none or the run already ran ARTIFACT_CHECK_ROUNDS checks.
   */
  async checkCandidates(): Promise<ArtifactCheckCandidates | undefined> {
    const turn = this.turn;
    await Promise.all(turn.pending);
    const scope = this.writable();
    if (!scope || turn.checks >= ARTIFACT_CHECK_ROUNDS) return undefined;
    // a shell's write since the last check, or since the run started; a check reads the files after its own start
    const since = turn.checkedAt ?? (turn.startedAt === undefined ? undefined : turn.startedAt - MTIME_SLACK_MS);
    for (const artifactId of since === undefined ? [] : await this.ownChangedSince(scope.chatId, since)) turn.unchecked.add(artifactId);
    const pages: { readonly artifactId: string; readonly title: string; readonly imported?: true }[] = [];
    for (const artifactId of turn.unchecked) {
      if (pages.length >= MAX_CHECKED_ARTIFACTS) break;
      if (!(await this.mayOpen(artifactId)) || !(await exists(path.join(artifactFolderOf(artifactId), INDEX_FILE)))) {
        turn.unchecked.delete(artifactId);
        continue;
      }
      pages.push({ artifactId, ...await this.shownOf(artifactId) });
    }
    if (pages.length === 0) return undefined;
    // the run these pages are of, which a session switch while they load does not change
    const taken = (artifactIds: readonly string[], ran: boolean): void => {
      for (const artifactId of artifactIds) turn.unchecked.delete(artifactId);
      turn.checkedAt = Date.now();
      if (ran) turn.checks += 1;
    };
    return { round: turn.checks + 1, pages, taken };
  }

  /** The chat's own artifacts with index.html or a file below assets/ modified at or after `since` (ms). */
  private async ownChangedSince(chatId: string, since: number): Promise<string[]> {
    const changed: string[] = [];
    for (const artifactId of await this.ownArtifactIds(chatId)) {
      if (await modifiedSince(artifactFolderOf(artifactId), since)) changed.push(artifactId);
    }
    return changed;
  }

  private author(): VersionAuthor | undefined {
    const scope = this.writable();
    return scope ? { chatId: scope.chatId, chatTitle: this.deps.chatTitle() ?? '' } : undefined;
  }

  /** The history of an artifact the chat may open, each row with its chat's current title (`chats`); undefined for one it may not. */
  async history(artifactId: string, chats: (chatIds: readonly string[]) => Promise<ReadonlyMap<string, ArtifactChat>>): Promise<ArtifactHistory | undefined> {
    if (!(await this.mayOpen(artifactId))) return undefined;
    return artifactVersionHistory(artifactId, async (chatIds) => {
      const found = await chats(chatIds);
      return new Map([...found].flatMap(([chatId, chat]) => ('title' in chat && chat.title !== undefined ? [[chatId, chat.title] as const] : [])));
    });
  }

  /** Restores version `version` of an artifact the chat may open (`restoreArtifactVersion`); 'missing' for one it may not open. */
  async restore(artifactId: string, version: number): Promise<ArtifactRestoreResult> {
    const author = this.author();
    if (!author || !(await this.mayOpen(artifactId))) return 'missing';
    const result = await restoreArtifactVersion(artifactId, version, author);
    if (result !== 'missing') this.deps.platform.artifactPages?.versionsChanged({ artifactId, version: result.version });
    return result;
  }

  /** Deletes the versions older than `olderThan` of an artifact the chat may open; 'missing' for one it may not open. */
  async pruneVersions(artifactId: string, olderThan: number): Promise<ArtifactPruneResult> {
    if (!(await this.mayOpen(artifactId))) return 'missing';
    const result = await pruneArtifactVersions(artifactId, olderThan);
    if (result === 'missing') return result;
    this.deps.platform.artifactPages?.versionsChanged({ artifactId, version: result.latest });
    return { deleted: result.deleted, bytes: result.bytes };
  }

  /** An artifact the chat may open as a bundle or a standalone page; undefined for one it may not open or that is gone. */
  async exportArtifact(artifactId: string, request: ArtifactExportRequest): Promise<{ readonly bytes: Uint8Array; readonly fileName: string } | { readonly refused: LocalizedText } | undefined> {
    if (!(await this.mayOpen(artifactId))) return undefined;
    if (request.format === 'html') return standaloneHtml(artifactId, request);
    return exportArtifactBundle(artifactId, { includeState: request.includeState, appVersion: request.appVersion, now: Date.now() });
  }

  /**
   * A bundle's summary for an import into this chat, read whole and checked (`readArtifactBundle`), with the new folder's name
   * chosen; `prepared` is what the commit writes, absent when the bundle or the chat refuses.
   */
  async prepareImport(bytes: Uint8Array, fileName: string): Promise<{ readonly summary: ArtifactImportSummary; readonly prepared?: PreparedArtifactImport }> {
    const scope = this.scope();
    if ('refused' in scope) return { summary: { kind: 'bad', cause: scope.refused } };
    const full = await chatArtifactsFull(scope.chatId);
    if (full) return { summary: { kind: 'bad', cause: full } };
    let bundle: Awaited<ReturnType<typeof readArtifactBundle>>;
    try {
      bundle = await readArtifactBundle(bytes);
    } catch (err) {
      if (!(err instanceof ArchiveRefusedError)) throw err;
      log('[SessionArtifacts] chat %s refused a bundle: %s', scope.chatId, err.reason);
      return { summary: { kind: 'bad', cause: err.text } };
    }
    if ('kind' in bundle) return { summary: bundle };
    const name = importedName(bundle.title, 'artifact');
    const title = bundle.title || name;
    const summary: ArtifactBundleSummary = {
      kind: 'artifact', title, versions: bundle.manifests.length, size: bytes.length, exportedAt: bundle.exportedAt, appVersion: bundle.appVersion,
      includesState: bundle.state !== undefined, tools: bundle.tools, chatId: scope.chatId, name, folder: artifactFolderOf(pageFolderId(scope.chatId, name)!),
    };
    const file = visibleText(path.posix.basename(fileName.replaceAll('\\', '/'))).slice(0, MAX_BUNDLE_FILE_NAME_CHARS);
    return { summary, prepared: { chatId: scope.chatId, name, file, bundle } };
  }

  /** Writes a prepared bundle as a new artifact of this chat; undefined when the chat now writes another folder or none. */
  async commitImport(prepared: PreparedArtifactImport): Promise<ArtifactImportCommit> {
    const scope = this.writable();
    if (!scope || scope.chatId !== prepared.chatId) return undefined;
    const projectFolder = identityFolder(this.deps.cwd());
    return commitArtifactBundle(prepared.bundle, {
      chatId: scope.chatId, name: prepared.name, project: { key: scope.projectKey, path: projectFolder, name: path.basename(projectFolder) },
      author: { chatId: scope.chatId, chatTitle: this.deps.chatTitle() ?? '' }, file: prepared.file, now: Date.now(),
    });
  }

  /** The user's editor saved `filePath`: an agent file of an artifact the chat may open records a version of the user's. */
  async userSaved(filePath: string): Promise<void> {
    const file = agentArtifactFileOf(filePath);
    const author = this.author();
    if (!file || !author || !(await this.mayOpen(file.artifactId))) return;
    const record = await recordArtifactVersion(file.artifactId, author, 'user');
    if (record?.recorded) this.deps.platform.artifactPages?.versionsChanged({ artifactId: file.artifactId, version: record.version });
  }

  private async ownArtifactIds(chatId: string): Promise<string[]> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(chatArtifactsFolderOf(chatId), { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return entries.flatMap((entry) => {
      const artifactId = entry.isDirectory() ? pageFolderId(chatId, entry.name) : undefined;
      return artifactId === undefined ? [] : [artifactId];
    }).sort();
  }
}

/** Whether `folder`'s index.html or a file below its assets/ was modified at or after `since` (ms); links are not followed. */
async function modifiedSince(folder: string, since: number): Promise<boolean> {
  const newer = async (target: string): Promise<boolean> => {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw err;
    }
    if (stat.isFile()) return stat.mtimeMs >= since;
    if (!stat.isDirectory()) return false;
    for (const name of await fs.readdir(target)) if (await newer(path.join(target, name))) return true;
    return false;
  };
  return (await newer(path.join(folder, INDEX_FILE))) || newer(path.join(folder, ASSETS_DIR));
}

/** The id of the entry `branch` holds `message` in, found by identity, since pi persists the delivered object itself. */
function entryIdOf(branch: readonly unknown[], message: unknown): string | undefined {
  for (let at = branch.length - 1; at >= 0; at--) {
    const entry = branch[at] as { type?: string; id?: string; message?: unknown };
    if (entry.type === 'message' && entry.message === message && typeof entry.id === 'string') return entry.id;
  }
  return undefined;
}

function latestUserEntryId(branch: readonly unknown[]): string | undefined {
  for (let at = branch.length - 1; at >= 0; at--) {
    const entry = branch[at] as { type?: string; id?: string; message?: { role?: string } };
    if (entry.type === 'message' && entry.message?.role === 'user' && typeof entry.id === 'string') return entry.id;
  }
  return undefined;
}
