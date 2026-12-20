// Artifact export and import as main runs them for a user's click, a dropped file or a file the OS opened (docs/artifacts.md
// "Export and import"). Main names a chat and an artifact id, core resolves and checks both; a local file is written only at
// the path a Save dialog answered, and a local file is read only once the bundle path rule accepted it.
import * as path from 'node:path';
import type { LocalizedText } from '../../../shared/localized-text';
import { parsePageFolderId } from '../../../shared/page-folder-id';
import { MAX_ARTIFACT_TITLE_CHARS, type ArtifactInfo } from '../../../shared/types/artifacts';
import {
  ARTIFACT_BUNDLE_EXTENSION,
  MAX_BUNDLE_BYTES,
  MAX_DESIGN_BUNDLE_TITLE_CHARS,
  MAX_STANDALONE_HTML_BYTES,
  type ArtifactExportLook,
  type ArtifactExportStart,
  type BundleImportCommit,
  type BundleSummary,
} from '../../../shared/types/bundles';
import { boundedVisible, visibleText } from '../../../shared/visible-text';
import type { ArtifactImage } from '../design/design-runner';
import { SessionFileRefusedError } from '../platform/save-file';
import type { ArtifactTransfer, ExportWire, ImportWire } from './artifact-transfer';

export type ExportFormat = 'bundle' | 'html' | 'pdf' | 'png';

/** A chat as main names it to its core: main's view of it and its authority. */
export interface BundleChat {
  readonly panelId: string;
  readonly authority: string;
}

// PDF and PNG exports lay the page out at a desktop width
export const ARTIFACT_EXPORT_WIDTH = 1280;
// files the OS opened before the window was ready, at most
export const MAX_WAITING_BUNDLES = 8;

const EXTENSION: Readonly<Record<ExportFormat, string>> = { bundle: ARTIFACT_BUNDLE_EXTENSION, html: '.html', pdf: '.pdf', png: '.png' };

export interface ArtifactBundlesDeps {
  readonly transfer: ArtifactTransfer;
  // the chat's core serves `bundles` and `artifacts.bundles` now; PDF and PNG need neither
  readonly bundlesServed: (authority: string) => boolean;
  // the chat's core serves `bundles` and `design.bundles` now
  readonly designBundlesServed: (authority: string) => boolean;
  // artifacts.info, artifacts.exportStart and bundles.* on the chat's own core, which checks the chat may open the artifact
  readonly info: (chat: BundleChat, artifactId: string) => Promise<ArtifactInfo | undefined>;
  readonly exportStart: (chat: BundleChat, artifactId: string, format: 'bundle' | 'html', includeState: boolean, look: ArtifactExportLook | undefined) => Promise<ArtifactExportStart>;
  readonly exportWire: (chat: BundleChat) => ExportWire;
  readonly importWire: (chat: BundleChat) => ImportWire;
  // the call of the bundle's kind: bundles.* for an artifact, design.import* for a design
  readonly importPrepare: (chat: BundleChat, importId: string, fileName: string, kind: 'artifact' | 'design') => Promise<BundleSummary | undefined>;
  readonly importCommit: (chat: BundleChat, importId: string, kind: 'artifact' | 'design') => Promise<BundleImportCommit>;
  // the window's look, for a standalone page's variables
  readonly look: () => ArtifactExportLook;
  // the page rendered in the design renderer, read through the chat's artifacts.read
  readonly renderPdf: (chat: BundleChat, artifactId: string) => Promise<Uint8Array>;
  readonly renderPng: (chat: BundleChat, artifactId: string) => Promise<ArtifactImage>;
  // the chat's title as its sidebar row shows it (shownChatTitle), read for it if need be; undefined while it is not loaded
  readonly chatTitle: (chat: BundleChat) => Promise<string | undefined>;
  // the overlays and system dialogs; undefined is a Cancel
  readonly askExport: (input: { readonly title: string; readonly version?: number; readonly stateBytes?: number }) => Promise<{ readonly format: ExportFormat; readonly includeState: boolean } | undefined>;
  readonly pickSavePath: (format: ExportFormat, defaultName: string) => Promise<string | undefined>;
  readonly pickBundle: () => Promise<string | undefined>;
  readonly askImport: (summary: BundleSummary, chatTitle: string, file: string) => Promise<'import' | 'chooseAnother' | 'cancel'>;
  // the chat picker of a file the OS opened; undefined when none was picked
  readonly pickChat: (fileName: string) => Promise<BundleChat | undefined>;
  // the imported artifact's tab beside its chat, the toast's Open
  readonly openTab: (chat: BundleChat, artifactId: string) => void;
  // a toast; resolves the action chosen, if any
  readonly notify: (severity: 'info' | 'error', message: string, actions?: readonly string[]) => Promise<string | undefined>;
  // the chat's remote host as this computer names it; undefined for this computer
  readonly hostName: (authority: string) => string | undefined;
  // the host's server update an outdated server's toast offers
  readonly updateServer: (authority: string) => Promise<void>;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  // the app's language, for the numbers a toast shows
  readonly language: () => string;
  readonly render: (text: LocalizedText) => string;
  readonly log: (line: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** An error toast whose Update server action runs the server update of `authority`'s host. */
export function offerServerUpdate(deps: Pick<ArtifactBundlesDeps, 'notify' | 'updateServer' | 't' | 'log'>, authority: string, message: string): void {
  const update = deps.t('Update server');
  deps.notify('error', message, [update])
    .then((chosen) => (chosen === update ? deps.updateServer(authority) : undefined))
    .catch((err: unknown) => deps.log(`[bundles] updating the server of ${authority} failed: ${errorText(err)}`));
}

// The step a failure happened in names its reason; logs carry the error, toasts the step.
type Step = 'chat' | 'build' | 'render' | 'write' | 'read';

/** A chat's name as its sidebar row shows it: its title, or New chat for a chat no message titled yet. */
export function shownChatTitle(title: string, t: (message: string) => string): string {
  return title === '' ? t('New chat') : title;
}

export class ArtifactBundles {
  private readonly deps: ArtifactBundlesDeps;

  constructor(deps: ArtifactBundlesDeps) {
    this.deps = deps;
  }

  /** Export…: the export dialog, the Save dialog, then the bundle, page, PDF or PNG through a temp file at the chosen path. */
  async exportArtifact(chat: BundleChat, artifactId: string, known: { readonly version?: number; readonly stateBytes?: number }): Promise<void> {
    const { t } = this.deps;
    const name = parsePageFolderId(artifactId)?.name;
    if (name === undefined) throw new Error('Not an artifact id');
    let title = name;
    let step: Step = 'chat';
    try {
      const info = await this.deps.info(chat, artifactId);
      if (!info) return this.failed('export', title, t('The chat cannot open this artifact.'));
      title = boundedVisible(info.title, MAX_ARTIFACT_TITLE_CHARS) || name;
      const choice = await this.deps.askExport({ title, ...known });
      if (!choice) return;
      const { format } = choice;
      if ((format === 'bundle' || format === 'html') && !this.servesBundles(chat, (reason) => this.failureText('export', title, reason))) return;
      const filePath = await this.deps.pickSavePath(format, `${name}${EXTENSION[format]}`);
      if (filePath === undefined) return;
      const saved = path.basename(filePath);
      if (format === 'pdf' || format === 'png') {
        step = 'render';
        const image = format === 'png' ? await this.deps.renderPng(chat, artifactId) : undefined;
        const bytes = image?.png ?? await this.deps.renderPdf(chat, artifactId);
        step = 'write';
        await this.deps.transfer.saveBytes(filePath, bytes);
        const px = (value: number): string => new Intl.NumberFormat(this.deps.language()).format(value);
        void this.deps.notify('info', image && image.leftOut > 0
          ? t('Exported {0} to {1}. The image stops at {2} px; the {3} px below it are left out.', title, saved, px(image.cssHeight), px(image.leftOut))
          : t('Exported {0} to {1}.', title, saved));
        return;
      }
      step = 'build';
      const start = await this.deps.exportStart(chat, artifactId, format, choice.includeState, format === 'html' ? this.deps.look() : undefined);
      if (start === undefined) return this.failed('export', title, t('The chat cannot open this artifact.'));
      if ('refused' in start) return this.failed('export', title, this.deps.render(start.refused));
      step = 'write';
      await this.deps.transfer.saveExport(start, format === 'bundle' ? MAX_BUNDLE_BYTES : MAX_STANDALONE_HTML_BYTES, this.deps.exportWire(chat), filePath);
      void this.deps.notify('info', t('Exported {0} to {1}.', title, saved));
    } catch (err) {
      this.deps.log(`[bundles] exporting ${artifactId} failed in its ${step} step: ${errorText(err)}`);
      this.failed('export', title, err instanceof SessionFileRefusedError ? t('It is a Damocles chat file, which only the Damocles engine that owns it saves.') : this.reason(step));
    }
  }

  /** The standalone page Open in browser serves, built by the chat's core without saved state; undefined, and a toast, when core refused. */
  async standalonePage(chat: BundleChat, artifactId: string, title: string): Promise<Uint8Array | undefined> {
    const start = await this.deps.exportStart(chat, artifactId, 'html', false, this.deps.look());
    if (start === undefined || 'refused' in start) {
      this.deps.log(`[bundles] the standalone page of ${artifactId} was refused`);
      const { t } = this.deps;
      void this.deps.notify('error', t('Could not open {0} in the browser: {1}', title, start === undefined ? t('The chat cannot open this artifact.') : this.deps.render(start.refused)));
      return undefined;
    }
    return this.deps.transfer.readExport(start, MAX_STANDALONE_HTML_BYTES, this.deps.exportWire(chat));
  }

  /** Whether the chat's core serves artifact bundles; when it does not, the toast `failure(reason)` says why. */
  servesBundles(chat: BundleChat, failure: (reason: string) => string): boolean {
    if (this.deps.bundlesServed(chat.authority)) return true;
    this.unserved(chat.authority, 'artifacts', failure);
    return false;
  }

  // A remote core without the bundle features is an outdated server: the toast names its host and offers the update.
  private unserved(authority: string, kind: 'artifacts' | 'designs', failure: (reason: string) => string): void {
    const { t } = this.deps;
    const host = this.deps.hostName(authority);
    if (host === undefined) {
      void this.deps.notify('error', failure(this.reason('chat')));
      return;
    }
    offerServerUpdate(this.deps, authority, failure(kind === 'designs'
      ? t('Update the Damocles server on {0} to import and export designs.', host)
      : t('Update the Damocles server on {0} to import and export artifacts.', host)));
  }

  /** Import or "Import a bundle": the Open dialog, then the summary, for `chat`. */
  async importPicked(chat: BundleChat): Promise<void> {
    const picked = await this.deps.pickBundle();
    if (picked !== undefined) await this.importFile(chat, picked);
  }

  /** A file the OS opened (open-file, the command line, a second instance): ignored unless the path rule accepts it, then the chat picker. */
  async importOpened(candidate: string): Promise<void> {
    const file = await this.deps.transfer.bundleFile(candidate);
    if (typeof file === 'string') {
      this.deps.log(`[bundles] ignored an opened path: ${file}`);
      return;
    }
    const chat = await this.deps.pickChat(path.basename(file.path));
    if (chat) await this.importFile(chat, file.path);
  }

  /** A bundle at `candidate` (a drop's path, or the Open dialog's answer) into `chat`: upload, summary, then commit or cancel. */
  async importFile(chat: BundleChat, candidate: string): Promise<void> {
    let current: string | undefined = candidate;
    // "Choose another file" cancels this import and starts the next one from the Open dialog's answer
    while (current !== undefined && (await this.importOnce(chat, current)) === 'chooseAnother') current = await this.deps.pickBundle();
  }

  private async importOnce(chat: BundleChat, candidate: string): Promise<'done' | 'chooseAnother'> {
    const { t } = this.deps;
    // display only: the name after either separator, so a refused Windows path names its file on every host
    const fileName = visibleText(candidate.split(/[\\/]/).at(-1) ?? candidate);
    const file = await this.deps.transfer.bundleFile(candidate);
    if (typeof file === 'string') {
      this.deps.log(`[bundles] refused an import path: ${file}`);
      this.failed('import', fileName, file === 'share' ? t('Damocles opens bundles only from a drive of this computer. Copy the file there first.') : t('It is not a Damocles bundle on this computer.'));
      return 'done';
    }
    if (file.kind === 'design' ? !this.deps.designBundlesServed(chat.authority) : !this.deps.bundlesServed(chat.authority)) {
      this.unserved(chat.authority, file.kind === 'design' ? 'designs' : 'artifacts', (reason) => this.failureText('import', fileName, reason));
      return 'done';
    }
    const chatTitle = await this.deps.chatTitle(chat);
    if (chatTitle === undefined) {
      this.failed('import', fileName, t('The chat is not loaded.'));
      return 'done';
    }
    const wire = this.deps.importWire(chat);
    let step: Step = 'read';
    let importId: string | undefined;
    try {
      const uploaded = await this.deps.transfer.upload(file, wire);
      if ('refused' in uploaded) {
        this.failed('import', fileName, this.deps.render(uploaded.refused));
        return 'done';
      }
      if ('dropped' in uploaded) {
        this.failed('import', fileName, t('The import stopped before the whole file reached the chat.'));
        return 'done';
      }
      importId = uploaded.importId;
      step = 'chat';
      const summary = await this.deps.importPrepare(chat, importId, path.basename(file.path), file.kind);
      if (!summary) {
        this.failed('import', fileName, t('The chat is not loaded.'));
        return 'done';
      }
      const choice = await this.deps.askImport(summary, chatTitle, file.path);
      if (choice !== 'import') {
        await wire.importCancel(importId);
        return choice === 'chooseAnother' ? 'chooseAnother' : 'done';
      }
      const committed = await this.deps.importCommit(chat, importId, file.kind);
      importId = undefined;
      // core drops an import nobody touched for BUNDLE_TRANSFER_IDLE_MS, a summary left open that long included
      if (committed === undefined) this.failed('import', fileName, t('The import waited too long. Import the bundle again.'));
      else if ('refused' in committed) this.failed('import', fileName, this.deps.render(committed.refused));
      else if ('designId' in committed) void this.deps.notify('info', t('Created the design chat {0} under {1}.', boundedVisible(committed.title, MAX_DESIGN_BUNDLE_TITLE_CHARS), chatTitle));
      else this.imported(chat, committed.artifactId, boundedVisible(committed.title, MAX_ARTIFACT_TITLE_CHARS), chatTitle);
      return 'done';
    } catch (err) {
      // quoted: an fs error's message repeats the path
      this.deps.log(`[bundles] importing ${JSON.stringify(file.path)} failed in its ${step} step: ${JSON.stringify(errorText(err))}`);
      if (importId !== undefined) await wire.importCancel(importId).catch((cancelErr: unknown) => this.deps.log(`[bundles] cancelling import ${importId} failed: ${errorText(cancelErr)}`));
      this.failed('import', fileName, this.reason(step));
      return 'done';
    }
  }

  private imported(chat: BundleChat, artifactId: string, title: string, chatTitle: string): void {
    const open = this.deps.t('Open');
    this.deps.notify('info', this.deps.t('Imported {0} into {1}.', title, chatTitle), [open]).then((chosen) => {
      if (chosen === open) this.deps.openTab(chat, artifactId);
    }, (err: unknown) => this.deps.log(`[bundles] the import toast failed: ${errorText(err)}`));
  }

  private reason(step: Step): string {
    const { t } = this.deps;
    if (step === 'build') return t('The bundle could not be built.');
    if (step === 'render') return t('The page could not be rendered.');
    if (step === 'write') return t('The file could not be written.');
    if (step === 'read') return t('The file could not be read.');
    return t('The chat is not loaded.');
  }

  private failureText(kind: 'export' | 'import', subject: string, reason: string): string {
    const { t } = this.deps;
    return kind === 'export' ? t('Could not export {0}: {1}', subject, reason) : t('Could not import {0}: {1}', subject, reason);
  }

  private failed(kind: 'export' | 'import', subject: string, reason: string): void {
    void this.deps.notify('error', this.failureText(kind, subject, reason));
  }
}
