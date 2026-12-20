// Design renders for core (PD-14, PD-41, docs/invariants.md "Design mode" D85): main queues and bounds the runs; each is one
// offscreen window of the design renderer process with an origin of its own, as contained as a preview view.
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserWindow, nativeImage } from 'electron';
import { ARTIFACT_CHECK_PAGE_MS, ARTIFACT_CHECK_SETTLE_MS, AXE_RULE_TAGS, KEPT_AXE_IMPACTS, MAX_AXE_HELP_CHARS, MAX_AXE_SELECTOR_CHARS, MAX_AXE_SELECTORS, MAX_AXE_VIOLATIONS, type ArtifactRender, type ArtifactRenderRequest as ArtifactFrameRequest } from '../../../shared/artifact-check';
import {
  DEFAULT_RENDER_MEDIA,
  imageSize,
  MAX_CONSOLE_ERRORS,
  MAX_EXPORT_HEIGHT,
  MAX_FULL_PAGE_FRAMES,
  MAX_OVERFLOWING,
  MAX_PROBE_ELEMENTS,
  MAX_PROBE_LINE_CHARS,
  MAX_PROBE_PX,
  MAX_PROBE_WIDTHS,
  MAX_RENDER_HEIGHT,
  MAX_RENDER_IMAGE_SIDE,
  MAX_RENDER_WIDTH,
  MIN_RENDER_WIDTH,
  MAX_QUEUED_RUNS_PER_AUTHORITY,
  MAX_RENDER_SCALE,
  RENDER_FRAME_HEIGHT,
  RUN_TIMEOUT_MS,
  renderScale,
  SETTLE_TIMEOUT_MS,
  STABLE_FRAME_TIMEOUT_MS,
  SWEEP_FROM,
  SWEEP_STEP,
} from '../../../shared/design-render';
import { DESIGN_NAME } from '../../../shared/design-paths';
import { visibleLines, visibleText } from '../../../shared/visible-text';
import { MAX_IMAGE_BASE64_LENGTH } from '../../../shared/types/content';
import { MAX_ARTIFACT_THUMBNAIL_HEIGHT, MAX_ARTIFACT_THUMBNAIL_WIDTH } from '../../../shared/types/artifacts';
import { describeJourneyTarget, MAX_JOURNEY_OUTLINE_CHARS, parseJourneySteps } from '../../../shared/design-journey';
import type { DesignCapture, DesignJourneyRun, DesignOverflowingElement, DesignProbeElement, DesignProbeResult, DesignProbeWidth, DesignRender, DesignRenderFrame, DesignRenderMedia, DesignRenderRequest, JourneyStep } from '../../../shared/types/design';
import { ARTIFACT_CHECK_SWITCH } from '../../preload/artifact-page-channels';
import { keptConsoleError, missingAssetLine } from '../artifacts/artifact-console';
import { ARTIFACT_PARTITION, type ArtifactViewTarget } from '../artifacts/artifact-session';
import { ARTIFACT_SCHEME, DESIGN_SCHEME } from '../protocol';
import { registerLockedContents } from '../security';
import { runJourney, untilAborted, type JourneyCdpMethod } from './design-journey';
import type { PageKind, PdfPageSize } from './design-renderer-protocol';
import { DESIGN_PARTITION, EXPORT_PAGE_FILE, type DesignViewTarget } from './design-session';

export const MAX_CONCURRENT_RUNS = 2;
// a core, a remote one included, queues at most this many runs behind the running ones; one past it is refused
export { MAX_QUEUED_RUNS_PER_AUTHORITY };
export const MAX_PROBE_OUTPUT_CHARS: number = 64 * 1024;
const MAX_ATTRIBUTE_CHARS = 120;
// a world of the runner's own, apart from Electron's (999) and the preview's (1001)
const RUNNER_WORLD_ID = 1002;
// the accessibility scan's own world, so nothing the page or the runner evaluates shares its globals or its result
const AXE_WORLD_ID = 1003;

/** The CDP methods a run sends: a journey's, and the media emulation every run pins. */
export type RunnerCdpMethod = JourneyCdpMethod | 'Emulation.setEmulatedMedia';

/** A screenshot's clip offset in CSS px of the document, and its encoding; absent, the top left as PNG. */
export interface ShotOptions {
  readonly x?: number;
  readonly y?: number;
  readonly format?: 'png' | 'jpeg';
  /** JPEG only, 1 to 100. */
  readonly quality?: number;
}

/** One run's page: an offscreen window main drives; every read of it is page-influenced. */
export interface RunnerPage {
  load(url: string): Promise<void>;
  /** CSS px; the window's content area. */
  resize(width: number, height: number): Promise<void>;
  insertCss(css: string): Promise<void>;
  /** Runs `code` in the runner's isolated world and returns its completion value. */
  evaluate(code: string): Promise<unknown>;
  /** The overflow sweep (`sweepPage`) run where the page lives, so a width costs no round trip through main. */
  sweep(widths: readonly number[], height: number): Promise<unknown>;
  /** An image of the clip, `scale` device px per CSS px; a PNG of the top left unless `options` says otherwise. */
  screenshot(width: number, height: number, scale: number, options?: ShotOptions): Promise<Uint8Array>;
  /** One PNG of the window's top `width` × `height` CSS px at scale 1; the window must already be at least that tall. */
  fullShot(width: number, height: number): Promise<Uint8Array>;
  /**
   * The page printed by Chromium (webContents.printToPDF) with its backgrounds: with `size`, on one page of that size with no
   * margins and in the run's emulated media; without, sized and styled by the page's print styles.
   */
  pdf(size?: PdfPageSize): Promise<Uint8Array>;
  /** A CDP command on the page's own webContents, through its debugger; the answer is the page's. */
  cdp(method: RunnerCdpMethod, params: Record<string, unknown>): Promise<unknown>;
  /** axe-core's serious and critical violations of the page, scanned in an isolated world of their own (AXE_SCAN). */
  axe(): Promise<unknown>;
  close(): void;
}

export interface RunnerPageEvents {
  readonly consoleError: (text: string) => void;
  // the renderer ended or the window was destroyed under the run
  readonly gone: (reason: string) => void;
}

export interface DesignRunnerDeps {
  // a page in the design renderer process (design-renderer-host.ts), whose session holds the preview's containment
  // `state`: an artifact check's saved state snapshot, `[key, json][]`, which its check-mode preload reads; required, so no
  // wrapper can drop it
  readonly openPage: (origin: string, width: number, events: RunnerPageEvents, kind: PageKind, state: readonly (readonly [string, string])[] | undefined) => RunnerPage;
  readonly log: (line: string) => void;
  // every run's bound from its slot, RUN_TIMEOUT_MS unless set
  readonly timeoutMs?: number;
  readonly stableMs?: number;
  // an artifact check's wait after the load, ARTIFACT_CHECK_SETTLE_MS unless set
  readonly checkSettleMs?: number;
}

export interface CaptureRequest {
  readonly relPath: string;
  readonly width: number;
  readonly state: string | null;
  readonly scale: number;
}

export interface JourneyRequest {
  readonly relPath: string;
  readonly widths: readonly number[];
  readonly state: string | null;
  readonly steps: readonly JourneyStep[];
  // a DOM outline of each page where its run ended, for a model that reads no images
  readonly outline: boolean;
}

export interface RenderRequest extends DesignRenderRequest {
  readonly relPath: string;
}

/** An artifact page rendered for an export: at `width` CSS px with `css` (the window's page sheet) and `media` pinned. */
export interface ArtifactRenderRequest {
  readonly width: number;
  readonly css: string;
  readonly media: DesignRenderMedia;
}

/** A PNG of an artifact page: `cssHeight` of its `contentHeight` CSS px, `leftOut` the height below the image. */
export interface ArtifactImage {
  readonly png: Uint8Array;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly contentHeight: number;
  readonly leftOut: number;
}

/** An artifact page checked with `css` (the window's page sheet) and `media` pinned, its check-mode preload reading `state`, `[key, json][]`. */
export interface ArtifactCheckRequest {
  readonly css: string;
  readonly media: DesignRenderMedia;
  readonly state: readonly (readonly [string, string])[];
}

/**
 * What a check collected, all hostile until main's parse (artifact-check-parse.ts): the page's console errors, uncaught
 * exceptions and scheme 404s; then, unless it timed out, the thumbnail's 480 × 300 PNG frame and the scan's answer, absent
 * when the scan failed.
 */
export interface ArtifactCheckRun {
  readonly lines: readonly string[];
  readonly violations?: unknown;
  readonly frame?: Uint8Array;
  readonly timedOut?: true;
}

/** An artifact page rendered for the model: `css` (the window's page sheet) with the request's media and encoding, its check-mode preload reading `state`. */
export interface ArtifactFrameRenderRequest extends ArtifactFrameRequest {
  readonly css: string;
  readonly state: readonly (readonly [string, string])[];
}

/** A standalone page core built for an export, served from main's memory; `authority` is that core's, whose queue it waits in. */
export interface ExportPageTarget {
  readonly authority: string;
  readonly html: Uint8Array;
}

/** An export page rendered as one PNG; `cut` when its content passed MAX_EXPORT_HEIGHT, where the image stops. */
export interface ExportPageImage {
  readonly png: Uint8Array;
  readonly cssHeight: number;
  readonly contentHeight: number;
  readonly cut: boolean;
}

/** An export page printed as one PDF page `cssHeight` CSS px high; `cut` when its content passed MAX_EXPORT_HEIGHT, where the page stops. */
export interface ExportPagePdf {
  readonly pdf: Uint8Array;
  readonly cssHeight: number;
  readonly contentHeight: number;
  readonly cut: boolean;
}

/** What a run loads: a design's file, an artifact's page through its host chat, or an export page. */
export type RunTarget =
  | { readonly kind: 'design'; readonly target: DesignViewTarget }
  | { readonly kind: 'artifact'; readonly target: ArtifactViewTarget }
  | { readonly kind: 'page'; readonly target: ExportPageTarget };

const ARTIFACT_PAGE = 'index.html';

// Runs in AXE_WORLD_ID after axe-core's source: the page's scripts cannot reach this world's axe, its options or its answer.
// The answer is bounded here and parsed as hostile in main.
const AXE_SCAN = `(async () => {
  const kept = ${JSON.stringify(KEPT_AXE_IMPACTS)};
  const result = await axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(AXE_RULE_TAGS)} }, resultTypes: ['violations'], iframes: false, elementRef: false });
  return result.violations.filter((rule) => kept.includes(rule.impact)).slice(0, ${4 * MAX_AXE_VIOLATIONS}).map((rule) => ({
    id: String(rule.id).slice(0, 65),
    impact: rule.impact,
    help: String(rule.help).slice(0, ${2 * MAX_AXE_HELP_CHARS}),
    selectors: rule.nodes.slice(0, ${MAX_AXE_SELECTORS}).map((node) => [node.target].flat(Infinity).map(String).join(' ').slice(0, ${2 * MAX_AXE_SELECTOR_CHARS})),
  }));
})()`;
// The thumbnail's frame: the top of the check's window at a desktop width, scaled to the largest thumbnail core stores.
const THUMBNAIL_FRAME_WIDTH = 1280;
const THUMBNAIL_FRAME = {
  width: THUMBNAIL_FRAME_WIDTH,
  height: (THUMBNAIL_FRAME_WIDTH * MAX_ARTIFACT_THUMBNAIL_HEIGHT) / MAX_ARTIFACT_THUMBNAIL_WIDTH,
  scale: MAX_ARTIFACT_THUMBNAIL_WIDTH / THUMBNAIL_FRAME_WIDTH,
} as const;

/** A page that passed its own bound, counted from its load; an artifact check answers what it collected instead of failing. */
class PageTimedOut extends Error {}

export interface ProbeRequest {
  readonly relPath: string;
  readonly widths: readonly number[];
  readonly state: string | null;
  // the sweep's last width, the design's widest breakpoint
  readonly sweepTo?: number;
}

// The page's own, but scrollbars are overlays on the devices a design targets, so none takes layout width here.
function runSheet(state: string | null): string {
  const shown = state ?? 'default';
  if (!DESIGN_NAME.test(shown)) throw new Error('Not a state name');
  return `html { scrollbar-width: none !important; }\nhtml [data-ds-state-only]:not([data-ds-state-only~="${shown}"]) { display: none !important; }`;
}

// An export page carries its own state's sheet, so its run adds only runSheet's scrollbar rule.
const EXPORT_SHEET = 'html { scrollbar-width: none !important; }';
// A full-height capture's slices, each a clip of the laid-out window (docs/invariants.md D85 "Measurements").
const FULL_SHOT_SLICE = 4096;
// printToPDF sizes pages in inches
const CSS_PX_PER_INCH = 96;

// The root's scrollHeight is never below the viewport, so the content's own height comes from the root's box and the body's
// scroll height.
const CONTENT_HEIGHT = 'Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, document.body ? document.body.scrollHeight : 0))';
const MEASURE = `[${CONTENT_HEIGHT}, document.documentElement.scrollWidth, document.documentElement.clientWidth]`;
// tags outside this alphabet (<o:p>, <x_y>) are named by this placeholder, so one odd tag never fails the probe
const TAG = /^[a-z][a-z0-9-]{0,31}$/;
const OTHER_TAG = 'element';
// the share of the 64 KiB answer the overflow list may use: 8 items of three 120-character strings, escaped
const OVERFLOW_BUDGET_CHARS = 8 * 1024;

// Runs in the runner's own world, so the page's scripts cannot reach its globals; the result is bounded here and parsed as hostile in main.
const PROBE_SCRIPT = `(() => {
  const root = document.documentElement;
  const cw = root.clientWidth;
  const cut = (value) => (value === null ? null : String(value).slice(0, ${MAX_ATTRIBUTE_CHARS}));
  const tag = (el) => { const name = el.tagName.toLowerCase(); return ${TAG}.test(name) ? name : '${OTHER_TAG}'; };
  const out = { h: ${CONTENT_HEIGHT}, sw: root.scrollWidth, cw, els: [], over: [] };
  // the overflow list's share is held back first, so the whole answer stays within the bound main enforces
  let size = ${OVERFLOW_BUDGET_CHARS};
  for (const el of document.querySelectorAll('[data-ds-component],[data-ds-variant],[data-ds-bind]')) {
    if (out.els.length >= ${MAX_PROBE_ELEMENTS}) break;
    const box = el.getBoundingClientRect();
    const visible = box.width > 0 && box.height > 0 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const item = [tag(el), cut(el.getAttribute('id')), cut(el.getAttribute('data-ds-component')), cut(el.getAttribute('data-ds-variant')), cut(el.getAttribute('data-ds-bind')), box.x, box.y + window.scrollY, box.width, box.height, visible];
    size += JSON.stringify(item).length;
    if (size > ${MAX_PROBE_OUTPUT_CHARS - 1024}) break;
    out.els.push(item);
  }
  if (root.scrollWidth > cw && document.body) {
    const marked = new Set();
    let scanned = 0;
    let overSize = 0;
    for (const el of document.body.getElementsByTagName('*')) {
      if (++scanned > 20000 || out.over.length >= ${MAX_OVERFLOWING}) break;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.right <= cw + 0.5) continue;
      const nested = el.parentElement !== null && marked.has(el.parentElement);
      marked.add(el);
      if (nested) continue;
      const className = typeof el.className === 'string' ? el.className.trim().split(/\\s+/)[0] : '';
      const item = [tag(el), cut(el.getAttribute('id')), cut(className || null), cut(el.getAttribute('data-ds-component')), box.width];
      overSize += JSON.stringify(item).length;
      if (overSize > ${OVERFLOW_BUDGET_CHARS}) break;
      out.over.push(item);
    }
  }
  return JSON.stringify(out);
})()`;

// Playwright's `animations: 'disabled'`: fonts and images first, then every Web Animation (CSS ones included) finished when
// it ends, cancelled when it never does, then two frames; each wait shares one bound, so the whole answers within it.
const SETTLE_SCRIPT = `(async () => {
  const deadline = Date.now() + ${SETTLE_TIMEOUT_MS};
  const bounded = (work) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())))]);
  await bounded(document.fonts.ready);
  await bounded(Promise.all(Array.from(document.images, (image) => image.decode().catch(() => undefined))));
  for (const animation of document.getAnimations()) {
    try {
      const end = animation.effect ? animation.effect.getComputedTiming().endTime : Infinity;
      if (Number.isFinite(end)) animation.finish();
      else animation.cancel();
    } catch {}
  }
  const frame = () => bounded(new Promise((resolve) => requestAnimationFrame(() => resolve(true))));
  await frame();
  await frame();
  return true;
})()`;
// one animation frame, or 100 ms when the window paints none
const NEXT_FRAME = 'new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 100); })';
// A resize reaches the page apart from the evaluate after it, so a width's measure waits a frame at a time, at most
// SWEEP_WIDTH_FRAMES, until the page has the width; the answer's innerWidth says whether it did, its last entry how many
// frames it waited.
export const SWEEP_WIDTH_FRAMES = 10;
const sweepMeasure = (width: number): string => `(async () => {
  let frames = 0;
  for (; innerWidth !== ${width} && frames < ${SWEEP_WIDTH_FRAMES}; frames++) await ${NEXT_FRAME};
  return [document.documentElement.scrollWidth, document.documentElement.clientWidth, innerWidth, frames];
})()`;
// the stable-frame comparison's frames, a quarter of a CSS px each, enough to see a moving pixel block and cheap to compare
const STABLE_SCALE = 0.25;
// the settle script's own bound, plus what its last frames and the IPC round trip may add
const SETTLE_ANSWER_MS = SETTLE_TIMEOUT_MS + 1000;

const selectorBoxScript = (selector: string): string => `(() => {
  let found;
  try { found = document.querySelectorAll(${JSON.stringify(selector)}); } catch { return 'invalid'; }
  if (found.length === 0) return 'none';
  const element = found[0];
  element.scrollIntoView({ block: 'start', inline: 'nearest' });
  const box = element.getBoundingClientRect();
  return [box.left + scrollX, box.top + scrollY, box.width, box.height, scrollY];
})()`;

/** The media features of `media` as `Emulation.setEmulatedMedia` takes them. */
export function mediaFeatures(media: DesignRenderMedia): { name: string; value: string }[] {
  return [
    { name: 'prefers-color-scheme', value: media.colorScheme },
    { name: 'prefers-reduced-motion', value: media.reducedMotion },
    { name: 'forced-colors', value: media.forcedColors },
    { name: 'prefers-contrast', value: media.contrast },
    { name: 'prefers-reduced-transparency', value: media.reducedTransparency },
  ];
}

/** A clip of the document in CSS px. */
interface Clip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The clip split into frames of at most RENDER_FRAME_HEIGHT CSS px, at most MAX_FULL_PAGE_FRAMES of them. */
export function framesOf(clip: Clip): Clip[] {
  const frames: Clip[] = [];
  for (let top = 0; top < clip.height && frames.length < MAX_FULL_PAGE_FRAMES; top += RENDER_FRAME_HEIGHT) {
    frames.push({ x: clip.x, y: clip.y + top, width: clip.width, height: Math.min(RENDER_FRAME_HEIGHT, clip.height - top) });
  }
  return frames;
}

/**
 * The selector box script's answer, parsed as hostile: a clip within the viewport the script scrolled to, in CSS px of the
 * document (a capture shows nothing outside the viewport), and the box's bottom.
 */
function selectorClip(raw: unknown, selector: string, width: number, windowHeight: number): { readonly clip: Clip; readonly bottom: number } {
  if (raw === 'invalid') throw new Error(`${JSON.stringify(selector)} is not a CSS selector.`);
  if (raw === 'none') throw new Error(`No element matches the selector ${JSON.stringify(selector)}.`);
  if (!Array.isArray(raw) || raw.length !== 5) throw new Error('The page returned a malformed box');
  const [left, top, boxWidth, boxHeight, scrolled] = raw.map((value) => clampNumber(value, -MAX_PROBE_PX, MAX_PROBE_PX)) as [number, number, number, number, number];
  // every frame's top stays within the answer's bound
  const viewTop = Math.min(Math.max(0, scrolled), MAX_PROBE_PX - MAX_RENDER_HEIGHT);
  const x = Math.max(0, Math.min(width - 1, left));
  const y = Math.max(viewTop, Math.min(viewTop + windowHeight - 1, top));
  const clip = { x, y, width: Math.min(width - x, boxWidth - (x - left)), height: Math.min(viewTop + windowHeight - y, boxHeight - (y - top)) };
  if (clip.width < 1 || clip.height < 1) throw new Error(`The element ${JSON.stringify(selector)} matches has no box to capture.`);
  return { clip, bottom: Math.min(MAX_PROBE_PX, Math.max(0, top + boxHeight)) };
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);

const MAX_OUTLINE_NODES = 400;
// Runs in the runner's own world; a hidden element is listed but not entered, and the answer is bounded here and in main.
const OUTLINE_SCRIPT = `(() => {
  const lines = [];
  let size = 0;
  const skipped = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD', 'META', 'LINK']);
  const quote = (text) => JSON.stringify(text.replace(/\\s+/g, ' ').trim().slice(0, 80));
  const walk = (element, depth) => {
    if (lines.length >= ${MAX_OUTLINE_NODES} || depth > 16 || skipped.has(element.tagName)) return;
    const name = element.tagName.toLowerCase();
    const box = element.getBoundingClientRect();
    const shown = box.width > 0 && box.height > 0 && element.checkVisibility({ visibilityProperty: true });
    const own = Array.from(element.childNodes).filter((node) => node.nodeType === 3).map((node) => node.textContent).join(' ');
    const parts = ['  '.repeat(depth) + (${TAG}.test(name) ? name : '${OTHER_TAG}')];
    for (const attribute of ['role', 'aria-label', 'placeholder', 'type']) {
      const value = element.getAttribute(attribute);
      if (value !== null) parts.push(attribute + '=' + quote(value));
    }
    if (own.trim() !== '') parts.push(quote(own));
    if ('value' in element && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) parts.push('value=' + quote(String(element.value)));
    if (!shown) parts.push('(hidden)');
    const line = parts.join(' ');
    if (size + line.length + 1 > ${MAX_JOURNEY_OUTLINE_CHARS}) return;
    size += line.length + 1;
    lines.push(line);
    if (shown) for (const child of element.children) walk(child, depth + 1);
  };
  if (document.body) walk(document.body, 0);
  return lines.join('\\n');
})()`;

/** The isolated world's outline, parsed as hostile: a bounded string, shown with its controls escaped. */
export function parseOutline(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > MAX_JOURNEY_OUTLINE_CHARS) throw new Error('The page returned a malformed outline');
  return visibleLines(raw).slice(0, MAX_JOURNEY_OUTLINE_CHARS);
}

const clampNumber = (value: unknown, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('The page returned a malformed probe');
  return Math.min(max, Math.max(min, Math.round(value)));
};
const optionalText = (value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error('The page returned a malformed probe');
  return visibleText(value).slice(0, MAX_ATTRIBUTE_CHARS);
};

function describe(tag: string, id: string | null, className: string | null, component: string | null): string {
  return `<${tag}${id ? `#${id}` : ''}${className ? `.${className}` : ''}${component ? ` data-ds-component="${component}"` : ''}>`.slice(0, MAX_PROBE_LINE_CHARS);
}

/** The isolated world's answer, parsed as hostile: a bounded string, then each field typed and clamped. */
export function parseProbeOutput(raw: unknown, width: number): DesignProbeWidth {
  if (typeof raw !== 'string' || raw.length > MAX_PROBE_OUTPUT_CHARS) throw new Error('The page returned a malformed probe');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('The page returned a malformed probe');
  }
  if (typeof data !== 'object' || data === null) throw new Error('The page returned a malformed probe');
  const { h, sw, cw, els, over } = data as Record<string, unknown>;
  if (!Array.isArray(els) || els.length > MAX_PROBE_ELEMENTS || !Array.isArray(over) || over.length > MAX_OVERFLOWING) throw new Error('The page returned a malformed probe');
  const tagOf = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('The page returned a malformed probe');
    return TAG.test(value) ? value : OTHER_TAG;
  };
  const elements: DesignProbeElement[] = els.map((item: unknown) => {
    if (!Array.isArray(item) || item.length !== 10 || typeof item[9] !== 'boolean') throw new Error('The page returned a malformed probe');
    return {
      tag: tagOf(item[0]),
      id: optionalText(item[1]),
      component: optionalText(item[2]),
      variant: optionalText(item[3]),
      bind: optionalText(item[4]),
      rect: { x: clampNumber(item[5], -MAX_PROBE_PX, MAX_PROBE_PX), y: clampNumber(item[6], -MAX_PROBE_PX, MAX_PROBE_PX), w: clampNumber(item[7], 0, MAX_PROBE_PX), h: clampNumber(item[8], 0, MAX_PROBE_PX) },
      visible: item[9],
    };
  });
  const overflowing: DesignOverflowingElement[] = over.map((item: unknown) => {
    if (!Array.isArray(item) || item.length !== 5) throw new Error('The page returned a malformed probe');
    return { element: describe(tagOf(item[0]), optionalText(item[1]), optionalText(item[2]), optionalText(item[3])), width: clampNumber(item[4], 0, MAX_PROBE_PX) };
  });
  const scrollWidth = clampNumber(sw, 0, MAX_PROBE_PX);
  const clientWidth = clampNumber(cw, 0, MAX_PROBE_PX);
  return { width, contentHeight: clampNumber(h, 0, MAX_PROBE_PX), scrollWidth, clientWidth, overflow: scrollWidth > clientWidth, overflowing, elements };
}

function parseMeasure(raw: unknown): { height: number; scrollWidth: number; clientWidth: number } {
  if (!Array.isArray(raw) || raw.length !== 3) throw new Error('The page returned a malformed measure');
  return { height: clampNumber(raw[0], 0, MAX_PROBE_PX), scrollWidth: clampNumber(raw[1], 0, MAX_PROBE_PX), clientWidth: clampNumber(raw[2], 0, MAX_PROBE_PX) };
}

/** The sweep's widths: SWEEP_FROM to `to` in SWEEP_STEP steps, `to` itself last. */
export function sweepWidths(to: number): number[] {
  const widths: number[] = [];
  for (let width = SWEEP_FROM; width <= to; width = width === to ? width + 1 : Math.min(width + SWEEP_STEP, to)) widths.push(width);
  return widths;
}

// A width's answer `[scrollWidth, clientWidth, innerWidth, frames]` as parseSweep reads it; undefined unless four finite
// numbers. sweepPage stops on this same innerWidth, so the sweep ends exactly where the parse fails.
const sweepAnswer = (answer: unknown): readonly [number, number, number, number] | undefined => {
  const values: unknown[] = Array.isArray(answer) && answer.length === 4 ? Array.from(answer as unknown[]) : [];
  if (values.length !== 4 || !values.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined;
  const [scrollWidth, clientWidth, innerWidth, frames] = values as [number, number, number, number];
  return [clampNumber(scrollWidth, 0, MAX_PROBE_PX), clampNumber(clientWidth, 0, MAX_PROBE_PX), clampNumber(innerWidth, 0, MAX_PROBE_PX), frames];
};

/**
 * The overflow sweep: each width in turn, the window resized to it at `height` and measured in the runner's world,
 * `[scrollWidth, clientWidth, innerWidth, frames]`; it stops after a width the page did not take.
 */
export async function sweepPage(page: Pick<RunnerPage, 'resize' | 'evaluate'>, widths: readonly number[], height: number): Promise<unknown[]> {
  const answers: unknown[] = [];
  for (const width of widths) {
    await page.resize(width, height);
    const answer = await page.evaluate(sweepMeasure(width));
    answers.push(answer);
    if (sweepAnswer(answer)?.[2] !== width) break;
  }
  return answers;
}

/**
 * The sweep's answer, parsed as hostile: the widths at which the page scrolls sideways and how wide it is there, and the
 * frames its measures waited in all.
 */
export function parseSweep(raw: unknown, widths: readonly number[]): { overflowAt: { width: number; scrollWidth: number }[]; frames: number } {
  if (!Array.isArray(raw) || raw.length > widths.length) throw new Error('The page returned a malformed sweep');
  const overflowAt: { width: number; scrollWidth: number }[] = [];
  let frames = 0;
  // an index loop, since forEach skips the holes a structured clone keeps
  for (let index = 0; index < raw.length; index++) {
    const answer = sweepAnswer(raw[index]);
    if (!answer || !Number.isInteger(answer[3]) || answer[3] < 0 || answer[3] > SWEEP_WIDTH_FRAMES) throw new Error('The page returned a malformed sweep');
    const [scrollWidth, clientWidth, innerWidth, waited] = answer;
    const width = widths[index]!;
    if (innerWidth !== width) throw new Error(`The page did not take the sweep's width of ${width} px (it measured ${innerWidth} px)`);
    if (scrollWidth > clientWidth) overflowAt.push({ width, scrollWidth });
    frames += waited;
  }
  if (raw.length !== widths.length) throw new Error('The page returned a malformed sweep');
  return { overflowAt, frames };
}

const MAX_SHRINKS = 3;
const base64Length = (bytes: Uint8Array): number => Math.ceil(bytes.byteLength / 3) * 4;

interface Run {
  readonly controller: AbortController;
  page: RunnerPage | undefined;
}

export class DesignRunner {
  private readonly deps: DesignRunnerDeps;
  private running = 0;
  private readonly waiting: Array<{ readonly start: () => void; readonly authority: string }> = [];
  private readonly tokens = new Map<string, RunTarget>();
  // a running artifact page's console sink by its token, which its scheme 404s reach too
  private readonly sinks = new Map<string, (text: string) => void>();
  private readonly runs = new Set<Run>();

  constructor(deps: DesignRunnerDeps) {
    this.deps = deps;
  }

  /** The design a running page's token names, for the design scheme's handler. */
  targetOf(token: string): DesignViewTarget | undefined {
    const run = this.tokens.get(token);
    return run?.kind === 'design' ? run.target : undefined;
  }

  /** The export page a running page's token names, for the design scheme's handler. */
  exportPageOf(token: string): ExportPageTarget | undefined {
    const run = this.tokens.get(token);
    return run?.kind === 'page' ? run.target : undefined;
  }

  /** The artifact a running page's token names, for the artifact scheme's handler. */
  artifactTargetOf(token: string): ArtifactViewTarget | undefined {
    const run = this.tokens.get(token);
    return run?.kind === 'artifact' ? run.target : undefined;
  }

  /** An artifact page as Chromium prints it, once its fonts, images and animations settled. */
  async artifactPdf(target: ArtifactViewTarget, request: ArtifactRenderRequest, signal: AbortSignal): Promise<Uint8Array> {
    const { width } = request;
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a page width');
    return this.run({ kind: 'artifact', target }, ARTIFACT_PAGE, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(request.css), abort);
      await this.settle(page, abort);
      return untilAborted(page.pdf(), abort);
    }, undefined, request.media);
  }

  /** A PNG of an artifact page at W CSS px and scale 1, as tall as its content up to MAX_EXPORT_HEIGHT; `leftOut` names the rest. */
  async artifactPng(target: ArtifactViewTarget, request: ArtifactRenderRequest, signal: AbortSignal): Promise<ArtifactImage> {
    const { width } = request;
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a page width');
    return this.run({ kind: 'artifact', target }, ARTIFACT_PAGE, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(request.css), abort);
      const { png, cssHeight, contentHeight } = await this.fullHeight(page, width, abort);
      return { png, cssWidth: width, cssHeight, contentHeight, leftOut: Math.max(0, contentHeight - cssHeight) };
    }, undefined, request.media);
  }

  /** A PNG of an export page at W CSS px and scale 1 with the default media, as tall as its content up to MAX_EXPORT_HEIGHT. */
  async exportPng(target: ExportPageTarget, width: number, signal: AbortSignal): Promise<ExportPageImage> {
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a page width');
    return this.run({ kind: 'page', target }, EXPORT_PAGE_FILE, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(EXPORT_SHEET), abort);
      const shot = await this.fullHeight(page, width, abort);
      return { ...shot, cut: shot.cssHeight === MAX_EXPORT_HEIGHT && shot.contentHeight > MAX_EXPORT_HEIGHT };
    });
  }

  /**
   * An export page printed on one PDF page W CSS px wide and as tall as its content up to MAX_EXPORT_HEIGHT, under the run's
   * screen media, so the page's print rules never apply.
   */
  async exportPdf(target: ExportPageTarget, width: number, signal: AbortSignal): Promise<ExportPagePdf> {
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a page width');
    return this.run({ kind: 'page', target }, EXPORT_PAGE_FILE, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(EXPORT_SHEET), abort);
      const { windowHeight, contentHeight } = await this.fit(page, width, abort, MAX_EXPORT_HEIGHT);
      const cssHeight = Math.max(1, Math.min(windowHeight, contentHeight));
      const pdf = await untilAborted(page.pdf({ width, height: cssHeight }), abort);
      return { pdf, cssHeight, contentHeight, cut: cssHeight === MAX_EXPORT_HEIGHT && contentHeight > MAX_EXPORT_HEIGHT };
    });
  }

  /** An artifact scheme request of a running page answered 404: its run collects the missing asset's line. */
  missingAsset(url: URL): void {
    this.sinks.get(url.host)?.(missingAssetLine(url));
  }

  /**
   * An artifact page's end-of-turn check: loaded at THUMBNAIL_FRAME's width with its saved state's snapshot, left to settle
   * ARTIFACT_CHECK_SETTLE_MS, then the thumbnail's frame and the scan. Past ARTIFACT_CHECK_PAGE_MS from the start of its load
   * it answers the errors it collected until then, timed out; the renderer's start and the page's window are not the page's,
   * so a run that passes its own bound before the load fails instead.
   */
  async artifactCheck(target: ArtifactViewTarget, request: ArtifactCheckRequest, signal: AbortSignal): Promise<ArtifactCheckRun> {
    const lines: string[] = [];
    const collect = (text: string): void => {
      if (lines.length < MAX_CONSOLE_ERRORS && keptConsoleError(text)) lines.push(text);
    };
    try {
      return await this.run({ kind: 'artifact', target }, ARTIFACT_PAGE, THUMBNAIL_FRAME.width, signal, async (page, abort) => {
        await untilAborted(page.insertCss(request.css), abort);
        await untilAborted(delay(this.deps.checkSettleMs ?? ARTIFACT_CHECK_SETTLE_MS, undefined, { signal: abort }), abort);
        const frame = await untilAborted(page.screenshot(THUMBNAIL_FRAME.width, THUMBNAIL_FRAME.height, THUMBNAIL_FRAME.scale), abort);
        let violations: unknown;
        try {
          violations = await untilAborted(page.axe(), abort);
        } catch (err) {
          if (abort.aborted) throw err;
          // the page's DOM can break the scan; its errors still count. The message may quote the page, so only the name is logged.
          this.deps.log(`[artifacts] the accessibility scan of artifact ${target.artifactId} failed (${err instanceof Error ? err.name : typeof err})`);
          return { lines: [...lines], frame };
        }
        return { lines: [...lines], violations, frame };
      }, collect, request.media, { pageTimeoutMs: ARTIFACT_CHECK_PAGE_MS, state: request.state });
    } catch (err) {
      if (err instanceof PageTimedOut) return { lines: [...lines], timedOut: true };
      throw err;
    }
  }

  /** A model-facing JPEG of an artifact page's top frame, W × min(RENDER_FRAME_HEIGHT, content) CSS px, fit and settled as `render`'s. */
  async artifactFrame(target: ArtifactViewTarget, request: ArtifactFrameRenderRequest, signal: AbortSignal): Promise<ArtifactRender> {
    const { width } = request;
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a page width');
    return this.run({ kind: 'artifact', target }, ARTIFACT_PAGE, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(request.css), abort);
      const { windowHeight, contentHeight } = await this.fit(page, width, abort);
      const clip: Clip = { x: 0, y: 0, width, height: Math.max(1, Math.min(RENDER_FRAME_HEIGHT, windowHeight, contentHeight)) };
      await this.stable(page, clip, abort);
      const { frames } = await this.encode(page, [clip], { format: 'jpeg', quality: request.quality, maxSide: request.maxSide, maxBytes: request.maxBytes }, abort);
      const frame = frames[0]!;
      return { image: frame.image, cssWidth: frame.cssWidth, cssHeight: frame.cssHeight, contentHeight };
    }, undefined, request.media, { state: request.state });
  }

  /** Runs and queued runs, for tests. */
  get size(): number {
    return this.runs.size;
  }

  /** A PNG of the frame W × min(900, content height) at the largest scale up to `scale` within MAX_RENDER_IMAGE_SIDE. */
  async capture(target: DesignViewTarget, request: CaptureRequest, signal: AbortSignal): Promise<DesignCapture> {
    const { width } = request;
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a design width');
    const sheet = runSheet(request.state);
    return this.run({ kind: 'design', target }, request.relPath, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(sheet), abort);
      const { windowHeight, contentHeight } = await this.fit(page, width, abort);
      // a page of fixed-position content alone measures 0 high, and a frame is at least 1 px
      const cssHeight = Math.max(1, Math.min(RENDER_FRAME_HEIGHT, windowHeight, contentHeight));
      let scale = renderScale(width, cssHeight, request.scale);
      let png = await untilAborted(page.screenshot(width, cssHeight, scale), abort);
      // a busy page can make a PNG too large for one image block, so it is taken again smaller
      for (let retry = 0; retry < MAX_SHRINKS && base64Length(png) > MAX_IMAGE_BASE64_LENGTH; retry++) {
        scale = Math.floor(scale * 700) / 1000;
        png = await untilAborted(page.screenshot(width, cssHeight, scale), abort);
      }
      if (base64Length(png) > MAX_IMAGE_BASE64_LENGTH) throw new Error('The capture is too large for one image');
      const size = imageSize(png, 'image/png');
      if (size.width > MAX_RENDER_IMAGE_SIDE || size.height > MAX_RENDER_IMAGE_SIDE) throw new Error(`The capture is ${size.width} × ${size.height} px, over ${MAX_RENDER_IMAGE_SIDE} px`);
      return { png, cssWidth: width, cssHeight, contentHeight, scale };
    });
  }

  /**
   * A model-facing render (D85): the page at W CSS px with `media` pinned, fit to its content and settled, then `steps` in the
   * same page (no resize after them, so a menu they open stays open), settled again, then frames until two in a row are
   * identical (`moving` when none were within STABLE_FRAME_TIMEOUT_MS), then the region's frames, each sized within
   * `maxSide` and `maxBytes` and encoded as asked.
   */
  async render(target: DesignViewTarget, request: RenderRequest, signal: AbortSignal): Promise<DesignRender> {
    const { width } = request;
    if (!Number.isInteger(width) || width < MIN_RENDER_WIDTH || width > MAX_RENDER_WIDTH) throw new Error('Not a design width');
    let steps: JourneyStep[] | undefined;
    if (request.steps !== undefined) {
      const parsed = parseJourneySteps(request.steps, { asserts: false });
      if (!('steps' in parsed)) throw new Error('Not journey steps');
      steps = parsed.steps;
    }
    const sheet = runSheet(request.state);
    const format = request.format === 'jpeg' ? 'jpeg' : 'png';
    return this.run({ kind: 'design', target }, request.relPath, width, signal, async (page, abort) => {
      await untilAborted(page.insertCss(sheet), abort);
      const { windowHeight } = await this.fit(page, width, abort);
      if (steps) {
        const run = await runJourney({ send: (method, params) => untilAborted(page.cdp(method, params), abort) }, steps, { width, signal: abort, afterAction: () => this.settle(page, abort) });
        const failed = run.steps.findIndex((step) => !step.ok);
        if (failed >= 0) throw new Error(`The steps stopped at step ${failed + 1} (${steps[failed]!.action} ${describeJourneyTarget(steps[failed]!.target)}): ${run.steps[failed]!.message ?? 'it failed'}`);
      }
      await this.settle(page, abort);
      const contentHeight = parseMeasure(await untilAborted(page.evaluate(MEASURE), abort)).height;
      const shown = Math.max(1, Math.min(windowHeight, contentHeight));
      const region = request.region;
      const box = region === undefined || region === 'fullPage' ? undefined : selectorClip(await untilAborted(page.evaluate(selectorBoxScript(region.selector)), abort), region.selector, width, windowHeight);
      const clip: Clip = box?.clip ?? (region === 'fullPage' ? { x: 0, y: 0, width, height: shown } : { x: 0, y: 0, width, height: Math.min(RENDER_FRAME_HEIGHT, shown) });
      const frames = framesOf(clip);
      const covered = frames.at(-1)!.y + frames.at(-1)!.height - clip.y;
      const moving = !(await this.stable(page, { ...clip, height: covered }, abort));
      const { frames: rendered, scale } = await this.encode(page, frames, { format, quality: request.quality, maxSide: request.maxSide, maxBytes: request.maxBytes }, abort);
      return { frames: rendered, contentHeight, scale, moving, ...(box ? { boxBottom: Math.round(box.bottom) } : {}) };
    }, undefined, request.media);
  }

  /** The visible data-ds elements, the overflow and the console errors at each width, and with `sweepTo` the overflow sweep. */
  async probe(target: DesignViewTarget, request: ProbeRequest, signal: AbortSignal): Promise<DesignProbeResult> {
    const widths = [...new Set(request.widths)].sort((a, b) => a - b);
    const valid = (width: number): boolean => Number.isInteger(width) && width >= MIN_RENDER_WIDTH && width <= MAX_RENDER_WIDTH;
    if (widths.length === 0 || widths.length > MAX_PROBE_WIDTHS || !widths.every(valid) || (request.sweepTo !== undefined && !valid(request.sweepTo))) throw new Error('Not design widths');
    const sheet = runSheet(request.state);
    const consoleErrors: string[] = [];
    return this.run({ kind: 'design', target }, request.relPath, widths[0]!, signal, async (page, abort) => {
      await untilAborted(page.insertCss(sheet), abort);
      const measured: DesignProbeWidth[] = [];
      for (const width of widths) {
        await this.fit(page, width, abort);
        measured.push(parseProbeOutput(await untilAborted(page.evaluate(PROBE_SCRIPT), abort), width));
      }
      if (request.sweepTo === undefined) return { widths: measured, consoleErrors };
      // one resize a width at the frame's height (scrollWidth needs no fit to the content's height), all in one page call
      const swept = sweepWidths(request.sweepTo);
      abort.throwIfAborted();
      const started = performance.now();
      const { overflowAt, frames } = parseSweep(await untilAborted(page.sweep(swept, RENDER_FRAME_HEIGHT), abort), swept);
      // measured on Windows, every resize reached the page before its measure (D85 "Capture."), so any wait is logged
      if (frames > 0) this.deps.log(`[design] the overflow sweep of ${swept.length} widths waited ${frames} frames (${Math.round(performance.now() - started)} ms)`);
      return { widths: measured, consoleErrors, sweep: { from: SWEEP_FROM, to: request.sweepTo, step: SWEEP_STEP, overflowAt } };
    }, (text) => {
      if (consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(visibleText(text.slice(0, MAX_PROBE_LINE_CHARS)).slice(0, MAX_PROBE_LINE_CHARS));
    });
  }

  /**
   * The journey's steps at each width, ascending and in turn, each in a fresh page W × RENDER_FRAME_HEIGHT CSS px; with `outline`, each
   * page's DOM outline where its run ended. Main validates the steps again: a core is another trust domain.
   */
  async journey(target: DesignViewTarget, request: JourneyRequest, signal: AbortSignal): Promise<DesignJourneyRun> {
    const widths = [...new Set(request.widths)].sort((a, b) => a - b);
    const valid = (width: number): boolean => Number.isInteger(width) && width >= MIN_RENDER_WIDTH && width <= MAX_RENDER_WIDTH;
    if (widths.length === 0 || widths.length > MAX_PROBE_WIDTHS || !widths.every(valid)) throw new Error('Not design widths');
    const parsed = parseJourneySteps(request.steps);
    if (!('steps' in parsed)) throw new Error('Not journey steps');
    const sheet = runSheet(request.state);
    const consoleErrors: string[] = [];
    const results: DesignJourneyRun['widths'][number][] = [];
    for (const width of widths) {
      results.push(await this.run({ kind: 'design', target }, request.relPath, width, signal, async (page, abort) => {
        await untilAborted(page.insertCss(sheet), abort);
        await untilAborted(page.resize(width, RENDER_FRAME_HEIGHT), abort);
        await this.settle(page, abort);
        const run = await runJourney({ send: (method, params) => untilAborted(page.cdp(method, params), abort) }, parsed.steps, { width, signal: abort, afterAction: () => this.settle(page, abort) });
        const outline = request.outline ? parseOutline(await untilAborted(page.evaluate(OUTLINE_SCRIPT), abort)) : undefined;
        return { width, passed: run.passed, steps: run.steps, ...(outline !== undefined ? { outline } : {}) };
      }, (text) => {
        if (consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(visibleText(text.slice(0, MAX_PROBE_LINE_CHARS)).slice(0, MAX_PROBE_LINE_CHARS));
      }));
    }
    return { widths: results, consoleErrors };
  }

  /** Ends every run and queued run and closes every runner window: the main window closed, or the app quits. */
  closeAll(reason: string): void {
    for (const run of this.runs) {
      run.controller.abort(new Error(reason));
      run.page?.close();
    }
  }

  private async fullHeight(page: RunnerPage, width: number, abort: AbortSignal): Promise<{ readonly png: Uint8Array; readonly cssHeight: number; readonly contentHeight: number }> {
    const { windowHeight, contentHeight } = await this.fit(page, width, abort, MAX_EXPORT_HEIGHT);
    const cssHeight = Math.max(1, Math.min(windowHeight, contentHeight));
    return { png: await untilAborted(page.fullShot(width, cssHeight), abort), cssHeight, contentHeight };
  }

  // The window is W wide and as tall as the content measured at RENDER_FRAME_HEIGHT, up to `maxHeight`, once the page
  // settled; content sized by the viewport (100vh, 150vh) then measures past the window, which only `windowHeight` bounds.
  private async fit(page: RunnerPage, width: number, abort: AbortSignal, maxHeight: number = MAX_RENDER_HEIGHT): Promise<{ readonly windowHeight: number; readonly contentHeight: number }> {
    await untilAborted(page.resize(width, RENDER_FRAME_HEIGHT), abort);
    await this.settle(page, abort);
    const first = parseMeasure(await untilAborted(page.evaluate(MEASURE), abort));
    const windowHeight = Math.min(maxHeight, Math.max(1, first.height));
    await untilAborted(page.resize(width, windowHeight), abort);
    return { windowHeight, contentHeight: parseMeasure(await untilAborted(page.evaluate(MEASURE), abort)).height };
  }

  // The frames at the largest scale within `maxSide`, taken again smaller while one is over `maxBytes` or one image block.
  private async encode(page: RunnerPage, frames: readonly Clip[], encoding: { readonly format: 'png' | 'jpeg'; readonly quality: number; readonly maxSide: number; readonly maxBytes: number | undefined }, abort: AbortSignal): Promise<{ readonly frames: DesignRenderFrame[]; readonly scale: number }> {
    const { format } = encoding;
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const maxBytes = Math.min(encoding.maxBytes ?? Infinity, Math.floor(MAX_IMAGE_BASE64_LENGTH / 4) * 3);
    const tallest = Math.max(...frames.map((frame) => frame.height));
    let scale = renderScale(frames[0]!.width, tallest, MAX_RENDER_SCALE, encoding.maxSide);
    const shoot = (frame: Clip, at: number): Promise<Uint8Array> => untilAborted(page.screenshot(frame.width, frame.height, at, { x: frame.x, y: frame.y, format, ...(format === 'jpeg' ? { quality: encoding.quality } : {}) }), abort);
    let images = await Promise.all(frames.map((frame) => shoot(frame, scale)));
    // a busy page can make an image too large for the model's limit, so the frames are taken again smaller
    for (let retry = 0; retry < MAX_SHRINKS && images.some((image) => image.byteLength > maxBytes); retry++) {
      scale = Math.floor(scale * 700) / 1000;
      images = await Promise.all(frames.map((frame) => shoot(frame, scale)));
    }
    if (images.some((image) => image.byteLength > maxBytes)) throw new Error(`The capture stays over ${maxBytes} bytes, too large for one image`);
    const rendered = images.map((image, index): DesignRenderFrame => {
      const size = imageSize(image, mimeType);
      if (Math.max(size.width, size.height) > encoding.maxSide) throw new Error(`The capture is ${size.width} × ${size.height} px, over ${encoding.maxSide} px`);
      const frame = frames[index]!;
      return { image, mimeType, cssWidth: Math.max(1, Math.round(frame.width)), cssHeight: Math.max(1, Math.round(frame.height)), top: Math.round(frame.y) };
    });
    return { frames: rendered, scale };
  }

  // Fonts, images and Web Animations, within SETTLE_TIMEOUT_MS (the script's own bound); a page that holds its renderer longer
  // costs only the bound, and the run goes on. Best effort: the evaluate rejects when a step replaced the document, and a
  // renderer that crashed ends the run through `gone`.
  private async settle(page: RunnerPage, abort: AbortSignal): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SETTLE_ANSWER_MS);
    });
    try {
      await untilAborted(Promise.race([page.evaluate(SETTLE_SCRIPT).then(() => undefined, () => undefined), bound]), abort);
    } finally {
      clearTimeout(timer);
    }
  }

  // Playwright's toHaveScreenshot wait: small frames of the clip, one animation frame apart, until two in a row are identical;
  // false when none were within STABLE_FRAME_TIMEOUT_MS.
  private async stable(page: RunnerPage, clip: Clip, abort: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + (this.deps.stableMs ?? STABLE_FRAME_TIMEOUT_MS);
    const frame = (): Promise<Uint8Array> => untilAborted(page.screenshot(clip.width, clip.height, STABLE_SCALE, { x: clip.x, y: clip.y }), abort);
    let previous = await frame();
    while (Date.now() < deadline) {
      await untilAborted(page.evaluate(NEXT_FRAME), abort);
      const next = await frame();
      if (sameBytes(previous, next)) return true;
      previous = next;
    }
    return false;
  }

  private async run<T>(
    loads: RunTarget,
    relPath: string,
    width: number,
    signal: AbortSignal,
    body: (page: RunnerPage, abort: AbortSignal) => Promise<T>,
    consoleError: (text: string) => void = () => undefined,
    media: DesignRenderMedia = DEFAULT_RENDER_MEDIA,
    // pageTimeoutMs: the page's bound from the start of its load, which fails the run with PageTimedOut; state: an artifact
    // check's saved state snapshot
    options: { readonly pageTimeoutMs?: number; readonly state?: readonly (readonly [string, string])[] } = {},
  ): Promise<T> {
    const run: Run = { controller: new AbortController(), page: undefined };
    const abort = run.controller.signal;
    const onAbort = (): void => run.controller.abort(signal.reason);
    if (signal.aborted) throw signal.reason;
    signal.addEventListener('abort', onAbort, { once: true });
    this.runs.add(run);
    let timer: NodeJS.Timeout | undefined;
    let pageTimer: NodeJS.Timeout | undefined;
    let token: string | undefined;
    let started = false;
    try {
      await this.slot(abort, loads.target.authority);
      started = true;
      const timeoutMs = this.deps.timeoutMs ?? RUN_TIMEOUT_MS;
      timer = setTimeout(() => run.controller.abort(new Error(`The design render took longer than ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      token = randomBytes(16).toString('hex');
      const origin = `${loads.kind === 'artifact' ? ARTIFACT_SCHEME : DESIGN_SCHEME}://${token}`;
      this.tokens.set(token, loads);
      if (loads.kind === 'artifact') this.sinks.set(token, consoleError);
      run.page = this.deps.openPage(origin, width, {
        consoleError,
        gone: (reason) => run.controller.abort(new Error(`The design's page ended: ${reason}`)),
      }, loads.kind === 'artifact' ? 'artifact' : 'design', options.state);
      // pinned before the load, so the page's first script and style already see it, never the system's or the app's theme;
      // an artifact keeps no media type override, so its PDF prints with the page's print styles
      await untilAborted(run.page.cdp('Emulation.setEmulatedMedia', { media: loads.kind === 'artifact' ? '' : 'screen', features: mediaFeatures(media) }), abort);
      const { pageTimeoutMs } = options;
      if (pageTimeoutMs !== undefined) pageTimer = setTimeout(() => run.controller.abort(new PageTimedOut(`The page took longer than ${Math.round(pageTimeoutMs / 1000)} s`)), pageTimeoutMs);
      await untilAborted(run.page.load(`${origin}/${relPath.split('/').map(encodeURIComponent).join('/')}`), abort);
      return await untilAborted(body(run.page, abort), abort);
    } finally {
      clearTimeout(timer);
      clearTimeout(pageTimer);
      signal.removeEventListener('abort', onAbort);
      run.page?.close();
      if (token !== undefined) {
        this.tokens.delete(token);
        this.sinks.delete(token);
      }
      this.runs.delete(run);
      if (started) this.release();
    }
  }

  // At most MAX_CONCURRENT_RUNS run at once; the rest wait in order, and one aborted while waiting leaves the queue.
  private slot(abort: AbortSignal, authority: string): Promise<void> {
    if (this.running < MAX_CONCURRENT_RUNS) {
      this.running++;
      return Promise.resolve();
    }
    if (this.waiting.filter((entry) => entry.authority === authority).length >= MAX_QUEUED_RUNS_PER_AUTHORITY) {
      return Promise.reject(new Error(`${MAX_QUEUED_RUNS_PER_AUTHORITY} design renders of this host are already waiting; try again once they finish`));
    }
    return new Promise<void>((resolve, reject) => {
      const entry = {
        authority,
        start: () => {
          abort.removeEventListener('abort', leave);
          this.running++;
          resolve();
        },
      };
      const leave = (): void => {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        reject(abort.reason);
      };
      abort.addEventListener('abort', leave, { once: true });
      this.waiting.push(entry);
    });
  }

  private release(): void {
    this.running--;
    this.waiting.shift()?.start();
  }
}

/**
 * A page of the design renderer process: a hidden offscreen window on its design-preview partition, built exactly as a preview
 * view (design-previews.ts buildView) is, at device scale 1; a capture is CDP `Page.captureScreenshot` with the clip's scale
 * (docs/invariants.md "Design mode" D85 records why). An artifact page is on the artifact-preview partition with the artifact
 * preload in check mode, whose `window.damocles` starts from the run's saved state snapshot (installCheckStateSnapshot) and
 * keeps every write in the page's memory.
 */
export function openOffscreenPage(origin: string, width: number, events: RunnerPageEvents, kind: PageKind): RunnerPage {
  const window = new BrowserWindow({
    show: false,
    width,
    height: RENDER_FRAME_HEIGHT,
    useContentSize: true,
    skipTaskbar: true,
    focusable: false,
    // only macOS keeps a window within the screen by default, and a run sizes it up to MAX_RENDER_WIDTH × MAX_EXPORT_HEIGHT
    enableLargerThanScreen: true,
    webPreferences: {
      partition: kind === 'artifact' ? ARTIFACT_PARTITION : DESIGN_PARTITION,
      ...(kind === 'artifact' ? { preload: path.join(__dirname, 'preload-artifact.js'), additionalArguments: [ARTIFACT_CHECK_SWITCH] } : {}),
      offscreen: { deviceScaleFactor: 1 },
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      javascript: true,
      disableDialogs: true,
      devTools: false,
      spellcheck: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      focusOnNavigation: false,
    },
  });
  const contents = window.webContents;
  // Before the first load, so the navigation lock applies to it.
  registerLockedContents(contents, origin);
  // WebRTC's sockets bypass webRequest and CSP; with UDP only through the session's refusing proxy, ICE reaches no host.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  contents.on('will-prevent-unload', (event) => event.preventDefault());
  // the page's resizeTo and moveTo; only the run sizes the window it measures
  contents.on('content-bounds-updated', (event) => event.preventDefault());
  contents.on('console-message', (event) => {
    if (event.level === 'error') events.consoleError(event.message);
  });
  contents.on('render-process-gone', (_event, details) => events.gone(details.reason));
  window.on('closed', () => events.gone('closed'));
  let status: number | undefined;
  contents.on('did-navigate', (_event, _url, httpResponseCode) => {
    status = httpResponseCode;
  });
  // A debugger command before the first commit never answers (measured on Electron 45), so a command sent before the design
  // loads commits about:blank first; what it sets (the media emulation) holds across the design's navigation.
  let committed: Promise<void> | undefined;
  const commit = (): Promise<void> => (committed ??= contents.loadURL('about:blank'));
  const page: RunnerPage = {
    load: async (url) => {
      committed ??= Promise.resolve();
      await contents.loadURL(url);
      if (status !== 200) throw new Error('The design file could not be read');
    },
    resize: async (w, h) => {
      window.setContentSize(w, h);
    },
    insertCss: async (css) => {
      await contents.insertCSS(css, { cssOrigin: 'user' });
    },
    evaluate: (code) => contents.executeJavaScriptInIsolatedWorld(RUNNER_WORLD_ID, [{ code }]),
    sweep: (widths, height) => sweepPage(page, widths, height),
    screenshot: async (w, h, scale, options = {}) => {
      if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
      const format = options.format === 'jpeg' ? 'jpeg' : 'png';
      const shot = await contents.debugger.sendCommand('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: options.quality ?? 80 } : {}), clip: { x: options.x ?? 0, y: options.y ?? 0, width: w, height: h, scale } }) as { data?: unknown };
      if (typeof shot.data !== 'string') throw new Error('The capture returned no image');
      return Buffer.from(shot.data, 'base64');
    },
    // clips of a window already laid out that tall, so nothing scrolls; the join and the encode stay in this process
    fullShot: async (w, h) => {
      if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
      const joined = Buffer.alloc(w * h * 4);
      for (let top = 0; top < h; top += FULL_SHOT_SLICE) {
        const height = Math.min(FULL_SHOT_SLICE, h - top);
        const shot = await contents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: top, width: w, height, scale: 1 } }) as { data?: unknown };
        if (typeof shot.data !== 'string') throw new Error('The capture returned no image');
        const slice = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
        const size = slice.getSize();
        if (size.width !== w || size.height !== height) throw new Error(`A slice of the capture is ${size.width} × ${size.height} px, not ${w} × ${height} px`);
        slice.toBitmap().copy(joined, top * w * 4);
      }
      return nativeImage.createFromBitmap(joined, { width: w, height: h }).toPNG();
    },
    // pageRanges '1': a content height that rounds past the page in Chromium's units would otherwise spill onto a second page
    pdf: (size) => contents.printToPDF(size === undefined ? { printBackground: true, preferCSSPageSize: true } : {
      printBackground: true,
      preferCSSPageSize: false,
      pageSize: { width: size.width / CSS_PX_PER_INCH, height: size.height / CSS_PX_PER_INCH },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      pageRanges: '1',
      generateTaggedPDF: false,
      generateDocumentOutline: false,
    }),
    cdp: async (method, params) => {
      await commit();
      if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
      return contents.debugger.sendCommand(method, params);
    },
    // one script, so no navigation can come between axe's source and the scan
    axe: async () => contents.executeJavaScriptInIsolatedWorld(AXE_WORLD_ID, [{ code: `${(await import('axe-core')).default.source}\n;${AXE_SCAN}` }]),
    close: () => {
      if (!window.isDestroyed()) window.destroy();
    },
  };
  return page;
}
