// Save a copy of a PDF tab (docs/invariants.md "Desktop host", file viewers): one copy at a time per tab, to the path a Save
// dialog answered and never the open file itself, through a temp file and a rename. A copy with no filled field streams the
// file's ranged reads; a filled one takes the view's chunks, which the bridge checked. Main never parses a copy's bytes.
import { randomUUID } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { wslDriveAlias } from '../../../core/served-pages/data-stores';
import { release } from '../../../core/served-pages/preview-reader';
import type { PdfCopyFailure, PdfFormState, ViewerCopyRefusal } from '../../../shared/file-viewer-api';
import type { PdfCopyBand } from '../../preload/shell-channels';
import type { ViewerRangeRead } from '../documents/document-service';
import type { AskMessage } from '../message-dialog';
import { openSaveFile, SessionFileRefusedError, type SaveFileWriter } from '../platform/save-file';
import { FILE_CHUNK_BYTES } from './viewer-page';

/** Why the owner takes no Save a copy of a tab now: `message` is fixed text for logs, `text` the localized reason a toast shows. */
export class CopyRefused extends Error {
  readonly text: string;
  constructor(message: string, text: string) {
    super(message);
    this.name = 'CopyRefused';
    this.text = text;
  }
}

/** The PDF a tab shows, as a copy of it needs it. */
export interface PdfCopySource {
  readonly documentId: string;
  readonly name: string;
  // the file as this computer's file system reaches it (a WSL distro's through its share, a file in its drive mounts by the
  // drive's path); undefined for another host's
  readonly localPath?: string;
  // the remote host's name; a remote PDF's copy is saved on this computer, starting in its Downloads folder
  readonly host?: string;
  readonly sizeBytes: number;
  readonly form: PdfFormState;
}

export interface PdfCopiesDeps {
  // the tab's PDF; undefined once the tab or its document is gone
  readonly source: (tabId: string) => PdfCopySource | undefined;
  // issues requestId on the tab's live view and sends it the copy command; false when the tab has no live view
  readonly requestFromView: (tabId: string, requestId: string) => boolean;
  // ends requestId on the tab's view, which stops sending
  readonly cancelInView: (tabId: string, requestId: string) => void;
  // the file's bytes the tab's view has loaded
  readonly loadedBytes: (tabId: string) => number;
  readonly readRange: (documentId: string, offset: number, length: number) => Promise<ViewerRangeRead>;
  // the tab's PDF can be read: its host is connected, or its view reads a kept original
  readonly reads: (tabId: string) => boolean;
  // main's Save dialog; undefined when the user cancelled it
  readonly chooseFile: (options: { readonly title: string; readonly defaultPath: string; readonly filters: ReadonlyArray<{ readonly name: string; readonly extensions: string[] }> }) => Promise<string | undefined>;
  readonly ask: AskMessage;
  readonly notify: (severity: 'info' | 'error', message: string, actions: readonly string[]) => Promise<number | undefined>;
  // the toast's Open: the copy in a new PDF tab
  readonly openCopy: (filePath: string) => Promise<void>;
  readonly reveal: (filePath: string) => Promise<void>;
  // this computer's Downloads folder; undefined where the OS resolves none (missing, redirected, a bare test home)
  readonly downloadsDir: () => string | undefined;
  // the quit waits for each copy to settle, so no temp file outlives it
  readonly joinQuit: (work: Promise<unknown>) => void;
  // a filled copy is in place: the tab's fields are saved
  readonly saved: (tabId: string) => void;
  // the failure toast's Try Again: the owner's Save a copy, which rejects with CopyRefused where the tab takes none now
  readonly retry: (tabId: string) => Promise<PdfCopyOutcome>;
  // a tab's band changed
  readonly changed: () => void;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly platform: NodeJS.Platform;
  readonly log: (line: string) => void;
}

export type PdfCopyOutcome = 'saved' | 'cancelled' | 'failed';

// Why a copy stopped short; each names its toast's reason.
type StopReason =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'offline' }
  | { readonly kind: 'read'; readonly reason: Exclude<ViewerRangeRead, { ok: true }>['reason'] }
  | { readonly kind: 'view'; readonly why: ViewerCopyRefusal | PdfCopyFailure }
  | { readonly kind: 'viewGone' }
  // the chosen path became the source's file before the rename
  | { readonly kind: 'replacesSource' }
  | { readonly kind: 'sessionFile' }
  | { readonly kind: 'write'; readonly message: string };

class CopyStopped extends Error {
  readonly reason: StopReason;
  constructor(reason: StopReason) {
    super(`The copy stopped: ${reason.kind}`);
    this.reason = reason;
  }
}

interface Copy {
  readonly tabId: string;
  kind: 'filled' | 'plain';
  phase: PdfCopyBand['phase'];
  bytesDone: number;
  readonly sizeBytes: number;
  readonly documentId: string;
  requestId: string | undefined;
  writer: SaveFileWriter | undefined;
  // the rename's last check that the chosen path is still not the source; set once the path is chosen
  notSource: (() => Promise<void>) | undefined;
  // the first stop before the commit; the work checks it before each read and write
  stoppedBy: StopReason | undefined;
  // fires with the first stop, so a read waiting on a lost host gives up at once
  readonly stopping: AbortController;
  // the rename runs: no stop applies any more
  committing: boolean;
  // a filled copy's wait for its page: resolved once the copy is in place, rejected by a stop
  wait: { readonly resolve: () => void; readonly reject: (err: CopyStopped) => void } | undefined;
}

// The band repaints at most this often while bytes flow.
const PUBLISH_MS = 100;

const reasonOf = (err: unknown): StopReason => (err instanceof CopyStopped ? err.reason : err instanceof SessionFileRefusedError ? { kind: 'sessionFile' } : { kind: 'write', message: errorText(err) });

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException | undefined)?.code ?? '');

/** A path as this computer's file system reaches it most directly: on Windows a WSL distro's drive mount as that drive's path. */
export function directPath(file: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? wslDriveAlias(file) ?? file : file;
}

// Device and inode also catch another case, a short name, a link and a second share path; a path that names no file yet is
// never the source. docs/invariants.md "Desktop host", file viewers, Forms and copies
export async function namesSameFile(chosen: string, source: string, platform: NodeJS.Platform): Promise<boolean> {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const [a, b] = [directPath(chosen, platform), directPath(source, platform)];
  const key = (file: string): string => (platform === 'win32' ? paths.resolve(file).toLowerCase() : paths.resolve(file));
  if (key(a) === key(b)) return true;
  let stats: [BigIntStats, BigIntStats];
  try {
    stats = await Promise.all([fs.stat(a, { bigint: true }), fs.stat(b, { bigint: true })]);
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
  return sameFile(stats[0], stats[1]);
}

const sameFile = (a: Pick<BigIntStats, 'dev' | 'ino'>, b: Pick<BigIntStats, 'dev' | 'ino'>): boolean => a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;

// The file at `file`'s identity, or undefined while no file is there.
async function identityOf(file: string): Promise<BigIntStats | undefined> {
  try {
    return await fs.stat(file, { bigint: true });
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

export class PdfCopies {
  private readonly deps: PdfCopiesDeps;
  private readonly copies = new Map<string, Copy>();
  private readonly runs = new Map<string, Promise<PdfCopyOutcome>>();
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private publishedAt = 0;

  constructor(deps: PdfCopiesDeps) {
    this.deps = deps;
  }

  /** The tab's band while a copy runs. */
  band(tabId: string): PdfCopyBand | undefined {
    const copy = this.copies.get(tabId);
    if (!copy) return undefined;
    if (copy.phase === 'loading') return { kind: copy.kind, phase: 'loading', bytesDone: Math.min(this.deps.loadedBytes(tabId), copy.sizeBytes), bytesTotal: copy.sizeBytes };
    if (copy.phase === 'writing' && copy.kind === 'filled') return { kind: 'filled', phase: 'writing', bytesDone: copy.bytesDone };
    return { kind: copy.kind, phase: copy.phase, bytesDone: copy.bytesDone, ...(copy.phase === 'writing' ? { bytesTotal: copy.sizeBytes } : {}) };
  }

  running(tabId: string): boolean {
    return this.copies.has(tabId);
  }

  /** The tab's copy under way, which a caller may wait for; undefined while none runs. */
  current(tabId: string): Promise<PdfCopyOutcome> | undefined {
    return this.runs.get(tabId);
  }

  // Asks where, then saves the copy; resolves once it ended and its temp file is gone, after its toast showed.
  // docs/invariants.md "Desktop host", file viewers, Forms and copies
  save(tabId: string): Promise<PdfCopyOutcome> {
    if (this.copies.has(tabId)) return Promise.reject(new Error('A copy of this PDF is already being saved'));
    const source = this.deps.source(tabId);
    if (!source) return Promise.reject(new Error('The tab shows no PDF to copy'));
    const copy: Copy = { tabId, kind: source.form === 'none' ? 'plain' : 'filled', phase: 'choosing', bytesDone: 0, sizeBytes: source.sizeBytes, documentId: source.documentId, requestId: undefined, writer: undefined, notSource: undefined, stoppedBy: undefined, stopping: new AbortController(), committing: false, wait: undefined };
    this.copies.set(tabId, copy);
    this.publish(true);
    const run = this.run(tabId, copy, source).finally(() => {
      this.copies.delete(tabId);
      this.runs.delete(tabId);
      this.publish(true);
    });
    this.runs.set(tabId, run);
    this.deps.joinQuit(run);
    return run;
  }

  /** The band's Cancel: the copy stops and its temp file goes; the fields stay filled. Nothing while the Save dialog is open. */
  cancel(tabId: string): void {
    const copy = this.copies.get(tabId);
    if (copy && copy.phase !== 'choosing') this.stop(copy, { kind: 'cancelled' });
  }

  /** The tab closed: its copy stops with no toast. */
  tabClosed(tabId: string): void {
    const copy = this.copies.get(tabId);
    if (copy) this.stop(copy, { kind: 'cancelled' });
  }

  /** The window closed or the app quits: every copy stops with no toast; save() settles once its temp file is gone. */
  stopAll(): void {
    for (const copy of this.copies.values()) this.stop(copy, { kind: 'cancelled' });
  }

  /** The tab's view went (a crash, a rebuild, the window closed): a filled copy it was sending fails. */
  viewGone(tabId: string): void {
    const copy = this.copies.get(tabId);
    if (copy?.requestId !== undefined) this.stop(copy, { kind: 'viewGone' });
  }

  /** A host went away: a copy that still reads from it fails; a filled one whose page sends its bytes already goes on. */
  connectionsChanged(): void {
    for (const [tabId, copy] of this.copies) {
      const reading = copy.kind === 'plain' ? copy.phase === 'writing' : copy.phase === 'loading';
      if (reading && !this.deps.reads(tabId)) this.stop(copy, { kind: 'offline' });
    }
  }

  /** The tab's view loaded more of the file. */
  loaded(tabId: string): void {
    if (this.copies.get(tabId)?.phase === 'loading') this.publish(false);
  }

  /** A chunk the bridge took for the tab's pending request; resolves once written, rejects once the copy ended. */
  async chunk(tabId: string, requestId: string, bytes: Uint8Array): Promise<void> {
    const copy = this.pending(tabId, requestId);
    copy.phase = 'writing';
    await this.write(copy, bytes);
    this.publish(false);
  }

  /** The end the bridge took: the copy goes in place, and no stop applies from here. */
  async end(tabId: string, requestId: string): Promise<void> {
    const copy = this.pending(tabId, requestId);
    copy.requestId = undefined;
    copy.committing = true;
    try {
      await copy.writer!.commit(copy.notSource);
    } catch (err) {
      copy.committing = false;
      this.stop(copy, reasonOf(err));
      throw err;
    }
    copy.wait?.resolve();
  }

  /** The bridge refused the page's bytes, or the page failed to build them. */
  stopped(tabId: string, requestId: string, why: ViewerCopyRefusal | PdfCopyFailure): void {
    const copy = this.copies.get(tabId);
    if (!copy || copy.requestId !== requestId) return;
    copy.requestId = undefined;
    this.stop(copy, { kind: 'view', why });
  }

  dispose(): void {
    clearTimeout(this.publishTimer);
    this.stopAll();
  }

  private async run(tabId: string, copy: Copy, source: PdfCopySource): Promise<PdfCopyOutcome> {
    let target: string | undefined;
    try {
      target = await this.choose(source);
      const now = this.deps.source(tabId);
      if (target === undefined || !now) return 'cancelled';
      this.check(copy);
      copy.notSource = await this.notSource(target, source);
      copy.kind = now.form === 'none' ? 'plain' : 'filled';
      copy.phase = copy.kind === 'filled' ? 'loading' : 'writing';
      this.publish(true);
      copy.writer = await openSaveFile(target, { platform: this.deps.platform, log: this.deps.log });
      if (copy.kind === 'plain') await this.copyFile(copy);
      else await this.copyFromView(tabId, copy);
    } catch (err) {
      if (copy.requestId !== undefined) this.deps.cancelInView(tabId, copy.requestId);
      await copy.writer?.abort();
      const reason = reasonOf(err);
      if (reason.kind === 'cancelled') return 'cancelled';
      this.failed(tabId, source, reason);
      return 'failed';
    }
    if (copy.kind === 'filled') this.deps.saved(tabId);
    this.toastSaved(source.name, target);
    return 'saved';
  }

  // The first stop before the commit wins: it aborts the work and rejects a filled copy's wait.
  private stop(copy: Copy, reason: StopReason): void {
    if (copy.committing || copy.stoppedBy) return;
    copy.stoppedBy = reason;
    copy.stopping.abort();
    copy.wait?.reject(new CopyStopped(reason));
  }

  private check(copy: Copy): void {
    if (copy.stoppedBy) throw new CopyStopped(copy.stoppedBy);
  }

  // The check the rename runs: the chosen path names neither the source's path nor the file the source is now, which a Files
  // rename of the original onto the chosen name during the copy would make it.
  private async notSource(target: string, source: PdfCopySource): Promise<(() => Promise<void>) | undefined> {
    const { localPath } = source;
    if (localPath === undefined) return undefined;
    const { platform } = this.deps;
    const original = await identityOf(directPath(localPath, platform));
    return async () => {
      const now = await identityOf(directPath(target, platform));
      if ((original !== undefined && now !== undefined && sameFile(now, original)) || (await namesSameFile(target, localPath, platform))) throw new CopyStopped({ kind: 'replacesSource' });
    };
  }

  // A write in the copy's own temp file; a failed one stops the copy.
  private async write(copy: Copy, bytes: Uint8Array): Promise<void> {
    this.check(copy);
    try {
      await copy.writer!.write(bytes);
    } catch (err) {
      this.stop(copy, { kind: 'write', message: errorText(err) });
      throw new CopyStopped(copy.stoppedBy ?? { kind: 'write', message: errorText(err) });
    }
    copy.bytesDone += bytes.byteLength;
  }

  private pending(tabId: string, requestId: string): Copy {
    const copy = this.copies.get(tabId);
    if (!copy || copy.requestId !== requestId || !copy.writer) throw new Error('No copy of this tab is waiting for these bytes');
    this.check(copy);
    return copy;
  }

  // The Save dialog, again after the open file's own path; undefined when the user cancelled.
  private async choose(source: PdfCopySource): Promise<string | undefined> {
    const { t } = this.deps;
    const base = source.name.replace(/\.pdf$/i, '');
    const name = `${source.form === 'none' ? t('{0} copy', base) : t('{0} (filled)', base)}.pdf`;
    const folder = source.host === undefined && source.localPath !== undefined ? path.dirname(source.localPath) : this.deps.downloadsDir();
    // no Downloads folder: the bare name, so the dialog starts in the folder it showed last
    const options = { title: t('Save a Copy of {0}', source.name), defaultPath: folder === undefined ? name : path.join(folder, name), filters: [{ name: t('PDF Documents'), extensions: ['pdf'] }] };
    for (;;) {
      const chosen = await this.deps.chooseFile(options);
      if (chosen === undefined) return undefined;
      if (source.localPath === undefined || !(await namesSameFile(chosen, source.localPath, this.deps.platform))) return chosen;
      const again = await this.deps.ask({
        severity: 'warning',
        message: t('A copy can\'t replace the PDF it was made from.'),
        detail: t('Choose another name.'),
        actions: [t('Choose Another Name')],
        defaultAction: 0,
      });
      if (again !== 0) return undefined;
    }
  }

  // The work's answer, or the copy's stop as soon as it comes, whichever is first; the work starts only while the copy runs.
  private unlessStopped<T>(copy: Copy, start: () => Promise<T>): Promise<T> {
    this.check(copy);
    const work = start();
    return new Promise<T>((resolve, reject) => {
      const stopped = (): void => reject(new CopyStopped(copy.stoppedBy!));
      copy.stopping.signal.addEventListener('abort', stopped, { once: true });
      void work.then(resolve, reject).finally(() => copy.stopping.signal.removeEventListener('abort', stopped));
    });
  }

  // A plain copy: the file's ranged reads, one bounded chunk at a time, straight into the temp file; it commits only once
  // every byte of the pinned size arrived in order.
  private async copyFile(copy: Copy): Promise<void> {
    const short: StopReason = { kind: 'read', reason: 'changed' };
    let offset = 0;
    try {
      while (offset < copy.sizeBytes) {
        const read = await this.unlessStopped(copy, () => {
          const reading = this.deps.readRange(copy.documentId, offset, FILE_CHUNK_BYTES);
          // a read the stop left behind is released once it answers; its failure reaches the copy through unlessStopped
          void reading.then((late) => (copy.stoppedBy && late.ok ? release(late.chunks).catch((err: unknown) => this.deps.log(`[file-viewer] releasing a copy's read failed: ${errorText(err)}`)) : undefined), () => undefined);
          return reading;
        });
        if (!read.ok) throw new CopyStopped(read.reason === 'offline' ? { kind: 'offline' } : { kind: 'read', reason: read.reason });
        let got = 0;
        const chunks = read.chunks[Symbol.asyncIterator]();
        let done = false;
        try {
          for (let next = await this.unlessStopped(copy, () => chunks.next()); !next.done; next = await this.unlessStopped(copy, () => chunks.next())) {
            await this.write(copy, next.value);
            got += next.value.byteLength;
          }
          done = true;
        } finally {
          // never awaited: a next() still waiting on a lost host would hold it
          if (!done) chunks.return?.().catch((err: unknown) => this.deps.log(`[file-viewer] releasing a copy's read failed: ${errorText(err)}`));
        }
        if (read.offset !== offset || read.size !== copy.sizeBytes || read.length === 0 || got !== read.length) throw new CopyStopped(short);
        offset += got;
        this.publish(false);
      }
    } catch (err) {
      if (err instanceof CopyStopped) throw err;
      // a read that failed mid-stream: its host went away, or the file could not be read
      throw new CopyStopped(this.deps.reads(copy.tabId) ? { kind: 'read', reason: 'unreadable' } : { kind: 'offline' });
    }
    if (copy.bytesDone !== copy.sizeBytes) throw new CopyStopped(short);
    this.check(copy);
    copy.committing = true;
    await copy.writer!.commit(copy.notSource);
  }

  // A filled copy: the view's chunks arrive through chunk() and end(). A view that has not loaded the whole file reads the rest
  // from its host, so with that host away it could only wait.
  private async copyFromView(tabId: string, copy: Copy): Promise<void> {
    this.check(copy);
    if (!this.deps.reads(tabId) && this.deps.loadedBytes(tabId) < copy.sizeBytes) throw new CopyStopped({ kind: 'offline' });
    const requestId = randomUUID();
    const done = new Promise<void>((resolve, reject) => {
      copy.wait = { resolve, reject };
    });
    copy.requestId = requestId;
    if (!this.deps.requestFromView(tabId, requestId)) {
      copy.requestId = undefined;
      throw new CopyStopped({ kind: 'viewGone' });
    }
    await done;
  }

  private failed(tabId: string, source: PdfCopySource, reason: Exclude<StopReason, { kind: 'cancelled' }>): void {
    const { t } = this.deps;
    const filled = source.form !== 'none';
    const host = source.host ?? '';
    const why = reason.kind === 'offline'
      ? filled ? t('{0} went offline before the rest of {1} loaded, so no copy was saved.', host, source.name) : t('{0} went offline before {1} was copied, so no copy was saved.', host, source.name)
      : reason.kind === 'read'
        ? reason.reason === 'changed' || reason.reason === 'deleted' ? t('{0} changed on disk, so no copy was saved.', source.name) : t('{0} could not be read, so no copy was saved.', source.name)
        : reason.kind === 'view' ? t('The PDF view could not save the filled fields.')
          : reason.kind === 'viewGone' ? t('The PDF view closed before the copy was saved.')
            : reason.kind === 'replacesSource' ? t('A copy can\'t replace the PDF it was made from.')
              : reason.kind === 'sessionFile' ? t('It is a Damocles chat file, which only the Damocles engine that owns it saves.')
                : t('The copy could not be written: {0}', reason.message);
    this.deps.log(`[file-viewer] a copy of a PDF failed: ${reason.kind === 'view' ? `the view (${reason.why})` : reason.kind === 'read' ? `a read (${reason.reason})` : reason.kind}`);
    const retry = t('Try Again');
    void this.deps.notify('error', t('Couldn\'t save a copy of {0}. {1}', source.name, why), [retry]).then(async (answer) => {
      if (answer !== 0) return;
      // the failed run ends before its tab takes another
      await this.runs.get(tabId);
      if (!this.deps.source(tabId)) return;
      try {
        await this.deps.retry(tabId);
      } catch (err) {
        if (!(err instanceof CopyRefused)) throw err;
        this.deps.log(`[file-viewer] trying the copy again was refused: ${err.message}`);
        await this.deps.notify('error', t('Couldn\'t save a copy of {0}. {1}', source.name, err.text), []);
      }
    }).catch((err: unknown) => this.deps.log(`[file-viewer] trying the copy again failed: ${errorText(err)}`));
  }

  private toastSaved(name: string, target: string): void {
    const { t } = this.deps;
    void this.deps.notify('info', t('Saved a copy of {0} to {1}', name, target), [t('Open'), t('Show in Folder')]).then((answer) => {
      if (answer === 0) return this.deps.openCopy(target);
      if (answer === 1) return this.deps.reveal(target);
      return undefined;
    }).catch((err: unknown) => this.deps.log(`[file-viewer] acting on a saved copy's toast failed: ${errorText(err)}`));
  }

  // The band's state reaches the shell at once for a phase change, else at most every PUBLISH_MS.
  private publish(now: boolean): void {
    const due = this.publishedAt + PUBLISH_MS - Date.now();
    if (!now && due > 0) {
      this.publishTimer ??= setTimeout(() => {
        this.publishTimer = undefined;
        this.publish(true);
      }, due);
      return;
    }
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    this.publishedAt = Date.now();
    this.deps.changed();
  }
}
