// The overlay requests of artifact and design export and of bundle import, built from what main holds and bounded here, and their answers parsed
// strictly (docs/artifacts.md "Export and import").
import type { LocalizedText } from '../../../shared/localized-text';
import { pageFolderId } from '../../../shared/page-folder-id';
import { boundedVisible, visibleText } from '../../../shared/visible-text';
import { MAX_BUNDLE_TOOL_NAME_CHARS, MAX_BUNDLE_TOOLS, type BundleSummary, type BundleTool, type DesignBundleSummary, type DesignVersionList } from '../../../shared/types/bundles';
import {
  ARTIFACT_EXPORT_DIALOG_FORMATS,
  MAX_DESIGN_EXPORT_VERSIONS,
  MAX_OVERLAY_ID_LENGTH,
  MAX_OVERLAY_LABEL_LENGTH,
  MAX_OVERLAY_TEXT_LENGTH,
  MAX_REMOTE_PATH_LENGTH,
  type ArtifactExportDialogFormat,
  type BundleImportView,
  type DesignExportVersion,
  type OverlayAnswer,
  type OverlayQuickPickItem,
  type OverlayRequest,
} from '../../preload/overlay-channels';

type ExportRequest = Extract<OverlayRequest, { kind: 'artifactExport' }>;
type ImportRequest = Extract<OverlayRequest, { kind: 'bundleImport' }>;
type DesignExportRequest = Extract<OverlayRequest, { kind: 'designExport' }>;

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

function boundDesignVersion(choice: DesignVersionList['versions'][number], render: (text: LocalizedText) => string): DesignExportVersion | undefined {
  if (typeof choice !== 'object' || choice === null || !isTime(choice.finishedAt)) return undefined;
  const { version, finishedAt } = choice;
  if ('unavailable' in choice) return { version, finishedAt, unavailable: cut(render(choice.unavailable), MAX_OVERLAY_TEXT_LENGTH) };
  const { size, decisions, screens, referencesSize, references, feedback } = choice;
  return [size, decisions, screens, referencesSize, references, feedback].every((count) => isCount(count, 0))
    ? { version, finishedAt, size, decisions, screens, referencesSize, references, feedback }
    : undefined;
}

/**
 * The export dialog of a design, or undefined when a field is out of the overlay's bounds or no version can be exported.
 * render: main's rendering of an unavailable version's reason in the app's language.
 */
export function designExportRequest(list: DesignVersionList, render: (text: LocalizedText) => string): DesignExportRequest | undefined {
  const title = shown(list.title, MAX_OVERLAY_LABEL_LENGTH);
  if (!title) return undefined;
  if (!Array.isArray(list.versions) || list.versions.length === 0 || list.versions.length > MAX_DESIGN_EXPORT_VERSIONS || !ascending(list.versions)) return undefined;
  const versions = list.versions.map((choice) => boundDesignVersion(choice, render));
  if (!versions.every((choice): choice is DesignExportVersion => choice !== undefined) || versions.every((choice) => 'unavailable' in choice)) return undefined;
  return { kind: 'designExport', title, versions };
}

/** Exactly `{kind, version, includeReferences}`, the version one the request offered as exportable; references only when it has some. */
export function parseDesignExportAnswer(raw: Record<string, unknown>, request: DesignExportRequest): OverlayAnswer | undefined {
  const { version, includeReferences } = raw;
  if (Object.keys(raw).length !== 3 || typeof includeReferences !== 'boolean') return undefined;
  const offered = request.versions.find((choice) => choice.version === version);
  if (!offered || 'unavailable' in offered || (includeReferences && offered.referencesSize === 0)) return undefined;
  return { kind: 'designExport', version: offered.version, includeReferences };
}

/** The design export's choice; undefined for Cancel, Escape, the scrim or a withdrawn request. */
export function designExportChoice(answer: OverlayAnswer): { readonly version: number; readonly includeReferences: boolean } | undefined {
  return answer.kind === 'designExport' ? { version: answer.version, includeReferences: answer.includeReferences } : undefined;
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
