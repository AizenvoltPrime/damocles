import { describe, expect, it } from 'vitest';
import {
  commandFormat,
  contentTypeOf,
  MAX_PDF_FIND_MATCHES,
  MAX_PDF_FIND_QUERY_CHARS,
  MAX_PDF_PAGES,
  MAX_PDF_PASSWORD_CHARS,
  MAX_PDF_ZOOM_PERCENT,
  MAX_VIEWER_LINK_CHARS,
  MIN_PDF_ZOOM_PERCENT,
  parseAnyViewerReport,
  parsePdfCommand,
  parsePdfCopyCommand,
  MAX_VIEWER_COPY_CHUNK_BYTES,
  ViewerCopyIntake,
  parsePdfReport,
  parseViewerLink,
  PDF_ZOOM_PRESETS,
  type PdfReport,
  MAX_MEDIA_DIMENSION,
  MAX_VIEWER_LABEL_CHARS,
  parseViewerBoot,
  parseViewerCommand,
  parseViewerReport,
  serializeViewerBoot,
  VIEWER_FORMATS,
  VIEWER_REPORT_BURST,
  VIEWER_REPORT_REFILL_PER_SECOND,
  viewerFormatOf,
  ViewerRateBucket,
  type ViewerReport,
} from '../file-viewer-api';

const REPORT: ViewerReport = { state: 'ready', media: 'video', width: 1920, height: 1080, durationMs: 141_000, playing: false, pictureInPicture: false, fullscreen: false };

describe('viewerFormatOf', () => {
  it.each(['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac'])('opens .%s as media', (extension) => {
    expect(viewerFormatOf(`clip.${extension}`)).toBe('media');
  });

  it('ignores the case of the extension and reads only the last segment of a path', () => {
    expect(viewerFormatOf('Demo.MP4')).toBe('media');
    expect(viewerFormatOf('media/v1.0/talk.WebM')).toBe('media');
    expect(viewerFormatOf('C:\\clips\\take.flac')).toBe('media');
  });

  it('opens nothing else, a dot file and a name with no extension included', () => {
    for (const name of ['notes.txt', 'page.html', '.pdf', 'report.pdf.txt', '.mp4', 'mp4', 'clip.mp4.txt', 'clip.', 'media.mp4/readme', 'toString', 'clip.constructor', 'clip.__proto__']) expect(viewerFormatOf(name), name).toBeUndefined();
  });
});

describe('contentTypeOf', () => {
  it('names each media type from the table, never from the bytes', () => {
    expect(contentTypeOf('a.mp4')).toBe('video/mp4');
    expect(contentTypeOf('a.webm')).toBe('video/webm');
    expect(contentTypeOf('a.mov')).toBe('video/quicktime');
    expect(contentTypeOf('a.mp3')).toBe('audio/mpeg');
    expect(contentTypeOf('a.FLAC')).toBe('audio/flac');
    expect(contentTypeOf('a.txt')).toBeUndefined();
  });

  it('has a type for every format in the table', () => {
    for (const [extension, entry] of VIEWER_FORMATS) {
      if (entry.format === 'pdf') expect(entry.contentType, extension).toBe('application/pdf');
      else expect(entry.contentType, extension).toMatch(/^(video|audio)\/[a-z0-9.+-]+$/);
    }
  });

  it('opens a PDF in the pdf viewer, served as application/pdf', () => {
    expect(viewerFormatOf('lease-agreement.pdf')).toBe('pdf');
    expect(viewerFormatOf('C:\\docs\\Lease.PDF')).toBe('pdf');
    expect(contentTypeOf('a.pdf')).toBe('application/pdf');
  });
});

describe('parseViewerReport', () => {
  it('takes a report with exactly its keys', () => {
    expect(parseViewerReport(REPORT)).toEqual(REPORT);
    expect(parseViewerReport({ ...REPORT, state: 'loading', media: 'unknown', width: 0, height: 0, durationMs: 0 })).toEqual({ ...REPORT, state: 'loading', media: 'unknown', width: 0, height: 0, durationMs: 0 });
  });

  it('returns a copy, never the object it was given', () => {
    const raw = { ...REPORT };
    expect(parseViewerReport(raw)).not.toBe(raw);
  });

  it.each<[string, unknown]>([
    ['an extra key', { ...REPORT, path: 'C:\\secret' }],
    ['a missing key', (({ fullscreen: _fullscreen, ...rest }) => rest)(REPORT)],
    ['another state', { ...REPORT, state: 'done' }],
    ['another media', { ...REPORT, media: 'image' }],
    ['a fractional width', { ...REPORT, width: 1.5 }],
    ['a negative height', { ...REPORT, height: -1 }],
    ['a width past the bound', { ...REPORT, width: MAX_MEDIA_DIMENSION + 1 }],
    ['an infinite duration', { ...REPORT, durationMs: Number.POSITIVE_INFINITY }],
    ['NaN', { ...REPORT, durationMs: Number.NaN }],
    ['a string number', { ...REPORT, width: '1920' }],
    ['a truthy flag', { ...REPORT, playing: 1 }],
    ['an array', [REPORT]],
    ['null', null],
    ['a string', 'ready'],
  ])('refuses %s', (_name, raw) => {
    expect(parseViewerReport(raw)).toBeUndefined();
  });

  it('reads own data keys only, never a getter or the prototype', () => {
    const inherited = Object.create(REPORT) as object;
    expect(parseViewerReport(inherited)).toBeUndefined();
    let reads = 0;
    const getter = { ...REPORT };
    Object.defineProperty(getter, 'width', { enumerable: true, get: () => ++reads });
    expect(parseViewerReport(getter)).toBeUndefined();
    expect(reads).toBe(0);
  });
});

describe('parseViewerCommand', () => {
  it('takes pause, reload and exit-fullscreen with only their kind, each a media page\'s', () => {
    expect(parseViewerCommand({ kind: 'pause' })).toEqual({ kind: 'pause' });
    expect(parseViewerCommand({ kind: 'reload' })).toEqual({ kind: 'reload' });
    expect(parseViewerCommand({ kind: 'exit-fullscreen' })).toEqual({ kind: 'exit-fullscreen' });
    expect(commandFormat({ kind: 'exit-fullscreen' })).toBe('media');
  });

  it.each<unknown>([{ kind: 'play' }, { kind: 'pause', at: 1 }, { kind: 'exit-fullscreen', element: 'video' }, {}, null, 'pause', [{ kind: 'pause' }]])('refuses %j', (raw) => {
    expect(parseViewerCommand(raw)).toBeUndefined();
  });
});

describe('the boot JSON', () => {
  const boot = { format: 'media' as const, fileName: 'demo-walkthrough.mp4', labels: { video: 'Video: demo-walkthrough.mp4', audio: 'Audio: demo-walkthrough.mp4' } };

  it('round-trips through the page text with no character that ends a script element', () => {
    const named = { ...boot, fileName: '</script><b>&\u2028x.mp4' };
    const text = serializeViewerBoot(named);
    expect(text).not.toMatch(/[<>&\u2028\u2029]/);
    expect(parseViewerBoot(JSON.parse(text))).toEqual(named);
  });

  it.each<[string, unknown]>([
    ['another format', { ...boot, format: 'pdf' }],
    ['an extra key', { ...boot, path: 'x' }],
    ['an extra label', { ...boot, labels: { ...boot.labels, pdf: 'x' } }],
    ['a label past the bound', { ...boot, labels: { ...boot.labels, video: 'x'.repeat(MAX_VIEWER_LABEL_CHARS + 1) } }],
    ['a name that is no string', { ...boot, fileName: 3 }],
  ])('refuses %s', (_name, raw) => {
    expect(parseViewerBoot(raw)).toBeUndefined();
  });
});

describe('ViewerRateBucket', () => {
  it('lets a burst through, refuses past it, and refills with time', () => {
    const bucket = new ViewerRateBucket(0);
    for (let at = 0; at < VIEWER_REPORT_BURST; at++) expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(false);
    expect(bucket.take(1000 / VIEWER_REPORT_REFILL_PER_SECOND)).toBe(true);
    expect(bucket.take(1000 / VIEWER_REPORT_REFILL_PER_SECOND)).toBe(false);
  });

  it('never holds more than its burst, and a clock that goes back adds nothing', () => {
    const bucket = new ViewerRateBucket(0);
    for (let at = 0; at < VIEWER_REPORT_BURST; at++) expect(bucket.take(60_000)).toBe(true);
    expect(bucket.take(60_000)).toBe(false);
    expect(bucket.take(0)).toBe(false);
  });
});

const PDF: PdfReport = { format: 'pdf', state: 'ready', page: 4, pages: 120, zoom: 'percent', percent: 125, rotation: 90, loadedPercent: 100, find: { current: 3, total: 17 }, form: 'filled' };
const SENTINEL = 'SENTINEL-7f3a';

describe('parsePdfReport', () => {
  it('takes a report with exactly its keys, as a new object', () => {
    expect(parsePdfReport(PDF)).toEqual(PDF);
    expect(parsePdfReport(PDF)).not.toBe(PDF);
    expect(parsePdfReport(PDF)!.find).not.toBe(PDF.find);
    const opening: PdfReport = { format: 'pdf', state: 'loading', page: 0, pages: 0, zoom: 'fit-width', percent: 0, rotation: 0, loadedPercent: 38, find: null, form: 'none' };
    expect(parsePdfReport(opening)).toEqual(opening);
    for (const state of ['password', 'wrong-password', 'damaged'] as const) expect(parsePdfReport({ ...opening, state })?.state).toBe(state);
  });

  it('takes each bound and refuses one past it', () => {
    const at = (fields: Partial<PdfReport>): PdfReport | undefined => parsePdfReport({ ...PDF, ...fields });
    expect(at({ page: 1 })).toBeDefined();
    expect(at({ page: 120 })).toBeDefined();
    expect(at({ page: 121 })).toBeUndefined();
    expect(at({ page: 0 })).toBeUndefined();
    expect(at({ page: MAX_PDF_PAGES, pages: MAX_PDF_PAGES })).toBeDefined();
    expect(at({ page: 1, pages: MAX_PDF_PAGES + 1 })).toBeUndefined();
    expect(at({ percent: MIN_PDF_ZOOM_PERCENT })).toBeDefined();
    expect(at({ percent: MIN_PDF_ZOOM_PERCENT - 1 })).toBeUndefined();
    expect(at({ percent: MAX_PDF_ZOOM_PERCENT })).toBeDefined();
    expect(at({ percent: MAX_PDF_ZOOM_PERCENT + 1 })).toBeUndefined();
    expect(at({ loadedPercent: 0 })).toBeDefined();
    expect(at({ loadedPercent: 101 })).toBeUndefined();
    expect(at({ find: { current: 17, total: 17 } })).toBeDefined();
    expect(at({ find: { current: 18, total: 17 } })).toBeUndefined();
    expect(at({ find: { current: 0, total: MAX_PDF_FIND_MATCHES } })).toBeDefined();
    expect(at({ find: { current: 0, total: MAX_PDF_FIND_MATCHES + 1 } })).toBeUndefined();
    for (const rotation of [0, 90, 180, 270]) expect(at({ rotation: rotation as PdfReport['rotation'] })).toBeDefined();
  });

  it.each<[string, unknown]>([
    ['an extra key', { ...PDF, text: SENTINEL }],
    ['a missing key', (({ find: _find, ...rest }) => rest)(PDF)],
    ['another format', { ...PDF, format: 'media' }],
    ['text as the state', { ...PDF, state: SENTINEL }],
    ['text as the zoom', { ...PDF, zoom: SENTINEL }],
    ['a rotation of 45', { ...PDF, rotation: 45 }],
    ['a rotation of -90', { ...PDF, rotation: -90 }],
    ['a fractional page', { ...PDF, page: 1.5 }],
    ['a string page', { ...PDF, page: '4' }],
    ['find with an extra key', { ...PDF, find: { current: 1, total: 2, query: SENTINEL } }],
    ['find as a number', { ...PDF, find: 3 }],
    ['text as the form', { ...PDF, form: SENTINEL }],
    ['a boolean form', { ...PDF, form: true }],
    ['a media report', { state: 'ready', media: 'video', width: 1, height: 1, durationMs: 1, playing: false, pictureInPicture: false, fullscreen: false }],
    ['text as the print permission', { ...PDF, printPermission: SENTINEL }],
    ['an undefined print permission', { ...PDF, printPermission: undefined }],
    ['print pages past their total', { ...PDF, printPages: { done: 3, total: 2 } }],
    ['print pages past the page bound', { ...PDF, printPages: { done: 0, total: MAX_PDF_PAGES + 1 } }],
    ['print pages with an extra key', { ...PDF, printPages: { done: 1, total: 2, name: SENTINEL } }],
    ['fractional print pages', { ...PDF, printPages: { done: 0.5, total: 2 } }],
  ])('refuses %s', (_name, raw) => {
    expect(parsePdfReport(raw)).toBeUndefined();
  });

  it('takes the print permission and the print copy\'s pages when present, and leaves them out when absent', () => {
    for (const printPermission of ['allowed', 'low-quality', 'forbidden'] as const) expect(parsePdfReport({ ...PDF, printPermission })).toEqual({ ...PDF, printPermission });
    const printing = { ...PDF, printPermission: 'allowed' as const, printPages: { done: 7, total: 120 } };
    expect(parsePdfReport(printing)).toEqual(printing);
    expect(parsePdfReport(printing)!.printPages).not.toBe(printing.printPages);
    expect(Object.keys(parsePdfReport(PDF)!)).not.toContain('printPermission');
    expect(Object.keys(parsePdfReport(PDF)!)).not.toContain('printPages');
  });

  it('reads own data keys only', () => {
    let reads = 0;
    const getter = { ...PDF };
    Object.defineProperty(getter, 'page', { enumerable: true, get: () => ++reads });
    expect(parsePdfReport(getter)).toBeUndefined();
    expect(parsePdfReport(Object.create(PDF))).toBeUndefined();
    expect(reads).toBe(0);
  });

  it('parseAnyViewerReport takes either format and nothing else', () => {
    expect(parseAnyViewerReport(PDF)).toEqual(PDF);
    expect(parseAnyViewerReport({ state: 'ready', media: 'audio', width: 0, height: 0, durationMs: 1, playing: false, pictureInPicture: false, fullscreen: false })).toBeDefined();
    expect(parseAnyViewerReport({ ...PDF, extra: 1 })).toBeUndefined();
  });
});

describe('parsePdfCommand', () => {
  it.each<unknown>([
    { kind: 'goto', page: 1 },
    { kind: 'goto', page: MAX_PDF_PAGES },
    { kind: 'zoom', zoom: 'fit-width' },
    { kind: 'zoom', zoom: 'fit-page' },
    { kind: 'zoom', zoom: 'actual' },
    { kind: 'zoom', zoom: 'in' },
    { kind: 'zoom', zoom: 'out' },
    ...PDF_ZOOM_PRESETS.map((percent) => ({ kind: 'zoom-percent', percent })),
    { kind: 'rotate' },
    { kind: 'find', query: 'deposit', direction: 'next', caseSensitive: false, entireWord: false },
    { kind: 'find', query: '', direction: 'prev', caseSensitive: true, entireWord: true },
    { kind: 'find', query: 'q'.repeat(MAX_PDF_FIND_QUERY_CHARS), direction: 'next', caseSensitive: false, entireWord: true },
    { kind: 'find-close' },
    { kind: 'password', password: 'p'.repeat(MAX_PDF_PASSWORD_CHARS) },
    { kind: 'password', password: '' },
  ])('takes %j as a copy', (raw) => {
    expect(parsePdfCommand(raw)).toEqual(raw);
    expect(parsePdfCommand(raw)).not.toBe(raw);
    expect(commandFormat(parsePdfCommand(raw)!)).toBe('pdf');
  });

  it.each<[string, unknown]>([
    ['page 0', { kind: 'goto', page: 0 }],
    ['a page past the bound', { kind: 'goto', page: MAX_PDF_PAGES + 1 }],
    ['a fractional page', { kind: 'goto', page: 2.5 }],
    ['another zoom', { kind: 'zoom', zoom: 'percent' }],
    ['a percent that is no preset', { kind: 'zoom-percent', percent: 110 }],
    ['100, which is Actual size', { kind: 'zoom-percent', percent: 100 }],
    ['a rotate with an angle', { kind: 'rotate', angle: 90 }],
    ['a query past the bound', { kind: 'find', query: 'q'.repeat(MAX_PDF_FIND_QUERY_CHARS + 1), direction: 'next', caseSensitive: false, entireWord: false }],
    ['find with no direction', { kind: 'find', query: 'x', caseSensitive: false, entireWord: false }],
    ['find with no flags', { kind: 'find', query: 'x', direction: 'next' }],
    ['find with a flag that is no boolean', { kind: 'find', query: 'x', direction: 'next', caseSensitive: 'yes', entireWord: false }],
    ['find with highlightAll', { kind: 'find', query: 'x', direction: 'next', caseSensitive: false, entireWord: false, highlightAll: true }],
    ['a password past the bound', { kind: 'password', password: 'p'.repeat(MAX_PDF_PASSWORD_CHARS + 1) }],
    ['a password that is no string', { kind: 'password', password: 1234 }],
    ['a password with an extra key', { kind: 'password', password: 'x', tabId: 't1' }],
    ['a password with no password', { kind: 'password' }],
    ['a media command', { kind: 'pause' }],
    ['an unknown kind', { kind: 'print' }],
    ['null', null],
    ['a string', 'rotate'],
  ])('refuses %s', (_name, raw) => {
    expect(parsePdfCommand(raw)).toBeUndefined();
  });

  it('never reads a getter, so a password cannot be computed while parsed', () => {
    let reads = 0;
    const getter = { kind: 'password' };
    Object.defineProperty(getter, 'password', { enumerable: true, get: () => `${++reads}` });
    expect(parsePdfCommand(getter)).toBeUndefined();
    const kindGetter = {};
    Object.defineProperty(kindGetter, 'kind', { enumerable: true, get: () => { reads++; return 'rotate'; } });
    expect(parsePdfCommand(kindGetter)).toBeUndefined();
    expect(reads).toBe(0);
  });

  it('parseViewerCommand takes media and PDF commands, each with its format', () => {
    expect(parseViewerCommand({ kind: 'rotate' })).toEqual({ kind: 'rotate' });
    expect(commandFormat(parseViewerCommand({ kind: 'pause' })!)).toBe('media');
  });
});

describe('parseViewerLink', () => {
  it('takes a string within the bound as it is', () => {
    expect(parseViewerLink('https://example.com/')).toBe('https://example.com/');
    expect(parseViewerLink('x'.repeat(MAX_VIEWER_LINK_CHARS))).toHaveLength(MAX_VIEWER_LINK_CHARS);
  });

  it.each<unknown>(['', 'x'.repeat(MAX_VIEWER_LINK_CHARS + 1), 'a\uD800b', '\uDC00', 3, null, {}, ['x']])('refuses %j', (raw) => {
    expect(parseViewerLink(raw)).toBeUndefined();
  });
});

describe('the PDF boot JSON', () => {
  it('round-trips a name and refuses labels on it', () => {
    const boot = { format: 'pdf' as const, fileName: '</script>lease&.pdf' };
    expect(parseViewerBoot(JSON.parse(serializeViewerBoot(boot)))).toEqual(boot);
    expect(parseViewerBoot({ ...boot, labels: { video: 'x', audio: 'y' } })).toBeUndefined();
    expect(parseViewerBoot({ ...boot, url: 'file:///x' })).toBeUndefined();
  });
});

describe('copy commands', () => {
  const ID = '0b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';

  it('parse only for main to page, never as a shell PDF command', () => {
    expect(parseViewerCommand({ kind: 'copy', requestId: ID })).toEqual({ kind: 'copy', requestId: ID });
    expect(parseViewerCommand({ kind: 'copy-cancel', requestId: ID })).toEqual({ kind: 'copy-cancel', requestId: ID });
    expect(parsePdfCommand({ kind: 'copy', requestId: ID })).toBeUndefined();
    expect(parsePdfCopyCommand({ kind: 'copy', requestId: ID.toUpperCase() })).toBeUndefined();
    expect(parsePdfCopyCommand({ kind: 'copy', requestId: ID, path: 'C:\\x.pdf' })).toBeUndefined();
    expect(commandFormat({ kind: 'copy', requestId: ID })).toBe('pdf');
  });

  it('parse a print request as main issues it, never as a shell PDF command', () => {
    expect(parseViewerCommand({ kind: 'print', requestId: ID })).toEqual({ kind: 'print', requestId: ID });
    expect(parsePdfCommand({ kind: 'print', requestId: ID })).toBeUndefined();
    expect(parsePdfCopyCommand({ kind: 'print' })).toBeUndefined();
    expect(parsePdfCopyCommand({ kind: 'print', requestId: ID, silent: true })).toBeUndefined();
    expect(commandFormat({ kind: 'print', requestId: ID })).toBe('pdf');
  });
});

describe('ViewerCopyIntake', () => {
  const ID = '0b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
  const pdf = (size = 8): Uint8Array => {
    const bytes = new Uint8Array(size);
    bytes.set([37, 80, 68, 70, 45]);
    return bytes;
  };

  it('takes chunks of an issued id in order, one in flight, then its end', () => {
    const intake = new ViewerCopyIntake();
    expect(intake.chunk(ID, 0, pdf())).toBe('not-issued');
    intake.issue(ID, 'copy');
    expect(intake.chunk(ID, 0, pdf())).toBeUndefined();
    expect(intake.chunk(ID, 1, pdf())).toBe('in-flight');
    expect(intake.finish(ID, 1)).toBe('in-flight');
    intake.written(ID);
    expect(intake.chunk(ID, 2, new Uint8Array(1))).toBe('out-of-order');
    expect(intake.chunk(ID, 1, new Uint8Array(MAX_VIEWER_COPY_CHUNK_BYTES))).toBeUndefined();
    intake.written(ID);
    expect(intake.finish(ID, 1)).toBe('bad-count');
    expect(intake.finish(ID, 2)).toBeUndefined();
    expect(intake.has(ID)).toBe(false);
  });

  it('names each broken rule', () => {
    const intake = new ViewerCopyIntake();
    intake.issue(ID, 'copy');
    expect(intake.chunk(ID, 0, new Uint8Array([37, 80, 68, 70]))).toBe('not-pdf');
    expect(intake.chunk(ID, 0, new Uint8Array(0))).toBe('bad-size');
    expect(intake.chunk(ID, 0, pdf(MAX_VIEWER_COPY_CHUNK_BYTES + 1))).toBe('bad-size');
    expect(intake.chunk(ID, 0, [37, 80, 68, 70, 45])).toBe('not-bytes');
    expect(intake.chunk(ID, '0', pdf())).toBe('out-of-order');
    expect(intake.finish(ID, 0)).toBe('bad-count');
    expect(() => intake.issue('not-a-uuid', 'print')).toThrow();
  });

  it('keeps what each issued request is for, and the same rules for a print request', () => {
    const PRINT = '1b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
    const intake = new ViewerCopyIntake();
    intake.issue(ID, 'copy');
    intake.issue(PRINT, 'print');
    expect([intake.purpose(ID), intake.purpose(PRINT), intake.purpose('2b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f'), intake.purpose(7)]).toEqual(['copy', 'print', undefined, undefined]);
    expect(intake.chunk(PRINT, 0, new Uint8Array([37, 80, 83, 45, 49]))).toBe('not-pdf');
    expect(intake.chunk(PRINT, 0, pdf())).toBeUndefined();
    intake.written(PRINT);
    expect(intake.finish(PRINT, 1)).toBeUndefined();
    expect(intake.purpose(PRINT)).toBeUndefined();
    expect(intake.purpose(ID)).toBe('copy');
  });
});
