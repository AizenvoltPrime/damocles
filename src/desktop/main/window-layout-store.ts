import * as fs from 'node:fs';
import * as path from 'node:path';
import { jsonConfigWritesSettled, writeJsonConfig } from '../../core/config/json-config-write';
import {
  DEFAULT_DOCK_LAYOUT,
  DEFAULT_GRID_LAYOUT,
  MAX_SHELL_COORDINATE,
  MIN_SECTION_SIZE,
  isSidebarWidth,
  SIDEBAR_SECTIONS,
  type ShellDockLayout,
  type ShellGridLayout,
  type ShellGridSizes,
  type ShellLayout,
  type ShellSectionLayout,
  type ShellSidebarLayout,
  MAX_ID_LENGTH,
  MAX_RELATIVE_PATH_LENGTH,
  type FileRef,
  MAX_SEARCH_VIEW_STATES,
  MAX_EXPANDED_REPOSITORY_ROWS,
  MAX_REPOSITORY_ROW_ID_LENGTH,
  boundRepositoryViewStates,
  boundGraphChoices,
  MAX_GRAPH_CHOICE_REFS,
  MAX_GRAPH_REF_LENGTH,
  MAX_GRAPH_ROOT_LENGTH,
  type GraphRefChoice,
  EMPTY_SEARCH_HISTORY,
  type SearchEditorConfig,
  type SearchHistory,
  type SearchViewState,
  SCM_SORT_KEYS,
  SCM_VIEW_MODES,
  type ScmViewOptions,
  boundFoldedGroups,
  CHAT_GROUPINGS,
  type ShellChatGrouping,
  boundFilesViewStates,
  type FilesViewState,
  type ShellLayoutScope,
  type ShellViewState,
  type ShellViewStateSave,
  type ViewStateKind,
  VIEW_STATE_KINDS,
} from '../preload/shell-channels';
import { arrangementOfDock, dockFromSections, SECTION_TOOLS, type SectionTool } from '../preload/sidebar-dock';
import {
  parseArrangementDock,
  parseGridLayout as parseArrangementGridLayout,
  parseGridSizes as parseArrangementGridSizes,
  parseSectionOrder as parseArrangementSectionOrder,
} from '../../shared/themes/arrangement';
import { MAX_CONTEXT_LINES, MAX_REPLACEMENT_LENGTH, MAX_SEARCH_GLOBS_LENGTH, MAX_SEARCH_HISTORY, MAX_SEARCH_PATTERN_LENGTH } from '../../shared/text-search';
import { SEARCH_DEFAULT_VIEW_MODES } from '../local-services/desktop-configuration';
import { isRelativeFilePath } from '../../shared/relative-path';
import { authorityKeyOfProject, isAbsoluteFolderKey, isInsideFolder, movedWithFolder } from '../../shared/project-location';
import { isUuid } from '../../shared/uuid';
import { parseRootKey, rootKey } from '../preload/folder-root';
import {
  MAX_RECENT_FILES,
  MAX_TAB_ORDER_KEY_LENGTH,
  MAX_TAB_ORDER_KEYS,
  isOwnedKind,
  rekeyedTab,
  savedTabKey,
  type OwnedTab,
  type PersistedEditor,
  type PersistedTab,
  type SavedRef,
  type SavedRepo,
  type SavedScmChanges,
  type SavedScmDiff,
} from './editor-pane';
import {
  clampListWidth,
  DEFAULT_PERSISTED_TERMINALS,
  equalPaneSizes,
  isTerminalColor,
  isTerminalCustomIcon,
  parsePaneSizes,
  parseTerminalName,
  type PersistedPane,
  type PersistedTerminalGroup,
  type PersistedTerminals,
} from './terminal/terminal-service';
import { MAX_TERMINAL_GROUP_PANES } from '../preload/terminal-channels';
import { isTerminalId } from '../pty-host/protocol';
import { isFullRefName } from '../preload/scm-channels';
import * as chatPanes from './pane-layouts';

// An absolute path saved for a tab outside every project.
const MAX_PATH_LENGTH = MAX_RELATIVE_PATH_LENGTH;

// A change a build that reads this version cannot read whole is added beside what it reads, never by a new version, which
// would make it ignore the whole file (docs/invariants.md "Main applies the bounds of the shell's slots").
const SCHEMA_VERSION = 2;
export const WINDOW_LAYOUT_FILE = 'window-layout.json';

// AD7: the window fits the sidebar and every slot at their minimum sizes.
export const MIN_WINDOW_WIDTH = 900;
export const MIN_WINDOW_HEIGHT = 600;
export const DEFAULT_WINDOW_WIDTH = 1280;
export const DEFAULT_WINDOW_HEIGHT = 820;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

// DIP, the window's normal (not maximized) bounds.
export interface WindowPlacement {
  readonly bounds: Rect;
  readonly maximized: boolean;
  readonly fullScreen: boolean;
}

// The per-project view state, main's alone; the file holds it inside `sidebar`, beside the layout.
export interface ViewStates {
  // by root key
  readonly files: Readonly<Record<string, FilesViewState>>;
  // by project key
  readonly search: Readonly<Record<string, SearchViewState>>;
  readonly repositories: Readonly<Record<string, readonly string[]>>;
  readonly folded: Readonly<Record<string, readonly string[]>>;
  // by repository root
  readonly graph: Readonly<Record<string, GraphRefChoice>>;
}

export const EMPTY_VIEW_STATES: ViewStates = { files: {}, search: {}, repositories: {}, folded: {}, graph: {} };

export interface WindowLayout {
  readonly window?: WindowPlacement;
  readonly sidebar: ShellLayout;
  readonly views: ViewStates;
  readonly editor: PersistedEditor;
  readonly terminals: PersistedTerminals;
  // each project's selected repository, by project key, as the repository's root path (main's, never the shell's)
  readonly scmSelected: Readonly<Record<string, string>>;
  // each project's and chat's per-chat parts of the sidebar and the grid (main's, never the shell's)
  readonly paneLayouts: chatPanes.PaneLayouts;
}

export const EMPTY_EDITOR: PersistedEditor = { tabs: [], active: null, recent: [] };
// A saved editor holds at most this many tabs; the rest are dropped on read.
const MAX_PERSISTED_TABS = 200;
// A saved terminal list holds at most this many terminals; the rest are dropped on read.
const MAX_PERSISTED_TERMINALS = 50;
// A profile id: pwsh, git-bash, wsl:<distro name>, a shell's file name.
const MAX_PROFILE_ID_LENGTH = 200;
const LOG_FILE_NAME = /^[A-Za-z0-9._-]{1,200}\.log$/;
const BACKUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const DEFAULT_SHELL_LAYOUT: ShellLayout = {
  sidebarVisible: true,
  sidebarWidth: 264,
  dock: DEFAULT_DOCK_LAYOUT,
  grid: DEFAULT_GRID_LAYOUT,
  // VS Code's scm.defaultViewMode and scm.defaultViewSortKey
  scm: { viewMode: 'list', sortKey: 'path' },
  chatGrouping: 'worktree',
};

const DEFAULT_CHAT_VIEW = { grouping: DEFAULT_SHELL_LAYOUT.chatGrouping, folded: {} };

// Projects whose selected repository the layout keeps.
const MAX_SCM_SELECTIONS = 100;

type Log = (line: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function parseSection(raw: unknown): ShellSectionLayout | undefined {
  if (!isRecord(raw)) return undefined;
  const collapsed = field(raw, 'collapsed');
  const size = field(raw, 'size');
  if (typeof collapsed !== 'boolean' || !inRange(size, MIN_SECTION_SIZE, MAX_SHELL_COORDINATE)) return undefined;
  return { collapsed, size };
}

/** The grid's sash sizes from the shell or the file, or undefined unless both are in range. */
export const parseGridSizes: (raw: unknown) => ShellGridSizes | undefined = parseArrangementGridSizes;

/** A grid layout from the shell or the file, or undefined unless its slots are a permutation of the panes and every field is in range. */
export const parseGridLayout: (raw: unknown) => ShellGridLayout | undefined = parseArrangementGridLayout;

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

// A copy of a list, or undefined: Array.from reads a structured clone's holes as undefined, which every would pass over.
function listOf(raw: unknown): unknown[] | undefined {
  return Array.isArray(raw) ? Array.from(raw as unknown[]) : undefined;
}

// One input's history: at most MAX_SEARCH_HISTORY strings of at most max characters each.
function parseHistoryList(raw: unknown, max: number): string[] | undefined {
  const list = listOf(raw);
  if (!list || list.length > MAX_SEARCH_HISTORY) return undefined;
  return list.every((entry) => boundedString(entry, max)) ? (list as string[]) : undefined;
}

/** The inputs' history, or undefined when a list is not an array of bounded strings or holds more than MAX_SEARCH_HISTORY. */
export function parseSearchHistory(raw: unknown): SearchHistory | undefined {
  if (!isRecord(raw)) return undefined;
  const query = parseHistoryList(field(raw, 'query'), MAX_SEARCH_PATTERN_LENGTH);
  const replace = parseHistoryList(field(raw, 'replace'), MAX_REPLACEMENT_LENGTH);
  const include = parseHistoryList(field(raw, 'include'), MAX_SEARCH_GLOBS_LENGTH);
  const exclude = parseHistoryList(field(raw, 'exclude'), MAX_SEARCH_GLOBS_LENGTH);
  return query && replace && include && exclude ? { query, replace, include, exclude } : undefined;
}

// A boolean field a layout written before it existed lacks: its default then.
function optionalBoolean(raw: Record<string, unknown>, key: string, fallback: boolean): boolean | undefined {
  const value = field(raw, key);
  if (value === undefined) return fallback;
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * One project's Search view state, or undefined when any field is missing, of the wrong type or too long. A state written
 * before the open-editors toggle, Preserve Case, the details toggle, the view mode, the history and the replace text gets their defaults.
 */
export function parseSearchViewState(raw: unknown): SearchViewState | undefined {
  if (!isRecord(raw)) return undefined;
  const pattern = field(raw, 'pattern');
  const include = field(raw, 'include');
  const exclude = field(raw, 'exclude');
  const flags = (['isRegex', 'matchCase', 'wholeWord', 'useExcludeSettingsAndIgnoreFiles', 'replaceOpen'] as const).map((key) => field(raw, key));
  if (!boundedString(pattern, MAX_SEARCH_PATTERN_LENGTH) || !boundedString(include, MAX_SEARCH_GLOBS_LENGTH) || !boundedString(exclude, MAX_SEARCH_GLOBS_LENGTH)) return undefined;
  const [isRegex, matchCase, wholeWord, useExcludeSettingsAndIgnoreFiles, replaceOpen] = flags;
  if (typeof isRegex !== 'boolean' || typeof matchCase !== 'boolean' || typeof wholeWord !== 'boolean') return undefined;
  if (typeof useExcludeSettingsAndIgnoreFiles !== 'boolean' || typeof replaceOpen !== 'boolean') return undefined;
  const onlyOpenEditors = optionalBoolean(raw, 'onlyOpenEditors', false);
  const preserveCase = optionalBoolean(raw, 'preserveCase', false);
  const detailsOpen = optionalBoolean(raw, 'detailsOpen', false);
  const rawViewMode = field(raw, 'viewMode');
  const viewMode = rawViewMode === undefined ? 'list' : (SEARCH_DEFAULT_VIEW_MODES as readonly unknown[]).includes(rawViewMode) ? (rawViewMode as SearchViewState['viewMode']) : undefined;
  const rawHistory = field(raw, 'history');
  const history = rawHistory === undefined ? EMPTY_SEARCH_HISTORY : parseSearchHistory(rawHistory);
  const rawReplaceText = field(raw, 'replaceText');
  const replaceText = rawReplaceText === undefined ? '' : rawReplaceText;
  if (onlyOpenEditors === undefined || preserveCase === undefined || detailsOpen === undefined || viewMode === undefined || !history) return undefined;
  if (!boundedString(replaceText, MAX_REPLACEMENT_LENGTH)) return undefined;
  return { pattern, isRegex, matchCase, wholeWord, useExcludeSettingsAndIgnoreFiles, replaceOpen, include, exclude, onlyOpenEditors, preserveCase, detailsOpen, viewMode, history, replaceText };
}

/** A Search Editor's config from a renderer or a saved tab, or undefined unless every field is present, typed and in range. */
export function parseSearchEditorConfig(raw: unknown): SearchEditorConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const query = field(raw, 'query');
  const include = field(raw, 'include');
  const exclude = field(raw, 'exclude');
  const contextLines = field(raw, 'contextLines');
  const flags = (['isRegex', 'matchCase', 'wholeWord', 'useExcludeSettingsAndIgnoreFiles', 'onlyOpenEditors', 'showIncludesExcludes'] as const).map((key) => field(raw, key));
  if (!boundedString(query, MAX_SEARCH_PATTERN_LENGTH) || !boundedString(include, MAX_SEARCH_GLOBS_LENGTH) || !boundedString(exclude, MAX_SEARCH_GLOBS_LENGTH)) return undefined;
  if (typeof contextLines !== 'number' || !Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_CONTEXT_LINES) return undefined;
  if (!flags.every((flag) => typeof flag === 'boolean')) return undefined;
  const [isRegex, matchCase, wholeWord, useExcludeSettingsAndIgnoreFiles, onlyOpenEditors, showIncludesExcludes] = flags as boolean[];
  return { query, isRegex: isRegex!, matchCase: matchCase!, wholeWord: wholeWord!, include, exclude, useExcludeSettingsAndIgnoreFiles: useExcludeSettingsAndIgnoreFiles!, onlyOpenEditors: onlyOpenEditors!, contextLines, showIncludesExcludes: showIncludesExcludes! };
}

// The Search states by project key: a malformed entry, or one past MAX_SEARCH_VIEW_STATES, is dropped.
function parseSearchViewStates(raw: unknown): Record<string, SearchViewState> | undefined {
  if (!isRecord(raw)) return undefined;
  const states: Array<[string, SearchViewState]> = [];
  for (const [key, value] of Object.entries(raw).slice(0, MAX_SEARCH_VIEW_STATES)) {
    const state = parseSearchViewState(value);
    if (key.length > 0 && key.length <= MAX_ID_LENGTH && state) states.push([key, state]);
  }
  // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
  return Object.fromEntries(states);
}

function parseScmViewOptions(raw: unknown): ScmViewOptions | undefined {
  if (!isRecord(raw)) return undefined;
  const viewMode = field(raw, 'viewMode');
  const sortKey = field(raw, 'sortKey');
  return (SCM_VIEW_MODES as readonly unknown[]).includes(viewMode) && (SCM_SORT_KEYS as readonly unknown[]).includes(sortKey)
    ? { viewMode: viewMode as ScmViewOptions['viewMode'], sortKey: sortKey as ScmViewOptions['sortKey'] }
    : undefined;
}

/**
 * The tools dock, or undefined unless it keeps every rule of ShellDockLayout (parseArrangementDock, which a theme's dock
 * takes too). With fileLog (reading the file), a missing or malformed dock is logged and read as DEFAULT_DOCK_LAYOUT.
 */
export function parseDockLayout(raw: unknown, fileLog?: Log): ShellDockLayout | undefined {
  const dock = parseArrangementDock(raw);
  if (dock || !fileLog) return dock;
  fileLog(raw === undefined ? '[layout] the file has no tools dock; using the default' : '[layout] dropping the malformed tools dock');
  return DEFAULT_DOCK_LAYOUT;
}

// A repository root key: an absolute path in its host's rules (a remote host's may be either flavor) with no NUL, as ScmRepoSummary.root gives it.
export function isGraphRoot(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_GRAPH_ROOT_LENGTH && !key.includes('\0') && isAbsoluteFolderKey(key);
}

/** A Graph ref choice: Auto, All, or 1..MAX_GRAPH_CHOICE_REFS distinct full refnames; undefined for anything else. */
export function parseGraphChoice(raw: unknown): GraphRefChoice | undefined {
  if (raw === 'auto' || raw === 'all') return raw;
  const refs = listOf(raw);
  if (!refs || refs.length === 0 || refs.length > MAX_GRAPH_CHOICE_REFS) return undefined;
  const valid = refs.every((ref) => typeof ref === 'string' && ref.length <= MAX_GRAPH_REF_LENGTH && isFullRefName(ref, ['refs/heads/', 'refs/remotes/', 'refs/tags/']));
  return valid && new Set(refs).size === refs.length ? (refs as string[]) : undefined;
}

/**
 * The file's Graph ref choices by repository root, within boundGraphChoices' bounds: a malformed entry is dropped and the
 * oldest past the bounds go, each logged. Undefined unless raw is a record.
 */
export function parseGraphChoices(raw: unknown, fileLog: Log): Record<string, GraphRefChoice> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Array<[string, GraphRefChoice]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const choice = isGraphRoot(key) ? parseGraphChoice(value) : undefined;
    if (choice !== undefined) entries.push([key, choice]);
    else fileLog('[layout] dropping a malformed Graph ref choice');
  }
  // fromEntries defines each key, so a "__proto__" key stays an entry and never sets the prototype
  const choices = boundGraphChoices(Object.fromEntries(entries));
  if (Object.keys(choices).length !== entries.length) fileLog('[layout] dropping the oldest Graph ref choices past the layout\'s bounds');
  return choices;
}

/** A project's expanded Repositories rows: ids of 1..MAX_REPOSITORY_ROW_ID_LENGTH characters; undefined for anything else. */
export function parseRepositoryRows(raw: unknown): string[] | undefined {
  const rows = listOf(raw);
  return rows?.every((id) => boundedString(id, MAX_REPOSITORY_ROW_ID_LENGTH) && id.length > 0) ? (rows as string[]) : undefined;
}

/**
 * The file's Repositories expanded rows by project key, within boundRepositoryViewStates' bounds: a malformed project is
 * dropped and the oldest past the bounds go, each logged. Undefined unless raw is a record.
 */
export function parseRepositoryViewStates(raw: unknown, fileLog: Log): Record<string, string[]> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Array<[string, string[]]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const rows = parseRepositoryRows(value);
    if (key.length > 0 && key.length <= MAX_ID_LENGTH && rows !== undefined && rows.length <= MAX_EXPANDED_REPOSITORY_ROWS) entries.push([key, rows]);
    else fileLog('[layout] dropping a project\'s malformed Repositories expanded rows');
  }
  // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
  const states = boundRepositoryViewStates(Object.fromEntries(entries));
  const size = (list: ReadonlyArray<readonly [string, readonly string[]]>): number => list.reduce((sum, [, rows]) => sum + 1 + rows.length, 0);
  if (size(Object.entries(states)) !== size(entries)) fileLog('[layout] dropping the oldest Repositories expanded rows past the layout\'s bounds');
  return states;
}

/**
 * One root's Files place, or undefined when a field is malformed. With fileLog (reading the file), a malformed field falls
 * back alone, logged.
 */
export function parseFilesViewState(raw: unknown, fileLog?: Log): FilesViewState | undefined {
  if (!isRecord(raw)) return undefined;
  const rawExpanded = listOf(field(raw, 'expanded'));
  const rawFocused = field(raw, 'focused');
  const rawScroll = field(raw, 'scrollRows');
  // the count of folders is boundFilesViewStates', so a list past it is trimmed rather than refused
  const expanded = rawExpanded !== undefined && rawExpanded.every(isRelativeFilePath) ? rawExpanded : undefined;
  const focused = isRelativeFilePath(rawFocused) ? { focused: rawFocused } : {};
  const focusedValid = rawFocused === undefined || 'focused' in focused;
  const scrollRows = inRange(rawScroll, 0, MAX_SHELL_COORDINATE) ? rawScroll : undefined;
  if (expanded && focusedValid && scrollRows !== undefined) return { expanded, ...focused, scrollRows };
  if (!fileLog) return undefined;
  fileLog('[layout] dropping a root\'s malformed Files state fields');
  return { expanded: expanded ?? [], ...focused, scrollRows: scrollRows ?? 0 };
}

/**
 * The file's Files places by root key, within boundFilesViewStates' bounds: a malformed field falls back alone, an entry that
 * is no record or names no root is dropped, and the oldest past the bounds go, each logged. Undefined unless raw is a record.
 */
export function parseFilesViewStates(raw: unknown, fileLog: Log): Record<string, FilesViewState> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Array<[string, FilesViewState]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const state = parseRootKey(key) ? parseFilesViewState(value, fileLog) : undefined;
    if (state) entries.push([key, state]);
    else fileLog('[layout] dropping a malformed Files state');
  }
  // fromEntries defines each key, so a "__proto__" key stays an entry and never sets the prototype
  const states = boundFilesViewStates(Object.fromEntries(entries));
  if (JSON.stringify(states) !== JSON.stringify(Object.fromEntries(entries))) fileLog('[layout] dropping the oldest Files states past the layout\'s bounds');
  return states;
}

/** A project's folded Chats groups: group keys of 1..MAX_ID_LENGTH characters; undefined for anything else. */
export function parseFoldedGroups(raw: unknown): string[] | undefined {
  const groups = listOf(raw);
  return groups?.every((group) => typeof group === 'string' && group.length > 0 && group.length <= MAX_ID_LENGTH) ? (groups as string[]) : undefined;
}

/**
 * The file's Chats list grouping and folded groups, within boundFoldedGroups' bounds: a malformed project is dropped and the
 * oldest past the bounds go, each logged. Undefined unless raw is a record with a known grouping.
 */
export function parseChatView(raw: unknown, fileLog: Log): { readonly grouping: ShellChatGrouping; readonly folded: Record<string, string[]> } | undefined {
  if (!isRecord(raw)) return undefined;
  const grouping = field(raw, 'grouping');
  const folded = field(raw, 'folded');
  if (!(CHAT_GROUPINGS as readonly unknown[]).includes(grouping) || !isRecord(folded)) return undefined;
  const entries: Array<[string, string[]]> = [];
  let malformed = 0;
  for (const [key, value] of Object.entries(folded)) {
    const groups = listOf(value);
    if (groups?.every((group) => typeof group === 'string')) entries.push([key, groups as string[]]);
    else malformed++;
  }
  // one line however many, so a corrupt file cannot flood the log
  if (malformed > 0) fileLog(`[layout] dropping projects' malformed folded chat groups: ${malformed}`);
  // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
  const read = Object.fromEntries(entries);
  const bounded = boundFoldedGroups(read);
  if (JSON.stringify(bounded) !== JSON.stringify(read)) fileLog('[layout] dropping folded chat groups past the layout\'s bounds');
  return { grouping: grouping as ShellChatGrouping, folded: bounded };
}

/**
 * Each project's selected repository root, absolute in its host's rules (a remote host's may be either flavor), the newest
 * MAX_SCM_SELECTIONS kept; malformed and dropped entries are logged.
 */
export function parseScmSelected(raw: unknown, log: Log): Record<string, string> {
  if (!isRecord(raw)) {
    log('[layout] dropping malformed source control selections');
    return {};
  }
  const valid = Object.entries(raw).filter(([key, root]) => {
    const ok = key.length > 0 && key.length <= MAX_ID_LENGTH && typeof root === 'string' && root.length <= MAX_PATH_LENGTH && isAbsoluteFolderKey(root) && !root.includes('\0');
    if (!ok) log('[layout] dropping a malformed source control selection');
    return ok;
  }) as Array<[string, string]>;
  return Object.fromEntries(newestSelections(valid, log));
}

// Insertion order is the order of selection, newest last: the oldest past MAX_SCM_SELECTIONS are dropped.
function newestSelections(entries: ReadonlyArray<readonly [string, string]>, log: Log): ReadonlyArray<readonly [string, string]> {
  const dropped = entries.length - MAX_SCM_SELECTIONS;
  if (dropped <= 0) return entries;
  log(`[layout] dropping the ${dropped} oldest source control selections`);
  return entries.slice(dropped);
}

/** The sidebar's part of the layout the shell reports, or undefined when any field is missing, of the wrong type or out of range. */
export function parseSidebarLayout(raw: unknown): ShellSidebarLayout | undefined {
  if (!isRecord(raw)) return undefined;
  const sidebarWidth = field(raw, 'sidebarWidth');
  const dock = parseDockLayout(field(raw, 'dock'));
  const scm = parseScmViewOptions(field(raw, 'scm'));
  const chatGrouping = field(raw, 'chatGrouping');
  if (!isSidebarWidth(sidebarWidth) || !dock || !scm || !(CHAT_GROUPINGS as readonly unknown[]).includes(chatGrouping)) return undefined;
  return { sidebarWidth, dock, scm, chatGrouping: chatGrouping as ShellChatGrouping };
}

/**
 * The file's sidebar: the layout, undefined when its visibility, width or grid is malformed, and the view state beside it,
 * read whatever the layout holds. A malformed field that has a default falls back to it alone and is logged.
 */
export function parseShellLayout(raw: unknown, log: Log): { readonly layout: ShellLayout | undefined; readonly views: ViewStates } | undefined {
  if (!isRecord(raw)) return undefined;
  const sidebarVisible = field(raw, 'sidebarVisible');
  const sidebarWidth = field(raw, 'sidebarWidth');
  const grid = parseGridLayout(field(raw, 'grid'));
  const orDefault = <T>(value: unknown, parse: (value: unknown) => T | undefined, fallback: T, name: string): T => {
    const parsed = parse(value);
    if (parsed !== undefined) return parsed;
    log(value === undefined ? `[layout] the file has no ${name}; using the default` : `[layout] dropping the malformed ${name}`);
    return fallback;
  };
  const dock = parseDockLayout(field(raw, 'dock'), log)!;
  const search = orDefault(field(raw, 'search'), parseSearchViewStates, {}, 'Search states');
  const scm = orDefault(field(raw, 'scm'), parseScmViewOptions, DEFAULT_SHELL_LAYOUT.scm, 'Source Control view options');
  const repositories = orDefault(field(raw, 'repositories'), (value) => parseRepositoryViewStates(value, log), {}, 'Repositories expanded rows');
  const graph = orDefault(field(raw, 'graph'), (value) => parseGraphChoices(value, log), {}, 'Graph ref choices');
  // a file written before the Chats list's grouping has none
  const rawChatView = field(raw, 'chatView');
  const chatView = rawChatView === undefined ? DEFAULT_CHAT_VIEW : orDefault(rawChatView, (value) => parseChatView(value, log), DEFAULT_CHAT_VIEW, 'Chats list grouping');
  // a file written before Files kept its place has none
  const rawFiles = field(raw, 'files');
  const files = rawFiles === undefined ? {} : orDefault(rawFiles, (value) => parseFilesViewStates(value, log), {}, 'Files states');
  const views = { files, search, repositories, folded: chatView.folded, graph };
  if (typeof sidebarVisible !== 'boolean' || !isSidebarWidth(sidebarWidth) || !grid) return { layout: undefined, views };
  return { layout: { sidebarVisible, sidebarWidth, dock, grid, scm, chatGrouping: chatView.grouping }, views };
}

// The tool sections a version 2 sidebar lacked, written before they existed, start as that version's defaults did; a section
// written without a size, one the dock does not show, takes its default size.
const VERSION_2_SECTIONS = { files: { collapsed: false, size: 230 }, search: { collapsed: true, size: 260 }, repos: { collapsed: true, size: 220 }, scm: { collapsed: false, size: 300 }, graph: { collapsed: false, size: 190 } } as const;
const VERSION_2_SECTION_NAMES = { files: 'Files', search: 'Search', repos: 'Repositories', scm: 'Source Control', graph: 'Graph' } as const;
// What a build before the dock requires of the rail's and the chat list's sections, which never fold now.
const VERSION_2_FIXED_SECTIONS = { projects: { collapsed: false, size: 180 }, chats: { collapsed: false } } as const;

/**
 * A sidebar of the stacked sections (a build before the dock wrote it, or rewrote a later file) in the current form: its tool
 * sections and section order become the dock (dockFromSections), and the fields its older releases lacked take their
 * defaults. A missing tool section takes version 2's default; a malformed one or a malformed order falls back alone, logged.
 */
function version2Sidebar(raw: unknown, log: Log): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const sections = field(raw, 'sections');
  if (!isRecord(sections)) return undefined;
  const section = (id: SectionTool): ShellSectionLayout => {
    const value = field(sections, id);
    const parsed = value === undefined ? VERSION_2_SECTIONS[id] : parseSection(value);
    if (parsed) return parsed;
    log(`[layout] dropping the malformed ${VERSION_2_SECTION_NAMES[id]} section size`);
    return VERSION_2_SECTIONS[id];
  };
  const rawOrder = field(raw, 'sectionOrder');
  const order = rawOrder === undefined ? SIDEBAR_SECTIONS : parseArrangementSectionOrder(rawOrder);
  if (!order) log('[layout] dropping the malformed section order');
  const { sectionOrder: _order, ...rest } = raw;
  return {
    search: {},
    scm: DEFAULT_SHELL_LAYOUT.scm,
    repositories: {},
    graph: {},
    ...rest,
    dock: dockFromSections(Object.fromEntries(SECTION_TOOLS.map((id) => [id, section(id)])), order ?? SIDEBAR_SECTIONS),
  };
}

// A version 1 file holds the sidebar without Files and the grid, which start at their defaults.
function version1Sidebar(raw: unknown, log: Log): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const sections = field(raw, 'sections');
  if (!isRecord(sections)) return undefined;
  return version2Sidebar({ ...raw, sections: { ...sections, files: VERSION_2_SECTIONS.files }, grid: DEFAULT_GRID_LAYOUT }, log);
}

// Version 2 holds the dock beside the stacked sections it derives them from (sidebarWithSections); a sidebar without the dock
// was written or rewritten by a build before it.
function parseSidebarOfVersion(version: 1 | 2, raw: unknown, log: Log): { readonly layout: ShellLayout | undefined; readonly views: ViewStates } | undefined {
  if (version === 1) return parseShellLayout(version1Sidebar(raw, log), log);
  return parseShellLayout(isRecord(raw) && field(raw, 'dock') !== undefined ? raw : version2Sidebar(raw, log), log);
}

/**
 * The sidebar as the file holds it: the layout with the view state in the fields every build since version 2 reads, and for
 * a build before the dock, which reads version 2 too and ignores the fields it does not know, the dock as the stacked sections
 * and order it reads (arrangementOfDock), each with a size.
 */
function sidebarWithSections(layout: ShellLayout, views: ViewStates): Record<string, unknown> {
  const { sections, sectionOrder } = arrangementOfDock(layout.dock);
  const tools = Object.fromEntries(SECTION_TOOLS.map((id) => [id, { collapsed: sections[id]?.collapsed ?? true, size: sections[id]?.size ?? VERSION_2_SECTIONS[id].size }]));
  // a ShellLayout field not named here fails to compile, so none goes unsaved
  const { sidebarVisible, sidebarWidth, dock, grid, scm, chatGrouping, ...unnamed } = layout;
  return {
    ...(unnamed satisfies Record<string, never>),
    sidebarVisible,
    sidebarWidth,
    dock,
    grid,
    search: views.search,
    scm,
    repositories: views.repositories,
    graph: views.graph,
    chatView: { grouping: chatGrouping, folded: views.folded },
    files: views.files,
    sections: { ...VERSION_2_FIXED_SECTIONS, ...tools },
    sectionOrder,
  };
}

function parsePlacement(raw: unknown): WindowPlacement | undefined {
  if (!isRecord(raw)) return undefined;
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((key) => field(raw, key));
  const maximized = field(raw, 'maximized');
  const fullScreen = field(raw, 'fullScreen');
  if (!inRange(x, -MAX_SHELL_COORDINATE, MAX_SHELL_COORDINATE) || !inRange(y, -MAX_SHELL_COORDINATE, MAX_SHELL_COORDINATE)) return undefined;
  if (!inRange(width, MIN_WINDOW_WIDTH, MAX_SHELL_COORDINATE) || !inRange(height, MIN_WINDOW_HEIGHT, MAX_SHELL_COORDINATE)) return undefined;
  if (typeof maximized !== 'boolean' || typeof fullScreen !== 'boolean') return undefined;
  return { bounds: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, maximized, fullScreen };
}

function parseFileRef(raw: unknown): FileRef | undefined {
  if (!isRecord(raw)) return undefined;
  const projectKey = field(raw, 'projectKey');
  const relativePath = field(raw, 'relativePath');
  return typeof projectKey === 'string' && projectKey.length > 0 && projectKey.length <= MAX_ID_LENGTH && isRelativeFilePath(relativePath)
    ? { projectKey, relativePath }
    : undefined;
}

function parseBackupId(raw: unknown): { ok: boolean; backupId?: string } {
  if (raw === undefined) return { ok: true };
  return typeof raw === 'string' && BACKUP_ID.test(raw) ? { ok: true, backupId: raw } : { ok: false };
}

const COMMIT_HASH = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// a ref's name as git allows it, which a Compare tab's title shows
const MAX_REF_LABEL_LENGTH = 255;
// a forge server's id: its host, with a port or a path prefix when it has one
const MAX_FORGE_HOST_LENGTH = 1024;
const PANEL_ID = /^[A-Za-z0-9-]+$/;
const CHANGE_GROUPS: ReadonlySet<unknown> = new Set(['merge', 'index', 'workingTree', 'untracked']);

const isKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
const isCommit = (value: unknown): value is string => typeof value === 'string' && COMMIT_HASH.test(value);
const isGroup = (value: unknown): value is Extract<SavedScmChanges, { op: 'group' }>['group'] => CHANGE_GROUPS.has(value);

// A repository root relative to its project's folder, '/'-separated: '' for the folder itself, '..' parts for a parent
// repository's. It is only ever compared with a repository's own, never opened.
function isRepoRoot(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_PATH_LENGTH || value.includes('\0')) return false;
  return value === '' || (!value.startsWith('/') && !/^[A-Za-z]:/.test(value) && value.split('/').every((segment) => segment !== '' && segment !== '.'));
}

function parseSavedRepo(raw: unknown): SavedRepo | undefined {
  if (!isRecord(raw)) return undefined;
  const projectKey = field(raw, 'projectKey');
  const root = field(raw, 'root');
  return isKey(projectKey) && isRepoRoot(root) ? { projectKey, root } : undefined;
}

function parseCommitFile(raw: unknown): { readonly commit: string; readonly path: string } | undefined {
  if (!isRecord(raw)) return undefined;
  const commit = field(raw, 'commit');
  const filePath = field(raw, 'path');
  return isCommit(commit) && isRelativeFilePath(filePath) ? { commit, path: filePath } : undefined;
}

function parseSavedRef(raw: unknown): SavedRef | undefined {
  if (!isRecord(raw)) return undefined;
  const hash = field(raw, 'hash');
  const label = field(raw, 'label');
  return isCommit(hash) && typeof label === 'string' && label.length > 0 && label.length <= MAX_REF_LABEL_LENGTH && !/\p{Cc}/u.test(label) ? { hash, label } : undefined;
}

function parseSavedDiff(raw: unknown): SavedScmDiff | undefined {
  if (!isRecord(raw)) return undefined;
  const op = field(raw, 'op');
  const filePath = field(raw, 'path');
  if (op === 'change') {
    const group = field(raw, 'group');
    return isRelativeFilePath(filePath) && isGroup(group) ? { op, path: filePath, group } : undefined;
  }
  if (op === 'workspace') return isRelativeFilePath(filePath) ? { op, path: filePath } : undefined;
  if (op !== 'commits') return undefined;
  const left = parseCommitFile(field(raw, 'left'));
  const right = parseCommitFile(field(raw, 'right'));
  return left && right ? { op, left, right } : undefined;
}

function parseSavedChanges(raw: unknown): SavedScmChanges | undefined {
  if (!isRecord(raw)) return undefined;
  const op = field(raw, 'op');
  if (op === 'group') {
    const group = field(raw, 'group');
    return isGroup(group) ? { op, group } : undefined;
  }
  if (op === 'commit') {
    const commit = field(raw, 'commit');
    return isCommit(commit) ? { op, commit } : undefined;
  }
  if (op === 'stash') {
    const hash = field(raw, 'hash');
    return isCommit(hash) ? { op, hash } : undefined;
  }
  if (op !== 'refs') return undefined;
  const left = parseSavedRef(field(raw, 'left'));
  const right = parseSavedRef(field(raw, 'right'));
  return left && right ? { op, left, right } : undefined;
}

/**
 * A tab its owner reopens, rebuilt field by field so it keeps identities only; undefined when malformed. A review names a chat
 * of this computer, whose panel id carries no authority.
 */
function parseOwnedTab(kind: OwnedTab['kind'], raw: Record<string, unknown>): OwnedTab | undefined {
  if (kind === 'review') {
    const chat = field(raw, 'chat');
    const scope = field(raw, 'scope');
    return isKey(chat) && PANEL_ID.test(chat) && (scope === 'chat' || scope === 'turn') ? { kind, chat, scope } : undefined;
  }
  const repo = parseSavedRepo(field(raw, 'repo'));
  if (!repo) return undefined;
  if (kind === 'diff') {
    const diff = parseSavedDiff(field(raw, 'diff'));
    return diff ? { kind, repo, diff } : undefined;
  }
  if (kind === 'changes') {
    const changes = parseSavedChanges(field(raw, 'changes'));
    return changes ? { kind, repo, changes } : undefined;
  }
  if (kind === 'jobLog') {
    const host = field(raw, 'host');
    const jobId = field(raw, 'jobId');
    const validHost = typeof host === 'string' && host.length > 0 && host.length <= MAX_FORGE_HOST_LENGTH && !/[\s\p{Cc}]/u.test(host);
    return validHost && typeof jobId === 'number' && Number.isSafeInteger(jobId) && jobId > 0 ? { kind, repo, host, jobId } : undefined;
  }
  const repoPath = field(raw, 'repoPath');
  return isRelativeFilePath(repoPath) ? { kind, repo, repoPath } : undefined;
}

/**
 * One saved tab, or undefined when any field is missing or malformed. An absolute path names a file outside every project,
 * which reopens through openResolvedPath only while it still resolves to itself.
 */
export function parsePersistedTab(raw: unknown): PersistedTab | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  const backup = parseBackupId(field(raw, 'backupId'));
  if (!backup.ok) return undefined;
  if (isOwnedKind(kind)) return backup.backupId === undefined ? parseOwnedTab(kind, raw) : undefined;
  const withBackup = backup.backupId !== undefined ? { backupId: backup.backupId } : {};
  if (kind === 'log') {
    const name = field(raw, 'name');
    return typeof name === 'string' && LOG_FILE_NAME.test(name) ? { kind, name } : undefined;
  }
  if (kind === 'untitled') return backup.backupId !== undefined ? { kind, backupId: backup.backupId } : undefined;
  if (kind === 'searchEditor') {
    const file = field(raw, 'file');
    if (file !== undefined) {
      const ref = parseFileRef(file);
      return ref ? { kind, file: ref, ...withBackup } : undefined;
    }
    const projectKey = field(raw, 'projectKey');
    const config = parseSearchEditorConfig(field(raw, 'config'));
    if (!config || (projectKey !== undefined && (typeof projectKey !== 'string' || projectKey.length === 0 || projectKey.length > MAX_ID_LENGTH))) return undefined;
    return { kind, ...(projectKey !== undefined ? { projectKey: projectKey as string } : {}), config, ...withBackup };
  }
  if (kind === 'settings') {
    const scope = field(raw, 'scope');
    return scope === 'user' || scope === 'project' || scope === 'local' ? { kind, scope, ...withBackup } : undefined;
  }
  if (kind === 'htmlPreview') {
    const ref = parseFileRef(field(raw, 'file'));
    return ref && backup.backupId === undefined ? { kind, file: ref } : undefined;
  }
  if (kind === 'media' || kind === 'pdf') {
    const at = backup.backupId === undefined ? parseTabFile(raw, false) : undefined;
    return at && { kind, ...at };
  }
  if (kind === 'artifactGallery') {
    const projectKey = field(raw, 'projectKey');
    return typeof projectKey === 'string' && projectKey.length > 0 && projectKey.length <= MAX_ID_LENGTH && backup.backupId === undefined ? { kind, projectKey } : undefined;
  }
  if (kind !== 'code' && kind !== 'markdownPreview' && kind !== 'image' && kind !== 'notDisplayed') return undefined;
  const at = parseTabFile(raw, backup.backupId !== undefined);
  if (!at) return undefined;
  return 'authority' in at ? { kind, ...at } : { kind, ...at, ...withBackup };
}

// A saved tab's file: a project's, a host's path in its own OS's rules (reopened once that host connects; a backup names no
// such tab), or this computer's absolute path.
function parseTabFile(raw: Record<string, unknown>, backedUp: boolean): { readonly file: FileRef } | { readonly authority: string; readonly path: string } | { readonly path: string } | undefined {
  const file = field(raw, 'file');
  if (file !== undefined) {
    const ref = parseFileRef(file);
    return ref ? { file: ref } : undefined;
  }
  const filePath = field(raw, 'path');
  const authority = field(raw, 'authority');
  if (authority !== undefined) {
    const valid = typeof authority === 'string' && authority.length > 0 && authority.length <= MAX_ID_LENGTH && authority !== 'local';
    return valid && typeof filePath === 'string' && filePath.length <= MAX_PATH_LENGTH && isAbsoluteFolderKey(filePath) && !filePath.includes('\0') && !backedUp
      ? { authority, path: filePath }
      : undefined;
  }
  if (typeof filePath !== 'string' || filePath.length > MAX_PATH_LENGTH || !path.isAbsolute(filePath) || filePath.includes('\0')) return undefined;
  return { path: filePath };
}

/** The saved editor: each malformed tab or recent file is dropped and logged, the rest kept. */
export function parsePersistedEditor(raw: unknown, log: Log): PersistedEditor {
  if (!isRecord(raw)) {
    log('[layout] dropping a malformed editor');
    return EMPTY_EDITOR;
  }
  const rawTabs = field(raw, 'tabs');
  const rawRecent = field(raw, 'recent');
  const rawActive = field(raw, 'active');
  const tabs: PersistedTab[] = [];
  let active: number | null = null;
  (Array.isArray(rawTabs) ? (rawTabs as unknown[]) : []).slice(0, MAX_PERSISTED_TABS).forEach((rawTab, index) => {
    const tab = parsePersistedTab(rawTab);
    if (!tab) {
      log('[layout] dropping a malformed editor tab');
      return;
    }
    if (index === rawActive) active = tabs.length;
    tabs.push(tab);
  });
  const recent: FileRef[] = [];
  for (const entry of (Array.isArray(rawRecent) ? (rawRecent as unknown[]) : []).slice(0, MAX_RECENT_FILES)) {
    const ref = parseFileRef(entry);
    if (ref) recent.push(ref);
    else log('[layout] dropping a malformed recent file');
  }
  const order = parseTabOrder(field(raw, 'order'), log);
  return { tabs, active, recent, ...(order && order.length > 0 ? { order } : {}) };
}

// The saved tab arrangement's first MAX_TAB_ORDER_KEYS keys: a key that is no bounded non-empty string, or repeats one, is
// dropped; undefined, logged, for anything but a list.
function parseTabOrder(raw: unknown, log: Log): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    log('[layout] dropping a malformed editor tab order');
    return undefined;
  }
  const keys = new Set<string>();
  let dropped = 0;
  const read = (raw as unknown[]).slice(0, MAX_TAB_ORDER_KEYS);
  for (const key of read) {
    if (typeof key === 'string' && key.length > 0 && key.length <= MAX_TAB_ORDER_KEY_LENGTH && !keys.has(key)) keys.add(key);
    else dropped++;
  }
  if (dropped > 0) log(`[layout] dropping malformed editor tab order keys: ${dropped}`);
  if (read.length < raw.length) log(`[layout] dropping editor tab order keys past the layout's bounds: ${raw.length - read.length}`);
  return [...keys];
}

type LocalPane = Extract<PersistedPane, { kind: 'local' }>;

// A local pane's fields, kind aside. A name, icon or color that main would not accept now is dropped and logged; the terminal
// itself is kept.
function parseLocalPane(raw: unknown, log: Log): LocalPane | undefined {
  if (!isRecord(raw)) return undefined;
  const profileId = field(raw, 'profileId');
  const projectKey = field(raw, 'projectKey');
  if (typeof profileId !== 'string' || profileId.length === 0 || profileId.length > MAX_PROFILE_ID_LENGTH) return undefined;
  if (projectKey !== null && (typeof projectKey !== 'string' || projectKey.length === 0 || projectKey.length > MAX_ID_LENGTH)) return undefined;
  const rawName = field(raw, 'name') ?? null;
  const rawIcon = field(raw, 'customIcon') ?? null;
  const rawColor = field(raw, 'color') ?? null;
  const name = rawName === null ? null : parseTerminalName(rawName);
  const customIcon = rawIcon === null || isTerminalCustomIcon(rawIcon) ? rawIcon : undefined;
  const color = rawColor === null || isTerminalColor(rawColor) ? rawColor : undefined;
  if (name === undefined) log('[layout] dropping the malformed name of a terminal');
  if (customIcon === undefined) log('[layout] dropping the unknown icon of a terminal');
  if (color === undefined) log('[layout] dropping the unknown color of a terminal');
  return { kind: 'local', profileId, projectKey, name: name ?? null, customIcon: customIcon ?? null, color: color ?? null };
}

// A local pane never names a remote root, whose terminals the layout names by id alone.
function parsePane(raw: unknown, log: Log): PersistedPane | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  if (kind === 'local') {
    const pane = parseLocalPane(raw, log);
    return pane && (pane.projectKey === null || authorityKeyOfProject(pane.projectKey) === 'local') ? pane : undefined;
  }
  const id = field(raw, 'id');
  return kind === 'remote' && isTerminalId(id) ? { kind, id } : undefined;
}

// One saved group: a malformed pane or a remote one named twice is dropped and logged, and the panes past the bound are
// dropped unread with one log line. A dropped active pane hands over to the pane at its index, else the last, as a removal
// does. Undefined, logged, when the group is malformed or no pane is left. Sizes that do not fit the panes kept are shared
// equally.
function parseGroup(raw: unknown, room: number, remoteIds: Set<string>, log: Log): PersistedTerminalGroup | undefined {
  const rawPanes = isRecord(raw) ? field(raw, 'panes') : undefined;
  if (!isRecord(raw) || !Array.isArray(rawPanes)) {
    log('[layout] dropping a malformed terminal group');
    return undefined;
  }
  const rawActive = field(raw, 'activePane');
  const read = (rawPanes as unknown[]).slice(0, Math.min(room, MAX_TERMINAL_GROUP_PANES));
  if (read.length < rawPanes.length) log(`[layout] dropping a group's terminals past the layout's bounds: ${rawPanes.length - read.length}`);
  const panes: PersistedPane[] = [];
  // the panes kept before the saved active one
  let activePane: number | undefined;
  read.forEach((rawPane, index) => {
    if (index === rawActive) activePane = panes.length;
    const pane = parsePane(rawPane, log);
    if (!pane || (pane.kind === 'remote' && remoteIds.has(pane.id))) {
      log('[layout] dropping a malformed terminal');
      return;
    }
    if (pane.kind === 'remote') remoteIds.add(pane.id);
    panes.push(pane);
  });
  if (typeof rawActive === 'number' && Number.isInteger(rawActive) && rawActive >= read.length && rawActive < rawPanes.length) activePane = panes.length;
  if (panes.length === 0) {
    log('[layout] dropping a terminal group with no terminal left');
    return undefined;
  }
  const rawSizes = field(raw, 'sizes');
  const sizes = panes.length === rawPanes.length && Array.isArray(rawSizes) ? parsePaneSizes(rawSizes as unknown[], panes.length) : undefined;
  if (!sizes) log('[layout] sharing a terminal group\'s sizes equally: the saved ones do not fit its terminals');
  return { panes, activePane: activePane === undefined ? 0 : Math.min(activePane, panes.length - 1), sizes: sizes ?? equalPaneSizes(panes.length) };
}

// The saved groups: a malformed one is dropped and logged, and the groups past MAX_PERSISTED_TERMINALS terminals are dropped
// unread with one log line. active names a group kept, else is null.
function parseVersion2Terminals(raw: Record<string, unknown>, listWidthRem: number, log: Log): PersistedTerminals {
  const rawGroups = field(raw, 'groups');
  const rawActive = field(raw, 'active');
  const groups: PersistedTerminalGroup[] = [];
  const remoteIds = new Set<string>();
  let active: number | null = null;
  let room = MAX_PERSISTED_TERMINALS;
  if (!Array.isArray(rawGroups)) log('[layout] dropping malformed terminal groups');
  const list = Array.isArray(rawGroups) ? (rawGroups as unknown[]) : [];
  // each kept group holds a terminal, so no more than MAX_PERSISTED_TERMINALS of them are read
  let read = 0;
  for (; read < Math.min(list.length, MAX_PERSISTED_TERMINALS) && room > 0; read++) {
    const group = parseGroup(list[read], room, remoteIds, log);
    if (!group) continue;
    room -= group.panes.length;
    if (read === rawActive) active = groups.length;
    groups.push(group);
  }
  if (read < list.length) log(`[layout] dropping terminal groups past the layout's bounds: ${list.length - read}`);
  return { version: 2, listWidthRem, groups, active, editor: parseEditorTerminals(field(raw, 'editor'), room, remoteIds, log) };
}

// The editor's terminals, missing in a layout saved before they could move there; a malformed one and a remote one named
// before are dropped and logged, and those past the layout's room are dropped unread with one log line. A local one's tab
// order key, which only an editor pane has, is dropped and logged when malformed or repeated, the terminal kept.
function parseEditorTerminals(raw: unknown, room: number, remoteIds: Set<string>, log: Log): PersistedPane[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    log('[layout] dropping malformed editor terminals');
    return [];
  }
  const read = (raw as unknown[]).slice(0, room);
  if (read.length < raw.length) log(`[layout] dropping editor terminals past the layout's bounds: ${raw.length - read.length}`);
  const panes: PersistedPane[] = [];
  for (const rawPane of read) {
    const pane = parsePane(rawPane, log);
    if (!pane || (pane.kind === 'remote' && remoteIds.has(pane.id))) {
      log('[layout] dropping a malformed terminal');
      continue;
    }
    if (pane.kind === 'remote') {
      remoteIds.add(pane.id);
      panes.push(pane);
      continue;
    }
    const key = field(rawPane as Record<string, unknown>, 'key');
    if (key === undefined) panes.push(pane);
    else if (isUuid(key) && !panes.some((kept) => kept.kind === 'local' && kept.key === key)) panes.push({ ...pane, key });
    else {
      log('[layout] dropping the malformed tab key of a terminal');
      panes.push(pane);
    }
  }
  return panes;
}

// The form written before remote panes joined the layout: a flat terminal list (all local) cut into groups by their pane counts.
interface Version1Group {
  readonly panes: number;
  readonly activePane: number;
  readonly sizes: readonly number[];
}

function parseVersion1Group(raw: unknown): Version1Group | undefined {
  if (!isRecord(raw)) return undefined;
  const panes = field(raw, 'panes');
  const activePane = field(raw, 'activePane');
  const rawSizes = field(raw, 'sizes');
  if (typeof panes !== 'number' || !Number.isInteger(panes) || panes < 1 || panes > MAX_TERMINAL_GROUP_PANES) return undefined;
  if (typeof activePane !== 'number' || !Number.isInteger(activePane) || activePane < 0 || activePane >= panes) return undefined;
  const sizes = Array.isArray(rawSizes) ? parsePaneSizes(rawSizes as unknown[], panes) : undefined;
  return sizes && { panes, activePane, sizes };
}

const singleGroups = (count: number): Version1Group[] => Array.from({ length: count }, () => ({ panes: 1, activePane: 0, sizes: [1] }));

// The groups only as saved alongside exactly these terminals; anything else gives each terminal its own group. A list saved
// before split groups existed has none and needs no log line.
function parseVersion1Groups(raw: unknown, terminals: number, droppedTerminal: boolean, log: Log): Version1Group[] {
  if (raw === undefined) return singleGroups(terminals);
  const groups = Array.isArray(raw) ? (raw as unknown[]).map(parseVersion1Group) : [];
  const valid = groups.every((group): group is Version1Group => group !== undefined);
  if (!droppedTerminal && Array.isArray(raw) && valid && groups.reduce((sum, group) => sum + group.panes, 0) === terminals) return groups;
  log('[layout] the saved terminal groups do not fit the terminal list; giving each terminal its own group');
  return singleGroups(terminals);
}

// The older form as the current one: its local groups in order, the active terminal its group's active pane. The remote
// terminals it never named follow at restore as groups of one, and the next change writes the current form.
function parseVersion1Terminals(raw: Record<string, unknown>, listWidthRem: number, log: Log): PersistedTerminals {
  const rawTerminals = field(raw, 'terminals');
  const rawActive = field(raw, 'active');
  const terminals: LocalPane[] = [];
  let activeTerminal: number | undefined;
  (Array.isArray(rawTerminals) ? (rawTerminals as unknown[]) : []).slice(0, MAX_PERSISTED_TERMINALS).forEach((rawTerminal, index) => {
    const terminal = parseLocalPane(rawTerminal, log);
    if (!terminal) {
      log('[layout] dropping a malformed terminal');
      return;
    }
    if (index === rawActive) activeTerminal = terminals.length;
    terminals.push(terminal);
  });
  const kept = Array.isArray(rawTerminals) ? Math.min(rawTerminals.length, MAX_PERSISTED_TERMINALS) : 0;
  let start = 0;
  let active: number | null = null;
  const groups = parseVersion1Groups(field(raw, 'groups'), terminals.length, terminals.length !== kept, log).map((group, index): PersistedTerminalGroup => {
    const first = start;
    start += group.panes;
    const holdsActive = activeTerminal !== undefined && activeTerminal >= first && activeTerminal < start;
    if (holdsActive) active = index;
    return { panes: terminals.slice(first, start), activePane: holdsActive ? activeTerminal! - first : group.activePane, sizes: group.sizes };
  });
  return { version: 2, listWidthRem, groups, active, editor: [] };
}

/**
 * The saved terminal layout, in its current form or migrated from the older one; an out-of-range list width is clamped, and
 * keys it does not know are ignored. Each malformed group or terminal is dropped and logged.
 */
export function parsePersistedTerminals(raw: unknown, log: Log): PersistedTerminals {
  if (!isRecord(raw)) {
    log('[layout] dropping a malformed terminal list');
    return DEFAULT_PERSISTED_TERMINALS;
  }
  const version = field(raw, 'version');
  const rawWidth = field(raw, 'listWidthRem');
  const listWidthRem = typeof rawWidth === 'number' && Number.isFinite(rawWidth) ? clampListWidth(rawWidth) : DEFAULT_PERSISTED_TERMINALS.listWidthRem;
  if (version === undefined) return parseVersion1Terminals(raw, listWidthRem, log);
  if (version === 2) return parseVersion2Terminals(raw, listWidthRem, log);
  log('[layout] ignoring the terminal layout: unknown version');
  return DEFAULT_PERSISTED_TERMINALS;
}

export function parseWindowLayout(text: string, log: Log): WindowLayout {
  const parsed: unknown = JSON.parse(text);
  const version = isRecord(parsed) ? field(parsed, 'version') : undefined;
  if (!isRecord(parsed) || (version !== SCHEMA_VERSION && version !== 1)) {
    log(`[layout] ignoring ${WINDOW_LAYOUT_FILE}: unknown schema`);
    return { sidebar: DEFAULT_SHELL_LAYOUT, views: EMPTY_VIEW_STATES, editor: EMPTY_EDITOR, terminals: DEFAULT_PERSISTED_TERMINALS, scmSelected: {}, paneLayouts: {} };
  }
  const rawWindow = field(parsed, 'window');
  const placement = rawWindow === undefined ? undefined : parsePlacement(rawWindow);
  if (rawWindow !== undefined && !placement) log('[layout] dropping malformed window bounds');
  const rawSidebar = field(parsed, 'sidebar');
  const sidebar = rawSidebar === undefined ? undefined : parseSidebarOfVersion(version, rawSidebar, log);
  if (rawSidebar !== undefined && !sidebar?.layout) log('[layout] dropping a malformed sidebar layout');
  const rawEditor = field(parsed, 'editor');
  const editor = rawEditor === undefined ? EMPTY_EDITOR : parsePersistedEditor(rawEditor, log);
  const rawTerminals = field(parsed, 'terminals');
  const terminals = rawTerminals === undefined ? DEFAULT_PERSISTED_TERMINALS : parsePersistedTerminals(rawTerminals, log);
  const rawScmSelected = field(parsed, 'scmSelected');
  const scmSelected = rawScmSelected === undefined ? {} : parseScmSelected(rawScmSelected, log);
  const rawPaneLayouts = field(parsed, 'paneLayouts');
  const paneLayouts = rawPaneLayouts === undefined ? {} : chatPanes.parsePaneLayouts(rawPaneLayouts, log);
  return { ...(placement ? { window: placement } : {}), sidebar: sidebar?.layout ?? DEFAULT_SHELL_LAYOUT, views: sidebar?.views ?? EMPTY_VIEW_STATES, editor, terminals, scmSelected, paneLayouts };
}

function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function centerDistance(a: Rect, b: Rect): number {
  return Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2));
}

/**
 * Bounds that lie on a display: kept on the work area they overlap most, else moved onto the nearest one. The window
 * shrinks to fit that work area, but never below the window minimum.
 */
export function clampToWorkAreas(bounds: Rect, workAreas: readonly Rect[]): Rect {
  if (workAreas.length === 0) return bounds;
  const target = workAreas.reduce((best, area) => {
    const overlap = overlapArea(bounds, area) - overlapArea(bounds, best);
    if (overlap !== 0) return overlap > 0 ? area : best;
    return centerDistance(bounds, area) < centerDistance(bounds, best) ? area : best;
  });
  const width = Math.max(MIN_WINDOW_WIDTH, Math.min(bounds.width, target.width));
  const height = Math.max(MIN_WINDOW_HEIGHT, Math.min(bounds.height, target.height));
  const x = Math.max(target.x, Math.min(bounds.x, target.x + target.width - width));
  const y = Math.max(target.y, Math.min(bounds.y, target.y + target.height - height));
  return { x, y, width, height };
}

/** The default window centered on a work area and fit to it, as VS Code's `validateWindowState` fits a new window. */
export function defaultWindowBounds(workArea: Rect): Rect {
  const width = Math.min(DEFAULT_WINDOW_WIDTH, workArea.width);
  const height = Math.min(DEFAULT_WINDOW_HEIGHT, workArea.height);
  const centered = { x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + Math.round((workArea.height - height) / 2), width, height };
  return clampToWorkAreas(centered, [workArea]);
}

// Bounds main applied to a new window, and the window's own read of them right after.
export interface AppliedBounds {
  readonly bounds: Rect;
  readonly read: Rect;
}

/**
 * The normal bounds to persist. While the window still reads what it read right after main applied its bounds, those
 * bounds, since Electron's DIP writes and reads need not round-trip (electron/electron#51572) and a read saved on every
 * launch would move or grow the window each time.
 */
export function boundsToPersist(applied: AppliedBounds | undefined, read: Rect): Rect {
  const same = applied && applied.read.x === read.x && applied.read.y === read.y && applied.read.width === read.width && applied.read.height === read.height;
  return same ? applied.bounds : read;
}

// A key of every kind of view state, at the end of its record, as its newest entry.
function keyedLast<T>(record: Readonly<Record<string, T>>, key: string, value: T): Record<string, T> {
  // fromEntries defines each key, so a "__proto__" key stays an entry and never sets the prototype
  return Object.fromEntries([...Object.entries(record).filter(([candidate]) => candidate !== key), [key, value]]);
}

/** The view state with the save's key as the newest entry of its kind, within the layout's bounds. */
function withSaved(views: ViewStates, save: ShellViewStateSave): ViewStates {
  switch (save.kind) {
    case 'files':
      return { ...views, files: boundFilesViewStates(keyedLast(views.files, save.key, save.state)) };
    case 'search':
      return { ...views, search: Object.fromEntries(Object.entries(keyedLast(views.search, save.key, save.state)).slice(-MAX_SEARCH_VIEW_STATES)) };
    case 'repositories':
      return { ...views, repositories: boundRepositoryViewStates(keyedLast(views.repositories, save.key, save.rows)) };
    case 'folded':
      return { ...views, folded: boundFoldedGroups(keyedLast(views.folded, save.key, save.groups)) };
    case 'graph':
      return { ...views, graph: boundGraphChoices(keyedLast(views.graph, save.key, save.choice)) };
  }
}

function own<T>(record: Readonly<Record<string, T>>, key: string): T | null {
  return Object.hasOwn(record, key) ? record[key]! : null;
}

// The window's placement, the sidebar layout, the grid, each chat's pane layout, the open editors, the terminal list and the
// view state under userData; a relaunch restores them.
export class WindowLayoutStore {
  private readonly filePath: string;
  private placement: WindowPlacement | undefined;
  private sidebarLayout: ShellLayout = DEFAULT_SHELL_LAYOUT;
  private viewStates: ViewStates = EMPTY_VIEW_STATES;
  // each key's revision by kind, bumped only by the store's own changes, never by a save; in memory, so 0 at launch
  private readonly revisions: { readonly [K in ViewStateKind]: Map<string, number> } = { files: new Map(), search: new Map(), repositories: new Map(), folded: new Map(), graph: new Map() };
  private editorLayout: PersistedEditor = EMPTY_EDITOR;
  private terminalLayout: PersistedTerminals = DEFAULT_PERSISTED_TERMINALS;
  private scmSelectedLayout: Readonly<Record<string, string>> = {};
  private paneLayouts: chatPanes.PaneLayouts = {};
  // a write queued that has not built its text yet, which takes the state current when it does
  private queuedWrite: Promise<void> | undefined;
  private sealed = false;
  private readonly log: Log;

  constructor(userDataDir: string, log: Log) {
    this.filePath = path.join(userDataDir, WINDOW_LAYOUT_FILE);
    this.log = log;
    let text: string | undefined;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (text === undefined) return;
    try {
      const parsed = parseWindowLayout(text, log);
      this.placement = parsed.window;
      this.sidebarLayout = parsed.sidebar;
      this.viewStates = parsed.views;
      this.editorLayout = parsed.editor;
      this.terminalLayout = parsed.terminals;
      this.scmSelectedLayout = parsed.scmSelected;
      this.paneLayouts = parsed.paneLayouts;
    } catch (err) {
      log(`[layout] ignoring unreadable ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  window(): WindowPlacement | undefined {
    return this.placement;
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

  sidebar(): ShellLayout {
    return this.sidebarLayout;
  }

  setWindow(placement: WindowPlacement): void {
    if (this.sealed) return;
    const current = this.placement;
    if (current && JSON.stringify(current) === JSON.stringify(placement)) return;
    this.placement = placement;
    this.persist();
  }

  editor(): PersistedEditor {
    return this.editorLayout;
  }

  setEditor(editor: PersistedEditor): void {
    if (this.sealed || JSON.stringify(this.editorLayout) === JSON.stringify(editor)) return;
    this.editorLayout = editor;
    this.persist();
  }

  terminals(): PersistedTerminals {
    return this.terminalLayout;
  }

  setTerminals(terminals: PersistedTerminals): void {
    if (this.sealed || JSON.stringify(this.terminalLayout) === JSON.stringify(terminals)) return;
    this.terminalLayout = terminals;
    this.persist();
  }

  scmSelected(projectKey: string): string | undefined {
    return Object.hasOwn(this.scmSelectedLayout, projectKey) ? this.scmSelectedLayout[projectKey] : undefined;
  }

  setScmSelected(projectKey: string, root: string): void {
    if (this.sealed || this.scmSelected(projectKey) === root) return;
    const others = Object.entries(this.scmSelectedLayout).filter(([key]) => key !== projectKey);
    this.scmSelectedLayout = Object.fromEntries(newestSelections([...others, [projectKey, root]], this.log));
    this.persist();
  }

  /** The view state, every key of every kind. */
  views(): ViewStates {
    return this.viewStates;
  }

  /** The key's revision: how many times the store changed its content itself this run. */
  revision(kind: ViewStateKind, key: string): number {
    return this.revisions[kind].get(key) ?? 0;
  }

  /**
   * A shell's save of one key, as its newest entry within the layout's bounds; refused (false) while sealed and when its
   * revision is below the key's, since the shell based it on content the store changed since.
   */
  saveViewState(save: ShellViewStateSave): boolean {
    if (this.sealed || save.revision < this.revision(save.kind, save.key)) return false;
    const views = withSaved(this.viewStates, save);
    const entry = (states: ViewStates): unknown => own<unknown>(states[save.kind], save.key);
    if (JSON.stringify(entry(views)) === JSON.stringify(entry(this.viewStates))) return true;
    this.viewStates = views;
    this.persist();
    return true;
  }

  /** The saved state of what the window shows, each part with its key's revision (ShellViewState). */
  viewStateFor(shown: { readonly filesKey?: string; readonly projectKey?: string; readonly graphRoot: (root: string) => boolean }): ShellViewState {
    const { filesKey, projectKey } = shown;
    const views = this.viewStates;
    const at = (kind: ViewStateKind, key: string): { key: string; revision: number } => ({ key, revision: this.revision(kind, key) });
    const roots = [...new Set([...Object.keys(views.graph), ...this.revisions.graph.keys()])].filter(shown.graphRoot);
    return {
      files: filesKey === undefined ? null : { ...at('files', filesKey), state: own(views.files, filesKey) },
      search: projectKey === undefined ? null : { ...at('search', projectKey), state: own(views.search, projectKey) },
      repositories: projectKey === undefined ? null : { ...at('repositories', projectKey), rows: own(views.repositories, projectKey) },
      folded: projectKey === undefined ? null : { ...at('folded', projectKey), groups: own(views.folded, projectKey) },
      graph: roots.map((root) => ({ ...at('graph', root), choice: own(views.graph, root) })),
    };
  }

  /** A deleted worktree's root key: its selected repository and Files state go, and the Graph choices of repositories inside its folder. */
  forgetRoot(key: string, folder?: { readonly fsPath: string; readonly os: NodeJS.Platform }): void {
    if (this.sealed) return;
    const without = <T>(record: Readonly<Record<string, T>>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([candidate]) => candidate !== key));
    const { files, graph } = this.viewStates;
    const views: ViewStates = {
      ...this.viewStates,
      files: without(files),
      graph: folder ? Object.fromEntries(Object.entries(graph).filter(([root]) => !isInsideFolder(folder, folder.fsPath, root))) : graph,
    };
    const scmSelected = without(this.scmSelectedLayout);
    if (JSON.stringify([views, scmSelected]) === JSON.stringify([this.viewStates, this.scmSelectedLayout])) return;
    this.scmSelectedLayout = scmSelected;
    this.changeViews(views);
    this.persist();
  }

  /**
   * A project `stays` does not keep goes with its Search state, expanded Repositories rows, folded chat groups, Files states
   * (its worktrees' included) and pane layouts, and so does every Graph choice `graphRootStays` does not keep
   * (docs/invariants.md "Main applies the bounds of the shell's slots").
   */
  forgetProjectsExcept(stays: (projectKey: string) => boolean, graphRootStays: (root: string) => boolean): void {
    if (this.sealed) return;
    const kept = <T>(record: Readonly<Record<string, T>>, keeps: (key: string) => boolean): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([key]) => keeps(key)));
    const { files, search, repositories, folded, graph } = this.viewStates;
    const views: ViewStates = {
      files: kept(files, (key) => {
        const root = parseRootKey(key);
        return root !== undefined && stays(root.projectKey);
      }),
      search: kept(search, stays),
      repositories: kept(repositories, stays),
      folded: kept(folded, stays),
      graph: kept(graph, graphRootStays),
    };
    const paneLayouts = chatPanes.forgetProjectsExcept(this.paneLayouts, stays);
    const same = VIEW_STATE_KINDS.every((kind) => Object.keys(views[kind]).length === Object.keys(this.viewStates[kind]).length);
    if (same && paneLayouts === this.paneLayouts) return;
    this.changeViews(views);
    this.paneLayouts = paneLayouts;
    this.persist();
  }

  /**
   * A relocated project: everything saved under `from` names `to`, `location` being the project's machine; a second call
   * changes nothing (docs/invariants.md "Main applies the bounds of the shell's slots").
   */
  relocateProject(from: { readonly key: string; readonly fsPath: string }, to: { readonly key: string; readonly fsPath: string }, location: { readonly os: NodeJS.Platform }): void {
    if (this.sealed) return;
    const file = (ref: FileRef): FileRef => (ref.projectKey === from.key ? { ...ref, projectKey: to.key } : ref);
    const tabs = this.editorLayout.tabs.map((saved) => rekeyedTab(saved, from.key, to.key));
    // a saved tab's order key hashes what it saves, so its place moves to the key its re-keyed form hashes to
    const movedKeys = new Map(this.editorLayout.tabs.map((saved, index) => [savedTabKey(saved), savedTabKey(tabs[index]!)]));
    const savedOrder = this.editorLayout.order;
    // a key the merge target holds already keeps the target's place
    const order = savedOrder && [...new Set(savedOrder.flatMap((key) => {
      const moved = movedKeys.get(key) ?? key;
      return moved !== key && savedOrder.includes(moved) ? [] : [moved];
    }))];
    const pane = (saved: PersistedPane): PersistedPane => (saved.kind === 'local' && saved.projectKey === from.key ? { ...saved, projectKey: to.key } : saved);
    const root = (rootPath: string): string => movedWithFolder(location, from.fsPath, to.fsPath, rootPath) ?? rootPath;
    const rekeyed = <T>(record: Readonly<Record<string, T>>, map: (key: string) => string, value: (entry: T) => T = (entry) => entry): Record<string, T> => {
      const entries = Object.entries(record);
      const kept = new Set(entries.map(([key]) => key));
      // fromEntries defines each key, so a "__proto__" key stays an entry and never sets the prototype
      return Object.fromEntries(entries.flatMap(([key, entry]): Array<[string, T]> => {
        const next = map(key);
        if (next === key) return [[key, value(entry)]];
        return kept.has(next) ? [] : [[next, value(entry)]];
      }));
    };
    const projectKey = (key: string): string => (key === from.key ? to.key : key);
    // a worktree's root key names its project first, so it moves with the project
    const filesKey = (key: string): string => {
      const root = parseRootKey(key);
      return root?.worktreeId !== undefined && root.projectKey === from.key ? rootKey({ projectKey: to.key, worktreeId: root.worktreeId }) : projectKey(key);
    };
    const keyOf: { readonly [K in ViewStateKind]: (key: string) => string } = { files: filesKey, search: projectKey, repositories: projectKey, folded: projectKey, graph: root };
    const editor: PersistedEditor = { ...this.editorLayout, tabs, recent: this.editorLayout.recent.map(file), ...(order ? { order } : {}) };
    const { groups, editor: editorPanes } = this.terminalLayout;
    const terminals: PersistedTerminals = { ...this.terminalLayout, groups: groups.map((group) => ({ ...group, panes: group.panes.map(pane) })), editor: editorPanes.map(pane) };
    const { files, search, repositories, folded, graph } = this.viewStates;
    const views: ViewStates = {
      files: rekeyed(files, filesKey),
      search: rekeyed(search, projectKey),
      repositories: rekeyed(repositories, projectKey),
      folded: rekeyed(folded, projectKey),
      graph: rekeyed(graph, root),
    };
    const scmSelected = rekeyed(this.scmSelectedLayout, projectKey, root);
    const paneLayouts = chatPanes.relocate(this.paneLayouts, from.key, to.key);
    // a rename does not change content: each moved key's revision goes with it, never below the target's own
    for (const kind of VIEW_STATE_KINDS) {
      for (const [key, revision] of [...this.revisions[kind]]) {
        const next = keyOf[kind](key);
        if (next !== key) this.revisions[kind].set(next, Math.max(revision, this.revision(kind, next)));
      }
    }
    const unchanged = JSON.stringify([editor, terminals, views, scmSelected]) === JSON.stringify([this.editorLayout, this.terminalLayout, this.viewStates, this.scmSelectedLayout]);
    if (unchanged && paneLayouts === this.paneLayouts) return;
    if (!unchanged) {
      this.editorLayout = editor;
      this.terminalLayout = terminals;
      this.viewStates = views;
      this.scmSelectedLayout = scmSelected;
    }
    this.paneLayouts = paneLayouts;
    this.persist();
  }

  /** The shown layout; with a scope, its per-chat parts become that chat's layout and its project's last-changed one. */
  setSidebar(layout: ShellLayout, scope?: ShellLayoutScope): void {
    if (this.sealed) return;
    const paneLayouts = scope ? chatPanes.recordPane(this.paneLayouts, scope, chatPanes.paneLayoutOf(layout)) : this.paneLayouts;
    const same = JSON.stringify(this.sidebarLayout) === JSON.stringify(layout);
    if (same && paneLayouts === this.paneLayouts) return;
    if (!same) this.sidebarLayout = layout;
    this.paneLayouts = paneLayouts;
    this.persist();
  }

  /**
   * A shell report made under a chat that no longer shows: `change` applied to the shown layout gives its window-wide parts,
   * while the shown chat's per-chat parts stay, and applied to `scope`'s own layout that chat's; with no scope no chat's.
   */
  savePane(scope: ShellLayoutScope | undefined, change: (layout: ShellLayout) => ShellLayout): void {
    if (this.sealed) return;
    const shown = this.sidebarLayout;
    const chatLayout = (reported: ShellLayoutScope): ShellLayout => chatPanes.withPaneLayout(shown, chatPanes.paneFor(this.paneLayouts, reported) ?? chatPanes.paneLayoutOf(shown));
    const paneLayouts = scope ? chatPanes.recordPane(this.paneLayouts, scope, chatPanes.paneLayoutOf(change(chatLayout(scope)))) : this.paneLayouts;
    const layout = chatPanes.withPaneLayout(change(shown), chatPanes.paneLayoutOf(shown));
    const same = JSON.stringify(shown) === JSON.stringify(layout);
    if (same && paneLayouts === this.paneLayouts) return;
    if (!same) this.sidebarLayout = layout;
    this.paneLayouts = paneLayouts;
    this.persist();
  }

  /** The chat's own pane layout, else its project's last-changed one, else undefined. */
  paneLayoutFor(scope: ShellLayoutScope): chatPanes.PaneLayout | undefined {
    return chatPanes.paneFor(this.paneLayouts, scope);
  }

  /** The chat shows: its pane is the newest used, or the shown pane becomes its own while it has none; no `last` changes. */
  chatShown(scope: ShellLayoutScope): void {
    this.setPaneLayouts(chatPanes.chatShown(this.paneLayouts, scope, chatPanes.paneLayoutOf(this.sidebarLayout)));
  }

  /** A new chat's first save gave it its stored id; replace: a clear's move, whose entry wins over the one `to` has. */
  renameChat(from: string, to: string, replace = false): void {
    this.setPaneLayouts(chatPanes.renameChat(this.paneLayouts, from, to, replace));
  }

  /** The chat works in projectKey now. */
  moveChat(chatId: string, projectKey: string): void {
    this.setPaneLayouts(chatPanes.moveChat(this.paneLayouts, chatId, projectKey));
  }

  /** The chat was deleted, or a new one closed for good. */
  forgetChat(chatId: string): void {
    this.setPaneLayouts(chatPanes.forgetChat(this.paneLayouts, chatId));
  }

  /** Forget Host: the host's projects' view state and pane layouts go; its repositories' Graph choices go with the project list's change. */
  forgetHost(authority: string): void {
    this.forgetProjectsExcept((projectKey) => authorityKeyOfProject(projectKey) !== authority, () => true);
  }

  private setPaneLayouts(paneLayouts: chatPanes.PaneLayouts): void {
    if (this.sealed || paneLayouts === this.paneLayouts) return;
    this.paneLayouts = paneLayouts;
    this.persist();
  }

  // The store's own change of the view state: every key whose content it changes or drops gets a new revision.
  private changeViews(views: ViewStates): void {
    for (const kind of VIEW_STATE_KINDS) {
      const before: Readonly<Record<string, unknown>> = this.viewStates[kind];
      const after: Readonly<Record<string, unknown>> = views[kind];
      for (const [key, entry] of Object.entries(before)) {
        if (!Object.hasOwn(after, key) || JSON.stringify(after[key]) !== JSON.stringify(entry)) this.revisions[kind].set(key, this.revision(kind, key) + 1);
      }
    }
    this.viewStates = views;
  }

  // Clear Search History: every project's inputs forget what they held, as VS Code's clears the workspace's. The shown
  // project's key gets a new revision whatever the store held, since its view may hold history it has not saved yet.
  clearSearchHistory(shownProjectKey?: string): void {
    if (this.sealed) return;
    const shownRevision = shownProjectKey === undefined ? undefined : this.revision('search', shownProjectKey);
    const search = Object.fromEntries(Object.entries(this.viewStates.search).map(([key, state]) => [key, { ...state, history: EMPTY_SEARCH_HISTORY }]));
    const changed = JSON.stringify(search) !== JSON.stringify(this.viewStates.search);
    if (changed) this.changeViews({ ...this.viewStates, search });
    if (shownProjectKey !== undefined && this.revision('search', shownProjectKey) === shownRevision) this.revisions.search.set(shownProjectKey, this.revision('search', shownProjectKey) + 1);
    if (changed) this.persist();
  }

  // Restore default layout (docs/invariants.md "Each chat keeps its own pane layout").
  reset(scope?: ShellLayoutScope): void {
    if (this.sealed) return;
    this.placement = undefined;
    this.sidebarLayout = DEFAULT_SHELL_LAYOUT;
    this.changeViews({ ...this.viewStates, folded: {} });
    if (scope) this.paneLayouts = chatPanes.recordPane(this.paneLayouts, scope, chatPanes.paneLayoutOf(this.sidebarLayout));
    this.persist();
  }

  // A launch with damocles.desktop.restoreLayout off: the default layout, no saved editors, terminals, view state, selected
  // repositories or pane layouts.
  clear(): void {
    if (this.sealed) return;
    this.editorLayout = EMPTY_EDITOR;
    this.terminalLayout = DEFAULT_PERSISTED_TERMINALS;
    this.placement = undefined;
    this.sidebarLayout = DEFAULT_SHELL_LAYOUT;
    this.changeViews(EMPTY_VIEW_STATES);
    this.scmSelectedLayout = {};
    this.paneLayouts = {};
    this.persist();
  }

  /** Settles once every write to the file, one queued meanwhile included, has landed or failed; a quit awaits it. */
  flush(): Promise<void> {
    return jsonConfigWritesSettled(this.filePath);
  }

  private persist(): void {
    if (this.queuedWrite) return;
    const write = writeJsonConfig(this.filePath, () => {
      this.queuedWrite = undefined;
      return `${JSON.stringify(this.snapshot(), null, 2)}\n`;
    });
    this.queuedWrite = write;
    void write.catch((err: unknown) => {
      this.log(`[layout] failed to write ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => {
      // a write that failed before it built its text
      if (this.queuedWrite === write) this.queuedWrite = undefined;
    });
  }

  private snapshot(): Record<string, unknown> {
    const placement = this.placement;
    return {
      version: SCHEMA_VERSION,
      ...(placement ? { window: { ...placement.bounds, maximized: placement.maximized, fullScreen: placement.fullScreen } } : {}),
      sidebar: sidebarWithSections(this.sidebarLayout, this.viewStates),
      editor: this.editorLayout,
      terminals: this.terminalLayout,
      scmSelected: this.scmSelectedLayout,
      paneLayouts: this.paneLayouts,
    };
  }
}
