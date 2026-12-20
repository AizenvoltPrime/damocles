// A file viewer page's preload: the frozen `window.damoclesViewer`, the page's only way to main and main's only way to it
// (docs/invariants.md "Desktop host", file viewers). Main checks every report and every copy byte again.
import { contextBridge, ipcRenderer } from 'electron';
import { parseAnyViewerReport, parsePdfCopyFailure, parseViewerCommand, parseViewerLink, VIEWER_COMMAND_CHANNEL, VIEWER_COPY_CHUNK_CHANNEL, VIEWER_COPY_END_CHANNEL, VIEWER_COPY_FAILED_CHANNEL, VIEWER_LINK_CHANNEL, VIEWER_REPORT_CHANNEL, VIEWER_REPORT_REFILL_PER_SECOND, ViewerCopyIntake, ViewerRateBucket, type DamoclesViewerApi, type PdfReport, type ViewerCommand, type ViewerCopyAnswer, type ViewerReport } from '../../shared/file-viewer-api';

// main keeps a roomier bucket per view against a flood; this one paces the page
const bucket = new ViewerRateBucket(performance.now());
const listeners: Array<(command: ViewerCommand) => void> = [];
// the copies main asked this page for; main keeps its own and refuses what this one would
const copies = new ViewerCopyIntake();

// the page's listeners get the parsed command alone, never the IPC event
ipcRenderer.on(VIEWER_COMMAND_CHANNEL, (_event, raw: unknown) => {
  const command = parseViewerCommand(raw);
  if (!command) return;
  if (command.kind === 'copy' || command.kind === 'print') copies.issue(command.requestId, command.kind);
  if (command.kind === 'copy-cancel') copies.end(command.requestId);
  for (const listener of listeners) listener(command);
});

// The latest report the bucket held back goes once a token frees, so main never keeps a state the page has left.
let heldBack: ViewerReport | PdfReport | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;

const sendHeldBack = (): void => {
  retry = undefined;
  if (!heldBack) return;
  if (!bucket.take(performance.now())) {
    retry = setTimeout(sendHeldBack, 1000 / VIEWER_REPORT_REFILL_PER_SECOND);
    return;
  }
  ipcRenderer.send(VIEWER_REPORT_CHANNEL, heldBack);
  heldBack = undefined;
};

const report = (state: unknown): void => {
  const parsed = parseAnyViewerReport(state);
  if (!parsed) throw new TypeError('The report has a key, type or bound the viewer does not take.');
  if (!bucket.take(performance.now())) {
    heldBack = parsed;
    retry ??= setTimeout(sendHeldBack, 1000 / VIEWER_REPORT_REFILL_PER_SECOND);
    return;
  }
  heldBack = undefined;
  ipcRenderer.send(VIEWER_REPORT_CHANNEL, parsed);
};

// Main opens it only after a click or key it saw in the view and the user's yes; the page learns nothing of the outcome.
const openLink = (url: unknown): void => {
  const parsed = parseViewerLink(url);
  if (parsed === undefined) throw new TypeError('The link is not a string within the viewer\'s bound.');
  ipcRenderer.send(VIEWER_LINK_CHANNEL, parsed);
};

const onCommand = (listener: unknown): void => {
  if (typeof listener !== 'function') throw new TypeError('The command listener is a function.');
  listeners.push(listener as (command: ViewerCommand) => void);
};

// Main answers a refusal rather than throwing it; the page sees it as this rejection.
async function invokeCopy(channel: string, ...args: unknown[]): Promise<void> {
  const answer = (await ipcRenderer.invoke(channel, ...args)) as ViewerCopyAnswer | undefined;
  if (answer?.ok !== true) throw new Error(answer?.error === 'ended' ? 'The copy ended' : 'The copy was refused');
}

// A refused chunk ends its request here as main ends it there; the next chunk goes only once main wrote this one.
const copyChunk = async (requestId: unknown, index: unknown, bytes: unknown): Promise<void> => {
  const refusal = copies.chunk(requestId, index, bytes);
  if (refusal !== undefined) {
    if (typeof requestId === 'string') copies.end(requestId);
    throw new TypeError(`The copy chunk was refused: ${refusal}.`);
  }
  const id = requestId as string;
  try {
    await invokeCopy(VIEWER_COPY_CHUNK_CHANNEL, id, index, bytes);
  } catch (err) {
    copies.end(id);
    throw err;
  }
  copies.written(id);
};

const copyEnd = async (requestId: unknown, chunks: unknown): Promise<void> => {
  const refusal = copies.finish(requestId, chunks);
  if (refusal !== undefined) {
    if (typeof requestId === 'string') copies.end(requestId);
    throw new TypeError(`The copy's end was refused: ${refusal}.`);
  }
  // main reads the form once the copy is in place, so the report the bucket holds goes first on the same pipe
  if (heldBack) {
    clearTimeout(retry);
    retry = undefined;
    ipcRenderer.send(VIEWER_REPORT_CHANNEL, heldBack);
    heldBack = undefined;
  }
  await invokeCopy(VIEWER_COPY_END_CHANNEL, requestId, chunks);
};

const copyFailed = (requestId: unknown, reason: unknown): void => {
  const failure = parsePdfCopyFailure(reason);
  if (typeof requestId !== 'string' || !copies.has(requestId) || failure === undefined) throw new TypeError('No pending copy has this id, or the reason is not one the viewer takes.');
  copies.end(requestId);
  ipcRenderer.send(VIEWER_COPY_FAILED_CHANNEL, requestId, failure);
};

const api: DamoclesViewerApi = Object.freeze({
  report: Object.freeze(report),
  openLink: Object.freeze(openLink),
  onCommand: Object.freeze(onCommand),
  copyChunk: Object.freeze(copyChunk),
  copyEnd: Object.freeze(copyEnd),
  copyFailed: Object.freeze(copyFailed),
});
contextBridge.exposeInMainWorld('damoclesViewer', api);
