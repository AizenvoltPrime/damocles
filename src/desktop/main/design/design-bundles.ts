// Design export as main runs it for a user's click (docs/design-mode.md "Export and import"): main names a chat and a design id,
// the chat's core resolves and checks both, and a local file is written only at the path a Save dialog answered.
import * as path from 'node:path';
import type { LocalizedText } from '../../../shared/localized-text';
import { DESIGN_BUNDLE_EXTENSION, MAX_BUNDLE_BYTES, MAX_DESIGN_BUNDLE_TITLE_CHARS, type ArtifactExportStart, type DesignVersionList } from '../../../shared/types/bundles';
import { slugify } from '../../../shared/utils';
import { visibleText } from '../../../shared/visible-text';
import type { ArtifactTransfer, ExportWire } from '../artifacts/artifact-transfer';
import { offerServerUpdate, type BundleChat } from '../artifacts/artifact-bundles';
import { CHAT_NOT_LOADED } from '../../core-protocol/messages';

export interface DesignBundlesDeps {
  readonly transfer: ArtifactTransfer;
  // the chat's core serves `bundles` and `design.bundles` now
  readonly served: (authority: string) => boolean;
  // design.versions and design.exportStart on the chat's own core, which checks the chat may open the design
  readonly versions: (chat: BundleChat, designId: string) => Promise<DesignVersionList | undefined>;
  readonly exportStart: (chat: BundleChat, designId: string, version: number, includeReferences: boolean) => Promise<ArtifactExportStart>;
  readonly exportWire: (chat: BundleChat) => ExportWire;
  // the export dialog; undefined is a Cancel
  readonly askExport: (list: DesignVersionList) => Promise<{ readonly version: number; readonly includeReferences: boolean } | undefined>;
  readonly pickSavePath: (defaultName: string) => Promise<string | undefined>;
  // a toast; resolves the action chosen, if any
  readonly notify: (severity: 'info' | 'error', message: string, actions?: readonly string[]) => Promise<string | undefined>;
  // the chat's remote host as this computer names it; undefined for this computer
  readonly hostName: (authority: string) => string | undefined;
  // the host's server update an outdated server's toast offers
  readonly updateServer: (authority: string) => Promise<void>;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly render: (text: LocalizedText) => string;
  readonly log: (line: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class DesignBundles {
  private readonly deps: DesignBundlesDeps;

  constructor(deps: DesignBundlesDeps) {
    this.deps = deps;
  }

  /** Export design…: the export dialog, then the bundle core builds, through a temp file at the path the Save dialog answered. */
  async exportDesign(chat: BundleChat, designId: string): Promise<void> {
    const { t } = this.deps;
    let title = designId;
    let step: 'chat' | 'write' = 'chat';
    try {
      if (!this.deps.served(chat.authority)) return this.unserved(chat.authority, title);
      const list = await this.deps.versions(chat, designId);
      if (!list) return this.failed(title, t('The chat cannot open this design.'));
      title = visibleText(list.title).slice(0, MAX_DESIGN_BUNDLE_TITLE_CHARS) || designId;
      if (!list.versions.some((choice) => 'size' in choice)) {
        const latest = list.versions.at(-1);
        return this.failed(title, latest && 'unavailable' in latest ? this.deps.render(latest.unavailable) : t('This design has no finished version yet.'));
      }
      const choice = await this.deps.askExport(list);
      if (!choice) return;
      // the export starts only once the Save dialog answered, so core holds no bundle while the user picks a place
      const filePath = await this.deps.pickSavePath(`${slugify(title) || 'design'}-v${choice.version}${DESIGN_BUNDLE_EXTENSION}`);
      if (filePath === undefined) return;
      const start = await this.deps.exportStart(chat, designId, choice.version, choice.includeReferences);
      if (start === undefined) return this.failed(title, t('The chat cannot open this design.'));
      if ('refused' in start) return this.failed(title, this.deps.render(start.refused));
      step = 'write';
      await this.deps.transfer.saveExport(start, MAX_BUNDLE_BYTES, this.deps.exportWire(chat), filePath);
      void this.deps.notify('info', t('Exported {0} v{1} to {2}', title, choice.version, path.basename(filePath)));
    } catch (err) {
      this.deps.log(`[bundles] exporting design ${designId} failed in its ${step} step: ${errorText(err)}`);
      this.failed(title, step === 'write' ? t('The file could not be written.') : err instanceof Error && err.message === CHAT_NOT_LOADED ? t('The chat is not loaded.') : t('The design could not be exported.'));
    }
  }

  // A remote core without the bundle features is an outdated server: the toast names its host and offers the update.
  private unserved(authority: string, subject: string): void {
    const { t } = this.deps;
    const host = this.deps.hostName(authority);
    if (host === undefined) return this.failed(subject, t('The chat is not loaded.'));
    offerServerUpdate(this.deps, authority, t('Could not export {0}: {1}', subject, t('Update the Damocles server on {0} to import and export designs.', host)));
  }

  private failed(subject: string, reason: string): void {
    void this.deps.notify('error', this.deps.t('Could not export {0}: {1}', subject, reason));
  }
}
