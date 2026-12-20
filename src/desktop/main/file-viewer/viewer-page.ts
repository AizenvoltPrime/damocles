// What a file viewer view loads from damocles-viewer://<token>/ (docs/invariants.md "Desktop host", file viewers): its page,
// built per request, the page's two assets, a PDF page's /pdfjs/ files and the app's fonts by fixed name, and /file, the one
// file its tab opened, in byte ranges read through DocumentService.readRange.
import { contentTypeOf, MAX_FILE_READS_IN_FLIGHT, serializeViewerBoot, type ViewerBoot, type ViewerFormat } from '../../../shared/file-viewer-api';
import { PDFJS_FILES, PDFJS_WORKERS } from './pdfjs-files';
import { previewHeaders, requestedRange } from '../../../core/served-pages/serve-policy';
import { spanAnswer, spanOf, unsatisfiedRange, type PreviewAnswer } from '../../../core/served-pages/preview-reader';
import { DESKTOP_FONT_FILES, fontFaceCss } from '../desktop-fonts';
import { paletteCss } from '../../../shared/themes/palette-css';
import { pagePalette } from '../themes/theme-css';
import type { LookKind, ThemePalette } from '../../../shared/themes/tokens';
import type { ViewerRangeRead } from '../documents/document-service';
import { previewResponse } from '../html-preview/preview-session';

export const MEDIA_PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; media-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";
// the media page's, with pdf.js's worker, its range fetches of /file and /pdfjs, and its canvases' data: and blob: images
export const PDF_PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; media-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'self'; connect-src 'self'";
// pdf.js's workers compile their WebAssembly decoders, which 'wasm-unsafe-eval' allows without allowing eval of script text
export const PDF_WORKER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
// every answer but the page: no document of these runs anything
export const FILE_CSP = "default-src 'none'; sandbox";
// the most one read of /file asks DocumentService for, so main holds at most this much of a response at once
export const FILE_CHUNK_BYTES: number = 1024 * 1024;

// Each page's built assets; vite.viewer.config.ts writes them under these fixed names.
export const VIEWER_ASSETS: Readonly<Record<ViewerFormat, ReadonlyMap<string, string>>> = {
  media: new Map([
    ['/assets/media.js', 'text/javascript; charset=utf-8'],
    ['/assets/media.css', 'text/css; charset=utf-8'],
  ]),
  pdf: new Map([
    ['/assets/pdf.js', 'text/javascript; charset=utf-8'],
    ['/assets/pdf.css', 'text/css; charset=utf-8'],
  ]),
};
const PDFJS_PREFIX = '/pdfjs/';
// The app's font files, at the path fontFaceCss('') names them.
const FONT_PREFIX = '/desktop-shell/fonts/';
const FONT_FILES: ReadonlySet<string> = new Set(DESKTOP_FONT_FILES.map((font) => font.output));

/**
 * The sheet main inserts into a viewer page: the app's fonts from the view's own origin, then the shown look's palette with
 * Damocles' own font stacks, since a theme's fonts are not served there. Throws for a palette value outside its token's format.
 */
export function viewerThemeCss(look: { readonly kind: LookKind; readonly palette: ThemePalette }, textSize: number): string {
  return `${fontFaceCss('')}\n${paletteCss(pagePalette(look.palette, undefined, textSize, true), look.kind)}`;
}

/** A live view as its token names it: its document and what its page shows. */
export type ViewerPageView = {
  readonly documentId: string;
  readonly fileName: string;
  // the app's language and its direction
  readonly lang: string;
  readonly dir: 'ltr' | 'rtl';
} & (
  // labels: the media element's accessible names, localized, the file name filled in
  | { readonly format: 'media'; readonly labels: Extract<ViewerBoot, { format: 'media' }>['labels'] }
  | { readonly format: 'pdf' }
);

export interface ViewerPagesDeps {
  // the live view of a token (the URL's host), else undefined
  readonly viewOf: (token: string) => ViewerPageView | undefined;
  // DocumentService.readRange, for the view of token
  readonly readRange: (documentId: string, offset: number, length: number, token: string) => Promise<ViewerRangeRead>;
  // a /file request of token answered 429, as MAX_FILE_READS_IN_FLIGHT of its bodies were being read
  readonly crowded: (token: string) => void;
  // a built page asset, such as 'media.js' or 'pdf.css', from the packed dist/desktop-viewer/assets (resource-fs)
  readonly asset: (name: string) => Promise<Uint8Array | undefined>;
  // one of PDFJS_FILES' paths, relative to the packed dist/desktop-viewer/pdfjs (resource-fs)
  readonly pdfjs: (relative: string) => Promise<Uint8Array | undefined>;
  // one of DESKTOP_FONT_FILES' outputs, from the packed dist/desktop-shell/fonts (resource-fs)
  readonly font: (name: string) => Promise<Uint8Array | undefined>;
  readonly log: (line: string) => void;
}

const STATUS_TEXT: Readonly<Record<number, string>> = { 404: 'Not found', 405: 'Method not allowed', 412: 'The file changed', 429: 'Too many reads', 500: 'Internal server error', 503: 'Unavailable' };

// The served headers of every answer: no cache, no sniffing, no referrer, same-origin only.
function headersOf(csp: string): Record<string, string> {
  return { ...previewHeaders(false, 'view'), 'Content-Security-Policy': csp };
}

function refusal(status: number, extra: Record<string, string> = {}): Response {
  return new Response(STATUS_TEXT[status] ?? '', { status, headers: { ...headersOf(FILE_CSP), 'Content-Type': 'text/plain; charset=utf-8', ...extra } });
}

const REFUSED_READ: Readonly<Record<Extract<ViewerRangeRead, { ok: false }>['reason'], number>> = { changed: 412, deleted: 412, offline: 503, oldServer: 503, unreadable: 500, unknown: 404 };

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The page of a view: its language, the boot JSON its script reads, and the fixed asset URLs. */
export function viewerPageHtml(view: ViewerPageView): string {
  const boot: ViewerBoot = view.format === 'media' ? { format: 'media', fileName: view.fileName, labels: view.labels } : { format: 'pdf', fileName: view.fileName };
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(view.lang)}" dir="${view.dir}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(view.fileName)}</title>`,
    // pdf.js's own sheet first, so the page's sheet overrides it
    ...(view.format === 'pdf' ? ['<link rel="stylesheet" href="/pdfjs/web/pdf_viewer.css">'] : []),
    `<link rel="stylesheet" href="/assets/${view.format}.css">`,
    `<script type="application/json" id="viewer-boot">${serializeViewerBoot(boot)}</script>`,
    '</head>',
    '<body>',
    '<main id="viewer"></main>',
    `<script type="module" src="/assets/${view.format}.js"></script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

type OkRead = Extract<ViewerRangeRead, { ok: true }>;

/**
 * The span's bytes after `first`, its first window: each further window is one bounded read of the document, made only once the
 * body is read that far. `settled` runs once when the body ends, fails or is dropped.
 */
function windowedChunks(first: OkRead, total: number, read: (offset: number, length: number) => Promise<ViewerRangeRead>, settled: () => void): AsyncIterable<Uint8Array> {
  let current = first.chunks[Symbol.asyncIterator]();
  let next = first.offset + first.length;
  const end = first.offset + total;
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    settled();
  };
  const iterator: AsyncIterator<Uint8Array, undefined> = {
    next: async () => {
      if (finished) return { done: true, value: undefined };
      try {
        for (;;) {
          const step = await current.next();
          if (step.done !== true) return { done: false, value: step.value };
          if (next >= end) {
            finish();
            return { done: true, value: undefined };
          }
          const window = await read(next, Math.min(end - next, FILE_CHUNK_BYTES));
          if (!window.ok) throw new Error(`a later read of the file was refused: ${window.reason}`);
          current = window.chunks[Symbol.asyncIterator]();
          if (window.offset !== next || window.length === 0) {
            await current.return?.();
            throw new Error('the file ended before the length its response declared');
          }
          next += window.length;
        }
      } catch (err) {
        finish();
        throw err;
      }
    },
    return: async () => {
      if (!finished) {
        finish();
        await current.return?.();
      }
      return { done: true, value: undefined };
    },
  };
  return { [Symbol.asyncIterator]: () => iterator };
}

/** The damocles-viewer handler's answers; it holds each view's count of /file responses in flight. */
export function createViewerPages(deps: ViewerPagesDeps): { handle(request: Request): Promise<Response> } {
  const inFlight = new Map<string, number>();

  const file = async (token: string, view: ViewerPageView, request: Request): Promise<Response> => {
    const contentType = contentTypeOf(view.fileName);
    if (contentType === undefined) return refusal(404);
    const running = inFlight.get(token) ?? 0;
    if (running >= MAX_FILE_READS_IN_FLIGHT) {
      deps.crowded(token);
      return refusal(429);
    }
    inFlight.set(token, running + 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const left = (inFlight.get(token) ?? 1) - 1;
      if (left > 0) inFlight.set(token, left);
      else inFlight.delete(token);
    };
    const { method } = request;
    // GET is the only method with range handling (RFC 9110 §14.2); an If-Range never matches, so it gets the whole file
    const range = method === 'GET' ? requestedRange(request.headers.get('range') ?? undefined, request.headers.get('if-range') ?? undefined) : undefined;
    const headers = headersOf(FILE_CSP);
    let answer: PreviewAnswer;
    try {
      const span = spanOf(method, range, false);
      const first = await deps.readRange(view.documentId, span.offset, Math.min(span.length, FILE_CHUNK_BYTES), token);
      if (!first.ok) {
        release();
        return refusal(REFUSED_READ[first.reason]);
      }
      const unsatisfied = await unsatisfiedRange(range, first, headers);
      if (unsatisfied) {
        release();
        return previewResponse(unsatisfied);
      }
      // no cap: a media element takes the file's length from the first response
      const total = Math.min(span.length, first.size - first.offset);
      const chunks = windowedChunks(first, total, (offset, length) => deps.readRange(view.documentId, offset, length, token), release);
      answer = await spanAnswer(method, range, { size: first.size, offset: first.offset, length: total, chunks }, { ...headers, 'Content-Type': contentType });
    } catch (err) {
      release();
      deps.log(`[file-viewer] reading a viewer's file failed: ${err instanceof Error ? err.message : String(err)}`);
      return refusal(500);
    }
    if (answer.body === undefined) release();
    return previewResponse(answer);
  };

  const fixed = async (bytes: Promise<Uint8Array | undefined>, contentType: string, csp: string = FILE_CSP): Promise<Response> => {
    const body = await bytes;
    if (!body) return refusal(404);
    return new Response(body as Uint8Array<ArrayBuffer>, { status: 200, headers: { ...headersOf(csp), 'Content-Type': contentType } });
  };

  return {
    handle: async (request) => {
      const url = new URL(request.url);
      const token = url.host;
      const view = deps.viewOf(token);
      if (!view) return refusal(404);
      const { pathname } = url;
      if (pathname === '/file') return request.method === 'GET' || request.method === 'HEAD' ? file(token, view, request) : refusal(405, { Allow: 'GET, HEAD' });
      if (request.method !== 'GET') return refusal(405, { Allow: 'GET' });
      if (pathname === '/') return new Response(viewerPageHtml(view), { status: 200, headers: { ...headersOf(view.format === 'pdf' ? PDF_PAGE_CSP : MEDIA_PAGE_CSP), 'Content-Type': 'text/html; charset=utf-8' } });
      const assetType = VIEWER_ASSETS[view.format].get(pathname);
      if (assetType !== undefined) return fixed(deps.asset(pathname.slice('/assets/'.length)), assetType);
      // the URL parser resolved every dot segment, so the path is exactly one of the fixed names or none
      const pdfjsName = view.format === 'pdf' && pathname.startsWith(PDFJS_PREFIX) ? pathname.slice(PDFJS_PREFIX.length) : undefined;
      const pdfjsType = pdfjsName === undefined ? undefined : PDFJS_FILES.get(pdfjsName);
      if (pdfjsName !== undefined && pdfjsType !== undefined) return fixed(deps.pdfjs(pdfjsName), pdfjsType, PDFJS_WORKERS.has(pdfjsName) ? PDF_WORKER_CSP : FILE_CSP);
      const fontName = pathname.startsWith(FONT_PREFIX) ? pathname.slice(FONT_PREFIX.length) : undefined;
      if (fontName !== undefined && FONT_FILES.has(fontName)) return fixed(deps.font(fontName), 'font/woff2');
      return refusal(404);
    },
  };
}
