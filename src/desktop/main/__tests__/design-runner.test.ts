import * as vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const windows = vi.hoisted(() => [] as { options: Record<string, unknown>; contents: Record<string, unknown> & { handlers: Map<string, (...args: unknown[]) => void> }; destroyed: boolean; setContentSize: (width: number, height: number) => void }[]);
const registered = vi.hoisted(() => [] as { contents: unknown; origin: string; loadedAlready: boolean }[]);
const nativeImages = vi.hoisted(() => ({ createFromBuffer: vi.fn(), createFromBitmap: vi.fn() }));
vi.mock('electron', () => ({
  nativeImage: nativeImages,
  BrowserWindow: class {
    readonly webContents: Record<string, unknown> & { handlers: Map<string, (...args: unknown[]) => void> };
    private destroyed = false;
    private readonly entry: (typeof windows)[number];
    constructor(options: Record<string, unknown>) {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const entry = { options, contents: undefined as never, destroyed: false, setContentSize: vi.fn() };
      this.entry = entry;
      this.webContents = {
        handlers,
        loaded: false,
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        setWebRTCIPHandlingPolicy: vi.fn(),
        loadURL: vi.fn(async () => {
          this.webContents['loaded'] = true;
          handlers.get('did-navigate')?.({}, 'damocles-design://t/screens/S1.html', 200);
        }),
      };
      entry.contents = this.webContents as never;
      windows.push(entry);
      Object.defineProperty(entry, 'destroyed', { get: () => this.destroyed });
    }
    on(): void {}
    setContentSize(width: number, height: number): void {
      this.entry.setContentSize(width, height);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    destroy(): void {
      this.destroyed = true;
    }
  },
}));
vi.mock('../security', () => ({
  registerLockedContents: (contents: { loaded?: boolean }, origin: string) => registered.push({ contents, origin, loadedAlready: contents.loaded === true }),
}));
vi.mock('../protocol', () => ({ DESIGN_SCHEME: 'damocles-design', ARTIFACT_SCHEME: 'damocles-artifact' }));

import { ARTIFACT_CHECK_PAGE_MS } from '../../../shared/artifact-check';
import { DEFAULT_RENDER_MEDIA, imageSize, MAX_CONSOLE_ERRORS, MAX_EXPORT_HEIGHT, MAX_OVERFLOWING, MAX_PROBE_ELEMENTS, MAX_PROBE_WIDTHS, pngSize } from '../../../shared/design-render';
import { EXPORT_PAGE_FILE } from '../design/design-session';
import { MAX_JOURNEY_OUTLINE_CHARS } from '../../../shared/design-journey';
import { CORE_TO_MAIN } from '../../core-protocol/messages';
import { INVALID } from '../../core-protocol/schema';
import type { JourneyCdp } from '../design/design-journey';
import { DesignRunner, framesOf, MAX_CONCURRENT_RUNS, MAX_PROBE_OUTPUT_CHARS, MAX_QUEUED_RUNS_PER_AUTHORITY, openOffscreenPage, parseOutline, parseProbeOutput, parseSweep, SWEEP_WIDTH_FRAMES, sweepPage, sweepWidths, type RenderRequest, type RunnerPage, type RunnerPageEvents, type ShotOptions } from '../design/design-runner';
import type { JourneyStep } from '../../../shared/types/design';
import { contactsPage, type FakeJourneyPage } from './fake-journey-page';
import contacts from '../../../../e2e/fixtures/design-app/static/contacts.preview-journey.json' with { type: 'json' };

const target = { authority: 'local', designId: 'contacts-1a2b3c4d' };
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  // the signature, then IHDR's length (13) and type, as every PNG starts
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

interface FakePage extends RunnerPage {
  readonly origin: string;
  readonly events: RunnerPageEvents;
  readonly sizes: [number, number][];
  readonly shots: [number, number, number][];
  readonly shotOptions: (ShotOptions | undefined)[];
  readonly fullShots: [number, number][];
  readonly pdfs: ({ width: number; height: number } | undefined)[];
  readonly loads: string[];
  readonly media: Record<string, unknown>[];
  readonly kind: string;
  readonly state: unknown;
  closed: number;
  // the runner's sweep calls, each one call through the design renderer process
  sweeps: number;
  release(): void;
  releaseMedia(): void;
}

/** A JPEG of `width` × `height` as far as its header goes: SOI, an APP0 segment, then SOF0. */
function jpeg(width: number, height: number, padding = 0): Uint8Array {
  const bytes = new Uint8Array(4 + 16 + 19 + padding);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
  bytes.set([0xff, 0xc0, 0, 17, 8], 20);
  new DataView(bytes.buffer).setUint16(25, height);
  new DataView(bytes.buffer).setUint16(27, width);
  return bytes;
}

interface HarnessOptions {
  hold?: boolean;
  // the media emulation, the last step before the load, waits for `releaseMedia`, as a slow renderer start or window does
  holdMedia?: boolean;
  contentHeight?: number;
  scrollWidth?: (width: number) => number;
  timeoutMs?: number;
  cdp?: (width: number) => JourneyCdp;
  outline?: unknown;
  // every stable-frame comparison differs, as a page with an endless animation
  moving?: boolean;
  jpeg?: (width: number, height: number, scale: number, options: ShotOptions) => Uint8Array;
  // the selector box script's answer
  selectorBox?: unknown;
  // the content's height at the window's height, as viewport-sized content (min-height: 100vh, height: 150vh) measures
  contentHeightAt?: (windowHeight: number) => number;
  // the settle script's answer, as a click that replaced the document rejects it
  settle?: () => Promise<unknown>;
  // the accessibility scan's answer
  axe?: () => Promise<unknown>;
  // the frames a swept width's measure reports it waited
  sweepFrames?: (width: number) => number;
  // a swept width's measure that answers only once its promise settles
  sweepMeasure?: (width: number) => Promise<unknown> | undefined;
}

/** Pages whose load waits for `release` when `hold` is set; the content is `contentHeight` tall and `scrollWidth` wide per width. */
function harness(options: HarnessOptions = {}) {
  const pages: FakePage[] = [];
  const evaluated: string[] = [];
  const sheets: string[] = [];
  const logged: string[] = [];
  const runner = new DesignRunner({
    log: (line) => logged.push(line),
    stableMs: 50,
    checkSettleMs: 0,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    openPage: (origin, width, events, kind, state) => {
      let release = (): void => undefined;
      const held = options.hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
      let releaseMedia = (): void => undefined;
      const mediaHeld = options.holdMedia ? new Promise<void>((resolve) => (releaseMedia = resolve)) : Promise.resolve();
      let size: [number, number] = [width, 900];
      let debuggee: JourneyCdp | undefined;
      const page: FakePage = {
        origin,
        events,
        kind,
        state,
        sizes: [],
        shots: [],
        shotOptions: [],
        media: [],
        closed: 0,
        sweeps: 0,
        fullShots: [],
        pdfs: [],
        loads: [],
        release: () => release(),
        releaseMedia: () => releaseMedia(),
        load: (url) => {
          page.loads.push(url);
          return held;
        },
        resize: async (w, h) => {
          size = [w, h];
          page.sizes.push(size);
        },
        insertCss: async (css) => {
          sheets.push(css);
        },
        evaluate: async (code) => {
          evaluated.push(code);
          const scrollWidth = options.scrollWidth?.(size[0]) ?? size[0];
          if (code.startsWith('[')) return [options.contentHeightAt?.(size[1]) ?? options.contentHeight ?? 1500, scrollWidth, size[0]];
          if (code.includes('innerWidth !==')) return options.sweepMeasure?.(size[0]) ?? [scrollWidth, size[0], size[0], options.sweepFrames?.(size[0]) ?? 0];
          if (code.includes('getAnimations')) return options.settle ? options.settle() : true;
          if (code.startsWith('new Promise')) return true;
          if (code.includes('scrollIntoView({ block')) return options.selectorBox ?? [0, 0, size[0], 100, 0];
          if (code.includes('lines.push')) return options.outline ?? `body
  button "Add contact" at ${size[0]}`;
          return JSON.stringify({ h: options.contentHeight ?? 1500, sw: scrollWidth, cw: size[0], els: [['td', null, null, null, 'Contact.name', 0, 10, 100, 20, size[0] >= 640]], over: scrollWidth > size[0] ? [['div', null, 'wide', 'Table', 812]] : [] });
        },
        sweep: (widths, height) => {
          page.sweeps++;
          return sweepPage(page, widths, height);
        },
        screenshot: async (w, h, scale, shot) => {
          page.shots.push([w, h, scale]);
          page.shotOptions.push(shot);
          if (shot?.format === 'jpeg') return options.jpeg?.(w, h, scale, shot) ?? jpeg(Math.round(w * scale), Math.round(h * scale));
          // the stable-frame wait's small frames: a moving page answers a different one each time
          if (scale === 0.25 && options.moving) return png(Math.round(w * scale), Math.round(h * scale) + page.shots.length);
          return png(Math.round(w * scale), Math.round(h * scale));
        },
        fullShot: async (w, h) => {
          page.fullShots.push([w, h]);
          return png(w, h);
        },
        pdf: async (size) => {
          page.pdfs.push(size);
          return new TextEncoder().encode('%PDF-1.4 page');
        },
        axe: () => options.axe?.() ?? Promise.resolve([]),
        cdp: (method, params) => {
          if (method === 'Emulation.setEmulatedMedia') {
            page.media.push(params);
            return mediaHeld.then(() => ({}));
          }
          if (!options.cdp) return Promise.reject(new Error('No debugger in this test'));
          debuggee ??= options.cdp(size[0]);
          return debuggee.send(method, params);
        },
        close: () => {
          page.closed++;
        },
      };
      pages.push(page);
      return page;
    },
  });
  return { runner, pages, evaluated, sheets, logged };
}

const capture = { relPath: 'screens/S1-contacts.html', width: 390, state: null, scale: 2 };
const renderRequest: RenderRequest = { relPath: 'screens/S1-contacts.html', width: 390, state: null, media: DEFAULT_RENDER_MEDIA, format: 'jpeg', maxSide: 1568, quality: 80 };

describe('DesignRunner', () => {
  it('captures the frame W × min(900, content) at the largest scale up to 2 within 1950 px, in a window as tall as the content', async () => {
    const { runner, pages } = harness({ contentHeight: 1500 });
    const shot = await runner.capture(target, capture, new AbortController().signal);
    expect(shot).toMatchObject({ cssWidth: 390, cssHeight: 900, contentHeight: 1500, scale: 2 });
    expect(pages[0]!.sizes.at(-1)).toEqual([390, 1500]);
    const wide = await runner.capture(target, { ...capture, width: 2560 }, new AbortController().signal);
    expect(wide.scale).toBeLessThanOrEqual(1950 / 2560);
    expect(pngSize(wide.png).width).toBeLessThanOrEqual(1950);
    const short = harness({ contentHeight: 300 });
    expect(await short.runner.capture(target, capture, new AbortController().signal)).toMatchObject({ cssHeight: 300, scale: 2 });
    const tall = harness({ contentHeight: 90_000 });
    await tall.runner.capture(target, capture, new AbortController().signal);
    expect(tall.pages[0]!.sizes.at(-1)).toEqual([390, 4000]);
  });

  it('takes a capture too large for one image block again at a smaller scale', async () => {
    const { runner, pages } = harness({ contentHeight: 900, hold: true });
    const shot = runner.capture(target, capture, new AbortController().signal);
    await flush();
    const page = pages[0]!;
    const small = page.screenshot.bind(page);
    page.screenshot = async (w, h, scale) => {
      if (scale < 1.5) return small(w, h, scale);
      page.shots.push([w, h, scale]);
      const big = new Uint8Array(4 * 1024 * 1024);
      big.set(png(Math.round(w * scale), Math.round(h * scale)));
      return big;
    };
    page.release();
    expect((await shot).scale).toBe(1.4);
    expect(page.shots.map(([, , scale]) => scale)).toEqual([2, 1.4]);
  });

  it('gives each run its own view-token origin, serves only while it runs, and closes its window in finally', async () => {
    const { runner, pages } = harness();
    await runner.capture(target, capture, new AbortController().signal);
    await runner.capture(target, capture, new AbortController().signal);
    expect(pages[0]!.origin).not.toBe(pages[1]!.origin);
    expect(pages[0]!.origin).toMatch(/^damocles-design:\/\/[0-9a-f]{32}$/);
    expect(pages.map((page) => page.closed)).toEqual([1, 1]);
    expect(runner.targetOf(pages[0]!.origin.slice('damocles-design://'.length))).toBeUndefined();
    expect(runner.size).toBe(0);
  });

  it('runs at most two at once and queues the rest in order; an abort while queued leaves the queue', async () => {
    const { runner, pages } = harness({ hold: true });
    const runs = [0, 1, 2, 3].map(() => new AbortController());
    const results = runs.map((run) => runner.capture(target, capture, run.signal).then(() => 'done', (err: unknown) => (err as Error).message));
    await flush();
    expect(pages).toHaveLength(MAX_CONCURRENT_RUNS);
    expect(runner.targetOf(pages[0]!.origin.slice('damocles-design://'.length))).toEqual(target);
    runs[2]!.abort(new Error('stopped'));
    pages[0]!.release();
    await flush();
    await flush();
    expect(pages).toHaveLength(3);
    pages[1]!.release();
    pages[2]!.release();
    expect(await Promise.all(results)).toEqual(['done', 'done', 'stopped', 'done']);
  });

  it('ends a running capture on its request\'s abort and closes the window at once', async () => {
    const { runner, pages } = harness({ hold: true });
    const stop = new AbortController();
    const result = runner.capture(target, capture, stop.signal);
    await flush();
    stop.abort(new Error('Stop'));
    await expect(result).rejects.toThrow('Stop');
    expect(pages[0]!.closed).toBe(1);
  });

  it('times a run out', async () => {
    const { runner, pages } = harness({ hold: true, timeoutMs: 20 });
    await expect(runner.capture(target, capture, new AbortController().signal)).rejects.toThrow(/took longer than/);
    expect(pages[0]!.closed).toBe(1);
  });

  it('ends every run and queued run and closes every window on closeAll, so no hidden window holds the app open', async () => {
    const { runner, pages } = harness({ hold: true });
    const results = [0, 1, 2].map(() => runner.capture(target, capture, new AbortController().signal).catch((err: unknown) => (err as Error).message));
    await flush();
    runner.closeAll('The Damocles window closed.');
    expect(pages.every((page) => page.closed >= 1)).toBe(true);
    expect(await Promise.all(results)).toEqual(['The Damocles window closed.', 'The Damocles window closed.', 'The Damocles window closed.']);
    expect(pages).toHaveLength(2);
    expect(runner.size).toBe(0);
  });

  it('ends the run when its page goes', async () => {
    const { runner, pages } = harness({ hold: true });
    const result = runner.capture(target, capture, new AbortController().signal);
    await flush();
    pages[0]!.events.gone('crashed');
    await expect(result).rejects.toThrow(/page ended: crashed/);
  });

  it('rejects a width out of range and a state outside the design alphabet, opening no page', async () => {
    const { runner, pages } = harness();
    await expect(runner.capture(target, { ...capture, width: 100 }, new AbortController().signal)).rejects.toThrow(/Not a design width/);
    await expect(runner.capture(target, { ...capture, state: '"] *{' }, new AbortController().signal)).rejects.toThrow(/Not a state name/);
    await expect(runner.probe(target, { relPath: capture.relPath, widths: [100], state: null }, new AbortController().signal)).rejects.toThrow(/Not design widths/);
    await expect(runner.probe(target, { relPath: capture.relPath, widths: [390], state: '"] *{' }, new AbortController().signal)).rejects.toThrow(/Not a state name/);
    expect(pages).toHaveLength(0);
  });

  it('renders a block in every state its data-ds-state-only lists, and default when no state is asked', async () => {
    const { runner, sheets } = harness();
    for (const state of ['no-results', 'empty', null]) await runner.capture(target, { ...capture, state }, new AbortController().signal);
    const hidden = sheets.map((sheet) => {
      const { document } = parseHTML('<html><body><p id="both" data-ds-state-only="default no-results"></p><p id="empty" data-ds-state-only="empty"></p><p id="always"></p></body></html>') as unknown as { document: { querySelectorAll(selector: string): ArrayLike<{ id: string }> } };
      const rule = sheet.split('\n').find((line) => line.includes('data-ds-state-only'))!;
      return Array.from(document.querySelectorAll(rule.slice(0, rule.indexOf(' {'))), (element) => element.id);
    });
    expect(hidden).toEqual([['empty'], ['both'], ['empty']]);
  });

  it('queues at most 16 runs of one authority and refuses the next, while another authority still queues', async () => {
    const { runner, pages } = harness({ hold: true });
    const remote = { authority: 'ssh:build-box', designId: target.designId };
    const settled = Array.from({ length: MAX_CONCURRENT_RUNS + MAX_QUEUED_RUNS_PER_AUTHORITY }, () => runner.capture(remote, capture, new AbortController().signal).catch(() => undefined));
    await flush();
    await expect(runner.capture(remote, capture, new AbortController().signal)).rejects.toThrow(`${MAX_QUEUED_RUNS_PER_AUTHORITY} design renders of this host are already waiting`);
    const local = runner.capture(target, capture, new AbortController().signal);
    await flush();
    runner.closeAll('The Damocles window closed.');
    await expect(local).rejects.toThrow('The Damocles window closed.');
    await Promise.all(settled);
    expect(pages).toHaveLength(MAX_CONCURRENT_RUNS);
  });

  it('probes each width with one window and sweeps from 320 px to the widest breakpoint in 8 px steps, capturing nothing', async () => {
    const { runner, pages } = harness({ scrollWidth: (width) => (width < 820 ? 830 : width) });
    const probe = await runner.probe(target, { relPath: capture.relPath, widths: [1536, 390, 640], state: null, sweepTo: 1536 }, new AbortController().signal);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.shots).toEqual([]);
    expect(probe.widths.map((measured) => [measured.width, measured.overflow])).toEqual([[390, true], [640, true], [1536, false]]);
    expect(probe.widths[0]!.overflowing).toEqual([{ element: '<div.wide data-ds-component="Table">', width: 812 }]);
    expect(probe.sweep).toMatchObject({ from: 320, to: 1536, step: 8 });
    expect(probe.sweep!.overflowAt[0]).toEqual({ width: 320, scrollWidth: 830 });
    expect(probe.sweep!.overflowAt.at(-1)!.width).toBe(816);
    const swept = pages[0]!.sizes.map(([width]) => width).filter((width, index, all) => all.indexOf(width) === index);
    expect(swept).toContain(1536);
    expect(swept.filter((width) => width < 1536).every((width) => (width - 320) % 8 === 0 || [390, 640].includes(width))).toBe(true);
    // each checked width fits the window to the content (two resizes); the sweep resizes once a width, at the frame's height
    const sweep = pages[0]!.sizes.slice(3 * 2);
    expect(sweep).toHaveLength((1536 - 320) / 8 + 1);
    expect(sweep.every(([width, height], index) => width === 320 + index * 8 && height === 900)).toBe(true);
    expect(pages[0]!.sweeps).toBe(1);
  });

  // `to` on an 8 px step and off one; the page is wider than the viewport from 1100 to 1150 px
  it.each([1536, 1500])('finds the overflows up to %i px that an independent reference loop finds', async (to) => {
    const { runner, pages } = harness({ scrollWidth: (width) => (width >= 1100 && width <= 1150 ? 1200 : width) });
    const probe = await runner.probe(target, { relPath: capture.relPath, widths: [640, 1280], state: null, sweepTo: to }, new AbortController().signal);
    const page = pages[0]!;
    const probed = page.sizes.length;
    // the reference loop: one resize and one MEASURE a width, over the same page
    const before: { width: number; scrollWidth: number }[] = [];
    for (let width = 320; width <= to; width = width === to ? width + 1 : Math.min(width + 8, to)) {
      await page.resize(width, 900);
      const [, scrollWidth, clientWidth] = await page.evaluate('[measure]') as [number, number, number];
      if (scrollWidth > clientWidth) before.push({ width, scrollWidth });
    }
    expect(probe.sweep!.overflowAt).toEqual(before);
    const swept = sweepWidths(to).length;
    expect(page.sizes.slice(probed - swept, probed)).toEqual(page.sizes.slice(probed));
    expect(page.sweeps).toBe(1);
  });

  it("measures a swept width only once the page has it, a frame at a time, and fails at a width the page never takes", async () => {
    // a window whose resize reaches the page at its next frame, as Chromium's visual properties do
    const sweepIn = (takes: (width: number) => number, widths: number[]): Promise<unknown[]> => {
      let applied = widths[0]!;
      let pending = applied;
      const context = vm.createContext({
        get innerWidth() {
          return applied;
        },
        document: { documentElement: { get scrollWidth() { return applied < 330 ? 714 : applied; }, get clientWidth() { return applied; } } },
        requestAnimationFrame: (callback: () => void) => setImmediate(() => {
          applied = takes(pending);
          callback();
        }),
        setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms).unref(),
      });
      return sweepPage({
        resize: async (width) => {
          pending = width;
        },
        evaluate: async (code) => vm.runInContext(code, context) as unknown,
      }, widths, 900);
    };
    const taken = await sweepIn((width) => width, [320, 328, 336]);
    expect(taken.map((answer) => [...(answer as number[])])).toEqual([[714, 320, 320, 0], [714, 328, 328, 1], [336, 336, 336, 1]]);
    expect(parseSweep(taken, [320, 328, 336])).toEqual({ overflowAt: [{ width: 320, scrollWidth: 714 }, { width: 328, scrollWidth: 714 }], frames: 2 });
    const refused = await sweepIn((width) => (width === 336 ? 335 : width), [320, 336, 344]);
    expect(refused).toHaveLength(2);
    expect((refused[1] as number[])[3]).toBe(SWEEP_WIDTH_FRAMES);
    expect(() => parseSweep(refused, [320, 336, 344])).toThrow("The page did not take the sweep's width of 336 px (it measured 335 px)");
  });

  it('stops the sweep exactly where parseSweep finds a width the page did not take, comparing the rounded innerWidth', async () => {
    const measured = (offset: number) => sweepPage({ resize: async () => undefined, evaluate: async (code) => { const width = Number(/innerWidth !== (\d+)/.exec(code)![1]); return [width, width, width + offset, 0]; } }, [320, 328], 900);
    const rounded = await measured(0.4);
    expect(rounded).toHaveLength(2);
    expect(parseSweep(rounded, [320, 328])).toEqual({ overflowAt: [], frames: 0 });
    const off = await measured(0.6);
    expect(off).toHaveLength(1);
    expect(() => parseSweep(off, [320, 328])).toThrow("The page did not take the sweep's width of 320 px (it measured 321 px)");
  });

  it('parses a sweep answer as hostile', () => {
    expect(() => parseSweep('[]', [320])).toThrow('malformed sweep');
    expect(() => parseSweep([[320, 320, 320, 0], [328, 328, 328, 0]], [320])).toThrow('malformed sweep');
    expect(() => parseSweep([[320, 320, 320]], [320])).toThrow('malformed sweep');
    expect(() => parseSweep([['320', 320, 320, 0]], [320])).toThrow('malformed sweep');
    expect(() => parseSweep([[320, 320, 320, 0]], [320, 328])).toThrow('malformed sweep');
    // a structured clone keeps holes, which no width's answer may be
    expect(() => parseSweep(new Array(1), [320])).toThrow('malformed sweep');
    // eslint-disable-next-line no-sparse-arrays
    expect(() => parseSweep([[320, 320, 320, 0], , [336, 336, 336, 0]], [320, 328, 336])).toThrow('malformed sweep');
    // eslint-disable-next-line no-sparse-arrays
    expect(() => parseSweep([[320, , 320, 0]], [320])).toThrow('malformed sweep');
    for (const frames of [-1, 0.5, SWEEP_WIDTH_FRAMES + 1]) expect(() => parseSweep([[320, 320, 320, frames]], [320]), String(frames)).toThrow('malformed sweep');
    expect(parseSweep([[1e12, 320, 320, SWEEP_WIDTH_FRAMES]], [320])).toEqual({ overflowAt: [{ width: 320, scrollWidth: 1_000_000 }], frames: SWEEP_WIDTH_FRAMES });
  });

  it('logs a sweep that waited for any frame, with its frames and time, and stays silent for one that waited none', async () => {
    const waited = harness({ sweepFrames: (width) => (width === 320 ? 2 : width === 1280 ? 1 : 0) });
    await waited.runner.probe(target, { relPath: capture.relPath, widths: [640], state: null, sweepTo: 1536 }, new AbortController().signal);
    expect(waited.logged).toEqual([expect.stringMatching(/^\[design\] the overflow sweep of 153 widths waited 3 frames \(\d+ ms\)$/)]);
    const prompt = harness();
    await prompt.runner.probe(target, { relPath: capture.relPath, widths: [640], state: null, sweepTo: 1536 }, new AbortController().signal);
    expect(prompt.logged).toEqual([]);
  });

  it('ends a probe aborted in the middle of its sweep and closes its window', async () => {
    let held = (): void => undefined;
    const { runner, pages } = harness({ sweepMeasure: (width) => (width === 400 ? new Promise((resolve) => (held = () => resolve([width, width, width, 0]))) : undefined) });
    const stop = new AbortController();
    const result = runner.probe(target, { relPath: capture.relPath, widths: [640], state: null, sweepTo: 1536 }, stop.signal);
    await vi.waitFor(() => expect(pages[0]?.sizes.at(-1)).toEqual([400, 900]));
    stop.abort(new Error('Stop'));
    await expect(result).rejects.toThrow('Stop');
    expect(pages[0]!.closed).toBe(1);
    held();
  });

  it('sends no sweep once the probe was aborted after its last width', async () => {
    const { runner, pages } = harness({ hold: true });
    const stop = new AbortController();
    const result = runner.probe(target, { relPath: capture.relPath, widths: [640], state: null, sweepTo: 1536 }, stop.signal);
    await flush();
    const page = pages[0]!;
    const evaluate = page.evaluate.bind(page);
    page.evaluate = (code) => {
      const answer = evaluate(code);
      // the abort lands after the run took the probe's answer and before its continuation sends the sweep
      if (code.startsWith('(() =>')) queueMicrotask(() => queueMicrotask(() => stop.abort(new Error('Stop'))));
      return answer;
    };
    page.release();
    await expect(result).rejects.toThrow('Stop');
    expect(page.sweeps).toBe(0);
  });

  it('reads content height without the viewport floor and splits class names on whitespace, in its own world', async () => {
    const { runner, evaluated } = harness();
    await runner.probe(target, { relPath: capture.relPath, widths: [390], state: null }, new AbortController().signal);
    const probeScript = evaluated.find((code) => code.startsWith('(() =>'))!;
    expect(probeScript).toContain('document.documentElement.getBoundingClientRect().height');
    expect(probeScript).toContain(String.raw`.split(/\s+/)`);
    expect(probeScript).not.toContain('root.scrollHeight');
  });

  it('reports the page\'s console errors, bounded', async () => {
    const { runner, pages } = harness({ hold: true });
    const result = runner.probe(target, { relPath: capture.relPath, widths: [390], state: null }, new AbortController().signal);
    await flush();
    for (let index = 0; index < 30; index++) pages[0]!.events.consoleError(`boom\u0007 ${'x'.repeat(1000)}`);
    pages[0]!.release();
    const { consoleErrors } = await result;
    expect(consoleErrors).toHaveLength(20);
    expect(consoleErrors[0]!.length).toBe(500);
    expect(consoleErrors[0]).not.toContain('\u0007');
  });
});

describe('DesignRunner.render (D85)', () => {
  const signal = (): AbortSignal => new AbortController().signal;

  it('pins the media before the load, settles, and answers JPEG frames whose long side stays within the model\'s (acceptance)', async () => {
    const { runner, pages, evaluated } = harness({ contentHeight: 1500 });
    const shot = await runner.render(target, { ...renderRequest, width: 1440, maxSide: 1568 }, signal());
    const page = pages[0]!;
    expect(page.media[0]).toEqual({ media: 'screen', features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'no-preference' },
      { name: 'forced-colors', value: 'none' },
      { name: 'prefers-contrast', value: 'no-preference' },
      { name: 'prefers-reduced-transparency', value: 'no-preference' },
    ] });
    expect(evaluated.some((code) => code.includes('document.fonts.ready') && code.includes('getAnimations') && code.includes('finish()') && code.includes('cancel()'))).toBe(true);
    expect(shot.frames).toHaveLength(1);
    expect(shot.frames[0]).toMatchObject({ mimeType: 'image/jpeg', cssWidth: 1440, cssHeight: 900, top: 0 });
    expect(shot).toMatchObject({ contentHeight: 1500, moving: false });
    expect(Math.round(1440 * shot.scale)).toBeLessThanOrEqual(1568);
    expect(imageSize(shot.frames[0]!.image, 'image/jpeg').width).toBeLessThanOrEqual(1568);
    expect(page.shotOptions.at(-1)).toEqual({ x: 0, y: 0, format: 'jpeg', quality: 80 });
  });

  it('pins the media the call asks for', async () => {
    const { runner, pages } = harness();
    await runner.render(target, { ...renderRequest, media: { ...DEFAULT_RENDER_MEDIA, colorScheme: 'dark', forcedColors: 'active', reducedTransparency: 'reduce' } }, signal());
    expect(pages[0]!.media[0]!['features']).toEqual(expect.arrayContaining([{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'forced-colors', value: 'active' }, { name: 'prefers-reduced-transparency', value: 'reduce' }]));
  });

  it('waits for two identical frames, and says the page is moving when none came within the bound (acceptance)', async () => {
    const still = harness();
    expect((await still.runner.render(target, renderRequest, signal())).moving).toBe(false);
    // the first small frame and one more, identical
    expect(still.pages[0]!.shots.filter(([, , scale]) => scale === 0.25)).toHaveLength(2);
    const carousel = harness({ moving: true });
    const shot = await carousel.runner.render(target, renderRequest, signal());
    expect(shot.moving).toBe(true);
    expect(shot.frames).toHaveLength(1);
  });

  it('captures a 3000 px page in four frames with fullPage, the fourth rows 2700 to 3000 (acceptance)', async () => {
    const { runner, pages } = harness({ contentHeight: 3000 });
    const shot = await runner.render(target, { ...renderRequest, region: 'fullPage' }, signal());
    expect(shot.frames.map((frame) => [frame.top, frame.cssHeight])).toEqual([[0, 900], [900, 900], [1800, 900], [2700, 300]]);
    expect(pages[0]!.shotOptions.filter((options) => options?.format === 'jpeg').map((options) => options!.y)).toEqual([0, 900, 1800, 2700]);
    expect(framesOf({ x: 0, y: 0, width: 390, height: 9000 })).toHaveLength(4);
  });

  it('clips a selector to its element\'s box, and refuses one that matches nothing or does not parse', async () => {
    const { runner, pages, evaluated } = harness({ contentHeight: 2000, selectorBox: [16, 1200, 600, 340, 0] });
    const shot = await runner.render(target, { ...renderRequest, width: 1280, region: { selector: '#tasks' } }, signal());
    expect(shot.frames).toEqual([expect.objectContaining({ top: 1200, cssWidth: 600, cssHeight: 340 })]);
    expect(pages[0]!.shotOptions.at(-1)).toMatchObject({ x: 16, y: 1200 });
    expect(evaluated.find((code) => code.includes('scrollIntoView({ block'))).toContain('"#tasks"');
    await expect(harness({ selectorBox: 'none' }).runner.render(target, { ...renderRequest, region: { selector: '#gone' } }, signal())).rejects.toThrow('No element matches the selector "#gone".');
    await expect(harness({ selectorBox: 'invalid' }).runner.render(target, { ...renderRequest, region: { selector: '[' } }, signal())).rejects.toThrow('"[" is not a CSS selector.');
  });

  it('bounds the frames by the window, not by content that grows with it (150vh)', async () => {
    const { runner, pages } = harness({ contentHeightAt: (windowHeight) => Math.round(windowHeight * 1.5) });
    const shot = await runner.render(target, { ...renderRequest, region: 'fullPage' }, signal());
    // fit at 900 measures 1350, so the window is 1350 high and the content then measures 2025
    expect(pages[0]!.sizes.at(-1)).toEqual([390, 1350]);
    expect(shot.frames.map((frame) => [frame.top, frame.cssHeight])).toEqual([[0, 900], [900, 450]]);
    expect(shot.contentHeight).toBe(2025);
    const capture = await harness({ contentHeightAt: (windowHeight) => windowHeight + 300 }).runner.capture(target, { relPath: 'screens/S1.html', width: 390, state: null, scale: 2 }, signal());
    expect(capture).toMatchObject({ cssHeight: 900, contentHeight: 1500 });
  });

  it('clips a selector below the window within the viewport it scrolled to, and reports where its box ends', async () => {
    // a 4000 px window scrolled to 5200 for a 600 px box at 5200, and a 5000 px box that runs past the frames
    const { runner, pages } = harness({ contentHeight: 90_000, selectorBox: [0, 5200, 390, 600, 5200] });
    const shot = await runner.render(target, { ...renderRequest, region: { selector: '#late' } }, signal());
    expect(shot.frames).toEqual([expect.objectContaining({ top: 5200, cssHeight: 600 })]);
    expect(shot.boxBottom).toBe(5800);
    expect(pages[0]!.shotOptions.at(-1)).toMatchObject({ y: 5200 });
    const long = await harness({ contentHeight: 90_000, selectorBox: [0, 5200, 390, 5000, 5200] }).runner.render(target, { ...renderRequest, region: { selector: '#long' } }, signal());
    expect(long.frames.map((frame) => [frame.top, frame.cssHeight])).toEqual([[5200, 900], [6100, 900], [7000, 900], [7900, 900]]);
    expect(long.boxBottom).toBe(10_200);
    await expect(harness({ selectorBox: [0, 0, 390, 100] }).runner.render(target, { ...renderRequest, region: { selector: '#x' } }, signal())).rejects.toThrow('The page returned a malformed box');
  });

  it('goes on when the settle script rejects, as it does once a click replaced the document', async () => {
    let settles = 0;
    const { runner } = harness({ cdp: (width) => contactsPage(width), settle: () => (++settles > 1 ? Promise.reject(new Error('Script failed to execute')) : Promise.resolve(true)) });
    const steps: JourneyStep[] = [{ action: 'click', target: { role: 'button', name: 'Add contact' } }];
    expect((await runner.render(target, { ...renderRequest, steps }, signal())).frames).toHaveLength(1);
    expect(settles).toBeGreaterThan(1);
    const journey = await runner.journey(target, { relPath: 'screens/S1.html', widths: [390], state: null, steps: [...steps, { action: 'assert', target: { role: 'dialog', name: 'New contact' }, expect: { visible: true } }], outline: false }, signal());
    expect(journey.widths[0]!.passed).toBe(true);
  }, 15_000);

  it('runs the steps in the same page, with no resize after them, and fails naming a step that did not pass (acceptance)', async () => {
    let journeyPage: FakeJourneyPage | undefined;
    const { runner, pages } = harness({ cdp: (width) => (journeyPage = contactsPage(width)) });
    const steps: JourneyStep[] = [{ action: 'click', target: { role: 'button', name: 'Add contact' } }];
    await runner.render(target, { ...renderRequest, steps }, signal());
    expect(journeyPage!.state['dialog']).toBe(true);
    // the fit's two resizes, and none after the click
    expect(pages[0]!.sizes).toEqual([[390, 900], [390, 1500]]);
    const stuck = harness({ cdp: (width) => contactsPage(width, { addHiddenBelow: 640 }) });
    await expect(stuck.runner.render(target, { ...renderRequest, steps }, signal())).rejects.toThrow(/^The steps stopped at step 1 \(click button "Add contact"\): No visible element matches/);
  }, 15_000);

  it('takes the frames again smaller while one is over the model\'s byte limit', async () => {
    const { runner, pages } = harness({ jpeg: (w, h, scale) => jpeg(Math.round(w * scale), Math.round(h * scale), scale > 1 ? 10_000 : 0) });
    const shot = await runner.render(target, { ...renderRequest, maxBytes: 5000 }, signal());
    // 1568 px over the 900 px frame, then 0.7 of it while a frame stays over the bytes
    expect(shot.scale).toBe(0.853);
    expect(pages[0]!.shots.filter(([, , scale]) => scale !== 0.25).map(([, , scale]) => scale)).toEqual([1.742, 1.219, 0.853]);
    await expect(harness({ jpeg: (w, h, scale) => jpeg(Math.round(w * scale), Math.round(h * scale), 10_000) }).runner.render(target, { ...renderRequest, maxBytes: 5000 }, signal())).rejects.toThrow(/stays over 5000 bytes/);
  });
});

describe('DesignRunner.journey (PD-13, PD-45)', () => {
  const STEPS = contacts.steps as JourneyStep[];
  const request = { relPath: capture.relPath, widths: [1280, 390], state: null, steps: STEPS, outline: false };

  it('runs the journey in a fresh page per width, ascending, each W × 900 with the run sheet, and closes each page (acceptance)', async () => {
    const { runner, pages } = harness({ cdp: (width) => contactsPage(width) });
    const run = await runner.journey(target, request, new AbortController().signal);
    expect(run.widths.map((width) => [width.width, width.passed, width.steps.length])).toEqual([[390, true, 11], [1280, true, 11]]);
    expect(pages).toHaveLength(2);
    expect(pages.map((page) => page.sizes)).toEqual([[[390, 900]], [[1280, 900]]]);
    expect(pages.every((page) => page.closed === 1)).toBe(true);
    expect(runner.size).toBe(0);
  });

  it('reports a target hidden at base at that width and still runs the other widths', async () => {
    const { runner } = harness({ cdp: (width) => contactsPage(width, { addHiddenBelow: 640 }) });
    const run = await runner.journey(target, { ...request, steps: STEPS.slice(0, 4) }, new AbortController().signal);
    expect(run.widths[0]).toMatchObject({ width: 390, passed: false, steps: [{ ok: true }, { ok: true }, { ok: false, failure: 'hidden', hiddenAt: 390 }] });
    expect(run.widths[1]).toMatchObject({ width: 1280, passed: true });
  }, 15_000);

  it('validates the steps again, as a core is another trust domain, and opens no page for bad ones', async () => {
    const { runner, pages } = harness({ cdp: (width) => contactsPage(width) });
    await expect(runner.journey(target, { ...request, steps: [...STEPS, ...STEPS] }, new AbortController().signal)).rejects.toThrow('Not journey steps');
    await expect(runner.journey(target, { ...request, steps: [{ action: 'click', target: { selector: '#x' } } as unknown as JourneyStep, STEPS[1]!] }, new AbortController().signal)).rejects.toThrow('Not journey steps');
    await expect(runner.journey(target, { ...request, widths: [100] }, new AbortController().signal)).rejects.toThrow('Not design widths');
    expect(pages).toEqual([]);
  });

  it('adds the bounded outline of each page when asked, parsed as hostile', async () => {
    const { runner, evaluated } = harness({ cdp: (width) => contactsPage(width) });
    const run = await runner.journey(target, { ...request, widths: [390], outline: true }, new AbortController().signal);
    const script = evaluated.find((code) => code.includes('lines.push'))!;
    expect(() => new Function(`return ${script}`)).not.toThrow();
    expect(script).toContain(String.raw`.replace(/\s+/g, ' ')`);
    expect(run.widths[0]!.outline).toBe('body\n  button "Add contact" at 390');
    const hostile = harness({ cdp: (width) => contactsPage(width), outline: 'x'.repeat(64 * 1024 + 1) });
    await expect(hostile.runner.journey(target, { ...request, widths: [390], outline: true }, new AbortController().signal)).rejects.toThrow('malformed outline');
    expect(parseOutline('a\u202eb\nc')).toBe('a\\u{202E}b\nc');
  });
});

describe('parseProbeOutput', () => {
  const valid = { h: 1200.4, sw: 390, cw: 390, els: [['td', 'n', 'Table', null, 'Contact.name', 1, 2, 3, 4, true]], over: [] };

  it('types, rounds and clamps every field', () => {
    expect(parseProbeOutput(JSON.stringify({ ...valid, h: 1e12 }), 390)).toMatchObject({ contentHeight: 1_000_000, overflow: false, elements: [{ tag: 'td', id: 'n', component: 'Table', variant: null, bind: 'Contact.name', rect: { x: 1, y: 2, w: 3, h: 4 }, visible: true }] });
  });

  it('refuses output over 64 KiB, more than 400 elements, a non-string, and a wrong type anywhere', () => {
    expect(() => parseProbeOutput('x'.repeat(MAX_PROBE_OUTPUT_CHARS + 1), 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput(JSON.stringify({ ...valid, els: Array.from({ length: MAX_PROBE_ELEMENTS + 1 }, () => valid.els[0]) }), 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput({ h: 1 }, 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput('{not json', 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput(JSON.stringify({ ...valid, sw: 'wide' }), 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput(JSON.stringify({ ...valid, els: [['td', null, null, null, null, 0, 0, 0, 0, 'yes']] }), 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput(JSON.stringify({ ...valid, els: [[7, null, null, null, null, 0, 0, 0, 0, true]] }), 390)).toThrow(/malformed probe/);
    expect(() => parseProbeOutput(JSON.stringify({ ...valid, els: [['td', null, null, null, null, Number.NaN, 0, 0, 0, true]] }), 390)).toThrow(/malformed probe/);
  });

  it('names a tag outside the alphabet by a placeholder instead of failing the probe', () => {
    const parsed = parseProbeOutput(JSON.stringify({ ...valid, els: [['o:p', null, null, null, null, 0, 0, 0, 0, true]], over: [['<script>', null, null, null, 812]] }), 390);
    expect(parsed.elements[0]!.tag).toBe('element');
    expect(parsed.overflowing[0]!.element).toBe('<element>');
  });

  it('cuts attribute text and takes out control characters', () => {
    const parsed = parseProbeOutput(JSON.stringify({ ...valid, els: [['td', null, `A\u202e${'b'.repeat(500)}`, null, null, 0, 0, 0, 0, true]] }), 390);
    expect(parsed.elements[0]!.component).toHaveLength(120);
    expect(parsed.elements[0]!.component).not.toContain('\u202e');
  });
});

describe('openOffscreenPage', () => {
  it('builds the window exactly as contained as a preview view, registered before its first load', async () => {
    windows.length = 0;
    registered.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    const [window] = windows;
    expect(window!.options).toMatchObject({
      show: false,
      skipTaskbar: true,
      focusable: false,
      enableLargerThanScreen: true,
      webPreferences: {
        partition: 'design-preview',
        offscreen: { deviceScaleFactor: 1 },
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        javascript: true,
        disableDialogs: true,
        devTools: false,
        webviewTag: false,
      },
    });
    expect((window!.options['webPreferences'] as Record<string, unknown>)['preload']).toBeUndefined();
    expect(registered).toEqual([{ contents: window!.contents, origin: 'damocles-design://abc', loadedAlready: false }]);
    expect(window!.contents['setWebRTCIPHandlingPolicy']).toHaveBeenCalledWith('disable_non_proxied_udp');
    const prevent = vi.fn();
    window!.contents.handlers.get('will-prevent-unload')!({ preventDefault: prevent });
    expect(prevent).toHaveBeenCalledTimes(1);
    // the page's own resizeTo and moveTo, which would otherwise size the window the run measures
    window!.contents.handlers.get('content-bounds-updated')!({ preventDefault: prevent }, { x: 0, y: 0, width: 1280, height: 900 });
    expect(prevent).toHaveBeenCalledTimes(2);
    await page.load('damocles-design://abc/screens/S1.html');
    page.close();
    page.close();
    expect(window!.destroyed).toBe(true);
  });

  it("sweeps its own window: each width's content size, then its measure in the runner's world", async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    const window = windows[0]!;
    let width = 390;
    const setContentSize = window.setContentSize as ReturnType<typeof vi.fn>;
    setContentSize.mockImplementation((w: number) => {
      width = w;
    });
    const measure = vi.fn(async () => [width, width, width, 0]);
    window.contents['executeJavaScriptInIsolatedWorld'] = measure;
    expect(await page.sweep([320, 328, 330], 900)).toEqual([[320, 320, 320, 0], [328, 328, 328, 0], [330, 330, 330, 0]]);
    expect(setContentSize.mock.calls).toEqual([[320, 900], [328, 900], [330, 900]]);
    const calls = measure.mock.calls as unknown as [number, { code: string }[]][];
    expect(calls.map(([world]) => world)).toEqual([1002, 1002, 1002]);
    expect(calls.map(([, [script]]) => /innerWidth !== (\d+)/.exec(script!.code)![1])).toEqual(['320', '328', '330']);
    const order = [...setContentSize.mock.invocationCallOrder.map((at) => [at, 'resize']), ...measure.mock.invocationCallOrder.map((at) => [at, 'measure'])].sort(([a], [b]) => Number(a) - Number(b)).map(([, call]) => call);
    expect(order).toEqual(['resize', 'measure', 'resize', 'measure', 'resize', 'measure']);
    page.close();
  });

  it('drives CDP through the debugger of its own window, attached once', async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    let attached = false;
    const sendCommand = vi.fn(async () => ({ nodes: [] }));
    windows[0]!.contents['debugger'] = { isAttached: () => attached, attach: vi.fn(() => { attached = true; }), sendCommand };
    await page.cdp('Accessibility.queryAXTree', { backendNodeId: 1, accessibleName: 'Save' });
    await page.cdp('DOM.getDocument', { depth: 0 });
    expect((windows[0]!.contents['debugger'] as { attach: ReturnType<typeof vi.fn> }).attach).toHaveBeenCalledTimes(1);
    expect(sendCommand.mock.calls).toEqual([['Accessibility.queryAXTree', { backendNodeId: 1, accessibleName: 'Save' }], ['DOM.getDocument', { depth: 0 }]]);
    // a command before the design loaded commits about:blank first, once, since none would answer before a commit
    expect((windows[0]!.contents['loadURL'] as ReturnType<typeof vi.fn>).mock.calls).toEqual([['about:blank']]);
  });

  it('fails a load the design scheme refused', async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    const contents = windows[0]!.contents;
    (contents['loadURL'] as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => contents.handlers.get('did-navigate')?.({}, 'x', 404));
    await expect(page.load('damocles-design://abc/screens/S9.html')).rejects.toThrow(/could not be read/);
  });
});

// Main's answers to core's design requests are parsed again by core (CORE_TO_MAIN), whose endpoint fails the request on an
// answer outside the contract; these pin the producers' bounds to the contract's.
describe('the runner\'s answers at every producer bound', () => {
  const control = '\u0007';
  const attribute = control.repeat(200);
  // as the probe script's answer can be: every list at its bound, every attribute past its cut, every number past its clamp
  const MAXIMAL_PROBE = JSON.stringify({
    h: 1e12,
    sw: 1e12,
    cw: 390,
    els: Array.from({ length: MAX_PROBE_ELEMENTS }, () => ['o:p', null, null, null, 'x', -1e12, 1e12, 1e12, 1e12, true]),
    over: Array.from({ length: MAX_OVERFLOWING }, () => ['o:p', attribute, attribute, attribute, 1e12]),
  });

  function maximalRunner(contentHeight: number) {
    return new DesignRunner({
      log: () => undefined,
      openPage: (_origin, width, events) => {
        let size: [number, number] = [width, 900];
        const journeyPage = contactsPage(width);
        return {
          load: async () => {
            for (let index = 0; index < 2 * MAX_CONSOLE_ERRORS; index++) events.consoleError(control.repeat(10_000));
          },
          resize: async (w, h) => {
            size = [w, h];
          },
          insertCss: async () => undefined,
          evaluate: async (code) => {
            if (code.startsWith('[')) return [contentHeight, 1e12, size[0]];
            if (code.includes('lines.push')) return control.repeat(MAX_JOURNEY_OUTLINE_CHARS);
            // a box past every edge of the window
            if (code.includes('scrollIntoView({ block')) return [-5, -5, 1e12, 1e12, 1e12];
            return MAXIMAL_PROBE;
          },
          sweep: async (widths) => widths.map((width) => [1e12, width, width, SWEEP_WIDTH_FRAMES]),
          screenshot: async (w, h, scale, shot) => (shot?.format === 'jpeg' ? jpeg(Math.round(w * scale), Math.round(h * scale)) : png(Math.round(w * scale), Math.round(h * scale))),
          fullShot: async (w, h) => png(w, h),
          pdf: async () => new Uint8Array(),
          axe: async () => [],
          cdp: (method, params) => (method === 'Emulation.setEmulatedMedia' ? Promise.resolve({}) : journeyPage.send(method, params)),
          close: () => undefined,
        };
      },
    });
  }

  it('pass core\'s parsers of design.probe, design.capture and design.journey', async () => {
    expect(MAXIMAL_PROBE.length).toBeLessThanOrEqual(MAX_PROBE_OUTPUT_CHARS);
    const signal = new AbortController().signal;
    const widths = Array.from({ length: MAX_PROBE_WIDTHS }, (_, index) => 320 + index * 100);
    const probe = await maximalRunner(1e12).probe(target, { relPath: capture.relPath, widths, state: null, sweepTo: 2560 }, signal);
    expect(probe.consoleErrors).toHaveLength(MAX_CONSOLE_ERRORS);
    expect(probe.widths[0]!.overflowing).toHaveLength(MAX_OVERFLOWING);
    expect(CORE_TO_MAIN.requests['design.probe'].result(probe)).not.toBe(INVALID);
    // a page of fixed-position content alone measures 0 high
    for (const contentHeight of [0, 1e12]) {
      const captured = await maximalRunner(contentHeight).capture(target, capture, signal);
      expect(CORE_TO_MAIN.requests['design.capture'].result(captured), String(contentHeight)).not.toBe(INVALID);
      for (const region of [undefined, 'fullPage' as const, { selector: '#tasks' }]) {
        const rendered = await maximalRunner(contentHeight).render(target, { ...renderRequest, width: 2560, ...(region ? { region } : {}) }, signal);
        expect(CORE_TO_MAIN.requests['design.render'].result(rendered), `${contentHeight} ${JSON.stringify(region)}`).not.toBe(INVALID);
      }
    }
    const journey = await maximalRunner(900).journey(target, { relPath: capture.relPath, widths: [390], state: null, steps: contacts.steps as JourneyStep[], outline: true }, signal);
    expect(journey.consoleErrors).toHaveLength(MAX_CONSOLE_ERRORS);
    expect(CORE_TO_MAIN.requests['design.journey'].result(journey)).not.toBe(INVALID);
  }, 30_000);
});

describe('the artifact target', () => {
  const artifact = { authority: 'ssh+h1', panelId: 'chat-1', artifactId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard' };
  const request = { width: 1280, css: ':root { --damocles-bg: #fff; }', media: { ...DEFAULT_RENDER_MEDIA, colorScheme: 'dark' as const } };

  it("loads the artifact's index.html on its own scheme in an artifact page, names it only to the artifact handler while it runs, and prints it", async () => {
    const { runner, pages, sheets } = harness({ hold: true });
    const printed = runner.artifactPdf(artifact, request, new AbortController().signal);
    await flush();
    const page = pages[0]!;
    expect(page.kind).toBe('artifact');
    expect(page.origin).toMatch(/^damocles-artifact:\/\/[0-9a-f]{32}$/);
    const token = page.origin.slice('damocles-artifact://'.length);
    expect(runner.artifactTargetOf(token)).toEqual(artifact);
    expect(runner.targetOf(token)).toBeUndefined();
    // no media type override, so the PDF prints with the page's print styles; the window's color scheme pinned
    expect(page.media[0]).toMatchObject({ media: '' });
    expect(page.media[0]!['features']).toContainEqual({ name: 'prefers-color-scheme', value: 'dark' });
    page.release();
    expect(new TextDecoder().decode(await printed)).toBe('%PDF-1.4 page');
    expect(sheets).toEqual([request.css]);
    expect(page.closed).toBe(1);
    expect(runner.artifactTargetOf(token)).toBeUndefined();
  });

  it('keeps a design run on the design scheme with the screen media type, never reachable as an artifact', async () => {
    const { runner, pages } = harness({ hold: true });
    const shot = runner.capture(target, capture, new AbortController().signal);
    await flush();
    const page = pages[0]!;
    expect(page.kind).toBe('design');
    expect(page.media[0]).toMatchObject({ media: 'screen' });
    expect(runner.artifactTargetOf(page.origin.slice('damocles-design://'.length))).toBeUndefined();
    page.release();
    await shot;
  });

  it('captures a PNG at scale 1 as tall as the content in one full-height shot, a 6,000 px page uncut, and names the height past 16,384 px left out', async () => {
    const tall = harness({ contentHeight: 6000 });
    const image = await tall.runner.artifactPng(artifact, request, new AbortController().signal);
    expect(image).toMatchObject({ cssWidth: 1280, cssHeight: 6000, contentHeight: 6000, leftOut: 0 });
    expect(tall.pages[0]!.sizes.at(-1)).toEqual([1280, 6000]);
    expect(tall.pages[0]!.fullShots).toEqual([[1280, 6000]]);
    expect(tall.pages[0]!.shots).toEqual([]);
    expect(pngSize(image.png)).toEqual({ width: 1280, height: 6000 });
    const taller = harness({ contentHeight: 20_000 });
    expect(await taller.runner.artifactPng(artifact, request, new AbortController().signal)).toMatchObject({ cssHeight: MAX_EXPORT_HEIGHT, contentHeight: 20_000, leftOut: 20_000 - MAX_EXPORT_HEIGHT });
    expect(taller.pages[0]!.sizes.at(-1)).toEqual([1280, MAX_EXPORT_HEIGHT]);
    const short = harness({ contentHeight: 700 });
    expect(await short.runner.artifactPng(artifact, request, new AbortController().signal)).toMatchObject({ cssHeight: 700, contentHeight: 700, leftOut: 0 });
  });

  it('refuses a width outside the render range before opening a page', async () => {
    const { runner, pages } = harness();
    await expect(runner.artifactPdf(artifact, { ...request, width: 100 }, new AbortController().signal)).rejects.toThrow(/Not a page width/);
    await expect(runner.artifactPng(artifact, { ...request, width: 4000 }, new AbortController().signal)).rejects.toThrow(/Not a page width/);
    expect(pages).toHaveLength(0);
  });

  it('checks a page with its saved state snapshot: the errors until the scan, a 404 by its path, the thumbnail frame and the scan', async () => {
    const violations = [{ id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', selectors: ['#save'] }];
    const { runner, pages, sheets } = harness({ hold: true, axe: async () => violations });
    const state = [['filter', '"open"']] as const;
    const checking = runner.artifactCheck(artifact, { css: request.css, media: request.media, state }, new AbortController().signal);
    await flush();
    const page = pages[0]!;
    expect(page).toMatchObject({ kind: 'artifact', state });
    expect(page.origin).toMatch(/^damocles-artifact:\/\/[0-9a-f]{32}$/);
    page.events.consoleError('Uncaught Error: boom');
    page.events.consoleError('Failed to load resource: the server responded with a status of 404 (Not Found)');
    runner.missingAsset(new URL(`${page.origin}/assets/chart.js`));
    runner.missingAsset(new URL('damocles-artifact://0123456789abcdef0123456789abcdef/assets/other.js'));
    page.release();
    const run = await checking;
    expect(run).toEqual({ lines: ['Uncaught Error: boom', 'Failed to load assets/chart.js: not found (404)'], violations, frame: expect.any(Uint8Array) });
    expect(pngSize(run.frame!)).toEqual({ width: 480, height: 300 });
    expect(page.shots).toEqual([[1280, 800, 0.375]]);
    expect(sheets).toEqual([request.css]);
    expect(page.closed).toBe(1);
    // the page's run is over, so a late 404 reaches nothing
    runner.missingAsset(new URL(`${page.origin}/assets/late.js`));
  });

  it("keeps a check's lines and frame when the scan fails, logging only the error's name", async () => {
    const logged: string[] = [];
    const runner = new DesignRunner({
      checkSettleMs: 0,
      log: (line) => logged.push(line),
      openPage: (_origin, _width, events) => {
        return {
          load: async () => events.consoleError('Uncaught Error: boom'),
          resize: async () => undefined,
          insertCss: async () => undefined,
          evaluate: async () => true,
          sweep: async () => [],
          screenshot: async (w, h, scale) => png(Math.round(w * scale), Math.round(h * scale)),
          fullShot: async (w, h) => png(w, h),
          pdf: async () => new Uint8Array(),
          cdp: async () => ({}),
          axe: async () => {
            throw new DOMException('#secret-page-text is not a valid selector', 'SyntaxError');
          },
          close: () => undefined,
        };
      },
    });
    const run = await runner.artifactCheck(artifact, { css: '', media: request.media, state: [] }, new AbortController().signal);
    expect(run).toEqual({ lines: ['Uncaught Error: boom'], frame: expect.any(Uint8Array) });
    expect(logged).toEqual([`[artifacts] the accessibility scan of artifact ${artifact.artifactId} failed (SyntaxError)`]);
  });

  it('keeps at most 20 lines of a check', async () => {
    const { runner, pages } = harness({ hold: true });
    const checking = runner.artifactCheck(artifact, { css: '', media: request.media, state: [] }, new AbortController().signal);
    await flush();
    for (let index = 0; index < 30; index++) pages[0]!.events.consoleError(`error ${index}`);
    pages[0]!.release();
    expect((await checking).lines).toHaveLength(20);
  });

  // The page's bound counts from its load: a renderer start or window that took longer is Damocles' time, not the page's.
  describe("a check's page bound", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('answers what a check collected, timed out, ARTIFACT_CHECK_PAGE_MS after its load started, however long the page took to open', async () => {
      const { runner, pages } = harness({ hold: true, holdMedia: true });
      let settled = false;
      const checking = runner.artifactCheck(artifact, { css: '', media: request.media, state: [] }, new AbortController().signal).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      pages[0]!.releaseMedia();
      await vi.advanceTimersByTimeAsync(ARTIFACT_CHECK_PAGE_MS - 1);
      pages[0]!.events.consoleError('Uncaught RangeError: too much recursion');
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await checking).toEqual({ lines: ['Uncaught RangeError: too much recursion'], timedOut: true });
      expect(pages[0]!.closed).toBe(1);
    });

    it('checks a page whose window took longer than ARTIFACT_CHECK_PAGE_MS to open', async () => {
      const { runner, pages } = harness({ holdMedia: true });
      const checking = runner.artifactCheck(artifact, { css: '', media: request.media, state: [] }, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(ARTIFACT_CHECK_PAGE_MS + 1_000);
      pages[0]!.releaseMedia();
      expect(await checking).toEqual({ lines: [], violations: [], frame: expect.any(Uint8Array) });
    });

    it('fails a check whose run passed its own bound before the page loaded, rather than answering the page timed out', async () => {
      const { runner, pages } = harness({ holdMedia: true, timeoutMs: 50 });
      const checking = runner.artifactCheck(artifact, { css: '', media: request.media, state: [] }, new AbortController().signal);
      const failed = expect(checking).rejects.toThrow(/took longer than/);
      await vi.advanceTimersByTimeAsync(50);
      await failed;
      expect(pages[0]!.closed).toBe(1);
    });
  });

  it("fails a check whose request was aborted, rather than answering it timed out", async () => {
    const { runner } = harness({ hold: true });
    const controller = new AbortController();
    const checking = runner.artifactCheck(artifact, { css: '', media: request.media, state: [] }, controller.signal);
    await flush();
    controller.abort(new Error('Stopped'));
    await expect(checking).rejects.toThrow('Stopped');
  });

  it("renders the model's JPEG of the top frame at the width, with the request's media, quality and size", async () => {
    const { runner, pages, sheets } = harness({ contentHeight: 1500 });
    const state = [['filter', '"open"']] as const;
    const frame = await runner.artifactFrame(artifact, { width: 390, css: request.css, media: request.media, maxSide: 1568, quality: 70, state }, new AbortController().signal);
    expect(frame).toMatchObject({ cssWidth: 390, cssHeight: 900, contentHeight: 1500 });
    expect(pages[0]).toMatchObject({ kind: 'artifact', state });
    expect(imageSize(frame.image, 'image/jpeg')).toEqual({ width: 679, height: 1568 });
    expect(pages[0]!.shotOptions.at(-1)).toMatchObject({ format: 'jpeg', quality: 70 });
    expect(pages[0]!.media[0]!['features']).toContainEqual({ name: 'prefers-color-scheme', value: 'dark' });
    expect(sheets).toEqual([request.css]);
    await expect(runner.artifactFrame(artifact, { width: 100, css: '', media: request.media, maxSide: 1568, quality: 70, state: [] }, new AbortController().signal)).rejects.toThrow(/Not a page width/);
  });

  it('opens an artifact page on the artifact partition with the artifact preload in check mode, and prints through printToPDF', async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-artifact://abc', 1280, { consoleError: () => undefined, gone: () => undefined }, 'artifact');
    const preferences = windows[0]!.options['webPreferences'] as Record<string, unknown>;
    expect(preferences).toMatchObject({ partition: 'artifact-preview', sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, devTools: false, additionalArguments: ['--damocles-artifact-check'] });
    expect(String(preferences['preload'])).toMatch(/preload-artifact\.js$/);
    const printToPDF = vi.fn(async () => Buffer.from('%PDF-1.7'));
    windows[0]!.contents['printToPDF'] = printToPDF;
    expect(Buffer.from(await page.pdf()).toString()).toBe('%PDF-1.7');
    expect(printToPDF).toHaveBeenCalledWith({ printBackground: true, preferCSSPageSize: true });
    page.close();
  });

  it("prints a sized page on exactly one page of the size, in inches at 96 CSS px each, with no margins, the page's own page size or tags", async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    const printToPDF = vi.fn(async () => Buffer.from('%PDF-1.7'));
    windows[0]!.contents['printToPDF'] = printToPDF;
    await page.pdf({ width: 390, height: 16_384 });
    expect(printToPDF).toHaveBeenCalledWith({
      printBackground: true,
      preferCSSPageSize: false,
      pageSize: { width: 390 / 96, height: 16_384 / 96 },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      pageRanges: '1',
      generateTaggedPDF: false,
      generateDocumentOutline: false,
    });
    page.close();
  });

  it("scans in one script of a world of its own, axe-core's source then the scan, keeping serious and critical WCAG A and AA rules", async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-artifact://abc', 1280, { consoleError: () => undefined, gone: () => undefined }, 'artifact');
    const scan = vi.fn(async () => [{ id: 'color-contrast' }]);
    windows[0]!.contents['executeJavaScriptInIsolatedWorld'] = scan;
    expect(await page.axe()).toEqual([{ id: 'color-contrast' }]);
    const [world, scripts] = scan.mock.calls[0] as unknown as [number, { code: string }[]];
    expect(world).toBe(1003);
    expect(scripts).toHaveLength(1);
    const { default: axe } = await import('axe-core');
    expect(scripts[0]!.code.startsWith(axe.source)).toBe(true);
    expect(scripts[0]!.code).toContain(`values: ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]`);
    // the scan after axe's source, run against a stand-in axe: kept impacts only, each answer bounded before it leaves the world
    const run = vi.fn(async () => ({
      violations: [
        { id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', nodes: Array.from({ length: 8 }, (_, index) => ({ target: [`#b${index}`] })) },
        { id: 'region', impact: 'moderate', help: 'All page content should be contained by landmarks', nodes: [{ target: ['main'] }] },
        { id: 'x'.repeat(100), impact: 'serious', help: 'h'.repeat(1000), nodes: [{ target: [['my-widget', 'button']] }] },
      ],
    }));
    const scanned = await (new Function('axe', 'document', `return ${scripts[0]!.code.slice(axe.source.length + 2)}`) as (axe: unknown, document: unknown) => Promise<unknown>)({ run }, 'the document');
    expect(run).toHaveBeenCalledWith('the document', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations'], iframes: false, elementRef: false });
    expect(scanned).toEqual([
      { id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', selectors: ['#b0', '#b1', '#b2', '#b3', '#b4'] },
      { id: 'x'.repeat(65), impact: 'serious', help: 'h'.repeat(400), selectors: ['my-widget button'] },
    ]);
    page.close();
  });
});

describe('the export page target', () => {
  const html = new TextEncoder().encode('<!doctype html><html data-damocles-state="empty"><body>Cart</body></html>');
  const exportPage = { authority: 'ssh+h1', html };

  it('loads core-built bytes served from memory on the design scheme in a design page with the screen media, named only to its handler while it runs', async () => {
    const { runner, pages, sheets } = harness({ hold: true, contentHeight: 2400 });
    const rendered = runner.exportPng(exportPage, 768, new AbortController().signal);
    await flush();
    const page = pages[0]!;
    expect(page.kind).toBe('design');
    expect(page.state).toBeUndefined();
    expect(page.origin).toMatch(/^damocles-design:\/\/[0-9a-f]{32}$/);
    const token = page.origin.slice('damocles-design://'.length);
    expect(runner.exportPageOf(token)).toBe(exportPage);
    expect(runner.targetOf(token)).toBeUndefined();
    expect(runner.artifactTargetOf(token)).toBeUndefined();
    expect(page.media[0]).toMatchObject({ media: 'screen' });
    page.release();
    expect(await rendered).toMatchObject({ cssHeight: 2400, contentHeight: 2400, cut: false });
    expect(page.loads).toEqual([`${page.origin}/${EXPORT_PAGE_FILE}`]);
    // the page carries its own state's sheet, so the run hides no state's blocks
    expect(sheets).toEqual(['html { scrollbar-width: none !important; }']);
    expect(page.fullShots).toEqual([[768, 2400]]);
    expect(page.closed).toBe(1);
    expect(runner.exportPageOf(token)).toBeUndefined();
  });

  it('cuts a page taller than 16,384 px there and says so', async () => {
    const { runner, pages } = harness({ contentHeight: 30_000 });
    const image = await runner.exportPng(exportPage, 390, new AbortController().signal);
    expect(image).toMatchObject({ cssHeight: MAX_EXPORT_HEIGHT, contentHeight: 30_000, cut: true });
    expect(pngSize(image.png)).toEqual({ width: 390, height: MAX_EXPORT_HEIGHT });
    expect(pages[0]!.sizes.at(-1)).toEqual([390, MAX_EXPORT_HEIGHT]);
  });

  it('prints an export page as one PDF page W wide and as tall as its content, under the screen media, with its own state sheet', async () => {
    const { runner, pages, sheets } = harness({ contentHeight: 2400 });
    const printed = await runner.exportPdf(exportPage, 768, new AbortController().signal);
    expect(printed).toMatchObject({ cssHeight: 2400, contentHeight: 2400, cut: false });
    expect(new TextDecoder().decode(printed.pdf)).toBe('%PDF-1.4 page');
    const page = pages[0]!;
    expect(page.kind).toBe('design');
    expect(page.media[0]).toMatchObject({ media: 'screen' });
    expect(page.loads).toEqual([`${page.origin}/${EXPORT_PAGE_FILE}`]);
    expect(sheets).toEqual(['html { scrollbar-width: none !important; }']);
    expect(page.sizes.at(-1)).toEqual([768, 2400]);
    expect(page.pdfs).toEqual([{ width: 768, height: 2400 }]);
    expect(page.closed).toBe(1);
  });

  it('prints a page taller than 16,384 px on a page cut there, and says so', async () => {
    const { runner, pages } = harness({ contentHeight: 30_000 });
    expect(await runner.exportPdf(exportPage, 390, new AbortController().signal)).toMatchObject({ cssHeight: MAX_EXPORT_HEIGHT, contentHeight: 30_000, cut: true });
    expect(pages[0]!.pdfs).toEqual([{ width: 390, height: MAX_EXPORT_HEIGHT }]);
    const short = harness({ contentHeight: 0 });
    expect(await short.runner.exportPdf(exportPage, 390, new AbortController().signal)).toMatchObject({ cssHeight: 1, cut: false });
  });

  it('refuses a PDF width outside the render range before opening a page', async () => {
    const { runner, pages } = harness();
    await expect(runner.exportPdf(exportPage, 5000, new AbortController().signal)).rejects.toThrow(/Not a page width/);
    expect(pages).toHaveLength(0);
  });

  it('refuses a width outside the render range before opening a page, and an aborted export opens none', async () => {
    const { runner, pages } = harness();
    await expect(runner.exportPng(exportPage, 100, new AbortController().signal)).rejects.toThrow(/Not a page width/);
    const aborted = new AbortController();
    aborted.abort(new Error('Cancel'));
    await expect(runner.exportPng(exportPage, 390, aborted.signal)).rejects.toThrow('Cancel');
    expect(pages).toHaveLength(0);
  });
});

describe('the full-height shot', () => {
  // each slice's PNG is its index as text, decoding to a bitmap filled with index + 1
  function sliceImages(width: number, broken?: number): { decoded: number[] } {
    const decoded: number[] = [];
    nativeImages.createFromBuffer.mockImplementation((bytes: Buffer) => {
      const slice = Number(bytes.toString());
      const height = slice === broken ? 1 : Math.min(4096, 9000 - slice * 4096);
      decoded.push(slice);
      return { getSize: () => ({ width, height }), toBitmap: () => Buffer.alloc(width * height * 4, slice + 1) };
    });
    return { decoded };
  }

  it('captures 4,096 px clip slices of the laid-out window at scale 1, never scrolling, and joins their bitmaps into one PNG', async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    let attached = false;
    let shot = 0;
    const sendCommand = vi.fn(async () => ({ data: Buffer.from(String(shot++)).toString('base64') }));
    windows[0]!.contents['debugger'] = { isAttached: () => attached, attach: vi.fn(() => { attached = true; }), sendCommand };
    const { decoded } = sliceImages(390);
    const joined = new Uint8Array([0x89, 0x50]);
    nativeImages.createFromBitmap.mockImplementation(() => ({ toPNG: () => Buffer.from(joined) }));
    expect(new Uint8Array(await page.fullShot(390, 9000))).toEqual(joined);
    expect(sendCommand.mock.calls).toEqual([
      ['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 390, height: 4096, scale: 1 } }],
      ['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 4096, width: 390, height: 4096, scale: 1 } }],
      ['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 8192, width: 390, height: 808, scale: 1 } }],
    ]);
    expect(decoded).toEqual([0, 1, 2]);
    const [bitmap, size] = nativeImages.createFromBitmap.mock.calls[0] as [Buffer, { width: number; height: number }];
    expect(size).toEqual({ width: 390, height: 9000 });
    expect(bitmap.byteLength).toBe(390 * 9000 * 4);
    // each slice's rows land at its own top, in order
    expect([bitmap[0], bitmap[390 * 4096 * 4 - 1], bitmap[390 * 4096 * 4], bitmap[390 * 8192 * 4], bitmap.at(-1)]).toEqual([1, 1, 2, 3, 3]);
    page.close();
  });

  it('fails a shot one of whose slices decodes to another size', async () => {
    windows.length = 0;
    const page = openOffscreenPage('damocles-design://abc', 390, { consoleError: () => undefined, gone: () => undefined }, 'design');
    let shot = 0;
    windows[0]!.contents['debugger'] = { isAttached: () => true, attach: vi.fn(), sendCommand: vi.fn(async () => ({ data: Buffer.from(String(shot++)).toString('base64') })) };
    sliceImages(390, 1);
    await expect(page.fullShot(390, 9000)).rejects.toThrow('A slice of the capture is 390 × 1 px, not 390 × 4096 px');
    page.close();
  });
});
