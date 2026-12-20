import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ session: {}, protocol: {} }));

import type { ViewerRangeRead } from '../../documents/document-service';
import { createViewerPages, FILE_CHUNK_BYTES, MEDIA_PAGE_CSP, VIEWER_ASSETS, viewerThemeCss, type ViewerPagesDeps, type ViewerPageView } from '../viewer-page';
import { PDFJS_FILES, PDFJS_LICENSES, PDFJS_WORKERS } from '../pdfjs-files';
import { BUILTIN_PALETTES } from '../../../../shared/themes/builtin';
import { MAX_FILE_READS_IN_FLIGHT, parseViewerBoot } from '../../../../shared/file-viewer-api';

const TOKEN = '0123456789abcdef0123456789abcdef';
const ORIGIN = `damocles-viewer://${TOKEN}`;

// A file of `size` bytes whose byte i is i % 251, read in 64 KiB chunks; reads records each readRange call.
function fakeFile(size: number) {
  const reads: Array<[number, number]> = [];
  let open = 0;
  let refusal: Extract<ViewerRangeRead, { ok: false }>['reason'] | undefined;
  const readRange = async (_id: string, offset: number, length: number): Promise<ViewerRangeRead> => {
    reads.push([offset, length]);
    if (refusal) return { ok: false, reason: refusal };
    const start = offset < 0 ? Math.max(0, size + offset) : Math.min(offset, size);
    const count = Math.min(length, size - start);
    let at = start;
    open++;
    let closed = false;
    const close = (): void => {
      if (!closed) open--;
      closed = true;
    };
    const iterator: AsyncIterator<Uint8Array, undefined> = {
      next: async () => {
        if (at >= start + count) {
          close();
          return { done: true, value: undefined };
        }
        const n = Math.min(64 * 1024, start + count - at);
        const bytes = Uint8Array.from({ length: n }, (_, k) => (at + k) % 251);
        at += n;
        return { done: false, value: bytes };
      },
      return: async () => {
        close();
        return { done: true, value: undefined };
      },
    };
    return { ok: true, size, offset: start, length: count, chunks: { [Symbol.asyncIterator]: () => iterator } };
  };
  return { readRange, reads, open: () => open, refuse: (reason: typeof refusal) => { refusal = reason; } };
}

const VIEW: ViewerPageView = { documentId: 'doc', format: 'media', fileName: 'demo.mp4', lang: 'el', dir: 'rtl', labels: { video: 'Βίντεο: demo.mp4', audio: 'Ήχος: demo.mp4' } };

const PDF_VIEW: ViewerPageView = { documentId: 'doc', format: 'pdf', fileName: 'lease-agreement.pdf', lang: 'en', dir: 'ltr' };

let file: ReturnType<typeof fakeFile>;
let logged: string[];
let deps: ViewerPagesDeps;
let view: ViewerPageView;
let pdfjsReads: string[];
let crowded: string[];

beforeEach(() => {
  file = fakeFile(100);
  logged = [];
  view = VIEW;
  pdfjsReads = [];
  crowded = [];
  deps = {
    viewOf: (token) => (token === TOKEN ? view : undefined),
    readRange: (id, offset, length) => file.readRange(id, offset, length),
    crowded: (token) => crowded.push(token),
    asset: async (name) => new TextEncoder().encode(`/* ${name} */`),
    pdfjs: async (relative) => {
      pdfjsReads.push(relative);
      return new TextEncoder().encode(`/* ${relative} */`);
    },
    font: async (name) => (name === 'geist-latin.woff2' ? new Uint8Array([1, 2]) : undefined),
    log: (line) => logged.push(line),
  };
});

const get = (pathname: string, headers: Record<string, string> = {}, method = 'GET') => createViewerPages(deps).handle(new Request(`${ORIGIN}${pathname}`, { method, headers }));

describe('the page', () => {
  it('is built per request with lang, dir, the fixed asset URLs and the escaped boot JSON, under the media CSP', async () => {
    const response = await get('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(MEDIA_PAGE_CSP);
    expect(MEDIA_PAGE_CSP).toBe("default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; media-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('<html lang="el" dir="rtl">');
    expect(html).toContain('<link rel="stylesheet" href="/assets/media.css">');
    expect(html).toContain('<main id="viewer"></main>');
    expect(html).toContain('<script type="module" src="/assets/media.js"></script>');
    const boot = /<script type="application\/json" id="viewer-boot">([^<]*)<\/script>/.exec(html)![1]!;
    expect(parseViewerBoot(JSON.parse(boot))).toEqual({ format: 'media', fileName: 'demo.mp4', labels: VIEW.labels });
  });

  it('serves the two assets and the app fonts by fixed name, and nothing else', async () => {
    expect(await (await get('/assets/media.js')).text()).toBe('/* media.js */');
    expect((await get('/assets/media.js')).headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect((await get('/assets/media.css')).headers.get('content-type')).toBe('text/css; charset=utf-8');
    const font = await get('/desktop-shell/fonts/geist-latin.woff2');
    expect(font.status).toBe(200);
    expect(font.headers.get('content-type')).toBe('font/woff2');
    for (const pathname of ['/assets/other.js', '/desktop-shell/fonts/other.woff2', '/desktop-shell/fonts/../../main.js', '/index.html', '/file/x']) expect((await get(pathname)).status, pathname).toBe(404);
  });

  it('answers a token no view holds 404, and a method other than GET and HEAD 405, reading nothing', async () => {
    expect((await createViewerPages(deps).handle(new Request('damocles-viewer://ffffffffffffffffffffffffffffffff/file'))).status).toBe(404);
    expect((await get('/file', {}, 'POST')).status).toBe(405);
    expect(file.reads).toEqual([]);
  });
});

describe('/file', () => {
  const bytes = async (response: Response): Promise<number[]> => [...new Uint8Array(await response.arrayBuffer())];
  const expected = (start: number, end: number): number[] => Array.from({ length: end - start + 1 }, (_, k) => (start + k) % 251);

  it('answers a range 206 with its bytes and the format table\'s type under the sandbox policy', async () => {
    const response = await get('/file', { range: 'bytes=10-19' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/100');
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await bytes(response)).toEqual(expected(10, 19));
  });

  it('answers past the end 416, If-Range with the whole file and HEAD with no read of the bytes', async () => {
    expect((await get('/file', { range: 'bytes=100-' })).status).toBe(416);
    const whole = await get('/file', { range: 'bytes=10-19', 'if-range': 'x' });
    expect(whole.status).toBe(200);
    expect(await bytes(whole)).toEqual(expected(0, 99));
    file.reads.length = 0;
    const head = await get('/file', {}, 'HEAD');
    expect([head.status, head.headers.get('content-length')]).toEqual([200, '100']);
    expect(file.reads).toEqual([[0, 0]]);
  });

  it('declares a large file whole and reads it in windows of at most FILE_CHUNK_BYTES, each its own confined read', async () => {
    const size = 3 * FILE_CHUNK_BYTES + 5;
    file = fakeFile(size);
    const response = await get('/file');
    expect(response.headers.get('content-length')).toBe(String(size));
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBe(size);
    expect(body[size - 1]).toBe((size - 1) % 251);
    expect(file.reads).toEqual([[0, FILE_CHUNK_BYTES], [FILE_CHUNK_BYTES, FILE_CHUNK_BYTES], [2 * FILE_CHUNK_BYTES, FILE_CHUNK_BYTES], [3 * FILE_CHUNK_BYTES, 5]]);
    expect(file.open()).toBe(0);
  });

  it('answers 412 once the document is no longer its pinned file, 503 while its host is away or too old', async () => {
    file.refuse('changed');
    expect((await get('/file')).status).toBe(412);
    file.refuse('deleted');
    expect((await get('/file')).status).toBe(412);
    file.refuse('offline');
    expect((await get('/file')).status).toBe(503);
    file.refuse('oldServer');
    expect((await get('/file')).status).toBe(503);
  });

  it('errors the body when a later window finds the file changed', async () => {
    file = fakeFile(2 * FILE_CHUNK_BYTES);
    const response = await get('/file');
    file.refuse('changed');
    await expect(response.arrayBuffer()).rejects.toThrow();
  });

  it.each<[string, (read: ViewerRangeRead, size: number) => ViewerRangeRead]>([
    ['starts elsewhere', (read) => (read.ok ? { ...read, offset: read.offset + 1 } : read)],
    ['is empty', (read, size) => (read.ok ? { ok: true, size, offset: read.offset, length: 0, chunks: (async function* () { /* no bytes */ })() } : read)],
  ])('errors the body when a later window %s, so the load never completes short', async (_name, later) => {
    const size = 2 * FILE_CHUNK_BYTES;
    file = fakeFile(size);
    deps = {
      ...deps,
      readRange: async (id, offset, length) => {
        const read = await file.readRange(id, offset, length);
        return offset === 0 ? read : later(read, size);
      },
    };
    const response = await get('/file');
    expect(response.headers.get('content-length')).toBe(String(size));
    await expect(response.arrayBuffer()).rejects.toThrow();
  });

  it('answers a suffix range longer than one window with its last bytes, read window by window', async () => {
    const size = 3 * FILE_CHUNK_BYTES;
    const suffix = 2 * FILE_CHUNK_BYTES + 10;
    file = fakeFile(size);
    const response = await get('/file', { range: `bytes=-${suffix}` });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes ${size - suffix}-${size - 1}/${size}`);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBe(suffix);
    expect([body[0], body[suffix - 1]]).toEqual([(size - suffix) % 251, (size - 1) % 251]);
    expect(file.reads).toEqual([[-suffix, FILE_CHUNK_BYTES], [size - suffix + FILE_CHUNK_BYTES, FILE_CHUNK_BYTES], [size - 10, 10]]);
  });

  it('answers 404 for a file name with no content type, reading nothing', async () => {
    view = { ...VIEW, fileName: 'notes.txt' };
    expect((await get('/file')).status).toBe(404);
    expect(file.reads).toEqual([]);
  });

  it(`answers 429 past ${MAX_FILE_READS_IN_FLIGHT} responses in flight, and again once one is cancelled`, async () => {
    file = fakeFile(4 * FILE_CHUNK_BYTES);
    const pages = createViewerPages(deps);
    const open = await Promise.all(Array.from({ length: MAX_FILE_READS_IN_FLIGHT }, () => pages.handle(new Request(`${ORIGIN}/file`))));
    expect(crowded).toEqual([]);
    expect((await pages.handle(new Request(`${ORIGIN}/file`))).status).toBe(429);
    expect(crowded).toEqual([TOKEN]);
    // a HEAD reads in flight too, and its slot frees once it is answered
    await open[0]!.body!.cancel();
    const next = await pages.handle(new Request(`${ORIGIN}/file`, { method: 'HEAD' }));
    expect(next.status).toBe(200);
    const part = await pages.handle(new Request(`${ORIGIN}/file`, { headers: { range: 'bytes=0-0' } }));
    expect(part.status).toBe(206);
    expect(await bytes(part)).toEqual([0]);
    for (const response of open.slice(1)) await response.body!.cancel();
    expect(file.open()).toBe(0);
  });
});

describe('viewerThemeCss', () => {
  it('names the app fonts at the view\'s own origin and paints the palette, refusing a value outside its token\'s format', () => {
    const css = viewerThemeCss({ kind: 'dark', palette: BUILTIN_PALETTES.dark }, 15);
    expect(css).toContain('src: url(/desktop-shell/fonts/geist-latin.woff2)');
    expect(css).toMatch(/:root \{ color-scheme: dark; .*--d-font-size: 15px;/);
    expect(css).not.toContain('app://');
    expect(() => viewerThemeCss({ kind: 'dark', palette: { ...BUILTIN_PALETTES.dark, '--d-bg': 'red; } body { background: url(https://example.com/x)' } }, 13)).toThrow();
  });
});

// A CSP's directives by name; a name given twice is kept twice, since Chromium obeys only the first.
function directives(csp: string | null): Array<[string, string[]]> {
  return (csp ?? '').split(';').map((part) => part.trim()).filter((part) => part !== '').map((part) => {
    const [name, ...values] = part.split(/\s+/);
    return [name!, values];
  });
}

const PDF_PAGE_DIRECTIVES: Array<[string, string[]]> = [
  ['default-src', ["'none'"]],
  ['script-src', ["'self'"]],
  ['style-src', ["'self'"]],
  ['font-src', ["'self'"]],
  ['media-src', ["'self'"]],
  ['img-src', ["'self'", 'data:', 'blob:']],
  ['base-uri', ["'none'"]],
  ['form-action', ["'none'"]],
  ['object-src', ["'none'"]],
  ['worker-src', ["'self'"]],
  ['connect-src', ["'self'"]],
];
const WORKER_DIRECTIVES: Array<[string, string[]]> = [
  ['default-src', ["'none'"]],
  ['script-src', ["'self'", "'wasm-unsafe-eval'"]],
  ['connect-src', ["'self'"]],
];
const FILE_DIRECTIVES: Array<[string, string[]]> = [['default-src', ["'none'"]], ['sandbox', []]];

describe('the PDF page', () => {
  beforeEach(() => {
    view = PDF_VIEW;
  });

  it('is served under the PDF CSP, each directive once', async () => {
    const response = await get('/');
    expect(response.status).toBe(200);
    const parsed = directives(response.headers.get('content-security-policy'));
    expect(new Set(parsed.map(([name]) => name)).size).toBe(parsed.length);
    expect(parsed).toEqual(PDF_PAGE_DIRECTIVES);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('loads pdf.js\'s sheet, then its own, and one module script; the only inline script is the boot JSON, which holds no URL', async () => {
    const named = { ...PDF_VIEW, fileName: '</script><script>alert(1)</script>&<>"\'.pdf' };
    view = named;
    const html = await (await get('/')).text();
    expect(html).toContain('<html lang="en" dir="ltr">');
    expect(html.indexOf('<link rel="stylesheet" href="/pdfjs/web/pdf_viewer.css">')).toBeLessThan(html.indexOf('<link rel="stylesheet" href="/assets/pdf.css">'));
    expect(html).toContain('<script type="module" src="/assets/pdf.js"></script>');
    expect(html).toContain('<main id="viewer"></main>');
    const scripts = [...html.matchAll(/<script\b([^>]*)>([^<]*)<\/script>/g)];
    expect(scripts.map(([, attributes]) => attributes)).toEqual([' type="application/json" id="viewer-boot"', ' type="module" src="/assets/pdf.js"']);
    const boot = scripts[0]![2]!;
    expect(boot).not.toMatch(/[<>&]/);
    expect(parseViewerBoot(JSON.parse(boot))).toEqual({ format: 'pdf', fileName: named.fileName });
    const urls = [...html.matchAll(/\b(?:src|href)="([^"]*)"/g)].map(([, url]) => url!);
    expect(urls).toEqual(['/pdfjs/web/pdf_viewer.css', '/assets/pdf.css', '/assets/pdf.js']);
  });

  it('serves its own assets, and the media page\'s to no PDF view', async () => {
    expect(await (await get('/assets/pdf.js')).text()).toBe('/* pdf.js */');
    expect((await get('/assets/pdf.css')).headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect((await get('/assets/media.js')).status).toBe(404);
  });

  it('serves the pdf.js worker under the worker CSP, which alone allows WebAssembly', async () => {
    for (const name of PDFJS_WORKERS) {
      const response = await get(`/pdfjs/${name}`);
      expect(response.status).toBe(200);
      expect(directives(response.headers.get('content-security-policy'))).toEqual(WORKER_DIRECTIVES);
      expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    }
    expect([...PDFJS_WORKERS]).toEqual(['build/pdf.worker.mjs']);
  });

  it('serves every other /pdfjs file under the sandbox policy with its fixed type, reading it by its name alone', async () => {
    for (const [name, type] of PDFJS_FILES) {
      if (PDFJS_WORKERS.has(name)) continue;
      const response = await get(`/pdfjs/${name}`);
      expect(response.status, name).toBe(200);
      expect(directives(response.headers.get('content-security-policy')), name).toEqual(FILE_DIRECTIVES);
      expect(response.headers.get('content-type'), name).toBe(type);
      expect(response.headers.get('x-content-type-options'), name).toBe('nosniff');
    }
    expect((await get('/pdfjs/wasm/jbig2.wasm')).headers.get('content-type')).toBe('application/wasm');
    expect(pdfjsReads).toContain('cmaps/Adobe-Japan1-UCS2.bcmap');
  });

  it.each([
    '/pdfjs/build/pdf.sandbox.mjs',
    '/pdfjs/pdf.scripting.mjs',
    '/pdfjs/wasm/quickjs-eval.wasm',
    '/pdfjs/wasm/jbig2_nowasm_fallback.js',
    '/pdfjs/build/pdf.renderer.mjs',
    '/pdfjs/LICENSE',
    '/pdfjs/cmaps/',
    '/pdfjs/cmaps',
    '/pdfjs/',
    '/pdfjs/%2e%2e/%2e%2e/dist/desktop/main.js',
    '/pdfjs/%2E%2E/assets/media.js',
    '/pdfjs/cmaps%2fAdd-H.bcmap',
    '/pdfjs/cmaps\\Add-H.bcmap',
    '/pdfjs/cmaps/Add-H.bcmap/',
    '/pdfjs/web/images/../../build/pdf.worker.mjs/x',
    '/pdfjs/CMAPS/Add-H.bcmap',
  ])('answers %s 404, reading nothing', async (pathname) => {
    const response = await get(pathname);
    expect(response.status).toBe(404);
    expect(pdfjsReads).toEqual([]);
  });

  it('resolves dot segments, encoded or not, before the allowlist, as Chromium does, so a path names one allowlisted file or none', async () => {
    expect(await (await get('/pdfjs/cmaps/%2e%2e/build/pdf.worker.mjs')).text()).toBe('/* build/pdf.worker.mjs */');
    expect(pdfjsReads).toEqual(['build/pdf.worker.mjs']);
  });

  it('serves no /pdfjs file to a media view', async () => {
    view = VIEW;
    expect((await get('/pdfjs/build/pdf.worker.mjs')).status).toBe(404);
    expect((await get('/pdfjs/cmaps/Add-H.bcmap')).status).toBe(404);
    expect(pdfjsReads).toEqual([]);
    expect((await get('/assets/pdf.js')).status).toBe(404);
  });

  it('serves /file as application/pdf under the sandbox policy', async () => {
    const response = await get('/file', { range: 'bytes=0-9' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(directives(response.headers.get('content-security-policy'))).toEqual(FILE_DIRECTIVES);
  });
});

describe('every answer\'s CSP', () => {
  const FORBIDDEN_SOURCES = ["'unsafe-eval'", "'unsafe-inline'", "'unsafe-hashes'", "'strict-dynamic'"];

  it('allows no eval, inline script or script from data: or blob:, and WebAssembly only in the worker', async () => {
    const answers: Array<[string, string, Response]> = [];
    for (const [page, pageView] of [['media', VIEW], ['pdf', PDF_VIEW]] as const) {
      view = pageView;
      const paths = ['/', ...VIEWER_ASSETS[page].keys(), '/desktop-shell/fonts/geist-latin.woff2', '/missing', ...(page === 'pdf' ? [...PDFJS_FILES.keys()].map((name) => `/pdfjs/${name}`) : [])];
      for (const path of paths) answers.push([page, path, await get(path)]);
      answers.push([page, '/file 206', await get('/file', { range: 'bytes=0-1' })]);
      answers.push([page, '/file 416', await get('/file', { range: 'bytes=500-' })]);
      answers.push([page, '/ 405', await get('/', {}, 'POST')]);
      file.refuse('changed');
      answers.push([page, '/file 412', await get('/file')]);
      file = fakeFile(100);
    }
    const workerPaths = [...PDFJS_WORKERS].map((name) => `/pdfjs/${name}`);
    for (const [page, path, response] of answers) {
      const parsed = directives(response.headers.get('content-security-policy'));
      expect(parsed.length, `${page} ${path}`).toBeGreaterThan(0);
      const tokens = parsed.flatMap(([, values]) => values);
      for (const forbidden of FORBIDDEN_SOURCES) expect(tokens, `${page} ${path}`).not.toContain(forbidden);
      for (const [name, values] of parsed) {
        if (name === 'script-src' || name === 'worker-src' || name === 'default-src') expect(values.filter((value) => value === 'data:' || value === 'blob:' || value === '*'), `${page} ${path} ${name}`).toEqual([]);
      }
      expect(tokens.includes("'wasm-unsafe-eval'"), `${page} ${path}`).toBe(page === 'pdf' && workerPaths.includes(path));
    }
  });

  it('never serves a license file, which ships only for its notice', () => {
    for (const name of PDFJS_LICENSES.keys()) expect(PDFJS_FILES.has(name), name).toBe(false);
  });
});
