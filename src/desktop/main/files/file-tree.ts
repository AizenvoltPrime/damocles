import { EOL } from 'node:os';
import type { Disposable } from '../../../platform/disposable';
import { eachLimited } from '../../../shared/each-limited';
import { LocalizedError, type LocalizedText } from '../../../shared/localized-text';
import { isRelativeFilePath } from '../../../shared/relative-path';
import { visibleText } from '../../../shared/visible-text';
import { pathFor } from '../../../shared/project-location';
import { isValidFileName } from '../../preload/file-names';
import { MAX_OVERLAY_LABEL_LENGTH } from '../../preload/overlay-channels';
import {
  MAX_COPY_IN_PATHS,
  type FileEntry,
  type FilesChanged,
  type FilesDeleteManyResult,
  type FilesDeleteResult,
  type FilesListResult,
  type FilesMutationResult,
} from '../../preload/shell-channels';
import type { AskMessage, MessageQuestion } from '../message-dialog';
import { previewLines } from '../message-preview';
import { copyPathsFailureMessage, deleteSummary, filesFailureMessage, filesFailureReason, reasonLine, settleFilesAction, type FilesFailure } from './files-failure';
import { isRelativeOrRoot, type LinkRoot, type Project } from '../../local-services/confine';
import { isSameEntry, WriteRefusedError, type EntryIdentity, type EntryResult, type WorkspaceFileSystem } from '../../workspace/file-system';
import type { ProjectWorkspace } from '../../workspace/project-workspace';
import { linuxToWindowsPath } from '../remote/wsl/wsl-paths';
import { literalGlob } from '../../../core/watch-root';
import { excludeTest, type ExcludeTest, type FolderListing } from '../../workspace/tree-listing';
import { NotConnectedError, type Workspaces } from '../workspace/workspaces';

// Bursts of watcher events (a checkout, a build) reach the shell as one change per this window.
const CHANGE_BATCH_MS = 100;
// entries a delete checks at once before its question, each one request to a host
const ENTRY_CHECKS = 32;

export interface FileTreeDeps {
  readonly projects: () => readonly Project[];
  // damocles.desktop.files.exclude: glob to true (hidden) or false
  readonly exclude: () => Readonly<Record<string, unknown>>;
  readonly workspaces: Workspaces;
  readonly ask: AskMessage;
  // a toast, resolved with the index of the action the user chose
  readonly notify: (severity: 'warning' | 'error', message: string, actions: readonly string[]) => Promise<number | undefined>;
  // a failure's own words in the user's language
  readonly render: (text: LocalizedText) => string;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly log: (line: string) => void;
  readonly reveal: (absolutePath: string) => Promise<void>;
  readonly copy: (text: string) => Promise<void>;
  readonly changed: (change: FilesChanged) => void;
  // the listed entries git ignores (source control's check-ignore); none, and no git, in an untrusted project
  readonly ignored: (projectKey: string, relativeDir: string, entries: readonly FileEntry[]) => Promise<ReadonlySet<string>>;
  // the OS a project's files are on, and for a project on another authority the host's name
  readonly target: (projectKey: string) => FilesTarget;
}

export interface FilesTarget {
  readonly os: NodeJS.Platform;
  readonly host?: string;
  // a WSL distro's project, whose folders this computer reaches under \\wsl.localhost\<distro>
  readonly wslDistro?: string;
}

// Reveal: a cancel never happens, every other failure is reported as a delete's is.
export type FilesActionResult = FilesDeleteResult;

const fileNameCollator = new Intl.Collator(undefined, { numeric: true });

// VS Code's default explorer order (explorer.sortOrder "default", compareFileNamesDefault): folders first, then a numeric
// collation, the shorter name first among names it ranks equal.
export function compareEntries(a: Pick<FileEntry, 'kind' | 'name'>, b: Pick<FileEntry, 'kind' | 'name'>): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  const result = fileNameCollator.compare(a.name, b.name);
  if (result !== 0) return result;
  return a.name.length - b.name.length;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// A failure the workspace reported, as the shell reports it: a failed fs call names its error, a confinement its refusal.
function failed(result: Exclude<EntryResult, { readonly ok: true }>, log: (line: string) => void, action: string): FilesMutationResult & { ok: false } {
  if (result.reason !== 'failed' || result.message === undefined) {
    return { ok: false, reason: result.reason, ...(result.refusal !== undefined ? { refusal: result.refusal } : {}), ...(result.error !== undefined ? { error: result.error } : {}) };
  }
  log(`[files] ${action} failed: ${result.message}`);
  return { ok: false, reason: 'failed', message: result.message };
}

// An entry the delete question names; identity: the entry a permanent delete may still delete.
interface DeleteTarget {
  readonly relativePath: string;
  readonly path: string;
  readonly folder: boolean;
  readonly identity: EntryIdentity;
}

interface TrashRefused {
  readonly entry: DeleteTarget;
  readonly message: string;
}

// An entry a delete left where it was, and why.
interface Stayed {
  readonly relativePath: string;
  readonly folder: boolean;
  readonly failure: FilesFailure;
}

const OUTSIDE: FilesFailure = { ok: false, reason: 'outside' };
const SESSION_FILE: FilesFailure = { ok: false, reason: 'sessionFile' };

// A path as the delete dialogs list it: a folder ends in '/'.
function shownPath(entry: { readonly relativePath: string; readonly folder: boolean }): string {
  return `${visibleText(entry.relativePath)}${entry.folder ? '/' : ''}`;
}

function joinRelative(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

function baseName(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf('/') + 1);
}

function parentOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/');
  return slash < 0 ? '' : relativePath.slice(0, slash);
}

// A folder with a listing in flight or a link watch; one with neither has no record, so records stay within the folders
// shown expanded plus those being listed.
interface FolderRecord {
  // listings asked and not yet answered
  inFlight: number;
  // the number of the newest listing asked
  asked: number;
  // an answer to a listing numbered at most this watches nothing: an older one applied, or the folder collapsed after it was asked
  settled: number;
  // the link root the folder's applied listing went through, and the folder's own non-recursive watch there
  linked: { readonly via: LinkRoot; watch: Disposable } | undefined;
}

interface Watched {
  // a remote workspace's watch ends with its connection, so the next connection's workspace watches again
  workspace: ProjectWorkspace;
  watcher: Disposable;
  readonly pending: Set<string>;
  timer: NodeJS.Timeout | undefined;
  readonly folders: Map<string, FolderRecord>;
}

/** The Files section's data: lazy listings and confined operations, every path resolved inside its project in main. */
export class FileTree implements Disposable {
  private readonly deps: FileTreeDeps;
  private readonly watched = new Map<string, Watched>();
  private readonly structureListeners = new Set<(projectKey: string) => void>();
  // the projects with a delete whose first question is not answered yet, which take no other delete until it is
  private readonly confirming = new Set<string>();
  private excludeKey = '';
  private excludeMatcher: ExcludeTest = () => false;

  constructor(deps: FileTreeDeps) {
    this.deps = deps;
  }

  /** Fires when an entry of the project is created or deleted (not when a file's content changes). */
  onDidChangeStructure(listener: (projectKey: string) => void): Disposable {
    this.structureListeners.add(listener);
    return { dispose: () => this.structureListeners.delete(listener) };
  }

  /** Whether files.exclude hides relativePath or a folder above it. */
  isExcluded(relativePath: string): boolean {
    return this.matcher()(relativePath);
  }

  /** The exclude patterns hidden now, for Quick Open's ripgrep globs. */
  excludePatterns(): string[] {
    return Object.entries(this.deps.exclude()).filter(([, hidden]) => hidden === true).map(([glob]) => glob);
  }

  /** files.exclude changed: every listing of every watched project may have changed. */
  excludeChanged(): void {
    for (const projectKey of this.watched.keys()) this.deps.changed({ projectKey, relativeDirs: [] });
  }

  async list(projectKey: string, relativeDir: string): Promise<FilesListResult> {
    const project = this.project(projectKey);
    if (!project || !isRelativeOrRoot(relativeDir)) return { ok: false, reason: 'outside' };
    const answered = relativeDir !== '' && this.watch(project) ? this.asking(project.key, relativeDir) : undefined;
    // a host that is not connected, or whose connection ends during the call, fails this listing only
    const listing = await Promise.resolve()
      .then(() => this.deps.workspaces.forProject(projectKey).tree.list(project, relativeDir, this.excludePatterns()))
      .catch((err: unknown): FolderListing => {
        this.deps.log(`[files] listing ${relativeDir || '.'} of ${project.name} failed: ${errorText(err)}`);
        return { ok: false, reason: 'failed' };
      });
    answered?.(listing);
    if (!listing.ok) return listing;
    if (relativeDir === '') this.watch(project);
    const { entries } = listing;
    const ignored = await this.deps.ignored(projectKey, relativeDir, entries).catch((err: unknown) => {
      this.deps.log(`[files] the ignored-file query failed: ${errorText(err)}`);
      return new Set<string>();
    });
    return { ok: true, entries: entries.map((entry) => (ignored.has(entry.name) ? { ...entry, ignored: true as const } : entry)).sort(compareEntries) };
  }

  async create(projectKey: string, relativeDir: string, name: unknown, kind: 'file' | 'dir'): Promise<FilesMutationResult> {
    const project = this.project(projectKey);
    if (!project || !isRelativeOrRoot(relativeDir)) return { ok: false, reason: 'outside' };
    if (!isValidFileName(name, this.deps.target(projectKey).os)) return { ok: false, reason: 'invalidName' };
    const created = await this.files(projectKey).createEntry(project, relativeDir, name, kind);
    if (!created.ok) return failed(created, this.deps.log, `creating ${name}`);
    return { ok: true, relativePath: joinRelative(relativeDir, name) };
  }

  async rename(projectKey: string, relativePath: string, newName: unknown): Promise<FilesMutationResult> {
    const project = this.project(projectKey);
    if (!project || !isRelativeFilePath(relativePath)) return { ok: false, reason: 'outside' };
    if (!isValidFileName(newName, this.deps.target(projectKey).os)) return { ok: false, reason: 'invalidName' };
    const renamed = await this.files(projectKey).renameEntry(project, relativePath, newName);
    if (!renamed.ok) return failed(renamed, this.deps.log, `renaming ${relativePath}`);
    return { ok: true, relativePath: joinRelative(parentOf(relativePath), newName) };
  }

  /**
   * Deletes entries of one project after one question (docs/invariants.md "Files failures"): refusals first, then the question,
   * the trash, one follow-up for what the trash refused, and one toast for what stayed. Each entry is deleted itself, a link
   * never through it; one entry keeps the single-entry wording throughout.
   */
  async deleteMany(projectKey: string, relativePaths: readonly string[]): Promise<FilesDeleteManyResult> {
    const { t } = this.deps;
    if (relativePaths.length > MAX_COPY_IN_PATHS) {
      this.notify('warning', t('Damocles deletes at most {0} items at a time. Delete their folder instead, or fewer at once.', MAX_COPY_IN_PATHS), []);
      return { ok: false, reason: 'failed' };
    }
    if (this.confirming.has(projectKey)) return { ok: false, reason: 'cancelled' };
    const project = this.project(projectKey);
    const stayed: Stayed[] = [];
    const accepted: DeleteTarget[] = [];
    const report = (trashed: number, removed: number): FilesDeleteManyResult => this.reportDelete(projectKey, relativePaths.length, stayed, trashed, removed);
    let permanent = false;
    this.confirming.add(projectKey);
    try {
      // refused before the question; trash and deleteEntry refuse again when they run
      const entries = await eachLimited(relativePaths, ENTRY_CHECKS, async (relativePath) => (project && isRelativeFilePath(relativePath) ? this.settle(relativePath, () => this.files(projectKey).entry(project, relativePath)) : OUTSIDE));
      for (const [index, entry] of entries.entries()) {
        const relativePath = relativePaths[index]!;
        if (!entry.ok) stayed.push({ relativePath, folder: false, failure: entry });
        else if (entry.sessionStore) stayed.push({ relativePath, folder: entry.folder, failure: SESSION_FILE });
        else accepted.push({ relativePath, path: entry.path, folder: entry.folder, identity: entry.identity });
      }
      if (!project || accepted.length === 0) return report(0, 0);
      const target = this.deps.target(projectKey);
      // a remote host has no trash Damocles can reach, so its question says the delete is permanent
      permanent = target.host !== undefined;
      if (await this.deps.ask(this.deleteQuestion(accepted, target)) !== 0) return { ok: false, reason: 'cancelled' };
    } finally {
      this.confirming.delete(projectKey);
    }
    if (permanent) return report(0, await this.deletePermanently(project, accepted, stayed));
    let trashed = 0;
    const refused: TrashRefused[] = [];
    for (const entry of accepted) {
      const { relativePath, folder } = entry;
      // the trash takes a path, so whatever is there now goes
      const confirmed = await this.stillConfirmed(project, entry);
      if (!confirmed.ok) {
        stayed.push({ relativePath, folder, failure: confirmed });
        continue;
      }
      try {
        await this.files(projectKey).trash(confirmed.path);
        trashed++;
      } catch (err) {
        this.deps.log(`[files] moving ${relativePath} to the trash failed: ${errorText(err)}`);
        // a permanent delete would be refused too, so none is offered
        if (err instanceof WriteRefusedError && err.refusal === 'sessionFile') {
          stayed.push({ relativePath, folder, failure: SESSION_FILE });
          continue;
        }
        const now = await this.stillConfirmed(project, entry);
        if (now.ok) refused.push({ entry, message: errorText(err) });
        else stayed.push({ relativePath, folder, failure: now });
      }
    }
    if (refused.length === 0) return report(trashed, 0);
    if (await this.deps.ask(this.trashRefusedQuestion(refused, trashed)) === 0) return report(trashed, await this.deletePermanently(project, refused.map(({ entry }) => entry), stayed));
    if (relativePaths.length === 1) return { ok: false, reason: 'cancelled' };
    for (const { entry, message } of refused) stayed.push({ relativePath: entry.relativePath, folder: entry.folder, failure: { ok: false, reason: 'failed', message } });
    return report(trashed, 0);
  }

  // The question before anything is deleted; one entry keeps the single-entry one.
  private deleteQuestion(accepted: readonly DeleteTarget[], target: FilesTarget): MessageQuestion {
    const { t } = this.deps;
    const host = target.host;
    const actions = [host !== undefined ? t('Delete Permanently') : t('Move to Trash')];
    const only = accepted.length === 1 ? accepted[0] : undefined;
    if (only) {
      const name = visibleText(pathFor(target).basename(only.path));
      return {
        severity: 'danger',
        message: only.folder ? t('Are you sure you want to delete the folder \'{0}\' and its contents?', name) : t('Are you sure you want to delete \'{0}\'?', name),
        detail: host !== undefined ? t('It is deleted permanently on {0}, which has no trash. This action is irreversible.', host) : t('You can restore it from the trash.'),
        actions,
        cancelLabel: t('Cancel'),
      };
    }
    const folders = accepted.filter((entry) => entry.folder).length;
    const count = String(accepted.length);
    return {
      severity: 'danger',
      message: folders === 0 ? t('Are you sure you want to delete the following {0} files?', count)
        : folders === accepted.length ? t('Are you sure you want to delete the following {0} folders and their contents?', count)
          : t('Are you sure you want to delete the following {0} files and folders and their contents?', count),
      detail: host !== undefined ? t('They are deleted permanently on {0}, which has no trash. This action is irreversible.', host) : t('You can restore them from the trash.'),
      preview: previewLines(accepted.map(shownPath), t),
      actions,
      cancelLabel: t('Cancel'),
    };
  }

  // The follow-up for what the trash refused; one entry refused with none trashed keeps the single-entry one.
  private trashRefusedQuestion(refused: readonly TrashRefused[], trashed: number): MessageQuestion {
    const { t } = this.deps;
    const base = { severity: 'danger' as const, actions: [t('Delete Permanently')], cancelLabel: t('Cancel') };
    const only = refused.length === 1 && trashed === 0 ? refused[0] : undefined;
    if (only) {
      const name = visibleText(baseName(only.entry.relativePath));
      return { ...base, message: t('\'{0}\' could not be moved to the trash. Do you want to delete it permanently instead?', name), detail: `${visibleText(only.message)}\n\n${t('This action is irreversible.')}` };
    }
    const count = String(refused.length);
    const of = String(refused.length + trashed);
    const message = trashed === 0 ? t('{0} items could not be moved to the trash. Do you want to delete them permanently instead?', count)
      : refused.length === 1 ? t('{0} of {1} items could not be moved to the trash. Do you want to delete it permanently instead?', count, of)
        : t('{0} of {1} items could not be moved to the trash. Do you want to delete them permanently instead?', count, of);
    const detail = trashed === 0 ? t('This action is irreversible.')
      : trashed === 1 ? t('The other item is in the trash. This action is irreversible.')
        : t('The other {0} are in the trash. This action is irreversible.', String(trashed));
    return { ...base, message, detail, preview: previewLines(refused.map(({ entry, message: reason }) => reasonLine(shownPath(entry), visibleText(reason), MAX_OVERLAY_LABEL_LENGTH)), t) };
  }

  private changedFailure(): FilesFailure {
    return { ok: false, reason: 'failed', message: this.deps.t('It changed while Damocles was asking.') };
  }

  // Where the entry the user confirmed is now, or why it is not there: it went, or another replaced it while the question showed.
  private async stillConfirmed(project: Project, entry: DeleteTarget): Promise<{ readonly ok: true; readonly path: string } | FilesFailure> {
    const now = await this.settle(entry.relativePath, () => this.files(project.key).entry(project, entry.relativePath));
    return !now.ok || isSameEntry(now.identity, entry.identity) ? now : this.changedFailure();
  }

  // Deletes each entry, in order, only while it is the entry the user confirmed: one another replaced while the questions showed
  // is left alone. Answers how many were deleted; each one that stayed joins stayed.
  private async deletePermanently(project: Project, entries: readonly DeleteTarget[], stayed: Stayed[]): Promise<number> {
    let removed = 0;
    for (const entry of entries) {
      const deleted = await this.settle(entry.relativePath, async () => {
        const result = await this.files(project.key).deleteEntry(project, entry.relativePath, entry.identity);
        if (!result.ok && result.reason === 'failed' && result.message !== undefined) this.deps.log(`[files] deleting ${entry.relativePath} failed: ${result.message}`);
        return result;
      });
      if (deleted.ok) {
        removed++;
        continue;
      }
      const failure: FilesFailure = deleted.reason === 'changed' ? this.changedFailure() : { ...deleted, reason: deleted.reason };
      stayed.push({ relativePath: entry.relativePath, folder: entry.folder, failure });
    }
    return removed;
  }

  // One toast for what stayed: the single-entry one when one entry was asked for, else the summary notice with Show details.
  private reportDelete(projectKey: string, total: number, stayed: readonly Stayed[], trashed: number, removed: number): FilesDeleteManyResult {
    if (stayed.length === 0) return { ok: true };
    const { t } = this.deps;
    const hostName = (): string => this.deps.target(projectKey).host ?? '';
    const reason = (item: Stayed): string => filesFailureReason(t, this.deps.render, hostName, item.failure);
    const only = total === 1 ? stayed[0] : undefined;
    if (only) {
      const name = only.relativePath === '' ? this.project(projectKey)?.name ?? '' : baseName(only.relativePath);
      const message = filesFailureMessage(t, this.deps.render, 'delete', name, hostName, only.failure);
      if (message !== undefined) this.notify('error', message, []);
      return { ok: false, reason: 'failed' };
    }
    const summary = deleteSummary(t, { total, trashed, removed, lines: stayed.map((item) => reasonLine(shownPath(item), reason(item))) });
    void this.deps.notify(summary.severity, summary.message, [summary.action])
      .then((answer) => (answer === 0 ? this.deps.ask(summary.details) : undefined))
      .catch((err: unknown) => this.deps.log(`[files] the delete summary could not show: ${errorText(err)}`));
    return { ok: false, reason: 'failed' };
  }

  private notify(severity: 'warning' | 'error', message: string, actions: readonly string[]): void {
    void this.deps.notify(severity, message, actions).catch((err: unknown) => this.deps.log(`[files] a notice could not show: ${errorText(err)}`));
  }

  // A workspace call that throws (its host's connection ended, a LocalizedError) fails that entry only.
  private async settle<T>(relativePath: string, run: () => Promise<T>): Promise<T | FilesFailure> {
    try {
      return await run();
    } catch (err) {
      this.deps.log(`[files] deleting ${relativePath} failed: ${errorText(err)}`);
      return err instanceof LocalizedError ? { ok: false, reason: 'failed', error: err.text } : { ok: false, reason: 'failed', message: errorText(err) };
    }
  }

  /** Copies the entries' paths in their order, one per line; a refusal or a failure copies nothing and is one toast. */
  async copyPaths(projectKey: string, relativePaths: readonly string[], relative: boolean): Promise<void> {
    const { t, log, render } = this.deps;
    if (relativePaths.length > MAX_COPY_IN_PATHS) {
      this.notify('warning', t('Damocles copies the paths of at most {0} items at a time. Select fewer items.', MAX_COPY_IN_PATHS), []);
      return;
    }
    const project = this.project(projectKey);
    const copied = await settleFilesAction(async (): Promise<FilesDeleteResult> => {
      if (!project) return { ok: false, reason: 'missing' };
      if (!relativePaths.every(isRelativeFilePath)) return { ok: false, reason: 'outside' };
      const flavor = pathFor(this.deps.target(projectKey));
      const lines = relativePaths.map((relativePath) => (relative ? relativePath.split('/').join(flavor.sep) : flavor.join(project.fsPath, ...relativePath.split('/'))));
      // the clipboard is this computer's, whichever computer holds the entries
      await this.deps.copy(lines.join(EOL));
      return { ok: true };
    }, log, render);
    if (!copied.ok) this.notify('error', copyPathsFailureMessage(t, render, relativePaths, () => this.deps.target(projectKey).host ?? '', copied), []);
  }

  async reveal(projectKey: string, relativePath: string): Promise<FilesActionResult> {
    const project = this.project(projectKey);
    if (!project) return { ok: false, reason: 'missing' };
    // a path a daemon names is never handed to this computer's file manager, except a WSL distro's (linuxToWindowsPath)
    const target = this.deps.target(projectKey);
    const notHere: FilesActionResult = { ok: false, reason: 'failed', message: this.deps.t('The folder is not on this computer.') };
    if (target.host !== undefined && target.wslDistro === undefined) return notHere;
    const shown = (targetPath: string): string | undefined => (target.wslDistro === undefined ? targetPath : linuxToWindowsPath(target.wslDistro, targetPath));
    if (relativePath === '') {
      const root = shown(project.fsPath);
      return root === undefined ? notHere : this.revealAt(relativePath, root);
    }
    const entry = await this.files(projectKey).entry(project, relativePath).catch((): { ok: false; reason: 'failed' } => ({ ok: false, reason: 'failed' }));
    if (!entry.ok) return entry;
    const at = shown(entry.path);
    return at === undefined ? notHere : this.revealAt(relativePath, at);
  }

  private async revealAt(relativePath: string, absolutePath: string): Promise<FilesActionResult> {
    try {
      await this.deps.reveal(absolutePath);
      return { ok: true };
    } catch (err) {
      // thrown on whole, so its text renders in the user's language, which a message string here would not
      if (err instanceof LocalizedError) throw err;
      this.deps.log(`[files] revealing ${relativePath} failed: ${errorText(err)}`);
      return { ok: false, reason: 'failed', message: errorText(err) };
    }
  }

  /**
   * Starts watching a project for Files and Quick Open, and says whether it is watched; a project whose host is not connected
   * is not, and a later call tries again. A project that left the list stops.
   */
  watch(project: Project): boolean {
    let workspace: ProjectWorkspace;
    try {
      workspace = this.deps.workspaces.forProject(project.key);
    } catch (err) {
      if (err instanceof NotConnectedError) return false;
      throw err;
    }
    const known = this.watched.get(project.key);
    if (known?.workspace === workspace) return true;
    known?.watcher.dispose();
    const state: Watched = known ?? { workspace, watcher: { dispose: () => undefined }, pending: new Set(), timer: undefined, folders: new Map() };
    state.workspace = workspace;
    const watcher = workspace.files.watch(project.fsPath, '**', (event) => {
      if (event.kind !== 'change') this.record(project, state, event.path);
    });
    state.watcher = watcher;
    this.watched.set(project.key, state);
    this.deps.log(`[files] watching ${project.fsPath}`);
    for (const [dir, record] of state.folders) {
      if (!record.linked) continue;
      record.linked.watch.dispose();
      record.linked.watch = this.watchLinked(project.key, state, dir, record.linked.via);
    }
    // what changed before the watch was ready, while the host was away included, was never reported
    void watcher.ready.then(() => {
      if (this.watched.get(project.key) !== state || state.watcher !== watcher) return;
      this.deps.log(`[files] the watch of ${project.fsPath} is live`);
      this.refetch(project.key);
    });
    return true;
  }

  /** A host connected or went away: each watched project whose host now serves a new connection is watched over it. */
  connectionsChanged(): void {
    for (const project of this.deps.projects()) if (this.watched.has(project.key)) this.watch(project);
  }

  /** Stops watching projects that are no longer in the list. */
  projectsChanged(): void {
    const keys = new Set(this.deps.projects().map((project) => project.key));
    for (const [key, state] of this.watched) {
      if (keys.has(key)) continue;
      state.watcher.dispose();
      this.unwatchFolders(state);
      if (state.timer) clearTimeout(state.timer);
      this.watched.delete(key);
    }
  }

  /** The tree stopped showing a folder expanded: neither it nor any folder under it is watched through a link any more. */
  collapsed(projectKey: string, relativeDir: string): void {
    const state = this.watched.get(projectKey);
    if (!state) return;
    for (const [dir, record] of state.folders) {
      if (dir !== relativeDir && !dir.startsWith(`${relativeDir}/`)) continue;
      this.unlink(dir, record);
      if (record.inFlight > 0) record.settled = record.asked;
      else state.folders.delete(dir);
    }
  }

  dispose(): void {
    for (const state of this.watched.values()) {
      state.watcher.dispose();
      this.unwatchFolders(state);
      if (state.timer) clearTimeout(state.timer);
    }
    this.watched.clear();
    this.structureListeners.clear();
  }

  // Counts a listing of a folder of a watched project from its ask; the answer applies its link root only when it is the newest
  // answer so far and the folder did not collapse after the ask, as the shell shows only the newest listing.
  private asking(projectKey: string, relativeDir: string): (listing: FolderListing) => void {
    const state = this.watched.get(projectKey)!;
    const record = state.folders.get(relativeDir) ?? { inFlight: 0, asked: 0, settled: 0, linked: undefined };
    state.folders.set(relativeDir, record);
    record.inFlight++;
    const number = ++record.asked;
    return (listing) => {
      record.inFlight--;
      if (this.watched.get(projectKey) !== state) return;
      if (listing.ok && number > record.settled) {
        record.settled = number;
        this.link(projectKey, state, relativeDir, record, listing.via);
      }
      if (record.inFlight === 0 && !record.linked) state.folders.delete(relativeDir);
    };
  }

  // A folder whose listing went through a link out of the project is watched there; one inside it is the project watch's.
  private link(projectKey: string, state: Watched, dir: string, record: FolderRecord, via: LinkRoot | undefined): void {
    const known = record.linked?.via;
    if (known?.link === via?.link && known?.realRoot === via?.realRoot) return;
    this.unlink(dir, record);
    if (!via) return;
    if (dir !== via.link && !dir.startsWith(`${via.link}/`)) {
      this.deps.log(`[files] not watching ${dir}: its listing names the link ${via.link}, which is not on its path`);
      return;
    }
    record.linked = { via, watch: this.watchLinked(projectKey, state, dir, via) };
  }

  // The folder's direct children at its place under the link root, judged from that root (literalGlob keeps the watch shallow).
  private watchLinked(projectKey: string, state: Watched, dir: string, via: LinkRoot): Disposable {
    const rest = dir === via.link ? '' : dir.slice(via.link.length + 1);
    const watcher = state.workspace.files.watch(via.realRoot, rest === '' ? '*' : `${literalGlob(rest)}/*`, (event) => {
      if (event.kind !== 'change') this.recordLinked(projectKey, state, via, event.path);
    });
    this.deps.log(`[files] watching ${dir} under the link root ${via.realRoot}`);
    // what changed in the folder before its watch was ready was never reported
    void watcher.ready.then(() => {
      if (this.watched.get(projectKey) === state && state.folders.get(dir)?.linked?.watch === watcher) this.deps.changed({ projectKey, relativeDirs: [dir] });
    });
    return watcher;
  }

  private unlink(dir: string, record: FolderRecord): void {
    if (!record.linked) return;
    record.linked.watch.dispose();
    record.linked = undefined;
    this.deps.log(`[files] stopped watching ${dir} under its link root`);
  }

  private unwatchFolders(state: Watched): void {
    for (const record of state.folders.values()) record.linked?.watch.dispose();
    state.folders.clear();
  }

  // every listing of the project and its Quick Open list may be stale
  private refetch(projectKey: string): void {
    this.deps.changed({ projectKey, relativeDirs: [] });
    for (const listener of [...this.structureListeners]) listener(projectKey);
  }

  private record(project: Project, state: Watched, fsPath: string): void {
    this.recordRelative(project.key, state, this.relativeTo(project.key, project.fsPath, fsPath));
  }

  // An event under a link root, named by its path through the link.
  private recordLinked(projectKey: string, state: Watched, via: LinkRoot, fsPath: string): void {
    const below = this.relativeTo(projectKey, via.realRoot, fsPath);
    if (isRelativeFilePath(below)) this.recordRelative(projectKey, state, `${via.link}/${below}`);
  }

  private relativeTo(projectKey: string, base: string, fsPath: string): string {
    const flavor = pathFor(this.deps.target(projectKey));
    return flavor.relative(base, fsPath).split(flavor.sep).join('/');
  }

  private recordRelative(projectKey: string, state: Watched, relative: string): void {
    if (relative === '' || !isRelativeFilePath(relative) || this.isExcluded(relative)) return;
    state.pending.add(parentOf(relative));
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      const relativeDirs = [...state.pending];
      state.pending.clear();
      this.deps.changed({ projectKey, relativeDirs });
      for (const listener of [...this.structureListeners]) listener(projectKey);
    }, CHANGE_BATCH_MS);
  }

  private matcher(): ExcludeTest {
    const patterns = this.excludePatterns();
    const key = JSON.stringify(patterns);
    if (key !== this.excludeKey) {
      this.excludeKey = key;
      this.excludeMatcher = excludeTest(patterns);
    }
    return this.excludeMatcher;
  }

  private files(projectKey: string): WorkspaceFileSystem {
    return this.deps.workspaces.forProject(projectKey).files;
  }

  private project(projectKey: string): Project | undefined {
    return this.deps.projects().find((candidate) => candidate.key === projectKey);
  }

}
