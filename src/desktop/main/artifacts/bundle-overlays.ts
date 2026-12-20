// The overlay requests of artifact and design export and of bundle import, built from what main holds and bounded here, and their answers parsed
// strictly (docs/artifacts.md "Export and import").
import type { LocalizedText } from '../../../shared/localized-text';
import { pageFolderId } from '../../../shared/page-folder-id';
import { boundedVisible, visibleText } from '../../../shared/visible-text';
import { DESIGN_NAME } from '../../../shared/design-paths';
import { MAX_RENDER_WIDTH, MIN_RENDER_WIDTH } from '../../../shared/design-render';
import {
  MAX_BUNDLE_TOOL_NAME_CHARS, MAX_BUNDLE_TOOLS, MAX_EXPORT_PAGES, MAX_EXPORT_SCREEN_ID_CHARS, MAX_EXPORT_SCREENS, MAX_EXPORT_SIZES, MAX_EXPORT_STATES, MAX_EXPORT_UNITS,
  type BundleSummary, type BundleTool, type DesignBundleSummary, type DesignVersionList, type DesignVersionPages,
} from '../../../shared/types/bundles';
import {
  ARTIFACT_EXPORT_DIALOG_FORMATS,
  MAX_DESIGN_EXPORT_VERSIONS,
  MAX_OVERLAY_ID_LENGTH,
  MAX_OVERLAY_LABEL_LENGTH,
  MAX_OVERLAY_TEXT_LENGTH,
  MAX_REMOTE_PATH_LENGTH,
  type ArtifactExportDialogFormat,
  type BundleImportView,
  type DesignExportPages,
  type DesignExportScreen,
  type DesignExportStart,
  type DesignExportVersion,
  type OverlayAnswer,
  type OverlayQuickPickItem,
  type OverlayRequest,
} from '../../preload/overlay-channels';

type ExportRequest = Extract<OverlayRequest, { kind: 'artifactExport' }>;
type ImportRequest = Extract<OverlayRequest, { kind: 'bundleImport' }>;
export type DesignExportRequest = Extract<OverlayRequest, { kind: 'designExport' }>;

const isCount = (value: unknown, least: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= least;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Text core or a bundle wrote: shown with its hidden characters escaped, undefined past max.
function shown(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = visibleText(value);
  return text.length <= max ? text : undefined;
}

// Text that is only shown (a title, a file path) cut to max, so a long one never stops the dialog.
function shownCut(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? boundedVisible(value, max) : undefined;
}

// Text that is only shown, cut between pieces to max with an ellipsis.
function cut(text: string, max: number): string {
  const whole = visibleText(text);
  return whole.length <= max ? whole : `${boundedVisible(text, max - 1)}…`;
}

/** The export dialog of an artifact, or undefined when a field is out of the overlay's bounds. */
export function artifactExportRequest(input: { readonly title: string; readonly version?: number; readonly stateBytes?: number }): ExportRequest | undefined {
  const title = shownCut(input.title, MAX_OVERLAY_LABEL_LENGTH);
  const { version, stateBytes } = input;
  if (title === undefined || title === '' || (version !== undefined && !isCount(version, 1)) || (stateBytes !== undefined && !isCount(stateBytes, 0))) return undefined;
  return { kind: 'artifactExport', title, ...(version !== undefined ? { version } : {}), ...(stateBytes !== undefined ? { stateBytes } : {}) };
}

/** Exactly `{kind, format, includeState}`; saved state only with a bundle or a standalone page of a page that may have some. */
export function parseArtifactExportAnswer(raw: Record<string, unknown>, request: ExportRequest): OverlayAnswer | undefined {
  const { format, includeState } = raw;
  if (Object.keys(raw).length !== 3 || !(ARTIFACT_EXPORT_DIALOG_FORMATS as readonly unknown[]).includes(format) || typeof includeState !== 'boolean') return undefined;
  if (includeState && ((format !== 'bundle' && format !== 'html') || request.stateBytes === 0)) return undefined;
  return { kind: 'artifactExport', format: format as ArtifactExportDialogFormat, includeState };
}

/** The export's choice; undefined for Cancel, Escape, the scrim or a withdrawn request. */
export function exportChoice(answer: OverlayAnswer): { readonly format: ArtifactExportDialogFormat; readonly includeState: boolean } | undefined {
  return answer.kind === 'artifactExport' ? { format: answer.format, includeState: answer.includeState } : undefined;
}

// Numbers ascending without repeats, the way core lists versions and a bundle carries its history.
function ascending(versions: readonly { readonly version: number }[]): boolean {
  return versions.every((entry, index) => isCount(entry.version, 1) && (index === 0 || entry.version > versions[index - 1]!.version));
}

const isScreenId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_EXPORT_SCREEN_ID_CHARS;
const isOrderedSet = (values: readonly string[]): boolean => new Set(values).size === values.length;

// The screens table: each id once, a title that is only shown, and the states a page is built in, each a design name once.
function boundScreens(screens: DesignVersionList['screens']): Map<string, DesignExportScreen> | undefined {
  if (screens === undefined) return new Map();
  if (!Array.isArray(screens) || screens.length > MAX_EXPORT_SCREENS * MAX_DESIGN_EXPORT_VERSIONS) return undefined;
  const table = new Map<string, DesignExportScreen>();
  for (const screen of screens) {
    if (typeof screen !== 'object' || screen === null || !isScreenId(screen.id) || table.has(screen.id)) return undefined;
    const title = shownCut(screen.title, MAX_OVERLAY_LABEL_LENGTH);
    const { states } = screen;
    if (title === undefined || !Array.isArray(states) || states.length > MAX_EXPORT_STATES || !states.every((state) => typeof state === 'string' && DESIGN_NAME.test(state)) || !isOrderedSet(states)) return undefined;
    table.set(screen.id, { id: screen.id, title, states: [...states] });
  }
  return table;
}

// A version's pages: screens of the table each once, sizes ascending, the main size one of them, and pages within the export's
// count; undefined when malformed. Only the sizes the design renderer renders are offered, and 'none' when the main size is not one.
function boundPages(pages: DesignVersionPages, table: ReadonlyMap<string, DesignExportScreen>): DesignExportPages | 'none' | undefined {
  if (typeof pages !== 'object' || pages === null) return undefined;
  const { screens, sizes, mainSize } = pages;
  if (!Array.isArray(screens) || screens.length === 0 || screens.length > MAX_EXPORT_SCREENS || !screens.every((id) => typeof id === 'string' && table.has(id)) || !isOrderedSet(screens)) return undefined;
  if (screens.reduce((sum, id) => sum + 1 + table.get(id)!.states.length, 0) > MAX_EXPORT_PAGES) return undefined;
  if (!Array.isArray(sizes) || sizes.length === 0 || sizes.length > MAX_EXPORT_SIZES) return undefined;
  const bounded = sizes.map((size) => (typeof size === 'object' && size !== null && isCount(size.width, 1) && typeof size.name === 'string' && (size.name === '' || DESIGN_NAME.test(size.name)) ? { name: size.name, width: size.width } : undefined));
  if (!bounded.every((size, index): size is { name: string; width: number } => size !== undefined && (index === 0 || size.width > bounded[index - 1]!.width))) return undefined;
  if (!bounded.some((size) => size.width === mainSize)) return undefined;
  const renderable = bounded.filter((size) => size.width >= MIN_RENDER_WIDTH && size.width <= MAX_RENDER_WIDTH);
  return renderable.some((size) => size.width === mainSize) ? { screens: [...screens], sizes: renderable, mainSize } : 'none';
}

function boundDesignVersion(choice: DesignVersionList['versions'][number], render: (text: LocalizedText) => string, table: ReadonlyMap<string, DesignExportScreen>): DesignExportVersion | undefined {
  if (typeof choice !== 'object' || choice === null || !isTime(choice.finishedAt)) return undefined;
  const { version, finishedAt } = choice;
  if ('unavailable' in choice) return { version, finishedAt, unavailable: cut(render(choice.unavailable), MAX_OVERLAY_TEXT_LENGTH) };
  const { size, decisions, screens, referencesSize, references, feedback } = choice;
  if (![size, decisions, screens, referencesSize, references, feedback].every((count) => isCount(count, 0))) return undefined;
  const pages = choice.pages === undefined ? 'none' : boundPages(choice.pages, table);
  if (pages === undefined) return undefined;
  return { version, finishedAt, size, decisions, screens, referencesSize, references, feedback, ...(pages !== 'none' ? { pages } : {}) };
}

/**
 * The export dialog of a design, or undefined when a field is out of the overlay's bounds or no version can be exported.
 * render: main's rendering of an unavailable version's reason in the app's language; pageFormats: whether the chat's server
 * builds pages, else its host as this computer names it.
 */
export function designExportRequest(list: DesignVersionList, render: (text: LocalizedText) => string, requestId: string, pageFormats: DesignExportRequest['pageFormats']): DesignExportRequest | undefined {
  const title = shown(list.title, MAX_OVERLAY_LABEL_LENGTH);
  if (!title) return undefined;
  if (!Array.isArray(list.versions) || list.versions.length === 0 || list.versions.length > MAX_DESIGN_EXPORT_VERSIONS || !ascending(list.versions)) return undefined;
  const table = boundScreens(list.screens);
  if (!table) return undefined;
  const versions = list.versions.map((choice) => boundDesignVersion(choice, render, table));
  if (!versions.every((choice): choice is DesignExportVersion => choice !== undefined) || versions.every((choice) => 'unavailable' in choice)) return undefined;
  const formats = pageFormats.available ? pageFormats : { available: false as const, host: cut(pageFormats.host, MAX_OVERLAY_LABEL_LENGTH) };
  return { kind: 'designExport', requestId, title, versions, screens: [...table.values()], pageFormats: formats };
}

const hasExactly = (raw: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(raw);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(raw, key));
};

/**
 * The dialog's Go for open request `request`, or undefined for anything else: exactly a bundle's, HTML's, PNG's or PDF's fields,
 * the request's own requestId and a version it offered as exportable; references only where that version has some; HTML, PNG and
 * PDF only from a server that builds pages, of 1 to 64 distinct screens that version's pages list; HTML within MAX_EXPORT_PAGES
 * with their states when included, PNG and PDF at 1 or more of that version's sizes, ascending, within MAX_EXPORT_UNITS pages
 * times sizes.
 */
export function parseDesignExportStart(raw: unknown, request: DesignExportRequest): DesignExportStart | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const fields = raw as Record<string, unknown>;
  const { requestId, format, version } = fields;
  if (requestId !== request.requestId) return undefined;
  const offered = request.versions.find((choice) => choice.version === version);
  if (!offered || 'unavailable' in offered) return undefined;
  if (format === 'bundle') {
    const { includeReferences } = fields;
    if (!hasExactly(fields, ['requestId', 'format', 'version', 'includeReferences']) || typeof includeReferences !== 'boolean' || (includeReferences && offered.referencesSize === 0)) return undefined;
    return { requestId: request.requestId, format, version: offered.version, includeReferences };
  }
  if ((format !== 'html' && format !== 'png' && format !== 'pdf') || !request.pageFormats.available || !offered.pages) return undefined;
  const { screens, includeStates, sizes } = fields;
  if (!hasExactly(fields, ['requestId', 'format', 'version', 'screens', 'includeStates', ...(format === 'html' ? [] : ['sizes'])]) || typeof includeStates !== 'boolean') return undefined;
  const listed = new Set(offered.pages.screens);
  if (!Array.isArray(screens) || screens.length === 0 || screens.length > MAX_EXPORT_SCREENS || !screens.every((id): id is string => typeof id === 'string' && listed.has(id)) || !isOrderedSet(screens)) return undefined;
  const pages = screens.reduce((sum, id) => sum + 1 + (includeStates ? request.screens.find((screen) => screen.id === id)!.states.length : 0), 0);
  if (format === 'html') return pages > MAX_EXPORT_PAGES ? undefined : { requestId: request.requestId, format, version: offered.version, screens: [...screens], includeStates };
  const widths = offered.pages.sizes.map((size) => size.width);
  if (!Array.isArray(sizes) || sizes.length === 0 || !sizes.every((width, index): width is number => widths.includes(width as number) && (index === 0 || (sizes[index - 1] as number) < (width as number)))) return undefined;
  if (pages * sizes.length > MAX_EXPORT_UNITS) return undefined;
  return { requestId: request.requestId, format, version: offered.version, screens: [...screens], includeStates, sizes: [...sizes] };
}

function boundTool(tool: BundleTool): BundleTool | undefined {
  if (typeof tool !== 'object' || tool === null) return undefined;
  if (tool.kind === 'model') return { kind: 'model' };
  const name = shown(tool.name, MAX_BUNDLE_TOOL_NAME_CHARS);
  const server = tool.server === undefined ? undefined : shown(tool.server, MAX_BUNDLE_TOOL_NAME_CHARS);
  if (tool.kind !== 'tool' || !name || (tool.server !== undefined && !server)) return undefined;
  return { kind: 'tool', name, ...(server !== undefined ? { server } : {}) };
}

// The history runs ascending to the exported version, which is its last.
function boundDesignSummary(summary: DesignBundleSummary): BundleImportView | undefined {
  const title = shownCut(summary.title, MAX_OVERLAY_LABEL_LENGTH);
  const appVersion = shown(summary.appVersion, MAX_OVERLAY_LABEL_LENGTH);
  const folder = shown(summary.folder, MAX_REMOTE_PATH_LENGTH);
  const { version, versions, decisions, screens, size, exportedAt, includesReferences, chatId, name } = summary;
  if (!title || !appVersion || !folder || !isCount(version, 1) || !isCount(decisions, 0) || !isCount(screens, 0) || !isCount(size, 0) || !isTime(exportedAt)) return undefined;
  if (typeof includesReferences !== 'boolean' || typeof chatId !== 'string' || typeof name !== 'string' || pageFolderId(chatId, name) === undefined) return undefined;
  if (!Array.isArray(versions) || versions.length === 0 || versions.length > MAX_DESIGN_EXPORT_VERSIONS || !ascending(versions) || versions.at(-1)!.version !== version) return undefined;
  if (!versions.every((entry) => isTime(entry.finishedAt))) return undefined;
  return {
    kind: 'design', title, version, versions: versions.map((entry) => ({ version: entry.version, finishedAt: entry.finishedAt })), decisions, screens, size,
    exportedAt, appVersion, includesReferences, chatId, name, folder,
  };
}

function boundSummary(summary: BundleSummary, render: (text: LocalizedText) => string): BundleImportView | undefined {
  if (summary.kind === 'bad') return { kind: 'bad', cause: cut(render(summary.cause), MAX_OVERLAY_TEXT_LENGTH) };
  if (summary.kind === 'newer') {
    const appVersion = summary.appVersion === undefined ? undefined : shown(summary.appVersion, MAX_OVERLAY_LABEL_LENGTH);
    if (!isCount(summary.schemaVersion, 1) || !isCount(summary.supported, 1) || (summary.appVersion !== undefined && !appVersion)) return undefined;
    return { kind: 'newer', schemaVersion: summary.schemaVersion, supported: summary.supported, ...(appVersion !== undefined ? { appVersion } : {}) };
  }
  if (summary.kind === 'design') return boundDesignSummary(summary);
  const title = shownCut(summary.title, MAX_OVERLAY_LABEL_LENGTH);
  const appVersion = shown(summary.appVersion, MAX_OVERLAY_LABEL_LENGTH);
  const folder = shown(summary.folder, MAX_REMOTE_PATH_LENGTH);
  if (summary.kind !== 'artifact' || !title || !appVersion || !folder || !isCount(summary.versions, 1) || !isCount(summary.size, 0) || !isTime(summary.exportedAt)) return undefined;
  if (typeof summary.includesState !== 'boolean' || typeof summary.chatId !== 'string' || typeof summary.name !== 'string' || pageFolderId(summary.chatId, summary.name) === undefined) return undefined;
  if (!Array.isArray(summary.tools) || summary.tools.length > MAX_BUNDLE_TOOLS) return undefined;
  const tools = summary.tools.map(boundTool);
  if (!tools.every((tool): tool is BundleTool => tool !== undefined)) return undefined;
  return {
    kind: 'artifact', title, versions: summary.versions, size: summary.size, exportedAt: summary.exportedAt, appVersion,
    includesState: summary.includesState, tools, chatId: summary.chatId, name: summary.name, folder,
  };
}

/**
 * The import summary of the bundle file at `file` for the chat titled chatTitle, or undefined when a field is out of the overlay's
 * bounds. render: main's rendering of a bad bundle's cause in the app's language.
 */
export function bundleImportRequest(summary: BundleSummary, chatTitle: string, file: string, render: (text: LocalizedText) => string): ImportRequest | undefined {
  const title = shownCut(chatTitle, MAX_OVERLAY_LABEL_LENGTH);
  const path = shownCut(file, MAX_REMOTE_PATH_LENGTH);
  const view = boundSummary(summary, render);
  return title && path && view ? { kind: 'bundleImport', file: path, chatTitle: title, summary: view } : undefined;
}

/** Exactly `{kind, choice}`: import only from an artifact or design summary, chooseAnother only from a newer or bad bundle. */
export function parseBundleImportAnswer(raw: Record<string, unknown>, request: ImportRequest): OverlayAnswer | undefined {
  const { choice } = raw;
  if (Object.keys(raw).length !== 2) return undefined;
  const offered = request.summary.kind === 'artifact' || request.summary.kind === 'design' ? 'import' : 'chooseAnother';
  return choice === offered ? { kind: 'bundleImport', choice: offered } : undefined;
}

/** The summary's choice; cancel for Cancel, Escape, the scrim or a withdrawn request. */
export function importChoice(answer: OverlayAnswer): 'import' | 'chooseAnother' | 'cancel' {
  return answer.kind === 'bundleImport' ? answer.choice : 'cancel';
}

export interface PickableChat {
  readonly panelId: string;
  // as the sidebar row shows it (shownChatTitle)
  readonly title: string;
  readonly project: string;
  readonly selected: boolean;
}

/**
 * The quick pick that asks which open chat a bundle opened from the system goes into: the selected chat first and marked, each
 * item's id its panel id. With no chat open its one row, never accepted, says to open a project first.
 */
export function chatPickerRequest(fileName: string, chats: readonly PickableChat[], t: (message: string, ...args: Array<string | number>) => string): { readonly placeholder: string; readonly items: OverlayQuickPickItem[] } {
  const placeholder = t('Import {0} into which chat?', cut(fileName, MAX_OVERLAY_LABEL_LENGTH - 40));
  const open = chats.filter((chat) => chat.panelId !== '' && chat.panelId.length <= MAX_OVERLAY_ID_LENGTH);
  if (open.length === 0) return { placeholder, items: [{ id: 'none', label: t('Open a project first, then open the bundle again.'), info: true }] };
  const ordered = [...open.filter((chat) => chat.selected), ...open.filter((chat) => !chat.selected)];
  return {
    placeholder,
    items: ordered.map((chat) => ({
      id: chat.panelId,
      label: cut(chat.title, MAX_OVERLAY_LABEL_LENGTH),
      description: cut(chat.project, MAX_OVERLAY_LABEL_LENGTH),
      ...(chat.selected ? { current: true } : {}),
    })),
  };
}
