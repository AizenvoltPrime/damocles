// The rules of a file viewer view (docs/invariants.md "Desktop host", file viewers): which files open in one, what its page
// reports to main and main commands it, and their bounds. The preload, main and the viewer page all import this file, so it
// imports nothing and uses no host API.

export type ViewerFormat = 'media' | 'pdf';

export interface ViewerFormatEntry {
  readonly format: ViewerFormat;
  // the Content-Type /file sends, never sniffed from the bytes
  readonly contentType: string;
}

/** By lower-case extension: the files that open in a viewer view, and the type each is served as. */
export const VIEWER_FORMATS: ReadonlyMap<string, ViewerFormatEntry> = new Map<string, ViewerFormatEntry>([
  ['mp4', { format: 'media', contentType: 'video/mp4' }],
  ['m4v', { format: 'media', contentType: 'video/mp4' }],
  ['webm', { format: 'media', contentType: 'video/webm' }],
  ['mov', { format: 'media', contentType: 'video/quicktime' }],
  ['ogv', { format: 'media', contentType: 'video/ogg' }],
  ['mkv', { format: 'media', contentType: 'video/x-matroska' }],
  ['mp3', { format: 'media', contentType: 'audio/mpeg' }],
  ['m4a', { format: 'media', contentType: 'audio/mp4' }],
  ['aac', { format: 'media', contentType: 'audio/aac' }],
  ['wav', { format: 'media', contentType: 'audio/wav' }],
  ['ogg', { format: 'media', contentType: 'audio/ogg' }],
  ['oga', { format: 'media', contentType: 'audio/ogg' }],
  ['opus', { format: 'media', contentType: 'audio/ogg' }],
  ['flac', { format: 'media', contentType: 'audio/flac' }],
  ['pdf', { format: 'pdf', contentType: 'application/pdf' }],
]);

function formatEntry(name: string): ViewerFormatEntry | undefined {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? VIEWER_FORMATS.get(base.slice(dot + 1).toLowerCase()) : undefined;
}

/** The viewer a file named `name` (a name or a '/' or '\' separated path) opens in, by its extension; undefined for none. */
export function viewerFormatOf(name: string): ViewerFormat | undefined {
  return formatEntry(name)?.format;
}

/** The Content-Type a viewer's file is served as; undefined for a file no viewer opens. */
export function contentTypeOf(name: string): string | undefined {
  return formatEntry(name)?.contentType;
}

/** /file responses of one view whose body is still being read; main answers one more with 429, and the PDF page queues past it. */
export const MAX_FILE_READS_IN_FLIGHT = 8;

/** The one send channel of a viewer page's reports, preload to main. */
export const VIEWER_REPORT_CHANNEL = 'damocles:viewer:report';
/** The one channel of main's commands, main to the viewer's preload. */
export const VIEWER_COMMAND_CHANNEL = 'damocles:viewer:command';
/** A PDF page's external link, preload to main. */
export const VIEWER_LINK_CHANNEL = 'damocles:viewer:link';
/** A copy's chunk and its end, preload to main, invoke; its failure, send. */
export const VIEWER_COPY_CHUNK_CHANNEL = 'damocles:viewer:copy-chunk';
export const VIEWER_COPY_END_CHANNEL = 'damocles:viewer:copy-end';
export const VIEWER_COPY_FAILED_CHANNEL = 'damocles:viewer:copy-failed';

/** Main's answer to a copy's chunk or end: taken, or refused by a rule or ended by main, which the preload turns into a rejection. */
export type ViewerCopyAnswer = { readonly ok: true } | { readonly ok: false; readonly error: 'refused' | 'ended' };

export const VIEWER_STATES = ['loading', 'ready', 'unsupported', 'readError'] as const;
export const VIEWER_MEDIA = ['video', 'audio', 'unknown'] as const;

/** What a media page tells main: numbers, flags and enums only, never text from the file. */
export interface ViewerReport {
  readonly state: (typeof VIEWER_STATES)[number];
  // unknown until the metadata loaded
  readonly media: (typeof VIEWER_MEDIA)[number];
  // the video's intrinsic size in pixels; 0 for audio and before the metadata
  readonly width: number;
  readonly height: number;
  // 0 while unknown or not finite
  readonly durationMs: number;
  readonly playing: boolean;
  readonly pictureInPicture: boolean;
  readonly fullscreen: boolean;
}

export const MAX_MEDIA_DIMENSION = 65_535;

export const PDF_STATES = ['loading', 'ready', 'password', 'wrong-password', 'damaged'] as const;
export type PdfState = (typeof PDF_STATES)[number];
// percent: the zoom a command picked from the presets, or one Zoom in or out reached
export const PDF_ZOOM_MODES = ['fit-width', 'fit-page', 'actual', 'percent'] as const;
export type PdfZoomMode = (typeof PDF_ZOOM_MODES)[number];
export const PDF_ROTATIONS = [0, 90, 180, 270] as const;
export type PdfRotation = (typeof PDF_ROTATIONS)[number];
/** The zoom menu's preset percents, the only ones a zoom-percent command names; 100 is its Actual size. */
export const PDF_ZOOM_PRESETS = [50, 75, 125, 150, 200, 400] as const;
/** Zoom in goes to the smallest step above the percent shown, Zoom out to the largest below; past either end it does nothing. */
export const PDF_ZOOM_STEP_PERCENTS = [25, 50, 75, 100, 125, 150, 200, 300, 400] as const;
export type PdfZoomPreset = (typeof PDF_ZOOM_PRESETS)[number];
// pdf.js's own scale bounds (0.1 to 10), as percents
export const MIN_PDF_ZOOM_PERCENT = 10;
export const MAX_PDF_ZOOM_PERCENT = 1000;
export const MAX_PDF_PAGES = 1_000_000;
export const MAX_PDF_FIND_MATCHES = 1_000_000;
export const MAX_PDF_FIND_QUERY_CHARS = 1000;
export const MAX_PDF_PASSWORD_CHARS = 1024;

/** What a PDF page tells main: numbers and enums only, never text from the file and never the password. */
export interface PdfReport {
  readonly format: 'pdf';
  readonly state: PdfState;
  // 1-based; 0 with pages 0 until the document opened
  readonly page: number;
  readonly pages: number;
  readonly zoom: PdfZoomMode;
  // the scale shown, whatever the mode; 0 until the document opened
  readonly percent: number;
  readonly rotation: PdfRotation;
  // 0 to 100: the share of the first page's loading done, while state is loading
  readonly loadedPercent: number;
  // null while the find bar is closed or its query is empty; current is 0 while no match is selected
  readonly find: { readonly current: number; readonly total: number } | null;
  readonly form: PdfFormState;
  // absent until the document opened; the document's own print permission bits
  readonly printPermission?: PdfPrintPermission;
  // present only while the page builds a print copy: its pages embedded so far, of total
  readonly printPages?: { readonly done: number; readonly total: number };
}

// allowed: printing at full quality; low-quality: the PDF allows only degraded printing; forbidden: it allows none
export const PDF_PRINT_PERMISSIONS = ['allowed', 'low-quality', 'forbidden'] as const;
export type PdfPrintPermission = (typeof PDF_PRINT_PERMISSIONS)[number];

// none: the form holds no value; filled: it holds values, none changed since the last saveDocument(); edited: changed since
export const PDF_FORM_STATES = ['none', 'filled', 'edited'] as const;
export type PdfFormState = (typeof PDF_FORM_STATES)[number];

// A copy's bytes, page to main: every chunk 1 to this many bytes, the first starting with PDF_MAGIC.
export const MAX_VIEWER_COPY_CHUNK_BYTES = 1_048_576;
export const PDF_MAGIC = '%PDF-';
// save-failed: saveDocument() or the print copy's build threw; not-open: the page holds no open document; missing-glyph: a
// filled value holds a character the print font cannot draw; print-forbidden: the PDF's permissions allow no printing
export const PDF_COPY_FAILURES = ['save-failed', 'not-open', 'missing-glyph', 'print-forbidden'] as const;
export type PdfCopyFailure = (typeof PDF_COPY_FAILURES)[number];

const COPY_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A copy request's id as main issues it: a lower-case UUID v4. */
export function isViewerCopyRequestId(value: unknown): value is string {
  return typeof value === 'string' && COPY_REQUEST_ID.test(value);
}

// exit-fullscreen: the page leaves its fullscreen, since the window left without it, its view hid, or a chat or another part took over
export type MediaCommand = { readonly kind: 'pause' } | { readonly kind: 'reload' } | { readonly kind: 'exit-fullscreen' };

/**
 * Main's own commands to a PDF page for a copy it issued; the shell never sends one. copy: the filled PDF for Save a copy;
 * print: the clean print copy; copy-cancel ends either.
 */
export type PdfCopyCommand =
  | { readonly kind: 'copy'; readonly requestId: string }
  | { readonly kind: 'print'; readonly requestId: string }
  | { readonly kind: 'copy-cancel'; readonly requestId: string };
/** What a request main issued is for; its bytes follow the same rules either way. */
export type ViewerCopyPurpose = 'copy' | 'print';
/** Main's own command to an open PDF page whose host came back: the ranged reads that failed meanwhile are asked again. */
export type PdfReadAgainCommand = { readonly kind: 'read-again' };

/** A main to PDF page command; the shell's toolbar, find bar and password card send the same through viewerAction. */
export type PdfCommand =
  | { readonly kind: 'goto'; readonly page: number }
  | { readonly kind: 'zoom'; readonly zoom: 'fit-width' | 'fit-page' | 'actual' | 'in' | 'out' }
  | { readonly kind: 'zoom-percent'; readonly percent: PdfZoomPreset }
  // a quarter turn clockwise
  | { readonly kind: 'rotate' }
  // the same query and flags again move to the next or previous match; a new query or flag starts from the current page
  | { readonly kind: 'find'; readonly query: string; readonly direction: 'next' | 'prev'; readonly caseSensitive: boolean; readonly entireWord: boolean }
  | { readonly kind: 'find-close' }
  | { readonly kind: 'password'; readonly password: string };

export const PDF_ZOOM_STEPS = ['fit-width', 'fit-page', 'actual', 'in', 'out'] as const;

/** A main to page command; each kind belongs to one format (commandFormat). */
export type ViewerCommand = MediaCommand | PdfCommand | PdfCopyCommand | PdfReadAgainCommand;

const MEDIA_COMMAND_KINDS: ReadonlySet<string> = new Set<MediaCommand['kind']>(['pause', 'reload', 'exit-fullscreen']);

/** The format of the page a command is for. */
export function commandFormat(command: ViewerCommand): ViewerFormat {
  return MEDIA_COMMAND_KINDS.has(command.kind) ? 'media' : 'pdf';
}

/** What main writes into a viewer page as its boot JSON; labels are main's localized text with the file name filled in. */
export type ViewerBoot =
  | { readonly format: 'media'; readonly fileName: string; readonly labels: { readonly video: string; readonly audio: string } }
  // the page loads pdf.js's own strings for the document's language
  | { readonly format: 'pdf'; readonly fileName: string };

export const MAX_VIEWER_LABEL_CHARS = 2048;
// an external link's URL as the page passes it; main refuses a longer one, and an address it would show past this
export const MAX_VIEWER_LINK_CHARS = 2048;

/** The page's `window.damoclesViewer`, frozen by the preload; its only ways to main. */
export interface DamoclesViewerApi {
  report(state: ViewerReport | PdfReport): void;
  // a PDF page's external link; main opens it only after a click or key it saw in the view and the user's confirmation
  openLink(url: string): void;
  onCommand(listener: (command: ViewerCommand) => void): void;
  // a copy main asked for: resolves once main wrote the chunk; rejects once the request ended or a rule refused it
  copyChunk(requestId: string, index: number, bytes: Uint8Array): Promise<void>;
  // chunks: how many were sent; resolves once the copy is in place
  copyEnd(requestId: string, chunks: number): Promise<void>;
  copyFailed(requestId: string, reason: PdfCopyFailure): void;
}

// not-issued: no pending copy of this view has the id; in-flight: the last chunk is not written yet; bad-count: copyEnd's
// count is not the chunks taken, or none were
export type ViewerCopyRefusal = 'not-issued' | 'in-flight' | 'out-of-order' | 'not-bytes' | 'bad-size' | 'not-pdf' | 'bad-count';

const startsWithMagic = (bytes: Uint8Array): boolean => bytes.byteLength >= PDF_MAGIC.length && [...PDF_MAGIC].every((char, at) => bytes[at] === char.charCodeAt(0));

/** One view's pending copies and the rules their bytes follow; the preload and main each keep one per view. */
export class ViewerCopyIntake {
  // request id to what it is for, the chunks taken so far, and whether the last one is still being written
  private readonly pending = new Map<string, { readonly purpose: ViewerCopyPurpose; taken: number; inFlight: boolean }>();

  issue(requestId: string, purpose: ViewerCopyPurpose): void {
    if (!isViewerCopyRequestId(requestId)) throw new Error('A copy request id is a lower-case UUID v4');
    this.pending.set(requestId, { purpose, taken: 0, inFlight: false });
  }

  end(requestId: string): void {
    this.pending.delete(requestId);
  }

  has(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /** What the pending request is for; undefined for an id not pending. */
  purpose(requestId: unknown): ViewerCopyPurpose | undefined {
    return typeof requestId === 'string' ? this.pending.get(requestId)?.purpose : undefined;
  }

  /** Takes the chunk when every rule passes, else names the rule it broke; a taken chunk is in flight until written(). */
  chunk(requestId: unknown, index: unknown, bytes: unknown): ViewerCopyRefusal | undefined {
    const request = typeof requestId === 'string' ? this.pending.get(requestId) : undefined;
    if (!request) return 'not-issued';
    if (request.inFlight) return 'in-flight';
    if (index !== request.taken) return 'out-of-order';
    if (!(bytes instanceof Uint8Array)) return 'not-bytes';
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_VIEWER_COPY_CHUNK_BYTES) return 'bad-size';
    if (request.taken === 0 && !startsWithMagic(bytes)) return 'not-pdf';
    request.taken += 1;
    request.inFlight = true;
    return undefined;
  }

  /** The chunk taken last is written; the next may come. */
  written(requestId: string): void {
    const request = this.pending.get(requestId);
    if (request) request.inFlight = false;
  }

  /** Ends the request when its count is the chunks taken, at least one, all written, else names the rule it broke. */
  finish(requestId: unknown, chunks: unknown): ViewerCopyRefusal | undefined {
    const request = typeof requestId === 'string' ? this.pending.get(requestId) : undefined;
    if (!request) return 'not-issued';
    if (request.inFlight) return 'in-flight';
    if (chunks !== request.taken || request.taken === 0) return 'bad-count';
    this.pending.delete(requestId as string);
    return undefined;
  }
}

/** Per view: the preload's report bucket. */
export const VIEWER_REPORT_BURST = 20;
export const VIEWER_REPORT_REFILL_PER_SECOND = 10;
/** Main's bucket is this many times the preload's in burst and refill, since IPC delay bunches what the preload spaced out. */
export const MAIN_VIEWER_REPORT_HEADROOM = 2;

/** One view's report bucket, refilled by the time since its last take; times are milliseconds on a clock that should not go back. */
export class ViewerRateBucket {
  private readonly burst: number;
  private readonly refillPerSecond: number;
  private tokens: number;
  private at: number;

  // scale: main passes MAIN_VIEWER_REPORT_HEADROOM, the preload 1
  constructor(now: number, scale = 1) {
    this.burst = VIEWER_REPORT_BURST * scale;
    this.refillPerSecond = VIEWER_REPORT_REFILL_PER_SECOND * scale;
    this.tokens = this.burst;
    this.at = now;
  }

  /** Whether one more report may pass now, spending a token when it does. */
  take(now: number): boolean {
    if (now > this.at) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.refillPerSecond);
      this.at = now;
    }
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// The value's own enumerable data properties when they are exactly `keys` plus any of `optional`; a getter, a prototype key or
// an extra key refuses it. An optional key that is absent is absent from the record.
function exactRecord<K extends string, O extends string = never>(raw: unknown, keys: readonly K[], optional: readonly O[] = []): (Readonly<Record<K, unknown>> & Partial<Readonly<Record<O, unknown>>>) | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const own = Object.getOwnPropertyNames(raw);
  if (Object.getOwnPropertySymbols(raw).length > 0) return undefined;
  const present = optional.filter((key) => own.includes(key));
  if (own.length !== keys.length + present.length) return undefined;
  const record = {} as Record<K | O, unknown>;
  for (const key of [...keys, ...present]) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return undefined;
    record[key] = descriptor.value;
  }
  return record;
}

const boundedInteger = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value);
const boundedText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

const REPORT_KEYS = ['state', 'media', 'width', 'height', 'durationMs', 'playing', 'pictureInPicture', 'fullscreen'] as const;

/** A page's report with exactly its keys, in bounds; a new object, or undefined. */
export function parseViewerReport(raw: unknown): ViewerReport | undefined {
  const record = exactRecord(raw, REPORT_KEYS);
  if (!record) return undefined;
  const { state, media, width, height, durationMs, playing, pictureInPicture, fullscreen } = record;
  if (!oneOf(VIEWER_STATES, state) || !oneOf(VIEWER_MEDIA, media)) return undefined;
  if (!boundedInteger(width, MAX_MEDIA_DIMENSION) || !boundedInteger(height, MAX_MEDIA_DIMENSION) || !boundedInteger(durationMs, Number.MAX_SAFE_INTEGER)) return undefined;
  if (typeof playing !== 'boolean' || typeof pictureInPicture !== 'boolean' || typeof fullscreen !== 'boolean') return undefined;
  return { state, media, width, height, durationMs, playing, pictureInPicture, fullscreen };
}

const PDF_REPORT_KEYS = ['format', 'state', 'page', 'pages', 'zoom', 'percent', 'rotation', 'loadedPercent', 'find', 'form'] as const;

const PDF_REPORT_OPTIONAL_KEYS = ['printPermission', 'printPages'] as const;

/** A PDF page's report with exactly its keys, in bounds; a new object, or undefined. */
export function parsePdfReport(raw: unknown): PdfReport | undefined {
  const record = exactRecord(raw, PDF_REPORT_KEYS, PDF_REPORT_OPTIONAL_KEYS);
  if (!record || record.format !== 'pdf') return undefined;
  const { state, page, pages, zoom, percent, rotation, loadedPercent, form } = record;
  if (!oneOf(PDF_STATES, state) || !oneOf(PDF_ZOOM_MODES, zoom) || !oneOf(PDF_FORM_STATES, form)) return undefined;
  if (!boundedInteger(pages, MAX_PDF_PAGES) || !boundedInteger(page, pages) || (pages > 0 && page === 0)) return undefined;
  if (!boundedInteger(percent, MAX_PDF_ZOOM_PERCENT) || (percent !== 0 && percent < MIN_PDF_ZOOM_PERCENT)) return undefined;
  if (!(PDF_ROTATIONS as readonly unknown[]).includes(rotation) || !boundedInteger(loadedPercent, 100)) return undefined;
  let find: PdfReport['find'] = null;
  if (record.find !== null) {
    const counts = exactRecord(record.find, ['current', 'total']);
    if (!counts || !boundedInteger(counts.total, MAX_PDF_FIND_MATCHES) || !boundedInteger(counts.current, counts.total)) return undefined;
    find = { current: counts.current, total: counts.total };
  }
  if ('printPermission' in record && !oneOf(PDF_PRINT_PERMISSIONS, record.printPermission)) return undefined;
  let printPages: PdfReport['printPages'];
  if ('printPages' in record) {
    const counts = exactRecord(record.printPages, ['done', 'total']);
    if (!counts || !boundedInteger(counts.total, MAX_PDF_PAGES) || !boundedInteger(counts.done, counts.total)) return undefined;
    printPages = { done: counts.done, total: counts.total };
  }
  return {
    format: 'pdf', state, page, pages, zoom, percent, rotation: rotation as PdfRotation, loadedPercent, find, form,
    ...(record.printPermission !== undefined ? { printPermission: record.printPermission as PdfPrintPermission } : {}),
    ...(printPages ? { printPages } : {}),
  };
}

/** A report of either format, for the preload, which does not know its page's; main parses by the view's format. */
export function parseAnyViewerReport(raw: unknown): ViewerReport | PdfReport | undefined {
  return parsePdfReport(raw) ?? parseViewerReport(raw);
}

/** A PDF command with exactly its keys, in bounds; a new object, or undefined. */
export function parsePdfCommand(raw: unknown): PdfCommand | undefined {
  const kind: unknown = typeof raw === 'object' && raw !== null ? Object.getOwnPropertyDescriptor(raw, 'kind')?.value : undefined;
  switch (kind) {
    case 'goto': {
      const record = exactRecord(raw, ['kind', 'page']);
      return record && boundedInteger(record.page, MAX_PDF_PAGES) && record.page >= 1 ? { kind: 'goto', page: record.page } : undefined;
    }
    case 'zoom': {
      const record = exactRecord(raw, ['kind', 'zoom']);
      return record && oneOf(PDF_ZOOM_STEPS, record.zoom) ? { kind: 'zoom', zoom: record.zoom } : undefined;
    }
    case 'zoom-percent': {
      const record = exactRecord(raw, ['kind', 'percent']);
      return record && (PDF_ZOOM_PRESETS as readonly unknown[]).includes(record.percent) ? { kind: 'zoom-percent', percent: record.percent as PdfZoomPreset } : undefined;
    }
    case 'rotate':
    case 'find-close':
      return exactRecord(raw, ['kind']) ? { kind: kind as 'rotate' | 'find-close' } : undefined;
    case 'find': {
      const record = exactRecord(raw, ['kind', 'query', 'direction', 'caseSensitive', 'entireWord']);
      if (!record || !boundedText(record.query, MAX_PDF_FIND_QUERY_CHARS) || (record.direction !== 'next' && record.direction !== 'prev')) return undefined;
      const { caseSensitive, entireWord } = record;
      return typeof caseSensitive === 'boolean' && typeof entireWord === 'boolean' ? { kind: 'find', query: record.query, direction: record.direction, caseSensitive, entireWord } : undefined;
    }
    case 'password': {
      const record = exactRecord(raw, ['kind', 'password']);
      return record && boundedText(record.password, MAX_PDF_PASSWORD_CHARS) ? { kind: 'password', password: record.password } : undefined;
    }
    default:
      return undefined;
  }
}

/** A copy command main issued, with exactly its keys; a new object, or undefined. */
export function parsePdfCopyCommand(raw: unknown): PdfCopyCommand | undefined {
  const record = exactRecord(raw, ['kind', 'requestId']);
  if (!record || !isViewerCopyRequestId(record.requestId)) return undefined;
  return record.kind === 'copy' || record.kind === 'print' || record.kind === 'copy-cancel' ? { kind: record.kind, requestId: record.requestId } : undefined;
}

/** A command with exactly its keys, in bounds; a new object, or undefined. */
export function parseViewerCommand(raw: unknown): ViewerCommand | undefined {
  const record = exactRecord(raw, ['kind']);
  const kind = record?.kind;
  if (typeof kind === 'string' && MEDIA_COMMAND_KINDS.has(kind)) return { kind: kind as MediaCommand['kind'] };
  if (kind === 'read-again') return { kind };
  return parsePdfCommand(raw) ?? parsePdfCopyCommand(raw);
}

/** A copyFailed reason; undefined for any other value. */
export function parsePdfCopyFailure(raw: unknown): PdfCopyFailure | undefined {
  return oneOf(PDF_COPY_FAILURES, raw) ? raw : undefined;
}

// a lone surrogate, which encodeURIComponent throws on
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether text is well-formed UTF-16 (ES2024's isWellFormed, which this project's lib does not declare). */
export function isWellFormedText(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** An external link's URL as a page passes it: a bounded, well-formed string, nothing more; main decides what it may open. */
export function parseViewerLink(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_VIEWER_LINK_CHARS && isWellFormedText(raw) ? raw : undefined;
}

/** The boot JSON as main wrote it; a new object, or undefined. */
export function parseViewerBoot(raw: unknown): ViewerBoot | undefined {
  const pdf = exactRecord(raw, ['format', 'fileName']);
  if (pdf) return pdf.format === 'pdf' && boundedText(pdf.fileName, MAX_VIEWER_LABEL_CHARS) ? { format: 'pdf', fileName: pdf.fileName } : undefined;
  const record = exactRecord(raw, ['format', 'fileName', 'labels']);
  if (!record || record.format !== 'media' || !boundedText(record.fileName, MAX_VIEWER_LABEL_CHARS)) return undefined;
  const labels = exactRecord(record.labels, ['video', 'audio']);
  if (!labels || !boundedText(labels.video, MAX_VIEWER_LABEL_CHARS) || !boundedText(labels.audio, MAX_VIEWER_LABEL_CHARS)) return undefined;
  return { format: 'media', fileName: record.fileName, labels: { video: labels.video, audio: labels.audio } };
}

/** The boot JSON as text for a `<script type="application/json">`: no character in it can end the element or a line of script. */
export function serializeViewerBoot(boot: ViewerBoot): string {
  return JSON.stringify(boot).replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
