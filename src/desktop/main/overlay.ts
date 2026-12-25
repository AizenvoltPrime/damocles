import { randomBytes, randomUUID } from 'node:crypto';
import { WebContentsView, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { MAX_CREDENTIAL_HOST_CHARS } from '../../shared/git-credential';
import { FORGE_GIT_OPERATIONS, type ChooseAccountAnswer, type ChooseAccountRows, type RepoAccountOption } from '../../shared/forge/bindings';
import type { ForgeChooseAccountDialog } from '../preload/forge-channels';
import type { ForkState, PublishState } from '../../shared/forge/publish';
import type { ProtectedPushState } from '../../shared/forge/protected-push';
import { HOST_THEME_STYLE_ID, HOST_TRUSTED_STYLE_ID } from '../../shared/host-theme';
import { isHostColor } from '../../shared/host-colors';
import { isTagColor, type TagColor } from '../../shared/tag-colors';
import type { HostUpdate } from '../../shared/host-update';
import { checkProjectLook } from '../../shared/themes/project-looks';
import {
  MAX_OVERLAY_COORDINATE,
  MAX_COMMAND_ID_LENGTH,
  MAX_CONFIRM_DETAIL_LINES,
  MAX_CONFIRM_OPTION_LINES,
  MAX_CONNECT_QUERY_LENGTH,
  MAX_OVERLAY_ID_LENGTH,
  MAX_OVERLAY_ITEMS,
  MAX_MENU_ITEMS,
  MAX_OVERLAY_LABEL_LENGTH,
  MAX_OVERLAY_TAGS,
  MAX_MESSAGE_ACTIONS,
  MAX_MESSAGE_PREVIEW_LINES,
  MAX_MESSAGE_ADDRESS_LENGTH,
  MAX_OVERLAY_TEXT_LENGTH,
  MAX_RASTER_PNG_BYTES,
  MAX_REF_PICKER_REFS,
  MAX_SSH_ALIAS_LENGTH,
  MAX_SSH_CONFIG_ALIASES,
  OVERLAY_ACK_TIMEOUT_MS,
  OVERLAY_CHANNELS,
  OVERLAY_REQUEST_PUSHES,
  OVERLAY_CLIPBOARD_ACTIONS,
  OVERLAY_ICONS,
  OVERLAY_QUICK_PICK_ICONS,
  fitsQuickPick,
  type OverlayQuickPickIcon,
  type OverlayQuickPickItem,
  type ConfirmOption,
  type MessageCheckbox,
  type OverlayAnswer,
  type OverlayClipboardAction,
  type OverlayIcon,
  type OverlayMenuItem,
  type OverlayPoint,
  type OverlayRasterRequest,
  type OverlayRect,
  type OverlayRefChoice,
  type OverlayRefPickerRef,
  type RasterArt,
  type OverlayRequest,
  type OverlayState,
  type PopupAnswer,
  type InputBrowseResult,
  type InputRequest,
  parseInputAnswer,
  parseInputRequest,
  parseValueSelection,
  MAX_WORKTREE_COMMIT_MESSAGE_CHARS,
  CONNECT_STEPS,
  SSH_FAILURE_CODES,
  type ConnectFailure,
  type ConnectStep,
  type ConnectStepEvent,
  type HostCardInfo,
  type WslDistroInfo,
  type HostDevice,
  type HostNotice,
  type RemotePick,
  type SshPrompt,
  MAX_HOST_NAME_LENGTH,
  MAX_REMOTE_PATH_LENGTH,
  HOST_SWITCH_KEYS,
  MAX_HELD_MEMORY_QUEUES,
  MAX_HELD_MEMORY_QUEUE_ID_LENGTH,
  type HeldMemoryQueue,
  type RemoteHostEntry,
  type RemoteHostFacts,
  type RemoteHostSettings,
  MAX_WORKTREE_DIALOG_ITEMS,
  MAX_WORKTREE_DIALOG_CHATS,
  CLOSE_REMOTE_STATUSES,
  GIT_CONSENT_FORGE_REASONS,
  isAlwaysForgeAccount,
  MAX_CONSENT_REPO_PATH_CHARS,
  GIT_CREDENTIAL_CONSENT_CHOICES,
  type GitCredentialConsent,
  type GitCredentialConsentChoice,
  MAX_DEVICE_NAME_LENGTH,
  MAX_HOST_DEVICES,
  MAX_CLOSE_KEY_PROVIDERS,
  type CloseRemoteChoice,
  type CloseRemoteRow,
  type QuitPdfRow,
  type WorktreeDialog,
  type WorktreeDialogAnswer,
  type WorktreeDialogRequest,
  type WorktreeFile,
  DEVCONTAINER_TRUST_FIELDS,
  MAX_BUILD_LOG_LINE_CHARS,
  MAX_BUILD_LOG_LINES,
  MAX_DEVCONTAINER_TRUST_TEXT,
  MAX_DEVCONTAINER_TRUST_VALUES,
  type BuildLog,
  type ContainerHostInfo,
  type DevcontainerTrustEntry,
  type DevcontainerTrustField,
  type DevcontainerTrustRequest,
  type DevcontainerTrustValue,
  type ClientCertificateRow,
  type ArtifactHistoryView,
  type DesignExportStart,
  type DesignExportState,
  isArtifactTabId,
  MAX_COMMIT_FLYOUT_PATH_BYTES,
  MAX_COMMIT_FLYOUT_REFS,
  type CommitFlyoutAnchor,
  type CommitFlyoutCloseReason,
  type CommitFlyoutDetails,
  type CommitFlyoutMove,
  type CommitFlyoutRequest,
  type CommitFlyoutTarget,
  type CommitFlyoutView,
} from '../preload/overlay-channels';
import type { ArtifactPruneResult, ArtifactRestoreResult } from '../../shared/types/artifacts';
import { parseArtifactExportAnswer, parseBundleImportAnswer, parseDesignExportStart } from './artifacts/bundle-overlays';
import { isWslDistroName } from './remote/wsl/distro-name';
import { CONTAINER_KEY } from './remote/containers/container-key';
import { isContainerEngine } from '../daemon/container-values';
import { isFullRefName, MAX_COMMIT_MESSAGE_CHARS, MAX_SCM_COMMIT_FILES, MAX_SCM_HISTORY_REFS, MAX_SCM_REF_LENGTH, type ScmCommitDetails, type ScmCommitFileChange, type ScmHistoryCommit, type ScmHistoryRef } from '../preload/scm-channels';
import { isObjectName } from '../../shared/git-object-name';
import { CI_STATES, type CiState } from '../../shared/forge/ci';
import { MAX_AUTHOR_EMAIL_CHARS, MAX_AUTHOR_NAME_CHARS, type ContainingChange } from '../../shared/forge/history';
import { MAX_REFERENCE_NUMBER } from '../../shared/forge/references';
import { MAX_INPUT_VALUE_LENGTH } from '../../shared/input-validation';
import type { PanelTheme } from '../preload/panel-channels';
import { TERMINAL_COLORS, TERMINAL_CUSTOM_ICONS, TERMINAL_ICONS, type TerminalColor, type TerminalGlyph } from '../preload/terminal-channels';
import { isTerminalId } from '../pty-host/protocol';
import { DEFAULT_GRID_LAYOUT, GRID_PANES, GRID_SLOTS, isStarGroupId, MAX_EDITOR_LINE, MAX_STAR_GROUP_NAME_CHARS, MAX_TAG_LENGTH, PROJECT_CONNECTIONS, type GridPane, type GridSlot, type ProjectConnection, type ShellLocale, type ShellPlatform } from '../preload/shell-channels';
import { isRelativeFilePath } from '../../shared/relative-path';
import { isWorktreeId } from '../../shared/worktree-id';
import { boundedVisible, headOfShown, visibleLines, visibleText } from '../../shared/visible-text';
import { PERMANENT_FAILURE_CODES, type HostLatency, type HostReconnect, type HostRemoved, type PermanentFailureCode } from '../../shared/host-connection';
import { PERMISSION_MODES, type PermissionMode } from '../../shared/types/settings';
import { PROVIDER_ID_PATTERN } from '../../shared/types/messages';
import { validPng } from './notification-art';
import { APP_ORIGIN, OVERLAY_PAGE_URL } from './protocol';
import { loadAppPage, loggableUrl, mainFrameLoadFailed, registerLocalFontsContents } from './security';
import { tickDeadline } from './tick-deadline';
import { isPanelSender } from './views';
import { parseGridLayout } from './window-layout-store';

// panel: the Graph's commit card alone is open, and the view covers only the card's rect (docs/invariants.md "Desktop host")
export type OverlayMode = 'hidden' | 'full' | 'panel';

type CommitFlyoutOpen = OpenRequest & { request: Extract<OverlayRequest, { kind: 'commitFlyout' }> };

export interface OverlayHostDeps {
  readonly window: BrowserWindow;
  readonly preloadPath: string;
  readonly state: () => OverlayState;
  // moves keyboard focus out of the overlay when no popup names where it returns
  readonly focusOutside: () => void;
  // a popup opened while the window is unfocused; focusing a view activates its window on macOS and Linux, so the caller
  // draws attention and calls focus() once the window activates
  readonly awaitActivation: () => void;
  // the last open popup closed: what awaitActivation started ends here, before focus returns, since focusing a view can
  // activate the window
  readonly popupsClosed: () => void;
  // the overlay started or stopped covering the window
  readonly modeChanged: () => void;
  // rasterize can draw again: the page (re)loaded, or answered after a deadline for the first time since it loaded
  readonly canRasterize: () => void;
  readonly log: (line: string) => void;
}

// A rasterize request the overlay has not answered by then resolves undefined, and its caller falls back.
export const RASTER_TIMEOUT_MS = 2000;
// Requests waiting on the overlay at once; a further one resolves undefined at once.
const MAX_PENDING_RASTERS = 16;
// An overlay page that kills its renderer on every load is left dead rather than reloaded in a loop.
const MAX_CRASHES_IN_WINDOW = 3;
const CRASH_WINDOW_MS = 60_000;
const TRANSPARENT = '#00000000';

// Electron 44 emits did-stop-loading for a renderer that died mid-navigation before render-process-gone, while isCrashed()
// is still false; its process id already reads 0.
function rendererAlive(contents: WebContents): boolean {
  return !contents.isCrashed() && contents.getOSProcessId() !== 0;
}

const ICONS: ReadonlySet<string> = new Set(OVERLAY_ICONS);
const GLYPHS: ReadonlySet<string> = new Set([...TERMINAL_ICONS, ...TERMINAL_CUSTOM_ICONS]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isNonEmptyText(value: unknown, max: number): value is string {
  return isText(value, max) && value.length > 0;
}

// Text a menu only shows (its label, caption and item labels): past MAX_OVERLAY_LABEL_LENGTH it keeps its tail behind '…', so
// a path keeps its file name. Undefined unless a string.
function shownLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length <= MAX_OVERLAY_LABEL_LENGTH) return value;
  return `…${value.slice(value.length - MAX_OVERLAY_LABEL_LENGTH + 1).replace(/^[\uDC00-\uDFFF]/, '')}`;
}

// A confirmation's title or option line, which embeds artifact and chat titles: past MAX_OVERLAY_LABEL_LENGTH it keeps its
// head before '…', cut never inside a surrogate pair or a visibleText escape. Undefined unless a string.
function headLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length <= MAX_OVERLAY_LABEL_LENGTH ? value : `${boundedVisible(value, MAX_OVERLAY_LABEL_LENGTH - 1)}…`;
}

function isCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_OVERLAY_COORDINATE;
}

export function parseRect(raw: unknown): OverlayRect | undefined {
  if (!isRecord(raw)) return undefined;
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((key) => field(raw, key));
  if (!isCoordinate(x) || !isCoordinate(y) || !isCoordinate(width) || !isCoordinate(height)) return undefined;
  return { x, y, width, height };
}

function optionalFlag(raw: Record<string, unknown>, key: string): { ok: boolean; value?: boolean } {
  const value = field(raw, key);
  if (value === undefined) return { ok: true };
  return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
}

// a forge avatar key: SHA-256 hex (core/forge/avatars.ts avatarKey)
const isAvatarKey = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function parseMenuAvatar(raw: unknown): { login: string; key?: string } | undefined {
  if (!isRecord(raw)) return undefined;
  const login = field(raw, 'login');
  const key = field(raw, 'key');
  if (!Object.keys(raw).every((name) => name === 'login' || name === 'key') || !isNonEmptyText(login, MAX_OVERLAY_LABEL_LENGTH) || (key !== undefined && !isAvatarKey(key))) return undefined;
  return { login: visibleText(login), ...(key !== undefined ? { key } : {}) };
}

function parseMenuItem(raw: unknown): OverlayMenuItem | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  if (kind === 'separator') return { kind: 'separator' };
  if (kind !== 'item') return undefined;
  const id = field(raw, 'id');
  const label = shownLabel(field(raw, 'label'));
  const icon = field(raw, 'icon');
  const glyph = field(raw, 'glyph');
  const color = field(raw, 'color');
  const avatar = field(raw, 'avatar') === undefined ? undefined : parseMenuAvatar(field(raw, 'avatar'));
  const dot = field(raw, 'dot');
  const shortcut = field(raw, 'shortcut');
  const clipboard = field(raw, 'clipboard');
  const hint = field(raw, 'hint') === undefined ? undefined : shownLabel(field(raw, 'hint'));
  if (!isNonEmptyText(id, MAX_OVERLAY_ID_LENGTH) || !label) return undefined;
  if (field(raw, 'hint') !== undefined && !hint) return undefined;
  if (clipboard !== undefined && !OVERLAY_CLIPBOARD_ACTIONS.includes(clipboard as OverlayClipboardAction)) return undefined;
  if (icon !== undefined && !(typeof icon === 'string' && ICONS.has(icon))) return undefined;
  if (glyph !== undefined && !(typeof glyph === 'string' && GLYPHS.has(glyph))) return undefined;
  if (color !== undefined && !(TERMINAL_COLORS as readonly unknown[]).includes(color)) return undefined;
  if (field(raw, 'avatar') !== undefined && !avatar) return undefined;
  if (dot !== undefined && !isTagColor(dot)) return undefined;
  if (shortcut !== undefined && !isText(shortcut, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  const disabledReason = field(raw, 'disabledReason');
  const danger = optionalFlag(raw, 'danger');
  const disabled = optionalFlag(raw, 'disabled');
  const checked = optionalFlag(raw, 'checked');
  const radio = optionalFlag(raw, 'radio');
  if (!danger.ok || !disabled.ok || !checked.ok || !radio.ok) return undefined;
  if (radio.value !== undefined && checked.value === undefined) return undefined;
  if (disabledReason !== undefined && (disabled.value !== true || !isNonEmptyText(disabledReason, MAX_OVERLAY_LABEL_LENGTH))) return undefined;
  return {
    kind: 'item',
    id,
    label,
    ...(clipboard !== undefined ? { clipboard: clipboard as OverlayClipboardAction } : {}),
    ...(icon !== undefined ? { icon: icon as OverlayIcon } : {}),
    ...(glyph !== undefined ? { glyph: glyph as TerminalGlyph } : {}),
    ...(color !== undefined ? { color: color as TerminalColor } : {}),
    ...(avatar !== undefined ? { avatar } : {}),
    ...(dot !== undefined ? { dot } : {}),
    ...(shortcut !== undefined ? { shortcut } : {}),
    ...(hint !== undefined ? { hint } : {}),
    ...(danger.value !== undefined ? { danger: danger.value } : {}),
    ...(disabled.value !== undefined ? { disabled: disabled.value } : {}),
    ...(disabledReason !== undefined ? { disabledReason } : {}),
    ...(checked.value !== undefined ? { checked: checked.value } : {}),
    ...(radio.value !== undefined ? { radio: radio.value } : {}),
  };
}

// A menu's items with one level of submenus. Every item at both levels counts against MAX_MENU_ITEMS before a nested
// list is walked, ids are unique across levels, and a submenu holds no clipboard item, which askShellMenu checks only at
// the top level.
function parseMenuItems(rawItems: unknown): OverlayMenuItem[] | undefined {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_OVERLAY_ITEMS) return undefined;
  let total = rawItems.length;
  const ids = new Set<string>();
  const clipboardActions = new Set<OverlayClipboardAction>();
  const claim = (id: string): boolean => {
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  };
  const parseLevel = (list: readonly unknown[], nested: boolean): OverlayMenuItem[] | undefined => {
    const items: OverlayMenuItem[] = [];
    for (const rawItem of list) {
      if (isRecord(rawItem) && field(rawItem, 'kind') === 'submenu') {
        if (nested) return undefined;
        const id = field(rawItem, 'id');
        const label = shownLabel(field(rawItem, 'label'));
        const icon = field(rawItem, 'icon');
        const children = field(rawItem, 'items');
        const hint = field(rawItem, 'hint') === undefined ? undefined : shownLabel(field(rawItem, 'hint'));
        if (!isNonEmptyText(id, MAX_OVERLAY_ID_LENGTH) || !label || !claim(id)) return undefined;
        if (field(rawItem, 'hint') !== undefined && !hint) return undefined;
        if (icon !== undefined && !(typeof icon === 'string' && ICONS.has(icon))) return undefined;
        if (!Array.isArray(children) || children.length === 0) return undefined;
        total += children.length;
        if (children.length > MAX_OVERLAY_ITEMS || total > MAX_MENU_ITEMS) return undefined;
        const parsed = parseLevel(children as unknown[], true);
        if (!parsed) return undefined;
        items.push({ kind: 'submenu', id, label, ...(icon !== undefined ? { icon: icon as OverlayIcon } : {}), ...(hint !== undefined ? { hint } : {}), items: parsed });
        continue;
      }
      const item = parseMenuItem(rawItem);
      if (!item) return undefined;
      if (item.kind === 'item') {
        if (!claim(item.id)) return undefined;
        if (item.clipboard !== undefined) {
          if (nested || clipboardActions.has(item.clipboard)) return undefined;
          clipboardActions.add(item.clipboard);
        }
      }
      items.push(item);
    }
    return items;
  };
  return parseLevel(rawItems as unknown[], false);
}

/** The enabled leaf item of a menu with this id, at either level; a submenu's own id is no answer. */
function enabledMenuLeaf(items: readonly OverlayMenuItem[], id: unknown): boolean {
  return items.some((item) => (item.kind === 'submenu' ? enabledMenuLeaf(item.items, id) : item.kind === 'item' && item.id === id && item.disabled !== true));
}

function parseMenu(raw: Record<string, unknown>): OverlayRequest | undefined {
  const label = shownLabel(field(raw, 'label'));
  const anchor = parseRect(field(raw, 'anchor'));
  const filterPlaceholder = field(raw, 'filterPlaceholder');
  const rawCaption = field(raw, 'caption');
  const caption = shownLabel(rawCaption);
  if (!label) return undefined;
  if (rawCaption !== undefined && caption === undefined) return undefined;
  if (filterPlaceholder !== undefined && !isText(filterPlaceholder, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  const items = anchor ? parseMenuItems(field(raw, 'items')) : undefined;
  if (!anchor || !items) return undefined;
  return {
    kind: 'menu',
    label,
    anchor,
    items,
    ...(filterPlaceholder !== undefined ? { filterPlaceholder } : {}),
    ...(caption !== undefined ? { caption } : {}),
  };
}

function parseConfirm(raw: Record<string, unknown>): OverlayRequest | undefined {
  const title = headLabel(field(raw, 'title'));
  const message = field(raw, 'message');
  const warning = field(raw, 'warning');
  const detail = field(raw, 'detail');
  const confirmLabel = field(raw, 'confirmLabel');
  const cancelLabel = field(raw, 'cancelLabel');
  const danger = field(raw, 'danger');
  const acceptIcon = field(raw, 'acceptIcon');
  if (!isNonEmptyText(title, MAX_OVERLAY_LABEL_LENGTH) || !isText(message, MAX_OVERLAY_TEXT_LENGTH)) return undefined;
  if (!isNonEmptyText(confirmLabel, MAX_OVERLAY_LABEL_LENGTH) || !isNonEmptyText(cancelLabel, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  if (typeof danger !== 'boolean') return undefined;
  if (acceptIcon !== undefined && acceptIcon !== 'unstar') return undefined;
  let parsedWarning: { text: string; running: boolean } | undefined;
  if (warning !== undefined) {
    if (!isRecord(warning)) return undefined;
    const text = field(warning, 'text');
    const running = field(warning, 'running');
    if (!isNonEmptyText(text, MAX_OVERLAY_TEXT_LENGTH) || typeof running !== 'boolean') return undefined;
    parsedWarning = { text, running };
  }
  const parsedDetail = detail === undefined ? undefined : parseConfirmDetail(detail);
  if (detail !== undefined && !parsedDetail) return undefined;
  const option = field(raw, 'option');
  const parsedOption = option === undefined ? undefined : parseConfirmOption(option);
  if (option !== undefined && !parsedOption) return undefined;
  return {
    kind: 'confirm',
    title,
    message,
    ...(parsedWarning ? { warning: parsedWarning } : {}),
    ...(parsedDetail ? { detail: parsedDetail } : {}),
    confirmLabel,
    cancelLabel,
    danger,
    ...(acceptIcon !== undefined ? { acceptIcon } : {}),
    ...(parsedOption ? { option: parsedOption } : {}),
  };
}

// A label with either its text or at most MAX_CONFIRM_DETAIL_LINES lines, each cut to MAX_OVERLAY_LABEL_LENGTH.
function parseConfirmDetail(raw: unknown): Extract<OverlayRequest, { kind: 'confirm' }>['detail'] {
  if (!isRecord(raw)) return undefined;
  const label = field(raw, 'label');
  const text = field(raw, 'text');
  const lines = field(raw, 'lines');
  if (!isText(label, MAX_OVERLAY_LABEL_LENGTH) || (text === undefined) === (lines === undefined)) return undefined;
  if (text !== undefined) return isText(text, MAX_OVERLAY_TEXT_LENGTH) ? { label, text } : undefined;
  if (!Array.isArray(lines) || lines.length > MAX_CONFIRM_DETAIL_LINES) return undefined;
  const shown = Array.from(lines as unknown[], headLabel);
  return shown.every((line): line is string => line !== undefined) ? { label, lines: shown } : undefined;
}

function parseConfirmOption(raw: unknown): ConfirmOption | undefined {
  if (!isRecord(raw)) return undefined;
  const label = field(raw, 'label');
  const checkedConfirmLabel = field(raw, 'checkedConfirmLabel');
  const lines = field(raw, 'lines');
  const uncheckedNote = field(raw, 'uncheckedNote');
  if (!isNonEmptyText(label, MAX_OVERLAY_LABEL_LENGTH) || !isNonEmptyText(checkedConfirmLabel, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  if (!isText(uncheckedNote, MAX_OVERLAY_TEXT_LENGTH)) return undefined;
  if (!Array.isArray(lines) || lines.length > MAX_CONFIRM_OPTION_LINES) return undefined;
  const shownLines = (lines as unknown[]).map(headLabel);
  if (!shownLines.every((line): line is string => line !== undefined)) return undefined;
  return { label, checkedConfirmLabel, lines: shownLines, uncheckedNote };
}

function isTag(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_TAG_LENGTH;
}

function parseTagPicker(raw: Record<string, unknown>): OverlayRequest | undefined {
  const anchor = parseRect(field(raw, 'anchor'));
  const current = field(raw, 'current');
  const tags = field(raw, 'tags');
  const placeholder = field(raw, 'placeholder');
  if (!anchor || !isText(placeholder, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  if (current !== undefined && !isTag(current)) return undefined;
  if (!Array.isArray(tags) || tags.length > MAX_OVERLAY_TAGS || !(tags as unknown[]).every(isTag)) return undefined;
  const colors = parseTagPickerColors(field(raw, 'colors'), new Set([...(tags as string[]), ...(current !== undefined ? [current] : [])]));
  const colorsFull = field(raw, 'colorsFull');
  if (colors === null || (colorsFull !== undefined && colorsFull !== true)) return undefined;
  return { kind: 'tagPicker', anchor, ...(current !== undefined ? { current } : {}), tags: [...(tags as string[])], placeholder, ...(colors ? { colors } : {}), ...(colorsFull ? { colorsFull } : {}) };
}

// Colors only of the tags the picker names; null when malformed.
function parseTagPickerColors(raw: unknown, named: ReadonlySet<string>): Record<string, TagColor> | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > named.size || !entries.every(([tag, color]) => named.has(tag) && isTagColor(color))) return null;
  return Object.fromEntries(entries) as Record<string, TagColor>;
}

const REF_PICKER_PREFIXES = ['refs/heads/', 'refs/remotes/', 'refs/tags/'] as const;

// A ref choice naming only refs in `offered`: 'auto', 'all', or 1 to MAX_SCM_HISTORY_REFS distinct full refnames.
function parseRefChoice(raw: unknown, offered: ReadonlySet<string>): OverlayRefChoice | undefined {
  if (raw === 'auto' || raw === 'all') return raw;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SCM_HISTORY_REFS) return undefined;
  // Array.from reads a structured clone's holes as undefined, which every would pass over
  const refs = Array.from(raw as unknown[]);
  if (!refs.every((ref): ref is string => typeof ref === 'string' && offered.has(ref)) || new Set(refs).size !== refs.length) return undefined;
  return refs;
}

function parseRefPicker(raw: Record<string, unknown>): OverlayRequest | undefined {
  if (Object.keys(raw).length !== 6) return undefined;
  const anchor = parseRect(field(raw, 'anchor'));
  const list = field(raw, 'refs');
  const failed = field(raw, 'failed');
  const omitted = field(raw, 'omitted');
  if (!anchor || !Array.isArray(list) || list.length > MAX_REF_PICKER_REFS || typeof failed !== 'boolean') return undefined;
  if (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted < 0) return undefined;
  const refs: OverlayRefPickerRef[] = [];
  for (const entry of list as unknown[]) {
    if (!isRecord(entry) || Object.keys(entry).length !== 2) return undefined;
    const id = field(entry, 'id');
    const name = field(entry, 'name');
    if (!isFullRefName(id, REF_PICKER_PREFIXES) || !isNonEmptyText(name, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
    refs.push({ id, name });
  }
  const offered = new Set(refs.map((ref) => ref.id));
  if (offered.size !== refs.length) return undefined;
  const selected = parseRefChoice(field(raw, 'selected'), offered);
  return selected === undefined ? undefined : { kind: 'refPicker', anchor, refs, selected, failed, omitted };
}

function parseNotifications(raw: Record<string, unknown>): OverlayRequest | undefined {
  const anchor = parseRect(field(raw, 'anchor'));
  return anchor ? { kind: 'notifications', anchor } : undefined;
}

function parsePoint(raw: unknown): OverlayPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const x = field(raw, 'x');
  const y = field(raw, 'y');
  return isCoordinate(x) && isCoordinate(y) ? { x, y } : undefined;
}

function parseDropZones(raw: Record<string, unknown>): OverlayRequest | undefined {
  const pane = field(raw, 'pane');
  const slots = parseGridLayout({ ...DEFAULT_GRID_LAYOUT, slots: field(raw, 'slots') })?.slots;
  const grid = parseRect(field(raw, 'grid'));
  const pointer = parsePoint(field(raw, 'pointer'));
  if (!(GRID_PANES as readonly unknown[]).includes(pane) || !slots || !grid || !pointer) return undefined;
  return { kind: 'dropZones', pane: pane as GridPane, slots, grid, pointer };
}

/** A clean copy of a popup request from a renderer, or undefined when any field is malformed or out of bounds; only main opens settings and asks messages. */
export function parseOverlayRequest(raw: unknown): OverlayRequest | undefined {
  if (!isRecord(raw)) return undefined;
  switch (field(raw, 'kind')) {
    case 'menu': return parseMenu(raw);
    case 'confirm': return parseConfirm(raw);
    case 'tagPicker': return parseTagPicker(raw);
    case 'refPicker': return parseRefPicker(raw);
    case 'notifications': return parseNotifications(raw);
    case 'dropZones': return parseDropZones(raw);
    case 'newChatMenu': return parseNewChatMenu(raw);
    case 'artifactHistory': return parseArtifactHistory(raw);
    case 'starGroupEditor': return parseStarGroupEditor(raw);
    default: return undefined;
  }
}

const isStarGroupName = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_STAR_GROUP_NAME_CHARS;

function parseStarGroupEditor(raw: Record<string, unknown>): OverlayRequest | undefined {
  if (Object.keys(raw).length !== 5) return undefined;
  const anchor = parseRect(field(raw, 'anchor'));
  const groupId = field(raw, 'groupId');
  const name = field(raw, 'name');
  const color = field(raw, 'color');
  if (!anchor || !isStarGroupId(groupId) || !isStarGroupName(name) || !isTagColor(color)) return undefined;
  return { kind: 'starGroupEditor', anchor, groupId, name, color };
}

function parseArtifactHistory(raw: Record<string, unknown>): OverlayRequest | undefined {
  if (Object.keys(raw).length !== 3) return undefined;
  const tabId = field(raw, 'tabId');
  const anchor = parseRect(field(raw, 'anchor'));
  return anchor && isArtifactTabId(tabId) ? { kind: 'artifactHistory', tabId, anchor } : undefined;
}

function parseNewChatMenu(raw: Record<string, unknown>): OverlayRequest | undefined {
  if (Object.keys(raw).length !== 5) return undefined;
  const anchor = parseRect(field(raw, 'anchor'));
  const projectKey = field(raw, 'projectKey');
  const projectName = field(raw, 'projectName');
  const shortcut = field(raw, 'shortcut');
  if (!anchor || !isNonEmptyText(projectKey, MAX_OVERLAY_ID_LENGTH) || !isNonEmptyText(projectName, MAX_OVERLAY_LABEL_LENGTH) || !isText(shortcut, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  return { kind: 'newChatMenu', anchor, projectKey, projectName, shortcut };
}

const HISTORY_REF_KINDS: ReadonlySet<unknown> = new Set(['head', 'branch', 'remote', 'tag', 'base']);
const COMMIT_FILE_STATUSES: ReadonlySet<unknown> = new Set(['A', 'M', 'D', 'R', 'C', 'T']);
const CI_STATE_NAMES: ReadonlySet<unknown> = new Set(CI_STATES);
const HISTORY_REF_PREFIXES = ['refs/heads/', 'refs/remotes/', 'refs/tags/'] as const;
// A commit's parents; an octopus merge has more than two.
const MAX_COMMIT_PARENTS = 100;
// Rounding of the shell's fractional CSS px between a rect and the viewport it lies in.
export const RECT_SLACK = 1;

const isHashOf = (value: unknown): value is string => typeof value === 'string' && isObjectName(value);
const sameCard = (a: CommitFlyoutTarget, b: CommitFlyoutTarget): boolean => a.repoId === b.repoId && a.hash === b.hash;
// A text the card shows, cut to `max` once visible: history's %s and %aN reach the shell unbounded.
const cardText = (value: unknown, max: number): string | undefined => (typeof value === 'string' ? boundedVisible(value, max) : undefined);
// A path stays as git wrote it, since an action names the file by it; the page shows it through visibleText.
const isCardPath = (value: unknown): value is string => isNonEmptyText(value, MAX_REMOTE_PATH_LENGTH) && !value.includes('\0');

export const insideViewport = (rect: OverlayRect, viewport: { readonly width: number; readonly height: number }): boolean =>
  rect.x + rect.width <= viewport.width + RECT_SLACK && rect.y + rect.height <= viewport.height + RECT_SLACK;

function parseCommitFlyoutAnchor(raw: unknown): CommitFlyoutAnchor | undefined {
  if (!isRecord(raw)) return undefined;
  const rawViewport = field(raw, 'viewport');
  const width = isRecord(rawViewport) ? field(rawViewport, 'width') : undefined;
  const height = isRecord(rawViewport) ? field(rawViewport, 'height') : undefined;
  const top = field(raw, 'top');
  const [sidebar, row, dock] = ['sidebar', 'row', 'dock'].map((key) => parseRect(field(raw, key)));
  if (!isCoordinate(width) || !isCoordinate(height) || !isCoordinate(top) || top > height || !sidebar || !row || !dock) return undefined;
  const viewport = { width, height };
  return [sidebar, row, dock].every((rect) => insideViewport(rect, viewport)) ? { sidebar, row, dock, top, viewport } : undefined;
}

// The author, email and date a history commit and its details share.
function parseAuthorship(raw: Record<string, unknown>): { author: string; email: string; authorDate: number; parents: string[] } | undefined {
  const author = cardText(field(raw, 'author'), MAX_AUTHOR_NAME_CHARS);
  const email = cardText(field(raw, 'email'), MAX_AUTHOR_EMAIL_CHARS);
  const authorDate = field(raw, 'authorDate');
  const parents = field(raw, 'parents');
  if (author === undefined || email === undefined || !isTime(authorDate)) return undefined;
  if (!Array.isArray(parents) || parents.length > MAX_COMMIT_PARENTS || !(parents as unknown[]).every(isHashOf)) return undefined;
  return { author, email, authorDate, parents: [...(parents as string[])] };
}

function parseHistoryRef(raw: unknown): ScmHistoryRef | undefined {
  if (!isRecord(raw)) return undefined;
  const id = field(raw, 'id');
  const name = cardText(field(raw, 'name'), MAX_OVERLAY_LABEL_LENGTH);
  const kind = field(raw, 'kind');
  const current = field(raw, 'current');
  if ((id !== 'HEAD' && !isFullRefName(id, HISTORY_REF_PREFIXES)) || name === undefined || !HISTORY_REF_KINDS.has(kind) || typeof current !== 'boolean') return undefined;
  return { id: id as string, name, kind: kind as ScmHistoryRef['kind'], current };
}

// The first MAX_COMMIT_FLYOUT_REFS refs and a count of the rest, which takes in a ref whose name is past MAX_SCM_REF_LENGTH.
function parseCardRefs(raw: unknown): { readonly refs: ScmHistoryRef[]; readonly omitted: number } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const refs: ScmHistoryRef[] = [];
  for (const item of raw as unknown[]) {
    if (refs.length === MAX_COMMIT_FLYOUT_REFS) break;
    const id = isRecord(item) ? field(item, 'id') : undefined;
    if (typeof id === 'string' && id.length > MAX_SCM_REF_LENGTH) continue;
    const ref = parseHistoryRef(item);
    if (!ref) return undefined;
    refs.push(ref);
  }
  return { refs, omitted: raw.length - refs.length };
}

function parseCardCommit(raw: unknown, hash: string): { readonly commit: ScmHistoryCommit; readonly refsOmitted: number } | undefined {
  if (!isRecord(raw) || field(raw, 'hash') !== hash) return undefined;
  const authorship = parseAuthorship(raw);
  const subject = cardText(field(raw, 'subject'), MAX_OVERLAY_TEXT_LENGTH);
  const listed = parseCardRefs(field(raw, 'refs'));
  if (!authorship || subject === undefined || !listed) return undefined;
  return { commit: { hash, ...authorship, subject, refs: listed.refs }, refsOmitted: listed.omitted };
}

// The first files whose paths, old paths included, fit MAX_COMMIT_FLYOUT_PATH_BYTES.
function filesWithinBytes(files: readonly ScmCommitFileChange[]): ScmCommitFileChange[] {
  let bytes = 0;
  const kept: ScmCommitFileChange[] = [];
  for (const file of files) {
    bytes += Buffer.byteLength(file.path) + (file.oldPath === undefined ? 0 : Buffer.byteLength(file.oldPath));
    if (bytes > MAX_COMMIT_FLYOUT_PATH_BYTES) break;
    kept.push(file);
  }
  return kept;
}

const isLineCount = (value: unknown): boolean => value === undefined || isCount(value);

function parseCardFile(raw: unknown): ScmCommitFileChange | undefined {
  if (!isRecord(raw)) return undefined;
  const path = field(raw, 'path');
  const oldPath = field(raw, 'oldPath');
  const status = field(raw, 'status');
  const insertions = field(raw, 'insertions');
  const deletions = field(raw, 'deletions');
  if (!isCardPath(path) || (oldPath !== undefined && !isCardPath(oldPath)) || !COMMIT_FILE_STATUSES.has(status) || !isLineCount(insertions) || !isLineCount(deletions)) return undefined;
  return {
    path,
    ...(oldPath !== undefined ? { oldPath } : {}),
    status: status as ScmCommitFileChange['status'],
    ...(insertions !== undefined ? { insertions: insertions as number } : {}),
    ...(deletions !== undefined ? { deletions: deletions as number } : {}),
  };
}

function parseCardDetails(raw: unknown, hash: string): CommitFlyoutDetails | undefined {
  if (!isRecord(raw)) return undefined;
  const state = field(raw, 'state');
  if (state === 'loading' || state === 'failed') return { state };
  const details = state === 'ready' ? field(raw, 'details') : undefined;
  if (!isRecord(details) || field(details, 'hash') !== hash) return undefined;
  const authorship = parseAuthorship(details);
  const message = field(details, 'message');
  const messageTruncated = field(details, 'messageTruncated');
  const rawStat = field(details, 'stat');
  const files = parseList(field(details, 'files'), MAX_SCM_COMMIT_FILES, parseCardFile);
  const filesTruncated = field(details, 'filesTruncated');
  if (!authorship || typeof message !== 'string' || typeof messageTruncated !== 'boolean' || !files || typeof filesTruncated !== 'boolean') return undefined;
  let stat: ScmCommitDetails['stat'];
  if (rawStat !== undefined) {
    const counts = isRecord(rawStat) ? ['files', 'insertions', 'deletions'].map((key) => field(rawStat, key)) : [];
    if (counts.length !== 3 || !counts.every(isCount)) return undefined;
    const [statFiles, insertions, deletions] = counts as [number, number, number];
    stat = { files: statFiles, insertions, deletions };
  }
  const visible = visibleLines(message);
  const shown = headOfShown(visible, MAX_COMMIT_MESSAGE_CHARS);
  const listed = filesWithinBytes(files);
  return {
    state: 'ready',
    details: {
      hash,
      ...authorship,
      message: shown,
      messageTruncated: messageTruncated || shown.length < visible.length,
      ...(stat ? { stat } : {}),
      files: listed,
      filesTruncated: filesTruncated || listed.length < files.length,
    },
  };
}

function parseCardStatus(raw: unknown): CommitFlyoutView['status'] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const status = field(raw, 'status');
  if (status === 'loading') return { status };
  if (status === 'error') {
    const message = cardText(field(raw, 'message'), MAX_OVERLAY_TEXT_LENGTH);
    return message === undefined ? undefined : { status, message };
  }
  const pipeline = status === 'ready' ? field(raw, 'pipeline') : undefined;
  if (!isRecord(pipeline)) return undefined;
  const id = field(pipeline, 'id');
  const number = field(pipeline, 'number');
  const state = field(pipeline, 'state');
  const serverName = cardText(field(pipeline, 'serverName'), MAX_OVERLAY_LABEL_LENGTH);
  const kind = field(pipeline, 'kind');
  if (!isCount(id) || !isCount(number) || !CI_STATE_NAMES.has(state) || serverName === undefined || (kind !== 'github' && kind !== 'gitlab')) return undefined;
  return { status: 'ready', pipeline: { id, number, state: state as CiState, serverName, kind } };
}

function parseCardMerged(raw: unknown): ContainingChange | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  const number = field(raw, 'number');
  const serverName = cardText(field(raw, 'serverName'), MAX_OVERLAY_LABEL_LENGTH);
  if ((kind !== 'pullRequest' && kind !== 'mergeRequest') || !isCount(number) || number < 1 || number > MAX_REFERENCE_NUMBER || serverName === undefined) return undefined;
  return { kind, number, serverName };
}

/**
 * The shell's commit card, rebuilt field by field, or undefined when any field is malformed: the commit is the request's hash
 * throughout, the anchor's rects lie inside its viewport, at most MAX_SCM_COMMIT_FILES files, and every text but a path shown
 * through visibleText (the message through visibleLines). What is past a bound is cut rather than refused: a text at its
 * bound, the refs past MAX_COMMIT_FLYOUT_REFS counted in refsOmitted, the files past MAX_COMMIT_FLYOUT_PATH_BYTES as
 * filesTruncated.
 */
export function parseCommitFlyoutRequest(raw: unknown): CommitFlyoutRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const target = parseCommitFlyoutTarget(raw);
  const anchor = parseCommitFlyoutAnchor(field(raw, 'anchor'));
  const view = field(raw, 'view');
  if (!target || !anchor || !isRecord(view)) return undefined;
  const { repoId, hash } = target;
  const card = parseCardCommit(field(view, 'commit'), hash);
  const details = parseCardDetails(field(view, 'details'), hash);
  const status = parseCardStatus(field(view, 'status'));
  const merged = parseCardMerged(field(view, 'merged'));
  const forgeKind = field(view, 'forgeKind');
  if (!card || !details || status === undefined || merged === undefined) return undefined;
  if (forgeKind !== undefined && forgeKind !== 'github' && forgeKind !== 'gitlab') return undefined;
  return {
    repoId,
    hash,
    anchor,
    view: { commit: card.commit, details, status, merged, ...(forgeKind !== undefined ? { forgeKind } : {}), ...(card.refsOmitted > 0 ? { refsOmitted: card.refsOmitted } : {}) },
  };
}

function parseCommitFlyoutTarget(raw: Record<string, unknown>): CommitFlyoutTarget | undefined {
  const repoId = field(raw, 'repoId');
  const hash = field(raw, 'hash');
  return isNonEmptyText(repoId, MAX_OVERLAY_ID_LENGTH) && isHashOf(hash) ? { repoId, hash } : undefined;
}

/** The shell's moved anchor of its card, rebuilt as a card's anchor is, or undefined when malformed. */
export function parseCommitFlyoutMove(raw: unknown): CommitFlyoutMove | undefined {
  if (!isRecord(raw)) return undefined;
  const target = parseCommitFlyoutTarget(raw);
  const anchor = parseCommitFlyoutAnchor(field(raw, 'anchor'));
  return target && anchor ? { ...target, anchor } : undefined;
}

// Texts of a worktree dialog main asks: git and disk text shows its control and bidi characters as escapes, cut to bounds.
const dialogText = (value: string): string => shownLabel(visibleText(value)) ?? '';
const dialogFiles = (files: readonly WorktreeFile[]): WorktreeFile[] => files.slice(0, MAX_WORKTREE_DIALOG_ITEMS).map((file) => ({ path: dialogText(file.path), letter: file.letter }));

/** A worktree dialog main asks (D41), its lists cut to MAX_WORKTREE_DIALOG_ITEMS and its texts made visible. */
export function boundWorktreeDialog(dialog: WorktreeDialog): WorktreeDialogRequest {
  switch (dialog.dialog) {
    case 'setupReview':
      return { kind: 'worktreeDialog', dialog: 'setupReview', projectName: dialogText(dialog.projectName), commands: dialog.commands.slice(0, MAX_WORKTREE_DIALOG_ITEMS).map((command) => visibleText(command)) };
    case 'delete':
      return {
        kind: 'worktreeDialog',
        dialog: 'delete',
        path: dialogText(dialog.path),
        branch: dialogText(dialog.branch),
        uncommitted: dialogFiles(dialog.uncommitted),
        submoduleChanges: dialogFiles(dialog.submoduleChanges),
        unmergedCommits: dialog.unmergedCommits.slice(0, MAX_WORKTREE_DIALOG_ITEMS).map((commit) => ({ hash: commit.hash.slice(0, 40), subject: dialogText(commit.subject) })),
        ...(dialog.merged ? { merged: { ...dialog.merged, into: dialogText(dialog.merged.into) } } : {}),
        deleteBranchDefault: dialog.deleteBranchDefault,
        deleteBranchLocked: dialog.deleteBranchLocked,
        chats: dialog.chats.slice(0, MAX_WORKTREE_DIALOG_CHATS).map(dialogText),
        moreChats: dialog.moreChats + Math.max(0, dialog.chats.length - MAX_WORKTREE_DIALOG_CHATS),
        artifactCount: dialog.artifactCount,
        busy: dialog.busy,
      };
    case 'mergeMessage':
      return { kind: 'worktreeDialog', dialog: 'mergeMessage', branch: dialogText(dialog.branch), target: dialogText(dialog.target), files: dialogFiles(dialog.files) };
    case 'rewritten':
      return { kind: 'worktreeDialog', dialog: 'rewritten', branch: dialogText(dialog.branch) };
    case 'refusal':
      return { kind: 'worktreeDialog', dialog: 'refusal', action: dialog.action, files: dialogFiles(dialog.files) };
    case 'handOffConfirm':
      return {
        kind: 'worktreeDialog',
        dialog: 'handOffConfirm',
        direction: dialog.direction,
        ...(dialog.branch !== undefined ? { branch: dialogText(dialog.branch) } : {}),
        files: dialog.files.slice(0, MAX_WORKTREE_DIALOG_ITEMS).map((file) => ({ path: dialogText(file.path), letter: file.letter, alsoUserEdits: file.alsoUserEdits })),
      };
    case 'leftovers':
      return {
        kind: 'worktreeDialog',
        dialog: 'leftovers',
        items: dialog.items.slice(0, MAX_WORKTREE_DIALOG_ITEMS).map((item) => ({ path: dialogText(item.path), reason: item.reason, ...(item.repository !== undefined ? { repository: dialogText(item.repository) } : {}) })),
      };
  }
}

// Quick pick text can come from a repository (a ref name, a commit subject, a path), so its control and bidi characters show
// as escapes, before the cut so the bound holds for the text shown.
function shownText(value: unknown): string | undefined {
  return typeof value === 'string' ? shownLabel(visibleText(value)) : undefined;
}

/**
 * A quick pick main asks, within the overlay's bounds, or undefined. Labels, descriptions, hints and groups show their control
 * and bidi characters as escapes; labels, descriptions and hints past their bound keep their tail behind '…' (a path keeps its
 * folder name); a group's items must be contiguous, so the picker heads each group once.
 */
export function parseQuickPickRequest(placeholder: string, rawItems: readonly unknown[], pickMany?: { readonly max: number }): Extract<OverlayRequest, { kind: 'quickPick' }> | undefined {
  if (!isNonEmptyText(placeholder, MAX_OVERLAY_LABEL_LENGTH) || rawItems.length === 0 || !fitsQuickPick(rawItems)) return undefined;
  const ids = new Set<string>();
  const groups = new Set<string>();
  let lastGroup: string | undefined;
  const items: OverlayQuickPickItem[] = [];
  for (const raw of rawItems) {
    if (!isRecord(raw)) return undefined;
    const id = field(raw, 'id');
    const label = shownText(field(raw, 'label'));
    const description = field(raw, 'description');
    const glyph = field(raw, 'glyph');
    const color = field(raw, 'color');
    const current = optionalFlag(raw, 'current');
    const icon = field(raw, 'icon');
    const hint = field(raw, 'hint');
    const rawGroup = field(raw, 'group');
    const group = typeof rawGroup === 'string' ? visibleText(rawGroup) : rawGroup;
    const alwaysShow = field(raw, 'alwaysShow');
    const echoQuery = field(raw, 'echoQuery');
    const info = field(raw, 'info');
    if (alwaysShow !== undefined && (alwaysShow !== true || group !== undefined)) return undefined;
    if (echoQuery !== undefined && (echoQuery !== true || alwaysShow !== true)) return undefined;
    if (info !== undefined && info !== true) return undefined;
    if (!isNonEmptyText(id, MAX_OVERLAY_ID_LENGTH) || ids.has(id) || label === undefined || label === '' || !current.ok) return undefined;
    if (description !== undefined && typeof description !== 'string') return undefined;
    if (glyph !== undefined && !(typeof glyph === 'string' && GLYPHS.has(glyph))) return undefined;
    if (color !== undefined && !(TERMINAL_COLORS as readonly unknown[]).includes(color)) return undefined;
    if (icon !== undefined && !(OVERLAY_QUICK_PICK_ICONS as readonly unknown[]).includes(icon)) return undefined;
    if (hint !== undefined && !(typeof hint === 'string' && hint !== '')) return undefined;
    if (group !== undefined && !isNonEmptyText(group, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
    if (group !== lastGroup) {
      if (group !== undefined && groups.has(group)) return undefined;
      if (group !== undefined) groups.add(group);
      lastGroup = group;
    }
    ids.add(id);
    items.push({
      id,
      label,
      ...(description !== undefined && description !== '' ? { description: shownText(description)! } : {}),
      ...(glyph !== undefined ? { glyph: glyph as TerminalGlyph } : {}),
      ...(color !== undefined ? { color: color as TerminalColor } : {}),
      ...(current.value === true ? { current: true } : {}),
      ...(icon !== undefined ? { icon: icon as OverlayQuickPickIcon } : {}),
      ...(hint !== undefined ? { hint: shownText(hint)! } : {}),
      ...(group !== undefined ? { group } : {}),
      ...(alwaysShow === true ? { alwaysShow: true as const } : {}),
      ...(echoQuery === true ? { echoQuery: true as const } : {}),
      ...(info === true ? { info: true as const } : {}),
    });
  }
  if (pickMany === undefined) return { kind: 'quickPick', placeholder, items };
  const selectable = items.filter((item) => !item.info).length;
  if (!Number.isInteger(pickMany.max) || pickMany.max < 1 || pickMany.max > selectable) return undefined;
  return { kind: 'quickPick', placeholder, items, pickMany: { max: pickMany.max } };
}

// A pickMany accept: 1..max distinct offered ids, none an info row, in the request's item order.
function parseQuickPickMany(raw: Record<string, unknown>, request: Extract<OverlayRequest, { kind: 'quickPick' }>): OverlayAnswer | undefined {
  const itemIds = field(raw, 'itemIds');
  const max = request.pickMany?.max;
  if (max === undefined || Object.keys(raw).length !== 2 || !Array.isArray(itemIds) || itemIds.length === 0 || itemIds.length > max) return undefined;
  const offered = request.items.filter((item) => !item.info).map((item) => item.id);
  let last = -1;
  for (const id of itemIds as unknown[]) {
    const index = offered.indexOf(id as string);
    if (index <= last) return undefined;
    last = index;
  }
  return { kind: 'quickPickMany', itemIds: [...(itemIds as string[])] };
}

/** The box's current value an inputBrowse call carries, exactly `{ value }`; throws on anything else. */
export function parseBrowseCall(raw: unknown): string {
  const value = isRecord(raw) && Object.keys(raw).length === 1 ? field(raw, 'value') : undefined;
  if (!isText(value, MAX_INPUT_VALUE_LENGTH)) throw new Error('Malformed input browse call');
  return value;
}

function isIndexBelow(value: unknown, length: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < length;
}

const CONNECT_ATTEMPT_STEPS: ReadonlySet<unknown> = new Set([...CONNECT_STEPS, 'connected', 'failed']);
const CONNECT_FAILURE_CODES: ReadonlySet<unknown> = new Set([...SSH_FAILURE_CODES, 'handshakeFailed']);
const SECRET_KINDS: ReadonlySet<unknown> = new Set(['password', 'passphrase', 'pin', 'otp', 'other']);
const SHELL_PLATFORMS: ReadonlySet<unknown> = new Set(['win32', 'darwin', 'linux']);
const MAX_NOTICE_PARAMS = 16;
const MAX_LATENCY_HISTORY = 10;

const isTime = (raw: unknown): raw is number => typeof raw === 'number' && Number.isFinite(raw) && raw >= 0;

// Each item rebuilt by parse; undefined when the list is longer than max or any item fails.
function parseList<T>(raw: unknown, max: number, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > max) return undefined;
  const parsed: T[] = [];
  for (const item of raw as unknown[]) {
    const value = parse(item);
    if (value === undefined) return undefined;
    parsed.push(value);
  }
  return parsed;
}

const parseTextList = (raw: unknown, maxItems: number, maxLength: number): string[] | undefined =>
  parseList(raw, maxItems, (item) => (isNonEmptyText(item, maxLength) ? item : undefined));

function parseParams(raw: unknown): Record<string, string | number> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > MAX_NOTICE_PARAMS) return undefined;
  if (!entries.every(([, value]) => (typeof value === 'number' && Number.isFinite(value)) || isText(value, MAX_OVERLAY_TEXT_LENGTH))) return undefined;
  return Object.fromEntries(entries) as Record<string, string | number>;
}

function parseNotice(raw: unknown): HostNotice | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 2) return undefined;
  const code = field(raw, 'code');
  const params = parseParams(field(raw, 'params'));
  return isNonEmptyText(code, MAX_OVERLAY_ID_LENGTH) && params ? { code, params } : undefined;
}

function parseFailure(raw: unknown): ConnectFailure | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 2) return undefined;
  const code = field(raw, 'code');
  const params = parseParams(field(raw, 'params'));
  return CONNECT_FAILURE_CODES.has(code) && params ? { code: code as ConnectFailure['code'], params } : undefined;
}

function parseReconnect(raw: unknown): HostReconnect | undefined {
  if (!isRecord(raw)) return undefined;
  const phase = field(raw, 'phase');
  const since = field(raw, 'since');
  if (!isTime(since)) return undefined;
  if (phase === 'suspect' || phase === 'running' || phase === 'signIn') return { phase, since };
  const retryAt = field(raw, 'retryAt');
  if (phase === 'waiting') return isTime(retryAt) ? { phase, since, retryAt } : undefined;
  const code = field(raw, 'code');
  return phase === 'failed' && (PERMANENT_FAILURE_CODES as readonly unknown[]).includes(code) ? { phase, since, code: code as PermanentFailureCode } : undefined;
}

function parseLatency(raw: unknown): HostLatency | undefined {
  if (!isRecord(raw)) return undefined;
  const latencyMs = field(raw, 'latencyMs');
  const slow = field(raw, 'slow');
  const measurements = field(raw, 'measurements');
  const history = parseList(field(raw, 'history'), MAX_LATENCY_HISTORY, (item) => (isTime(item) ? item : undefined));
  if (!isTime(latencyMs) || typeof slow !== 'boolean' || !Number.isSafeInteger(measurements) || (measurements as number) <= 0 || !history) return undefined;
  return { latencyMs, slow, history, measurements: measurements as number };
}

function parseRemoved(raw: unknown): HostRemoved | undefined {
  if (!isRecord(raw) || Object.keys(raw).some((key) => key !== 'by')) return undefined;
  const by = field(raw, 'by');
  if (by === undefined) return {};
  return isNonEmptyText(by, MAX_DEVICE_NAME_LENGTH) ? { by } : undefined;
}

function parseDevice(raw: unknown): HostDevice | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 2) return undefined;
  const deviceName = field(raw, 'deviceName');
  const self = field(raw, 'self');
  return isNonEmptyText(deviceName, MAX_DEVICE_NAME_LENGTH) && typeof self === 'boolean' ? { deviceName, self } : undefined;
}

const UPDATE_SOURCES: ReadonlySet<unknown> = new Set(['compatible', 'otherProtocol']);
const UPDATE_PHASES: ReadonlySet<unknown> = new Set(['offer', 'waiting', 'switching', 'appOutdated']);
const isCount = (raw: unknown): raw is number => Number.isSafeInteger(raw) && (raw as number) >= 0;

function parseHostUpdate(raw: unknown): HostUpdate | undefined {
  if (!isRecord(raw)) return undefined;
  const [source, phase, outdated, serverVersion, targetVersion] = ['source', 'phase', 'outdated', 'serverVersion', 'targetVersion'].map((key) => field(raw, key));
  const [runningAgents, runningTerminals, cliWaits, modelRequests, otherDevices, drainEndsAt, waitingSince] = ['runningAgents', 'runningTerminals', 'cliWaits', 'modelRequests', 'otherDevices', 'drainEndsAt', 'waitingSince'].map((key) => field(raw, key));
  const terminalsSurvive = field(raw, 'terminalsSurvive');
  const required = field(raw, 'required');
  if (!UPDATE_SOURCES.has(source) || !UPDATE_PHASES.has(phase)) return undefined;
  if (phase === 'appOutdated' ? outdated !== 'runs' && outdated !== 'floor' : outdated !== undefined) return undefined;
  if (!isNonEmptyText(serverVersion, MAX_OVERLAY_LABEL_LENGTH) || !isNonEmptyText(targetVersion, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  if (!isCount(runningAgents) || !isCount(runningTerminals) || typeof terminalsSurvive !== 'boolean' || !isTime(waitingSince)) return undefined;
  if ((cliWaits !== undefined && !isCount(cliWaits)) || (modelRequests !== undefined && !isCount(modelRequests)) || (otherDevices !== undefined && !isCount(otherDevices)) || (drainEndsAt !== undefined && !isTime(drainEndsAt))) return undefined;
  if (required !== undefined && (!isRecord(required) || !isTime(field(required, 'deadline')) || typeof field(required, 'countdown') !== 'boolean')) return undefined;
  return {
    source: source as HostUpdate['source'],
    ...(phase === 'appOutdated' ? { phase, outdated: outdated as 'runs' | 'floor' } : { phase: phase as 'offer' | 'waiting' | 'switching' }),
    serverVersion,
    targetVersion,
    runningAgents,
    runningTerminals,
    ...(cliWaits !== undefined ? { cliWaits } : {}),
    ...(modelRequests !== undefined ? { modelRequests } : {}),
    terminalsSurvive,
    ...(otherDevices !== undefined ? { otherDevices } : {}),
    ...(drainEndsAt !== undefined ? { drainEndsAt } : {}),
    waitingSince,
    ...(required !== undefined ? { required: { deadline: field(required, 'deadline') as number, countdown: field(required, 'countdown') as boolean } } : {}),
  };
}

const WSL_STATES: ReadonlySet<unknown> = new Set(['running', 'stopped', 'other']);

function parseDistro(raw: unknown): WslDistroInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const distro = field(raw, 'distro');
  const state = field(raw, 'state');
  const version = field(raw, 'version');
  const isDefault = field(raw, 'isDefault');
  const hostId = field(raw, 'hostId');
  if (!isWslDistroName(distro) || !WSL_STATES.has(state) || (version !== 1 && version !== 2) || typeof isDefault !== 'boolean') return undefined;
  if (hostId !== undefined && !isNonEmptyText(hostId, MAX_OVERLAY_ID_LENGTH)) return undefined;
  return { distro, state: state as WslDistroInfo['state'], version, isDefault, ...(hostId !== undefined ? { hostId } : {}) };
}

/** The distros main pushes to an open Connect dialog, rebuilt field by field; undefined past the bounds. */
export const parseConnectDistros = (raw: unknown): WslDistroInfo[] | undefined => parseList(raw, MAX_OVERLAY_ITEMS, parseDistro);

function parseCardWsl(raw: unknown): HostCardInfo['wsl'] | undefined {
  const parsed = isRecord(raw) && Object.keys(raw).length === 4 ? parseDistro(raw) : undefined;
  return parsed && { distro: parsed.distro, version: parsed.version, state: parsed.state, isDefault: parsed.isDefault };
}

const CONTAINER_STATES: ReadonlySet<unknown> = new Set(['running', 'stopped', 'missing', 'unknown']);

/** A container record's card or Settings detail, rebuilt field by field; undefined when a field fails. */
export function parseContainerInfo(raw: unknown): ContainerHostInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const origin = field(raw, 'origin');
  const image = field(raw, 'image');
  const state = field(raw, 'state');
  const via = field(raw, 'via');
  const engine = field(raw, 'engine');
  const workspaceFolder = field(raw, 'workspaceFolder');
  const configPath = field(raw, 'configPath');
  const containerName = field(raw, 'containerName');
  const user = field(raw, 'user');
  const withoutDataVolume = field(raw, 'withoutDataVolume');
  const allowed = ['origin', 'image', 'state', 'via', 'engine', 'workspaceFolder', 'configPath', 'containerName', 'user', 'withoutDataVolume'];
  if (!Object.keys(raw).every((key) => allowed.includes(key))) return undefined;
  if ((origin !== 'devcontainer' && origin !== 'attach') || !CONTAINER_STATES.has(state) || !isContainerEngine(engine)) return undefined;
  if (image !== undefined && !isNonEmptyText(image, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  const viaHost = via === undefined ? undefined : isRecord(via) && Object.keys(via).length === 2 && isNonEmptyText(field(via, 'hostId'), MAX_OVERLAY_ID_LENGTH) && isNonEmptyText(field(via, 'name'), MAX_HOST_NAME_LENGTH * 2) ? { hostId: field(via, 'hostId') as string, name: field(via, 'name') as string } : null;
  if (viaHost === null) return undefined;
  for (const text of [workspaceFolder, configPath]) if (text !== undefined && !isNonEmptyText(text, MAX_REMOTE_PATH_LENGTH)) return undefined;
  if (containerName !== undefined && !isNonEmptyText(containerName, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  if (user !== undefined && user !== 'configured' && user !== 'root') return undefined;
  if (withoutDataVolume !== undefined && withoutDataVolume !== true) return undefined;
  return {
    origin,
    ...(image !== undefined ? { image } : {}),
    state: state as ContainerHostInfo['state'],
    ...(viaHost ? { via: viaHost } : {}),
    engine,
    ...(workspaceFolder !== undefined ? { workspaceFolder: workspaceFolder as string } : {}),
    ...(configPath !== undefined ? { configPath: configPath as string } : {}),
    ...(containerName !== undefined ? { containerName } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(withoutDataVolume === true ? { withoutDataVolume } : {}),
  };
}

// Every optional field is present only with a valid value; a present field that fails refuses the card.
function parseHostCard(raw: unknown): HostCardInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const hostId = field(raw, 'hostId');
  const kind = field(raw, 'kind');
  const wsl = field(raw, 'wsl') === undefined ? undefined : parseCardWsl(field(raw, 'wsl'));
  const container = field(raw, 'container') === undefined ? undefined : parseContainerInfo(field(raw, 'container'));
  if ((kind !== 'ssh' && kind !== 'wsl' && kind !== 'container') || (field(raw, 'wsl') !== undefined && (!wsl || kind !== 'wsl'))) return undefined;
  if ((kind === 'container') !== (field(raw, 'container') !== undefined) || (field(raw, 'container') !== undefined && !container)) return undefined;
  const name = field(raw, 'name');
  const color = field(raw, 'color');
  const destinationLabel = field(raw, 'destinationLabel');
  const os = field(raw, 'os');
  const connection = field(raw, 'connection');
  const signInNeeded = field(raw, 'signInNeeded');
  const lastUsed = field(raw, 'lastUsed');
  const recentFolders = parseTextList(field(raw, 'recentFolders'), MAX_OVERLAY_ITEMS, MAX_REMOTE_PATH_LENGTH);
  const projectFolders = parseTextList(field(raw, 'projectFolders'), MAX_OVERLAY_ITEMS, MAX_REMOTE_PATH_LENGTH);
  const notices = parseList(field(raw, 'notices'), MAX_OVERLAY_ITEMS, parseNotice);
  const clockSkewMs = field(raw, 'clockSkewMs');
  const installFolder = field(raw, 'installFolder');
  const defaultPermissionMode = field(raw, 'defaultPermissionMode');
  const agentForwarding = field(raw, 'agentForwarding');
  const flags = ['allowBypass', 'passwordless', 'keyInstalledByDamocles', 'lingerEnabledByDamocles'].map((key) => field(raw, key));
  const failure = field(raw, 'failure') === undefined ? undefined : parseFailure(field(raw, 'failure'));
  const reconnect = field(raw, 'reconnect') === undefined ? undefined : parseReconnect(field(raw, 'reconnect'));
  const latency = field(raw, 'latency') === undefined ? undefined : parseLatency(field(raw, 'latency'));
  const devices = field(raw, 'devices') === undefined ? undefined : parseList(field(raw, 'devices'), MAX_HOST_DEVICES, parseDevice);
  const removed = field(raw, 'removed') === undefined ? undefined : parseRemoved(field(raw, 'removed'));
  const update = field(raw, 'update') === undefined ? undefined : parseHostUpdate(field(raw, 'update'));
  const canCheckForUpdates = field(raw, 'canCheckForUpdates');
  const notResponding = field(raw, 'notRespondingTerminals');
  const notRespondingTerminals = notResponding === undefined ? undefined : parseList(notResponding, MAX_OVERLAY_ITEMS, (item) => (isTerminalId(item) ? item : undefined));
  if (notResponding !== undefined && (!notRespondingTerminals || notRespondingTerminals.length === 0 || new Set(notRespondingTerminals).size !== notRespondingTerminals.length)) return undefined;
  if ((field(raw, 'update') !== undefined && !update) || (canCheckForUpdates !== undefined && canCheckForUpdates !== true)) return undefined;
  if (!isNonEmptyText(hostId, MAX_OVERLAY_ID_LENGTH) || !isNonEmptyText(name, MAX_HOST_NAME_LENGTH * 2) || !isNonEmptyText(destinationLabel, MAX_OVERLAY_LABEL_LENGTH * 4)) return undefined;
  if (!(PROJECT_CONNECTIONS as readonly unknown[]).includes(connection) || typeof signInNeeded !== 'boolean' || !recentFolders || !projectFolders || !notices) return undefined;
  if ((color !== undefined && !isHostColor(color)) || (os !== undefined && !SHELL_PLATFORMS.has(os)) || (lastUsed !== undefined && !isTime(lastUsed))) return undefined;
  if ((clockSkewMs !== undefined && !Number.isSafeInteger(clockSkewMs)) || (installFolder !== undefined && !isNonEmptyText(installFolder, MAX_REMOTE_PATH_LENGTH))) return undefined;
  if (defaultPermissionMode !== undefined && !(PERMISSION_MODES as readonly unknown[]).includes(defaultPermissionMode)) return undefined;
  if (!flags.every((flag) => typeof flag === 'boolean') || (agentForwarding !== undefined && typeof agentForwarding !== 'boolean')) return undefined;
  if ((field(raw, 'failure') !== undefined && !failure) || (field(raw, 'reconnect') !== undefined && !reconnect) || (field(raw, 'latency') !== undefined && !latency) || (field(raw, 'devices') !== undefined && !devices)) return undefined;
  if (field(raw, 'removed') !== undefined && !removed) return undefined;
  const [allowBypass, passwordless, keyInstalledByDamocles, lingerEnabledByDamocles] = flags as boolean[];
  return {
    hostId,
    kind,
    ...(wsl ? { wsl } : {}),
    ...(container ? { container } : {}),
    name,
    ...(color !== undefined ? { color } : {}),
    destinationLabel,
    ...(os !== undefined ? { os: os as ShellPlatform } : {}),
    connection: connection as ProjectConnection,
    signInNeeded,
    ...(lastUsed !== undefined ? { lastUsed } : {}),
    recentFolders,
    projectFolders,
    notices,
    ...(failure ? { failure } : {}),
    ...(removed ? { removed } : {}),
    ...(clockSkewMs !== undefined ? { clockSkewMs: clockSkewMs as number } : {}),
    ...(installFolder !== undefined ? { installFolder } : {}),
    ...(reconnect ? { reconnect } : {}),
    ...(latency ? { latency } : {}),
    ...(update ? { update } : {}),
    ...(canCheckForUpdates === true ? { canCheckForUpdates } : {}),
    ...(devices ? { devices } : {}),
    ...(notRespondingTerminals ? { notRespondingTerminals } : {}),
    ...(defaultPermissionMode !== undefined ? { defaultPermissionMode: defaultPermissionMode as PermissionMode } : {}),
    allowBypass: allowBypass!,
    ...(agentForwarding !== undefined ? { agentForwarding } : {}),
    passwordless: passwordless!,
    keyInstalledByDamocles: keyInstalledByDamocles!,
    lingerEnabledByDamocles: lingerEnabledByDamocles!,
  };
}

function parsePrompt(raw: unknown): ConnectStepEvent['prompt'] | undefined {
  if (!isRecord(raw) || !isNonEmptyText(field(raw, 'promptId'), MAX_OVERLAY_ID_LENGTH)) return undefined;
  const promptId = field(raw, 'promptId') as string;
  if (field(raw, 'kind') === 'hostKey') {
    const host = field(raw, 'host');
    const keyType = field(raw, 'keyType');
    const fingerprint = field(raw, 'fingerprint');
    if (!isNonEmptyText(host, MAX_OVERLAY_TEXT_LENGTH) || !isNonEmptyText(keyType, MAX_OVERLAY_TEXT_LENGTH) || !isNonEmptyText(fingerprint, MAX_OVERLAY_TEXT_LENGTH)) return undefined;
    return { promptId, kind: 'hostKey', host, keyType, fingerprint };
  }
  const secretKind = field(raw, 'secretKind');
  const text = field(raw, 'text');
  const offerRemember = field(raw, 'offerRemember');
  if (field(raw, 'kind') !== 'secret' || !SECRET_KINDS.has(secretKind) || !isText(text, MAX_OVERLAY_TEXT_LENGTH) || (offerRemember !== undefined && offerRemember !== true)) return undefined;
  return { promptId, kind: 'secret', secretKind: secretKind as Extract<SshPrompt, { kind: 'secret' }>['secretKind'], text, ...(offerRemember ? { offerRemember } : {}) };
}

function parseStepEvent(raw: unknown): ConnectStepEvent | undefined {
  if (!isRecord(raw)) return undefined;
  const attemptId = field(raw, 'attemptId');
  const hostId = field(raw, 'hostId');
  const step = field(raw, 'step');
  const visited = parseList(field(raw, 'visited'), CONNECT_STEPS.length, (item) => ((CONNECT_STEPS as readonly unknown[]).includes(item) ? item as ConnectStep : undefined));
  const notices = parseList(field(raw, 'notices'), MAX_OVERLAY_ITEMS, parseNotice);
  const progress = field(raw, 'progress');
  const prompt = field(raw, 'prompt') === undefined ? undefined : parsePrompt(field(raw, 'prompt'));
  const failure = field(raw, 'failure') === undefined ? undefined : parseFailure(field(raw, 'failure'));
  const transport = field(raw, 'transport');
  const buildLog = field(raw, 'buildLog') === undefined ? undefined : parseBuildLog(field(raw, 'buildLog'));
  const folderFailure = field(raw, 'folderFailure');
  if (folderFailure !== undefined && !(isRecord(folderFailure) && Object.keys(folderFailure).length === 2 && field(folderFailure, 'code') === 'containerFolderFailed' && isRecord(field(folderFailure, 'params')) && Object.keys(field(folderFailure, 'params') as object).length === 0)) return undefined;
  // only a container that connected opens its folder
  if (folderFailure !== undefined && (transport !== 'container' || step !== 'connected')) return undefined;
  if (!isNonEmptyText(attemptId, MAX_OVERLAY_ID_LENGTH) || !isNonEmptyText(hostId, MAX_OVERLAY_ID_LENGTH) || !CONNECT_ATTEMPT_STEPS.has(step) || !visited || !notices) return undefined;
  if (transport !== 'ssh' && transport !== 'wsl' && transport !== 'container') return undefined;
  // a wsl or container attempt has no ssh questions to ask, and only a container builds
  if (transport !== 'ssh' && (visited.includes('authenticating') || field(raw, 'prompt') !== undefined)) return undefined;
  if (transport !== 'container' && (visited.includes('building') || field(raw, 'buildLog') !== undefined)) return undefined;
  if (field(raw, 'buildLog') !== undefined && !buildLog) return undefined;
  if (progress !== undefined && !(isTime(progress) && progress <= 1)) return undefined;
  if ((field(raw, 'prompt') !== undefined && !prompt) || (field(raw, 'failure') !== undefined && !failure)) return undefined;
  return {
    attemptId,
    hostId,
    transport,
    step: step as ConnectStepEvent['step'],
    visited,
    ...(progress !== undefined ? { progress } : {}),
    ...(prompt ? { prompt } : {}),
    ...(failure ? { failure } : {}),
    ...(folderFailure !== undefined ? { folderFailure: { code: 'containerFolderFailed', params: {} } } : {}),
    notices,
    ...(buildLog ? { buildLog } : {}),
  };
}

/** A build log within its bounds: at most MAX_BUILD_LOG_LINES lines of display text, and a total that counts them all. */
export function parseBuildLog(raw: unknown): BuildLog | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 2) return undefined;
  const lines = parseTextList(field(raw, 'lines'), MAX_BUILD_LOG_LINES, MAX_BUILD_LOG_LINE_CHARS);
  const total = field(raw, 'total');
  if (!lines || !Number.isSafeInteger(total) || (total as number) < lines.length) return undefined;
  return { lines, total: total as number };
}

function parsePick(raw: unknown): RemotePick | undefined {
  if (!isRecord(raw)) return undefined;
  const mode = field(raw, 'mode');
  const hostName = field(raw, 'hostName');
  const roots = parseTextList(field(raw, 'roots'), MAX_OVERLAY_ITEMS, MAX_REMOTE_PATH_LENGTH);
  const title = field(raw, 'title');
  const buttonLabel = field(raw, 'buttonLabel');
  if ((mode !== 'file' && mode !== 'folder') || !isNonEmptyText(hostName, MAX_HOST_NAME_LENGTH * 2) || !roots) return undefined;
  if ((title !== undefined && !isNonEmptyText(title, MAX_OVERLAY_LABEL_LENGTH)) || (buttonLabel !== undefined && !isNonEmptyText(buttonLabel, MAX_OVERLAY_LABEL_LENGTH))) return undefined;
  return { mode, hostName, roots, ...(title !== undefined ? { title } : {}), ...(buttonLabel !== undefined ? { buttonLabel } : {}) };
}

function parseHostSettings(raw: unknown): RemoteHostSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const color = field(raw, 'color');
  const defaultPermissionMode = field(raw, 'defaultPermissionMode');
  const osOverride = field(raw, 'osOverride');
  const installFolder = field(raw, 'installFolder');
  const switches = HOST_SWITCH_KEYS.map((key) => field(raw, key));
  if ((color !== undefined && !isHostColor(color)) || (defaultPermissionMode !== undefined && !(PERMISSION_MODES as readonly unknown[]).includes(defaultPermissionMode))) return undefined;
  if ((osOverride !== undefined && !SHELL_PLATFORMS.has(osOverride)) || (installFolder !== undefined && !isNonEmptyText(installFolder, MAX_REMOTE_PATH_LENGTH))) return undefined;
  if (!switches.every((value) => typeof value === 'boolean')) return undefined;
  const [allowBypass, forwardAgent, rememberPassword, browserLocalNetwork, openLinksWithoutAsking] = switches as boolean[];
  return {
    ...(color !== undefined ? { color } : {}),
    ...(defaultPermissionMode !== undefined ? { defaultPermissionMode: defaultPermissionMode as PermissionMode } : {}),
    allowBypass: allowBypass!,
    forwardAgent: forwardAgent!,
    rememberPassword: rememberPassword!,
    browserLocalNetwork: browserLocalNetwork!,
    openLinksWithoutAsking: openLinksWithoutAsking!,
    ...(osOverride !== undefined ? { osOverride: osOverride as ShellPlatform } : {}),
    ...(installFolder !== undefined ? { installFolder } : {}),
  };
}

function parseHostFacts(raw: unknown): RemoteHostFacts | undefined {
  if (!isRecord(raw)) return undefined;
  const flags = ['passwordless', 'keyInstalledByDamocles', 'lingerEnabledByDamocles'].map((key) => field(raw, key));
  const alwaysCredentialHosts = parseTextList(field(raw, 'alwaysCredentialHosts'), MAX_OVERLAY_ITEMS, MAX_CREDENTIAL_HOST_CHARS);
  const accounts = field(raw, 'alwaysForgeAccounts');
  if (!flags.every((flag) => typeof flag === 'boolean') || !alwaysCredentialHosts) return undefined;
  if (!Array.isArray(accounts) || accounts.length > MAX_OVERLAY_ITEMS || !accounts.every(isAlwaysForgeAccount)) return undefined;
  const [passwordless, keyInstalledByDamocles, lingerEnabledByDamocles] = flags as boolean[];
  return {
    passwordless: passwordless!, keyInstalledByDamocles: keyInstalledByDamocles!, lingerEnabledByDamocles: lingerEnabledByDamocles!, alwaysCredentialHosts,
    alwaysForgeAccounts: accounts.map(({ serverId, accountId }) => ({ serverId, accountId })),
  };
}

function parseHeldMemoryQueue(raw: unknown): HeldMemoryQueue | undefined {
  if (!isRecord(raw)) return undefined;
  const queueId = field(raw, 'queueId');
  const count = field(raw, 'count');
  const lastSeen = field(raw, 'lastSeen');
  if (!isNonEmptyText(queueId, MAX_HELD_MEMORY_QUEUE_ID_LENGTH) || !Number.isSafeInteger(count) || (count as number) < 1 || !Number.isSafeInteger(lastSeen) || (lastSeen as number) < 0) return undefined;
  return { queueId, count: count as number, lastSeen: lastSeen as number };
}

function parseHostEntry(raw: unknown): RemoteHostEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const heldMemoryQueues = parseList(field(raw, 'heldMemoryQueues'), MAX_HELD_MEMORY_QUEUES, parseHeldMemoryQueue);
  const hostId = field(raw, 'hostId');
  const authorityKey = field(raw, 'authorityKey');
  const name = field(raw, 'name');
  const destinationLabel = field(raw, 'destinationLabel');
  const os = field(raw, 'os');
  const detectedOs = field(raw, 'detectedOs');
  const connection = field(raw, 'connection');
  const settings = parseHostSettings(field(raw, 'settings'));
  const facts = parseHostFacts(field(raw, 'facts'));
  const kind = field(raw, 'kind');
  const container = field(raw, 'container') === undefined ? undefined : parseContainerInfo(field(raw, 'container'));
  if (!isNonEmptyText(hostId, MAX_OVERLAY_ID_LENGTH) || !isNonEmptyText(name, MAX_HOST_NAME_LENGTH * 2) || !isNonEmptyText(destinationLabel, MAX_OVERLAY_LABEL_LENGTH * 4)) return undefined;
  const authorityFits = kind === 'ssh'
    ? authorityKey === `ssh+${hostId}`
    : kind === 'wsl'
      ? typeof authorityKey === 'string' && authorityKey.startsWith('wsl+') && isWslDistroName(authorityKey.slice('wsl+'.length))
      : kind === 'container' && typeof authorityKey === 'string' && authorityKey.startsWith('container+') && CONTAINER_KEY.test(authorityKey.slice('container+'.length));
  if (!authorityFits || (kind === 'container') !== (field(raw, 'container') !== undefined) || (field(raw, 'container') !== undefined && !container)) return undefined;
  if ((os !== undefined && !SHELL_PLATFORMS.has(os)) || (detectedOs !== undefined && !SHELL_PLATFORMS.has(detectedOs))) return undefined;
  if (!(PROJECT_CONNECTIONS as readonly unknown[]).includes(connection) || !settings || !facts || !heldMemoryQueues) return undefined;
  return {
    hostId,
    kind: kind as RemoteHostEntry['kind'],
    ...(container ? { container } : {}),
    authorityKey: authorityKey as string,
    name,
    destinationLabel,
    ...(os !== undefined ? { os: os as ShellPlatform } : {}),
    ...(detectedOs !== undefined ? { detectedOs: detectedOs as ShellPlatform } : {}),
    connection: connection as ProjectConnection,
    settings,
    facts,
    heldMemoryQueues,
  };
}

/** The saved hosts main pushes to an open Connect dialog or Settings, rebuilt field by field; undefined past the bounds. */
export const parseHostEntries = (raw: unknown): RemoteHostEntry[] | undefined => parseList(raw, MAX_OVERLAY_ITEMS, parseHostEntry);

/** The host list main pushes to an open Connect dialog, rebuilt as its request's hosts are; undefined past the bounds. */
export const parseConnectHosts = (raw: unknown): HostCardInfo[] | undefined => parseList(raw, MAX_OVERLAY_ITEMS, parseHostCard);

/** An attempt's step main pushes to an open Connect dialog, rebuilt as its request's attempt is; undefined past the bounds. */
export const parseConnectStep = (raw: unknown): ConnectStepEvent | undefined => parseStepEvent(raw);

/**
 * The Connect dialog's request as main builds it, checked against the overlay's bounds and rebuilt field by field; undefined
 * when it exceeds them, which opens nothing. Only main opens it.
 */
export function parseConnectRequest(raw: unknown): Extract<OverlayRequest, { kind: 'connect' }> | undefined {
  if (!isRecord(raw) || field(raw, 'kind') !== 'connect') return undefined;
  const hostId = field(raw, 'hostId');
  const card = field(raw, 'card');
  const hosts = parseConnectHosts(field(raw, 'hosts'));
  const distros = parseConnectDistros(field(raw, 'distros'));
  const sshConfigAliases = parseTextList(field(raw, 'sshConfigAliases'), MAX_SSH_CONFIG_ALIASES, MAX_SSH_ALIAS_LENGTH);
  const attempt = field(raw, 'attempt') === undefined ? undefined : parseStepEvent(field(raw, 'attempt'));
  const pick = field(raw, 'pick') === undefined ? undefined : parsePick(field(raw, 'pick'));
  const query = field(raw, 'query');
  const anchor = field(raw, 'anchor') === undefined ? undefined : parseRect(field(raw, 'anchor'));
  const purpose = field(raw, 'purpose');
  if (purpose !== undefined && (purpose !== 'signIn' || hostId === undefined || card !== undefined || field(raw, 'pick') !== undefined)) return undefined;
  // an anchored card never shows a timeline, whose Escape would cancel the attempt
  if (field(raw, 'anchor') !== undefined && (!anchor || card !== 'show' || field(raw, 'attempt') !== undefined)) return undefined;
  if (hostId !== undefined && !isNonEmptyText(hostId, MAX_OVERLAY_ID_LENGTH)) return undefined;
  if (query !== undefined && (!isNonEmptyText(query, MAX_CONNECT_QUERY_LENGTH) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(query) || hostId !== undefined)) return undefined;
  if (card !== undefined && ((card !== 'rename' && card !== 'show' && card !== 'rebuild') || hostId === undefined)) return undefined;
  if (!hosts || !distros || !sshConfigAliases) return undefined;
  if ((field(raw, 'attempt') !== undefined && !attempt) || (field(raw, 'pick') !== undefined && !pick)) return undefined;
  if (pick && (hostId === undefined || card !== undefined || attempt)) return undefined;
  return {
    kind: 'connect',
    ...(hostId !== undefined ? { hostId } : {}),
    ...(card !== undefined ? { card } : {}),
    ...(anchor ? { anchor } : {}),
    hosts,
    distros,
    sshConfigAliases,
    ...(attempt ? { attempt } : {}),
    ...(pick ? { pick } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(purpose === 'signIn' ? { purpose } : {}),
  };
}

// A token note's minutes: an OAuth access token lives hours, never a day.
const MAX_TOKEN_MINUTES = 24 * 60;

const isProviderId = (value: unknown): value is string => typeof value === 'string' && PROVIDER_ID_PATTERN.test(value);

function isCloseRemoteRow(raw: unknown): raw is CloseRemoteRow {
  if (!isRecord(raw)) return false;
  const note = field(raw, 'tokenNote');
  const keyProviders = field(raw, 'keyProviders');
  const linger = field(raw, 'lingerWarning');
  return isNonEmptyText(field(raw, 'hostId'), MAX_OVERLAY_ID_LENGTH)
    && isNonEmptyText(field(raw, 'panelId'), MAX_OVERLAY_ID_LENGTH)
    && isText(field(raw, 'title'), MAX_OVERLAY_LABEL_LENGTH)
    && isNonEmptyText(field(raw, 'projectLabel'), MAX_OVERLAY_LABEL_LENGTH)
    && isNonEmptyText(field(raw, 'hostLabel'), MAX_HOST_NAME_LENGTH * 2)
    && (CLOSE_REMOTE_STATUSES as readonly unknown[]).includes(field(raw, 'status'))
    && (note === undefined || (isRecord(note) && Object.keys(note).length === 2 && isProviderId(field(note, 'provider'))
      && isIndexBelow(field(note, 'minutesLeft'), MAX_TOKEN_MINUTES + 1)))
    && Array.isArray(keyProviders) && keyProviders.length <= MAX_CLOSE_KEY_PROVIDERS && keyProviders.every(isProviderId) && new Set(keyProviders).size === keyProviders.length
    && (linger === undefined || linger === true);
}

/** The close dialog's rows as main builds them, within the overlay's bounds and with unique panel ids; undefined otherwise. */
export function parseCloseRemoteRows(raw: unknown): readonly CloseRemoteRow[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OVERLAY_ITEMS || !(raw as unknown[]).every(isCloseRemoteRow)) return undefined;
  const rows = raw as CloseRemoteRow[];
  return new Set(rows.map((row) => row.panelId)).size === rows.length ? rows : undefined;
}

/** The close dialog's request, or undefined when its rows exceed the overlay's bounds. Only main opens it. */
export function parseCloseRemoteRequest(rows: unknown): Extract<OverlayRequest, { kind: 'closeRemote' }> | undefined {
  const parsed = parseCloseRemoteRows(rows);
  return parsed && { kind: 'closeRemote', rows: parsed };
}

export interface CloseRemoteResult {
  readonly choice: CloseRemoteChoice;
  readonly dontAskAgain: boolean;
}

/** The close dialog's answer as its asker acts on it: dismissed (Escape, the scrim, a withdrawn request) is Cancel. */
export function closeRemoteResult(answer: OverlayAnswer): CloseRemoteResult {
  return answer.kind === 'closeRemote' ? { choice: answer.choice, dontAskAgain: answer.dontAskAgain } : { choice: 'cancel', dontAskAgain: false };
}

function isQuitPdfRow(raw: unknown): raw is QuitPdfRow {
  if (!isRecord(raw) || Object.keys(raw).length !== 2 || !isNonEmptyText(field(raw, 'name'), MAX_OVERLAY_LABEL_LENGTH)) return false;
  const where = field(raw, 'where');
  if (!isRecord(where) || Object.keys(where).length !== 2) return false;
  const kind = field(where, 'kind');
  return (kind === 'folder' && isNonEmptyText(field(where, 'path'), MAX_OVERLAY_TEXT_LENGTH)) || (kind === 'host' && isNonEmptyText(field(where, 'host'), MAX_HOST_NAME_LENGTH * 2));
}

/** The quit question for filled PDFs, or undefined when its rows exceed the overlay's bounds. Only main opens it. */
export function parseQuitPdfsRequest(pdfs: unknown): Extract<OverlayRequest, { kind: 'quitPdfs' }> | undefined {
  if (!Array.isArray(pdfs) || pdfs.length === 0 || pdfs.length > MAX_OVERLAY_ITEMS || !(pdfs as unknown[]).every(isQuitPdfRow)) return undefined;
  return { kind: 'quitPdfs', pdfs: (pdfs as QuitPdfRow[]).map((row) => ({ name: row.name, where: row.where.kind === 'folder' ? { kind: 'folder', path: row.where.path } : { kind: 'host', host: row.where.host } })) };
}

/** The quit question's answer as its asker acts on it: dismissed (Escape, the scrim, a withdrawn request) is cancel. */
export function quitPdfsChoice(answer: OverlayAnswer): 'cancel' | 'discard' | 'save' {
  return answer.kind === 'quitPdfs' ? answer.choice : 'cancel';
}

/** The git consent request (main/remote/git-credential-client.ts) within the overlay's bounds; undefined otherwise. */
export function parseGitCredentialConsentRequest(consent: GitCredentialConsent): Extract<OverlayRequest, { kind: 'gitCredentialConsent' }> | undefined {
  const { hostName, hostColor, credentialHost, targetHelper, forgeAccount } = consent;
  if (!isNonEmptyText(hostName, MAX_OVERLAY_LABEL_LENGTH) || !isNonEmptyText(credentialHost, MAX_CREDENTIAL_HOST_CHARS) || (hostColor !== undefined && !isHostColor(hostColor))) return undefined;
  if (forgeAccount !== undefined) {
    const { serverLabel, login, reason, repoPath } = forgeAccount;
    if (!isNonEmptyText(serverLabel, MAX_CREDENTIAL_HOST_CHARS) || !isNonEmptyText(login, MAX_OVERLAY_LABEL_LENGTH) || !GIT_CONSENT_FORGE_REASONS.includes(reason)
      || (repoPath !== undefined && !isNonEmptyText(repoPath, MAX_CONSENT_REPO_PATH_CHARS))) return undefined;
  }
  return {
    kind: 'gitCredentialConsent',
    hostName,
    ...(hostColor !== undefined ? { hostColor } : {}),
    credentialHost,
    targetHelper,
    // the repository path comes from the target's git request, so no hidden character may misstate the consent text
    ...(forgeAccount !== undefined ? {
      forgeAccount: {
        serverLabel: visibleText(forgeAccount.serverLabel),
        login: visibleText(forgeAccount.login),
        reason: forgeAccount.reason,
        ...(forgeAccount.repoPath !== undefined ? { repoPath: visibleText(forgeAccount.repoPath) } : {}),
      },
    } : {}),
  };
}

/** The consent answer as its asker acts on it: dismissed (Escape, the scrim, a withdrawn request) is Deny. */
export function gitCredentialConsentChoice(answer: OverlayAnswer): GitCredentialConsentChoice {
  return answer.kind === 'gitCredentialConsent' ? answer.choice : 'deny';
}

/**
 * The devcontainer confirmation (main/remote/containers/devcontainer-trust.ts) within the overlay's bounds; undefined otherwise,
 * which runs nothing.
 */
export function parseDevcontainerTrustRequest(request: DevcontainerTrustRequest): Extract<OverlayRequest, { kind: 'devcontainerTrust' }> | undefined {
  const { hostName, hostColor, folder, configPath, changed, items } = request;
  if ((hostName !== undefined && !isNonEmptyText(hostName, MAX_HOST_NAME_LENGTH * 2)) || (hostColor !== undefined && !isHostColor(hostColor))) return undefined;
  if (!isNonEmptyText(folder, MAX_REMOTE_PATH_LENGTH) || !isNonEmptyText(configPath, MAX_REMOTE_PATH_LENGTH) || typeof changed !== 'boolean') return undefined;
  if (!Array.isArray(items) || items.length > DEVCONTAINER_TRUST_FIELDS.length) return undefined;
  let values = 0;
  const entries: DevcontainerTrustEntry[] = [];
  for (const entry of items as readonly unknown[]) {
    if (!isRecord(entry) || Object.keys(entry).length !== 2) return undefined;
    const fieldName = field(entry, 'field');
    const listed = field(entry, 'values');
    if (!(DEVCONTAINER_TRUST_FIELDS as readonly unknown[]).includes(fieldName) || entries.some((other) => other.field === fieldName) || !Array.isArray(listed) || listed.length === 0) return undefined;
    values += listed.length;
    if (values > MAX_DEVCONTAINER_TRUST_VALUES) return undefined;
    const parsed: DevcontainerTrustValue[] = [];
    for (const value of listed as readonly unknown[]) {
      if (!isRecord(value)) return undefined;
      const text = field(value, 'text');
      const danger = field(value, 'danger');
      if (!Object.keys(value).every((key) => key === 'text' || key === 'danger') || !isNonEmptyText(text, MAX_DEVCONTAINER_TRUST_TEXT) || (danger !== undefined && danger !== 'privileged' && danger !== 'dockerSocket')) return undefined;
      parsed.push({ text, ...(danger !== undefined ? { danger } : {}) });
    }
    entries.push({ field: fieldName as DevcontainerTrustField, values: parsed });
  }
  return { kind: 'devcontainerTrust', ...(hostName !== undefined ? { hostName } : {}), ...(hostColor !== undefined ? { hostColor } : {}), folder, configPath, changed, items: entries };
}

/** The confirmation's answer as the trust gate takes it: only an explicit accept proceeds; dismissed (Escape, the scrim, a withdrawn request) refuses. */
export function devcontainerTrustAccepted(answer: OverlayAnswer): boolean {
  return answer.kind === 'devcontainerTrust' && answer.accept;
}

/** The certificate picker's request within the overlay's bounds, with unique row ids; undefined otherwise. */
export function parseClientCertificateRequest(site: string, certificates: readonly ClientCertificateRow[]): Extract<OverlayRequest, { kind: 'clientCertificate' }> | undefined {
  if (!isNonEmptyText(site, MAX_OVERLAY_LABEL_LENGTH) || certificates.length === 0 || certificates.length > MAX_OVERLAY_ITEMS) return undefined;
  const seconds = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value);
  const valid = certificates.every((row) => isNonEmptyText(row.id, MAX_OVERLAY_ID_LENGTH) && isText(row.subject, MAX_OVERLAY_LABEL_LENGTH) && isText(row.issuer, MAX_OVERLAY_LABEL_LENGTH)
    && seconds(row.validStart) && seconds(row.validExpiry) && typeof row.distinct === 'boolean');
  if (!valid || new Set(certificates.map((row) => row.id)).size !== certificates.length) return undefined;
  return { kind: 'clientCertificate', site, certificates: certificates.map(({ id, subject, issuer, validStart, validExpiry, distinct }) => ({ id, subject, issuer, validStart, validExpiry, distinct })) };
}

/** The picked row's id; undefined for Cancel, Escape or a withdrawn request. parseOverlayAnswer already refused any other id. */
export function clientCertificateChoice(answer: OverlayAnswer): string | undefined {
  return answer.kind === 'clientCertificate' ? answer.id : undefined;
}

const isOptionalFlag = (value: unknown): boolean => value === undefined || typeof value === 'boolean';

function parseForgeAccountOption(raw: unknown): RepoAccountOption | undefined {
  if (!isRecord(raw)) return undefined;
  const id = field(raw, 'id');
  const login = field(raw, 'login');
  const name = field(raw, 'name');
  const avatarKey = field(raw, 'avatarKey');
  const needsSignIn = field(raw, 'needsSignIn');
  const flags = ['checking', 'canPush', 'owner', 'ssoRequired', 'appNotApproved'] as const;
  if (!isNonEmptyText(id, MAX_OVERLAY_ID_LENGTH) || !isNonEmptyText(login, MAX_OVERLAY_LABEL_LENGTH) || typeof needsSignIn !== 'boolean') return undefined;
  if ((name !== undefined && !isText(name, MAX_OVERLAY_LABEL_LENGTH)) || (avatarKey !== undefined && !isAvatarKey(avatarKey))) return undefined;
  if (!flags.every((key) => isOptionalFlag(field(raw, key)))) return undefined;
  const set = Object.fromEntries(flags.flatMap((key) => (field(raw, key) === undefined ? [] : [[key, field(raw, key) as boolean]])));
  return { id, login: visibleText(login), ...(name ? { name: visibleText(name) } : {}), ...(avatarKey !== undefined ? { avatarKey } : {}), needsSignIn, ...set };
}

/** The ask-once rows within the overlay's bounds, with unique ids and a preselection among them; undefined otherwise. */
export function parseForgeChooseAccountRows(raw: ChooseAccountRows): ChooseAccountRows | undefined {
  const { requestId, accounts, checking, preselectId } = raw;
  if (!isNonEmptyText(requestId, MAX_OVERLAY_ID_LENGTH) || typeof checking !== 'boolean') return undefined;
  if (!Array.isArray(accounts) || accounts.length > MAX_OVERLAY_ITEMS) return undefined;
  const parsed = (accounts as readonly unknown[]).map(parseForgeAccountOption);
  if (!parsed.every((row): row is RepoAccountOption => row !== undefined) || new Set(parsed.map((row) => row.id)).size !== parsed.length) return undefined;
  if (preselectId !== undefined && !parsed.some((row) => row.id === preselectId)) return undefined;
  return { requestId, accounts: parsed, checking, ...(preselectId !== undefined ? { preselectId } : {}) };
}

/** The ask-once dialog (main/forge/forge-host.ts) within the overlay's bounds; undefined otherwise, which runs no git operation. */
export function parseForgeChooseAccountRequest(dialog: ForgeChooseAccountDialog): Extract<OverlayRequest, { kind: 'forgeChooseAccount' }> | undefined {
  const rows = parseForgeChooseAccountRows(dialog);
  const { projectKey, project, serverId, server, kind, repoPath, operation, where } = dialog;
  // a clone asks before its project exists, so it has no projectKey; a project key and a repository path are paths
  if (!rows || (projectKey !== undefined && !isNonEmptyText(projectKey, MAX_REMOTE_PATH_LENGTH * 2)) || !isNonEmptyText(serverId, MAX_OVERLAY_ID_LENGTH)) return undefined;
  if (!isNonEmptyText(project, MAX_OVERLAY_LABEL_LENGTH) || !isNonEmptyText(server, MAX_OVERLAY_LABEL_LENGTH) || !isNonEmptyText(repoPath, MAX_REMOTE_PATH_LENGTH)) return undefined;
  if ((kind !== 'github' && kind !== 'gitlab') || !FORGE_GIT_OPERATIONS.includes(operation)) return undefined;
  if (where !== undefined && (!isNonEmptyText(where.hostName, MAX_HOST_NAME_LENGTH * 2) || (where.color !== undefined && !isHostColor(where.color)))) return undefined;
  return {
    kind: 'forgeChooseAccount',
    dialog: {
      ...rows,
      ...(projectKey !== undefined ? { projectKey } : {}),
      project: visibleText(project),
      serverId,
      server: visibleText(server),
      kind,
      repoPath: visibleText(repoPath),
      operation,
      ...(where ? { where: { hostName: where.hostName, ...(where.color !== undefined ? { color: where.color } : {}) } } : {}),
    },
  };
}

/** The ask-once answer as forge-host acts on it: dismissed (Escape, the scrim, Cancel, a withdrawn request) cancels. */
export function forgeChooseAccountAnswer(answer: OverlayAnswer): ChooseAccountAnswer {
  if (answer.kind !== 'forgeChooseAccount') return { kind: 'cancelled' };
  return 'signIn' in answer ? { kind: 'signInAnother' } : { kind: 'account', accountId: answer.accountId };
}

export interface ForgeAccountAskerDeps {
  // undefined while no window holds an overlay
  readonly overlay: () => Pick<OverlayHost, 'request' | 'updateForgeChooseAccount'> | undefined;
  // where keyboard focus returns once the dialog closes
  readonly focused: () => WebContents | undefined;
  // brings the window forward before the dialog shows
  readonly reveal: () => void;
  readonly log: (line: string) => void;
}

/**
 * Ask once (the Choose account dialog) as main/forge/forge-host.ts asks it. chooseForgeAccount settles with the user's answer; a dialog that cannot
 * show cancels, so the git operation does not run, and an aborted signal withdraws it. pushForgeChooseAccountRows forwards the
 * access check's later rows to the open dialog of rows.requestId.
 */
export interface ForgeAccountAsker {
  chooseForgeAccount(dialog: ForgeChooseAccountDialog, signal: AbortSignal): Promise<ChooseAccountAnswer>;
  pushForgeChooseAccountRows(rows: ChooseAccountRows): void;
}

export function createForgeAccountAsker(deps: ForgeAccountAskerDeps): ForgeAccountAsker {
  return {
    async chooseForgeAccount(dialog, signal) {
      const request = parseForgeChooseAccountRequest(dialog);
      const overlay = deps.overlay();
      if (!request || !overlay) {
        deps.log(`[forge] the account question cannot show (${request ? 'no overlay' : 'past its bounds'}); the git operation does not run`);
        return { kind: 'cancelled' };
      }
      deps.reveal();
      try {
        return forgeChooseAccountAnswer(await overlay.request(request, deps.focused(), undefined, undefined, signal));
      } catch (err) {
        deps.log(`[forge] the account question did not show (${err instanceof Error ? err.message : String(err)}); the git operation does not run`);
        return { kind: 'cancelled' };
      }
    },
    pushForgeChooseAccountRows(rows) {
      deps.overlay()?.updateForgeChooseAccount(rows);
    },
  };
}

/** A message dialog main asks (D41) within the overlay's bounds, or undefined, when main asks with the OS message box instead. */
export function parseMessageRequest(raw: unknown): Extract<OverlayRequest, { kind: 'message' }> | undefined {
  if (!isRecord(raw) || field(raw, 'kind') !== 'message') return undefined;
  const severity = field(raw, 'severity');
  const message = field(raw, 'message');
  const detail = field(raw, 'detail');
  const actions = field(raw, 'actions');
  const cancelLabel = field(raw, 'cancelLabel');
  const defaultAction = field(raw, 'defaultAction');
  const preview = field(raw, 'preview');
  const wrapPreview = field(raw, 'wrapPreview');
  const address = field(raw, 'address');
  const checkbox = field(raw, 'checkbox');
  if (severity !== 'info' && severity !== 'warning' && severity !== 'danger') return undefined;
  if (!isNonEmptyText(message, MAX_OVERLAY_TEXT_LENGTH)) return undefined;
  if (cancelLabel !== undefined && !isNonEmptyText(cancelLabel, MAX_OVERLAY_LABEL_LENGTH)) return undefined;
  if (detail !== undefined && !isText(detail, MAX_OVERLAY_TEXT_LENGTH)) return undefined;
  if (!Array.isArray(actions) || actions.length > MAX_MESSAGE_ACTIONS) return undefined;
  if (!(actions as unknown[]).every((action) => isNonEmptyText(action, MAX_OVERLAY_LABEL_LENGTH))) return undefined;
  if (defaultAction !== undefined && !isIndexBelow(defaultAction, actions.length)) return undefined;
  // Without a Cancel button the first focus must land on an action.
  if (cancelLabel === undefined && (actions.length === 0 || defaultAction === undefined)) return undefined;
  if (preview !== undefined && !(wrapPreview === true ? isWrappingPreview(preview) : Array.isArray(preview) && preview.length <= MAX_MESSAGE_PREVIEW_LINES && (preview as unknown[]).every((line) => isText(line, MAX_OVERLAY_LABEL_LENGTH)))) return undefined;
  if (wrapPreview !== undefined && (wrapPreview !== true || preview === undefined)) return undefined;
  if (address !== undefined && !isNonEmptyText(address, MAX_MESSAGE_ADDRESS_LENGTH)) return undefined;
  const box = checkbox === undefined ? undefined : parseMessageCheckbox(checkbox);
  if (checkbox !== undefined && !box) return undefined;
  return {
    kind: 'message',
    severity,
    message,
    ...(detail !== undefined && detail !== '' ? { detail } : {}),
    actions: [...(actions as string[])],
    ...(cancelLabel !== undefined ? { cancelLabel } : {}),
    ...(defaultAction !== undefined ? { defaultAction } : {}),
    ...(preview !== undefined ? { preview: [...(preview as string[])] } : {}),
    ...(wrapPreview === true ? { wrapPreview } : {}),
    ...(address !== undefined ? { address } : {}),
    ...(box ? { checkbox: box } : {}),
  };
}

// A wrapping preview scrolls, so its characters together are bounded, each line's break counted, not its lines.
function isWrappingPreview(raw: unknown): boolean {
  if (!Array.isArray(raw) || raw.length > MAX_OVERLAY_TEXT_LENGTH || !(raw as unknown[]).every((line) => isText(line, MAX_OVERLAY_TEXT_LENGTH))) return false;
  return (raw as string[]).reduce((sum, line) => sum + line.length + 1, 0) <= MAX_OVERLAY_TEXT_LENGTH;
}

function parseMessageCheckbox(raw: unknown): MessageCheckbox | undefined {
  if (!isRecord(raw)) return undefined;
  const label = field(raw, 'label');
  const checked = field(raw, 'checked');
  return isNonEmptyText(label, MAX_OVERLAY_LABEL_LENGTH) && typeof checked === 'boolean' ? { label, checked } : undefined;
}

function parseNotificationsAnswer(raw: Record<string, unknown>): OverlayAnswer | undefined {
  const action = field(raw, 'action');
  const entryId = field(raw, 'entryId');
  if (!isNonEmptyText(entryId, MAX_OVERLAY_ID_LENGTH)) return undefined;
  if (action === 'open') return { kind: 'notifications', action: 'open', entryId };
  const index = field(raw, 'index');
  return action === 'answer' && typeof index === 'number' && Number.isInteger(index) && index >= 0 ? { kind: 'notifications', action: 'answer', entryId, index } : undefined;
}

function parseQuickOpenAnswer(raw: Record<string, unknown>): OverlayAnswer | undefined {
  const command = field(raw, 'command');
  if (command !== undefined) return isNonEmptyText(command, MAX_COMMAND_ID_LENGTH) && field(raw, 'pick') === undefined ? { kind: 'quickOpen', command } : undefined;
  const pick = field(raw, 'pick');
  if (pick === null) return { kind: 'quickOpen', pick: null };
  if (!isRecord(pick)) return undefined;
  const kind = field(pick, 'kind');
  const line = field(pick, 'line');
  const column = field(pick, 'column');
  const mention = field(pick, 'mention');
  const isPosition = (value: unknown): boolean => value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_EDITOR_LINE);
  if (!isPosition(line) || !isPosition(column) || (line === undefined && column !== undefined)) return undefined;
  const position = { ...(line !== undefined ? { line: line as number } : {}), ...(column !== undefined ? { column: column as number } : {}) };
  if (kind === 'path') {
    const authority = field(pick, 'authority');
    const filePath = field(pick, 'path');
    // the forms a path row holds, a realpath the host checked (resolveOutside or listOutside): a drive path or a POSIX one,
    // never a UNC or device path
    const absolute = isNonEmptyText(filePath, MAX_REMOTE_PATH_LENGTH) && !filePath.includes('\0') && (/^[A-Za-z]:[\\/]/.test(filePath) || (filePath.startsWith('/') && !filePath.startsWith('//')));
    if (!isNonEmptyText(authority, MAX_OVERLAY_ID_LENGTH) || !absolute || mention !== false) return undefined;
    return { kind: 'quickOpen', pick: { kind, authority, path: filePath, mention, ...position } };
  }
  const projectKey = field(pick, 'projectKey');
  const relativePath = field(pick, 'relativePath');
  if (kind !== 'project' || !isNonEmptyText(projectKey, MAX_OVERLAY_ID_LENGTH) || !isRelativeFilePath(relativePath) || typeof mention !== 'boolean') return undefined;
  return { kind: 'quickOpen', pick: { kind, projectKey, relativePath, mention, ...position } };
}

// The ref is checked against fresh options when the shell asks for the chat; here only its form.
function parseNewChatMenuAnswer(raw: Record<string, unknown>): OverlayAnswer | undefined {
  const choice = field(raw, 'choice');
  if (choice === 'plain') return Object.keys(raw).length === 2 ? { kind: 'newChatMenu', choice: 'plain' } : undefined;
  if (choice === 'continueInWorktree') {
    const worktreeId = field(raw, 'worktreeId');
    return Object.keys(raw).length === 3 && isWorktreeId(worktreeId) ? { kind: 'newChatMenu', choice, worktreeId } : undefined;
  }
  if (choice !== 'worktree' || Object.keys(raw).length !== 4) return undefined;
  const startRef = field(raw, 'startRef');
  const bringChanges = field(raw, 'bringChanges');
  // HEAD is a detached HEAD's option (D61); any other start ref is a branch's full refname.
  if (!(startRef === 'HEAD' || isFullRefName(startRef, ['refs/heads/', 'refs/remotes/'])) || typeof bringChanges !== 'boolean') return undefined;
  return { kind: 'newChatMenu', choice: 'worktree', startRef, bringChanges };
}

/** A worktree dialog's answer when it answers this dialog: its own choices, a bounded message, a path the dialog listed. */
export function parseWorktreeDialogAnswer(raw: Record<string, unknown>, request: WorktreeDialogRequest): WorktreeDialogAnswer | undefined {
  if (field(raw, 'dialog') !== request.dialog) return undefined;
  const choice = field(raw, 'choice');
  const keys = Object.keys(raw).length;
  switch (request.dialog) {
    case 'setupReview':
      return keys === 3 && (choice === 'run' || choice === 'skip') ? { dialog: 'setupReview', choice } : undefined;
    case 'delete': {
      const deleteBranch = field(raw, 'deleteBranch');
      const deleteChats = field(raw, 'deleteChats');
      const deleteArtifacts = field(raw, 'deleteArtifacts');
      if (keys !== 6 || (choice !== 'delete' && choice !== 'cancel') || typeof deleteBranch !== 'boolean' || typeof deleteChats !== 'boolean' || typeof deleteArtifacts !== 'boolean') return undefined;
      if (request.deleteBranchLocked && deleteBranch !== request.deleteBranchDefault) return undefined;
      // the dialog offers its chats only when it lists one, and their artifacts only with them
      if (deleteChats && request.chats.length === 0 && request.moreChats === 0) return undefined;
      if (deleteArtifacts && (!deleteChats || request.artifactCount === 0)) return undefined;
      return { dialog: 'delete', choice, deleteBranch, deleteChats, deleteArtifacts };
    }
    case 'mergeMessage': {
      const message = field(raw, 'message');
      if (keys !== 4 || (choice !== 'commit' && choice !== 'cancel') || !isText(message, MAX_WORKTREE_COMMIT_MESSAGE_CHARS)) return undefined;
      if (choice === 'commit' && message.trim() === '') return undefined;
      return { dialog: 'mergeMessage', choice, message };
    }
    case 'rewritten':
      return keys === 3 && (choice === 'rebase' || choice === 'apply' || choice === 'cancel') ? { dialog: 'rewritten', choice } : undefined;
    case 'refusal':
      return keys === 3 && choice === 'ok' ? { dialog: 'refusal', choice } : undefined;
    case 'handOffConfirm':
      return keys === 3 && (choice === 'move' || choice === 'cancel') ? { dialog: 'handOffConfirm', choice } : undefined;
    case 'leftovers': {
      if (choice === 'close') return keys === 3 ? { dialog: 'leftovers', choice } : undefined;
      const path = field(raw, 'path');
      const reason = request.items.find((item) => item.path === path)?.reason;
      // each action only for the finding it fits
      const fits = { prune: 'gitRecordOnly', reveal: 'unregistered', delete: 'noChat', keep: 'noChat' } as const;
      if (keys !== 4 || (choice !== 'prune' && choice !== 'reveal' && choice !== 'delete' && choice !== 'keep') || reason !== fits[choice]) return undefined;
      return { dialog: 'leftovers', choice, path: path as string };
    }
  }
}

/** The overlay's answer as a clean copy, when it answers this request; a menu answer must name one of its enabled items. */
export function parseOverlayAnswer(raw: unknown, request: OverlayRequest): OverlayAnswer | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  if (kind === 'dismissed') return { kind: 'dismissed' };
  if (kind === 'quickPickMany' && request.kind === 'quickPick') return parseQuickPickMany(raw, request);
  if (kind !== request.kind) return undefined;
  if (request.kind === 'menu') {
    const itemId = field(raw, 'itemId');
    return enabledMenuLeaf(request.items, itemId) ? { kind: 'menu', itemId: itemId as string } : undefined;
  }
  if (request.kind === 'confirm') {
    const confirmed = field(raw, 'confirmed');
    const checked = field(raw, 'checked');
    if (typeof confirmed !== 'boolean' || (request.option ? typeof checked !== 'boolean' : checked !== undefined)) return undefined;
    return { kind: 'confirm', confirmed, ...(typeof checked === 'boolean' ? { checked } : {}) };
  }
  if (request.kind === 'artifactExport') return parseArtifactExportAnswer(raw, request);
  if (request.kind === 'bundleImport') return parseBundleImportAnswer(raw, request);
  if (request.kind === 'settings') return field(raw, 'closed') === true ? { kind: 'settings', closed: true } : undefined;
  if (request.kind === 'commitFlyout') {
    const reason = field(raw, 'reason');
    return reason === 'escape' || reason === 'close' ? { kind: 'commitFlyout', reason } : undefined;
  }
  if (request.kind === 'cloneFromAccount') return field(raw, 'openAccounts') === true && Object.keys(raw).length === 2 ? { kind: 'cloneFromAccount', openAccounts: true } : undefined;
  if (request.kind === 'message') {
    const action = field(raw, 'action');
    const checked = field(raw, 'checked');
    if (request.checkbox ? typeof checked !== 'boolean' : checked !== undefined) return undefined;
    const box = typeof checked === 'boolean' ? { checked } : {};
    if (action === null) return { kind: 'message', action: null, ...box };
    return isIndexBelow(action, request.actions.length) ? { kind: 'message', action, ...box } : undefined;
  }
  if (request.kind === 'notifications') return parseNotificationsAnswer(raw);
  if (request.kind === 'quickOpen') return parseQuickOpenAnswer(raw);
  if (request.kind === 'newTerminal') {
    const profileId = field(raw, 'profileId');
    const projectKey = field(raw, 'projectKey');
    const reachable = request.projects.filter((project) => project.reachable);
    const projectOffered = projectKey === null ? reachable.length === 0 : reachable.some((project) => project.key === projectKey);
    // which shells were served for the project is the pick session's to check
    const profileShaped = profileId === null || isNonEmptyText(profileId, MAX_OVERLAY_ID_LENGTH);
    return projectOffered && profileShaped ? { kind: 'newTerminal', projectKey: projectKey as string | null, profileId: profileId as string | null } : undefined;
  }
  if (request.kind === 'quickPick') {
    const itemId = field(raw, 'itemId');
    const query = field(raw, 'query');
    if (request.pickMany || !isText(query, MAX_INPUT_VALUE_LENGTH)) return undefined;
    return request.items.some((item) => item.id === itemId && !item.info) ? { kind: 'quickPick', itemId: itemId as string, query } : undefined;
  }
  if (request.kind === 'input') {
    const value = parseInputAnswer(raw, request, { windows: process.platform === 'win32' });
    return value === undefined ? undefined : { kind: 'input', value };
  }
  if (request.kind === 'dropZones') {
    const slot = field(raw, 'slot');
    if (slot === null) return { kind: 'dropZones', slot: null };
    return (GRID_SLOTS as readonly unknown[]).includes(slot) ? { kind: 'dropZones', slot: slot as GridSlot } : undefined;
  }
  if (request.kind === 'newChatMenu') return parseNewChatMenuAnswer(raw);
  // the Connect dialog answers only dismissed, taken above, and a picker its path
  if (request.kind === 'connect') {
    const picked = field(raw, 'path');
    return request.pick && Object.keys(raw).length === 2 && isNonEmptyText(picked, MAX_REMOTE_PATH_LENGTH) ? { kind: 'connect', path: picked } : undefined;
  }
  if (request.kind === 'gitCredentialConsent') {
    const choice = field(raw, 'choice');
    return Object.keys(raw).length === 2 && (GIT_CREDENTIAL_CONSENT_CHOICES as readonly unknown[]).includes(choice) ? { kind: 'gitCredentialConsent', choice: choice as GitCredentialConsentChoice } : undefined;
  }
  if (request.kind === 'startFresh') {
    const confirmed = field(raw, 'confirmed');
    return Object.keys(raw).length === 2 && typeof confirmed === 'boolean' ? { kind: 'startFresh', confirmed } : undefined;
  }
  if (request.kind === 'allowYolo') {
    const allow = field(raw, 'allow');
    return Object.keys(raw).length === 2 && typeof allow === 'boolean' ? { kind: 'allowYolo', allow } : undefined;
  }
  if (request.kind === 'devcontainerTrust') {
    const accept = field(raw, 'accept');
    return Object.keys(raw).length === 2 && typeof accept === 'boolean' ? { kind: 'devcontainerTrust', accept } : undefined;
  }
  if (request.kind === 'clientCertificate') {
    const id = field(raw, 'id');
    return Object.keys(raw).length === 2 && request.certificates.some((row) => row.id === id && row.distinct) ? { kind: 'clientCertificate', id: id as string } : undefined;
  }
  if (request.kind === 'forgeChooseAccount') {
    if (Object.keys(raw).length !== 2) return undefined;
    if (field(raw, 'signIn') === true) return { kind: 'forgeChooseAccount', signIn: true };
    const accountId = field(raw, 'accountId');
    if (accountId === null) return { kind: 'forgeChooseAccount', accountId: null };
    return request.dialog.accounts.some((row) => row.id === accountId) ? { kind: 'forgeChooseAccount', accountId: accountId as string } : undefined;
  }
  if (request.kind === 'closeRemote') {
    const choice = field(raw, 'choice');
    const dontAskAgain = field(raw, 'dontAskAgain');
    if (Object.keys(raw).length !== 3 || typeof dontAskAgain !== 'boolean') return undefined;
    if (choice === 'cancel') return dontAskAgain ? undefined : { kind: 'closeRemote', choice, dontAskAgain };
    return choice === 'keep' || choice === 'stop' ? { kind: 'closeRemote', choice, dontAskAgain } : undefined;
  }
  if (request.kind === 'quitPdfs') {
    const choice = field(raw, 'choice');
    return Object.keys(raw).length === 2 && (choice === 'cancel' || choice === 'discard' || choice === 'save') ? { kind: 'quitPdfs', choice } : undefined;
  }
  if (request.kind === 'refPicker') {
    if (Object.keys(raw).length !== 2) return undefined;
    const choice = parseRefChoice(field(raw, 'choice'), new Set(request.refs.map((ref) => ref.id)));
    return choice === undefined ? undefined : { kind: 'refPicker', choice };
  }
  if (request.kind === 'worktreeDialog') {
    const answer = parseWorktreeDialogAnswer(raw, request);
    return answer && { kind: 'worktreeDialog', ...answer };
  }
  // Publish answers only dismissed, taken above
  if (request.kind === 'forgePublish') return undefined;
  if (request.kind === 'forgeFork') return field(raw, 'openMergeRequest') === true && Object.keys(raw).length === 2 ? { kind: 'forgeFork', openMergeRequest: true } : undefined;
  if (request.kind === 'forgeProtectedBranch') return field(raw, 'openMergeRequest') === true && Object.keys(raw).length === 2 ? { kind: 'forgeProtectedBranch', openMergeRequest: true } : undefined;
  if (request.kind === 'starGroupEditor') {
    const name = field(raw, 'name');
    const color = field(raw, 'color');
    return Object.keys(raw).length === 3 && isStarGroupName(name) && isTagColor(color) ? { kind: 'starGroupEditor', name, color } : undefined;
  }
  if (request.kind === 'projectLook') {
    const look = field(raw, 'look');
    if (Object.keys(raw).length !== 2) return undefined;
    if (look === null) return { kind: 'projectLook', look: null };
    const checked = checkProjectLook(look);
    return checked ? { kind: 'projectLook', look: checked } : undefined;
  }
  const tag = field(raw, 'tag');
  const color = field(raw, 'color');
  if (tag === null) return color === undefined ? { kind: 'tagPicker', tag: null } : undefined;
  if (!isTag(tag) || (color !== undefined && !isTagColor(color))) return undefined;
  return { kind: 'tagPicker', tag: tag.trim(), ...(color !== undefined ? { color } : {}) };
}

/** What a box's browse button does in main: the box's new value from the current one, or undefined to leave it as it is. */
export type InputBrowseHandler = (value: string) => Promise<InputBrowseResult | undefined>;

// An input request as main's flows ask it: its browse button carries the handler main keeps and never sends.
export type AskInputRequest = Omit<InputRequest, 'browse'> & { readonly browse?: { readonly tooltip: string; readonly pick: InputBrowseHandler } };

/**
 * Asks for a line of text in the overlay's QuickInput; resolves the value, or undefined for Escape, when it cannot ask, or once
 * signal aborts, which withdraws the box.
 */
export type AskInput = (request: AskInputRequest, signal?: AbortSignal) => Promise<string | undefined>;

export interface InputOverlay {
  request(request: OverlayRequest, returnFocus: WebContents | undefined, shown?: () => void, browse?: InputBrowseHandler): Promise<OverlayAnswer>;
  dismiss(kind: OverlayRequest['kind']): void;
}

export interface InputAskerDeps {
  // undefined while no window holds an overlay
  readonly overlay: () => InputOverlay | undefined;
  // where keyboard focus returns once the box closes
  readonly focused: () => WebContents | undefined;
  // the box could not show (no overlay, a failed page, a request beyond its bounds); the caller tells the user, since unlike a
  // question (D41) a text box has no OS fallback
  readonly unavailable: () => void;
  readonly log: (line: string) => void;
}

/**
 * The QuickInput asker main's flows use (plan AD4). The answer passed parseOverlayAnswer, which re-runs the request's
 * validation kind, so a value the overlay should have refused never reaches the caller: the request settles dismissed.
 */
export function createInputAsker(deps: InputAskerDeps): AskInput {
  return async ({ browse, ...input }, signal) => {
    if (signal?.aborted) return undefined;
    const request = parseInputRequest({ ...input, ...(browse ? { browse: { tooltip: browse.tooltip } } : {}), kind: 'input' });
    const overlay = deps.overlay();
    if (!request || !overlay) {
      deps.log(`[input] ${request ? 'no overlay to ask in' : 'the request exceeds the overlay bounds'}; nothing asked`);
      deps.unavailable();
      return undefined;
    }
    // one box shows at a time, so the open input request is this one
    const withdraw = (): void => overlay.dismiss('input');
    signal?.addEventListener('abort', withdraw, { once: true });
    let answer: OverlayAnswer;
    try {
      answer = await overlay.request(request, deps.focused(), undefined, browse?.pick);
    } catch (err) {
      deps.log(`[input] the overlay could not ask (${err instanceof Error ? err.message : String(err)})`);
      deps.unavailable();
      return undefined;
    } finally {
      signal?.removeEventListener('abort', withdraw);
    }
    return answer.kind === 'input' && !signal?.aborted ? answer.value : undefined;
  };
}

/** Asks a quick pick in the overlay; resolves the picked id and the filter text as typed, or undefined for Escape or when it cannot ask. */
export type AskQuickPick = (placeholder: string, items: readonly unknown[]) => Promise<{ readonly id: string; readonly query: string } | undefined>;

export interface QuickPickAskerDeps {
  // undefined while no window holds an overlay
  readonly overlay: () => InputOverlay | undefined;
  // where keyboard focus returns once the list closes
  readonly focused: () => WebContents | undefined;
  // the list could not show (no overlay, a failed page, a malformed request); the caller tells the user
  readonly unavailable: () => void;
  // the list is past fitsQuickPick's bounds, which asking again cannot change; the caller tells the user
  readonly tooLarge: () => void;
  readonly log: (line: string) => void;
}

/** The quick pick asker main's flows use; like the QuickInput asker it settles every failure here, telling the user once. */
export function createQuickPickAsker(deps: QuickPickAskerDeps): AskQuickPick {
  return async (placeholder, items) => {
    const answer = await askQuickPick(deps, placeholder, items, undefined);
    return answer?.kind === 'quickPick' ? { id: answer.itemId, query: answer.query } : undefined;
  };
}

/** Asks a pickMany quick pick; resolves the picked ids in the items' order, or undefined for Escape or when it cannot ask. */
export type AskQuickPickMany = (placeholder: string, items: readonly unknown[], max: number) => Promise<readonly string[] | undefined>;

/** The multi-select quick pick asker, settling every failure as createQuickPickAsker does. */
export function createQuickPickManyAsker(deps: QuickPickAskerDeps): AskQuickPickMany {
  return async (placeholder, items, max) => {
    const answer = await askQuickPick(deps, placeholder, items, { max });
    return answer?.kind === 'quickPickMany' ? answer.itemIds : undefined;
  };
}

async function askQuickPick(deps: QuickPickAskerDeps, placeholder: string, items: readonly unknown[], pickMany: { readonly max: number } | undefined): Promise<OverlayAnswer | undefined> {
  const overlay = deps.overlay();
  if (!fitsQuickPick(items)) {
    deps.log(`[quick pick] ${items.length} items exceed the overlay's bounds; nothing asked`);
    deps.tooLarge();
    return undefined;
  }
  const request = parseQuickPickRequest(placeholder, items, pickMany);
  if (!request || !overlay) {
    deps.log(`[quick pick] ${request ? 'no overlay to ask in' : 'the request is malformed'}; nothing asked`);
    deps.unavailable();
    return undefined;
  }
  try {
    return await overlay.request(request, deps.focused());
  } catch (err) {
    deps.log(`[quick pick] the overlay could not ask (${err instanceof Error ? err.message : String(err)})`);
    deps.unavailable();
    return undefined;
  }
}

// The pages the overlay bundle runs as: the overlay at OVERLAY_PAGE_URL, the notifier and the theme editor dock.
export type OverlayBundlePage = 'overlay' | 'notifier' | 'themeEditor';

/** A page of the overlay bundle under a fresh script nonce; only the overlay page, whose settings modal runs Monaco, allows workers. */
export function overlayHtml(theme: PanelTheme, lang: ShellLocale, page: OverlayBundlePage): string {
  const nonce = randomBytes(16).toString('base64');
  const assets = `${APP_ORIGIN}/desktop-shell/assets`;
  const workers = page === 'overlay' ? ` worker-src ${assets}/;` : '';
  return `<!DOCTYPE html>
<html lang="${lang}"${theme.reducedMotion ? ' data-reduced-motion' : ''} data-file-icon-theme="${theme.fileIconTheme}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${APP_ORIGIN} 'unsafe-inline'; script-src 'nonce-${nonce}';${workers} font-src ${APP_ORIGIN}; img-src ${APP_ORIGIN} data:; base-uri 'none'; form-action 'none';">
  <link href="${assets}/overlay.css" rel="stylesheet">
  <style id="${HOST_THEME_STYLE_ID}">${theme.css}</style>
  <style id="${HOST_TRUSTED_STYLE_ID}">${theme.trustedCss}</style>
  <title>Damocles</title>
</head>
<body class="vscode-${theme.kind}" data-vscode-theme-kind="vscode-${theme.kind}">
  <div id="app"></div>
  <script nonce="${nonce}" type="module" src="${assets}/overlay.js"></script>
</body>
</html>`;
}

// A request as its caller made it, held, waiting or open; one put back to wait keeps all of it.
interface PendingRequest {
  // a waiting commit card's takes the shell's updates and moves
  request: OverlayRequest;
  readonly returnFocus: WebContents | undefined;
  readonly shown: (() => void) | undefined;
  // an input request's browse button
  readonly browse: InputBrowseHandler | undefined;
  // pushes addressed to it while the page has not shown it, kept when it goes back to wait
  readonly pushes: Array<{ readonly channel: string; readonly payload: unknown }>;
  readonly resolve: (answer: OverlayAnswer) => void;
  readonly reject: (err: Error) => void;
}

interface OpenRequest {
  readonly id: string;
  // a commit card's take each update, and a new card's when it opens in this one's place
  request: OverlayRequest;
  pending: PendingRequest;
  // its browse handler is running, so a second call shows no second dialog
  browsing: boolean;
  readonly sentAt: number;
  cancelAckDeadline: (() => void) | undefined;
  acknowledgedAt: number | undefined;
  shownAt: number | undefined;
}

// none: no page, and none is loading (before the first load, or a page left dead)
type PageState = 'none' | 'loading' | 'loaded';

// Main's questions, which only main asks: they stack above whatever is open, and only their own answer closes them.
function stacks(request: OverlayRequest): boolean {
  return request.kind === 'message' || request.kind === 'worktreeDialog' || request.kind === 'closeRemote' || request.kind === 'replaceKeys' || request.kind === 'startFresh' || request.kind === 'quitPdfs' || request.kind === 'gitCredentialConsent' || request.kind === 'devcontainerTrust' || request.kind === 'allowYolo' || request.kind === 'forgeChooseAccount' || request.kind === 'forgePublish' || request.kind === 'forgeFork' || request.kind === 'forgeProtectedBranch';
}

interface PendingRaster {
  readonly width: number;
  readonly height: number;
  readonly resolve: (png: Buffer | undefined) => void;
  readonly cancelDeadline: () => void;
}

/**
 * The window's top-most view: menus, dialogs and the settings modal drawn above every other view (plan AD1). It is
 * hidden, or covers the whole content area while a popup is open, or only the Graph's commit card while that is open alone
 * (`panel`); toasts show in the desktop popup window (D52). Main's questions (`stacks`) stack above whatever is on screen;
 * any other new request dismisses every open request except those, and while one of them is open it waits instead, shown
 * once the last of them settles. Every other request closes an open commit card first, and a new card takes its place.
 */
export class OverlayHost {
  readonly view: WebContentsView;
  private readonly deps: OverlayHostDeps;
  private readonly sendHandlers: Array<[string, (event: IpcMainEvent, ...args: unknown[]) => void]> = [];
  // the page's requests main is still answering
  private readonly answering = new Set<Promise<unknown>>();
  // in the order they opened
  private open: OpenRequest[] = [];
  // what a popup asks an open request of the kind before it dismisses it (guardLeave)
  private readonly leaveGuards = new Map<OverlayRequest['kind'], () => Promise<boolean>>();
  // main's questions made while the page loads or navigates, in the order they were made
  private held: PendingRequest[] = [];
  // The newest request that is not a question and not open: the page loads or navigates, or a question's scrim would cover it.
  private waiting: PendingRequest | undefined;
  // where keyboard focus returns when the last open popup closes; never the overlay itself
  private returnFocus: WebContents | undefined;
  // The open commit card's: where focus returns when it closes, only if the overlay held focus then, and its rect in shell
  // CSS px, which the panel takes as its bounds; undefined until the page placed it, and the view stays hidden until then.
  private panelReturn: WebContents | undefined;
  private panelRect: OverlayRect | undefined;
  // the shell asked for focus before the card was on screen; it takes focus once placed
  private panelFocusAsked = false;
  private currentMode: OverlayMode = 'hidden';
  private page: PageState = 'none';
  // A main-frame, cross-document navigation started and has neither committed nor stopped: requests stay held until it does.
  private navigating = false;
  private crashes: number[] = [];
  private disposed = false;
  private readonly rasters = new Map<string, PendingRaster>();
  // ids of requests that missed their deadline: a page's first draw can outlast it while it loads fonts under startup load
  private readonly lateRasters = new Set<string>();
  // only the first late answer since the page loaded asks for a redraw, so a page that is always slow cannot loop
  private lateAnswered = false;
  // The first popup shown since the page loaded is logged with its times: a cold first render is the slowest.
  private coldShow = false;
  // the last theme main pushed; a page that was loading drops the push and gets it again once it has loaded
  private theme: PanelTheme | undefined;
  private readonly onResize = (): void => this.applyMode();

  constructor(deps: OverlayHostDeps) {
    this.deps = deps;
    this.view = new WebContentsView({
      webPreferences: {
        preload: deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        // Loading the overlay page must not move keyboard focus out of the chat.
        focusOnNavigation: false,
      },
    });
    // a theme's export reads installed font files through queryLocalFonts()
    registerLocalFontsContents(this.view.webContents);
    this.view.setBackgroundColor(TRANSPARENT);
    this.view.setVisible(false);
    deps.window.contentView.addChildView(this.view);
    deps.window.on('resize', this.onResize);

    this.handle(OVERLAY_CHANNELS.getState, () => this.deps.state());
    // The native dialog a browse handler shows takes keyboard focus, so the overlay takes it back for the box, as a request
    // does: at once while the window is focused, else once it activates. The page is untrusted, so a call while the handler
    // runs answers null rather than stack a second dialog.
    this.handleWhileOpen(OVERLAY_CHANNELS.inputBrowse, () => this.isOpen('input'), async (raw): Promise<InputBrowseResult | null> => {
      const value = parseBrowseCall(raw);
      const open = this.open.find((entry) => entry.request.kind === 'input');
      const browse = open?.pending.browse;
      if (!open || !browse || open.browsing) return null;
      open.browsing = true;
      let result: InputBrowseResult | undefined;
      try {
        result = await browse(value);
      } finally {
        open.browsing = false;
      }
      if (!this.open.includes(open)) return null;
      if (this.deps.window.isFocused()) this.focus();
      else this.deps.awaitActivation();
      if (!result) return null;
      const valueSelection = result.valueSelection === undefined ? undefined : parseValueSelection(result.valueSelection, result.value.length);
      if (result.value.length > MAX_INPUT_VALUE_LENGTH || (result.valueSelection !== undefined && !valueSelection)) {
        this.deps.log('[overlay] a browse result exceeds the input bounds; the box is left as it is');
        return null;
      }
      return { value: result.value, ...(valueSelection ? { valueSelection } : {}) };
    });
    this.on(OVERLAY_CHANNELS.ack, (requestId) => {
      const open = this.openById(requestId);
      if (!open || open.acknowledgedAt !== undefined) return;
      open.cancelAckDeadline?.();
      open.cancelAckDeadline = undefined;
      open.acknowledgedAt = Date.now();
    });
    // Never deadlined: an acknowledged page is alive, and its first render can take seconds on a cold or starved renderer.
    this.on(OVERLAY_CHANNELS.shown, (requestId) => {
      const open = this.openById(requestId);
      if (!open || open.acknowledgedAt === undefined || open.shownAt !== undefined) return;
      open.shownAt = Date.now();
      if (this.coldShow) {
        this.coldShow = false;
        this.deps.log(`[overlay] the first request since the page loaded (${open.request.kind}) was acknowledged in ${open.acknowledgedAt - open.sentAt} ms of ${OVERLAY_ACK_TIMEOUT_MS} and shown in ${open.shownAt - open.sentAt} ms`);
      }
      for (const { channel, payload } of open.pending.pushes.splice(0)) this.post(channel, payload);
      open.pending.shown?.();
    });
    this.on(OVERLAY_CHANNELS.answer, (requestId, raw) => {
      const open = this.openById(requestId);
      if (!open) {
        this.deps.log('[overlay] ignoring an answer to a request that is not open');
        return;
      }
      const answer = parseOverlayAnswer(raw, open.request);
      // The overlay closed its popup before answering, so a malformed answer must not leave the window covered.
      if (!answer) this.deps.log(`[overlay] a malformed ${open.request.kind} answer dismisses the request`);
      this.settle(open, answer ?? { kind: 'dismissed' });
    });
    this.on(OVERLAY_CHANNELS.rasterized, (id, raw) => {
      const pending = typeof id === 'string' ? this.rasters.get(id) : undefined;
      if (!pending) {
        if (typeof id === 'string' && this.lateRasters.delete(id)) {
          if (this.lateAnswered) return;
          this.lateAnswered = true;
          this.deps.log('[overlay] the overlay rasterized an image after its deadline; drawing again');
          this.deps.canRasterize();
          return;
        }
        this.deps.log('[overlay] ignoring a rasterized image main did not ask for');
        return;
      }
      this.rasters.delete(id as string);
      pending.cancelDeadline();
      const png = raw === null ? undefined : validPng(raw, pending.width, pending.height, MAX_RASTER_PNG_BYTES);
      if (raw !== null && !png) this.deps.log(`[overlay] refused a rasterized image that is not one ${pending.width}x${pending.height} PNG`);
      pending.resolve(png);
    });

    const contents = this.view.webContents;
    // The page state flips only at commit, so a request made between a navigation's start and its commit would reach the
    // document it replaces and be rejected at the commit; it is held instead. Open requests stay open: that document can
    // still answer them.
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument && this.page !== 'none') this.navigating = true;
    });
    // A reload by any route commits a new document that holds none of the old page's popups or drawings.
    contents.on('did-navigate', () => {
      this.navigating = false;
      const reloaded = this.page === 'loaded';
      this.page = 'loading';
      if (!reloaded) return;
      this.deps.log('[overlay] the page reloaded');
      this.failAll(new Error('The overlay page reloaded'));
      this.dropRasters();
    });
    // Electron emits it after a failed load too (electron/electron#5128), so it counts only while a page loads.
    contents.on('did-finish-load', () => {
      if (this.page !== 'loading') return;
      this.page = 'loaded';
      this.coldShow = true;
      if (this.theme) this.send(OVERLAY_CHANNELS.theme, this.theme);
      this.lateRasters.clear();
      this.lateAnswered = false;
      this.deps.canRasterize();
      if (!this.navigating) this.sendHeld();
    });
    // A started navigation that stopped without committing (stopped, blocked by will-navigate, a 204, a download) leaves the
    // page it started from; a dead renderer's stop is left to render-process-gone and its reload.
    contents.on('did-stop-loading', () => {
      if (!this.navigating || !rendererAlive(contents)) return;
      this.navigating = false;
      if (this.page === 'loaded') this.sendHeld();
    });
    contents.on('did-fail-load', (_event, errorCode: number, _description, _url, isMainFrame: boolean) => {
      if (!mainFrameLoadFailed(errorCode, isMainFrame) || (this.page !== 'loading' && !this.navigating)) return;
      this.page = 'none';
      this.navigating = false;
      this.deps.log(`[overlay] the page did not load (${errorCode})`);
      const failed = new Error('The overlay page did not load');
      this.failAll(failed);
      this.failHeld(failed);
      this.dropRasters();
    });
    contents.on('render-process-gone', (_event, details) => {
      this.page = 'none';
      this.navigating = false;
      this.deps.log(`[overlay] renderer gone (${details.reason})`);
      const stopped = new Error('The overlay page stopped');
      this.failAll(stopped);
      this.dropRasters();
      this.applyMode();
      if (this.disposed || details.reason === 'clean-exit') {
        this.failHeld(stopped);
        return;
      }
      const now = Date.now();
      this.crashes = [...this.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
      if (this.crashes.length > MAX_CRASHES_IN_WINDOW) {
        this.deps.log(`[overlay] crashed ${this.crashes.length} times within ${CRASH_WINDOW_MS / 1000} s; not reloading it`);
        this.failHeld(stopped);
        return;
      }
      this.load();
    });
  }

  get mode(): OverlayMode {
    return this.currentMode;
  }

  // A closing window destroys the view before its last blur events ask, and reading a destroyed view's webContents throws.
  get focused(): boolean {
    return !this.disposed && !this.deps.window.isDestroyed() && !this.view.webContents.isDestroyed() && this.view.webContents.isFocused();
  }

  // Whether a request of this kind is on screen, for channels that act only while their popup shows.
  isOpen(kind: OverlayRequest['kind']): boolean {
    return this.open.some((entry) => entry.request.kind === kind);
  }

  // Whether a request of this kind waits, not yet sent to the page, behind a question or a page load.
  isWaiting(kind: OverlayRequest['kind']): boolean {
    return this.waiting?.request.kind === kind;
  }

  /** The newest open request of this kind, for a channel that answers for it (the New menu's options, a dialog's Generate). */
  openRequestOf<K extends OverlayRequest['kind']>(kind: K): Extract<OverlayRequest, { kind: K }> | undefined {
    return [...this.open].reverse().find((entry) => entry.request.kind === kind)?.request as Extract<OverlayRequest, { kind: K }> | undefined;
  }

  load(): void {
    this.page = 'loading';
    this.navigating = false;
    loadAppPage(this.view.webContents, OVERLAY_PAGE_URL).catch((err: unknown) => {
      this.deps.log(`[overlay] failed to load: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * Resolves at once while a page is loaded, a navigation of it included, since request() holds for the next page; else
   * on the next did-finish-load, which Electron also emits after a failed load, when request() then refuses.
   */
  whenLoaded(): Promise<void> {
    if (this.page === 'loaded') return Promise.resolve();
    return new Promise((resolve) => this.view.webContents.once('did-finish-load', () => resolve()));
  }

  /**
   * Shows a validated popup and resolves with the user's answer; a request made while the page loads waits for it. Rejects
   * when no page is loaded or loading, or the page misses the OVERLAY_ACK_TIMEOUT_MS acknowledgement, crashes, reloads or
   * fails to load; `shown` runs once the overlay has rendered it. Focus returns to returnFocus once every open request has
   * closed. An aborted signal withdraws this request alone: it settles dismissed and closes in the page. A request that is
   * not one of main's questions, made while one is open, waits until the last of them settles; one the page has not shown
   * yet goes back to wait when a question opens.
   */
  request(request: OverlayRequest, returnFocus: WebContents | undefined, shown?: () => void, browse?: InputBrowseHandler, signal?: AbortSignal): Promise<OverlayAnswer> {
    if (signal?.aborted) return Promise.resolve({ kind: 'dismissed' });
    if (this.disposed || this.page === 'none' || this.view.webContents.isDestroyed()) {
      return Promise.reject(new Error('The overlay is not available'));
    }
    return new Promise<OverlayAnswer>((resolve, reject) => {
      const withdraw = (): void => this.withdraw(pending);
      const detach = (): void => signal?.removeEventListener('abort', withdraw);
      const pending: PendingRequest = {
        request,
        returnFocus,
        shown,
        browse,
        pushes: [],
        resolve: (answer) => {
          detach();
          resolve(answer);
        },
        reject: (err) => {
          detach();
          reject(err);
        },
      };
      signal?.addEventListener('abort', withdraw, { once: true });
      const guard = stacks(request) ? undefined : this.openGuard();
      if (!guard) {
        this.place(pending);
        return;
      }
      // the open popup's page answers whether it may go; one that stays drops this request instead
      void guard().catch(() => true).then((leave) => {
        if (signal?.aborted || !leave) pending.resolve({ kind: 'dismissed' });
        else if (this.disposed || this.page === 'none' || this.view.webContents.isDestroyed()) pending.reject(new Error('The overlay is not available'));
        else this.place(pending);
      });
    });
  }

  /**
   * While a request of `kind` is open, a popup that would dismiss it first awaits `ask`: false keeps it open and settles the
   * new popup dismissed. Main's questions stack over it and never ask.
   */
  guardLeave(kind: OverlayRequest['kind'], ask: () => Promise<boolean>): void {
    this.leaveGuards.set(kind, ask);
  }

  private openGuard(): (() => Promise<boolean>) | undefined {
    const guarded = this.open.find((entry) => this.leaveGuards.has(entry.request.kind));
    return guarded && this.leaveGuards.get(guarded.request.kind);
  }

  /** Every open, held or waiting request of `kind` settles as dismissed, an open one closing in the page: its window closes, or its asker withdrew it. */
  dismiss(kind: OverlayRequest['kind']): void {
    const held = this.held.filter((entry) => entry.request.kind === kind);
    this.held = this.held.filter((entry) => entry.request.kind !== kind);
    for (const entry of held) entry.resolve({ kind: 'dismissed' });
    const waiting = this.waiting;
    if (waiting?.request.kind === kind) {
      this.waiting = undefined;
      waiting.resolve({ kind: 'dismissed' });
    }
    const dismissed = this.open.filter((entry) => entry.request.kind === kind);
    if (dismissed.length === 0) return;
    for (const open of dismissed) this.settle(open, { kind: 'dismissed' }, { keepFocus: true });
    this.applyMode();
  }

  // One request settles dismissed, closing in the page if open; dismiss(kind) would also close another of its kind, such as an unrelated question.
  private withdraw(pending: PendingRequest): void {
    if (this.waiting === pending) {
      this.waiting = undefined;
      pending.resolve({ kind: 'dismissed' });
      return;
    }
    if (this.held.includes(pending)) {
      this.held = this.held.filter((entry) => entry !== pending);
      pending.resolve({ kind: 'dismissed' });
      return;
    }
    const open = this.open.find((entry) => entry.pending === pending);
    if (!open) return;
    this.settle(open, { kind: 'dismissed' }, { keepFocus: true });
    this.applyMode();
  }

  /** Gives the open popups keyboard focus; nothing while none is open, or while only the commit card is (focusCommitFlyout). */
  focus(): void {
    if (this.currentMode !== 'full' || this.disposed || this.view.webContents.isDestroyed()) return;
    this.view.webContents.focus();
  }

  /** The open commit card, or undefined. */
  openCommitFlyout(): Extract<OverlayRequest, { kind: 'commitFlyout' }> | undefined {
    return this.flyout()?.request;
  }

  /**
   * The shell's update of the open card, or of the waiting one, whose request it replaces; dropped and logged unless it is of
   * that card's repository and commit.
   */
  updateCommitFlyout(update: CommitFlyoutRequest): void {
    const open = this.flyout();
    if (open && sameCard(open.request, update)) {
      open.request = { kind: 'commitFlyout', ...update };
      this.send(OVERLAY_CHANNELS.commitFlyoutUpdate, update);
      return;
    }
    const waiting = this.waiting;
    if (waiting?.request.kind === 'commitFlyout' && sameCard(waiting.request, update)) {
      waiting.request = { kind: 'commitFlyout', ...update };
      return;
    }
    this.deps.log('[overlay] dropped an update of a commit card that is not open');
  }

  /** The shell's moved anchor of the open or waiting card, its view unchanged; dropped and logged as an update is. */
  moveCommitFlyout(move: CommitFlyoutMove): void {
    const open = this.flyout();
    if (open && sameCard(open.request, move)) {
      open.request = { ...open.request, anchor: move.anchor };
      this.send(OVERLAY_CHANNELS.commitFlyoutMove, move);
      return;
    }
    const waiting = this.waiting;
    if (waiting?.request.kind === 'commitFlyout' && sameCard(waiting.request, move)) {
      waiting.request = { ...waiting.request, anchor: move.anchor };
      return;
    }
    this.deps.log('[overlay] dropped a move of a commit card that is not open');
  }

  /** Closes the open or waiting commit card; nothing while there is none. */
  closeCommitFlyout(reason: Extract<CommitFlyoutCloseReason, 'cleared' | 'focusLost'>): void {
    const waiting = this.waiting;
    if (waiting?.request.kind === 'commitFlyout') {
      this.waiting = undefined;
      waiting.resolve({ kind: 'commitFlyout', reason });
    }
    const open = this.flyout();
    if (!open) return;
    this.settle(open, { kind: 'commitFlyout', reason }, { keepFocus: true });
    this.applyMode();
  }

  /** The card's rect in shell CSS px; the panel takes it, cut to the window, as its bounds and shows. Only for an open card. */
  placeCommitFlyout(rect: OverlayRect): void {
    if (!this.flyout()) return;
    this.panelRect = rect;
    this.applyMode();
    if (!this.panelFocusAsked || this.currentMode !== 'panel' || !this.view.getVisible()) return;
    this.panelFocusAsked = false;
    this.focusCommitFlyout();
  }

  /** Keyboard focus into the open card, which then focuses its first control; asked before the card is on screen, once it is. */
  focusCommitFlyout(): void {
    if (this.currentMode !== 'panel' || this.view.webContents.isDestroyed()) {
      this.deps.log('[overlay] not focusing a commit card that is not open');
      return;
    }
    if (!this.view.getVisible()) {
      this.panelFocusAsked = true;
      return;
    }
    this.view.webContents.focus();
    this.send(OVERLAY_CHANNELS.commitFlyoutFocus, {});
  }

  /**
   * Keyboard focus leaves the open card for the page that asked for it, the card left open; false when the card did not hold
   * it. That page moves its own focus on from there.
   */
  leaveCommitFlyout(): boolean {
    if (this.currentMode !== 'panel' || !this.focused) return false;
    const target = this.panelReturn;
    if (target && !target.isDestroyed()) target.focus();
    else this.deps.focusOutside();
    return true;
  }

  private flyout(): CommitFlyoutOpen | undefined {
    return this.open.find((entry): entry is CommitFlyoutOpen => entry.request.kind === 'commitFlyout');
  }

  /**
   * Has the overlay page draw main's art and resolves with its PNG once validPng accepts it; undefined when the page is not
   * loaded, crashes, answers null or a malformed image, or misses RASTER_TIMEOUT_MS.
   */
  rasterize(art: RasterArt): Promise<Buffer | undefined> {
    if (this.disposed || this.page !== 'loaded' || this.view.webContents.isDestroyed() || this.view.webContents.isCrashed() || this.rasters.size >= MAX_PENDING_RASTERS) {
      return Promise.resolve(undefined);
    }
    const id = randomUUID();
    return new Promise((resolve) => {
      const cancelDeadline = tickDeadline(RASTER_TIMEOUT_MS, () => {
        if (!this.rasters.delete(id)) return;
        this.deps.log(`[overlay] the overlay did not rasterize an image within ${RASTER_TIMEOUT_MS} ms`);
        this.lateRasters.add(id);
        for (const oldest of this.lateRasters) {
          if (this.lateRasters.size <= MAX_PENDING_RASTERS) break;
          this.lateRasters.delete(oldest);
        }
        resolve(undefined);
      });
      this.rasters.set(id, { width: art.width, height: art.height, resolve, cancelDeadline });
      const request: OverlayRasterRequest = { id, art };
      this.send(OVERLAY_CHANNELS.rasterize, request);
    });
  }

  // Moves the overlay above every other view; call after any view is added or restacked.
  restack(): void {
    if (this.disposed || this.deps.window.isDestroyed()) return;
    this.deps.window.contentView.addChildView(this.view);
  }

  /** The open close dialog's rows after a change, every row whole; nothing while none is open or when they exceed its bounds. */
  updateCloseRemote(rows: readonly CloseRemoteRow[]): void {
    if (!this.isOpen('closeRemote')) return;
    const parsed = parseCloseRemoteRows(rows);
    if (!parsed) {
      this.deps.log('[overlay] close dialog rows exceed the overlay bounds; the dialog keeps its rows');
      return;
    }
    this.send(OVERLAY_CHANNELS.closeRemoteRows, parsed);
  }

  /**
   * The rows of the ask-once dialog of rows.requestId after the access check answered, open or held, under another dialog
   * too; one the page has not shown yet gets them once it shows. Nothing for no such dialog, or past its bounds.
   */
  updateForgeChooseAccount(rows: ChooseAccountRows): void {
    const ofRows = (request: OverlayRequest): boolean => request.kind === 'forgeChooseAccount' && request.dialog.requestId === rows.requestId;
    const open = this.open.find((entry) => ofRows(entry.request));
    const pending = open?.pending ?? this.held.find((entry) => ofRows(entry.request));
    if (!pending) return;
    const parsed = parseForgeChooseAccountRows(rows);
    if (!parsed) {
      this.deps.log('[overlay] account rows exceed the overlay bounds; the dialog keeps its rows');
      return;
    }
    const channel = OVERLAY_CHANNELS.forgeChooseAccountRows;
    if (open?.shownAt !== undefined) {
      this.post(channel, parsed);
      return;
    }
    const earlier = pending.pushes.findIndex((entry) => entry.channel === channel);
    if (earlier >= 0) pending.pushes.splice(earlier, 1);
    pending.pushes.push({ channel, payload: parsed });
  }

  /** The open Publish dialog's state; nothing unless the dialog of state.requestId is open. */
  updateForgePublish(state: PublishState): void {
    if (this.openRequestOf('forgePublish')?.dialog.requestId === state.requestId) this.send(OVERLAY_CHANNELS.forgePublishState, state);
  }

  /** The open fork dialog's state; nothing unless the dialog of state.requestId is open. */
  updateForgeFork(state: ForkState): void {
    if (this.openRequestOf('forgeFork')?.dialog.requestId === state.requestId) this.send(OVERLAY_CHANNELS.forgeForkState, state);
  }

  /** The open design export dialog's running export; nothing unless the dialog of state.requestId is open. */
  updateDesignExport(state: DesignExportState): void {
    if (this.openRequestOf('designExport')?.requestId === state.requestId) this.send(OVERLAY_CHANNELS.designExportState, state);
  }

  /** The open protected-branch dialog's state; nothing unless the dialog of state.requestId is open. */
  updateForgeProtected(state: ProtectedPushState): void {
    if (this.openRequestOf('forgeProtectedBranch')?.dialog.requestId === state.requestId) this.send(OVERLAY_CHANNELS.forgeProtectedState, state);
  }

  sendTheme(theme: PanelTheme): void {
    this.theme = theme;
    this.send(OVERLAY_CHANNELS.theme, theme);
  }

  // The UI language changed.
  stateChanged(): void {
    this.send(OVERLAY_CHANNELS.state, this.deps.state());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const closed = new Error('The window closed');
    this.failAll(closed);
    this.failHeld(closed);
    this.dropRasters();
    if (!this.deps.window.isDestroyed()) this.deps.window.removeListener('resize', this.onResize);
    const contents = this.view.webContents;
    if (contents.isDestroyed()) return;
    // Invoke handlers stay for the view's life: the closing page can still ask, and a call with no handler is an error.
    for (const [channel, handler] of this.sendHandlers) contents.ipc.removeListener(channel, handler);
    contents.close();
  }

  private openById(requestId: unknown): OpenRequest | undefined {
    return this.open.find((entry) => entry.id === requestId);
  }

  // A question is held while the page loads or navigates; any other request waits then, and while a question is open.
  private place(pending: PendingRequest): void {
    const question = stacks(pending.request);
    if (this.page === 'loading' || this.navigating) {
      if (question) this.held = [...this.held, pending];
      else this.wait(pending);
      return;
    }
    if (this.view.webContents.isCrashed()) {
      pending.reject(new Error('The overlay is not available'));
      return;
    }
    if (!question && this.open.some((entry) => stacks(entry.request))) {
      this.dismissPopups();
      this.wait(pending);
      return;
    }
    this.present(pending);
  }

  private present(pending: PendingRequest): void {
    const { request } = pending;
    if (request.kind === 'commitFlyout') {
      this.presentFlyout(pending);
      return;
    }
    // The card closes before anything else sees the open requests, so the new popup is the first and keeps its own focus target;
    // one asked from the card itself returns where the card would have.
    const card = this.flyout();
    const cardReturn = card && this.focused ? this.panelReturn : undefined;
    if (card) this.settle(card, { kind: 'commitFlyout', reason: 'superseded' }, { keepFocus: true });
    if (stacks(request)) this.holdBackUnshown();
    // Focus returns where it was before the first of the requests that are open together.
    if (this.open.length === 0) this.returnFocus = pending.returnFocus === this.view.webContents || pending.returnFocus === undefined ? cardReturn : pending.returnFocus;
    if (!stacks(request)) this.dismissPopups();
    const open = this.opened(pending);
    this.open = [...this.open, open];
    this.applyMode();
    if (this.deps.window.isFocused()) this.focus();
    else this.deps.awaitActivation();
    this.send(OVERLAY_CHANNELS.request, { requestId: open.id, request });
  }

  // Never focused on open and drawing no attention: the shell keeps focus until it asks (focusCommitFlyout). A card open
  // already takes the new one in place, so the view neither hides nor moves before the page places it again.
  private presentFlyout(pending: PendingRequest): void {
    const request = pending.request as Extract<OverlayRequest, { kind: 'commitFlyout' }>;
    const shown = this.flyout();
    this.panelReturn = pending.returnFocus === this.view.webContents ? undefined : pending.returnFocus;
    if (shown) {
      const replaced = shown.pending;
      shown.request = request;
      shown.pending = pending;
      // a held focus is the view's, which the new card keeps; the held content is the replaced card's
      pending.pushes.push(...replaced.pushes.filter((push) => push.channel !== OVERLAY_CHANNELS.commitFlyoutUpdate && push.channel !== OVERLAY_CHANNELS.commitFlyoutMove));
      replaced.resolve({ kind: 'commitFlyout', reason: 'replaced' });
      const update: CommitFlyoutRequest = { repoId: request.repoId, hash: request.hash, anchor: request.anchor, view: request.view };
      this.send(OVERLAY_CHANNELS.commitFlyoutUpdate, update);
      return;
    }
    // place() made it wait while a question is open, so only popups the card replaces are open
    if (this.open.length > 0) {
      this.dismissPopups();
      this.applyMode();
    }
    this.panelRect = undefined;
    const open = this.opened(pending);
    this.open = [...this.open, open];
    this.applyMode();
    this.send(OVERLAY_CHANNELS.request, { requestId: open.id, request });
  }

  private opened(pending: PendingRequest): OpenRequest {
    const { request } = pending;
    const open: OpenRequest = {
      id: randomUUID(),
      request,
      pending,
      browsing: false,
      sentAt: Date.now(),
      cancelAckDeadline: undefined,
      acknowledgedAt: undefined,
      shownAt: undefined,
    };
    open.cancelAckDeadline = tickDeadline(OVERLAY_ACK_TIMEOUT_MS, () => {
      if (!this.open.includes(open)) return;
      this.deps.log(`[overlay] the overlay did not acknowledge a ${request.kind} request within ${OVERLAY_ACK_TIMEOUT_MS} ms; hiding it`);
      const hung = new Error('The overlay did not respond');
      this.failAll(hung);
      // a navigation's new document can still take what is held for it; this page cannot
      if (!this.navigating) this.failHeld(hung);
    });
    return open;
  }

  // The page's `shown` is the line: a popup on screen stays under the question, one not yet drawn waits behind it.
  private holdBackUnshown(): void {
    for (const open of this.open.filter((entry) => !stacks(entry.request) && entry.shownAt === undefined)) {
      open.cancelAckDeadline?.();
      this.open = this.open.filter((entry) => entry !== open);
      this.send(OVERLAY_CHANNELS.cancel, open.id);
      // a request already waiting was made after this one opened
      if (this.waiting) open.pending.resolve({ kind: 'dismissed' });
      else this.waiting = open.pending;
    }
  }

  private dismissPopups(): void {
    for (const previous of this.open.filter((entry) => !stacks(entry.request))) this.settle(previous, { kind: 'dismissed' }, { keepFocus: true });
  }

  // One waits at a time, as one is open: a later request replaces it.
  private wait(pending: PendingRequest): void {
    const replaced = this.waiting;
    this.waiting = pending;
    replaced?.resolve({ kind: 'dismissed' });
  }

  // Before the settled question's applyMode, so the overlay stays up and keeps focus for the request that waited.
  private releaseWaiting(): void {
    const pending = this.waiting;
    if (!pending || this.page !== 'loaded' || this.navigating || this.open.some((open) => stacks(open.request))) return;
    this.waiting = undefined;
    this.place(pending);
  }

  private sendHeld(): void {
    const held = this.held;
    this.held = [];
    for (const pending of held) this.place(pending);
    this.releaseWaiting();
  }

  // No page will take them: the held questions and the waiting request, neither of which the page was sent.
  private failHeld(err: Error): void {
    const failed = this.waiting ? [...this.held, this.waiting] : this.held;
    this.held = [];
    this.waiting = undefined;
    for (const pending of failed) pending.reject(err);
  }

  private settle(open: OpenRequest, answer: OverlayAnswer, options?: { readonly keepFocus: boolean }): void {
    if (!this.open.includes(open)) return;
    open.cancelAckDeadline?.();
    this.open = this.open.filter((entry) => entry !== open);
    this.releaseWaiting();
    if (options?.keepFocus) {
      this.send(OVERLAY_CHANNELS.cancel, open.id);
      open.pending.resolve(answer);
      return;
    }
    this.applyMode();
    open.pending.resolve(answer);
  }

  // A hung, crashed, reloaded or closing overlay rejects every open request; what it was never sent goes to failHeld.
  private failAll(err: Error): void {
    const failed = this.open;
    if (failed.length === 0) return;
    this.open = [];
    for (const open of failed) {
      open.cancelAckDeadline?.();
      this.send(OVERLAY_CHANNELS.cancel, open.id);
    }
    this.applyMode();
    for (const open of failed) open.pending.reject(err);
  }

  private dropRasters(): void {
    const dropped = [...this.rasters.values()];
    this.rasters.clear();
    for (const pending of dropped) {
      pending.cancelDeadline();
      pending.resolve(undefined);
    }
  }

  // Another view of the window took focus while a popup was open, such as the chat its own Add to Chat focused.
  private focusTakenElsewhere(): boolean {
    return this.deps.window.contentView.children.some((child) => child !== this.view && child instanceof WebContentsView && !child.webContents.isDestroyed() && child.webContents.isFocused());
  }

  private releaseFocus(hadFocus: boolean): void {
    const target = this.returnFocus;
    this.returnFocus = undefined;
    if (!hadFocus && this.focusTakenElsewhere()) return;
    if (target && !target.isDestroyed()) target.focus();
    else if (hadFocus) this.deps.focusOutside();
  }

  private applyMode(): void {
    if (this.disposed || this.deps.window.isDestroyed()) return;
    const previous = this.currentMode;
    // Read before the view hides: hiding it may blur it, and focus would then go nowhere.
    const hadFocus = this.focused;
    const mode: OverlayMode = this.open.length === 0 ? 'hidden' : this.open.length === 1 && this.open[0]!.request.kind === 'commitFlyout' ? 'panel' : 'full';
    this.currentMode = mode;
    if (mode === 'hidden') {
      this.view.setVisible(false);
    } else {
      // The overlay draws at the shell's zoom, so the shell's CSS-pixel anchors land unchanged.
      const zoom = this.deps.window.webContents.getZoomFactor();
      if (!this.view.webContents.isDestroyed()) this.view.webContents.setZoomFactor(zoom);
      const { width, height } = this.deps.window.getContentBounds();
      const bounds = mode === 'full' ? { x: 0, y: 0, width, height } : this.panelBounds(zoom, width, height);
      if (bounds) this.view.setBounds(bounds);
      if (mode !== previous) this.restack();
      this.view.setVisible(bounds !== undefined);
    }
    if (previous === 'full' && mode !== 'full') {
      this.deps.popupsClosed();
      // A hidden view keeps keyboard focus, so focus leaves with the popup.
      this.releaseFocus(hadFocus);
    }
    if (previous === 'panel' && mode !== 'panel') {
      const target = this.panelReturn;
      this.panelReturn = undefined;
      this.panelRect = undefined;
      this.panelFocusAsked = false;
      // focus returns to the shell only if the card held it; another popup taking its place focuses itself
      if (mode === 'hidden' && hadFocus) {
        if (target && !target.isDestroyed()) target.focus();
        else this.deps.focusOutside();
      }
    }
    if (mode !== previous) this.deps.modeChanged();
  }

  // The placed rect in device pixels at the shell's zoom, cut to the content area; undefined (the view hidden) until the page
  // placed the card, or when nothing of it is inside the window. The page draws the card at the view's origin, so the size
  // rounds up from the rounded origin and the view never cuts its last column or row.
  private panelBounds(zoom: number, width: number, height: number): { x: number; y: number; width: number; height: number } | undefined {
    const rect = this.panelRect;
    if (!rect) return undefined;
    const x = Math.min(Math.round(rect.x * zoom), width);
    const y = Math.min(Math.round(rect.y * zoom), height);
    const right = Math.min(x + Math.ceil(rect.width * zoom), width);
    const bottom = Math.min(y + Math.ceil(rect.height * zoom), height);
    return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined;
  }

  // Main's own overlay features (the settings modal) post and listen on the overlay page through these.
  send(channel: string, payload: unknown): void {
    // A popup subscribes only once it renders, which can wait on a language load, so its pushes wait for its shown.
    const push = OVERLAY_REQUEST_PUSHES.get(channel);
    const addressee = push ? [...this.open].reverse().find((entry) => push.kinds.includes(entry.request.kind)) : undefined;
    if (push && addressee && addressee.shownAt === undefined) {
      const held = addressee.pending.pushes;
      const earlier = push.latest ? held.findIndex((entry) => entry.channel === channel) : -1;
      if (earlier >= 0) held.splice(earlier, 1);
      held.push({ channel, payload });
      return;
    }
    this.post(channel, payload);
  }

  private post(channel: string, payload: unknown): void {
    if (this.disposed || this.page !== 'loaded') return;
    const contents = this.view.webContents;
    if (contents.isDestroyed() || contents.isCrashed()) return;
    contents.send(channel, payload);
  }

  // webContents.ipc receives only this view's messages; the check still pins them to its main frame on the exact overlay page.
  private accepts(event: IpcMainEvent | IpcMainInvokeEvent, channel: string): boolean {
    const accepted = isPanelSender(event, this.view.webContents, OVERLAY_PAGE_URL);
    if (!accepted) this.deps.log(`[overlay] rejected ${channel} from ${event.senderFrame ? loggableUrl(event.senderFrame.url) : 'a destroyed frame'} (webContents ${event.sender.id})`);
    return accepted;
  }

  /** A read the page may make at any time, the closing page included, so it is answered after dispose too. */
  handle(channel: string, handler: (...args: unknown[]) => unknown): void {
    this.view.webContents.ipc.handle(channel, async (event, ...args: unknown[]) => {
      if (!this.accepts(event, channel)) throw new Error('Rejected');
      return this.answer(channel, handler, args);
    });
  }

  /**
   * A channel scoped to one popup: answers closed, as a value, while `isOpen` of the call's arguments is false (its popup is not
   * open, or the call names one another took the place of) or the overlay is disposed.
   */
  handleWhileOpen<T>(channel: string, isOpen: (...args: unknown[]) => boolean, handler: (...args: unknown[]) => T | Promise<T>): void {
    this.view.webContents.ipc.handle(channel, async (event, ...args: unknown[]): Promise<PopupAnswer<T>> => {
      if (!this.accepts(event, channel)) throw new Error('Rejected');
      if (this.disposed || !isOpen(...args)) return { ok: false, reason: 'closed' };
      return { ok: true, value: await this.answer(channel, handler, args) };
    });
  }

  private async answer<T>(channel: string, handler: (...args: unknown[]) => T | Promise<T>, args: unknown[]): Promise<T> {
    const answer = (async () => handler(...args))();
    this.answering.add(answer);
    try {
      return await answer;
    } catch (err) {
      this.deps.log(`[overlay] ${channel} failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    } finally {
      this.answering.delete(answer);
    }
  }

  // After dispose only handle()'s reads are answered, so this settles once the last request main was still acting on has.
  async settled(): Promise<void> {
    await Promise.allSettled([...this.answering]);
  }

  on(channel: string, handler: (...args: unknown[]) => void): void {
    const guarded = (event: IpcMainEvent, ...args: unknown[]): void => {
      if (this.accepts(event, channel)) handler(...args);
    };
    this.view.webContents.ipc.on(channel, guarded);
    this.sendHandlers.push([channel, guarded]);
  }
}

export interface StarGroupOverlay {
  handleWhileOpen<T>(channel: string, isOpen: () => boolean, handler: (...args: unknown[]) => T | Promise<T>): void;
  openRequestOf(kind: 'starGroupEditor'): Extract<OverlayRequest, { kind: 'starGroupEditor' }> | undefined;
}

/** The group editor's live edits, each for the group of the editor that is open, as exactly a bounded name and a tag color. */
export function registerStarGroupPreview(overlay: StarGroupOverlay, preview: (groupId: string, name: string, color: TagColor) => void): void {
  overlay.handleWhileOpen(OVERLAY_CHANNELS.starGroupPreview, () => overlay.openRequestOf('starGroupEditor') !== undefined, (raw) => {
    const open = overlay.openRequestOf('starGroupEditor');
    const name = isRecord(raw) ? field(raw, 'name') : undefined;
    const color = isRecord(raw) ? field(raw, 'color') : undefined;
    if (!open || !isRecord(raw) || Object.keys(raw).length !== 2 || !isStarGroupName(name) || !isTagColor(color)) throw new Error('Malformed group preview from the overlay');
    preview(open.groupId, name, color);
  });
}

export interface ArtifactHistoryOverlay {
  handleWhileOpen<T>(channel: string, isOpen: () => boolean, handler: (...args: unknown[]) => T | Promise<T>): void;
  openRequestOf(kind: 'artifactHistory'): Extract<OverlayRequest, { kind: 'artifactHistory' }> | undefined;
}

// Main's artifact tabs, which map a tab to its chat and artifact, so the overlay never names a chat or a folder.
export interface ArtifactHistoryActions {
  historyOf(tabId: string): Promise<ArtifactHistoryView | undefined>;
  restoreVersion(tabId: string, version: number): Promise<ArtifactRestoreResult>;
  pruneVersions(tabId: string, olderThan: number): Promise<ArtifactPruneResult>;
}

const isVersionNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * The version history popover's channels, each answering closed unless a popover is open. A call carries exactly its own
 * fields, the tab id of the popover that is open and a version number from 1; anything else rejects.
 */
export function registerArtifactHistoryChannels(overlay: ArtifactHistoryOverlay, actions: ArtifactHistoryActions): void {
  const open = (): boolean => overlay.openRequestOf('artifactHistory') !== undefined;
  const shownTab = (raw: unknown, keys: readonly string[], channel: string): Record<string, unknown> & { tabId: string } => {
    const call = isRecord(raw) && Object.keys(raw).length === keys.length && keys.every((key) => Object.hasOwn(raw, key)) ? raw : undefined;
    const tabId = call?.['tabId'];
    if (!call || !isArtifactTabId(tabId) || !keys.slice(1).every((key) => isVersionNumber(call[key]))) throw new Error(`Malformed ${channel} request from the overlay`);
    if (overlay.openRequestOf('artifactHistory')?.tabId !== tabId) throw new Error(`${channel} names an artifact tab the history popover does not show`);
    return { ...call, tabId };
  };
  overlay.handleWhileOpen(OVERLAY_CHANNELS.artifactHistory, open, (raw) => actions.historyOf(shownTab(raw, ['tabId'], 'artifact.history').tabId));
  overlay.handleWhileOpen(OVERLAY_CHANNELS.artifactRestore, open, (raw) => {
    const call = shownTab(raw, ['tabId', 'version'], 'artifact.restore');
    return actions.restoreVersion(call.tabId, call['version'] as number);
  });
  overlay.handleWhileOpen(OVERLAY_CHANNELS.artifactPrune, open, (raw) => {
    const call = shownTab(raw, ['tabId', 'olderThan'], 'artifact.prune');
    return actions.pruneVersions(call.tabId, call['olderThan'] as number);
  });
}

export interface DesignExportOverlay {
  handleWhileOpen<T>(channel: string, isOpen: (raw: unknown) => boolean, handler: (...args: unknown[]) => T | Promise<T>): void;
  openRequestOf(kind: 'designExport'): Extract<OverlayRequest, { kind: 'designExport' }> | undefined;
}

// Main's design exports, keyed by the dialog's requestId, which hold the chat and design the dialog never names.
export interface DesignExportActions {
  start(start: DesignExportStart): Promise<'started' | 'cancelled'>;
  cancel(requestId: string): void;
}

/**
 * The design export dialog's channels, each answering closed unless the dialog of the call's requestId is open. Go is exactly a
 * start parseDesignExportStart takes for the open dialog; Cancel is exactly that dialog's requestId; anything else rejects.
 */
export function registerDesignExportChannels(overlay: DesignExportOverlay, actions: DesignExportActions): void {
  // a call with no string requestId is let through, so its handler refuses it
  const open = (raw: unknown): boolean => {
    const shown = overlay.openRequestOf('designExport');
    const requestId = isRecord(raw) ? field(raw, 'requestId') : undefined;
    return shown !== undefined && (typeof requestId !== 'string' || requestId === shown.requestId);
  };
  overlay.handleWhileOpen(OVERLAY_CHANNELS.designExportStart, open, (raw) => {
    const request = overlay.openRequestOf('designExport');
    const start = request && parseDesignExportStart(raw, request);
    if (!start) throw new Error('Malformed design export start from the overlay');
    return actions.start(start);
  });
  overlay.handleWhileOpen(OVERLAY_CHANNELS.designExportCancel, open, (raw) => {
    const requestId = isRecord(raw) && Object.keys(raw).length === 1 ? field(raw, 'requestId') : undefined;
    if (typeof requestId !== 'string' || overlay.openRequestOf('designExport')?.requestId !== requestId) throw new Error('Malformed design export cancel from the overlay');
    actions.cancel(requestId);
  });
}
