import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import type { WebContents } from 'electron';
import { MAIN_VIEWER_REPORT_HEADROOM, MAX_VIEWER_COPY_CHUNK_BYTES, MAX_VIEWER_LINK_CHARS, VIEWER_COPY_CHUNK_CHANNEL, VIEWER_COPY_END_CHANNEL, VIEWER_COPY_FAILED_CHANNEL, VIEWER_LINK_CHANNEL, VIEWER_REPORT_BURST, VIEWER_REPORT_CHANNEL, VIEWER_REPORT_REFILL_PER_SECOND, ViewerCopyIntake, type PdfFormState, type PdfReport, type ViewerReport } from '../../../../shared/file-viewer-api';
import { GESTURE_GRANT_MS, GestureGrant } from '../../clipboard-gestures';
import { installViewerBridge, linkQuestion, type ViewerBridgeView } from '../viewer-bridge';
import { createDesktopLocalizationService } from '../../../local-services/localization-service';

const TOKEN = '0123456789abcdef0123456789abcdef';
const ORIGIN = `damocles-viewer://${TOKEN}`;
const REPORT: ViewerReport = { state: 'ready', media: 'video', width: 1080, height: 1920, durationMs: 9_000, playing: true, pictureInPicture: false, fullscreen: true };
const PDF_REPORT: PdfReport = { format: 'pdf', state: 'ready', page: 1, pages: 5, zoom: 'fit-width', percent: 100, rotation: 0, loadedPercent: 100, find: null, form: 'none' };
const SENTINEL = 'SENTINEL-7f3a';
const REQUEST = '0b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
const OTHER_REQUEST = '1b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
const MAIN_BURST = VIEWER_REPORT_BURST * MAIN_VIEWER_REPORT_HEADROOM;
const MAIN_REFILL = VIEWER_REPORT_REFILL_PER_SECOND * MAIN_VIEWER_REPORT_HEADROOM;
const TAKEN = { ok: true };
const REFUSED = { ok: false, error: 'refused' };

interface Frame { detached: boolean; processId: number; routingId: number; url: string; origin: string }

class FakeContents extends EventEmitter {
  destroyed = false;
  readonly id: number;
  readonly mainFrame: Frame;
  constructor(id: number, origin: string) {
    super();
    this.id = id;
    this.mainFrame = { detached: false, processId: 3, routingId: 1, url: `${origin}/`, origin };
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

const pdfView = (origin = ORIGIN): ViewerBridgeView => ({ origin, format: 'pdf', fileName: 'lease-agreement.pdf', grant: new GestureGrant<true>(), copies: new ViewerCopyIntake() });

let contents: FakeContents;
let views: Map<FakeContents, ViewerBridgeView>;
let view: ViewerBridgeView;
let listeners: Map<string, (event: unknown, ...args: unknown[]) => void>;
let handlers: Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>;
let reports: Array<[ViewerBridgeView, ViewerReport | PdfReport]>;
let forms: Array<[PdfFormState, string | undefined]>;
let written: Array<[string, Uint8Array, string]>;
let write: () => Promise<void>;
let putInPlace: () => Promise<void>;
let ended: Array<[string, string]>;
let stopped: Array<[string, string, string]>;
let questions: Array<[ViewerBridgeView, string]>;
let answer: (href: string) => Promise<boolean>;
let opened: Array<['web' | 'mail', string]>;
let logs: string[];
let clock: number;

beforeEach(() => {
  contents = new FakeContents(7, ORIGIN);
  view = pdfView();
  views = new Map([[contents, view]]);
  listeners = new Map();
  handlers = new Map();
  reports = [];
  forms = [];
  written = [];
  write = async () => undefined;
  putInPlace = async () => undefined;
  ended = [];
  stopped = [];
  questions = [];
  answer = async () => true;
  opened = [];
  logs = [];
  clock = 0;
  installViewerBridge({
    ipcMain: {
      on: (channel: string, handler: (event: unknown, ...args: unknown[]) => void) => listeners.set(channel, handler),
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
    } as never,
    viewOf: (sender: WebContents) => views.get(sender as unknown as FakeContents),
    report: (from, report) => reports.push([from, report]),
    reportForm: (_from, form, printPermission) => forms.push([form, printPermission]),
    copyChunk: async (_from, requestId, bytes, purpose) => {
      await write();
      written.push([requestId, bytes, purpose]);
    },
    copyEnd: async (_from, requestId, purpose) => {
      await putInPlace();
      ended.push([requestId, purpose]);
    },
    copyStopped: (_from, requestId, why, purpose) => stopped.push([requestId, why, purpose]),
    confirmLink: (from, href) => {
      questions.push([from, href]);
      return answer(href);
    },
    openExternal: async (href) => {
      opened.push(['web', href]);
      return true;
    },
    openMail: async (href) => {
      opened.push(['mail', href]);
      return true;
    },
    log: (line) => logs.push(line),
    now: () => clock,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

const call = (channel: string, raw: unknown, frame: Partial<Frame> | null = {}, from: FakeContents = contents): void =>
  listeners.get(channel)!({ sender: from, senderFrame: frame === null ? null : { ...from.mainFrame, ...frame } }, raw);
const send = (raw: unknown, frame: Partial<Frame> | null = {}): void => call(VIEWER_REPORT_CHANNEL, raw, frame);
const link = (raw: unknown, from: FakeContents = contents, frame: Partial<Frame> | null = {}): void => call(VIEWER_LINK_CHANNEL, raw, frame, from);
// lets the question's answer and the open run
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
};

describe('reports', () => {
  beforeEach(() => {
    view = { ...pdfView(), format: 'media' };
    views.set(contents, view);
  });

  it('passes a parsed report from the view\'s main frame to its view', () => {
    send(REPORT);
    expect(reports).toEqual([[view, REPORT]]);
    expect(reports[0]![1]).not.toBe(REPORT);
  });

  it('refuses a subframe, another origin, a gone frame, a destroyed view and a report of another format, logging once without the token', () => {
    send(REPORT, { routingId: 2 });
    send(REPORT, { origin: 'damocles-viewer://ffffffffffffffffffffffffffffffff' });
    send(REPORT, null);
    send(PDF_REPORT);
    contents.destroyed = true;
    send(REPORT);
    expect(reports).toEqual([]);
    expect(logs).toEqual(['[file-viewer] refused a report from webContents 7: not its main frame; this view\'s further refusals of one are not logged']);
  });

  it('drops a malformed report and a flood past main\'s bucket, which has twice the preload\'s burst and refill', () => {
    send({ ...REPORT, width: -1 });
    for (let at = 0; at <= MAIN_BURST; at++) send(REPORT);
    expect(reports).toHaveLength(MAIN_BURST);
    clock += 1000;
    for (let at = 0; at <= MAIN_REFILL; at++) send(REPORT);
    expect(reports).toHaveLength(MAIN_BURST + MAIN_REFILL);
  });

  it('takes every report the preload\'s bucket let through even when IPC delay bunches them', () => {
    // the preload spends its burst, then sends one a token for a second; main gets that second's reports all at once
    for (let at = 0; at < VIEWER_REPORT_BURST + VIEWER_REPORT_REFILL_PER_SECOND; at++) send(REPORT);
    clock += 1000;
    for (let at = 0; at < VIEWER_REPORT_REFILL_PER_SECOND; at++) send(REPORT);
    expect(reports).toHaveLength(VIEWER_REPORT_BURST + 2 * VIEWER_REPORT_REFILL_PER_SECOND);
    expect(logs).toEqual([]);
  });

  it('takes a PDF report from a PDF view only', () => {
    views.set(contents, pdfView());
    send(PDF_REPORT);
    send(REPORT);
    expect(reports.map(([, report]) => report)).toEqual([PDF_REPORT]);
  });
});

describe('the link confirmation', () => {
  it('asks with the file\'s name and the whole address, Open as its one action and Cancel focused first, in English and Greek', () => {
    const href = 'https://example.com/lease/terms?ref=2026-12&section=4';
    const en = createDesktopLocalizationService(process.cwd(), 'en', () => undefined);
    const el = createDesktopLocalizationService(process.cwd(), 'el', () => undefined);
    const question = linkQuestion((message, ...args) => en.t(message, ...args), 'lease-agreement.pdf', href);
    expect(question).toEqual({ severity: 'info', message: 'Open this address from lease-agreement.pdf?', address: href, actions: ['Open'], cancelLabel: 'Cancel' });
    expect(question).not.toHaveProperty('defaultAction');
    expect(linkQuestion((message, ...args) => el.t(message, ...args), 'lease-agreement.pdf', href)).toMatchObject({ message: 'Άνοιγμα αυτής της διεύθυνσης από το lease-agreement.pdf;', actions: ['Άνοιγμα'], cancelLabel: 'Άκυρο' });
  });
});

describe('openLink', () => {
  const WEB = `https://sentinel-host.example/${SENTINEL}-path?q=${SENTINEL}-q`;

  it('asks nothing and opens nothing with no click or key main saw, logging the scheme alone', async () => {
    link(WEB);
    await settle();
    expect(questions).toEqual([]);
    expect(opened).toEqual([]);
    expect(logs).toEqual(['[file-viewer] refused a link from webContents 7: a https: link with no click or key main saw in the view; this view\'s further refusals of one are not logged']);
    expect(logs.join('\n')).not.toContain('sentinel-host');
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  it('asks once with the file\'s name and the address as it will open, and opens exactly that on Open', async () => {
    view.grant.grant(true);
    link('HTTPS://EXAMPLE.com/a b?q=ü#f');
    await settle();
    expect(questions).toEqual([[view, 'https://example.com/a%20b?q=%C3%BC#f']]);
    expect(opened).toEqual([['web', 'https://example.com/a%20b?q=%C3%BC#f']]);
    expect(questions[0]![0].fileName).toBe('lease-agreement.pdf');
  });

  it('opens nothing on Cancel or Escape', async () => {
    answer = async () => false;
    view.grant.grant(true);
    link('https://example.com/lease/terms?ref=2026-12&section=4');
    await settle();
    expect(questions.map(([, href]) => href)).toEqual(['https://example.com/lease/terms?ref=2026-12&section=4']);
    expect(opened).toEqual([]);
  });

  it('shows an IDN host as punycode, and every web address it shows in ASCII', async () => {
    for (const url of ['https://bücher.example/', 'http://example.com/\u202Eevil', 'https://example.com/?q=Ελληνικά']) {
      view.grant.grant(true);
      link(url);
      await settle();
    }
    expect(questions.map(([, href]) => href)).toEqual(['https://xn--bcher-kva.example/', 'http://example.com/%E2%80%AEevil', 'https://example.com/?q=%CE%95%CE%BB%CE%BB%CE%B7%CE%BD%CE%B9%CE%BA%CE%AC']);
    for (const [, href] of questions) expect(href).toMatch(/^[\x21-\x7e]+$/);
  });

  it('spends one grant on one link, so a second call is refused', async () => {
    view.grant.grant(true);
    link('https://example.com/one');
    link('https://example.com/two');
    await settle();
    expect(questions.map(([, href]) => href)).toEqual(['https://example.com/one']);
  });

  it('spends the grant on a call it refuses for its scheme', async () => {
    view.grant.grant(true);
    link('file:///C:/x');
    link('https://example.com/');
    await settle();
    expect(questions).toEqual([]);
  });

  it('takes a grant until its deadline and none at it', async () => {
    vi.useFakeTimers();
    view.grant.grant(true);
    vi.advanceTimersByTime(GESTURE_GRANT_MS - 50);
    link('https://example.com/before');
    view.grant.grant(true);
    vi.advanceTimersByTime(GESTURE_GRANT_MS + 50);
    link('https://example.com/after');
    await settle();
    expect(questions.map(([, href]) => href)).toEqual(['https://example.com/before']);
  });

  it('takes no grant of another view, and keeps that view\'s grant', async () => {
    const other = new FakeContents(8, 'damocles-viewer://ffffffffffffffffffffffffffffffff');
    const otherView = pdfView('damocles-viewer://ffffffffffffffffffffffffffffffff');
    views.set(other, otherView);
    view.grant.grant(true);
    link('https://example.com/from-b', other);
    await settle();
    expect(questions).toEqual([]);
    link('https://example.com/from-a');
    await settle();
    expect(questions).toEqual([[view, 'https://example.com/from-a']]);
  });

  it.each<[string, Partial<Frame> | null, () => void]>([
    ['a subframe', { routingId: 2 }, () => undefined],
    ['another origin', { origin: 'damocles-viewer://ffffffffffffffffffffffffffffffff', url: 'damocles-viewer://ffffffffffffffffffffffffffffffff/' }, () => undefined],
    ['a gone frame', null, () => undefined],
    ['a detached frame', { detached: true }, () => undefined],
    ['a destroyed view', {}, () => { contents.destroyed = true; }],
    ['a webContents that is no viewer', {}, () => { views.delete(contents); }],
  ])('refuses a link from %s, with no question and no token in the log', async (_name, frame, arrange) => {
    view.grant.grant(true);
    arrange();
    link(WEB, contents, frame);
    await settle();
    expect(questions).toEqual([]);
    expect(opened).toEqual([]);
    expect(logs.join('\n')).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain(SENTINEL);
  });

  it('refuses a link from a media view', async () => {
    views.set(contents, { ...view, format: 'media' });
    view.grant.grant(true);
    link('https://example.com/');
    await settle();
    expect(questions).toEqual([]);
    expect(logs).toEqual(['[file-viewer] refused a link from webContents 7: a media view opens no link; this view\'s further refusals of one are not logged']);
  });

  it.each<[unknown, string]>([
    [`file:///C:/${SENTINEL}/x`, 'file:'],
    ['javascript:void 0', 'javascript:'],
    [`data:text/plain,${SENTINEL}`, 'data:'],
    [`blob:${ORIGIN}/${SENTINEL}`, 'blob:'],
    [`ftp://example.com/${SENTINEL}`, 'ftp:'],
    ['tel:+302100000000', 'tel:'],
    [`damocles-viewer://${TOKEN}/file`, 'damocles-viewer:'],
    ['app://damocles/', 'app:'],
    ['vbscript:x', 'vbscript:'],
    [`/${SENTINEL}`, 'a link with no scheme'],
    [`//example.com/${SENTINEL}`, 'a link with no scheme'],
    ['MailTo:not-an-address', 'mailto:'],
    ['https://', 'https:'],
  ])('refuses %j after a grant, logging only %s', async (url, name) => {
    view.grant.grant(true);
    link(url);
    await settle();
    expect(questions).toEqual([]);
    expect(opened).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(name === 'a link with no scheme' ? name : `a ${name} link`);
    expect(logs.join('\n')).not.toContain(SENTINEL);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  it.each<[string, unknown]>([['a number', 3], ['an object', { href: 'https://example.com/' }], ['null', null], ['an array', ['https://example.com/']], ['an empty string', ''], ['a lone surrogate', 'mailto:a@example.com?subject=\uD800'], ['a string past the bound', `https://example.com/${'x'.repeat(MAX_VIEWER_LINK_CHARS)}`]])('refuses %s with no question', async (_name, raw) => {
    view.grant.grant(true);
    link(raw);
    await settle();
    expect(questions).toEqual([]);
    expect(logs).toEqual(['[file-viewer] refused a link from webContents 7: a link that is no string within its bound; this view\'s further refusals of one are not logged']);
  });

  it('shows the longest address its bound admits whole, and refuses one that would only show cut', async () => {
    const longest = `https://example.com/${'a'.repeat(MAX_VIEWER_LINK_CHARS - 'https://example.com/'.length)}`;
    view.grant.grant(true);
    link(longest);
    await settle();
    expect(questions.map(([, href]) => href)).toEqual([longest]);
    // within the bound as passed, past it once spaces are encoded
    view.grant.grant(true);
    link(`https://example.com/${' '.repeat(MAX_VIEWER_LINK_CHARS - 40)}x`);
    await settle();
    expect(questions).toHaveLength(1);
    expect(logs.at(-1)).toBe('[file-viewer] not opening a https: link from a PDF: it does not parse, or is too long to show whole');
  });

  it('asks a mailto link with only its safe fields, and opens exactly that through openMail', async () => {
    view.grant.grant(true);
    link('mailto:lettings@example.com?attach=C:%5Cx&x-unknown=1&subject=Lease');
    await settle();
    expect(questions.map(([, href]) => href)).toEqual(['mailto:lettings@example.com?subject=Lease']);
    expect(opened).toEqual([['mail', 'mailto:lettings@example.com?subject=Lease']]);
  });

  it('opens no mail on Cancel', async () => {
    answer = async () => false;
    view.grant.grant(true);
    link('mailto:lettings@example.com');
    await settle();
    expect(questions).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it('refuses a second link while the view\'s question is open', async () => {
    let release: (value: boolean) => void = () => undefined;
    answer = () => new Promise((resolve) => { release = resolve; });
    view.grant.grant(true);
    link('https://example.com/first');
    view.grant.grant(true);
    link('https://example.com/second');
    release(true);
    await settle();
    expect(questions.map(([, href]) => href)).toEqual(['https://example.com/first']);
    expect(opened).toEqual([['web', 'https://example.com/first']]);
    view.grant.grant(true);
    link('https://example.com/third');
    await settle();
    expect(questions).toHaveLength(2);
  });

  it('takes the view\'s next link once a question that failed to show settles', async () => {
    answer = () => Promise.reject(new Error('the overlay is gone'));
    view.grant.grant(true);
    link('https://example.com/first');
    await settle();
    expect(opened).toEqual([]);
    answer = async () => true;
    view.grant.grant(true);
    link('https://example.com/second');
    await settle();
    expect(questions.map(([, href]) => href)).toEqual(['https://example.com/first', 'https://example.com/second']);
    expect(opened).toEqual([['web', 'https://example.com/second']]);
  });

  it('logs each view\'s first refused link only', async () => {
    for (let at = 0; at < 50; at++) link('https://example.com/');
    await settle();
    expect(logs).toHaveLength(1);
  });
});

describe('a PDF report past the rate', () => {
  it('still hands main its form, so a dropped edited report never hides the filled fields', () => {
    for (let at = 0; at < MAIN_BURST; at++) send(PDF_REPORT);
    send({ ...PDF_REPORT, form: 'edited' });
    expect(reports).toHaveLength(MAIN_BURST);
    expect(forms).toEqual([['edited', undefined]]);
    send({ ...PDF_REPORT, printPermission: 'forbidden' });
    expect(forms).toEqual([['edited', undefined], ['none', 'forbidden']]);
  });
});

describe('a copy\'s bytes', () => {
  const pdf = (size = 64): Uint8Array => {
    const bytes = new Uint8Array(size);
    bytes.set([...'%PDF-'].map((char) => char.charCodeAt(0)));
    return bytes;
  };
  const invoke = (channel: string, args: unknown[], frame: Partial<Frame> | null = {}, from: FakeContents = contents): Promise<unknown> =>
    handlers.get(channel)!({ sender: from, senderFrame: frame === null ? null : { ...from.mainFrame, ...frame } }, ...args);
  const chunk = (requestId: unknown, index: unknown, bytes: unknown, frame: Partial<Frame> | null = {}): Promise<unknown> => invoke(VIEWER_COPY_CHUNK_CHANNEL, [requestId, index, bytes], frame);
  const end = (requestId: unknown, chunks: unknown): Promise<unknown> => invoke(VIEWER_COPY_END_CHANNEL, [requestId, chunks]);

  beforeEach(() => {
    view.copies.issue(REQUEST, 'copy');
  });

  it('writes chunks in order for the request main issued to the view, then puts the copy in place, answering each taken', async () => {
    await expect(chunk(REQUEST, 0, pdf())).resolves.toEqual(TAKEN);
    await expect(chunk(REQUEST, 1, new Uint8Array(MAX_VIEWER_COPY_CHUNK_BYTES))).resolves.toEqual(TAKEN);
    await expect(end(REQUEST, 2)).resolves.toEqual(TAKEN);
    expect(written.map(([id, bytes, purpose]) => [id, bytes.byteLength, purpose])).toEqual([[REQUEST, 64, 'copy'], [REQUEST, MAX_VIEWER_COPY_CHUNK_BYTES, 'copy']]);
    expect(ended).toEqual([[REQUEST, 'copy']]);
    expect(stopped).toEqual([]);
    expect(view.copies.has(REQUEST)).toBe(false);
  });

  it('refuses an id never issued to this view and ends nothing, not even the pending one', async () => {
    const other = new FakeContents(8, 'damocles-viewer://ffffffffffffffffffffffffffffffff');
    const otherView = pdfView('damocles-viewer://ffffffffffffffffffffffffffffffff');
    otherView.copies.issue(OTHER_REQUEST, 'copy');
    views.set(other, otherView);
    await expect(chunk(OTHER_REQUEST, 0, pdf())).resolves.toEqual(REFUSED);
    await expect(chunk('not-an-id', 0, pdf())).resolves.toEqual(REFUSED);
    expect(written).toEqual([]);
    expect(stopped).toEqual([]);
    expect(otherView.copies.has(OTHER_REQUEST)).toBe(true);
    await chunk(REQUEST, 0, pdf());
    expect(written).toHaveLength(1);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ['an index out of order', () => chunk(REQUEST, 1, pdf()), 'out-of-order'],
    ['a first chunk not starting %PDF-', () => chunk(REQUEST, 0, new Uint8Array(64)), 'not-pdf'],
    ['an empty chunk', () => chunk(REQUEST, 0, new Uint8Array(0)), 'bad-size'],
    ['a chunk past the bound', () => chunk(REQUEST, 0, pdf(MAX_VIEWER_COPY_CHUNK_BYTES + 1)), 'bad-size'],
    ['a chunk that is no bytes', () => chunk(REQUEST, 0, [37, 80, 68, 70, 45]), 'not-bytes'],
    ['an end before any chunk', () => end(REQUEST, 0), 'bad-count'],
  ])('refuses %s, writes nothing and ends the request', async (_name, call, why) => {
    await expect(call()).resolves.toEqual(REFUSED);
    expect(stopped).toEqual([[REQUEST, why, 'copy']]);
    expect(view.copies.has(REQUEST)).toBe(false);
    await expect(chunk(REQUEST, 0, pdf())).resolves.toEqual(REFUSED);
    expect(written).toEqual([]);
    expect(stopped).toHaveLength(1);
  });

  it('refuses an end whose count is not the chunks written, ending the request', async () => {
    await chunk(REQUEST, 0, pdf());
    await expect(end(REQUEST, 2)).resolves.toEqual(REFUSED);
    expect(stopped).toEqual([[REQUEST, 'bad-count', 'copy']]);
    expect(ended).toEqual([]);
  });

  it('refuses a chunk while the last one is being written, so one write is in flight', async () => {
    let finish!: () => void;
    write = () => new Promise<void>((resolve) => { finish = resolve; });
    const first = chunk(REQUEST, 0, pdf());
    await expect(chunk(REQUEST, 1, pdf())).resolves.toEqual(REFUSED);
    expect(stopped).toEqual([[REQUEST, 'in-flight', 'copy']]);
    finish();
    await first;
  });

  it('refuses a subframe, another origin, a gone frame and a media view, writing nothing and ending nothing', async () => {
    await expect(chunk(REQUEST, 0, pdf(), { routingId: 2 })).resolves.toEqual(REFUSED);
    await expect(chunk(REQUEST, 0, pdf(), { origin: 'damocles-viewer://ffffffffffffffffffffffffffffffff' })).resolves.toEqual(REFUSED);
    await expect(chunk(REQUEST, 0, pdf(), null)).resolves.toEqual(REFUSED);
    views.set(contents, { ...view, format: 'media' });
    await expect(chunk(REQUEST, 0, pdf())).resolves.toEqual(REFUSED);
    expect(written).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('ends the request without naming the disk error to the page when a write fails', async () => {
    write = async () => {
      throw new Error(`EACCES C:\\Users\\${SENTINEL}\\x.pdf`);
    };
    await expect(chunk(REQUEST, 0, pdf())).resolves.toEqual({ ok: false, error: 'ended' });
    expect(view.copies.has(REQUEST)).toBe(false);
  });

  it('answers a copy that main could not put in place as ended', async () => {
    await expect(chunk(REQUEST, 0, pdf())).resolves.toEqual(TAKEN);
    putInPlace = async () => {
      throw new Error('EXDEV');
    };
    await expect(end(REQUEST, 1)).resolves.toEqual({ ok: false, error: 'ended' });
  });

  it('takes the page\'s failure only for a pending id, once', () => {
    call(VIEWER_COPY_FAILED_CHANNEL, OTHER_REQUEST);
    expect(stopped).toEqual([]);
    listeners.get(VIEWER_COPY_FAILED_CHANNEL)!({ sender: contents, senderFrame: { ...contents.mainFrame } }, REQUEST, 'save-failed');
    listeners.get(VIEWER_COPY_FAILED_CHANNEL)!({ sender: contents, senderFrame: { ...contents.mainFrame } }, REQUEST, 'save-failed');
    expect(stopped).toEqual([[REQUEST, 'save-failed', 'copy']]);
    expect(view.copies.has(REQUEST)).toBe(false);
  });
});

describe('a print request\'s bytes', () => {
  const pdf = (size = 64): Uint8Array => {
    const bytes = new Uint8Array(size);
    bytes.set([...'%PDF-'].map((char) => char.charCodeAt(0)));
    return bytes;
  };
  const invoke = (channel: string, args: unknown[]): Promise<unknown> => handlers.get(channel)!({ sender: contents, senderFrame: { ...contents.mainFrame } }, ...args);
  const chunk = (requestId: unknown, index: unknown, bytes: unknown): Promise<unknown> => invoke(VIEWER_COPY_CHUNK_CHANNEL, [requestId, index, bytes]);
  const end = (requestId: unknown, chunks: unknown): Promise<unknown> => invoke(VIEWER_COPY_END_CHANNEL, [requestId, chunks]);
  const fail = (requestId: unknown, reason: unknown): void => listeners.get(VIEWER_COPY_FAILED_CHANNEL)!({ sender: contents, senderFrame: { ...contents.mainFrame } }, requestId, reason);

  beforeEach(() => {
    view.copies.issue(REQUEST, 'print');
  });

  it('hands main each chunk and the end as the print request main issued, never as a copy', async () => {
    view.copies.issue(OTHER_REQUEST, 'copy');
    await chunk(REQUEST, 0, pdf());
    await chunk(OTHER_REQUEST, 0, pdf(8));
    await chunk(REQUEST, 1, new Uint8Array(MAX_VIEWER_COPY_CHUNK_BYTES));
    await end(REQUEST, 2);
    expect(written.map(([id, bytes, purpose]) => [id, bytes.byteLength, purpose])).toEqual([[REQUEST, 64, 'print'], [OTHER_REQUEST, 8, 'copy'], [REQUEST, MAX_VIEWER_COPY_CHUNK_BYTES, 'print']]);
    expect(ended).toEqual([[REQUEST, 'print']]);
    expect(view.copies.has(OTHER_REQUEST)).toBe(true);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ['an index out of order', () => chunk(REQUEST, 1, pdf()), 'out-of-order'],
    ['a first chunk not starting %PDF-', () => chunk(REQUEST, 0, new TextEncoder().encode('%!PS-Adobe-3.0')), 'not-pdf'],
    ['a chunk past the bound', () => chunk(REQUEST, 0, pdf(MAX_VIEWER_COPY_CHUNK_BYTES + 1)), 'bad-size'],
    ['an end whose count is not the chunks taken', () => end(REQUEST, 1), 'bad-count'],
  ])('refuses %s and ends the print request as a print', async (_name, call, why) => {
    await expect(call()).resolves.toEqual(REFUSED);
    expect(stopped).toEqual([[REQUEST, why, 'print']]);
    expect(written).toEqual([]);
    expect(view.copies.has(REQUEST)).toBe(false);
  });

  it('takes the page\'s failure of a print with its reason, and a reason it does not know as save-failed', () => {
    fail(REQUEST, 'missing-glyph');
    expect(stopped).toEqual([[REQUEST, 'missing-glyph', 'print']]);
    view.copies.issue(OTHER_REQUEST, 'print');
    fail(OTHER_REQUEST, 'printer-on-fire');
    expect(stopped).toEqual([[REQUEST, 'missing-glyph', 'print'], [OTHER_REQUEST, 'save-failed', 'print']]);
  });
});
