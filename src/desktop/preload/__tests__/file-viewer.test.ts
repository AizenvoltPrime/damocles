import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  exposed: [] as Array<[string, unknown]>,
  sent: [] as Array<[string, unknown]>,
  listeners: new Map<string, (...args: unknown[]) => void>(),
  invoked: [] as unknown[][],
  invoke: (..._args: unknown[]): Promise<unknown> => Promise.resolve({ ok: true }),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, value: unknown) => H.exposed.push([key, value]) },
  ipcRenderer: {
    send: (channel: string, value: unknown) => H.sent.push([channel, value]),
    on: (channel: string, listener: (...args: unknown[]) => void) => H.listeners.set(channel, listener),
    invoke: (...args: unknown[]) => {
      H.invoked.push(args);
      return H.invoke(...args);
    },
  },
}));

import { MAX_PDF_PASSWORD_CHARS, MAX_VIEWER_COPY_CHUNK_BYTES, MAX_VIEWER_LINK_CHARS, VIEWER_COMMAND_CHANNEL, VIEWER_COPY_CHUNK_CHANNEL, VIEWER_COPY_END_CHANNEL, VIEWER_COPY_FAILED_CHANNEL, VIEWER_LINK_CHANNEL, VIEWER_REPORT_BURST, VIEWER_REPORT_CHANNEL, VIEWER_REPORT_REFILL_PER_SECOND, type DamoclesViewerApi, type PdfReport, type ViewerReport } from '../../../shared/file-viewer-api';

const REPORT: ViewerReport = { state: 'ready', media: 'audio', width: 0, height: 0, durationMs: 192_000, playing: true, pictureInPicture: false, fullscreen: false };
const PDF_REPORT: PdfReport = { format: 'pdf', state: 'ready', page: 4, pages: 120, zoom: 'fit-width', percent: 125, rotation: 90, loadedPercent: 100, find: { current: 3, total: 17 }, form: 'edited' };
const REQUEST = '0b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
const pdfBytes = (size = 64): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set([...'%PDF-'].map((char) => char.charCodeAt(0)));
  return bytes;
};
const SENTINEL = 'SENTINEL-7f3a';

describe('the file viewer preload', () => {
  let api: DamoclesViewerApi;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
    vi.resetModules();
    H.exposed.length = 0;
    H.sent.length = 0;
    H.listeners.clear();
    H.invoked.length = 0;
    H.invoke = () => Promise.resolve({ ok: true });
    await import('../file-viewer');
    api = H.exposed[0]![1] as DamoclesViewerApi;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes only a frozen damoclesViewer with its six calls, each frozen', () => {
    const calls = ['copyChunk', 'copyEnd', 'copyFailed', 'onCommand', 'openLink', 'report'] as const;
    expect(H.exposed.map(([key]) => key)).toEqual(['damoclesViewer']);
    expect(Object.getOwnPropertyNames(api).sort()).toEqual([...calls]);
    expect(Object.isFrozen(api)).toBe(true);
    for (const key of calls) expect(Object.isFrozen(api[key]), key).toBe(true);
  });

  describe('a copy', () => {
    const issue = (kind: 'copy' | 'print' | 'copy-cancel' = 'copy'): void => H.listeners.get(VIEWER_COMMAND_CHANNEL)!({ sender: {} }, { kind, requestId: REQUEST });

    it('tracks a print request main issued with the same rules, and takes its failures', async () => {
      const listener = vi.fn();
      api.onCommand(listener);
      issue('print');
      expect(listener.mock.calls).toEqual([[{ kind: 'print', requestId: REQUEST }]]);
      await expect(api.copyChunk(REQUEST, 0, new TextEncoder().encode('%!PS-Adobe-3.0'))).rejects.toThrow(TypeError);
      issue('print');
      await api.copyChunk(REQUEST, 0, pdfBytes());
      await api.copyEnd(REQUEST, 1);
      expect(H.invoked.map(([channel, ...rest]) => [channel, rest[0], rest[1]])).toEqual([[VIEWER_COPY_CHUNK_CHANNEL, REQUEST, 0], [VIEWER_COPY_END_CHANNEL, REQUEST, 1]]);
      issue('print');
      api.copyFailed(REQUEST, 'missing-glyph');
      expect(H.sent).toEqual([[VIEWER_COPY_FAILED_CHANNEL, REQUEST]]);
      issue('print');
      issue('copy-cancel');
      expect(() => api.copyFailed(REQUEST, 'print-forbidden')).toThrow(TypeError);
    });

    it('hands the copy command to the page and sends its chunks in order, then its end, each through invoke', async () => {
      const listener = vi.fn();
      api.onCommand(listener);
      issue();
      expect(listener.mock.calls).toEqual([[{ kind: 'copy', requestId: REQUEST }]]);
      const first = pdfBytes();
      await api.copyChunk(REQUEST, 0, first);
      await api.copyChunk(REQUEST, 1, new Uint8Array(MAX_VIEWER_COPY_CHUNK_BYTES));
      await api.copyEnd(REQUEST, 2);
      expect(H.invoked.map(([channel, ...rest]) => [channel, rest[0], rest[1]])).toEqual([[VIEWER_COPY_CHUNK_CHANNEL, REQUEST, 0], [VIEWER_COPY_CHUNK_CHANNEL, REQUEST, 1], [VIEWER_COPY_END_CHANNEL, REQUEST, 2]]);
      expect(H.invoked[0]![3]).toBe(first);
    });

    it.each<[string, () => Promise<void>]>([
      ['a first chunk not starting %PDF-', () => api.copyChunk(REQUEST, 0, new Uint8Array(64))],
      ['an index out of order', () => api.copyChunk(REQUEST, 1, pdfBytes())],
      ['an empty chunk', () => api.copyChunk(REQUEST, 0, new Uint8Array(0))],
      ['a chunk past the bound', () => api.copyChunk(REQUEST, 0, pdfBytes(MAX_VIEWER_COPY_CHUNK_BYTES + 1))],
      ['a chunk that is no bytes', () => api.copyChunk(REQUEST, 0, [37, 80, 68, 70, 45] as unknown as Uint8Array)],
      ['an end with no chunk', () => api.copyEnd(REQUEST, 0)],
    ])('refuses %s, sends nothing and ends the request', async (_name, call) => {
      issue();
      await expect(call()).rejects.toThrow(TypeError);
      await expect(api.copyChunk(REQUEST, 0, pdfBytes())).rejects.toThrow(TypeError);
      expect(H.invoked).toEqual([]);
    });

    it('refuses a chunk for an id main never issued, leaving the pending one alone', async () => {
      issue();
      await expect(api.copyChunk('1b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f', 0, pdfBytes())).rejects.toThrow(TypeError);
      expect(H.invoked).toEqual([]);
      await api.copyChunk(REQUEST, 0, pdfBytes());
      expect(H.invoked).toHaveLength(1);
    });

    it('refuses a chunk while the last one is unwritten, so one chunk is in flight', async () => {
      issue();
      let written!: () => void;
      H.invoke = () => new Promise((resolve) => { written = () => resolve({ ok: true }); });
      const first = api.copyChunk(REQUEST, 0, pdfBytes());
      await expect(api.copyChunk(REQUEST, 1, pdfBytes())).rejects.toThrow(TypeError);
      written();
      await first;
      expect(H.invoked).toHaveLength(1);
    });

    it('ends the request when main refuses a chunk, and after a cancel', async () => {
      issue();
      H.invoke = () => Promise.resolve({ ok: false, error: 'refused' });
      await expect(api.copyChunk(REQUEST, 0, pdfBytes())).rejects.toThrow(/^The copy was refused$/);
      H.invoke = () => Promise.resolve({ ok: true });
      await expect(api.copyChunk(REQUEST, 0, pdfBytes())).rejects.toThrow(TypeError);
      issue();
      issue('copy-cancel');
      await expect(api.copyChunk(REQUEST, 0, pdfBytes())).rejects.toThrow(TypeError);
      expect(H.invoked).toHaveLength(1);
    });

    it('rejects the end when main answers that the copy ended or was refused', async () => {
      for (const [error, message] of [['ended', /^The copy ended$/], ['refused', /^The copy was refused$/]] as const) {
        issue();
        await api.copyChunk(REQUEST, 0, pdfBytes());
        H.invoke = () => Promise.resolve({ ok: false, error });
        await expect(api.copyEnd(REQUEST, 1)).rejects.toThrow(message);
        H.invoke = () => Promise.resolve({ ok: true });
      }
    });

    it('sends the report its bucket held back before the end, so main reads the form the copy holds', async () => {
      issue();
      await api.copyChunk(REQUEST, 0, pdfBytes());
      for (let at = 0; at < VIEWER_REPORT_BURST; at++) api.report({ ...PDF_REPORT, form: 'filled' });
      api.report(PDF_REPORT);
      expect(H.sent).toHaveLength(VIEWER_REPORT_BURST);
      let sentAtEnd = -1;
      H.invoke = (channel) => {
        if (channel === VIEWER_COPY_END_CHANNEL) sentAtEnd = H.sent.length;
        return Promise.resolve({ ok: true });
      };
      await api.copyEnd(REQUEST, 1);
      expect(sentAtEnd).toBe(VIEWER_REPORT_BURST + 1);
      expect(H.sent.at(-1)).toEqual([VIEWER_REPORT_CHANNEL, PDF_REPORT]);
      vi.advanceTimersByTime(1000);
      expect(H.sent).toHaveLength(VIEWER_REPORT_BURST + 1);
    });

    it('sends a failure only for a pending id and a known reason', () => {
      expect(() => api.copyFailed(REQUEST, 'save-failed')).toThrow(TypeError);
      issue();
      expect(() => api.copyFailed(REQUEST, SENTINEL as never)).toThrow(TypeError);
      api.copyFailed(REQUEST, 'save-failed');
      expect(H.sent).toEqual([[VIEWER_COPY_FAILED_CHANNEL, REQUEST]]);
      expect(() => api.copyFailed(REQUEST, 'save-failed')).toThrow(TypeError);
    });
  });

  it('sends a PDF report as parsed, and throws for one with free text', () => {
    api.report(PDF_REPORT);
    expect(H.sent).toEqual([[VIEWER_REPORT_CHANNEL, PDF_REPORT]]);
    expect(() => api.report({ ...PDF_REPORT, state: SENTINEL } as unknown as PdfReport)).toThrow(TypeError);
    expect(() => api.report({ ...PDF_REPORT, password: SENTINEL } as unknown as PdfReport)).toThrow(TypeError);
    expect(JSON.stringify(H.sent)).not.toContain(SENTINEL);
  });

  it('sends a link as its one string on the link channel, returning nothing', () => {
    expect(api.openLink('https://example.com/lease/terms')).toBeUndefined();
    expect(api.openLink('x'.repeat(MAX_VIEWER_LINK_CHARS))).toBeUndefined();
    expect(H.sent).toEqual([[VIEWER_LINK_CHANNEL, 'https://example.com/lease/terms'], [VIEWER_LINK_CHANNEL, 'x'.repeat(MAX_VIEWER_LINK_CHARS)]]);
  });

  it.each<[string, unknown]>([
    ['a number', 3],
    ['an object', { href: 'https://example.com/' }],
    ['null', null],
    ['an array', ['https://example.com/']],
    ['an empty string', ''],
    ['a string past the bound', 'x'.repeat(MAX_VIEWER_LINK_CHARS + 1)],
    ['a lone surrogate', 'mailto:a@example.com?subject=\uD800'],
  ])('throws for a link that is %s and sends nothing', (_name, url) => {
    expect(() => api.openLink(url as string)).toThrow(TypeError);
    expect(H.sent).toEqual([]);
  });

  it('hands a password command to the page unchanged, drops one past the bound, and never sends a password', () => {
    const listener = vi.fn();
    api.onCommand(listener);
    const deliver = H.listeners.get(VIEWER_COMMAND_CHANNEL)!;
    const password = `${SENTINEL}${'p'.repeat(MAX_PDF_PASSWORD_CHARS - SENTINEL.length)}`;
    deliver({ sender: {} }, { kind: 'password', password });
    deliver({ sender: {} }, { kind: 'password', password: `${password}p` });
    expect(listener.mock.calls).toEqual([[{ kind: 'password', password }]]);
    expect(JSON.stringify(H.sent)).not.toContain(SENTINEL);
  });

  it('sends a parsed report, throws for a malformed one before spending the bucket, and holds back the excess past it', () => {
    expect(() => api.report({ ...REPORT, extra: 1 } as unknown as ViewerReport)).toThrow(TypeError);
    for (let at = 0; at <= VIEWER_REPORT_BURST; at++) api.report(REPORT);
    expect(H.sent).toHaveLength(VIEWER_REPORT_BURST);
    expect(H.sent[0]).toEqual([VIEWER_REPORT_CHANNEL, REPORT]);
    expect(H.sent[0]![1]).not.toBe(REPORT);
  });

  it('sends the latest report the bucket held back once a token frees, and only that one', () => {
    for (let at = 0; at < VIEWER_REPORT_BURST; at++) api.report(REPORT);
    api.report({ ...REPORT, playing: false });
    api.report({ ...REPORT, playing: true, pictureInPicture: true });
    expect(H.sent).toHaveLength(VIEWER_REPORT_BURST);
    vi.advanceTimersByTime(1000 / VIEWER_REPORT_REFILL_PER_SECOND);
    expect(H.sent).toHaveLength(VIEWER_REPORT_BURST + 1);
    expect(H.sent.at(-1)).toEqual([VIEWER_REPORT_CHANNEL, { ...REPORT, playing: true, pictureInPicture: true }]);
    vi.advanceTimersByTime(1000);
    expect(H.sent).toHaveLength(VIEWER_REPORT_BURST + 1);
  });

  it('hands every listener only a parsed command', () => {
    const first = vi.fn();
    const second = vi.fn();
    api.onCommand(first);
    api.onCommand(second);
    const deliver = H.listeners.get(VIEWER_COMMAND_CHANNEL)!;
    deliver({ sender: {} }, { kind: 'reload' });
    deliver({ sender: {} }, { kind: 'seek', at: 3 });
    expect(first.mock.calls).toEqual([[{ kind: 'reload' }]]);
    expect(second.mock.calls).toEqual([[{ kind: 'reload' }]]);
    expect(() => api.onCommand('not a function' as never)).toThrow(TypeError);
  });
});
