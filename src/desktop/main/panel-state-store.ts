import * as fs from 'node:fs';
import * as path from 'node:path';
import { jsonConfigWritesSettled, writeJsonConfig } from '../../core/config/json-config-write';
import { MAX_BROWSER_URL_LENGTH } from '../../shared/typed-address';
import { MAX_ARTIFACT_TABS, MAX_DESIGN_TABS, MAX_DESIGN_WIDTH, MAX_ID_LENGTH, MIN_DESIGN_WIDTH } from '../preload/shell-channels';
import { DESIGN_NAME, isDesignId } from '../../shared/design-paths';
import { isArtifactId } from '../../shared/types/artifacts';
import { hasUnsafeWindowsSegment, isRelativeFilePath } from '../../shared/relative-path';
import { restoredWorkspaceFolderKey } from '../../shared/restored-folder-key';
import { isImageBlock, type UserContentBlock } from '../../shared/types/content';
import { isUuid } from '../../shared/uuid';
import { isWorktreeId } from '../../shared/worktree-id';
import { EFFORT_LEVELS } from '../../shared/types/constants';
import { PERMISSION_MODES, type PermissionMode } from '../../shared/types/settings';
import type { ChatSetup } from '../core-protocol';
import type { KeptSetup } from './saved-setups';

const SCHEMA_VERSION = 2;
const LEGACY_SCHEMA_VERSION = 1;
export const PANEL_STATE_FILE = 'panels.json';

// A chat's browser pages: their addresses in tab order and the one its tabs show first.
export interface PersistedPages {
  readonly pages: readonly string[];
  // each page's id (BrowserTabs), index-aligned with pages; absent in a file written before pages had one
  readonly ids?: readonly string[];
  // index into pages
  readonly activePage?: number;
}

export const NO_PAGES: PersistedPages = { pages: [] };

// A design chat's preview tab (PD-33): a screen of its design, with the width, state and provenance the user chose.
export interface PersistedDesignTab {
  // the tab's own id (DesignPreviews), since two tabs may show one screen and a link moves a tab to another
  readonly id?: string;
  readonly designId: string;
  readonly relPath: string;
  readonly width?: number;
  readonly state?: string;
  readonly provenance?: boolean;
}

// A local chat's artifact tab, which it hosts.
export interface PersistedArtifactTab {
  readonly artifactId: string;
}

// A loaded chat and its browser pages.
export interface PersistedChat {
  readonly panelId: string;
  readonly state: unknown;
  readonly browser: PersistedPages;
  // optional version 2 fields, as lastChats is: an older build ignores them and drops them at its next write
  readonly designTabs?: readonly PersistedDesignTab[];
  readonly artifactTabs?: readonly PersistedArtifactTab[];
  // the first prompt the chat held for its worktree when the window closed (rule 6), which the next start puts in its composer
  readonly heldPrompt?: readonly UserContentBlock[];
  // a new chat the pool unloaded idle (ParkedChats), which stays listed and keeps this entry until it is closed; epoch ms
  readonly parked?: true;
  readonly parkedAt?: number;
  // the live chat worktree a parked chat worked in, where it starts again
  readonly worktreeId?: string;
  // a new chat's setup, mode and YOLO (only while on) while it has no stored session (KeptSetup)
  readonly setup?: ChatSetup;
  readonly permissionMode?: PermissionMode;
  readonly dangerouslySkipPermissions?: true;
}

// A setup's model or start ref; a longer one is dropped.
const MAX_SETUP_TEXT = 1024;

const setupText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_SETUP_TEXT;

/** A saved ChatSetup rebuilt from its own fields, each malformed one dropped; undefined when none is left. */
export function parseSavedSetup(raw: unknown): ChatSetup | undefined {
  if (!isRecord(raw)) return undefined;
  const optIn = field(raw, 'worktreeOptIn');
  const startRef = isRecord(optIn) ? field(optIn, 'startRef') : undefined;
  const bringChanges = isRecord(optIn) ? field(optIn, 'bringChanges') : undefined;
  const model = field(raw, 'model');
  const effort = field(raw, 'effort');
  const thinkingDisabled = field(raw, 'thinkingDisabled');
  const setup: ChatSetup = {
    ...(setupText(startRef) && typeof bringChanges === 'boolean' ? { worktreeOptIn: { startRef, bringChanges } } : {}),
    ...(setupText(model) ? { model } : {}),
    ...((EFFORT_LEVELS as readonly unknown[]).includes(effort) ? { effort: effort as NonNullable<ChatSetup['effort']> } : {}),
    ...(typeof thinkingDisabled === 'boolean' ? { thinkingDisabled } : {}),
  };
  return Object.keys(setup).length > 0 ? setup : undefined;
}

export function parseSavedMode(raw: unknown): PermissionMode | undefined {
  return (PERMISSION_MODES as readonly unknown[]).includes(raw) ? raw as PermissionMode : undefined;
}

// A parked chat's time, 0 when the file holds none it can read.
export function parseParkedAt(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

// Characters of a kept held prompt, images' base64 included; a larger one is not kept.
export const MAX_HELD_PROMPT_CHARS: number = 32 * 1024 * 1024;

// The selected project and, within it, the selected chat: its loaded panel and the session file it is bound to.
export interface PersistedSelection {
  readonly projectKey: string;
  readonly sessionId?: string;
  readonly panelId?: string;
}

const PANEL_ID = /^[A-Za-z0-9-]+$/;

interface ParsedPanels {
  readonly chats: PersistedChat[];
  readonly selected: PersistedSelection | undefined;
  readonly lastChats: PersistedSelection[];
}

const EMPTY: ParsedPanels = { chats: [], selected: undefined, lastChats: [] };

type Log = (line: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

// The page ids, unless they are not one distinct UUID per saved page, which drops them all.
function parsePageIds(rawIds: unknown, rawPages: readonly unknown[], panelId: string, log: Log): readonly string[] | undefined {
  if (rawIds === undefined) return undefined;
  if (Array.isArray(rawIds) && rawIds.length === rawPages.length && (rawIds as unknown[]).every(isUuid) && new Set(rawIds).size === rawIds.length) return rawIds as string[];
  log(`[panels] chat ${panelId}: dropping malformed page ids`);
  return undefined;
}

function parsePages(rawPages: unknown, rawActive: unknown, rawIds: unknown, panelId: string, log: Log): PersistedPages {
  if (rawPages === undefined) return { pages: [] };
  if (!Array.isArray(rawPages)) {
    log(`[panels] chat ${panelId}: dropping malformed browser pages`);
    return { pages: [] };
  }
  const savedIds = parsePageIds(rawIds, rawPages as unknown[], panelId, log);
  const pages: string[] = [];
  const ids: string[] = [];
  let activePage: number | undefined;
  for (const [index, url] of (rawPages as unknown[]).entries()) {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_BROWSER_URL_LENGTH) {
      log(`[panels] chat ${panelId}: dropping a browser page with a malformed address`);
      continue;
    }
    if (index === rawActive) activePage = pages.length;
    pages.push(url);
    if (savedIds) ids.push(savedIds[index]!);
  }
  return { pages, ...(savedIds ? { ids } : {}), ...(activePage !== undefined ? { activePage } : {}) };
}

function chatEntry(panelId: string, state: unknown, browser: PersistedPages, heldPrompt?: readonly UserContentBlock[], designTabs?: readonly PersistedDesignTab[], artifactTabs?: readonly PersistedArtifactTab[]): PersistedChat {
  return {
    panelId,
    state: state ?? null,
    browser,
    ...(heldPrompt ? { heldPrompt } : {}),
    ...(designTabs && designTabs.length > 0 ? { designTabs } : {}),
    ...(artifactTabs && artifactTabs.length > 0 ? { artifactTabs } : {}),
  };
}

// The first MAX_ARTIFACT_TABS entries; one whose id is no artifact id, or that repeats an earlier one, is dropped.
function parseArtifactTabs(raw: unknown, panelId: string, log: Log): PersistedArtifactTab[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    log(`[panels] chat ${panelId}: dropping malformed artifact tabs`);
    return [];
  }
  const tabs: PersistedArtifactTab[] = [];
  for (const entry of (raw as unknown[]).slice(0, MAX_ARTIFACT_TABS)) {
    const artifactId = isRecord(entry) ? field(entry, 'artifactId') : undefined;
    if (isArtifactId(artifactId) && !tabs.some((tab) => tab.artifactId === artifactId)) tabs.push({ artifactId });
    else log(`[panels] chat ${panelId}: dropping a malformed artifact tab`);
  }
  return tabs;
}

// relPath's length bound is isRelativeFilePath's; a malformed width, state or provenance drops only that field
function parseDesignTab(raw: unknown): PersistedDesignTab | undefined {
  if (!isRecord(raw)) return undefined;
  const designId = field(raw, 'designId');
  const relPath = field(raw, 'relPath');
  if (typeof designId !== 'string' || !isDesignId(designId)) return undefined;
  if (!isRelativeFilePath(relPath) || hasUnsafeWindowsSegment(relPath)) return undefined;
  const rawWidth = field(raw, 'width');
  const rawState = field(raw, 'state');
  const width = typeof rawWidth === 'number' && Number.isInteger(rawWidth) && rawWidth >= MIN_DESIGN_WIDTH && rawWidth <= MAX_DESIGN_WIDTH ? rawWidth : undefined;
  const state = typeof rawState === 'string' && DESIGN_NAME.test(rawState) ? rawState : undefined;
  const provenance = field(raw, 'provenance') === true;
  const id = field(raw, 'id');
  return { ...(isUuid(id) ? { id } : {}), designId, relPath, ...(width !== undefined ? { width } : {}), ...(state !== undefined ? { state } : {}), ...(provenance ? { provenance } : {}) };
}

// A tab whose id is malformed or repeats an earlier tab's keeps its place without one.
function parseDesignTabs(raw: unknown, panelId: string, log: Log): PersistedDesignTab[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    log(`[panels] chat ${panelId}: dropping malformed design tabs`);
    return [];
  }
  const tabs: PersistedDesignTab[] = [];
  for (const entry of (raw as unknown[]).slice(0, MAX_DESIGN_TABS)) {
    const parsed = parseDesignTab(entry);
    if (!parsed) {
      log(`[panels] chat ${panelId}: dropping a malformed design tab`);
      continue;
    }
    const { id, ...tab } = parsed;
    const keepsId = id !== undefined && !tabs.some((other) => other.id === id);
    tabs.push(keepsId ? parsed : tab);
    if (!keepsId && field(entry as Record<string, unknown>, 'id') !== undefined) log(`[panels] chat ${panelId}: dropping the malformed id of a design tab`);
  }
  return tabs;
}

// A block rebuilt from its own fields only; undefined for anything but a text or base64 image block.
function contentBlock(value: unknown): UserContentBlock | undefined {
  if (isRecord(value) && value['type'] === 'text' && typeof value['text'] === 'string') return { type: 'text', text: value['text'] };
  if (!isImageBlock(value)) return undefined;
  const image: UserContentBlock = { type: 'image', source: { type: 'base64', media_type: value.source.media_type, data: value.source.data } };
  // the only origin core knows (withKnownImageOrigins): a design preview's Screenshot, never saved as a design reference
  return (value as { readonly origin?: unknown }).origin === 'designPreview' ? { ...image, origin: 'designPreview' } : image;
}

/** A held prompt as text and base64 image blocks within MAX_HELD_PROMPT_CHARS; undefined for anything else. */
export function parseHeldPrompt(raw: unknown): readonly UserContentBlock[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const blocks = (raw as unknown[]).map(contentBlock);
  if (!blocks.every((block): block is UserContentBlock => block !== undefined)) return undefined;
  return JSON.stringify(blocks).length <= MAX_HELD_PROMPT_CHARS ? blocks : undefined;
}

function parsePanelId(entry: Record<string, unknown>, log: Log): string | undefined {
  const panelId = field(entry, 'panelId');
  if (typeof panelId === 'string' && PANEL_ID.test(panelId) && panelId.length <= MAX_ID_LENGTH) return panelId;
  log('[panels] dropping a chat with a malformed panel id');
  return undefined;
}

// The webview state is a plain object (session id, folder key) or null.
function parseState(raw: unknown, panelId: string, log: Log): unknown {
  if (raw === undefined || raw === null || isRecord(raw)) return raw ?? null;
  log(`[panels] chat ${panelId}: dropping a malformed webview state`);
  return null;
}

function stateString(state: unknown, key: string): string | undefined {
  if (!isRecord(state)) return undefined;
  const value = field(state, key);
  return isKey(value) ? value : undefined;
}

// a stored chat, which restores from its session: never parked, and with no new chat's setup, mode or YOLO
const namesSession = (chat: PersistedChat): boolean => stateString(chat.state, 'sessionId') !== undefined;
const withoutKeptSetup = ({ setup: _setup, permissionMode: _mode, dangerouslySkipPermissions: _yolo, ...rest }: PersistedChat): PersistedChat => rest;

// noun names the entry in log lines, adjective its chat
const SELECTION = { noun: 'selection', adjective: 'selected' };
const LAST_CHAT = { noun: 'last chat', adjective: 'last viewed' };

function parseSelection(raw: unknown, chats: readonly PersistedChat[], log: Log, names = SELECTION): PersistedSelection | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || !isKey(field(raw, 'projectKey'))) {
    log(`[panels] ignoring a malformed ${names.noun}`);
    return undefined;
  }
  const sessionId = field(raw, 'sessionId');
  const panelId = field(raw, 'panelId');
  if (sessionId !== undefined && !isKey(sessionId)) log(`[panels] ignoring a malformed ${names.adjective} session id`);
  if (panelId !== undefined && !(isKey(panelId) && chats.some((chat) => chat.panelId === panelId))) log(`[panels] ignoring a ${names.adjective} chat that is not saved`);
  return {
    projectKey: field(raw, 'projectKey') as string,
    ...(isKey(sessionId) ? { sessionId } : {}),
    ...(isKey(panelId) && chats.some((chat) => chat.panelId === panelId) ? { panelId } : {}),
  };
}

// One entry per project, naming a session, a saved chat, or neither once its last viewed chat is gone (LastChats). A version
// 2 field, never a bump: v3.7.0 ignores the key, and would ignore a version 3 file whole, every saved chat with it.
function parseLastChats(raw: unknown, chats: readonly PersistedChat[], log: Log): PersistedSelection[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    log('[panels] ignoring malformed last chats');
    return [];
  }
  const entries: PersistedSelection[] = [];
  for (const entry of raw as unknown[]) {
    const parsed = parseSelection(entry, chats, log, LAST_CHAT);
    if (!parsed || entries.some((kept) => kept.projectKey === parsed.projectKey)) continue;
    entries.push(parsed);
  }
  return entries;
}

function parseV2(file: Record<string, unknown>, log: Log): ParsedPanels {
  const rawChats = field(file, 'chats');
  if (!Array.isArray(rawChats)) {
    log(`[panels] ignoring ${PANEL_STATE_FILE}: no chat list`);
    return EMPTY;
  }
  const chats: PersistedChat[] = [];
  for (const entry of rawChats as unknown[]) {
    if (!isRecord(entry)) {
      log('[panels] dropping a malformed chat');
      continue;
    }
    const panelId = parsePanelId(entry, log);
    if (panelId === undefined || chats.some((chat) => chat.panelId === panelId)) continue;
    const pages = parsePages(field(entry, 'pages'), field(entry, 'activePage'), field(entry, 'pageIds'), panelId, log);
    const rawHeld = field(entry, 'heldPrompt');
    const heldPrompt = parseHeldPrompt(rawHeld);
    if (rawHeld !== undefined && !heldPrompt) log(`[panels] chat ${panelId}: dropping a malformed held prompt`);
    const chat = chatEntry(panelId, parseState(field(entry, 'state'), panelId, log), pages, heldPrompt, parseDesignTabs(field(entry, 'designTabs'), panelId, log), parseArtifactTabs(field(entry, 'artifactTabs'), panelId, log));
    if (namesSession(chat)) {
      chats.push(chat);
      continue;
    }
    const setup = parseSavedSetup(field(entry, 'setup'));
    const permissionMode = parseSavedMode(field(entry, 'permissionMode'));
    chats.push({
      ...chat,
      ...(field(entry, 'parked') === true ? { parked: true as const, parkedAt: parseParkedAt(field(entry, 'parkedAt')), ...(isWorktreeId(field(entry, 'worktreeId')) ? { worktreeId: field(entry, 'worktreeId') as string } : {}) } : {}),
      ...(setup ? { setup } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      // YOLO is kept only beside a mode, which restoredPermissions needs
      ...(permissionMode && field(entry, 'dangerouslySkipPermissions') === true ? { dangerouslySkipPermissions: true as const } : {}),
    });
  }
  return { chats, selected: parseSelection(field(file, 'selected'), chats, log), lastChats: parseLastChats(field(file, 'lastChats'), chats, log) };
}

// v1 held chat tabs in strip order and the selected tab; tabs become chats and the selected tab the selected chat.
function parseV1(file: Record<string, unknown>, log: Log): ParsedPanels {
  const rawPanels = field(file, 'panels');
  if (!Array.isArray(rawPanels)) {
    log(`[panels] ignoring ${PANEL_STATE_FILE}: no tab list`);
    return EMPTY;
  }
  const chats: PersistedChat[] = [];
  for (const entry of rawPanels as unknown[]) {
    if (!isRecord(entry)) {
      log('[panels] dropping a malformed tab');
      continue;
    }
    const panelId = parsePanelId(entry, log);
    if (panelId === undefined || chats.some((chat) => chat.panelId === panelId)) continue;
    if (field(entry, 'kind') !== 'chat') {
      log(`[panels] dropping tab ${panelId}: not a chat tab`);
      continue;
    }
    const pane = field(entry, 'pane');
    const paneRecord = isRecord(pane) ? pane : {};
    if (pane !== undefined && !isRecord(pane)) log(`[panels] chat ${panelId}: dropping a malformed browser pane`);
    const pages = parsePages(field(paneRecord, 'pages'), field(paneRecord, 'activePage'), undefined, panelId, log);
    chats.push(chatEntry(panelId, parseState(field(entry, 'state'), panelId, log), pages));
  }
  const selectedId = field(file, 'selectedPanelId');
  const selectedChat = chats.find((chat) => chat.panelId === selectedId);
  const projectKey = stateString(selectedChat?.state, 'workspaceFolderKey');
  const sessionId = stateString(selectedChat?.state, 'sessionId');
  const selected: PersistedSelection | undefined = selectedChat && projectKey !== undefined
    ? { projectKey, panelId: selectedChat.panelId, ...(sessionId !== undefined ? { sessionId } : {}) }
    : undefined;
  log(`[panels] migrated ${PANEL_STATE_FILE} from version ${LEGACY_SCHEMA_VERSION} (${chats.length} chats)`);
  return { chats, selected, lastChats: [] };
}

export function parsePanels(text: string, log: Log): ParsedPanels {
  const parsed: unknown = JSON.parse(text);
  const version = isRecord(parsed) ? field(parsed, 'version') : undefined;
  if (isRecord(parsed) && version === SCHEMA_VERSION) return parseV2(parsed, log);
  if (isRecord(parsed) && version === LEGACY_SCHEMA_VERSION) return parseV1(parsed, log);
  log(`[panels] ignoring ${PANEL_STATE_FILE}: unknown schema`);
  return EMPTY;
}

// Loaded chats with each one's webview state and browser pages, the selection and each local project's last chat, under
// userData; a relaunch restores them.
export class PanelStateStore {
  private readonly filePath: string;
  private readonly chats = new Map<string, PersistedChat>();
  private selection: PersistedSelection | undefined;
  private lastChatEntries: readonly PersistedSelection[] = [];
  private sealed = false;
  // the batch under way, which writes once at its end when anything inside it changed
  private batching: { changed: boolean } | undefined;
  // the queued write not yet rendered: it renders the state as it is when it runs, so changes made meanwhile join it
  private queuedWrite: object | undefined;
  private readonly log: Log;

  constructor(userDataDir: string, log: Log) {
    this.filePath = path.join(userDataDir, PANEL_STATE_FILE);
    this.log = log;
    let text: string | undefined;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (text === undefined) return;
    try {
      const parsed = parsePanels(text, log);
      for (const chat of parsed.chats) this.chats.set(chat.panelId, chat);
      this.selection = parsed.selected;
      this.lastChatEntries = parsed.lastChats;
    } catch (err) {
      log(`[panels] ignoring unreadable ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  list(): readonly PersistedChat[] {
    return [...this.chats.values()];
  }

  get(panelId: string): PersistedChat | undefined {
    return this.chats.get(panelId);
  }

  selected(): PersistedSelection | undefined {
    return this.selection;
  }

  /** The chat last viewed in each local project, as the last write gave them. */
  lastChats(): readonly PersistedSelection[] {
    return this.lastChatEntries;
  }

  /** Replaces every project's last chat; a panel id the store does not hold is dropped, as a read drops it. */
  setLastChats(entries: readonly PersistedSelection[]): void {
    if (this.sealed) return;
    this.lastChatEntries = entries.map(({ projectKey, sessionId, panelId }) => {
      const saved = panelId !== undefined && this.chats.has(panelId) ? panelId : undefined;
      return { projectKey, ...(sessionId !== undefined ? { sessionId } : {}), ...(saved !== undefined ? { panelId: saved } : {}) };
    });
    this.persist();
  }

  /**
   * A closing window, a quit's included, seals the store, as VS Code saves its window state on onBeforeShutdown and a
   * closing window does not rewrite it: until unseal, nothing changes in memory or on disk.
   */
  seal(): void {
    this.sealed = true;
  }

  // A window opened again after a close.
  unseal(): void {
    this.sealed = false;
  }

  // A new chat starts with no pages; an existing one keeps its pages and design tabs.
  set(chat: { readonly panelId: string; readonly state: unknown }): void {
    if (this.sealed) return;
    const existing = this.chats.get(chat.panelId);
    // a parked chat lists under its saved folder, which a page that has not heard its folder yet posts none of
    const folder = existing?.parked && restoredWorkspaceFolderKey(chat.state) === undefined ? restoredWorkspaceFolderKey(existing.state) : undefined;
    const state = folder === undefined ? chat.state : { ...(isRecord(chat.state) ? chat.state : {}), workspaceFolderKey: folder };
    const next: PersistedChat = { ...existing, panelId: chat.panelId, state, browser: existing?.browser ?? NO_PAGES };
    this.chats.set(chat.panelId, namesSession(next) ? withoutKeptSetup(next) : next);
    this.persist();
  }

  // Ignored for a chat the store does not hold.
  setDesignTabs(panelId: string, designTabs: readonly PersistedDesignTab[]): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat) return;
    const { designTabs: _replaced, ...rest } = chat;
    this.chats.set(panelId, { ...rest, ...(designTabs.length > 0 ? { designTabs: designTabs.slice(0, MAX_DESIGN_TABS) } : {}) });
    this.persist();
  }

  // Ignored for a chat the store does not hold.
  setArtifactTabs(panelId: string, artifactTabs: readonly PersistedArtifactTab[]): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat) return;
    const { artifactTabs: _replaced, ...rest } = chat;
    this.chats.set(panelId, { ...rest, ...(artifactTabs.length > 0 ? { artifactTabs: artifactTabs.slice(0, MAX_ARTIFACT_TABS) } : {}) });
    this.persist();
  }

  // Ignored for a chat the store does not hold; undefined clears it once the next start put it back in the composer.
  setHeldPrompt(panelId: string, heldPrompt: readonly UserContentBlock[] | undefined): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat || (chat.heldPrompt === undefined && heldPrompt === undefined)) return;
    const { heldPrompt: _dropped, ...rest } = chat;
    const kept = heldPrompt === undefined ? undefined : parseHeldPrompt(heldPrompt);
    if (heldPrompt !== undefined && !kept) this.log(`[panels] chat ${panelId}: not keeping a held prompt larger than ${MAX_HELD_PROMPT_CHARS} characters`);
    this.chats.set(panelId, { ...rest, ...(kept ? { heldPrompt: kept } : {}) });
    this.persist();
  }

  /** A new chat the pool unloads idle stays saved, so the Chats list shows it and a relaunch keeps it; ignored for a chat it does not hold. */
  park(panelId: string, at: number, worktreeId?: string): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat || namesSession(chat)) return;
    this.chats.set(panelId, { ...chat, parked: true, parkedAt: at, ...(worktreeId !== undefined ? { worktreeId } : {}) });
    this.persist();
  }

  // The chat is loaded again; its entry stays as any loaded chat's.
  unpark(panelId: string): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat?.parked) return;
    const { parked: _parked, parkedAt: _at, worktreeId: _worktree, ...rest } = chat;
    this.chats.set(panelId, rest);
    this.persist();
  }

  // A new chat's setup, mode and YOLO to keep, as its core published them or its parking kept them, none once its state names a
  // stored session; ignored for a chat it does not hold.
  setSetup(panelId: string, kept: KeptSetup): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat) return;
    const stored = namesSession(chat);
    const setup = kept.setup === undefined || stored ? undefined : parseSavedSetup(kept.setup);
    const mode = stored ? undefined : kept.permissionMode;
    const yolo = mode !== undefined && kept.dangerouslySkipPermissions === true;
    if (JSON.stringify(chat.setup) === JSON.stringify(setup) && chat.permissionMode === mode && (chat.dangerouslySkipPermissions === true) === yolo) return;
    this.chats.set(panelId, { ...withoutKeptSetup(chat), ...(setup ? { setup } : {}), ...(mode ? { permissionMode: mode } : {}), ...(yolo ? { dangerouslySkipPermissions: true as const } : {}) });
    this.persist();
  }

  // Ignored for a chat the store does not hold.
  setPages(panelId: string, browser: PersistedPages): void {
    if (this.sealed) return;
    const chat = this.chats.get(panelId);
    if (!chat) return;
    this.chats.set(panelId, { ...chat, browser });
    this.persist();
  }

  delete(panelId: string): void {
    if (this.sealed || !this.chats.delete(panelId)) return;
    if (this.selection?.panelId === panelId) {
      const { projectKey, sessionId } = this.selection;
      this.selection = { projectKey, ...(sessionId !== undefined ? { sessionId } : {}) };
    }
    this.lastChatEntries = this.lastChatEntries.map((entry) => {
      if (entry.panelId !== panelId) return entry;
      return { projectKey: entry.projectKey, ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}) };
    });
    this.persist();
  }

  select(selection: PersistedSelection): void {
    if (this.sealed) return;
    const current = this.selection;
    if (current?.projectKey === selection.projectKey && current.sessionId === selection.sessionId && current.panelId === selection.panelId) return;
    this.selection = {
      projectKey: selection.projectKey,
      ...(selection.sessionId !== undefined ? { sessionId: selection.sessionId } : {}),
      ...(selection.panelId !== undefined ? { panelId: selection.panelId } : {}),
    };
    this.persist();
  }

  /**
   * A relocated project's key: each saved chat of `fromKey` and the selection move to `toKey`; its last chat moves too, unless
   * `toKey` has one already (a merge keeps the target's). A second call changes nothing.
   */
  relocate(fromKey: string, toKey: string): void {
    if (this.sealed) return;
    this.batch(() => {
      for (const chat of this.chats.values()) {
        if (!isRecord(chat.state) || field(chat.state, 'workspaceFolderKey') !== fromKey) continue;
        this.chats.set(chat.panelId, { ...chat, state: { ...chat.state, workspaceFolderKey: toKey } });
        this.persist();
      }
      if (this.selection?.projectKey === fromKey) {
        this.selection = { ...this.selection, projectKey: toKey };
        this.persist();
      }
      if (this.lastChatEntries.some((entry) => entry.projectKey === fromKey)) {
        const targetKept = this.lastChatEntries.some((entry) => entry.projectKey === toKey);
        this.lastChatEntries = this.lastChatEntries.flatMap((entry) => {
          if (entry.projectKey !== fromKey) return [entry];
          return targetKept ? [] : [{ ...entry, projectKey: toKey }];
        });
        this.persist();
      }
    });
  }

  /** Runs change, landing every change it makes in one write of the file, since each write holds every chat's state. */
  batch(change: () => void): void {
    if (this.batching) return change();
    const batching = { changed: false };
    this.batching = batching;
    try {
      change();
    } finally {
      this.batching = undefined;
      if (batching.changed) this.persist();
    }
  }

  /** Settles once every write to the file, one queued meanwhile included, has landed or failed; a quit awaits it. */
  flush(): Promise<void> {
    return jsonConfigWritesSettled(this.filePath);
  }

  private persist(): void {
    if (this.batching) {
      this.batching.changed = true;
      return;
    }
    if (this.queuedWrite) return;
    const write = {};
    this.queuedWrite = write;
    const settle = (): void => {
      if (this.queuedWrite === write) this.queuedWrite = undefined;
    };
    void writeJsonConfig(this.filePath, () => {
      settle();
      return `${JSON.stringify(this.snapshot(), null, 2)}\n`;
    }).catch((err: unknown) => {
      this.log(`[panels] failed to write ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(settle);
  }

  private snapshot(): unknown {
    return {
      version: SCHEMA_VERSION,
      ...(this.selection !== undefined ? { selected: this.selection } : {}),
      ...(this.lastChatEntries.length > 0 ? { lastChats: this.lastChatEntries } : {}),
      chats: this.list().map((chat) => ({
        panelId: chat.panelId,
        state: chat.state,
        pages: chat.browser.pages,
        ...(chat.browser.ids && chat.browser.ids.length > 0 ? { pageIds: chat.browser.ids } : {}),
        ...(chat.browser.activePage !== undefined ? { activePage: chat.browser.activePage } : {}),
        ...(chat.heldPrompt ? { heldPrompt: chat.heldPrompt } : {}),
        ...(chat.designTabs ? { designTabs: chat.designTabs } : {}),
        ...(chat.artifactTabs ? { artifactTabs: chat.artifactTabs } : {}),
        ...(chat.parked ? { parked: true, parkedAt: chat.parkedAt ?? 0, ...(chat.worktreeId !== undefined ? { worktreeId: chat.worktreeId } : {}) } : {}),
        ...(chat.setup ? { setup: chat.setup } : {}),
        ...(chat.permissionMode ? { permissionMode: chat.permissionMode } : {}),
        ...(chat.dangerouslySkipPermissions ? { dangerouslySkipPermissions: true } : {}),
      })),
    };
  }
}
