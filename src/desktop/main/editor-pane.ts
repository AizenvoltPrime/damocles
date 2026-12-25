import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { Disposable } from '../../platform/disposable';
import type { ActiveEditorContext, DiffSide } from '../../platform/editor-service';
import type { SettingsStore } from '../../platform/settings-store';
import type { SettingsFileScope } from '../../shared/types/messages';
import { folderKey, folderKeyOn } from '../../core/workspace-folders/folder-key';
import { visibleText } from '../../shared/visible-text';
import { LocalizedError, type LocalizedText } from '../../shared/localized-text';
import {
  type EditorCommand,
  type EditorConflictResult,
  type EditorSaveResult,
  type EditorSelectionRange,
  type EditorTabAction,
  type EditorTabKind,
  EDITOR_FORMAT_TIMEOUT_MS,
  type FileRef,
  type FilesMutationResult,
  type NotDisplayedReason,
  type SearchEditorConfig,
  type SearchEditorMessage,
  type SearchEditorOpenResult,
  type SearchRange,
  type ShellDocumentContent,
  type ShellEditorDocument,
  type ShellEditorSettings,
  type ShellEditorState,
  type ShellDiffGit,
  type ShellDiffSide,
  type ShellEditorTab,
  type ShellFileGit,
  type ShellHtmlPreview,
  type ShellViewer,
  type ShellPatchSide,
  type ShellPatchTab,
  type ShellJobLogTab,
  type ShellTimelineTab,
} from '../preload/shell-channels';
import type { QuitPdfRow } from '../preload/overlay-channels';
import type { ViewerFormat } from '../../shared/file-viewer-api';
import type { ScmChangesTab, ScmCommitFile, ScmMergeInputsResult } from '../preload/scm-channels';
import type { ChatReviewScope, ChatReviewTab } from '../preload/review-channels';
import type { ChangeGroup } from '../../core/scm/repository';
import { parseRootKey } from '../preload/folder-root';
import { authorityKeyOfProject, pathFor } from '../../shared/project-location';
import { linuxToWindowsPath } from './remote/wsl/wsl-paths';
import {
  EDITOR_AUTO_SAVES,
  EDITOR_AUTO_SAVE_SETTING,
  EDITOR_DETECT_INDENTATION_SETTING,
  EDITOR_FONT_SIZE_SETTING,
  EDITOR_FORMAT_ON_SAVE_SETTING,
  EDITOR_MINIMAP_SETTING,
  EDITOR_RENDER_WHITESPACES,
  EDITOR_RENDER_WHITESPACE_SETTING,
  EDITOR_TAB_SIZE_SETTING,
  EDITOR_WORD_WRAPS,
  EDITOR_WORD_WRAP_SETTING,
  isDesktopSettingValue,
} from '../local-services/desktop-configuration';
import type { BackupRecord } from './documents/backups';
import { filesFailureMessage, settleFilesAction, type FilesFailed, type FilesOpenResult } from './files/files-failure';
import { isDocumentDirty, isViewerDocument, movedPath, RefusedPathError, uploadMergeLabels, type Document, type DocumentService, type Location, type ShellEdit, type TextDocument } from './documents/document-service';
import type { FormatTarget } from './formatting/format-service';
import { DEFAULT_SEARCH_EDITOR_CONFIG, resultLocation } from './search/search-editor-format';
import { projectOfPath, type Project } from '../local-services/confine';
import { languageIdForName } from './platform/editor-document';
import type { BrowserTabsEditor } from './browser-tabs';
import type { FocusAsk, OpenFocus, TabFocus } from './open-focus';
import { chatTabKey, parseChatTabKey } from './chat-tab-keys';
import type { AskMessage } from './message-dialog';
import type { AuthorityMentionTarget } from './mention-authority';
import { isServablePreviewPath } from '../../core/served-pages/serve-policy';

// A path a remote project's file has names the target's file, never one this computer's git or file manager may act on.
function isLocalLocation(location: { readonly projectKey?: string; readonly host?: string }): boolean {
  if (location.host !== undefined) return false;
  return location.projectKey === undefined || authorityKeyOfProject(location.projectKey) === 'local';
}

/**
 * The path File Explorer reveals a document at: a local one's own, a WSL distro's as linuxToWindowsPath names it; undefined for
 * any other host's, whose path this computer cannot open.
 */
export function revealPathOf(location: { readonly path: string; readonly projectKey?: string; readonly host?: string }, wslDistro: (authorityKey: string) => string | undefined): string | undefined {
  if (isLocalLocation(location)) return location.path;
  const authority = location.host ?? (location.projectKey === undefined ? undefined : authorityKeyOfProject(location.projectKey));
  const distro = authority === undefined ? undefined : wslDistro(authority);
  return distro === undefined ? undefined : linuxToWindowsPath(distro, location.path);
}

// Recent files Quick Open lists first, most recent first.
export const MAX_RECENT_FILES = 50;
// The saved tab arrangement's bounds (PersistedEditor.order): room for every tab the layout and the chats keep, and for a
// chat tab key of two bounded ids.
export const MAX_TAB_ORDER_KEYS = 1000;
export const MAX_TAB_ORDER_KEY_LENGTH = 1024;
// The log tab re-reads its file at most this often while it grows.
const LOG_RELOAD_MS = 1000;
// The shell must answer editor:flush within this; a dead or hung page leaves main with its last mirrored text.
export const FLUSH_TIMEOUT_MS = 2000;
// A flush that formats first waits this much longer per document: Prettier's budgets to load and to format
// (formatter-hosts.ts) plus the round trips.
export const FORMAT_FLUSH_MS_PER_DOCUMENT: number = 2 * EDITOR_FORMAT_TIMEOUT_MS + 1000;

type FileTabKind = Exclude<EditorTabKind, 'browser' | 'designPreview' | 'artifact' | 'terminal'>;

// a tab whose document shows in a FileViewers view
const isViewerKind = (kind: EditorTabKind): kind is 'media' | 'pdf' => kind === 'media' || kind === 'pdf';

// Tabs that are no file, whatever document they hold.
const NO_PATH_TAB_KINDS: ReadonlySet<EditorTabKind> = new Set(['untitled', 'changes', 'review', 'timeline', 'merge', 'jobLog', 'artifactGallery']);

// A side main never sends as text (a git blob that is missing, too large or binary), shown as its reason only.
export interface NotShownSide {
  readonly name: string;
  readonly notDisplayed: NotDisplayedReason;
  readonly bytes?: number;
}

// A remote diff's file: a file of that host's roots by FileRef, or any other absolute path on the host.
export type RemoteDiffTarget = FileRef | { readonly authority: string; readonly path: string };

// A remote diff's side: a file of that host, a core-originated text, or a side not shown as text.
export type RemoteDiffSide = { readonly file: RemoteDiffTarget } | { readonly name: string; readonly content: string } | NotShownSide;

// The repository a source control diff shows a change of, and the change's file and group when its git side refreshes.
export interface ScmDiffOrigin {
  readonly repoId: string;
  readonly git?: Omit<ShellDiffGit, 'repoId'>;
}

function scmFlags(scm: ScmDiffOrigin | undefined): { readonly scmRepoId?: string; readonly scmGit?: Omit<ShellDiffGit, 'repoId'> } {
  return scm ? { scmRepoId: scm.repoId, ...(scm.git ? { scmGit: scm.git } : {}) } : {};
}

type DiffFlags = { readonly conflictCompare?: true; readonly replacePreview?: true; readonly scmRepoId?: string; readonly scmGit?: Omit<ShellDiffGit, 'repoId'> };

// Two files' patch as the damocles command's --diff hands it over; a binary or too large pair shows only why.
export interface PatchDiff {
  readonly left: ShellPatchSide;
  readonly right: ShellPatchSide;
  readonly content: { readonly kind: 'patch'; readonly patch: string } | { readonly kind: 'binary' | 'tooLarge' };
}

// A source control group's multi-file diff (ChangesTab.vue); its entries follow the repository's status while it is open.
export interface ChangesTabState {
  readonly title: string;
  readonly changes: ScmChangesTab;
}

// Where a file is: its native path, and its project place when it lies inside an open project, else the host holding it.
interface Place {
  readonly path: string;
  readonly projectKey?: string;
  readonly relativePath?: string;
  readonly host?: string;
}

// The file a diff shows, which names its tab: a side's document when one is that file (it follows a rename itself), else
// the file's place, which a Files rename moves.
type DiffSubject = { readonly documentId: string } | { readonly place: Place };

// A file tab; page tabs belong to the browser tabs (BrowserTabSource).
interface Tab {
  readonly id: string;
  kind: FileTabKind;
  documentId?: string;
  // title: the tab title given the subject's current name (diffEditorInput.ts derives a diff's label from its resources)
  // conflictCompare: the conflict bar's Compare (on disk against the buffer); replacePreview: Search's replace preview
  diff?: {
    readonly originalId: string;
    readonly modifiedId: string;
    readonly title: (fileName: string) => string;
    subject: DiffSubject;
    readonly conflictCompare?: true;
    readonly replacePreview?: true;
    // the repository whose change source control opened here (Close All Diff Editors, a disposed repository)
    readonly scmRepoId?: string;
    // the change's file and group, whose index side main refreshes after each status (ShellDiffGit)
    readonly scmGit?: Omit<ShellDiffGit, 'repoId'>;
  };
  changes?: ChangesTabState;
  // two files' read-only patch; its document is released with the tab
  patch?: ShellPatchTab;
  // a chat's review (D60), kept current by its owner
  review?: ChatReviewTab;
  timeline?: ShellTimelineTab & { readonly title: string };
  // the Result is the tab's documentId; upload: an offline save that met a changed target, whose inputs are its document's
  merge?: ({ readonly repoId: string; readonly path: string } | { readonly upload: true; readonly path: string }) & { readonly title: string };
  // the authority whose text the tab shows when no project file is its source (a remote core's markdown)
  textAuthority?: string;
  // an htmlPreview tab's file, which it shows through its HtmlPreviews view and no document
  htmlPreview?: FileRef;
  // an artifactGallery tab's project, one tab per project, which the shell lists through main's gallery channels
  artifactGallery?: { readonly projectKey: string };
  // a CI job's log, which main/forge/job-log-tabs.ts feeds and keeps current
  jobLog?: ShellJobLogTab;
  // what the layout keeps of a tab its owner reopens (TabOpen.saved)
  saved?: OwnedTab;
}

function diffTab(title: (fileName: string) => string, original: Document, modified: Document, subject: DiffSubject, flags: DiffFlags): Tab {
  return { id: randomUUID(), kind: 'diff', diff: { originalId: original.id, modifiedId: modified.id, title, subject, ...flags } };
}

function isAwaiting(item: Tab | AwaitingRestore): item is AwaitingRestore {
  return 'after' in item;
}

// What the active tab is to source control (MenuState.editorGit).
export type ActiveEditorGit = 'file' | 'workingTreeDiff' | 'indexDiff' | null;

// The text document the active tab edits (MenuState.editorDocument): writable unless read-only, formattable when writable source.
export interface ActiveEditorDocument {
  readonly writable: boolean;
  readonly formattable: boolean;
}

// Whether a tab of the kind edits its document's text in a Monaco editor, the shell's only Save and Format path; a new kind
// must say so here.
const EDITS_TEXT: Readonly<Record<EditorTabKind, boolean>> = {
  code: true,
  untitled: true,
  settings: true,
  log: true,
  searchEditor: true,
  diff: true,
  merge: true,
  markdownPreview: false,
  image: false,
  notDisplayed: false,
  changes: false,
  review: false,
  timeline: false,
  htmlPreview: false,
  artifactGallery: false,
  browser: false,
  designPreview: false,
  artifact: false,
  terminal: false,
  jobLog: false,
  media: false,
  pdf: false,
};

// A persisted tab names its file; ids are issued again on restore.
export type PersistedTab =
  | { readonly kind: 'code' | 'markdownPreview' | 'image' | 'notDisplayed'; readonly file: FileRef; readonly backupId?: string }
  // a file of this computer outside every project, by its realpath, reopened only while that path still resolves to itself
  | { readonly kind: 'code' | 'markdownPreview' | 'image' | 'notDisplayed'; readonly path: string; readonly backupId?: string }
  // a host's file outside every project, by its realpath there, reopened the same way once the host connects
  | { readonly kind: 'code' | 'markdownPreview' | 'image' | 'notDisplayed'; readonly authority: string; readonly path: string }
  | { readonly kind: 'settings'; readonly scope: SettingsFileScope; readonly backupId?: string }
  | { readonly kind: 'htmlPreview'; readonly file: FileRef }
  // audio, video or a PDF, which opens at its start: a project's file, or one outside every project by its realpath as above
  | { readonly kind: 'media' | 'pdf'; readonly file: FileRef }
  | { readonly kind: 'media' | 'pdf'; readonly path: string }
  | { readonly kind: 'media' | 'pdf'; readonly authority: string; readonly path: string }
  | { readonly kind: 'artifactGallery'; readonly projectKey: string }
  // a file of the logs directory, by name
  | { readonly kind: 'log'; readonly name: string }
  | { readonly kind: 'untitled'; readonly backupId: string }
  // a saved Search Editor reopens from its .code-search file; an untitled one from its backup, else from its header alone
  | { readonly kind: 'searchEditor'; readonly file: FileRef; readonly backupId?: string }
  | { readonly kind: 'searchEditor'; readonly projectKey?: string; readonly config: SearchEditorConfig; readonly backupId?: string }
  | OwnedTab;

// A source control repository as a saved tab names it across a relaunch, which gives every repository a new id: its root key
// and its root relative to that root's folder, '/'-separated ('' for the folder itself, '..' leading to a parent repository).
export interface SavedRepo {
  readonly projectKey: string;
  readonly root: string;
}

// A ref of a saved Compare: its commit and the name the tab's title shows for it.
export interface SavedRef {
  readonly hash: string;
  readonly label: string;
}

// A saved source control diff (ScmHost's open paths): a change of a group, a file at two commits, or Compare with Workspace.
export type SavedScmDiff =
  | { readonly op: 'change'; readonly path: string; readonly group: ChangeGroup }
  | { readonly op: 'commits'; readonly left: ScmCommitFile; readonly right: ScmCommitFile }
  | { readonly op: 'workspace'; readonly path: string };

// A saved multi-file diff: a group's changes, a commit's, two refs' or a stash's.
export type SavedScmChanges =
  | { readonly op: 'group'; readonly group: ChangeGroup }
  | { readonly op: 'commit'; readonly commit: string }
  | { readonly op: 'refs'; readonly left: SavedRef; readonly right: SavedRef }
  | { readonly op: 'stash'; readonly hash: string };

/**
 * A tab its owner reopens through the open path that made it (EditorPaneDeps.reopen). It names identities only, never a
 * tab's content, a log's text or a token; a tab of content a chat or a conflict showed saves none.
 */
export type OwnedTab =
  | { readonly kind: 'diff'; readonly repo: SavedRepo; readonly diff: SavedScmDiff }
  | { readonly kind: 'changes'; readonly repo: SavedRepo; readonly changes: SavedScmChanges }
  | { readonly kind: 'timeline'; readonly repo: SavedRepo; readonly repoPath: string }
  | { readonly kind: 'merge'; readonly repo: SavedRepo; readonly repoPath: string }
  // host: the id of the forge server whose pipeline listed the job (its host, with a port or path prefix when it has one)
  | { readonly kind: 'jobLog'; readonly repo: SavedRepo; readonly host: string; readonly jobId: number }
  // chat: a chat of this computer, by its panel id
  | { readonly kind: 'review'; readonly chat: string; readonly scope: ChatReviewScope };

const OWNED_KINDS: ReadonlySet<unknown> = new Set<OwnedTab['kind']>(['diff', 'changes', 'timeline', 'merge', 'jobLog', 'review']);

export function isOwnedKind(kind: unknown): kind is OwnedTab['kind'] {
  return OWNED_KINDS.has(kind);
}

export function isOwnedTab(persisted: PersistedTab): persisted is OwnedTab {
  return OWNED_KINDS.has(persisted.kind);
}

/**
 * How an owner's open path shows its tab. A user's open activates it, and focuses it when focus. A restore (restore: the id
 * EditorPaneDeps.reopen was given) puts it in its saved place without activating it, showing the pane or moving focus.
 * saved: what the layout keeps of it; a tab without it is not reopened.
 */
export interface TabOpen {
  readonly focus: TabFocus;
  readonly restore?: string;
  readonly saved?: OwnedTab;
}

// A worktree delete's Don't Save answers: document id to the unsaved text the user answered for.
export type RootCloseAnswers = ReadonlyMap<string, string>;

// A saved tab or backup waiting in its saved place: one of a chat worktree whose core's registry is not read yet, or a tab
// its owner reopens (reopenSaved). after: the ids of the tabs and entries saved before it, the last of them still there
// placing it.
interface AwaitingRestore {
  readonly id: string;
  rootKey: string | undefined;
  persisted?: PersistedTab;
  backup?: BackupRecord;
  after: string[];
  restoring?: true;
}

/** A saved tab under the root key `toKey` where it named `fromKey`; the store's relocation and the pane's both use it. */
export function rekeyedTab<T extends PersistedTab>(persisted: T, fromKey: string, toKey: string): T {
  if ('file' in persisted) return persisted.file.projectKey === fromKey ? { ...persisted, file: { ...persisted.file, projectKey: toKey } } : persisted;
  if ('repo' in persisted) return persisted.repo.projectKey === fromKey ? { ...persisted, repo: { ...persisted.repo, projectKey: toKey } } : persisted;
  return (persisted.kind === 'searchEditor' || persisted.kind === 'artifactGallery') && persisted.projectKey === fromKey ? { ...persisted, projectKey: toKey } : persisted;
}

// A backup whose target names the root key `toKey` where it named `fromKey`.
function rekeyedBackup(backup: BackupRecord, fromKey: string, toKey: string): BackupRecord {
  const { target } = backup;
  return (target.kind === 'project' || target.kind === 'searchEditor') && target.projectKey === fromKey ? { ...backup, target: { ...target, projectKey: toKey } } : backup;
}

// The root a saved tab, or the backup restore takes its text from, names files in.
function savedRootKey(persisted: PersistedTab | undefined, backup: BackupRecord | undefined): string | undefined {
  if (backup) return backup.target.kind === 'project' || backup.target.kind === 'searchEditor' ? backup.target.projectKey : undefined;
  if (!persisted) return undefined;
  if ('file' in persisted) return persisted.file.projectKey;
  if ('repo' in persisted) return persisted.repo.projectKey;
  return persisted.kind === 'searchEditor' ? persisted.projectKey : undefined;
}

/**
 * The saved layout without the tabs and recent files of the authorities `gone` names, which no host serves any more; a tab's
 * backup is not touched, so its text still comes back, and the arrangement drops a dropped tab's key once the restore finished.
 * The layout itself when it names none of them.
 */
export function withoutHosts(saved: PersistedEditor, gone: (authority: string) => boolean): PersistedEditor {
  const authorityOf = (tab: PersistedTab): string | undefined => {
    if ('file' in tab) return authorityKeyOfProject(tab.file.projectKey);
    if ('repo' in tab) return authorityKeyOfProject(tab.repo.projectKey);
    if ('authority' in tab) return tab.authority;
    return tab.kind === 'searchEditor' && tab.projectKey !== undefined ? authorityKeyOfProject(tab.projectKey) : undefined;
  };
  const kept = saved.tabs.flatMap((tab, index) => {
    const authority = authorityOf(tab);
    return authority !== undefined && gone(authority) ? [] : [{ tab, index }];
  });
  const recent = saved.recent.filter((file) => !gone(authorityKeyOfProject(file.projectKey)));
  if (kept.length === saved.tabs.length && recent.length === saved.recent.length) return saved;
  const active = kept.findIndex(({ index }) => index === saved.active);
  return { tabs: kept.map(({ tab }) => tab), active: active < 0 ? null : active, recent, ...(saved.order ? { order: saved.order } : {}) };
}

/**
 * The tab keys in the user's order: the keys `order` names in its order, and each other key after the nearest key before it
 * in `natural` (file tabs, then page tabs, then terminal tabs), else first.
 */
export function arrangedIds(order: readonly string[], natural: readonly string[]): string[] {
  if (order.length === 0) return [...natural];
  const present = new Set(natural);
  const arranged = order.filter((id) => present.has(id));
  const placed = new Set(arranged);
  natural.forEach((id, index) => {
    if (placed.has(id)) return;
    let at = 0;
    for (let before = index - 1; before >= 0; before--) {
      const found = arranged.indexOf(natural[before]!);
      if (found >= 0) {
        at = found + 1;
        break;
      }
    }
    arranged.splice(at, 0, id);
    placed.add(id);
  });
  return arranged;
}

/**
 * The arrangement `order` with the shown key at `from` of `shown` (arrangedIds of it) moved to `to`: every shown key it did
 * not name first goes in where it shows, then the moved key goes after its new shown neighbour before it, else before the
 * one after it. Every key not shown keeps its place.
 */
export function movedOrder(order: readonly string[], shown: readonly string[], from: number, to: number): string[] {
  const full = [...order];
  shown.forEach((key, index) => {
    if (full.includes(key)) return;
    const firstShown = full.findIndex((candidate) => shown.includes(candidate));
    full.splice(index > 0 ? full.indexOf(shown[index - 1]!) + 1 : firstShown < 0 ? full.length : firstShown, 0, key);
  });
  const key = shown[from]!;
  const moved = shown.filter((candidate) => candidate !== key);
  moved.splice(to, 0, key);
  full.splice(full.indexOf(key), 1);
  full.splice(to > 0 ? full.indexOf(moved[to - 1]!) + 1 : full.indexOf(moved[1]!), 0, key);
  return full;
}

// JSON with each object's keys sorted, so equal values read the same whatever order built them.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

// The arrangement within MAX_TAB_ORDER_KEYS, the earliest keys of tabs not present dropped first.
function withinBound(order: readonly string[], present: ReadonlySet<string>): string[] {
  let excess = order.length - MAX_TAB_ORDER_KEYS;
  return order.filter((key) => present.has(key) || excess-- <= 0);
}

// The pane's own order keys: a saved tab's, and a tab's that is never saved (a diff of a chat's text), by its id of this run.
const FILE_KEY_PREFIX = 'file:';
const SESSION_KEY_PREFIX = 'tab:';

/**
 * A saved tab's order key, which the pane and the store's relocation both compute: what it saves, less a backup id that comes
 * and goes with its unsaved text (an untitled tab is its backup), hashed so the key stays short whatever it names.
 */
export function savedTabKey(persisted: PersistedTab): string {
  return savedKeyOfIdentity(savedTabIdentity(persisted));
}

// What a saved tab's order key hashes.
function savedTabIdentity(persisted: PersistedTab): string {
  const { backupId: _backup, ...named } = persisted as PersistedTab & { readonly backupId?: string };
  return canonicalJson(persisted.kind === 'untitled' ? persisted : named);
}

function savedKeyOfIdentity(identity: string): string {
  return `${FILE_KEY_PREFIX}${createHash('sha256').update(identity).digest('base64url')}`;
}

// Where a tab or entry saved after `after` goes in `order`: behind the last of them still there, else first.
function slotAfter(after: readonly string[], order: ReadonlyArray<{ readonly id: string }>): number {
  for (let index = after.length - 1; index >= 0; index--) {
    const at = order.findIndex((item) => item.id === after[index]);
    if (at >= 0) return at + 1;
  }
  return 0;
}

export interface PersistedEditor {
  readonly tabs: readonly PersistedTab[];
  // index into tabs
  readonly active: number | null;
  readonly recent: readonly FileRef[];
  // the user's tab arrangement as order keys, every chat's page tabs and the terminals among the tabs; absent until a tab moved
  readonly order?: readonly string[];
}

interface UserOpenOptions {
  readonly line?: number;
  readonly column?: number;
  readonly as?: 'preview' | 'source';
  readonly preserveFocus?: boolean;
  // the ask of an action that read something before it opens this file; false: it takes no focus
  readonly ask?: false | FocusAsk;
  readonly toSide?: boolean;
}

// The selected chat's browser pages, design previews and artifact pages, which the pane shows as tabs after its file tabs
// unless the user moved them (D14, PD-33).
export interface BrowserTabSource {
  tabs(): readonly ShellEditorTab[];
  close(tabId: string): void;
  // the active tab changed; a page tab's page becomes the only page view shown
  activeChanged(tabId: string | null): void;
  // a design preview's file: its absolute path copied, or mentioned in its design chat; an artifact's index.html path
  // copied; nothing for a browser page
  copyPath(tabId: string): Promise<void>;
  mention(tabId: string): Promise<void>;
  // keyboard focus into the tab's page view; false while that view is not shown
  focusPage(tabId: string): boolean;
  // a listed tab's order key, the same after a relaunch; never shown to the shell
  orderKey(tabId: string): string | undefined;
  // whether the key's owner knows its tab closed for good; false while it cannot tell (a chat restoring, a host away)
  orderKeyGone(key: string): boolean;
}

// The window's editor-hosted terminals, which the pane shows as tabs after its file and page tabs unless the user moved them;
// TerminalService owns them, their order and their persistence, and announces each change through EditorPane.terminalTabsChanged.
export interface TerminalTabSource {
  tabs(): readonly ShellEditorTab[];
  // a user's activation: the terminal becomes the command target and takes keyboard focus
  activate(tabId: string): void;
  // Kill: one confirmOnKill question for all of them, then each terminal still present is killed
  close(tabIds: readonly string[]): Promise<void>;
  // the terminal tabs in this order, which names each of them once
  reorder(tabIds: readonly string[]): void;
  // as BrowserTabSource's
  orderKey(tabId: string): string | undefined;
  orderKeyGone(key: string): boolean;
}

// The HTML previews' views, by their tab: the pane owns the tabs, their order and their persistence; HtmlPreviews the views.
export interface HtmlPreviewSource {
  state(tabId: string): ShellHtmlPreview;
  // the pane's htmlPreview tabs and its active tab, after every change of either; a tab gone from the list is closed
  tabsChanged(tabs: ReadonlyArray<{ readonly tabId: string; readonly file: FileRef }>, activeTabId: string | null): void;
  // keyboard focus into the tab's view; false while that view is not shown
  focusPage(tabId: string): boolean;
}

// The file viewers' views, by their tab: the pane owns the tabs, their order and their persistence; FileViewers the views.
export interface FileViewerSource {
  // the tab's viewer state, its document's included (an offline placeholder's is offline)
  state(tabId: string): ShellViewer;
  // the pane's viewer tabs with the document and format each shows, and its active tab, after every change; a tab gone from the
  // list is closed
  viewerTabsChanged(tabs: ReadonlyArray<{ readonly tabId: string; readonly documentId: string; readonly format: ViewerFormat }>, activeTabId: string | null): void;
  // keyboard focus into the tab's view; false while that view is not shown
  focusPage(tabId: string): boolean;
  // the PDF tab's view holds filled fields no saved copy holds
  filled(tabId: string): boolean;
  // Save a copy of the PDF tab: its Save dialog, then the copy; resolves once it ended
  saveCopy(tabId: string): Promise<'saved' | 'cancelled' | 'failed'>;
}

export interface EditorPaneDeps {
  readonly documents: DocumentService;
  readonly settings: SettingsStore;
  readonly ask: AskMessage;
  // a close or quit's one question for the PDFs holding filled fields no copy saved; dismissing it is cancel
  readonly askFilledPdfs: (pdfs: readonly QuitPdfRow[]) => Promise<'cancel' | 'discard' | 'save'>;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  // a LocalizedError's text in main's language
  readonly render: (text: LocalizedText) => string;
  readonly log: (line: string) => void;
  // damocles.desktop.restoreLayout: quit keeps dirty buffers as backups instead of asking
  readonly restoreLayout: () => boolean;
  readonly persist: (editor: PersistedEditor) => void;
  readonly flushBackups: () => Promise<void>;
  // the logs directory, whose files open as log tabs
  readonly logsDir: string;
  // to the shell page; no-ops while it is not loaded
  readonly sendState: (state: ShellEditorState) => void;
  readonly sendDocument: (documentId: string, content: ShellDocumentContent) => void;
  readonly sendCommand: (command: EditorCommand) => void;
  // format: documents the shell formats first, as Ctrl+S would
  readonly sendFlush: (requestId: string, format: readonly string[]) => boolean;
  readonly openFocus: Pick<OpenFocus, 'ask' | 'show' | 'tabChosen'>;
  // a user action opened tabId: main focuses the shell page and tells it to focus that tab; ask: the one the open answers
  readonly focusTab: (tabId: string, ask?: FocusAsk) => void;
  // range: selected (a Search Editor result's position)
  readonly revealLine: (tabId: string, line: number, range?: SearchRange) => void;
  // shows the editor pane in the grid when it is hidden, without moving focus
  readonly showPane: () => void;
  // hides the editor pane when it is shown; called when the published tab list empties, file and page tabs alike
  readonly hidePane: () => void;
  // Open to the Side: the editor pane shows, and a maximized chat or terminal gives way to it
  readonly showPaneBeside: () => void;
  // every root a tab may name a file in, keyed by root key (folder-root.ts): the open projects and their chat worktrees
  readonly projects: () => readonly Project[];
  // a chat worktree's root key whose core has not published its registry yet (WorktreeRoots.awaitsRegistry)
  readonly awaitsRegistry: (rootKey: string) => boolean;
  // the OS whose path rules an authority's paths follow: this computer's, or the target's
  readonly authorityOs: (authority: string) => NodeJS.Platform;
  // the branch of a chat worktree's root key, for the tab's chip; undefined for a project folder
  readonly worktreeBranch: (rootKey: string) => string | undefined;
  readonly copy: (text: string) => Promise<void>;
  readonly reveal: (absolutePath: string) => Promise<void>;
  // the distro of a WSL authority, whose files this computer reaches under \\wsl.localhost; undefined for any other
  readonly wslDistro: (authorityKey: string) => string | undefined;
  // Mention this file in chat: core's resolver for the selected chat
  readonly mention: (file: AuthorityMentionTarget) => Promise<void>;
  // the window's browser tabs; undefined while no window is open
  readonly browser: () => BrowserTabSource | undefined;
  // the window's terminal tabs; undefined while no window is open
  readonly terminals: () => TerminalTabSource | undefined;
  readonly htmlPreviews: HtmlPreviewSource;
  readonly fileViewers: FileViewerSource;
  // a warning toast
  readonly warn: (message: string) => void;
  // an error toast: a user's open main refused or that failed
  readonly error: (message: string) => void;
  // a remote authority's host as this computer names it
  readonly hostName: (authority: string) => string;
  // a Search Editor's document left with its last tab
  readonly searchEditorClosed: (documentId: string) => void;
  // a chat review's tab closed, by the user or by its owner
  readonly reviewClosed: (reviewId: string) => void;
  // a code tab's Open Changes: source control's diff of that file
  readonly openChanges: (location: Location) => Promise<void>;
  // the file's place in an open repository of a trusted project (ShellEditorTab.git), on the file's own authority; undefined
  // anywhere else
  readonly gitOf: (location: Location) => ShellFileGit | undefined;
  // a design's screen on its own authority, whose core serves design.previewScreen (ShellEditorTab.designScreen), and its
  // Open preview, which that core opens in the screen's design chat
  readonly designScreens: { readonly is: (location: Location) => boolean; readonly preview: (location: Location) => Promise<void> };
  // a saved tab's owner opens it again through the open path that made it, passing restore as TabOpen.restore; 'wait' while
  // it cannot tell yet whether the tab's source is there (a host away, a discovery or a chat still loading). A tab the open
  // path did not show is gone.
  readonly reopen: (saved: OwnedTab, restore: string) => 'wait' | Promise<void>;
  // why a job log tab's Add to Chat is off for its repository; read at each publish, and chatTargetChanged republishes
  readonly addToChatRefusal: (repoId: string) => string | undefined;
  // why a job log tab's Copy log and Add to Chat are off: it holds no log yet; read at each publish, and jobLogHeldChanged republishes
  readonly noJobLog: (tabId: string) => string | undefined;
}

function readSetting<T>(settings: SettingsStore, key: string, fallback: T): T {
  const value = settings.get<unknown>(key);
  return isDesktopSettingValue(key, value) ? (value as T) : fallback;
}

export function editorSettings(settings: SettingsStore): ShellEditorSettings {
  return {
    fontSize: readSetting(settings, EDITOR_FONT_SIZE_SETTING, 13),
    tabSize: readSetting(settings, EDITOR_TAB_SIZE_SETTING, 4),
    detectIndentation: readSetting(settings, EDITOR_DETECT_INDENTATION_SETTING, true),
    wordWrap: readSetting<(typeof EDITOR_WORD_WRAPS)[number]>(settings, EDITOR_WORD_WRAP_SETTING, 'off'),
    minimap: readSetting(settings, EDITOR_MINIMAP_SETTING, true),
    renderWhitespace: readSetting<(typeof EDITOR_RENDER_WHITESPACES)[number]>(settings, EDITOR_RENDER_WHITESPACE_SETTING, 'selection'),
    autoSave: readSetting<(typeof EDITOR_AUTO_SAVES)[number]>(settings, EDITOR_AUTO_SAVE_SETTING, 'off'),
    formatOnSave: readSetting(settings, EDITOR_FORMAT_ON_SAVE_SETTING, false),
  };
}

/** The text a 1-based Monaco selection covers, with the lines it spans; undefined for an empty selection. */
export function selectionText(text: string, range: EditorSelectionRange): { startLine: number; endLine: number; text: string } | undefined {
  const forward = range.startLine < range.endLine || (range.startLine === range.endLine && range.startColumn <= range.endColumn);
  const [startLine, startColumn, endLine, endColumn] = forward
    ? [range.startLine, range.startColumn, range.endLine, range.endColumn]
    : [range.endLine, range.endColumn, range.startLine, range.startColumn];
  const lines = text.split(/\r\n|\n/);
  if (startLine > lines.length) return undefined;
  const picked = lines.slice(startLine - 1, Math.min(endLine, lines.length));
  if (picked.length === 0) return undefined;
  // The end line is cut first, so on a one-line selection the start offset still counts from the line's start.
  picked[picked.length - 1] = picked[picked.length - 1]!.slice(0, endColumn - 1);
  picked[0] = picked[0]!.slice(startColumn - 1);
  const selected = picked.join('\n');
  return selected === '' ? undefined : { startLine, endLine, text: selected };
}

/** The 1-based line holding the setting key, else the line of the text's last closing brace (the end of its object). */
export function settingLine(text: string, key: string): number {
  const lines = text.split(/\r\n|\n/);
  const quoted = JSON.stringify(key);
  const found = lines.findIndex((line) => line.includes(quoted));
  if (found >= 0) return found + 1;
  for (let index = lines.length - 1; index >= 0; index--) if (lines[index]!.includes('}')) return index + 1;
  return Math.max(1, lines.length);
}

function fileRefOf(document: Document): FileRef | undefined {
  const location = document.location;
  return location?.projectKey !== undefined && location.relativePath !== undefined ? { projectKey: location.projectKey, relativePath: location.relativePath } : undefined;
}

// A Search Editor's project is its search's; any other document's is its file's.
function projectKeyOfDocument(document: Document | undefined): string | undefined {
  return document?.kind === 'text' && document.searchEditor ? document.searchEditor.projectKey : document?.location?.projectKey;
}

// Where a document or tab is, as a close of a root or a host matches it: its project key, else the host holding its file.
interface ClosePlace {
  readonly projectKey?: string | undefined;
  readonly host?: string | undefined;
}

function inRoot(rootKey: string): (place: ClosePlace) => boolean {
  return (place) => place.projectKey === rootKey;
}

function onHosts(authorities: readonly string[]): (place: ClosePlace) => boolean {
  return (place) => {
    const authority = place.projectKey !== undefined ? authorityKeyOfProject(place.projectKey) : place.host;
    return authority !== undefined && authorities.includes(authority);
  };
}


// The one place a tab's title reaches the shell, which shows it in the strip, the menus and as the tab's accessible name.
// displayPath stays raw because the shell splits it on separators, and escapes it where it shows it; a page's title is the
// browser's own text, which the shell cleans itself.
function shownTitle(tab: ShellEditorTab): ShellEditorTab {
  return { ...tab, title: visibleText(tab.title) };
}

function placeFields(place: Place): Pick<ShellEditorTab, 'projectKey' | 'relativePath' | 'displayPath' | 'host'> {
  return {
    ...(place.projectKey !== undefined ? { projectKey: place.projectKey } : {}),
    ...(place.projectKey === undefined && place.host !== undefined ? { host: place.host } : {}),
    ...(place.relativePath !== undefined ? { relativePath: place.relativePath } : {}),
    displayPath: place.path,
  };
}

// A diff side as the shell renders it: an image or a file the editor does not open as text is a placeholder, which only the
// modified side, the one the tab's Open File shows, offers to open when it is a file on disk.
function diffSide(document: Document | undefined, modified: boolean): ShellDiffSide {
  if (document?.kind === 'text') return { kind: 'text' };
  if (!document) return { kind: 'notDisplayed', reason: 'missing', openable: false };
  // a remote file whose host is not connected shows nothing of it
  if (document.kind === 'offline') return { kind: 'notDisplayed', reason: 'unreadable', openable: false };
  if (isViewerDocument(document)) return { kind: 'notDisplayed', reason: 'binary', ...(document.pinned ? { bytes: document.pinned.size } : {}), openable: modified };
  const bytes = document.bytes;
  return {
    kind: 'notDisplayed',
    reason: document.kind === 'image' ? 'binary' : document.reason,
    ...(bytes !== undefined ? { bytes } : {}),
    openable: modified && document.location !== undefined,
  };
}

function isMarkdown(document: Document): boolean {
  return document.kind === 'text' && document.languageId === 'markdown';
}

function isHtmlPath(relativePath: string): boolean {
  return /\.html?$/i.test(relativePath);
}

/** The editor pane's tab list, recent files and active editor; the shell renders what it publishes. */
export class EditorPane implements Disposable, BrowserTabsEditor {
  private readonly deps: EditorPaneDeps;
  private tabs: Tab[] = [];
  // the user's tab arrangement by order key (arrangedIds), keys of tabs not shown now included; empty until the user moves one
  private order: string[] = [];
  // each tab's and awaiting entry's order key as syncOrder last saw it, so a key that changes keeps its place
  private tabKeys = new Map<string, string>();
  // each tab's and awaiting entry's saved order key with what it hashes (savedKeyOf)
  private readonly savedKeys = new WeakMap<Tab | AwaitingRestore, { readonly identity: string; readonly key: string }>();
  // restore() runs: a saved file tab's key may name a tab still to come
  private restoring = false;
  // the window is ready, so a saved tab's owner may open it (ownersReady)
  private ownersCanReopen = false;
  private activeId: string | null = null;
  // the last file tab activated, which takes over when the active page tab goes or hides
  private lastFileTabId: string | null = null;
  private recent: FileRef[] = [];
  // saved tabs and backups waiting on their worktree's registry, in saved order (registriesChanged)
  private awaiting: AwaitingRestore[] = [];
  // the saved active tab while it waits, and the tab restore activated instead, which it takes over from when it comes back
  private awaitingActive: { readonly entryId: string; readonly standIn: string | null } | undefined;
  // the hosts this restore told to update their server (DocumentService.onServerOutdated)
  private toldUpdateServer = new Set<string>();
  private selection: { readonly documentId: string; readonly range: EditorSelectionRange | null } | undefined;
  private readonly contextListeners = new Set<(context: ActiveEditorContext | undefined) => void>();
  private readonly flushes = new Map<string, () => void>();
  private readonly logReloads = new Map<string, NodeJS.Timeout>();
  // whenClosed's waiters by tab id
  private readonly closeWaiters = new Map<string, Array<() => void>>();
  private readonly subscriptions: Disposable[];
  private stateScheduled = false;
  private persistScheduled = false;
  // the last state sent to the shell listed a tab; compared per publish, so a close an open replaces in the same tick keeps the pane
  private publishedTabs = false;
  // the selected chat when the last state was sent, and the one selected now with whether its layout decided the pane
  private publishedChat: string | undefined;
  private selectedChat: { readonly chatPanelId: string | undefined; readonly layoutDecided: boolean } = { chatPanelId: undefined, layoutDecided: false };
  // a quit or window close the user agreed to; later asks pass through
  private released = false;
  private disposed = false;

  constructor(deps: EditorPaneDeps) {
    this.deps = deps;
    this.subscriptions = [
      deps.documents.onDidChange((change) => {
        if (change.content) this.deps.sendDocument(change.documentId, this.deps.documents.content(change.documentId));
        this.stateChanged();
      }),
      deps.settings.onDidChange('damocles.desktop.editor', () => this.stateChanged()),
      // an offline placeholder's host connected, or an awaiting backup moved: its tabs show the new document id
      deps.documents.onDidReplace(({ from, to }) => {
        const document = this.deps.documents.get(to);
        if (!document) return;
        const showing = this.tabs.filter((tab) => tab.documentId === from);
        if (showing.length === 0) {
          if (!this.holds(to)) this.deps.documents.release(to, false);
          return;
        }
        for (const tab of showing) {
          tab.documentId = to;
          tab.kind = this.kindFor(document, tab.kind);
        }
        this.stateChanged();
      }),
      // a placeholder waits for a server that can follow the link on its path: told once per host per restore
      deps.documents.onServerOutdated((authority) => {
        if (this.toldUpdateServer.has(authority)) return;
        this.toldUpdateServer.add(authority);
        this.deps.warn(this.deps.t('Update the Damocles server on {0} to open links that lead outside the project.', visibleText(this.deps.hostName(authority))));
      }),
    ];
  }

  private viewTabsChanged(): void {
    this.deps.htmlPreviews.tabsChanged(this.tabs.flatMap((tab) => (tab.htmlPreview ? [{ tabId: tab.id, file: tab.htmlPreview }] : [])), this.activeId);
    this.deps.fileViewers.viewerTabsChanged(this.tabs.flatMap((tab) => (isViewerKind(tab.kind) && tab.documentId !== undefined ? [{ tabId: tab.id, documentId: tab.documentId, format: tab.kind }] : [])), this.activeId);
  }

  state(): ShellEditorState {
    return this.stateOf(this.browserTabs(), this.terminalTabs());
  }

  // Every publish goes through here, so HtmlPreviews and FileViewers know each of their tabs before its state is read. keys: orderKeys of
  // these tabs, when the caller has them.
  private stateOf(pageTabs: readonly ShellEditorTab[], terminalTabs: readonly ShellEditorTab[], keys?: ReadonlyMap<string, string>): ShellEditorState {
    this.viewTabsChanged();
    const tabs = [...this.tabs.map((tab) => shownTitle(this.fileFlaggedTab(tab))), ...pageTabs, ...terminalTabs];
    const byId = new Map(tabs.map((tab) => [tab.id, tab]));
    return {
      tabs: this.arranged(pageTabs.map((tab) => tab.id), terminalTabs.map((tab) => tab.id), keys).map((id) => byId.get(id)!),
      activeTabId: this.activeId,
      settings: editorSettings(this.deps.settings),
      documents: this.shellDocuments(),
    };
  }

  activeTabId(): string | null {
    return this.activeId;
  }

  activateBrowserTab(tabId: string, { showPane }: { readonly showPane: boolean }): void {
    this.setActive(tabId);
    if (showPane) this.deps.showPane();
  }

  /** The selected chat changed; layoutDecided: its saved layout decided the pane, so the tab list it brings never hides it. */
  chatSelected(chatPanelId: string | undefined, { layoutDecided }: { readonly layoutDecided: boolean }): void {
    this.selectedChat = { chatPanelId, layoutDecided };
    this.stateChanged(false);
  }

  leaveBrowserTab(): void {
    this.activateFallback();
  }

  // Page tabs are only republished; the layout file is written when one closed for good drops its order key (syncOrder).
  browserTabsChanged(): void {
    this.stateChanged(false);
  }

  /**
   * A chat's conversation reopened in another view (its core was replaced): its artifact tabs' order keys name that view, in
   * place. Its pages and design previews do not come back, so their keys stay to be dropped.
   */
  rekeyChat(fromPanelId: string, toPanelId: string): void {
    const order = this.order.map((key) => {
      const parsed = parseChatTabKey(key);
      return parsed?.kind === 'artifact' && parsed.chatPanelId === fromPanelId ? chatTabKey('artifact', toPanelId, parsed.item) : key;
    });
    if (order.every((key, index) => key === this.order[index])) return;
    this.order = order;
    this.stateChanged();
  }

  /** The chat Add to Chat reaches, or what its host can take, changed: the job log tabs' refusal is published again. */
  chatTargetChanged(): void {
    if (this.tabs.some((tab) => tab.jobLog)) this.stateChanged(false);
  }

  /** A job log tab came to hold its log or stopped holding one (JobLogTabs.held), which its noLog follows. */
  jobLogHeldChanged(tabId: string): void {
    if (this.tabs.some((tab) => tab.id === tabId && tab.jobLog)) this.stateChanged(false);
  }

  /** An HTML preview's state changed (HtmlPreviewSource.state); nothing the layout file keeps. */
  htmlPreviewsChanged(): void {
    this.stateChanged(false);
  }

  /** A file viewer's state changed (FileViewerSource.state); nothing the layout file keeps. */
  viewersChanged(): void {
    this.stateChanged(false);
  }

  /** The gallery tab of a listed project, opened or shown, active and focused; its id, or undefined for a project not listed. */
  openArtifactGallery(projectKey: string): string | undefined {
    if (this.liveProjectKey(projectKey) === undefined) return undefined;
    const tab = this.galleryTab(projectKey) ?? this.addTab({ id: randomUUID(), kind: 'artifactGallery', artifactGallery: { projectKey } });
    this.afterOpen(tab, { focus: true });
    this.stateChanged();
    return tab.id;
  }

  /** The project of gallery tab `tabId`; undefined for any other tab. */
  artifactGalleryProject(tabId: string): string | undefined {
    return this.tabs.find((tab) => tab.id === tabId)?.artifactGallery?.projectKey;
  }

  /** Every gallery tab, by its id and project. */
  artifactGalleries(): ReadonlyArray<{ readonly tabId: string; readonly projectKey: string }> {
    return this.tabs.flatMap((tab) => (tab.artifactGallery ? [{ tabId: tab.id, projectKey: tab.artifactGallery.projectKey }] : []));
  }

  /** Closes every gallery tab, as turning artifacts off does. */
  closeArtifactGalleries(): void {
    this.closeWhere(() => false, (tab) => tab.artifactGallery !== undefined, new Map());
  }

  /** The terminal tabs changed; TerminalService persists them. A gone active tab, or none, gives way as a closed tab's does. */
  terminalTabsChanged(): void {
    if (this.activeId === null || !this.visibleIds().includes(this.activeId)) this.activateFallback();
    this.stateChanged(false);
  }

  /**
   * Moves a shown tab to `toIndex` of the shown tabs, keeping the place of every tab not shown now (another chat's); false,
   * moving and publishing nothing, for an unknown tab, an index out of range or the tab's own index.
   */
  moveTab(tabId: string, toIndex: number): boolean {
    const pageIds = this.browserTabs().map((tab) => tab.id);
    const terminalIds = this.terminalTabs().map((tab) => tab.id);
    const keys = this.orderKeys(pageIds, terminalIds);
    this.syncOrder(keys);
    const ids = this.arranged(pageIds, terminalIds, keys);
    const from = ids.indexOf(tabId);
    if (from < 0 || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= ids.length) {
      this.deps.log(`[editor] refusing to move ${from < 0 ? 'an unknown tab' : `a tab to ${toIndex} of ${ids.length}`}`);
      return false;
    }
    if (from === toIndex) return false;
    this.tabKeys = keys;
    this.order = withinBound(movedOrder(this.order, ids.map((id) => keys.get(id)!), from, toIndex), new Set(keys.values()));
    ids.splice(from, 1);
    ids.splice(toIndex, 0, tabId);
    // the file tabs are saved, and a new one opens after the active one, in the shown order
    const position = new Map(ids.map((id, index) => [id, index]));
    this.tabs = [...this.tabs].sort((a, b) => position.get(a.id)! - position.get(b.id)!);
    const terminals = new Set(terminalIds);
    if (terminals.has(tabId)) this.deps.terminals()?.reorder(ids.filter((id) => terminals.has(id)));
    this.stateChanged();
    return true;
  }

  /** Move Tab Left and Right: the active tab one place back (-1) or on (1); nothing at either end or for a tab not shown. */
  moveActiveTab(delta: 1 | -1): void {
    if (this.activeId === null) return;
    const ids = this.visibleIds();
    const from = ids.indexOf(this.activeId);
    const to = from + delta;
    if (from >= 0 && to >= 0 && to < ids.length) this.moveTab(this.activeId, to);
  }

  /**
   * A terminal moved into the editor: its tab goes to toIndex of the shown tabs (the last for an index past them, as
   * Array.splice clamps), or without one right of the active tab (VS Code's openPositioning "right"), and activates with focus.
   */
  showMovedTerminalTab(tabId: string, toIndex: number | undefined): void {
    if (!this.isTerminalTab(tabId)) return;
    const others = this.visibleIds().filter((id) => id !== tabId);
    const active = this.activeId === null ? -1 : others.indexOf(this.activeId);
    this.moveTab(tabId, Math.min(toIndex ?? (active < 0 ? others.length : active + 1), others.length));
    this.showTerminalTab(tabId, { focus: true });
  }

  /** The terminal's tab activates and the pane shows; focus: its terminal takes keyboard focus, as a user's activation does. */
  showTerminalTab(tabId: string, opts: { readonly focus: boolean }): void {
    if (!this.isTerminalTab(tabId)) return;
    if (opts.focus) this.choose(tabId);
    else this.setActive(tabId);
    this.deps.showPane();
  }

  focusTab(tabId: string, ask?: FocusAsk): void {
    if (!ask || this.deps.openFocus.show(ask) === 'focused') this.deps.focusTab(tabId, ask);
  }

  /** The user's ask for the focus of what this action opens, for an action that reads before it calls the pane: made first. */
  askFocus(): FocusAsk {
    return this.deps.openFocus.ask();
  }

  // An open that reads first calls this before its first await.
  private asked(focus: TabFocus): FocusAsk | false {
    return focus === true ? this.askFocus() : focus;
  }

  /** Keyboard focus into the page a page or HTML preview tab shows; false, moving nothing, while no live view of it shows. */
  focusPage(tabId: string): boolean {
    if (this.tabs.some((tab) => tab.id === tabId && tab.htmlPreview)) return this.deps.htmlPreviews.focusPage(tabId);
    if (this.tabs.some((tab) => tab.id === tabId && isViewerKind(tab.kind))) return this.deps.fileViewers.focusPage(tabId);
    return this.browserTabs().some((tab) => tab.id === tabId) && this.deps.browser()?.focusPage(tabId) === true;
  }

  recentFiles(): readonly FileRef[] {
    return this.recent;
  }

  content(documentId: string): ShellDocumentContent {
    const patchOf = (tab: Tab): string | undefined => (tab.patch?.content.kind === 'patch' ? tab.patch.content.documentId : undefined);
    if (!this.tabs.some((tab) => tab.documentId === documentId || tab.diff?.originalId === documentId || tab.diff?.modifiedId === documentId || patchOf(tab) === documentId)) {
      throw new Error('Unknown document');
    }
    return this.deps.documents.content(documentId);
  }

  /**
   * A user's open (Files, Quick Open, a Files drop, Search, the markdown preview, a terminal link): confined through links,
   * activated and focused, unless preserveFocus (Search's single click); toSide shows the pane beside a maximized part too,
   * since the editor pane is Damocles' only side group. column places the caret on line, 1-based. A refusal or failure is
   * one error toast naming the file and the reason (files-failure 'open'), and resolves as that result.
   */
  openFromUser(projectKey: string, relativePath: string, opts: UserOpenOptions = {}): Promise<FilesOpenResult | FilesFailed> {
    return this.reportedOpen(projectKey, relativePath, () => this.openUserFile(projectKey, relativePath, opts));
  }

  private async reportedOpen(projectKey: string | undefined, relativePath: string, open: () => Promise<FilesOpenResult>): Promise<FilesOpenResult | FilesFailed> {
    const result = await settleFilesAction(open, this.deps.log, this.deps.render);
    const authority = projectKey === undefined ? 'local' : authorityKeyOfProject(projectKey);
    const message = filesFailureMessage(this.deps.t, this.deps.render, 'open', path.posix.basename(relativePath), () => this.deps.hostName(authority), result);
    if (message !== undefined) this.deps.error(message);
    return result;
  }

  private async openUserFile(projectKey: string, relativePath: string, opts: UserOpenOptions): Promise<FilesOpenResult> {
    if (opts.as === 'preview' && isHtmlPath(relativePath)) {
      if (this.liveProjectKey(projectKey) === undefined || !isServablePreviewPath(relativePath)) return { ok: false, reason: 'outside' };
      const preview = this.showHtmlPreview({ projectKey, relativePath });
      if (opts.toSide === true) this.deps.showPaneBeside();
      this.afterOpen(preview, { focus: opts.preserveFocus !== true });
      return { ok: true, tabId: preview.id };
    }
    const focus = this.asked(opts.preserveFocus !== true && (opts.ask ?? true));
    const opened = await this.deps.documents.openProjectFile(projectKey, relativePath);
    if (!opened.ok) return opened;
    const tab = this.showDocument(opened.document, opts.as === 'preview' && isMarkdown(opened.document) ? 'markdownPreview' : undefined);
    if (opts.toSide === true) this.deps.showPaneBeside();
    this.afterOpen(tab, {
      focus,
      ...(opts.line !== undefined ? { line: opts.line } : {}),
      ...(opts.column !== undefined ? { column: opts.column } : {}),
    });
    return { ok: true, tabId: tab.id };
  }

  /** A new Search Editor tab of a document the caller made; a user action focuses it. */
  showSearchEditor(document: TextDocument, opts: { readonly focus: boolean }): string {
    const tab = this.addTab({ id: randomUUID(), kind: 'searchEditor', documentId: document.id });
    this.afterOpen(tab, { focus: opts.focus });
    return tab.id;
  }

  /** The Search Editor tabs' documents, most recently opened last. */
  searchEditorDocuments(): TextDocument[] {
    return this.tabs.flatMap((tab) => {
      const document = tab.kind === 'searchEditor' && tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
      return document?.kind === 'text' && document.searchEditor ? [document] : [];
    });
  }

  /** The tab showing a Search Editor document. */
  searchEditorTab(documentId: string): string | undefined {
    return this.tabs.find((tab) => tab.kind === 'searchEditor' && tab.documentId === documentId)?.id;
  }

  /** The active tab's Search Editor document, when the active tab is one. */
  activeSearchEditor(): TextDocument | undefined {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    const document = tab?.kind === 'searchEditor' && tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
    return document?.kind === 'text' && document.searchEditor ? document : undefined;
  }

  /**
   * Go to a Search Editor result (the search-result language's definition): main reads the body it holds, takes the file
   * label above the line as a path inside the editor's project only, and opens it there with the caret at the match.
   */
  async openSearchResult(documentId: string, line: number, column: number, toSide: boolean): Promise<SearchEditorOpenResult> {
    if (!this.tabs.some((tab) => tab.kind === 'searchEditor' && tab.documentId === documentId)) throw new Error('Unknown Search Editor');
    const document = this.deps.documents.get(documentId);
    if (document?.kind !== 'text' || !document.searchEditor) throw new Error('Unknown Search Editor');
    const projectKey = document.searchEditor.projectKey;
    const location = resultLocation(document.text, line, column);
    if (!location) return { ok: false, reason: 'notResult' };
    const at = location.kind === 'match' ? { line: location.line, column: location.column } : {};
    return this.reportedOpen(projectKey, location.relativePath, async () => (projectKey === undefined ? { ok: false, reason: 'outside' } : this.openUserFile(projectKey, location.relativePath, { ...at, toSide })));
  }

  /**
   * A multi-file diff: the tab already showing that repository's source (a group, a stash's commit, a commit pair), updated,
   * else a new one; a user action focuses it.
   */
  showChanges(state: ChangesTabState, opts: TabOpen): string | undefined {
    const key = (source: ScmChangesTab['source']): string => (source.kind === 'stash' ? `stash:${source.hash}` : source.kind === 'refs' ? `refs:${source.left}:${source.right}` : source.kind);
    const same = (tab: Tab): boolean => tab.changes?.changes.repoId === state.changes.repoId && key(tab.changes.changes.source) === key(state.changes.source);
    const existing = this.tabs.find(same);
    if (existing) existing.changes = state;
    const shown = this.showOwned(existing, () => ({ id: randomUUID(), kind: 'changes', changes: state }), opts);
    if (shown?.saving) shown.tab.changes = state;
    // afterOpen pushes nothing for the tab already active
    this.stateChanged();
    return shown?.tab.id;
  }

  /**
   * Closes the changes, diff, timeline, merge and job log tabs of a repository source control no longer has (a local engine
   * restart gives every local repository a new id, so its tabs close too). A diff whose editable side holds unsaved
   * edits becomes that file's own tab in its place, keeping the document, as VS Code replaces a diff whose original is gone;
   * when the file already has its own tab, the edits stay there and the diff closes.
   */
  async closeChanges(repoId: string): Promise<void> {
    const repoDiff = (tab: Tab): boolean => tab.diff?.scmRepoId === repoId;
    for (const tab of this.tabs.filter(repoDiff)) {
      const edited = this.deps.documents.get(tab.diff!.modifiedId);
      if (edited?.kind !== 'text' || edited.readOnlyReason !== undefined || !isDocumentDirty(edited)) continue;
      if (this.tabs.some((other) => other !== tab && other.documentId === edited.id)) continue;
      this.replaceWithFileTab(tab, edited);
    }
    const mergeOf = (tab: Tab): boolean => tab.merge !== undefined && 'repoId' in tab.merge && tab.merge.repoId === repoId;
    const ofRepo = (tab: Tab): boolean => tab.changes?.changes.repoId === repoId || tab.timeline?.repoId === repoId || tab.jobLog?.repoId === repoId || mergeOf(tab) || repoDiff(tab);
    for (const tab of this.tabs.filter(mergeOf)) {
      const document = tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
      if (document && isDocumentDirty(document) && !this.tabs.some((other) => other.kind === 'code' && other.documentId === document.id)) this.showDocument(document);
    }
    await this.closeTabs(this.tabs.filter(ofRepo).map((tab) => tab.id), { ask: false });
  }

  /** Closes the changes tabs whose content matches, with no question: they hold no edits. */
  async closeChangesTabs(matches: (changes: ScmChangesTab) => boolean): Promise<void> {
    await this.closeTabs(this.tabs.filter((tab) => tab.changes !== undefined && matches(tab.changes.changes)).map((tab) => tab.id), { ask: false });
  }

  /** The open changes tabs, for their owner to keep current. */
  changesTabs(): ReadonlyArray<{ readonly tabId: string; readonly state: ChangesTabState }> {
    return this.tabs.flatMap((tab) => (tab.changes ? [{ tabId: tab.id, state: tab.changes }] : []));
  }

  updateChanges(tabId: string, state: ChangesTabState): void {
    const tab = this.tabs.find((candidate) => candidate.id === tabId);
    if (!tab?.changes || JSON.stringify(tab.changes) === JSON.stringify(state)) return;
    tab.changes = state;
    this.stateChanged();
  }

  /**
   * Two files' read-only patch (the damocles command's --diff) in a new changes tab titled with both names; whenClosed(tabId)
   * settles once it goes.
   */
  showPatch(diff: PatchDiff, opts: { readonly focus: TabFocus }): string {
    const content: ShellPatchTab['content'] = diff.content.kind === 'patch'
      ? { kind: 'patch', documentId: this.deps.documents.openMemory(`${diff.right.name}.diff`, diff.content.patch, { untitled: false, languageId: 'diff' }).id }
      : { kind: diff.content.kind };
    const tab = this.addTab({ id: randomUUID(), kind: 'changes', patch: { left: diff.left, right: diff.right, content } });
    this.afterOpen(tab, opts);
    // afterOpen pushes nothing for the tab already active
    this.stateChanged();
    return tab.id;
  }

  /** A chat's review tab: the one of that review updated, else a new one; a user action focuses it. */
  showReview(review: ChatReviewTab, opts: TabOpen): string | undefined {
    const existing = this.tabs.find((tab) => tab.review?.reviewId === review.reviewId);
    if (existing) existing.review = review;
    const shown = this.showOwned(existing, () => ({ id: randomUUID(), kind: 'review', review }), opts);
    if (shown?.saving) shown.tab.review = review;
    if (shown) this.reviewScopeChanged(shown.tab);
    this.stateChanged();
    return shown?.tab.id;
  }

  /** The open review tabs' states. */
  reviewTabs(): readonly ChatReviewTab[] {
    return this.tabs.flatMap((tab) => (tab.review ? [tab.review] : []));
  }

  updateReview(review: ChatReviewTab): void {
    const tab = this.tabs.find((candidate) => candidate.review?.reviewId === review.reviewId);
    if (!tab || JSON.stringify(tab.review) === JSON.stringify(review)) return;
    tab.review = review;
    this.reviewScopeChanged(tab);
    this.stateChanged();
  }

  // A review tab saves the scope it shows.
  private reviewScopeChanged(tab: Tab): void {
    if (tab.saved?.kind === 'review' && tab.review && tab.saved.scope !== tab.review.scope) tab.saved = { ...tab.saved, scope: tab.review.scope };
  }

  async closeReview(reviewId: string): Promise<void> {
    await this.closeTabs(this.tabs.filter((tab) => tab.review?.reviewId === reviewId).map((tab) => tab.id), { ask: false });
  }

  /** A file's Timeline tab, reused for the same file; focused for a user action. */
  showTimeline(timeline: ShellTimelineTab, title: string, opts: TabOpen): string | undefined {
    const existing = this.tabs.find((tab) => tab.timeline?.repoId === timeline.repoId && tab.timeline.path === timeline.path);
    const shown = this.showOwned(existing, () => ({ id: randomUUID(), kind: 'timeline', timeline: { ...timeline, title } }), opts);
    if (shown?.saving) {
      shown.tab.timeline = { ...timeline, title };
      this.stateChanged();
    }
    return shown?.tab.id;
  }

  /** A CI job's log tab, one per (repoId, jobId); focused for a user action. */
  showJobLog(jobLog: ShellJobLogTab, opts: TabOpen): string | undefined {
    const existing = this.tabs.find((tab) => tab.jobLog?.repoId === jobLog.repoId && tab.jobLog.jobId === jobLog.jobId);
    const shown = this.showOwned(existing, () => ({ id: randomUUID(), kind: 'jobLog', jobLog }), opts);
    if (shown?.saving) {
      shown.tab.jobLog = jobLog;
      this.stateChanged();
    }
    return shown?.tab.id;
  }

  /** Closes a job log tab with no question: it holds no edits. */
  async closeJobLog(tabId: string): Promise<void> {
    await this.closeTabs(this.tabs.filter((tab) => tab.id === tabId && tab.jobLog).map((tab) => tab.id), { ask: false });
  }

  /** The open job log tab of tabId, for its owner. */
  jobLogTab(tabId: string): ShellJobLogTab | undefined {
    return this.tabs.find((tab) => tab.id === tabId)?.jobLog;
  }

  /** A job log tab's descriptor changed: its job's state, or the job a retry started in its place. */
  updateJobLog(tabId: string, jobLog: ShellJobLogTab): void {
    const tab = this.tabs.find((candidate) => candidate.id === tabId);
    if (!tab?.jobLog || JSON.stringify(tab.jobLog) === JSON.stringify(jobLog)) return;
    tab.jobLog = jobLog;
    // a retry or a rerun moved the tab to another job, which a relaunch reopens instead
    const moved = tab.saved?.kind === 'jobLog' && tab.saved.jobId !== jobLog.jobId;
    if (tab.saved?.kind === 'jobLog' && moved) tab.saved = { ...tab.saved, jobId: jobLog.jobId };
    this.stateChanged(moved);
  }

  /** A conflicted file's merge editor tab over its own document (the Result), reused for the same file. */
  showMerge(merge: { readonly repoId: string; readonly path: string }, document: Document, title: string, opts: TabOpen): string | undefined {
    const existing = this.tabs.find((tab) => tab.kind === 'merge' && tab.documentId === document.id);
    const shown = this.showOwned(existing, () => ({ id: randomUUID(), kind: 'merge', documentId: document.id, merge: { ...merge, title } }), opts);
    const previous = shown?.saving && shown.tab.documentId !== undefined ? this.deps.documents.get(shown.tab.documentId) : undefined;
    if (shown?.saving) {
      shown.tab.documentId = document.id;
      shown.tab.merge = { ...merge, title };
      this.stateChanged();
    }
    this.releaseUnshown(previous ? [document, previous] : [document]);
    return shown?.tab.id;
  }

  /**
   * The merge editor of an offline save that met a changed target (TextDocument.uploadConflict), opened in the background
   * unless the pane shows nothing; the conflict summary's Review focuses it (focusUploadMerge).
   */
  showUploadMerge(document: TextDocument): void {
    const relativePath = document.location?.relativePath;
    if (relativePath === undefined || !document.uploadConflict) throw new Error('Not an upload conflict of a project file');
    if (this.tabs.some((tab) => tab.kind === 'merge' && tab.documentId === document.id)) return;
    const tab = this.addTab({ id: randomUUID(), kind: 'merge', documentId: document.id, merge: { upload: true, path: relativePath, title: this.deps.t('Merging: {0}', document.name) } });
    if (this.activeId === null) this.activate(tab.id);
    this.deps.showPane();
    this.stateChanged();
  }

  /** A document the service holds with no tab that needs the user again (an offline save that did not upload), in the background. */
  showHeld(document: TextDocument): void {
    if (this.holds(document.id)) return;
    const tab = this.addTab({ id: randomUUID(), kind: this.kindFor(document), documentId: document.id });
    if (this.activeId === null) this.activate(tab.id);
    this.deps.showPane();
    this.stateChanged();
  }

  /** Review on the conflict summary: the upload merge of that project file, focused. */
  focusUploadMerge(file: FileRef): void {
    const tab = this.tabs.find((candidate) => {
      if (candidate.kind !== 'merge' || !candidate.merge || !('upload' in candidate.merge) || candidate.documentId === undefined) return false;
      const location = this.deps.documents.get(candidate.documentId)?.location;
      return location?.projectKey === file.projectKey && location.relativePath === file.relativePath;
    });
    if (tab) this.afterOpen(tab, { focus: true });
  }

  /** An upload merge tab's three inputs, read from its document: base as last read, the target's text, the text saved here. */
  uploadMergeInputs(tabId: string): ScmMergeInputsResult {
    const document = this.uploadMergeDocument(tabId);
    const conflict = document?.uploadConflict;
    if (!document || !conflict) return { ok: false, reason: 'notConflicted' };
    const labels = uploadMergeLabels(this.deps.hostName(authorityKeyOfProject(document.location!.projectKey!)), this.deps.t);
    return { ok: true, base: conflict.base, current: conflict.current, incoming: conflict.incoming, labels, operation: 'merge' };
  }

  /** Complete Merge of an upload merge: the Result saves through its host's workspace over the target's text, and the tab closes. */
  async completeUploadMerge(tabId: string): Promise<void> {
    const document = this.uploadMergeDocument(tabId);
    if (!document?.uploadConflict) throw new Error('Not an upload merge');
    if (!(await this.saveDocuments([document.id]))) {
      this.deps.warn(this.deps.t('The file could not be saved, so the merge was not completed.'));
      return;
    }
    this.deps.documents.endUploadConflict(document.id);
    await this.closeMerge(document.id);
  }

  private uploadMergeDocument(tabId: string): TextDocument | undefined {
    const tab = this.tab(tabId);
    if (tab.kind !== 'merge' || !tab.merge || !('upload' in tab.merge) || tab.documentId === undefined) throw new Error('Not an upload merge tab');
    const document = this.deps.documents.get(tab.documentId);
    return document?.kind === 'text' ? document : undefined;
  }

  /** The merge editor tabs of a Result, closed with no question: the Result is the file's own document, which keeps its edits. */
  async closeMerge(documentId: string): Promise<void> {
    const merges = this.tabs.filter((tab) => tab.kind === 'merge' && tab.documentId === documentId);
    // the file's own tab takes over the document first, so closing the merge tab never releases unsaved edits
    for (const tab of merges) {
      const document = tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
      if (document && isDocumentDirty(document) && !this.tabs.some((other) => other.kind === 'code' && other.documentId === document.id)) this.showDocument(document);
    }
    await this.closeTabs(merges.map((tab) => tab.id), { ask: false });
  }

  /** The diff tabs of source control changes, whose git side their owner refreshes. */
  scmDiffTabs(): ReadonlyArray<{ readonly repoId: string; readonly git: Omit<ShellDiffGit, 'repoId'>; readonly originalId: string; readonly modifiedId: string }> {
    return this.tabs.flatMap((tab) =>
      tab.diff?.scmGit && tab.diff.scmRepoId !== undefined ? [{ repoId: tab.diff.scmRepoId, git: tab.diff.scmGit, originalId: tab.diff.originalId, modifiedId: tab.diff.modifiedId }] : [],
    );
  }

  /** New text for a git side of a source control diff tab; the shell applies it in place. */
  replaceGitSide(documentId: string, text: string): void {
    if (!this.tabs.some((tab) => tab.diff?.scmGit && (tab.diff.originalId === documentId || tab.diff.modifiedId === documentId))) return;
    this.deps.documents.replaceMemory(documentId, text);
  }

  /** Repositories opened or closed: the tabs' git places are published again. */
  gitChanged(): void {
    this.stateChanged(false);
  }

  /** The active tab's kind; undefined without one. */
  activeKind(): EditorTabKind | undefined {
    if (this.activeId === null) return undefined;
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    if (tab) return tab.kind;
    return [...this.browserTabs(), ...this.terminalTabs()].find((candidate) => candidate.id === this.activeId)?.kind;
  }

  /** The text document the active tab edits, which Save, Save As and Format Document act on; undefined while it edits none. */
  activeDocument(): ActiveEditorDocument | undefined {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    if (!tab || !EDITS_TEXT[tab.kind]) return undefined;
    const documentId = tab.diff ? tab.diff.modifiedId : tab.documentId;
    const document = documentId === undefined ? undefined : this.deps.documents.get(documentId);
    if (document?.kind !== 'text') return undefined;
    const writable = document.readOnlyReason === undefined;
    // a diff edits only a writable modified side
    if (tab.diff && !writable) return undefined;
    return { writable, formattable: writable && !document.searchEditor };
  }

  /** The active tab to source control: a code tab of a file in an open repository, or a diff of a working tree or index change. */
  activeGit(): ActiveEditorGit {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    if (!tab) return null;
    if (tab.diff?.scmGit) return tab.diff.scmGit.group === 'index' ? 'indexDiff' : 'workingTreeDiff';
    if (tab.kind !== 'code' || tab.documentId === undefined) return null;
    const location = this.deps.documents.get(tab.documentId)?.location;
    return location && this.deps.gitOf(location) ? 'file' : null;
  }

  /** Settles once the tab is gone, however it went; at once for a tab that is not open. */
  whenClosed(tabId: string): Promise<void> {
    if (!this.tabs.some((tab) => tab.id === tabId)) return Promise.resolve();
    return new Promise((resolve) => this.closeWaiters.set(tabId, [...(this.closeWaiters.get(tabId) ?? []), resolve]));
  }

  /**
   * A path someone named on authority (a core's link or tool card, Source control, the damocles command): shown in the pane,
   * focused only for a user's click; resolves its tab's id. Throws as DocumentService.openNamedPath does.
   */
  async openNamedPath(authority: string, filePath: string, opts: { readonly line?: number; readonly column?: number; readonly focus: TabFocus; readonly preview?: boolean }): Promise<string> {
    const focus = this.asked(opts.focus);
    const document = await this.deps.documents.openNamedPath(authority, filePath);
    const tab = this.showDocument(document, opts.preview === true && isMarkdown(document) ? 'markdownPreview' : undefined);
    this.afterOpen(tab, { focus, ...(opts.line !== undefined ? { line: opts.line } : {}), ...(opts.column !== undefined ? { column: opts.column } : {}) });
    return tab.id;
  }

  /**
   * A path the user typed in Quick Open, which main resolved to targetPath and returned on authority: its project's file inside
   * a root, else editable outside every project, and only while targetPath is still its own realpath, so the file opened is
   * the row the user chose; activated and focused with the caret at line and column. Resolves whether it opened.
   */
  async openPathFromUser(authority: string, targetPath: string, opts: { readonly line?: number; readonly column?: number }): Promise<boolean> {
    const focus = this.askFocus();
    const document = await this.deps.documents.openResolvedPath(authority, targetPath);
    if (!document) return false;
    this.afterOpen(this.showDocument(document), { focus, ...opts });
    return true;
  }

  /** A core-originated side the editor does not show as text, in its own tab titled title. */
  openPlaceholder(title: string, side: NotShownSide, focus: TabFocus): void {
    const document = this.deps.documents.openPlaceholder(title, side.notDisplayed, side.bytes);
    const tab = this.addTab({ id: randomUUID(), kind: 'notDisplayed', documentId: document.id });
    this.afterOpen(tab, { focus });
  }

  /**
   * A core-originated read-only text (a git side such as HEAD:path) in its own tab, titled title, coloured as fileName, with
   * the caret on line when given.
   */
  openReadOnly(title: string, content: string, fileName: string, focus: TabFocus, line?: number): void {
    const document = this.deps.documents.openMemory(title, content, { untitled: false, languageId: languageIdForName(fileName) });
    const tab = this.addTab({ id: randomUUID(), kind: 'code', documentId: document.id });
    this.afterOpen(tab, { focus, ...(line !== undefined ? { line } : {}) });
  }

  /** A core-originated Markdown text (a remote core's system prompt, an MCP tool's schema) as a rendered preview tab titled title. */
  openMarkdownText(title: string, content: string, focus: boolean, authority: string): void {
    const document = this.deps.documents.openMemory(title, content, { untitled: false, languageId: 'markdown' });
    const tab = this.addTab({ id: randomUUID(), kind: 'markdownPreview', documentId: document.id, textAuthority: authority });
    this.afterOpen(tab, { focus });
  }

  /** Where a link clicked in the tab came from: the host whose file or text it shows, else this computer; undefined for no tab. */
  linkAuthority(tabId: string): string | undefined {
    const tab = this.tabs.find((each) => each.id === tabId);
    if (!tab) return undefined;
    if (tab.textAuthority !== undefined) return tab.textAuthority;
    const location = tab.documentId === undefined ? undefined : this.deps.documents.get(tab.documentId)?.location;
    return location?.host ?? (location?.projectKey === undefined ? 'local' : authorityKeyOfProject(location.projectKey));
  }

  openUntitled(content: string, name: string, languageId: string, opts: { readonly focus: boolean }): void {
    const document = this.deps.documents.openMemory(name, content, { untitled: true, languageId });
    const tab = this.addTab({ id: randomUUID(), kind: 'untitled', documentId: document.id });
    this.afterOpen(tab, { focus: opts.focus });
  }

  /**
   * A diff without an approval: two read-only sides, unless a side is a file inside a project, which stays editable. filePath
   * names the file it shows, and title its tab after that file's current name. A side the editor does not show as text
   * (NotShownSide, or a file that is binary or too large) is a placeholder the shell renders beside the other side.
   */
  async showDiff(
    title: (fileName: string) => string,
    filePath: string,
    left: DiffSide | NotShownSide,
    right: DiffSide | NotShownSide,
    opts: TabOpen & { readonly scm?: ScmDiffOrigin },
  ): Promise<{ close(): void; readonly closed: Promise<void> }> {
    const focus = this.asked(opts.focus);
    const [original, modified] = await Promise.all([this.sideDocument(left), this.sideDocument(right)]);
    const fileSide = 'path' in right ? modified : 'path' in left ? original : undefined;
    const subject: DiffSubject = fileSide ? { documentId: fileSide.id } : { place: await this.placeOfPath(filePath) };
    // Edits the user made to the file in this tab are asked about, as VS Code's tabGroups.close asks before closing a dirty editor.
    return this.diffView(this.showOwned(undefined, () => diffTab(title, original, modified, subject, scmFlags(opts.scm)), { ...opts, focus })?.tab, [original, modified]);
  }

  // A diff's close and closed for its caller; sides the tab does not show (a reused tab, or none taken) go again.
  private diffView(tab: Tab | undefined, sides: readonly Document[]): { close(): void; readonly closed: Promise<void> } {
    this.releaseUnshown(sides);
    if (!tab) return { close: () => undefined, closed: Promise.resolve() };
    return { close: () => this.closeTabs([tab.id], { ask: true }), closed: this.whenClosed(tab.id) };
  }

  /** A project file's disk text by FileRef, through its project's workspace; '' for a file not on disk yet. */
  async projectFileText(file: FileRef): Promise<string> {
    if (!this.deps.projects().some((project) => project.key === file.projectKey)) throw new Error(`${file.projectKey} is not an open project`);
    const read = await this.deps.documents.readClosedFile(file.projectKey, file.relativePath);
    if (read.kind === 'readOnly') throw new Error(`${file.relativePath} cannot be shown as text`);
    return read.kind === 'text' ? read.text : '';
  }

  /**
   * A remote core's diff: its file sides are files of that host, opened by FileRef or by host path through its workspace, so a
   * target path is never matched against this computer's files or editors; a file side not on disk yet shows empty.
   */
  async showRemoteDiff(
    title: (fileName: string) => string,
    file: RemoteDiffTarget,
    left: RemoteDiffSide,
    right: RemoteDiffSide,
    opts: TabOpen & { readonly scm?: ScmDiffOrigin },
  ): Promise<{ close(): void; readonly closed: Promise<void> }> {
    const side = async (diffSide: RemoteDiffSide): Promise<Document> => {
      if ('notDisplayed' in diffSide) return this.deps.documents.openPlaceholder(diffSide.name, diffSide.notDisplayed, diffSide.bytes);
      if (!('file' in diffSide)) return this.deps.documents.openMemory(diffSide.name, diffSide.content, { untitled: false });
      if (!('projectKey' in diffSide.file)) return this.deps.documents.openNamedPath(diffSide.file.authority, diffSide.file.path);
      const opened = await this.deps.documents.openProjectFile(diffSide.file.projectKey, diffSide.file.relativePath);
      if (opened.ok) return opened.document;
      if (opened.reason !== 'missing') throw new Error(`${diffSide.file.relativePath} cannot be shown: ${opened.reason}`);
      return this.deps.documents.openMemory(path.posix.basename(diffSide.file.relativePath), '', { untitled: false });
    };
    const focus = this.asked(opts.focus);
    const [original, modified] = await Promise.all([side(left), side(right)]);
    const fileSide = 'file' in right ? modified : 'file' in left ? original : undefined;
    const subject: DiffSubject = fileSide ? { documentId: fileSide.id } : { place: 'projectKey' in file ? this.placeOfFile(file) : { path: file.path, host: file.authority } };
    return this.diffView(this.showOwned(undefined, () => diffTab(title, original, modified, subject, scmFlags(opts.scm)), { ...opts, focus })?.tab, [original, modified]);
  }

  /**
   * Each file's tab opened without taking the active tab, unless the pane shows none (VS Code's background open); the shell
   * gets the tabs in one state push. A path the outside rule refuses is skipped and logged, and the first refusal is shown.
   */
  async openInBackground(files: ReadonlyArray<{ readonly path: string } | { readonly file: FileRef }>): Promise<void> {
    let first: Tab | undefined;
    let refused: RefusedPathError | undefined;
    try {
      for (const entry of files) {
        let document: Document;
        try {
          document = 'path' in entry ? await this.deps.documents.openNamedPath('local', entry.path) : await this.projectDocument(entry.file);
        } catch (err) {
          if (!(err instanceof RefusedPathError)) throw err;
          this.deps.log(`[editor] not opening ${err.path}: ${err.message}`);
          refused ??= err;
          continue;
        }
        const kind = this.kindFor(document);
        const tab = this.tabs.find((candidate) => candidate.documentId === document.id && candidate.kind === kind) ?? this.addTab({ id: randomUUID(), kind, documentId: document.id }, false);
        first ??= tab;
      }
    } finally {
      if (first) {
        if (this.activeId === null) this.activate(first.id);
        this.deps.showPane();
        this.stateChanged();
      }
    }
    if (refused) this.deps.warn(this.deps.render(refused.text));
  }

  /** Close All Diff Editors: the diff tabs source control opened for the repository, asking about unsaved edits. */
  async closeScmDiffs(repoId: string): Promise<void> {
    await this.closeTabs(this.tabs.filter((tab) => tab.diff?.scmRepoId === repoId).map((tab) => tab.id), { ask: true });
  }

  /**
   * Close All Unmodified Editors: every clean text tab (VS Code's TabInputText: a file, untitled, settings or log tab) whose file
   * has no change in source control.
   */
  async closeUnmodified(changed: (location: Location) => boolean): Promise<void> {
    const text: ReadonlySet<FileTabKind> = new Set(['code', 'untitled', 'settings', 'log']);
    const targets = this.tabs.filter((tab) => {
      const document = tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
      return text.has(tab.kind) && document !== undefined && !isDocumentDirty(document) && !(document.location && changed(document.location));
    });
    await this.closeTabs(targets.map((tab) => tab.id), { ask: false });
  }

  /**
   * A worktree delete's tab questions (rule 14), asked before anything closes: Save, Don't Save or Cancel for each dirty
   * document a tab of the root shows. Save saves at once, while the root still resolves; Don't Save is remembered with the
   * text it was given for and drops nothing yet. A document answered earlier whose text is unchanged is not asked again.
   * undefined: the user cancelled, or a save failed and its tab says why.
   */
  confirmCloseRoot(rootKey: string, answered: RootCloseAnswers = new Map()): Promise<RootCloseAnswers | undefined> {
    return this.confirmCloseWhere(inRoot(rootKey), answered);
  }

  /**
   * Closes every tab of the root, dropping the unsaved text the user answered Don't Save for; false, closing nothing, when a
   * document of it holds unsaved text no answer covers.
   */
  closeRoot(rootKey: string, answers: RootCloseAnswers): boolean {
    return this.closeWhere(inRoot(rootKey), (tab) => tab.htmlPreview?.projectKey === rootKey || tab.artifactGallery?.projectKey === rootKey, answers);
  }

  /**
   * Forget host's tab questions, asked as confirmCloseRoot asks them, for the documents of the authorities' files; a document
   * whose host is not connected offers no Save, since its offline save would wait for a host the forget drops.
   */
  confirmCloseHosts(authorities: readonly string[]): Promise<RootCloseAnswers | undefined> {
    return this.confirmCloseWhere(onHosts(authorities), new Map(), true);
  }

  /**
   * Closes every tab of the forgotten authorities as closeRoot closes a root's, and each tab that names a place of theirs
   * without showing a document of it: an HTML preview, a diff by its file, a host's markdown text; their recent files go too.
   */
  closeHosts(authorities: readonly string[], answers: RootCloseAnswers): boolean {
    const onHost = onHosts(authorities);
    const placed = (tab: Tab): ClosePlace | undefined => tab.htmlPreview ?? (tab.diff && 'place' in tab.diff.subject ? tab.diff.subject.place : undefined);
    const closed = this.closeWhere(onHost, (tab) => {
      const place = placed(tab);
      return (place !== undefined && onHost(place)) || (tab.textAuthority !== undefined && authorities.includes(tab.textAuthority));
    }, answers);
    if (!closed) return false;
    const recent = this.recent.filter((file) => !onHost(file));
    if (recent.length !== this.recent.length) {
      this.recent = recent;
      this.stateChanged();
    }
    return true;
  }

  private async confirmCloseWhere(inside: (place: ClosePlace) => boolean, answered: RootCloseAnswers, offlineUnsaveable = false): Promise<RootCloseAnswers | undefined> {
    await this.flush();
    const discarded = new Map(answered);
    for (const document of this.documentsWhere(inside)) {
      if (document.kind !== 'text' || !isDocumentDirty(document) || discarded.get(document.id) === document.text) continue;
      const choice = offlineUnsaveable && document.location && !this.deps.documents.connected(document.location)
        ? await this.askToDiscard(document, document.location)
        : await this.askToSave(document, true);
      if (choice === 'cancel') return undefined;
      if (choice === 'discard') discarded.set(document.id, document.text);
    }
    const closing = new Set(this.documentsWhere(inside).map((document) => document.id));
    for (const tab of this.tabs.filter((candidate) => candidate.kind === 'pdf' && candidate.documentId !== undefined && closing.has(candidate.documentId))) {
      if (!(await this.confirmPdfClose(tab))) return undefined;
    }
    return discarded.size === answered.size && [...discarded].every(([id, text]) => answered.get(id) === text) ? answered : discarded;
  }

  // Closes each tab showing a document inside or that names accepts; false, closing nothing, while such a document holds text no answer covers.
  private closeWhere(inside: (place: ClosePlace) => boolean, names: (tab: Tab) => boolean, answers: RootCloseAnswers): boolean {
    const documents = this.documentsWhere(inside);
    if (documents.some((document) => document.kind === 'text' && isDocumentDirty(document) && answers.get(document.id) !== document.text)) return false;
    const ids = new Set(documents.map((document) => document.id));
    const targets = this.tabs.filter((tab) => names(tab) || [tab.documentId, tab.diff?.modifiedId, tab.diff?.originalId].some((id) => id !== undefined && ids.has(id)));
    if (targets.length === 0) return true;
    this.tabs = this.tabs.filter((tab) => !targets.includes(tab));
    this.tabsRemoved();
    const held = new Set(this.tabs.flatMap((tab) => [tab.documentId, tab.diff?.originalId, tab.diff?.modifiedId]));
    for (const tab of targets) {
      for (const id of tab.diff ? [tab.diff.originalId, tab.diff.modifiedId] : tab.documentId !== undefined ? [tab.documentId] : []) {
        if (!held.has(id) && this.deps.documents.get(id)) this.releaseDocument(id);
      }
      if (tab.review) this.deps.reviewClosed(tab.review.reviewId);
    }
    if (targets.some((tab) => tab.id === this.activeId)) this.activateFallback();
    this.stateChanged();
    return true;
  }

  /** The roots changed: an HTML preview or gallery of a root no longer listed closes, since nothing serves it without the root. */
  rootsChanged(): void {
    const projectKey = (tab: Tab): string | undefined => tab.htmlPreview?.projectKey ?? tab.artifactGallery?.projectKey;
    const gone = this.tabs.filter((tab) => projectKey(tab) !== undefined && this.liveProjectKey(projectKey(tab)) === undefined);
    if (gone.length === 0) return;
    this.tabs = this.tabs.filter((tab) => !gone.includes(tab));
    this.tabsRemoved();
    if (gone.some((tab) => tab.id === this.activeId)) this.activateFallback();
    // before the publish, so a trust recompute in the same change rebuilds no closed preview's view
    this.viewTabsChanged();
    this.stateChanged();
  }

  // The documents the tabs show whose file, or a Search Editor's search, lies inside.
  private documentsWhere(inside: (place: ClosePlace) => boolean): Document[] {
    const documents = new Map<string, Document>();
    for (const tab of this.tabs) {
      for (const id of [tab.documentId, tab.diff?.originalId, tab.diff?.modifiedId]) {
        const document = id !== undefined ? this.deps.documents.get(id) : undefined;
        const place = document?.kind === 'text' && document.searchEditor ? { projectKey: document.searchEditor.projectKey } : document?.location;
        if (document && place && inside(place)) documents.set(document.id, document);
      }
    }
    return [...documents.values()];
  }

  /**
   * Closes the active file tab as Close Editor does, only while it shows that file: a project file by its project place (a
   * remote file's path is its host's), a file outside every project by this computer's path; cleanOnly leaves a tab with
   * unsaved edits open.
   */
  async closeActive(file: FileRef | { readonly path: string }, opts: { readonly cleanOnly: boolean }): Promise<void> {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    if (!tab) return;
    const document = tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
    const location = document?.location;
    const shows = location !== undefined && ('path' in file ? isLocalLocation(location) && folderKey(location.path) === folderKey(file.path) : location.projectKey === file.projectKey && location.relativePath === file.relativePath);
    if (!shows || (opts.cleanOnly && isDocumentDirty(document!))) return;
    await this.closeTabs([tab.id], { ask: true });
  }

  /** Whether a document of the file at filePath on authority holds unsaved changes, once the shell's last edits arrived. */
  async isFileDirty(authority: string, filePath: string): Promise<boolean> {
    await this.flush();
    return this.deps.documents.isFileDirty(authority, filePath);
  }

  /**
   * The unsaved documents of files on this computer's disk, once the shell's last edits arrived (the save-before-commit
   * prompt); a remote file's path is its host's, so it never matches a local repository's.
   */
  async dirtyFiles(): Promise<ReadonlyArray<{ readonly documentId: string; readonly path: string }>> {
    await this.flush();
    return this.dirtyDocuments().flatMap((document) =>
      document.untitled || document.settingsScope !== undefined || document.searchEditor || !document.location || !isLocalLocation(document.location) ? [] : [{ documentId: document.id, path: document.location.path }],
    );
  }

  /** Saves these documents as Save does, formatting first while format on save is on; false when one did not save. */
  async saveDocuments(documentIds: readonly string[]): Promise<boolean> {
    const documents = this.dirtyDocuments().filter((document) => documentIds.includes(document.id));
    await this.flush(this.formatsOnSave(documents));
    for (const document of documents) {
      const result = await this.deps.documents.save(document.id, document.version, document.text);
      if (!result.ok) return false;
      this.noteRecent(document.id);
    }
    return true;
  }

  /** Search's replace preview of a project file or an untitled buffer: one read-only diff tab per file, which a later preview of that file takes over. */
  openReplacePreview(file: FileRef | { readonly documentId: string }, original: string, modified: string): void {
    const subject: DiffSubject = 'documentId' in file ? { documentId: file.documentId } : { place: this.placeOfFile(file) };
    const previous = this.tabs.find((tab) => tab.diff?.replacePreview === true && this.sameSubject(tab.diff.subject, subject));
    if (previous) void this.closeTabs([previous.id], { ask: false });
    const name = this.subjectName(subject);
    const sides = [original, modified].map((text) => this.deps.documents.openMemory(name, text, { untitled: false }));
    const tab = this.openDiffTab((fileName) => this.deps.t('{0} ↔ {1} (Replace Preview)', fileName, fileName), sides[0]!, sides[1]!, subject, { replacePreview: true });
    this.afterOpen(tab, { focus: false });
  }

  /** Edit settings.json: a settings tab, at key's line when the file holds it, else at the end of its object. */
  async openSettingsFile(scope: SettingsFileScope, key?: string): Promise<void> {
    const ask = this.askFocus();
    const document = await this.deps.documents.openSettingsFile(scope);
    if (!document) throw new Error(this.deps.t('This settings file does not apply now.'));
    this.showSettings(document, key, ask);
  }

  /** Edit settings.json for a host's machine scope: its own ~/.damocles/settings.json as a settings tab titled title. */
  async openHostSettingsFile(authority: string, title: string, key?: string): Promise<void> {
    const ask = this.askFocus();
    this.showSettings(await this.deps.documents.openHostSettings(authority, title), key, ask);
  }

  private showSettings(document: Document, key: string | undefined, focus: FocusAsk): void {
    const existing = this.tabs.find((tab) => tab.documentId === document.id && tab.kind === 'settings');
    const tab = existing ?? this.addTab({ id: randomUUID(), kind: 'settings', documentId: document.id });
    const line = key !== undefined && document.kind === 'text' ? settingLine(document.text, key) : undefined;
    this.afterOpen(tab, { focus, ...(line !== undefined ? { line } : {}) });
  }

  /** D36: a log sink's file as a read-only tab that reloads in place while it grows. */
  async openLog(filePath: string, takeFocus: boolean): Promise<void> {
    const focus = this.asked(takeFocus);
    const document = await this.deps.documents.openLog(filePath);
    const existing = this.tabs.find((tab) => tab.documentId === document.id && tab.kind === 'log');
    const tab = existing ?? this.addTab({ id: randomUUID(), kind: 'log', documentId: document.id });
    this.afterOpen(tab, { focus });
  }

  async tabAction(action: EditorTabAction, tabId: string): Promise<void> {
    if (this.browserTabs().some((candidate) => candidate.id === tabId)) {
      await this.browserTabAction(action, tabId);
      return;
    }
    if (this.isTerminalTab(tabId)) {
      await this.terminalTabAction(action, tabId);
      return;
    }
    const tab = this.tab(tabId);
    const document = this.actionDocument(tab);
    switch (action) {
      case 'activate':
        this.choose(tab.id);
        return;
      case 'close':
        await this.closeTabs([tab.id], { ask: true });
        return;
      case 'closeOthers':
      case 'closeRight':
      case 'closeAll':
        await this.closeAround(action, tab.id);
        return;
      case 'openPreview':
      case 'openSource': {
        if (tab.htmlPreview) {
          if (action === 'openSource') await this.openHtmlSource(tab.htmlPreview);
          return;
        }
        if (action === 'openPreview' && tab.kind === 'code' && document?.location && this.deps.designScreens.is(document.location)) {
          await this.deps.designScreens.preview(document.location);
          return;
        }
        // an offline placeholder's file previews too; the preview shows its host's state itself
        const file = document ? fileRefOf(document) : undefined;
        if (action === 'openPreview' && file && isHtmlPath(file.relativePath)) {
          if (isServablePreviewPath(file.relativePath)) this.afterOpen(this.showHtmlPreview(file), { focus: true });
          return;
        }
        if (!document || !isMarkdown(document)) return;
        this.afterOpen(this.showDocument(document, action === 'openPreview' ? 'markdownPreview' : 'code'), { focus: true });
        return;
      }
      case 'openFile':
        if (!document) return;
        this.afterOpen(this.showDocument(document, document.kind === 'text' ? 'code' : undefined), { focus: true });
        return;
      case 'openAnyway': {
        if (document?.kind !== 'notDisplayed') return;
        const focus = this.askFocus();
        await this.deps.documents.openAnyway(document.id);
        const opened = this.deps.documents.get(document.id);
        if (!opened || !this.tabs.includes(tab)) return;
        for (const shown of this.tabs) if (shown.documentId === opened.id) shown.kind = this.kindFor(opened, shown.kind);
        this.afterOpen(tab, { focus });
        return;
      }
      case 'openChanges':
        if (document?.location) await this.deps.openChanges(document.location);
        return;
      case 'copyPath':
      case 'copyRelativePath': {
        const location = tab.htmlPreview ? this.placeOfFile(tab.htmlPreview) : document?.location;
        if (!location) return;
        const relative = action === 'copyRelativePath' && location.relativePath !== undefined;
        await this.deps.copy(relative ? location.relativePath!.split('/').join(this.flavorOf(location).sep) : this.openedPath(location));
        return;
      }
      case 'revealInExplorer': {
        const place = tab.htmlPreview ? this.placeOfFile(tab.htmlPreview) : document?.location;
        if (!place) return;
        if (revealPathOf(place, this.deps.wslDistro) === undefined) {
          this.deps.warn(this.deps.t('The file is not on this computer.'));
          return;
        }
        const location = tab.htmlPreview ? await this.previewFileLocation(tab.htmlPreview) : place;
        const shown = location && revealPathOf(location, this.deps.wslDistro);
        if (shown === undefined) return;
        // a refusal tells the user itself; a check that could not run rejects
        await this.deps.reveal(shown).catch((err: unknown) => {
          const reason = err instanceof LocalizedError ? this.deps.render(err.text) : err instanceof Error ? err.message : String(err);
          this.deps.warn(this.deps.t('Could not show {0} in File Explorer: {1}', visibleText(shown), visibleText(reason)));
        });
        return;
      }
    }
  }

  // true: ask the shell for the document's whole buffer (DocumentService.edit)
  edit(documentId: string, edit: ShellEdit | undefined): boolean {
    return this.holds(documentId) && this.deps.documents.edit(documentId, edit);
  }

  async save(documentId: string, version: number, text: string, as: boolean): Promise<EditorSaveResult> {
    if (!this.holds(documentId)) return { ok: false, reason: 'failed' };
    const result = as ? await this.deps.documents.saveAs(documentId, version, text) : await this.deps.documents.save(documentId, version, text);
    if (result.ok) this.noteRecent(documentId);
    return result;
  }

  async conflict(documentId: string, action: 'compare' | 'overwrite' | 'revert'): Promise<EditorConflictResult> {
    if (!this.holds(documentId)) return { ok: false, reason: 'failed' };
    const focus = this.askFocus();
    if (action === 'overwrite') {
      const result = await this.deps.documents.overwrite(documentId);
      if (result.ok) await this.showResolved(documentId, focus);
      return result;
    }
    if (action === 'revert') {
      const result = await this.deps.documents.revert(documentId);
      if (result.ok) await this.showResolved(documentId, focus);
      return result;
    }
    const document = this.deps.documents.get(documentId);
    if (document?.kind !== 'text') return { ok: false, reason: 'failed' };
    let diskText: string;
    try {
      diskText = await this.deps.documents.diskText(documentId);
    } catch (err) {
      // a settings file's read refuses with the text the user sees (readSettingsFile), as Revert answers it
      if (document.settingsScope === undefined || !(err instanceof LocalizedError)) throw err;
      return { ok: false, reason: 'failed', message: this.deps.render(err.text) };
    }
    const disk = this.deps.documents.openMemory(document.name, diskText, { untitled: false, languageId: document.languageId });
    const tab = this.openDiffTab((fileName) => this.deps.t('{0} (On disk ↔ Yours)', fileName), disk, document, { documentId: document.id }, { conflictCompare: true });
    this.afterOpen(tab, { focus });
    return { ok: true };
  }

  /**
   * A Files rename of `from` that `renameOnDisk` makes: the tabs of every document at or under it show it under its new path
   * in place, keeping their order, buffer and undo, and focus stays where it is (editorService.ts handleMovedFile).
   */
  async fileRenamed(projectKey: string, from: string, renameOnDisk: () => Promise<FilesMutationResult>): Promise<FilesMutationResult> {
    // the keys as they are before the rename, so each place moves to its tab's new key
    this.syncOrder();
    const result = await this.deps.documents.rename(projectKey, from, renameOnDisk);
    if (result.ok && result.relativePath !== from) this.filesMoved(projectKey, from, result.relativePath);
    return result;
  }

  /**
   * A root whose key changed while its folder stayed where it is (a chat worktree of a moved project): its tabs, unsaved text
   * and recent files name the new key in place, so the saved layout does too. A second call changes nothing.
   */
  relocateRoot(fromKey: string, toKey: string): void {
    // the keys as they are before the change, so each place moves to its tab's new key
    this.syncOrder();
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.htmlPreview?.projectKey === fromKey) {
        tab.htmlPreview = { ...tab.htmlPreview, projectKey: toKey };
        changed = true;
      }
      if (tab.artifactGallery?.projectKey === fromKey) {
        tab.artifactGallery = { projectKey: toKey };
        changed = true;
      }
      const saved = tab.saved ? rekeyedTab(tab.saved, fromKey, toKey) : undefined;
      if (saved && saved !== tab.saved) {
        tab.saved = saved;
        changed = true;
      }
      const place = tab.diff && 'place' in tab.diff.subject ? tab.diff.subject.place : undefined;
      if (tab.diff && place?.projectKey === fromKey && place.relativePath !== undefined) {
        tab.diff.subject = { place: this.placeOfFile({ projectKey: toKey, relativePath: place.relativePath }) };
        changed = true;
      }
    }
    if (this.recent.some((file) => file.projectKey === fromKey)) {
      this.recent = this.recent.map((file) => (file.projectKey === fromKey ? { ...file, projectKey: toKey } : file));
      changed = true;
    }
    for (const entry of this.awaiting) {
      if (entry.rootKey !== fromKey) continue;
      entry.rootKey = toKey;
      if (entry.persisted) entry.persisted = rekeyedTab(entry.persisted, fromKey, toKey);
      if (entry.backup) entry.backup = rekeyedBackup(entry.backup, fromKey, toKey);
      changed = true;
    }
    this.deps.documents.relocateRoot(fromKey, toKey);
    if (!changed) return;
    this.stateChanged();
    this.contextChanged();
  }

  private filesMoved(projectKey: string, from: string, to: string): void {
    for (const tab of this.tabs) {
      const moved = tab.htmlPreview?.projectKey === projectKey ? movedPath(tab.htmlPreview.relativePath, from, to) : undefined;
      if (moved !== undefined) tab.htmlPreview = { projectKey, relativePath: moved };
      const place = tab.diff && 'place' in tab.diff.subject ? tab.diff.subject.place : undefined;
      const relativePath = place?.projectKey === projectKey && place.relativePath !== undefined ? movedPath(place.relativePath, from, to) : undefined;
      if (tab.diff && relativePath !== undefined) tab.diff.subject = { place: this.placeOfFile({ projectKey, relativePath }) };
    }
    this.recent = this.recent.map((file) => {
      const relativePath = file.projectKey === projectKey ? movedPath(file.relativePath, from, to) : undefined;
      return relativePath === undefined ? file : { projectKey, relativePath };
    });
    this.stateChanged();
    this.contextChanged();
  }

  select(documentId: string, range: EditorSelectionRange | null): void {
    if (!this.holds(documentId)) return;
    this.selection = { documentId, range };
    this.contextChanged();
  }

  async mention(tabId: string): Promise<void> {
    if (this.browserTabs().some((candidate) => candidate.id === tabId)) {
      await this.deps.browser()?.mention(tabId);
      return;
    }
    const tab = this.tab(tabId);
    if (tab.htmlPreview) {
      await this.deps.mention(tab.htmlPreview);
      return;
    }
    const documentId = tab.documentId ?? tab.diff?.modifiedId;
    const document = documentId === undefined ? undefined : this.deps.documents.get(documentId);
    if (!document?.location) return;
    await this.deps.mention(fileRefOf(document) ?? { path: document.location.path, authority: document.location.host ?? 'local' });
  }

  command(command: EditorCommand): void {
    if (this.activeId === null) return;
    this.deps.sendCommand(command);
  }

  /** Activates the next or previous tab, wrapping, as Ctrl+Tab in an editor group does. */
  cycle(delta: 1 | -1): void {
    const ids = this.visibleIds();
    if (ids.length === 0) return;
    const index = ids.indexOf(this.activeId ?? '');
    const next = ids[(index + delta + ids.length) % ids.length]!;
    this.choose(next);
    if (!this.isTerminalTab(next)) this.deps.focusTab(next);
  }

  /** An open editable text document of a project file, which format on save and Format Document may format. */
  formatTarget(documentId: string): FormatTarget | undefined {
    if (!this.holds(documentId)) return undefined;
    const document = this.deps.documents.get(documentId);
    if (document?.kind !== 'text' || document.readOnlyReason !== undefined || document.settingsScope !== undefined || document.untitled || document.searchEditor) return undefined;
    const location = document.location;
    if (location?.projectKey === undefined || location.relativePath === undefined) return undefined;
    return { path: location.path, projectKey: location.projectKey, relativePath: location.relativePath, name: document.name, languageId: document.languageId };
  }

  hasTabs(): boolean {
    return this.visibleIds().length > 0;
  }

  /** Whether a file tab belongs to a project match accepts, without building the shell's whole state. */
  hasProjectTab(match: (projectKey: string) => boolean): boolean {
    if (this.awaiting.some((entry) => entry.rootKey !== undefined && match(entry.rootKey))) return true;
    return this.tabs.some((tab) => {
      const projectKey = this.projectKeyOf(tab);
      return projectKey !== undefined && match(projectKey);
    });
  }

  /** Whether a tab shows a host's file outside every project: its settings file, any other file outside every project, or a placeholder of one. */
  hasHostFileTab(authority: string): boolean {
    return this.tabs.some((tab) => {
      const documentId = tab.documentId ?? tab.diff?.modifiedId;
      return documentId !== undefined && this.deps.documents.get(documentId)?.location?.host === authority;
    });
  }

  activeContext(): ActiveEditorContext | undefined {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    const document = tab?.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined;
    if (!tab || !document || (tab.kind !== 'code' && tab.kind !== 'markdownPreview')) return { filePath: undefined, selection: undefined };
    const range = this.selection?.documentId === document.id ? this.selection.range : null;
    const selection = range && document.kind === 'text' ? selectionText(document.text, range) : undefined;
    return { filePath: document.location?.path, selection };
  }

  /** Where the file activeContext describes is, on its own authority; undefined without one. */
  activeLocation(): Location | undefined {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    if (tab?.kind !== 'code' && tab?.kind !== 'markdownPreview') return undefined;
    return tab.documentId !== undefined ? this.deps.documents.get(tab.documentId)?.location : undefined;
  }

  /** The authority of the file activeContext describes ('local' for this computer); undefined while the active tab shows none. */
  activeAuthority(): string | undefined {
    const location = this.activeLocation();
    if (!location) return undefined;
    return location.host ?? (location.projectKey === undefined ? 'local' : authorityKeyOfProject(location.projectKey));
  }

  /** The project key of the document activeContext describes; undefined for one outside every project. */
  activeProjectKey(): string | undefined {
    const tab = this.tabs.find((candidate) => candidate.id === this.activeId);
    return tab?.documentId !== undefined ? this.deps.documents.get(tab.documentId)?.location?.projectKey : undefined;
  }

  onDidChangeActiveContext(listener: (context: ActiveEditorContext | undefined) => void): Disposable {
    this.contextListeners.add(listener);
    return { dispose: () => this.contextListeners.delete(listener) };
  }

  flushed(requestId: string): void {
    this.flushes.get(requestId)?.();
  }

  /**
   * Quit or window close: PDFs with filled fields no copy holds are asked about first, restore or not, since no backup keeps
   * them; Save Copies… saves each in turn. Then the shell's last edits arrive; with "Reopen where I left off" the dirty
   * buffers stay as backups, and without it the user chooses Save, Don't Save or Cancel. False cancels the close.
   */
  async release(): Promise<boolean> {
    if (this.released) return true;
    if (!(await this.releaseFilledPdfs())) return false;
    await this.flush();
    const dirty = this.dirtyDocuments();
    if (this.deps.restoreLayout() || dirty.length === 0) {
      await this.deps.flushBackups();
      this.persist();
      this.released = true;
      return true;
    }
    const choice = await this.deps.ask({
      severity: 'warning',
      message: dirty.length === 1
        ? this.deps.t('Do you want to save the changes you made to {0}?', visibleText(dirty[0]!.name))
        : this.deps.t('Do you want to save the changes to the following {0} files?', dirty.length),
      detail: [...(dirty.length > 1 ? [dirty.map((document) => visibleText(document.name)).join('\n')] : []), this.deps.t('Your changes will be lost if you don\'t save them.')].join('\n\n'),
      // Save and Don't Save only; Escape or dismissing the dialog answers undefined, which keeps the app open.
      actions: [dirty.length === 1 ? this.deps.t('Save') : this.deps.t('Save All'), this.deps.t('Don\'t Save')],
      defaultAction: 0,
    });
    if (choice === undefined) return false;
    if (choice === 0) {
      await this.flush(this.formatsOnSave(dirty));
      for (const document of dirty) {
        const result = await this.deps.documents.save(document.id, document.version, document.text);
        if (!result.ok) return false;
      }
    } else {
      for (const document of dirty) this.deps.documents.release(document.id, true);
      this.tabs = this.tabs.filter((tab) => !dirty.some((document) => tab.documentId === document.id || tab.diff?.modifiedId === document.id));
      this.tabsRemoved();
      if (this.activeId !== null && !this.visibleIds().includes(this.activeId)) this.activateFallback();
    }
    this.persist();
    this.released = true;
    return true;
  }

  // One question for every filled PDF; a cancelled Save dialog or a failed copy cancels the close.
  private async releaseFilledPdfs(): Promise<boolean> {
    const filled = this.tabs.filter((tab) => tab.kind === 'pdf' && this.deps.fileViewers.filled(tab.id));
    if (filled.length === 0) return true;
    const rows = filled.map((tab): QuitPdfRow => {
      const document = this.deps.documents.get(tab.documentId!)!;
      const location = document.location!;
      const name = visibleText(document.name);
      if (isLocalLocation(location)) return { name, where: { kind: 'folder', path: visibleText(path.dirname(location.path)) } };
      return { name, where: { kind: 'host', host: visibleText(this.deps.hostName(location.host ?? authorityKeyOfProject(location.projectKey!))) } };
    });
    const choice = await this.deps.askFilledPdfs(rows);
    if (choice === 'cancel') return false;
    if (choice === 'discard') return true;
    // a saved copy may hold none of the fields (one started before them, or an edit made while it streamed): another Save
    // dialog asks for those
    for (const tab of filled) {
      while (this.deps.fileViewers.filled(tab.id)) {
        if ((await this.deps.fileViewers.saveCopy(tab.id)) !== 'saved') return false;
      }
    }
    return true;
  }

  get isReleased(): boolean {
    return this.released;
  }

  /** A window opened again after a close the user agreed to (macOS keeps the app running). */
  reopened(): void {
    this.released = false;
  }

  /**
   * Reopens the persisted tabs and every hot-exit backup. A tab without a backup whose file is gone or no longer confined is
   * dropped and logged, except one whose host's server cannot follow the link on its path, which waits for one that can
   * (OfflineDocument.updateServer); a backup's text always comes back (restoreBackup). One of a chat worktree whose core has not published
   * its registry yet waits for it in its saved place (registriesChanged), since only that registry tells whether it is a root,
   * and so does each tab its owner reopens (reopenSaved). A tab or backup whose restore throws is dropped and logged alone.
   */
  async restore(saved: PersistedEditor, backups: readonly BackupRecord[]): Promise<void> {
    this.toldUpdateServer = new Set();
    // before the first publish, so each tab shows in its arranged place as it comes back
    this.order = [...(saved.order ?? [])];
    this.tabKeys = new Map();
    const byId = new Map(backups.map((record) => [record.backupId, record]));
    const restored: Array<Tab | AwaitingRestore | undefined> = [];
    const before = (): string[] => restored.flatMap((item) => (item ? [item.id] : []));
    this.restoring = true;
    try {
      for (const persisted of saved.tabs) {
        const backupId = 'backupId' in persisted ? persisted.backupId : undefined;
        const backup = backupId === undefined ? undefined : byId.get(backupId);
        if (backupId !== undefined) byId.delete(backupId);
        if (isOwnedTab(persisted)) {
          restored.push(this.awaitOwner(persisted, before()));
          continue;
        }
        const waiting = this.awaitRegistry(persisted, backup, before());
        if (waiting) {
          restored.push(waiting);
          continue;
        }
        const tab = backup ? await this.restoreBackupAlone(backup, persisted.kind) : await this.restoreSavedTab(persisted);
        // under the key it was saved by, so syncOrder moves the place to the key of what it saves now
        if (tab && !this.tabKeys.has(tab.id)) this.tabKeys.set(tab.id, savedTabKey(persisted));
        restored.push(tab);
      }
      for (const backup of byId.values()) {
        const item = this.awaitRegistry(undefined, backup, before()) ?? (await this.restoreBackupAlone(backup));
        if (item) restored.push(item);
      }
    } finally {
      this.restoring = false;
    }
    const active = saved.active === null ? undefined : restored[saved.active];
    this.recent = [...saved.recent];
    if (active && !isAwaiting(active)) this.setActive(active.id);
    else this.activateFallback();
    if (active && isAwaiting(active)) this.awaitingActive = { entryId: active.id, standIn: this.activeId };
    this.stateChanged();
    // a registry read while the restore ran; it ends by handing the owners' tabs to them (reopenSaved)
    await this.registriesChanged();
  }

  /**
   * A registry was read or the projects changed: each saved tab and backup waiting on a registry that is read now comes back
   * in its saved place by restore's own rules, so one of a worktree that is no longer a root goes as restore drops it, and the
   * saved active tab takes over unless another tab was activated meanwhile. A tab its owner reopens goes on to its owner.
   */
  async registriesChanged(): Promise<void> {
    const ready = this.awaiting.filter((entry) => !entry.restoring && !this.ownerReopens(entry) && (entry.rootKey === undefined || !this.deps.awaitsRegistry(entry.rootKey)));
    for (const entry of ready) {
      // a call while this one waits leaves it alone
      entry.restoring = true;
      const open = new Set(this.tabs);
      const tab = await (entry.backup ? this.restoreBackupAlone(entry.backup, entry.persisted?.kind) : this.restoreSavedTab(entry.persisted!));
      if (this.disposed) return;
      // its tab was added in this same turn, so no layout write names it twice or not at all
      this.settle(entry, tab, tab !== undefined && !open.has(tab));
      this.stateChanged();
    }
    await this.reopenSaved();
  }

  /** The window is ready: each saved tab its owner reopens goes to its owner from now on (reopenSaved). */
  async ownersReady(): Promise<void> {
    this.ownersCanReopen = true;
    await this.reopenSaved();
  }

  /**
   * Each saved tab its owner reopens and can tell about now (diffs, changes, timelines, merges, job logs, reviews) goes
   * through the open path that made it into its saved place, as VS Code resolves a serialized editor input; one that open
   * path did not show, or that threw, is dropped and logged, and its order key goes with it. Nothing reaches an owner before
   * ownersReady.
   */
  async reopenSaved(): Promise<void> {
    if (!this.ownersCanReopen || this.disposed) return;
    const ready = this.awaiting.filter((entry) => !entry.restoring && this.ownerReopens(entry) && (entry.rootKey === undefined || !this.deps.awaitsRegistry(entry.rootKey)));
    await Promise.all(ready.map((entry) => this.reopenEntry(entry)));
  }

  private async reopenEntry(entry: AwaitingRestore): Promise<void> {
    const saved = entry.persisted as OwnedTab;
    let reopening: 'wait' | Promise<void>;
    try {
      reopening = this.deps.reopen(saved, entry.id);
    } catch (err) {
      reopening = Promise.reject(err);
    }
    if (reopening === 'wait') return;
    // a call while this one waits leaves it alone
    entry.restoring = true;
    const reason = await reopening.then(() => 'its source is gone', (err: unknown) => (err instanceof Error ? err.message : String(err)));
    if (this.disposed || !this.awaiting.includes(entry)) return;
    this.deps.log(`[editor] dropping a saved ${saved.kind} tab: ${reason}`);
    this.settle(entry, undefined, false);
    this.stateChanged();
  }

  private ownerReopens(entry: AwaitingRestore): boolean {
    return entry.persisted !== undefined && isOwnedTab(entry.persisted);
  }

  // A saved tab its owner reopens, waiting in its saved place until its owner can tell.
  private awaitOwner(persisted: OwnedTab, after: string[]): AwaitingRestore {
    const entry: AwaitingRestore = { id: randomUUID(), rootKey: savedRootKey(persisted, undefined), persisted, after };
    this.awaiting.push(entry);
    return entry;
  }

  /**
   * An owner's tab shown as opts asks. The tab already showing it (existing, else the one that saves the same request) is
   * reused, as VS Code matches an editor input to the editor showing it. A user's open activates it, after the active tab
   * when it is new. A restore's takes its awaiting entry's place, order key and, while the tab the restore activated still
   * is, the active tab; a tab already open (the user opened it again meanwhile) stays where it is and the entry goes. The
   * entry alone lets a restore show anything: once it went (settled, dropped, the pane replaced), the answer takes no tab.
   * saving: the tab is one the owner's own match did not find, whose content the owner replaces with what it opened now.
   */
  private showOwned(existing: Tab | undefined, create: () => Tab, opts: TabOpen): { readonly tab: Tab; readonly saving: boolean } | undefined {
    const saving = existing === undefined ? this.savingTab(opts.saved) : undefined;
    const shown = existing ?? saving;
    if (opts.restore === undefined) {
      const tab = shown ?? this.addTab({ ...create(), ...(opts.saved ? { saved: opts.saved } : {}) });
      if (shown && opts.saved) shown.saved = opts.saved;
      this.afterOpen(tab, opts);
      return { tab, saving: saving !== undefined };
    }
    const entry = this.awaiting.find((candidate) => candidate.id === opts.restore);
    if (!entry) return undefined;
    const tab = shown ?? this.addTab({ ...create(), ...(opts.saved ? { saved: opts.saved } : {}) }, false);
    this.settle(entry, tab, shown === undefined);
    this.stateChanged();
    return { tab, saving: saving !== undefined };
  }

  // The open tab that saves the same request as saved.
  private savingTab(saved: OwnedTab | undefined): Tab | undefined {
    if (!saved) return undefined;
    const key = savedTabKey(saved);
    return this.tabs.find((tab) => tab.saved !== undefined && savedTabKey(tab.saved) === key);
  }

  // Documents an owner opened for a tab the pane did not take, or for one it reused, go again unless a tab shows them.
  private releaseUnshown(documents: readonly Document[]): void {
    for (const document of documents) {
      const shown = this.tabs.some((tab) => tab.documentId === document.id || tab.diff?.originalId === document.id || tab.diff?.modifiedId === document.id);
      if (!shown) this.deps.documents.release(document.id, false);
    }
  }

  /**
   * An awaiting entry's restore settled with tab, or with none. A new tab takes the entry's saved place and its order key, so
   * syncOrder keeps that place under the key the tab names; the saved active tab takes over while the tab the restore
   * activated still is active.
   */
  private settle(entry: AwaitingRestore, tab: Tab | undefined, place: boolean): void {
    this.awaiting = this.awaiting.filter((other) => other !== entry);
    if (tab && place) {
      this.tabs = this.tabs.filter((candidate) => candidate !== tab);
      this.tabs.splice(slotAfter(entry.after, this.tabs), 0, tab);
      const key = this.tabKeys.get(entry.id);
      if (key !== undefined && !this.tabKeys.has(tab.id)) this.tabKeys.set(tab.id, key);
    }
    for (const other of this.awaiting) other.after = other.after.map((id) => (id === entry.id && tab ? tab.id : id));
    if (this.awaitingActive?.entryId === entry.id) {
      if (tab && this.activeId === this.awaitingActive.standIn) this.setActive(tab.id);
      this.awaitingActive = undefined;
    }
  }

  // A saved tab or backup whose root waits on its core's registry, kept in saved order; undefined when nothing waits.
  private awaitRegistry(persisted: PersistedTab | undefined, backup: BackupRecord | undefined, after: string[]): AwaitingRestore | undefined {
    const rootKey = savedRootKey(persisted, backup);
    if (rootKey === undefined || !this.deps.awaitsRegistry(rootKey)) return undefined;
    const entry: AwaitingRestore = { id: randomUUID(), rootKey, after, ...(persisted ? { persisted } : {}), ...(backup ? { backup } : {}) };
    this.awaiting.push(entry);
    return entry;
  }

  private restoreSavedTab(persisted: PersistedTab): Promise<Tab | undefined> {
    return this.restoreTab(persisted).catch((err: unknown) => {
      this.deps.log(`[editor] dropping a saved ${persisted.kind} tab: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    });
  }

  // A backup whose restore throws (its untitled editor could not open either) is dropped and logged, and the rest come back.
  private restoreBackupAlone(backup: BackupRecord, preferred?: PersistedTab['kind']): Promise<Tab | undefined> {
    return this.restoreBackup(backup, preferred).catch((err: unknown) => {
      this.deps.log(`[editor] dropping backup ${backup.backupId}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    for (const timer of this.logReloads.values()) clearTimeout(timer);
    this.contextListeners.clear();
  }

  // A saved tab that names no backup: the file as it is on disk, up to the hard maximum when the tab showed it as text.
  private async restoreTab(persisted: PersistedTab): Promise<Tab | undefined> {
    if (persisted.kind === 'untitled' || isOwnedTab(persisted)) return undefined;
    if (persisted.kind === 'htmlPreview') {
      if (this.liveProjectKey(persisted.file.projectKey) === undefined) throw new Error('its project is no longer open');
      return this.tabs.find((tab) => this.previews(tab, persisted.file)) ?? this.addTab({ id: randomUUID(), kind: 'htmlPreview', htmlPreview: persisted.file }, false);
    }
    if (persisted.kind === 'artifactGallery') {
      if (this.liveProjectKey(persisted.projectKey) === undefined) throw new Error('its project is no longer open');
      return this.galleryTab(persisted.projectKey) ?? this.addTab({ id: randomUUID(), kind: 'artifactGallery', artifactGallery: { projectKey: persisted.projectKey } }, false);
    }
    if (persisted.kind === 'searchEditor' && !('file' in persisted)) {
      const projectKey = this.liveProjectKey(persisted.projectKey);
      const message: SearchEditorMessage | undefined = persisted.config.query !== '' ? { kind: 'stale' } : undefined;
      const document = this.deps.documents.openSearchEditor(projectKey, persisted.config, '', { dirty: false, ...(message ? { message } : {}) });
      return this.addTab({ id: randomUUID(), kind: 'searchEditor', documentId: document.id }, false);
    }
    if (persisted.kind === 'log') {
      const document = await this.deps.documents.openLog(path.join(this.deps.logsDir, persisted.name));
      return this.addTab({ id: randomUUID(), kind: 'log', documentId: document.id }, false);
    }
    let document: Document | undefined;
    const acceptLarge = persisted.kind === 'code' || persisted.kind === 'markdownPreview';
    if (persisted.kind === 'settings') {
      document = await this.deps.documents.openSettingsFile(persisted.scope);
    } else if ('file' in persisted && this.deps.documents.awaitsHost({ projectKey: persisted.file.projectKey })) {
      // a remote file whose host is not connected shows the offline placeholder, never anything from this computer's disk
      return this.placeholderTab(this.deps.documents.openOffline(persisted.file, acceptLarge), persisted.kind);
    } else if ('file' in persisted) {
      const opened = await this.deps.documents.openProjectFile(persisted.file.projectKey, persisted.file.relativePath, { acceptLarge });
      // its host's server cannot follow the link that carries the file out of its project: its placeholder keeps its place
      // and opens the file once a connection's server can
      if (!opened.ok && opened.refusal === 'oldDaemon') return this.placeholderTab(this.deps.documents.openOffline(persisted.file, acceptLarge, true), persisted.kind);
      if (!opened.ok) throw new Error(`${persisted.file.relativePath} is ${opened.reason}`);
      document = opened.document;
    } else if ('authority' in persisted && this.deps.documents.awaitsHost({ host: persisted.authority })) {
      return this.placeholderTab(this.deps.documents.openOffline({ host: persisted.authority, path: persisted.path }, acceptLarge), persisted.kind);
    } else {
      // a path a link replaced since is dropped, never followed
      const authority = 'authority' in persisted ? persisted.authority : 'local';
      document = await this.deps.documents.openResolvedPath(authority, persisted.path, { acceptLarge });
      if (!document) throw new Error(`${persisted.path} on ${authority} no longer resolves to itself`);
    }
    if (!document) return undefined;
    const kind = persisted.kind === 'settings' ? 'settings' : this.kindFor(document, persisted.kind);
    // the user may have opened it while the restore read it
    return this.tabs.find((tab) => tab.documentId === document.id && tab.kind === kind) ?? this.addTab({ id: randomUUID(), kind, documentId: document.id }, false);
  }

  private placeholderTab(placeholder: Document, preferred: PersistedTab['kind']): Tab {
    const kind = this.kindFor(placeholder, preferred);
    return this.tabs.find((tab) => tab.documentId === placeholder.id && tab.kind === kind) ?? this.addTab({ id: randomUUID(), kind, documentId: placeholder.id }, false);
  }

  /**
   * A backup's text always comes back, as VS Code opens an editor for every backup (workingCopyBackupTracker.ts
   * restoreBackups): in its file's document, a file deleted on disk included, else as an untitled buffer keeping the backup,
   * and the user is told why. preferred: the kind of the saved tab that named it.
   */
  private async restoreBackup(backup: BackupRecord, preferred?: PersistedTab['kind']): Promise<Tab | undefined> {
    let placed: Tab | string;
    try {
      placed = await this.placeBackup(backup, preferred);
    } catch (err) {
      this.deps.log(`[editor] backup ${backup.backupId} could not be reopened in place: ${err instanceof Error ? err.message : String(err)}`);
      placed = err instanceof LocalizedError ? visibleText(this.deps.render(err.text)) : this.deps.t('It could not be reopened.');
    }
    if (typeof placed !== 'string') return placed;
    this.deps.warn(this.deps.t('The unsaved changes to {0} are in an untitled editor: {1}', visibleText(backup.name), placed));
    return this.restoreUntitled(backup);
  }

  // The backup's tab, or why its document cannot take its text.
  private async placeBackup(backup: BackupRecord, preferred?: PersistedTab['kind']): Promise<Tab | string> {
    const target = backup.target;
    if (target.kind === 'untitled') return this.restoreUntitled(backup);
    if (target.kind === 'searchEditor') {
      const searchEditor = this.deps.documents.openSearchEditor(this.liveProjectKey(target.projectKey), DEFAULT_SEARCH_EDITOR_CONFIG, '', { dirty: false });
      this.deps.documents.restoreBuffer(searchEditor.id, backup.text, backup.backupId);
      return this.addTab({ id: randomUUID(), kind: 'searchEditor', documentId: searchEditor.id }, false);
    }
    let document: Document;
    if (target.kind === 'settings') {
      const located = await this.deps.documents.openSettingsFile(target.scope);
      if (!located) return this.deps.t('That settings file does not apply now.');
      document = located;
      // A settings buffer belongs to the file it was opened from; the scope names another once the default project moved.
      if (!document.location || folderKey(document.location.path) !== folderKey(target.path)) return this.refuseBackup(document, this.deps.t('That settings file does not apply now.'));
    } else if (target.kind === 'hostSettings') {
      // throws while the host is not connected, which keeps the text in an untitled editor
      document = await this.deps.documents.openHostSettings(target.authority, backup.name);
      const os = this.deps.authorityOs(target.authority);
      if (!document.location || folderKeyOn(os, document.location.path) !== folderKeyOn(os, target.path)) return this.refuseBackup(document, this.deps.t('That settings file does not apply now.'));
    } else if (target.kind === 'outside') {
      // only while its path still resolves to itself on its own machine; a host's throws while it is not connected, which keeps
      // the text in an untitled editor. A file that is gone opens orphaned, and a save writes it back.
      const opened = await this.deps.documents.openResolvedPath(target.authority, target.path, { missing: backup, acceptLarge: true });
      if (!opened) return this.deps.t('The editor cannot change it as it is on disk now.');
      document = opened;
      const os = this.deps.authorityOs(target.authority);
      if (!document.location || folderKeyOn(os, document.location.path) !== folderKeyOn(os, target.path)) return this.refuseBackup(document, this.deps.t('The editor cannot change it as it is on disk now.'));
    } else {
      if (this.liveProjectKey(target.projectKey) === undefined) {
        return parseRootKey(target.projectKey)?.worktreeId !== undefined ? this.deps.t('Its worktree no longer exists.') : this.deps.t('Its project is no longer open.');
      }
      if (this.deps.documents.awaitsHost({ projectKey: target.projectKey })) {
        // its host is not connected: the buffer opens dirty with the backup's text and takes the file's disk text once it connects
        document = this.deps.documents.openAwaitingHost(target.projectKey, target.relativePath, { encoding: backup.encoding, bom: backup.bom, eol: backup.eol });
      } else {
        const opened = await this.deps.documents.openProjectFile(target.projectKey, target.relativePath, { missing: backup, acceptLarge: true });
        if (!opened.ok) {
          if (opened.reason === 'outside') return this.deps.documents.outsideReason(opened.refusal, target);
          return opened.reason === 'missing' ? this.deps.t('Its project folder is missing.') : this.deps.t('It cannot be read.');
        }
        document = opened.document;
      }
    }
    if (document.kind !== 'text' || document.readOnlyReason !== undefined) return this.refuseBackup(document, this.deps.t('The editor cannot change it as it is on disk now.'));
    // A second backup of one file (a crash between two sessions) never overwrites the text the first restored.
    if (isDocumentDirty(document)) return this.refuseBackup(document, this.deps.t('Another backup of it was restored first.'));
    this.deps.documents.restoreBuffer(document.id, backup.text, backup.backupId, backup.base);
    const kind = target.kind === 'settings' || target.kind === 'hostSettings' ? 'settings' : this.kindFor(document, preferred === 'markdownPreview' ? preferred : undefined);
    // a backup no saved tab names (a host file's tab carries no backup id) goes into a tab its document already shows
    const shown = preferred === undefined && kind !== 'settings' ? this.tabs.find((tab) => tab.documentId === document.id && (tab.kind === 'code' || tab.kind === 'markdownPreview')) : undefined;
    return shown ?? this.tabs.find((tab) => tab.documentId === document.id && tab.kind === kind) ?? this.addTab({ id: randomUUID(), kind, documentId: document.id }, false);
  }

  // A document opened only to take a backup it cannot hold is released again unless a tab shows it.
  private refuseBackup(document: Document, reason: string): string {
    if (!this.holds(document.id)) this.deps.documents.release(document.id, false);
    return reason;
  }

  private restoreUntitled(backup: BackupRecord): Tab {
    const document = this.deps.documents.openMemory(backup.name, backup.text, { untitled: true, languageId: backup.languageId });
    this.deps.documents.restoreBuffer(document.id, backup.text, backup.backupId);
    return this.addTab({ id: randomUUID(), kind: 'untitled', documentId: document.id }, false);
  }

  // A saved project key, when that project is still open; a Search Editor of a removed project keeps its text and opens nothing.
  private liveProjectKey(projectKey: string | undefined): string | undefined {
    return projectKey !== undefined && this.deps.projects().some((project) => project.key === projectKey) ? projectKey : undefined;
  }

  private async projectDocument(file: FileRef): Promise<Document> {
    const opened = await this.deps.documents.openProjectFile(file.projectKey, file.relativePath);
    if (!opened.ok) throw new Error(`${file.relativePath} could not be opened (${opened.reason})`);
    return opened.document;
  }

  private async sideDocument(side: DiffSide | NotShownSide): Promise<Document> {
    if ('notDisplayed' in side) return this.deps.documents.openPlaceholder(side.name, side.notDisplayed, side.bytes);
    if ('path' in side) return this.deps.documents.openNamedPath('local', side.path);
    return this.deps.documents.openMemory(side.name, side.content, { untitled: false });
  }

  private openDiffTab(
    title: (fileName: string) => string,
    original: Document,
    modified: Document,
    subject: DiffSubject,
    flags: DiffFlags = {},
  ): Tab {
    return this.addTab(diffTab(title, original, modified, subject, flags));
  }

  // A file outside every project has a path only.
  private async placeOfPath(filePath: string): Promise<Place> {
    const absolute = path.resolve(filePath);
    const inProject = await projectOfPath(this.deps.projects(), absolute).catch(() => undefined);
    return inProject ? { path: inProject.path, projectKey: inProject.project.key, relativePath: inProject.relativePath } : { path: absolute };
  }

  // A preview's file where a code tab of it reveals it, at its realpath; a refusal or a failure (a host away) is told as Files
  // tells a failed Reveal.
  private async previewFileLocation(file: FileRef): Promise<Place | undefined> {
    const located = await settleFilesAction(async () => {
      const answer = await this.deps.documents.projectFileLocation(file.projectKey, file.relativePath);
      return answer.ok ? { ok: true as const, location: answer.location } : answer;
    }, this.deps.log, this.deps.render);
    if (located.ok) return located.location;
    const failure = filesFailureMessage(this.deps.t, this.deps.render, 'reveal', path.posix.basename(file.relativePath), () => this.deps.hostName(authorityKeyOfProject(file.projectKey)), located);
    if (failure !== undefined) this.deps.warn(failure);
    return undefined;
  }

  private placeOfFile(file: FileRef): Place {
    const project = this.deps.projects().find((candidate) => candidate.key === file.projectKey);
    return { path: this.flavorOf(file).join(project?.fsPath ?? '', ...file.relativePath.split('/')), projectKey: file.projectKey, relativePath: file.relativePath };
  }

  // The path the user opened, through any link on it, as Files' Copy Path names it; a file outside every project, or of a root
  // no longer open, by its own path.
  private openedPath(location: { readonly path: string; readonly projectKey?: string; readonly relativePath?: string }): string {
    const { projectKey, relativePath } = location;
    if (projectKey === undefined || relativePath === undefined || this.liveProjectKey(projectKey) === undefined) return location.path;
    return this.placeOfFile({ projectKey, relativePath }).path;
  }

  private subjectName(subject: DiffSubject): string {
    if ('place' in subject) return this.flavorOf(subject.place).basename(subject.place.path);
    return this.deps.documents.get(subject.documentId)?.name ?? '';
  }

  private sameSubject(a: DiffSubject, b: DiffSubject): boolean {
    if ('documentId' in a || 'documentId' in b) return 'documentId' in a && 'documentId' in b && a.documentId === b.documentId;
    if (a.place.projectKey !== b.place.projectKey || a.place.relativePath !== b.place.relativePath || a.place.host !== b.place.host) return false;
    const os = this.osOf(a.place);
    return folderKeyOn(os, a.place.path) === folderKeyOn(os, b.place.path);
  }

  // The OS a project's file is on; this computer's outside every project.
  private osOf(place: { readonly projectKey?: string; readonly host?: string }): NodeJS.Platform {
    return this.deps.authorityOs(place.host ?? (place.projectKey === undefined ? 'local' : authorityKeyOfProject(place.projectKey)));
  }

  private flavorOf(place: { readonly projectKey?: string; readonly host?: string }): path.PlatformPath {
    return pathFor({ os: this.osOf(place) });
  }

  // The diff's original side goes with it; the edited document stays, shown by the new tab.
  private replaceWithFileTab(tab: Tab, document: TextDocument): void {
    const fileTab: Tab = { id: randomUUID(), kind: this.kindFor(document), documentId: document.id };
    this.tabs.splice(this.tabs.indexOf(tab), 1, fileTab);
    this.tabsRemoved();
    const originalId = tab.diff!.originalId;
    if (originalId !== document.id && !this.tabs.some((other) => other.documentId === originalId || other.diff?.originalId === originalId || other.diff?.modifiedId === originalId)) this.releaseDocument(originalId);
    if (this.activeId === tab.id) this.setActive(fileTab.id);
    else this.stateChanged();
  }

  // Overwrite or Revert resolved the conflict: its compare tabs close and the file's own tab shows with focus, as VS Code's
  // resolve actions reopen the file's editor and close the compare editor (textFileSaveErrorHandler.ts).
  private async showResolved(documentId: string, focus: FocusAsk): Promise<void> {
    const compares = this.tabs.filter((tab) => tab.diff?.conflictCompare === true && tab.diff.modifiedId === documentId).map((tab) => tab.id);
    const document = this.deps.documents.get(documentId);
    if (compares.length === 0 || !document) return;
    // The file's tab holds the document before the compare tabs go, which would release it otherwise.
    const fileTab = this.tabs.find((tab) => tab.documentId === documentId) ?? this.showDocument(document);
    await this.closeTabs(compares, { ask: false });
    this.afterOpen(fileTab, { focus });
  }

  private kindFor(document: Document, preferred?: FileTabKind): FileTabKind {
    if (document.kind === 'offline') return preferred ?? 'code';
    if (isViewerDocument(document)) return document.kind;
    if (document.kind === 'image') return 'image';
    if (document.kind === 'notDisplayed') return 'notDisplayed';
    if (document.searchEditor) return 'searchEditor';
    if (document.untitled) return 'untitled';
    return preferred === 'markdownPreview' && isMarkdown(document) ? 'markdownPreview' : 'code';
  }

  // The tab already showing the document in that kind, else a new one after the active tab.
  private showDocument(document: Document, preferred?: FileTabKind): Tab {
    const kind = this.kindFor(document, preferred);
    const existing = this.tabs.find((tab) => tab.documentId === document.id && tab.kind === kind);
    return existing ?? this.addTab({ id: randomUUID(), kind, documentId: document.id });
  }

  private galleryTab(projectKey: string): Tab | undefined {
    return this.tabs.find((tab) => tab.artifactGallery?.projectKey === projectKey);
  }

  // The file's one preview tab, else a new one after the active tab.
  private showHtmlPreview(file: FileRef): Tab {
    return this.tabs.find((tab) => this.previews(tab, file)) ?? this.addTab({ id: randomUUID(), kind: 'htmlPreview', htmlPreview: { projectKey: file.projectKey, relativePath: file.relativePath } });
  }

  private previews(tab: Tab, file: FileRef): boolean {
    return tab.htmlPreview?.projectKey === file.projectKey && tab.htmlPreview.relativePath === file.relativePath;
  }

  // A preview's Open Source: its file's code tab, focused.
  private async openHtmlSource(file: FileRef): Promise<void> {
    await this.openFromUser(file.projectKey, file.relativePath, { as: 'source' });
  }

  private addTab(tab: Tab, afterActive = true): Tab {
    const index = afterActive ? this.tabs.findIndex((candidate) => candidate.id === this.activeId) : -1;
    if (index < 0) this.tabs.push(tab);
    else this.tabs.splice(index + 1, 0, tab);
    if (tab.kind === 'log' && tab.documentId !== undefined) this.followLog(tab.documentId);
    return tab;
  }

  private afterOpen(tab: Tab, opts: { readonly focus: TabFocus; readonly line?: number; readonly column?: number }): void {
    const ask = this.asked(opts.focus);
    const shows = ask ? this.deps.openFocus.show(ask) : 'unfocused';
    if (shows === 'behind' && this.activeId !== null) this.stateChanged();
    else this.activate(tab.id);
    if (tab.documentId !== undefined) this.noteRecent(tab.documentId);
    this.deps.showPane();
    if (ask && shows === 'focused') this.deps.focusTab(tab.id, ask);
    if (opts.line === undefined) return;
    if (opts.column === undefined) this.deps.revealLine(tab.id, opts.line);
    else this.deps.revealLine(tab.id, opts.line, { startLine: opts.line, startColumn: opts.column, endLine: opts.line, endColumn: opts.column });
  }

  // The user's own choice of a tab.
  private choose(tabId: string): void {
    this.deps.openFocus.tabChosen();
    this.activate(tabId);
  }

  // A terminal tab's activation focuses its terminal, which a file tab's leaves to the caller.
  private activate(tabId: string): void {
    this.setActive(tabId);
    if (this.isTerminalTab(tabId)) this.deps.terminals()?.activate(tabId);
  }

  private setActive(tabId: string | null): void {
    if (this.activeId === tabId) return;
    this.activeId = tabId;
    if (tabId !== null && this.tabs.some((tab) => tab.id === tabId)) this.lastFileTabId = tabId;
    this.selection = undefined;
    this.stateChanged();
    this.contextChanged();
    this.deps.browser()?.activeChanged(tabId);
  }

  // The last file tab activated, else the last file tab, else the first page tab, else the first terminal tab; no focus moves.
  private activateFallback(): void {
    const fallback = this.tabs.find((tab) => tab.id === this.lastFileTabId) ?? this.tabs.at(-1);
    this.setActive(fallback?.id ?? this.browserTabs()[0]?.id ?? this.terminalTabs()[0]?.id ?? null);
  }

  private browserTabs(): readonly ShellEditorTab[] {
    return this.deps.browser()?.tabs() ?? [];
  }

  private terminalTabs(): readonly ShellEditorTab[] {
    return this.deps.terminals()?.tabs() ?? [];
  }

  private isTerminalTab(tabId: string): boolean {
    return this.terminalTabs().some((tab) => tab.id === tabId);
  }

  // The tabs as the shell shows them: file tabs, then the selected chat's page tabs, then the terminal tabs, in the user's order.
  private visibleIds(): string[] {
    return this.arranged(this.browserTabs().map((tab) => tab.id), this.terminalTabs().map((tab) => tab.id));
  }

  // The shown tab ids in the user's arrangement, which names them by order key (orderKeys of the same tabs).
  private arranged(pageIds: readonly string[], terminalIds: readonly string[], keys?: ReadonlyMap<string, string>): string[] {
    const natural = [...this.tabs.map((tab) => tab.id), ...pageIds, ...terminalIds];
    if (this.order.length === 0) return natural;
    const keyOf = keys ?? this.orderKeys(pageIds, terminalIds);
    const idOf = new Map(natural.map((id) => [keyOf.get(id)!, id]));
    return arrangedIds(this.order, natural.map((id) => keyOf.get(id)!)).map((key) => idOf.get(key)!);
  }

  // Each tab's order key, then each awaiting saved tab's; a tab with none, or whose key a tab before it holds, is keyed by
  // its id of this run.
  private orderKeys(pageIds: readonly string[], terminalIds: readonly string[]): Map<string, string> {
    const keys = new Map<string, string>();
    const used = new Set<string>();
    const add = (id: string, key: string | undefined): void => {
      const unique = key !== undefined && !used.has(key) ? key : `${SESSION_KEY_PREFIX}${id}`;
      used.add(unique);
      keys.set(id, unique);
    };
    for (const tab of this.tabs) {
      const persisted = this.persistedTab(tab);
      add(tab.id, persisted && this.savedKeyOf(tab, persisted));
    }
    for (const id of pageIds) add(id, this.deps.browser()?.orderKey(id));
    for (const id of terminalIds) add(id, this.deps.terminals()?.orderKey(id));
    for (const entry of this.awaiting) add(entry.id, entry.persisted && this.savedKeyOf(entry, entry.persisted));
    return keys;
  }

  // savedTabKey, hashed again only when what the tab or entry saves changed.
  private savedKeyOf(owner: Tab | AwaitingRestore, persisted: PersistedTab): string {
    const identity = savedTabIdentity(persisted);
    const cached = this.savedKeys.get(owner);
    if (cached?.identity === identity) return cached.key;
    const key = savedKeyOfIdentity(identity);
    this.savedKeys.set(owner, { identity, key });
    return key;
  }

  /**
   * Keeps the arrangement current: a tab whose key changed (a rename, a moved root) keeps its place under the new key, and
   * a key whose tab closed for good goes, while one only hidden (another chat's, a host away) stays. True when it changed.
   * keys: orderKeys of the tabs shown now.
   */
  private syncOrder(keys?: Map<string, string>): boolean {
    if (this.order.length === 0) return false;
    keys ??= this.orderKeys(this.browserTabs().map((tab) => tab.id), this.terminalTabs().map((tab) => tab.id));
    const order = [...this.order];
    const present = new Set(keys.values());
    let changed = false;
    for (const [id, key] of keys) {
      const before = this.tabKeys.get(id);
      // a key another tab holds now (one the user opened again while its saved tab waited) keeps its place for that tab
      const at = before === undefined || before === key || present.has(before) ? -1 : order.indexOf(before);
      if (at < 0) continue;
      if (order.includes(key)) order.splice(at, 1);
      else order[at] = key;
      changed = true;
    }
    this.tabKeys = keys;
    const kept = order.filter((key) => present.has(key) || !this.orderKeyGone(key));
    if (!changed && kept.length === order.length) return false;
    this.order = kept;
    return true;
  }

  // A key of none of the tabs: the pane's own once its restore finished, else as the terminal or page tab owner tells.
  private orderKeyGone(key: string): boolean {
    if (key.startsWith(FILE_KEY_PREFIX) || key.startsWith(SESSION_KEY_PREFIX)) return !this.restoring;
    return this.deps.terminals()?.orderKeyGone(key) === true || this.deps.browser()?.orderKeyGone(key) === true;
  }

  private async closeAround(action: 'closeOthers' | 'closeRight' | 'closeAll', tabId: string): Promise<void> {
    const ids = this.visibleIds();
    const targets = action === 'closeAll' ? ids : action === 'closeOthers' ? ids.filter((id) => id !== tabId) : ids.slice(ids.indexOf(tabId) + 1);
    await this.closeTabs(targets, { ask: true });
  }

  // A browser page has no file and a design preview's is on its chat's machine: Reveal and the markdown views do nothing there.
  private async browserTabAction(action: EditorTabAction, tabId: string): Promise<void> {
    if (action === 'activate') this.choose(tabId);
    else if (action === 'close') this.deps.browser()?.close(tabId);
    else if (action === 'copyPath') await this.deps.browser()?.copyPath(tabId);
    else if (action === 'closeOthers' || action === 'closeRight' || action === 'closeAll') await this.closeAround(action, tabId);
  }

  // A terminal has no file: its tab activates, closes (a kill) and closes others; the file actions do nothing there.
  private async terminalTabAction(action: EditorTabAction, tabId: string): Promise<void> {
    if (action === 'activate') this.choose(tabId);
    else if (action === 'close') await this.closeTabs([tabId], { ask: true });
    else if (action === 'closeOthers' || action === 'closeRight' || action === 'closeAll') await this.closeAround(action, tabId);
  }

  // Closing the last tab of a dirty document asks Save, Don't Save or Cancel; Cancel keeps that tab and every later one.
  // cancellable: the question offers Cancel beside Save and Don't Save, for a close that is part of a larger action
  // Terminal tabs close last, after one Kill question for all of them.
  private async closeTabs(tabIds: readonly string[], opts: { readonly ask: boolean; readonly cancellable?: boolean }): Promise<void> {
    const terminalTabs: string[] = [];
    for (const tabId of tabIds) {
      const tab = this.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        if (this.browserTabs().some((candidate) => candidate.id === tabId)) this.deps.browser()?.close(tabId);
        else if (this.isTerminalTab(tabId)) terminalTabs.push(tabId);
        continue;
      }
      if (opts.ask && tab.kind === 'pdf' && !(await this.confirmPdfClose(tab))) return;
      const patchId = tab.patch?.content.kind === 'patch' ? tab.patch.content.documentId : undefined;
      const documentIds = tab.diff ? [tab.diff.originalId, tab.diff.modifiedId] : tab.documentId !== undefined ? [tab.documentId] : patchId !== undefined ? [patchId] : [];
      const heldElsewhere = (id: string): boolean => this.tabs.some((other) => other !== tab && (other.documentId === id || other.diff?.originalId === id || other.diff?.modifiedId === id));
      for (const id of documentIds.filter((candidate) => !heldElsewhere(candidate))) {
        const document = this.deps.documents.get(id);
        if (!opts.ask || !document || !isDocumentDirty(document)) continue;
        if ((await this.askToSave(document as TextDocument, opts.cancellable === true)) === 'cancel') return;
      }
      this.tabs = this.tabs.filter((candidate) => candidate !== tab);
      this.tabsRemoved();
      // Asked again after the question: another tab may have opened the document meanwhile.
      for (const id of documentIds) if (!heldElsewhere(id)) this.releaseDocument(id);
      if (tab.review) this.deps.reviewClosed(tab.review.reviewId);
      if (this.activeId === tab.id) this.activateFallback();
      this.stateChanged();
    }
    if (terminalTabs.length > 0) await this.deps.terminals()?.close(terminalTabs);
  }

  // cancel: the user cancelled, or the save failed and its tab says why
  private async askToSave(document: TextDocument, cancellable: boolean): Promise<'saved' | 'discard' | 'cancel'> {
    const choice = await this.deps.ask({
      severity: 'warning',
      message: this.deps.t('Do you want to save the changes you made to {0}?', visibleText(document.name)),
      detail: this.deps.t('Your changes will be lost if you don\'t save them.'),
      // Escape or dismissing the dialog answers undefined, which keeps the tab open, as Cancel does.
      actions: [this.deps.t('Save'), this.deps.t('Don\'t Save')],
      ...(cancellable ? { cancelLabel: this.deps.t('Cancel') } : {}),
      defaultAction: 0,
    });
    if (choice === undefined) return 'cancel';
    if (choice === 1) return 'discard';
    await this.flush(this.formatsOnSave([document]));
    const result = await this.deps.documents.save(document.id, document.version, document.text);
    return result.ok ? 'saved' : 'cancel';
  }

  // Whether a PDF tab may close: asked again after a saved copy that holds none of the fields (one started before them, or an
  // edit made while it streamed); each pass waits on the user.
  private async confirmPdfClose(tab: Tab): Promise<boolean> {
    while (this.deps.fileViewers.filled(tab.id)) {
      const choice = await this.askToSaveCopy(tab);
      if (choice !== 'saved') return choice === 'discard';
    }
    return true;
  }

  // A PDF tab with filled fields no copy holds: Save a Copy… (the tab closes once the copy is saved), Don't Save or Cancel;
  // Escape keeps the tab, as Cancel does.
  private async askToSaveCopy(tab: Tab): Promise<'saved' | 'discard' | 'cancel'> {
    const document = this.deps.documents.get(tab.documentId!);
    const choice = await this.deps.ask({
      severity: 'warning',
      message: this.deps.t('Do you want to save a copy of {0} with the filled fields?', visibleText(document?.name ?? '')),
      detail: this.deps.t('The original file never changes. The filled fields are lost if you don\'t save a copy.'),
      actions: [this.deps.t('Save a Copy…'), this.deps.t('Don\'t Save')],
      cancelLabel: this.deps.t('Cancel'),
      defaultAction: 0,
    });
    if (choice === undefined) return 'cancel';
    if (choice === 1) return 'discard';
    return (await this.deps.fileViewers.saveCopy(tab.id)) === 'saved' ? 'saved' : 'cancel';
  }

  // A document whose host is not connected: Don't Save or Cancel.
  private async askToDiscard(document: TextDocument, location: Location): Promise<'discard' | 'cancel'> {
    const authority = location.projectKey !== undefined ? authorityKeyOfProject(location.projectKey) : location.host!;
    const choice = await this.deps.ask({
      severity: 'warning',
      message: this.deps.t('{0} is not connected, so your changes to {1} cannot be saved.', visibleText(this.deps.hostName(authority)), visibleText(document.name)),
      detail: this.deps.t('Connect it first to save them. Otherwise your changes will be lost.'),
      actions: [this.deps.t('Don\'t Save')],
      cancelLabel: this.deps.t('Cancel'),
      defaultAction: 0,
    });
    return choice === 0 ? 'discard' : 'cancel';
  }

  // Every removal of a tab from this.tabs calls this, so a showDiff caller learns its tab is gone however it went.
  private tabsRemoved(): void {
    for (const [tabId, waiters] of this.closeWaiters) {
      if (this.tabs.some((tab) => tab.id === tabId)) continue;
      this.closeWaiters.delete(tabId);
      for (const settle of waiters) settle();
    }
  }

  private releaseDocument(documentId: string): void {
    const timer = this.logReloads.get(documentId);
    if (timer) clearTimeout(timer);
    this.logReloads.delete(documentId);
    const document = this.deps.documents.get(documentId);
    if (document?.kind === 'text' && document.searchEditor) this.deps.searchEditorClosed(documentId);
    this.deps.documents.release(documentId, true);
  }

  // The log's own watcher reloads it on every write; this tab re-reads it at most once per LOG_RELOAD_MS instead.
  private followLog(documentId: string): void {
    if (this.logReloads.has(documentId)) return;
    const tick = (): void => {
      void this.deps.documents.reloadLog(documentId).catch((err: unknown) => this.deps.log(`[editor] reloading the log failed: ${err instanceof Error ? err.message : String(err)}`));
      if (this.deps.documents.get(documentId)) this.logReloads.set(documentId, setTimeout(tick, LOG_RELOAD_MS));
    };
    this.logReloads.set(documentId, setTimeout(tick, LOG_RELOAD_MS));
  }

  // A save from the close and quit prompts formats first while format on save is on, as Ctrl+S does (D29).
  private formatsOnSave(documents: readonly TextDocument[]): string[] {
    return editorSettings(this.deps.settings).formatOnSave ? documents.map((document) => document.id) : [];
  }

  private async flush(format: readonly string[] = []): Promise<void> {
    const requestId = randomUUID();
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.flushes.delete(requestId);
        resolve();
      };
      const timer = setTimeout(() => {
        this.deps.log('[editor] the shell did not answer the flush; keeping the text main holds');
        done();
      }, FLUSH_TIMEOUT_MS + format.length * FORMAT_FLUSH_MS_PER_DOCUMENT);
      this.flushes.set(requestId, done);
      if (!this.deps.sendFlush(requestId, format)) done();
    });
  }

  private dirtyDocuments(): TextDocument[] {
    return this.deps.documents.all().filter((document): document is TextDocument => isDocumentDirty(document));
  }

  private noteRecent(documentId: string): void {
    const document = this.deps.documents.get(documentId);
    const file = document ? fileRefOf(document) : undefined;
    if (!file) return;
    this.recent = [file, ...this.recent.filter((entry) => entry.projectKey !== file.projectKey || entry.relativePath !== file.relativePath)].slice(0, MAX_RECENT_FILES);
  }

  private holds(documentId: string): boolean {
    return this.tabs.some((tab) => tab.documentId === documentId || tab.diff?.modifiedId === documentId);
  }

  private tab(tabId: string): Tab {
    const tab = this.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) throw new Error('Unknown tab');
    return tab;
  }

  // The document a tab's menu acts on: a diff's modified side.
  private actionDocument(tab: Tab): Document | undefined {
    return tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : tab.diff ? this.deps.documents.get(tab.diff.modifiedId) : undefined;
  }

  // The project key shellTab names the tab with, read without building it: shellTab asks HtmlPreviews, which knows a
  // preview tab only once a publish told it.
  private projectKeyOf(tab: Tab): string | undefined {
    if (tab.htmlPreview) return tab.htmlPreview.projectKey;
    if (tab.artifactGallery) return tab.artifactGallery.projectKey;
    if (tab.changes || tab.patch || tab.review || tab.timeline || tab.jobLog) return undefined;
    if (tab.diff) return 'place' in tab.diff.subject ? tab.diff.subject.place.projectKey : projectKeyOfDocument(this.deps.documents.get(tab.diff.subject.documentId));
    return projectKeyOfDocument(tab.documentId !== undefined ? this.deps.documents.get(tab.documentId) : undefined);
  }

  private fileFlaggedTab(tab: Tab): ShellEditorTab {
    const shell = this.shellTab(tab);
    if (NO_PATH_TAB_KINDS.has(shell.kind)) return shell;
    const location = tab.htmlPreview ? this.placeOfFile(tab.htmlPreview) : this.actionDocument(tab)?.location;
    if (!location) return shell;
    return {
      ...shell,
      ...(revealPathOf(location, this.deps.wslDistro) !== undefined ? { revealable: true as const } : {}),
      ...(shell.kind === 'code' && this.deps.designScreens.is(location) ? { designScreen: true as const } : {}),
    };
  }

  private shellTab(tab: Tab): ShellEditorTab {
    if (tab.htmlPreview) {
      return {
        id: tab.id,
        kind: 'htmlPreview',
        title: this.deps.t('Preview {0}', path.posix.basename(tab.htmlPreview.relativePath)),
        ...this.withBranch(placeFields(this.placeOfFile(tab.htmlPreview))),
        dirty: false,
        readOnly: true,
        conflict: false,
        htmlPreview: this.deps.htmlPreviews.state(tab.id),
      };
    }
    if (tab.artifactGallery) {
      const { projectKey } = tab.artifactGallery;
      const projectName = this.deps.projects().find((project) => project.key === projectKey)?.name ?? projectKey;
      const title = this.deps.t('Artifacts · {0}', projectName);
      const artifactGallery = { projectKey, projectName, authority: authorityKeyOfProject(projectKey) };
      return { id: tab.id, kind: 'artifactGallery', title, projectKey, displayPath: title, dirty: false, readOnly: true, conflict: false, artifactGallery };
    }
    if (tab.changes) {
      return { id: tab.id, kind: 'changes', title: tab.changes.title, displayPath: tab.changes.title, dirty: false, readOnly: true, conflict: false, changes: tab.changes.changes };
    }
    if (tab.patch) {
      const { left, right } = tab.patch;
      return { id: tab.id, kind: 'changes', title: `${left.name} ↔ ${right.name}`, displayPath: `${left.path} ↔ ${right.path}`, dirty: false, readOnly: true, conflict: false, patch: tab.patch };
    }
    if (tab.review) {
      return { id: tab.id, kind: 'review', title: tab.review.title, displayPath: tab.review.title, dirty: false, readOnly: true, conflict: false, review: tab.review };
    }
    if (tab.jobLog) {
      const { jobName, pipelineNumber, workflow } = tab.jobLog;
      const displayPath = pipelineNumber !== undefined ? `${jobName} #${pipelineNumber}` : workflow !== undefined ? `${workflow} / ${jobName}` : jobName;
      const addToChatRefusal = this.deps.addToChatRefusal(tab.jobLog.repoId);
      const noLog = this.deps.noJobLog(tab.id);
      const jobLog = { ...tab.jobLog, ...(addToChatRefusal !== undefined ? { addToChatRefusal } : {}), ...(noLog !== undefined ? { noLog } : {}) };
      return { id: tab.id, kind: 'jobLog', title: jobName, displayPath, dirty: false, readOnly: true, conflict: false, jobLog };
    }
    if (tab.timeline) {
      const { repoId, path: file, title } = tab.timeline;
      return { id: tab.id, kind: 'timeline', title, displayPath: file, dirty: false, readOnly: true, conflict: false, timeline: { repoId, path: file } };
    }
    if (tab.merge) {
      const document = this.deps.documents.get(tab.documentId!)!;
      const { title, ...merge } = tab.merge;
      return {
        id: tab.id,
        kind: 'merge',
        documentId: document.id,
        title,
        ...this.placeOf(document),
        dirty: isDocumentDirty(document),
        readOnly: document.kind !== 'text' || document.readOnlyReason !== undefined,
        conflict: document.kind === 'text' && document.conflict,
        merge: { ...merge, documentId: document.id },
      };
    }
    if (tab.diff) {
      const original = this.deps.documents.get(tab.diff.originalId);
      const modified = this.deps.documents.get(tab.diff.modifiedId);
      const { originalId, modifiedId, conflictCompare, subject, scmGit, scmRepoId } = tab.diff;
      const sides = { original: diffSide(original, false), modified: diffSide(modified, true) };
      const git = scmGit && scmRepoId !== undefined ? { git: { repoId: scmRepoId, ...scmGit } } : {};
      return {
        id: tab.id,
        kind: 'diff',
        diff: { originalId, modifiedId, ...(conflictCompare ? { conflictCompare } : {}), ...(sides.original.kind === 'text' && sides.modified.kind === 'text' ? {} : { sides }), ...git },
        title: tab.diff.title(this.subjectName(subject)),
        ...('place' in subject ? this.withBranch(placeFields(subject.place)) : this.placeOf(this.deps.documents.get(subject.documentId))),
        dirty: modified !== undefined && isDocumentDirty(modified),
        readOnly: modified?.kind !== 'text' || modified.readOnlyReason !== undefined,
        ...(modified?.kind === 'text' && modified.readOnlyReason !== undefined ? { readOnlyReason: modified.readOnlyReason } : {}),
        conflict: modified?.kind === 'text' && modified.conflict,
      };
    }
    const document = this.deps.documents.get(tab.documentId!)!;
    const readOnlyReason = document.kind === 'text' ? document.readOnlyReason : undefined;
    // a host's own settings file validates as its user file does
    const settingsScope = tab.kind === 'settings' && document.kind === 'text' ? document.settingsScope ?? (document.location?.outside === 'settings' ? 'user' : undefined) : undefined;
    const git = tab.kind === 'code' && document.location ? this.deps.gitOf(document.location) : undefined;
    return {
      id: tab.id,
      kind: tab.kind,
      documentId: document.id,
      title: tab.kind === 'settings' ? this.settingsTitle(document) : document.kind === 'text' && document.searchEditor ? this.searchEditorTitle(document) : document.name,
      ...this.placeOf(document),
      dirty: isDocumentDirty(document) || (tab.kind === 'pdf' && this.deps.fileViewers.filled(tab.id)),
      readOnly: document.kind !== 'text' || readOnlyReason !== undefined,
      ...(readOnlyReason !== undefined ? { readOnlyReason } : {}),
      conflict: document.kind === 'text' ? document.conflict : isViewerDocument(document) && document.disk === 'changed',
      ...(document.kind === 'text' && document.pendingUpload ? { pendingUpload: true as const } : {}),
      ...((document.kind === 'text' && document.orphaned) || (isViewerDocument(document) && document.disk === 'deleted') ? { deleted: true as const } : {}),
      ...(isViewerKind(tab.kind) ? { viewer: this.deps.fileViewers.state(tab.id) } : {}),
      ...(settingsScope !== undefined ? { settingsScope } : {}),
      ...(document.kind === 'text' && document.searchEditor ? { searchEditor: this.searchEditorOf(document) } : {}),
      ...(git ? { git } : {}),
    };
  }

  private shellDocuments(): Record<string, ShellEditorDocument> {
    const documents: Record<string, ShellEditorDocument> = {};
    for (const id of this.tabs.flatMap((tab) => (tab.diff ? [tab.diff.originalId, tab.diff.modifiedId] : tab.documentId !== undefined ? [tab.documentId] : []))) {
      const document = this.deps.documents.get(id);
      if (!document) continue;
      documents[id] = {
        name: document.name,
        ...(document.location ? { path: document.location.path } : {}),
        ...(document.kind === 'text' ? { languageId: document.languageId } : {}),
      };
    }
    return documents;
  }

  private searchEditorOf(document: TextDocument): NonNullable<ShellEditorTab['searchEditor']> {
    const state = document.searchEditor!;
    return { config: state.config, running: state.running, untitled: document.untitled, ...(state.message ? { message: state.message } : {}) };
  }

  // VS Code's SearchEditorInput.getName: "Search: <query>" cut to 12 characters while untitled, "Search: <file name>" once saved.
  private searchEditorTitle(document: TextDocument): string {
    if (!document.untitled) return this.deps.t('Search: {0}', path.basename(document.name, path.extname(document.name)));
    const query = document.searchEditor!.config.query.trim();
    if (query === '') return this.deps.t('Search');
    return this.deps.t('Search: {0}', query.length < 12 ? query : `${query.slice(0, 9)}...`);
  }

  private settingsTitle(document: Document): string {
    if (document.location?.outside === 'settings') return document.name;
    const scope = document.kind === 'text' ? document.settingsScope : undefined;
    return scope === 'local' ? 'settings.local.json' : 'settings.json';
  }

  private placeOf(document: Document | undefined): Pick<ShellEditorTab, 'projectKey' | 'worktreeBranch' | 'relativePath' | 'displayPath' | 'host'> {
    const location = document?.location;
    const projectKey = projectKeyOfDocument(document);
    const branch = projectKey !== undefined ? this.deps.worktreeBranch(projectKey) : undefined;
    return {
      ...(projectKey !== undefined ? { projectKey } : {}),
      ...(branch !== undefined ? { worktreeBranch: branch } : {}),
      ...(location?.relativePath !== undefined ? { relativePath: location.relativePath } : {}),
      ...(projectKey === undefined && location?.host !== undefined ? { host: location.host } : {}),
      displayPath: location?.path ?? document?.name ?? '',
    };
  }

  private withBranch(fields: Pick<ShellEditorTab, 'projectKey' | 'relativePath' | 'displayPath' | 'host'>): Pick<ShellEditorTab, 'projectKey' | 'worktreeBranch' | 'relativePath' | 'displayPath' | 'host'> {
    const branch = fields.projectKey !== undefined ? this.deps.worktreeBranch(fields.projectKey) : undefined;
    return branch !== undefined ? { ...fields, worktreeBranch: branch } : fields;
  }

  // A tab still waiting on its registry keeps its saved place, and stays the active one until another tab is activated.
  private persisted(): PersistedEditor {
    const order: Array<Tab | AwaitingRestore> = [...this.tabs];
    for (const entry of this.awaiting) order.splice(slotAfter(entry.after, order), 0, entry);
    const activeId = this.awaitingActive && this.activeId === this.awaitingActive.standIn ? this.awaitingActive.entryId : this.activeId;
    const tabs: PersistedTab[] = [];
    let active: number | null = null;
    for (const item of order) {
      // a backup no saved tab named comes back from the backups alone
      const entry = isAwaiting(item) ? item.persisted : this.persistedTab(item);
      if (!entry) continue;
      if (item.id === activeId) active = tabs.length;
      tabs.push(entry);
    }
    return { tabs, active, recent: this.recent, ...(this.order.length > 0 ? { order: [...this.order] } : {}) };
  }

  // A tab its owner reopens keeps what its owner saved; a dirty side's buffer comes back from its backup as its own tab too.
  private persistedTab(tab: Tab): PersistedTab | undefined {
    if (tab.saved) return tab.saved;
    if (tab.kind === 'htmlPreview') return { kind: 'htmlPreview', file: tab.htmlPreview! };
    if (isViewerKind(tab.kind)) {
      const document = tab.documentId === undefined ? undefined : this.deps.documents.get(tab.documentId);
      const file = document ? fileRefOf(document) : undefined;
      if (file) return { kind: tab.kind, file };
      const location = document?.location;
      if (location?.outside !== 'path') return undefined;
      return location.host !== undefined ? { kind: tab.kind, authority: location.host, path: location.path } : { kind: tab.kind, path: location.path };
    }
    if (tab.kind === 'artifactGallery') return { kind: 'artifactGallery', projectKey: tab.artifactGallery!.projectKey };
    if (tab.diff || tab.documentId === undefined) return undefined;
    const document = this.deps.documents.get(tab.documentId);
    if (!document) return undefined;
    const backupId = document.kind === 'text' && (isDocumentDirty(document) || document.pendingUpload) ? document.backupId : undefined;
    const withBackup = backupId !== undefined ? { backupId } : {};
    if (tab.kind === 'log') return document.location ? { kind: 'log', name: path.basename(document.location.path) } : undefined;
    if (tab.kind === 'untitled') return backupId !== undefined ? { kind: 'untitled', backupId } : undefined;
    if (tab.kind === 'searchEditor') {
      if (document.kind !== 'text' || !document.searchEditor) return undefined;
      const file = fileRefOf(document);
      if (file && !document.untitled) return { kind: 'searchEditor', file, ...withBackup };
      const projectKey = document.searchEditor.projectKey;
      return { kind: 'searchEditor', ...(projectKey !== undefined ? { projectKey } : {}), config: document.searchEditor.config, ...withBackup };
    }
    if (tab.kind === 'settings') return document.kind === 'text' && document.settingsScope !== undefined ? { kind: 'settings', scope: document.settingsScope, ...withBackup } : undefined;
    // an owner's tab without its saved form (a diff of a chat's text, an upload merge) names what only this run holds
    if (isOwnedKind(tab.kind)) return undefined;
    const file = fileRefOf(document);
    if (file) return { kind: tab.kind, file, ...withBackup };
    const location = document.location;
    // a host's path never comes back as one of this computer's, and its settings file is opened again only from its host tab
    if (location?.outside !== 'path') return undefined;
    return location.host !== undefined ? { kind: tab.kind, authority: location.host, path: location.path } : { kind: tab.kind, path: location.path, ...withBackup };
  }

  private persist(): void {
    this.syncOrder();
    this.deps.persist(this.persisted());
  }

  private stateChanged(persist = true): void {
    this.persistScheduled ||= persist;
    if (this.stateScheduled) return;
    this.stateScheduled = true;
    setImmediate(() => {
      this.stateScheduled = false;
      if (this.disposed) return;
      // the order keys once per publish: the sync, the shown order and the layout write all read them
      const pageTabs = this.browserTabs();
      const terminalTabs = this.terminalTabs();
      const keys = this.order.length > 0 ? this.orderKeys(pageTabs.map((tab) => tab.id), terminalTabs.map((tab) => tab.id)) : undefined;
      if (this.syncOrder(keys)) this.persistScheduled = true;
      const state = this.stateOf(pageTabs, terminalTabs, keys);
      this.deps.sendState(state);
      // a switch whose layout decided the pane makes its list the new baseline
      const decidedSwitch = this.selectedChat.layoutDecided && this.selectedChat.chatPanelId !== this.publishedChat;
      if (this.publishedTabs && state.tabs.length === 0 && !decidedSwitch) this.deps.hidePane();
      this.publishedTabs = state.tabs.length > 0;
      this.publishedChat = this.selectedChat.chatPanelId;
      if (!this.persistScheduled) return;
      this.persistScheduled = false;
      this.deps.persist(this.persisted());
    });
  }

  private contextChanged(): void {
    const context = this.activeContext();
    for (const listener of [...this.contextListeners]) listener(context);
  }
}
