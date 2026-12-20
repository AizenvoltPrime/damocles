// The artifact pages' session: one in-memory partition whose only loadable scheme is the artifact scheme, served from the host
// chat's own core through artifacts.read (docs/artifacts.md, docs/invariants.md "Artifacts").
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { session as electronSession, type DownloadItem, type WebContents } from 'electron';
import { renameWithRetry } from '../../../core/config/json-config-write';
import { servedContentType, servedHeaders } from '../../../core/page-folders/serve-policy';
// the leaf module: tsconfig.desktop-preload.json compiles this file (preload/__tests__/artifact-page.test.ts imports
// artifact-bridge.ts) and cannot compile the facade, which reaches page-focus, main's command registry and core
import { pageRequestPath } from '../page-views/request-path';
import { tempPathBeside } from '../platform/temp-path';
import { ARTIFACT_SCHEME } from '../protocol';
import { loggableUrl, originOf } from '../security';
import type { ArtifactPageView } from './artifact-bridge';
import { FONT_PATH_PREFIX } from './artifact-theme';

// No `persist:` prefix, so nothing a page stores outlives the run.
export const ARTIFACT_PARTITION = 'artifact-preview';
// a loopback port nothing normally listens on (tcpmux)
const REFUSING_PROXY = 'http://127.0.0.1:1';
// a page's download, by its declared size and by the bytes received
export const MAX_ARTIFACT_DOWNLOAD_BYTES: number = 50 * 1024 * 1024;
const FONT_PATH = /^_damocles\/theme\/fonts\/([0-9a-f]{64})\.(woff2|woff|ttf|otf)$/;

/** A page's artifact as its view token names it: the host chat (a view of main, on its authority) and the artifact's id. */
export interface ArtifactViewTarget {
  readonly authority: string;
  readonly panelId: string;
  readonly artifactId: string;
}

export interface ArtifactSessionDeps {
  // the artifact of a live view's token (the URL's host), else undefined
  readonly targetOf: (viewToken: string) => ArtifactViewTarget | undefined;
  // artifacts.read on the host chat's own core
  readonly read: (target: ArtifactViewTarget, relPath: string) => Promise<{ readonly bytes: Uint8Array } | 'tooLarge' | undefined>;
  // a font file of the current theme or of the app, by its SHA-256 and extension; undefined for any other
  readonly font: (sha256: string, ext: string) => Promise<{ readonly bytes: Uint8Array; readonly mime: string } | undefined>;
  readonly log: (line: string) => void;
}

const STATUS_TEXT: Readonly<Record<number, string>> = { 404: 'Not found', 405: 'Method not allowed', 500: 'Internal server error' };

/**
 * The served headers with scripts always on, and the document sandboxed: no modals flag, so Blink refuses a page's print(),
 * whose dialog would stall main's event loop (D85); allow-downloads lets a download reach the session's will-download.
 */
export function artifactHeaders(): Record<string, string> {
  const headers = servedHeaders({ scripts: 'always' });
  return { ...headers, 'Content-Security-Policy': `${headers['Content-Security-Policy']}; sandbox allow-scripts allow-same-origin allow-downloads` };
}

function refusal(status: 404 | 405 | 500): Response {
  return new Response(STATUS_TEXT[status], { status, headers: { ...artifactHeaders(), 'Content-Type': 'text/plain; charset=utf-8' } });
}

/** Answers one artifact scheme request: GET only, a live view's token, a served type, the file through its core, every response with `artifactHeaders`. */
export async function serveArtifactRequest(request: Pick<Request, 'method' | 'url'>, deps: ArtifactSessionDeps): Promise<Response> {
  if (request.method !== 'GET') return refusal(405);
  const url = new URL(request.url);
  const target = deps.targetOf(url.host);
  if (!target) return refusal(404);
  const relPath = pageRequestPath(url);
  if (relPath?.startsWith(FONT_PATH_PREFIX)) return serveFont(relPath, target, deps);
  const contentType = relPath === undefined ? undefined : servedContentType(relPath);
  if (relPath === undefined || contentType === undefined) {
    deps.log(`[artifacts] refused ${loggableUrl(url.pathname)} of artifact ${target.artifactId}`);
    return refusal(404);
  }
  let file: { readonly bytes: Uint8Array } | 'tooLarge' | undefined;
  try {
    file = await deps.read(target, relPath);
  } catch (err) {
    deps.log(`[artifacts] reading ${loggableUrl(relPath)} of artifact ${target.artifactId} failed: ${err instanceof Error ? err.message : String(err)}`);
    return refusal(500);
  }
  if (file === undefined || file === 'tooLarge') {
    deps.log(`[artifacts] refused ${loggableUrl(relPath)} of artifact ${target.artifactId}: ${file ?? 'missing'}`);
    return refusal(404);
  }
  return new Response(file.bytes as Uint8Array<ArrayBuffer>, { status: 200, headers: { ...artifactHeaders(), 'Content-Type': contentType } });
}

async function serveFont(relPath: string, target: ArtifactViewTarget, deps: ArtifactSessionDeps): Promise<Response> {
  const match = FONT_PATH.exec(relPath);
  let font: { readonly bytes: Uint8Array; readonly mime: string } | undefined;
  try {
    font = match ? await deps.font(match[1]!, match[2]!) : undefined;
  } catch (err) {
    deps.log(`[artifacts] reading the font ${loggableUrl(relPath)} for artifact ${target.artifactId} failed: ${err instanceof Error ? err.message : String(err)}`);
    return refusal(500);
  }
  if (!font) {
    deps.log(`[artifacts] refused the font ${loggableUrl(relPath)} for artifact ${target.artifactId}`);
    return refusal(404);
  }
  return new Response(font.bytes as Uint8Array<ArrayBuffer>, { status: 200, headers: { ...artifactHeaders(), 'Content-Type': font.mime } });
}

export interface ArtifactPagePolicyDeps {
  // the live artifact view whose webContents this is, else undefined
  readonly viewOf: (contents: WebContents) => ArtifactPageView | undefined;
  // a fresh file path in main's own folder, where a download waits for the user's answer; undefined before the folder exists
  readonly stagingPath: () => string | undefined;
  // the Save dialog over the window; undefined when the user cancelled it
  readonly askSavePath: (suggestedName: string) => Promise<string | undefined>;
  // a download passed MAX_ARTIFACT_DOWNLOAD_BYTES and was cancelled; the user hears it
  readonly tooLarge: () => void;
  readonly log: (line: string) => void;
}

interface PermissionRequest {
  readonly requestingUrl: string;
  readonly isMainFrame: boolean;
}

/**
 * Whether a page may have `permission`: only clipboard-sanitized-write, asked by a live view's main frame on its own origin,
 * taking the view's click grant. Chromium asks it once per navigator.clipboard.writeText, so one click buys one write.
 */
export function artifactPermissionAllowed(contents: WebContents | null, permission: string, details: PermissionRequest, deps: Pick<ArtifactPagePolicyDeps, 'viewOf'>): boolean {
  if (permission !== 'clipboard-sanitized-write' || !contents || contents.isDestroyed() || !details.isMainFrame) return false;
  const view = deps.viewOf(contents);
  return view !== undefined && originOf(details.requestingUrl) === view.origin && view.takeGesture();
}

// the views whose refused download was logged
const refusedDownloads = new WeakSet<WebContents>();

/**
 * Copies a finished download to the path the user chose, through a temp file beside it and a rename. A file copy, not its
 * bytes rewritten, keeps the Zone.Identifier stream Chromium put on the staged file (measured on Electron 45, Windows), so
 * the saved file still warns before it runs.
 */
export async function placeDownload(staged: string, filePath: string): Promise<void> {
  const temp = tempPathBeside(filePath);
  try {
    await fs.copyFile(staged, temp, fsConstants.COPYFILE_EXCL);
    await renameWithRetry(temp, filePath);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
}

type Download = Pick<DownloadItem, 'getTotalBytes' | 'getReceivedBytes' | 'getFilename' | 'setSavePath' | 'cancel' | 'on' | 'once'>;

/**
 * A page's download: only one the view's click grant allows, at most MAX_ARTIFACT_DOWNLOAD_BYTES by its declared size and by
 * the bytes received, lands where the user's Save answer says. It waits in main's own folder until both the dialog and the
 * download ended, since Electron takes a save path only during will-download.
 */
export function handleArtifactDownload(event: Pick<Event, 'preventDefault'>, item: Download, contents: WebContents | undefined, deps: ArtifactPagePolicyDeps): void {
  const view = contents && !contents.isDestroyed() ? deps.viewOf(contents) : undefined;
  if (!view?.takeGesture()) {
    event.preventDefault();
    // a page looping over download links logs once
    if (contents && !refusedDownloads.has(contents)) {
      refusedDownloads.add(contents);
      deps.log(`[artifacts] cancelled a download${view ? ` of artifact ${view.target.artifactId}` : ''}: no click or key in the page before it; later ones are not logged`);
    }
    return;
  }
  const { artifactId } = view.target;
  const tooLarge = (): void => {
    deps.log(`[artifacts] cancelled a download of artifact ${artifactId}: past ${MAX_ARTIFACT_DOWNLOAD_BYTES} bytes`);
    deps.tooLarge();
  };
  if (item.getTotalBytes() > MAX_ARTIFACT_DOWNLOAD_BYTES) {
    event.preventDefault();
    tooLarge();
    return;
  }
  const staged = deps.stagingPath();
  if (staged === undefined) {
    event.preventDefault();
    deps.log(`[artifacts] cancelled a download of artifact ${artifactId}: the download folder is not ready`);
    return;
  }
  item.setSavePath(staged);
  let overflowed = false;
  item.on('updated', () => {
    if (overflowed || item.getReceivedBytes() <= MAX_ARTIFACT_DOWNLOAD_BYTES) return;
    overflowed = true;
    item.cancel();
    tooLarge();
  });
  const done = new Promise<string>((resolve) => item.once('done', (_event, state) => resolve(state)));
  const land = async (): Promise<void> => {
    const filePath = await deps.askSavePath(path.basename(item.getFilename()));
    if (filePath === undefined) item.cancel();
    const state = await done;
    if (filePath === undefined || state !== 'completed' || overflowed) return;
    if ((await fs.stat(staged)).size > MAX_ARTIFACT_DOWNLOAD_BYTES) {
      tooLarge();
      return;
    }
    await placeDownload(staged, filePath);
  };
  land().catch((err: unknown) => {
    item.cancel();
    deps.log(`[artifacts] a download of artifact ${artifactId} failed: ${err instanceof Error ? err.message : String(err)}`);
  })
    .finally(() => fs.rm(staged, { force: true }).catch((err: unknown) => deps.log(`[artifacts] removing a staged download failed: ${err instanceof Error ? err.message : String(err)}`)));
}

/**
 * Builds the artifact-preview partition's session: the artifact scheme answered by `handle`, every other request cancelled,
 * no permission but a clicked clipboard write, no download but a clicked one, no spellcheck; with no `policy` (the design
 * renderer's checked and exported pages) no permission and no download at all. Resolves once its refusing proxy is set,
 * which every view waits on before its first load. Call once per process.
 */
export function createArtifactSession(handle: (request: Request) => Promise<Response>, policy?: ArtifactPagePolicyDeps): Promise<void> {
  const session = electronSession.fromPartition(ARTIFACT_PARTITION);
  session.protocol.handle(ARTIFACT_SCHEME, handle);
  // What reaches the network service (http, https, ws, wss) is cancelled here; data: and blob: stay in the renderer, bounded
  // to the page by the served CSP.
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith(`${ARTIFACT_SCHEME}://`) });
  });
  session.setPermissionRequestHandler((contents, permission, callback, details) => callback(policy !== undefined && artifactPermissionAllowed(contents, permission, details, policy)));
  // writeText asks only the request handler (measured on Electron 45), so a check spends no grant and answers no
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', (event, item, contents) => {
    if (policy) handleArtifactDownload(event, item, contents, policy);
    else event.preventDefault();
  });
  session.setSpellCheckerEnabled(false);
  // Whatever bypasses webRequest (WebRTC's TCP candidates, a prefetch) meets a proxy nothing normally serves; loopback is not exempt.
  return session.setProxy({ mode: 'fixed_servers', proxyRules: REFUSING_PROXY, proxyBypassRules: '<-loopback>' });
}
