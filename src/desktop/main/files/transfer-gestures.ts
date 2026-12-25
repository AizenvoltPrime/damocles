import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isInsideRealRoot, type Project } from '../../local-services/confine';
import { isValidFileName } from '../../preload/file-names';
import { MAX_COPY_IN_PATHS, type FileRef, type FileRefs, type FilesClipboardSetRequest, type FilesCopyInRequest, type FilesDropRowRequest, type FilesPasteResult, type FilesTransferStartResult } from '../../preload/shell-channels';
import { foldNameOn } from '../../../shared/name-fold';
import { visibleText } from '../../../shared/visible-text';
import type { AskCheckedMessage, CheckedQuestion } from '../message-dialog';
import { previewCount, previewLines } from '../message-preview';
import type { FilesTarget } from './file-tree';
import type { TransferKind } from '../../workspace/transfer-ops';
import type { FilesClipboard, FilesClipboardItem } from './files-clipboard';
import type { TransferRequest, TransferSource } from './file-transfer';

export const LAST_DOWNLOAD_FOLDER_KEY = 'files.lastDownloadFolder';

export interface TransferGestureDeps {
  readonly start: (request: TransferRequest) => Promise<FilesTransferStartResult>;
  readonly connected: (projectKey: string) => boolean;
  // false while the project's host is connected to a Damocles server that carries no transfers
  readonly transfers: (projectKey: string) => boolean;
  readonly projects: () => readonly Project[];
  readonly target: (projectKey: string) => FilesTarget;
  // a local project's folder; undefined for any other, a WSL distro's too, since Windows refuses a drive it mounts through
  // \\wsl.localhost, and the plan refuses a folder dropped into itself there (IntoItself)
  readonly localPathOf: (projectKey: string, relativeDir: string) => string | undefined;
  // a project entry's kind, a link never followed; undefined when it is not there
  readonly kindOf: (file: FileRef) => Promise<TransferKind | undefined>;
  readonly clipboard: FilesClipboard;
  readonly askChecked: AskCheckedMessage;
  readonly notify: (severity: 'info' | 'warning' | 'error', message: string) => void;
  readonly setting: (key: 'confirmDragAndDrop' | 'confirmPasteNative') => boolean;
  // "Don't ask again": the setting turns off in user scope
  readonly stopAsking: (key: 'confirmDragAndDrop' | 'confirmPasteNative') => Promise<void>;
  // the OS pickers; undefined: cancelled
  readonly pickToCopyIn: () => Promise<readonly string[] | undefined>;
  // defaultPath undefined: the OS dialog opens where it opens by default
  readonly pickDownloadFolder: (defaultPath: string | undefined) => Promise<string | undefined>;
  readonly pickDownloadFile: (defaultPath: string) => Promise<string | undefined>;
  readonly lastDownloadFolder: () => string | undefined;
  readonly rememberDownloadFolder: (folder: string) => Promise<void>;
  readonly platform: NodeJS.Platform;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly log: (line: string) => void;
}

const parentOf = (relativePath: string): string => (relativePath.includes('/') ? relativePath.slice(0, relativePath.lastIndexOf('/')) : '');
const projectSources = (projectKey: string, relativePaths: readonly string[]): TransferSource[] => relativePaths.map((relativePath) => ({ kind: 'project', projectKey, relativePath }));

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The shell's Files gestures that start a transfer; each asks what it must, then hands the transfer to the service. */
export class TransferGestures {
  private readonly deps: TransferGestureDeps;
  // the cut whose paste is being started; a cut moves once
  private startingCut: FilesClipboardItem | undefined;

  constructor(deps: TransferGestureDeps) {
    this.deps = deps;
  }

  private folderName(ref: FileRef): string {
    if (ref.relativePath !== '') return path.posix.basename(ref.relativePath);
    return this.deps.projects().find((project) => project.key === ref.projectKey)?.name ?? ref.projectKey;
  }

  // why a transfer to or from the project cannot start, told to the user, before any dialog asks about it
  private offline(projectKey: string): FilesTransferStartResult | undefined {
    if (!this.deps.connected(projectKey)) {
      this.deps.notify('warning', this.deps.t('{0} is offline. Reconnect to copy files.', this.deps.target(projectKey).host ?? projectKey));
      return { ok: false, reason: 'offline' };
    }
    if (this.deps.transfers(projectKey)) return undefined;
    // only a remote project's host can lack the transfers, and a remote project always names its host
    const host = this.deps.target(projectKey).host ?? this.folderName({ projectKey, relativePath: '' });
    this.deps.notify('warning', this.deps.t('The Damocles server on {0} is too old to copy files. Reconnect to update it.', visibleText(host)));
    return { ok: false, reason: 'refused' };
  }

  // a folder's real path, or why it cannot be read, for the user
  private async realFolder(folder: string): Promise<{ readonly real: string } | { readonly refused: string }> {
    try {
      return { real: await fs.realpath(folder) };
    } catch (err) {
      this.deps.log(`[files] ${folder} cannot be read: ${errorText(err)}`);
      return { refused: this.deps.t('\'{0}\' is no longer there or cannot be read.', visibleText(folder)) };
    }
  }

  // each path must be absolute, present by lstat, no drive or file system root, and neither the destination nor a folder
  // holding it
  private async checkedPaths(paths: readonly string[], destination: FileRef): Promise<readonly string[] | string> {
    const { t } = this.deps;
    const destPath = this.deps.localPathOf(destination.projectKey, destination.relativePath);
    const dest = destPath === undefined ? undefined : await this.realFolder(destPath);
    if (dest && 'refused' in dest) return dest.refused;
    const realDest = dest?.real;
    const parents = new Map<string, Awaited<ReturnType<typeof this.realFolder>>>();
    const reals: string[] = [];
    for (const candidate of paths) {
      if (!path.isAbsolute(candidate)) return t('\'{0}\' is not a file or folder on this computer.', visibleText(candidate));
      if (path.basename(candidate) === '') return t('\'{0}\' is a whole drive. Copy the folders in it instead.', visibleText(candidate));
      try {
        await fs.lstat(candidate);
      } catch (err) {
        this.deps.log(`[files] a copy-in path cannot be read: ${errorText(err)}`);
        return t('\'{0}\' is not a file or folder on this computer.', visibleText(candidate));
      }
      const folder = path.dirname(candidate);
      const parent = parents.get(folder) ?? (await this.realFolder(folder));
      parents.set(folder, parent);
      if ('refused' in parent) {
        if (realDest !== undefined) return parent.refused;
        reals.push(path.resolve(candidate));
        continue;
      }
      // the item itself, never what a link at it leads to
      const realItem = path.join(parent.real, path.basename(candidate));
      if (realDest !== undefined && isInsideRealRoot(realItem, realDest)) return t('Damocles can\'t copy \'{0}\' into itself.', visibleText(path.basename(candidate)));
      reals.push(realItem);
    }
    return this.outermost(paths, reals);
  }

  // The paths no other one of them holds, whose copy brings them along: a search in the file manager selects both. reals: each
  // one's real path, by which they compare
  private outermost(paths: readonly string[], reals: readonly string[]): string[] {
    const keyOf = (real: string): string => foldNameOn(this.deps.platform, real);
    const named = new Set(reals.map(keyOf));
    return paths.filter((_candidate, index) => {
      for (let at = reals[index]!; path.dirname(at) !== at;) {
        at = path.dirname(at);
        if (named.has(keyOf(at))) return false;
      }
      return true;
    });
  }

  /** A drop or paste of files from the OS file manager, or the picker's answer. */
  async copyIn(request: FilesCopyInRequest | { readonly projectKey: string; readonly relativeDir: string; readonly paths: readonly string[]; readonly withoutPath: 0; readonly origin: 'picker' }): Promise<FilesTransferStartResult> {
    const { t } = this.deps;
    const destination: FileRef = { projectKey: request.projectKey, relativePath: request.relativeDir };
    if (!this.deps.projects().some((project) => project.key === request.projectKey)) return { ok: false, reason: 'refused' };
    if (request.withoutPath > 0) this.deps.notify('warning', t('{0} of the dropped items are not files on this computer, such as an image from a web page, and were not copied.', request.withoutPath));
    if (request.paths.length === 0) return { ok: false, reason: 'refused' };
    if (request.paths.length > MAX_COPY_IN_PATHS) {
      this.deps.notify('warning', t('Damocles copies at most {0} items at a time. Copy their folder instead, or fewer at once.', MAX_COPY_IN_PATHS));
      return { ok: false, reason: 'refused' };
    }
    const offline = this.offline(request.projectKey);
    if (offline) return offline;
    const checked = await this.checkedPaths(request.paths, destination);
    if (typeof checked === 'string') {
      this.deps.notify('warning', checked);
      return { ok: false, reason: 'refused' };
    }
    if (request.origin === 'paste' && this.deps.setting('confirmPasteNative')) {
      const count = checked.length;
      const answer = await this.deps.askChecked({
        severity: 'info',
        message: count === 1
          ? t('Paste \'{0}\' into \'{1}\'?', visibleText(path.basename(checked[0]!)), visibleText(this.folderName(destination)))
          : t('Paste {0} items into \'{1}\'?', count, visibleText(this.folderName(destination))),
        actions: [t('Paste')],
        cancelLabel: t('Cancel'),
        defaultAction: 0,
        checkbox: { label: t('Don\'t ask again'), checked: false },
      });
      if (answer.action !== 0) return { ok: false, reason: 'cancelled' };
      if (answer.checked) await this.deps.stopAsking('confirmPasteNative');
    }
    return this.deps.start({ op: 'copy', sources: checked.map((candidate) => ({ kind: 'local', path: candidate })), destination: { kind: 'project', projectKey: request.projectKey, relativeDir: request.relativeDir } });
  }

  /** "Copy files here...": the OS picker, then the same copy as a drop. */
  async pickCopyIn(folder: FileRef): Promise<FilesTransferStartResult> {
    const offline = this.offline(folder.projectKey);
    if (offline) return offline;
    const paths = await this.deps.pickToCopyIn();
    if (!paths || paths.length === 0) return { ok: false, reason: 'cancelled' };
    return this.copyIn({ projectKey: folder.projectKey, relativeDir: folder.relativePath, paths, withoutPath: 0, origin: 'picker' });
  }

  /** Copy or Cut of Files entries; past MAX_COPY_IN_PATHS the clipboard keeps what it held. */
  setClipboard(request: FilesClipboardSetRequest): void {
    const { t } = this.deps;
    if (request.refs.relativePaths.length > MAX_COPY_IN_PATHS) {
      this.deps.notify('warning', request.op === 'cut'
        ? t('Damocles cuts at most {0} items at a time. Cut their folder instead, or fewer at once.', MAX_COPY_IN_PATHS)
        : t('Damocles copies at most {0} items at a time. Copy their folder instead, or fewer at once.', MAX_COPY_IN_PATHS));
      return;
    }
    this.deps.clipboard.set(request.op, request.refs);
  }

  // a transfer of entries into toDir that must not start, told to the user: past the bound, or an entry that is toDir or holds it
  private refusedEntries(op: 'copy' | 'move', refs: FileRefs, toDir: FileRef): boolean {
    const { t } = this.deps;
    if (refs.relativePaths.length > MAX_COPY_IN_PATHS) {
      this.deps.notify('warning', op === 'move'
        ? t('Damocles moves at most {0} items at a time. Move their folder instead, or fewer at once.', MAX_COPY_IN_PATHS)
        : t('Damocles copies at most {0} items at a time. Copy their folder instead, or fewer at once.', MAX_COPY_IN_PATHS));
      return true;
    }
    if (refs.projectKey !== toDir.projectKey) return false;
    const holder = refs.relativePaths.find((entry) => toDir.relativePath === entry || toDir.relativePath.startsWith(`${entry}/`));
    if (holder === undefined) return false;
    const name = visibleText(path.posix.basename(holder));
    this.deps.notify('warning', op === 'move' ? t('Damocles can\'t move \'{0}\' into itself.', name) : t('Damocles can\'t copy \'{0}\' into itself.', name));
    return true;
  }

  private request(op: 'copy' | 'move', refs: FileRefs, relativePaths: readonly string[], toDir: FileRef): TransferRequest {
    const inToDir = this.inFolder(refs, toDir);
    return {
      op,
      sources: projectSources(refs.projectKey, relativePaths),
      destination: { kind: 'project', projectKey: toDir.projectKey, relativeDir: toDir.relativePath },
      ...(inToDir.length === 0 ? {} : op === 'copy' ? { keepBothWithItself: true } : { stays: inToDir }),
    };
  }

  // the entries already in toDir
  private inFolder(refs: FileRefs, toDir: FileRef): readonly string[] {
    return refs.projectKey === toDir.projectKey ? refs.relativePaths.filter((entry) => parentOf(entry) === toDir.relativePath) : [];
  }

  // the entries a move into toDir changes: one already in toDir stays where it is
  private moved(refs: FileRefs, toDir: FileRef): readonly string[] {
    if (refs.projectKey !== toDir.projectKey) return refs.relativePaths;
    return refs.relativePaths.filter((entry) => parentOf(entry) !== toDir.relativePath);
  }

  // the names a move of several entries lists, a folder's ending in '/'; only the ones previewLines shows are looked up, and a
  // lookup that fails leaves the name without '/', since start reports what stops the move
  private async previewNames(projectKey: string, relativePaths: readonly string[]): Promise<string[]> {
    const kinds = await Promise.all(relativePaths.slice(0, previewCount(relativePaths.length)).map((relativePath) => this.deps.kindOf({ projectKey, relativePath }).catch((err: unknown) => {
      this.deps.log(`[files] looking up ${relativePath} failed: ${errorText(err)}`);
      return undefined;
    })));
    return relativePaths.map((entry, index) => `${visibleText(path.posix.basename(entry))}${kinds[index] === 'dir' ? '/' : ''}`);
  }

  private async moveQuestion(refs: FileRefs, relativePaths: readonly string[], toDir: FileRef): Promise<CheckedQuestion> {
    const { t } = this.deps;
    const mac = this.deps.platform === 'darwin';
    const folder = visibleText(this.folderName(toDir));
    const asked = relativePaths.length === 1
      ? {
        message: t('Move \'{0}\' into \'{1}\'?', visibleText(path.posix.basename(relativePaths[0]!)), folder),
        detail: mac ? t('Open tabs follow the file. Hold Option while dropping to copy instead.') : t('Open tabs follow the file. Hold Ctrl while dropping to copy instead.'),
      }
      : {
        message: t('Move {0} items into \'{1}\'?', relativePaths.length, folder),
        detail: mac ? t('Open tabs follow the files. Hold Option while dropping to copy instead.') : t('Open tabs follow the files. Hold Ctrl while dropping to copy instead.'),
        preview: previewLines(await this.previewNames(refs.projectKey, relativePaths), t),
      };
    return { severity: 'info', ...asked, actions: [t('Move')], cancelLabel: t('Cancel'), defaultAction: 0, checkbox: { label: t('Don\'t ask again'), checked: false } };
  }

  /** Files rows dropped on a folder as one transfer: a move after its confirm, or a copy with the modifier held. */
  async dropRow(request: FilesDropRowRequest): Promise<FilesTransferStartResult> {
    const { from, toDir, copy } = request;
    const op = copy ? 'copy' : 'move';
    if (this.refusedEntries(op, from, toDir)) return { ok: false, reason: 'refused' };
    const relativePaths = copy ? from.relativePaths : this.moved(from, toDir);
    if (relativePaths.length === 0) return { ok: false, reason: 'cancelled' };
    for (const key of new Set([from.projectKey, toDir.projectKey])) {
      const offline = this.offline(key);
      if (offline) return offline;
    }
    if (!copy && this.deps.setting('confirmDragAndDrop')) {
      const answer = await this.deps.askChecked(await this.moveQuestion(from, relativePaths, toDir));
      if (answer.action !== 0) return { ok: false, reason: 'cancelled' };
      if (answer.checked) await this.deps.stopAsking('confirmDragAndDrop');
    }
    return this.deps.start(this.request(op, from, relativePaths, toDir));
  }

  /**
   * Paste of the window's Files clipboard into a folder as one transfer; a copy into its own folder keeps both without asking,
   * and a cut whose paste is still being started pastes nothing.
   */
  async paste(toDir: FileRef): Promise<FilesPasteResult> {
    const item = this.deps.clipboard.current();
    if (!item) return { ok: false, reason: 'empty' };
    if (item === this.startingCut) return { ok: false, reason: 'cancelled' };
    const { refs } = item;
    const op = item.op === 'cut' ? 'move' : 'copy';
    if (this.refusedEntries(op, refs, toDir)) return { ok: false, reason: 'refused' };
    const relativePaths = op === 'move' ? this.moved(refs, toDir) : refs.relativePaths;
    if (relativePaths.length === 0) {
      this.deps.clipboard.clearCut();
      return { ok: false, reason: 'cancelled' };
    }
    for (const key of new Set([refs.projectKey, toDir.projectKey])) {
      const offline = this.offline(key);
      if (offline) return offline;
    }
    const request = this.request(op, refs, relativePaths, toDir);
    if (item.op === 'copy') return this.deps.start(request);
    this.startingCut = item;
    try {
      const started = await this.deps.start(request);
      // the start waits for its walks and questions, and the user may have cut other entries meanwhile
      if (started.ok && this.deps.clipboard.current() === item) this.deps.clipboard.clearCut();
      return started;
    } finally {
      if (this.startingCut === item) this.startingCut = undefined;
    }
  }

  /**
   * Download... of remote entries: one file through the Save dialog, anything else through one folder picker, each entry landing
   * as <picked>/<name>, in one transfer. Of several, the plan leaves out and lists a link, one that is gone or a refused name.
   */
  async download(files: FileRefs): Promise<FilesTransferStartResult> {
    if (this.deps.target(files.projectKey).host === undefined) return { ok: false, reason: 'refused' };
    if (files.relativePaths.length > MAX_COPY_IN_PATHS) {
      this.deps.notify('warning', this.deps.t('Damocles downloads at most {0} items at a time. Download their folder instead, or fewer at once.', MAX_COPY_IN_PATHS));
      return { ok: false, reason: 'refused' };
    }
    const offline = this.offline(files.projectKey);
    if (offline) return offline;
    return files.relativePaths.length === 1
      ? this.downloadOne({ projectKey: files.projectKey, relativePath: files.relativePaths[0]! })
      : this.downloadInto(files.projectKey, files.relativePaths);
  }

  private async downloadOne(file: FileRef): Promise<FilesTransferStartResult> {
    const { t } = this.deps;
    let kind: TransferKind | undefined;
    try {
      kind = await this.deps.kindOf(file);
    } catch (err) {
      this.deps.log(`[files] looking up ${file.relativePath} failed: ${errorText(err)}`);
      const offline = this.offline(file.projectKey);
      if (offline) return offline;
      this.deps.notify('warning', t('\'{0}\' is no longer there or cannot be read.', visibleText(this.folderName(file))));
      return { ok: false, reason: 'failed' };
    }
    if (kind === undefined) {
      this.deps.notify('warning', t('\'{0}\' is no longer there.', visibleText(this.folderName(file))));
      return { ok: false, reason: 'refused' };
    }
    const name = this.folderName(file);
    // a link never leaves its host, and the Save dialog would name a file the plan then refuses
    if (kind === 'link') {
      this.deps.notify('warning', t('\'{0}\' is a link. Download the file or folder it leads to instead.', visibleText(name)));
      return { ok: false, reason: 'refused' };
    }
    if (!isValidFileName(name, this.deps.platform)) {
      this.deps.notify('warning', t('\'{0}\' is not a name this computer allows, so it was not downloaded.', visibleText(name)));
      return { ok: false, reason: 'refused' };
    }
    if (kind === 'dir') return this.downloadInto(file.projectKey, [file.relativePath]);
    const last = this.deps.lastDownloadFolder();
    // before the first download the Save dialog opens in its own default folder with the file's name
    const chosen = await this.deps.pickDownloadFile(last === undefined ? name : path.join(last, name));
    if (chosen === undefined) return { ok: false, reason: 'cancelled' };
    const chosenName = path.basename(chosen);
    if (!path.isAbsolute(chosen) || !isValidFileName(chosenName, this.deps.platform)) return { ok: false, reason: 'refused' };
    await this.deps.rememberDownloadFolder(path.dirname(chosen));
    return this.deps.start({ op: 'download', sources: projectSources(file.projectKey, [file.relativePath]), destination: { kind: 'download', folder: path.dirname(chosen), name: chosenName } });
  }

  private async downloadInto(projectKey: string, relativePaths: readonly string[]): Promise<FilesTransferStartResult> {
    const picked = await this.deps.pickDownloadFolder(this.deps.lastDownloadFolder());
    if (picked === undefined) return { ok: false, reason: 'cancelled' };
    if (!path.isAbsolute(picked)) return { ok: false, reason: 'refused' };
    await this.deps.rememberDownloadFolder(picked);
    return this.deps.start({ op: 'download', sources: projectSources(projectKey, relativePaths), destination: { kind: 'download', folder: picked } });
  }
}
