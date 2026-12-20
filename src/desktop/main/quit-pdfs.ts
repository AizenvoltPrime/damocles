import type { OverlayAnswer, OverlayRequest, QuitPdfRow } from '../preload/overlay-channels';
import type { AskMessage } from './message-dialog';
import { parseQuitPdfsRequest, quitPdfsChoice } from './overlay';

export interface FilledPdfsAskDeps {
  // the overlay's dialog, undefined with no overlay; rejects when the dialog cannot show
  readonly overlay: ((request: Extract<OverlayRequest, { kind: 'quitPdfs' }>) => Promise<OverlayAnswer>) | undefined;
  // shows the window, so one hidden to the tray or minimized does not hide the question
  readonly reveal: () => void;
  readonly ask: AskMessage;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly log: (line: string) => void;
}

/** The close and quit question for filled PDFs: the overlay's dialog, or the message box listing them when the overlay cannot show it. */
export async function askFilledPdfs(pdfs: readonly QuitPdfRow[], deps: FilledPdfsAskDeps): Promise<'cancel' | 'discard' | 'save'> {
  const { t } = deps;
  const request = parseQuitPdfsRequest(pdfs);
  if (request && deps.overlay) {
    deps.reveal();
    try {
      return quitPdfsChoice(await deps.overlay(request));
    } catch (err) {
      deps.log(`[close] the filled PDFs' question did not show in the overlay (${err instanceof Error ? err.message : String(err)}); asking with the message box`);
    }
  }
  const one = pdfs.length === 1;
  const choice = await deps.ask({
    severity: 'warning',
    message: one ? t('Save a copy of {0} with filled fields?', pdfs[0]!.name) : t('Save copies of {0} PDFs with filled fields?', pdfs.length),
    detail: [
      one ? t('The original never changes. Filled fields are lost if you don\'t save a copy.') : t('The originals never change. Filled fields are lost if you don\'t save copies.'),
      pdfs.map((pdf) => (pdf.where.kind === 'folder' ? t('{0} in {1}', pdf.name, pdf.where.path) : t('{0} on {1}', pdf.name, pdf.where.host))).join('\n'),
    ].join('\n\n'),
    actions: [one ? t('Save a Copy…') : t('Save Copies…'), t('Don\'t Save')],
    cancelLabel: t('Cancel'),
    defaultAction: 0,
  });
  return choice === 0 ? 'save' : choice === 1 ? 'discard' : 'cancel';
}
