// The file viewers' session: one in-memory partition whose only loadable scheme is damocles-viewer, each view loading only its
// own token (docs/invariants.md "Desktop host", file viewers).
import * as path from 'node:path';
import { session as electronSession, type Session, type WebContentsView } from 'electron';
import type { ViewerFormat } from '../../../shared/file-viewer-api';
import { buildPageView } from '../page-views/page-view';
import type { PartStep } from '../page-focus';
import { VIEWER_SCHEME } from '../protocol';
import { registerViewerContents, restrictPermissions } from '../security';

// No `persist:` prefix, so nothing a page stores outlives the run.
export const VIEWER_PARTITION = 'file-viewer';
// a loopback port nothing normally listens on (tcpmux)
const REFUSING_PROXY = 'http://127.0.0.1:1';

export interface ViewerSessionDeps {
  // the token of the viewer view of this webContents; undefined for any other webContents
  readonly tokenOf: (webContentsId: number) => string | undefined;
  // whether a live viewer view holds this token
  readonly liveToken: (token: string) => boolean;
  // answers a damocles-viewer request
  readonly handle: (request: Request) => Promise<Response>;
  readonly log: (line: string) => void;
}

// The files a page's dedicated worker may load: pdf.js's worker script and what it fetches, never /file.
const WORKER_PATH_PREFIX = '/pdfjs/';

/** A request as the partition's webRequest sees it. */
export interface ViewerRequest {
  readonly url: string;
  // undefined for a dedicated worker's request, which Electron ties to no webContents
  readonly webContentsId?: number;
  // set by the browser process from the requesting context's origin, never by the page
  readonly initiatorOrigin?: string;
}

/**
 * Whether a request on the partition may go: only a damocles-viewer URL of the requesting view's own token. A request with no
 * webContents, a dedicated worker's, may load only under /pdfjs/ of a live view's token, from that same view's origin.
 */
export function viewerRequestAllowed(request: ViewerRequest, deps: Pick<ViewerSessionDeps, 'tokenOf' | 'liveToken'>): boolean {
  if (!URL.canParse(request.url)) return false;
  const parsed = new URL(request.url);
  if (parsed.protocol !== `${VIEWER_SCHEME}:` || parsed.host === '') return false;
  if (request.webContentsId !== undefined) return deps.tokenOf(request.webContentsId) === parsed.host;
  return parsed.pathname.startsWith(WORKER_PATH_PREFIX) && request.initiatorOrigin === `${VIEWER_SCHEME}://${parsed.host}` && deps.liveToken(parsed.host);
}

/** The viewer session, and its proxy's setting, which every viewer view waits on before its first load. */
export interface ViewerSession {
  readonly session: Session;
  readonly ready: Promise<void>;
}

/**
 * Builds the file-viewer partition's session: damocles-viewer answered by `handle` for a view's own token, every other request
 * cancelled, no permission but a media viewer's fullscreen, no download, no spellcheck. Call once per process.
 */
export function createViewerSession(deps: ViewerSessionDeps): ViewerSession {
  const session = electronSession.fromPartition(VIEWER_PARTITION);
  session.protocol.handle(VIEWER_SCHEME, deps.handle);
  // a URL names a view's token, so no refusal here logs one
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !viewerRequestAllowed(details, deps) });
  });
  restrictPermissions(session);
  session.on('will-download', (event) => event.preventDefault());
  session.setSpellCheckerEnabled(false);
  // Whatever bypasses webRequest (WebRTC's TCP candidates, a prefetch) meets a proxy nothing normally serves; loopback is not exempt.
  const ready = session.setProxy({ mode: 'fixed_servers', proxyRules: REFUSING_PROXY, proxyBypassRules: '<-loopback>' });
  return { session, ready };
}

/**
 * A hidden viewer view locked to `damocles-viewer://<token>` with the viewer preload; a media view's main frame alone may go
 * fullscreen, within the view, for the native media controls, and a PDF view, whose page never asks, may not.
 */
export function buildViewerView(options: { readonly token: string; readonly format: ViewerFormat; readonly focusPart: (step: PartStep) => void }): WebContentsView {
  const origin = `${VIEWER_SCHEME}://${options.token}`;
  const view = buildPageView({ partition: VIEWER_PARTITION, origin, preload: path.join(__dirname, 'preload-file-viewer.js'), focusPart: options.focusPart, disableHtmlFullscreenWindowResize: true });
  if (options.format === 'media') registerViewerContents(view.webContents, origin);
  return view;
}
