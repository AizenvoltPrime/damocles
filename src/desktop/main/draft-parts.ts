// Validation of a chat's composer draft: every part main stores or serves passes here first, from a page or from a file.
import { createHash } from 'node:crypto';
import type { DraftImage, DraftPart, DraftRecord } from '../../shared/damocles-bridge';
import { classifyInlineImage } from '../../shared/inline-image';
import { MAX_ELEMENT_ENTRIES, MAX_ELEMENT_TAG_CHARS, MAX_ELEMENT_TEXT, type ConsoleEntry, type ElementAttachment, type NetworkError } from '../../shared/types/browser';
import { MAX_PENDING_TERMINAL_ATTACHMENTS, MAX_RESTORED_REFUSALS, type ChatAttachmentInput } from '../../shared/types/chat-attachment';
import { isImageBlock, isImageMediaType, MAX_IMAGE_BASE64_LENGTH, MAX_IMAGE_FILE_NAME_CHARS, MAX_IMAGES_PER_MESSAGE, type ImageMediaType, type UserContentBlock, type UserImageOrigin } from '../../shared/types/content';
import { parseChatAttachmentInput } from '../core-protocol';
import { MAX_HELD_PROMPT_CHARS } from './panel-state-store';
import { MAX_ID_LENGTH } from '../preload/shell-channels';

/** Data a draft keeps apart from its record, an image's or a screenshot's base64, by the SHA-256 of that text; size: its characters. */
export interface DraftBlobRef {
  readonly blob: string;
  readonly size: number;
}

export interface StoredImage extends DraftBlobRef {
  readonly mediaType: ImageMediaType;
  readonly origin?: UserImageOrigin;
  readonly fileName?: string;
}

// an element pick whose screenshot, when it has one, is a blob
export interface StoredElement extends Omit<ElementAttachment, 'elementScreenshot'> {
  readonly screenshot?: DraftBlobRef;
}

/** By blob name: the data of the blobs a change names. */
export type DraftBlobs = ReadonlyMap<string, string>;

/** Parts as a record holds them, with the data their blobs hold. */
export interface WithBlobs<T> {
  readonly value: T;
  readonly blobs: DraftBlobs;
}

/** A chat's draft as main keeps it: the page's parts, their images by blob, and a copy of what core holds, under one authority and chat key. */
export interface StoredDraft {
  readonly authority: string;
  // the chat's session id, or new:<panelId> while it has none
  readonly chatKey: string;
  // the project the chat lists in, which a Remove Project and a prune go by
  readonly projectKey: string;
  readonly text: string;
  readonly images: readonly StoredImage[];
  readonly elements: readonly StoredElement[];
  readonly pending: readonly ChatAttachmentInput[];
  readonly refused: readonly ChatAttachmentInput[];
  // the kept first prompt it took (heldPromptId), which a later restore of that prompt does not append again
  readonly heldPrompt?: string;
}

export const DRAFT_VERSION = 2;
const BLOB_NAME = /^[0-9a-f]{64}$/;
// The composer's own element pick bound (useElementAttachments).
export const MAX_DRAFT_ELEMENTS = 5;
// Each list core publishes holds at most this many: MAX_PENDING_TERMINAL_ATTACHMENTS pending, MAX_RESTORED_REFUSALS refused.
export const MAX_DRAFT_ATTACHMENTS: number = MAX_RESTORED_REFUSALS;
// The bytes a PNG or a JPEG starts with, as base64: the picker captures PNG, and the page shows it as one.
const SCREENSHOT_PREFIXES = ['iVBORw0KGgo', '/9j/'];
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function emptyDraft(authority: string, chatKey: string, projectKey: string): StoredDraft {
  return { authority, chatKey, projectKey, text: '', images: [], elements: [], pending: [], refused: [] };
}

export function isEmptyDraft(draft: StoredDraft): boolean {
  return draft.text === '' && draft.images.length === 0 && draft.elements.length === 0 && draft.pending.length === 0 && draft.refused.length === 0;
}

export const isDraftBlobName = (name: string): boolean => BLOB_NAME.test(name);

export function draftBlobName(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A kept first prompt's identity: the SHA-256 of its blocks' JSON. */
export function heldPromptId(blocks: readonly UserContentBlock[]): string {
  return createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
}

function blobRef(data: string, blobs: Map<string, string>): DraftBlobRef {
  const blob = draftBlobName(data);
  blobs.set(blob, data);
  return { blob, size: data.length };
}

/** A page's images as a record holds them. */
export function storedImages(images: readonly DraftImage[]): WithBlobs<StoredImage[]> {
  const blobs = new Map<string, string>();
  const value = images.map(({ source, origin, fileName }) => ({ ...blobRef(source.data, blobs), mediaType: source.media_type, ...(origin !== undefined ? { origin } : {}), ...(fileName !== undefined ? { fileName } : {}) }));
  return { value, blobs };
}

/** A page's element picks as a record holds them. */
export function storedElements(elements: readonly ElementAttachment[]): WithBlobs<StoredElement[]> {
  const blobs = new Map<string, string>();
  const value = elements.map(({ elementScreenshot, ...element }): StoredElement => (elementScreenshot === '' ? element : { ...element, screenshot: blobRef(elementScreenshot, blobs) }));
  return { value, blobs };
}

/** The blobs a draft names. */
export function blobsOf(draft: StoredDraft): string[] {
  return [...draft.images.map((image) => image.blob), ...draft.elements.flatMap((element) => (element.screenshot ? [element.screenshot.blob] : []))];
}

/** The page's parts of a draft, each blob's data from `data`; an image or a screenshot whose data it lacks is left out and counted. */
export function pageParts(draft: StoredDraft, data: DraftBlobs): { readonly record: DraftRecord; readonly missing: number } {
  const images = draft.images.flatMap(({ blob, mediaType, origin, fileName }): DraftImage[] => {
    const imageData = data.get(blob);
    if (imageData === undefined) return [];
    return [{ type: 'image', source: { type: 'base64', media_type: mediaType, data: imageData }, ...(origin !== undefined ? { origin } : {}), ...(fileName !== undefined ? { fileName } : {}) }];
  });
  const elements = draft.elements.map(({ screenshot, ...element }): ElementAttachment => ({ ...element, elementScreenshot: screenshot === undefined ? '' : (data.get(screenshot.blob) ?? '') }));
  const shots = draft.elements.filter((element) => element.screenshot !== undefined && !data.has(element.screenshot.blob)).length;
  return { record: { text: draft.text, images, elements }, missing: draft.images.length - images.length + shots };
}

// A part's JSON length by the part itself: a draft's parts are never changed in place, so each image list, element list and
// attachment list is measured once however many keystrokes change the text beside it.
const partChars = new WeakMap<object, number>();

function jsonChars(value: unknown): number {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value).length;
  let chars = partChars.get(value);
  if (chars === undefined) {
    chars = JSON.stringify(value).length;
    partChars.set(value, chars);
  }
  return chars;
}

/**
 * Characters of the stored record as JSON, attachments included, summed part by part, and of the data of the blobs it names, as the
 * page's images and screenshots; MAX_HELD_PROMPT_CHARS bounds it.
 */
export function draftChars(draft: StoredDraft): number {
  const fields = Object.entries(draft).filter(([, value]) => value !== undefined);
  const blobChars = draft.images.reduce((total, image) => total + image.size, 0) + draft.elements.reduce((total, element) => total + (element.screenshot?.size ?? 0), 0);
  // braces, commas between fields, and each key's quotes and colon
  return 2 + Math.max(0, fields.length - 1) + fields.reduce((total, [key, value]) => total + JSON.stringify(key).length + 1 + jsonChars(value), 0) + blobChars;
}

const uniqueIds = (elements: readonly { readonly id: string }[]): boolean => new Set(elements.map((element) => element.id)).size === elements.length;

/**
 * Whether a launch reads the draft back: the one check a stored draft passes, at each change and in parseStoredDraft. Every part
 * within its count, element picks of distinct ids, and the whole, main's keys included, within MAX_HELD_PROMPT_CHARS.
 */
export function draftFits(draft: StoredDraft): boolean {
  return draft.images.length <= MAX_IMAGES_PER_MESSAGE && draft.elements.length <= MAX_DRAFT_ELEMENTS && uniqueIds(draft.elements) && draft.pending.length <= MAX_DRAFT_ATTACHMENTS
    && draft.refused.length <= MAX_DRAFT_ATTACHMENTS && draftChars(draft) <= MAX_HELD_PROMPT_CHARS;
}

/**
 * A new chat's draft joined into the stored conversation it resumed: the text after the conversation's past a blank line, as the
 * composer joins them, and every list after its own; pending attachments past a composer's cap go with the refused ones, which
 * core lists as refused at the cap with Retry.
 */
export function joinedDraft(into: StoredDraft, from: StoredDraft): StoredDraft {
  const pending = [...into.pending, ...from.pending];
  const heldPrompt = into.heldPrompt ?? from.heldPrompt;
  return {
    ...into,
    text: into.text && from.text ? `${into.text}\n\n${from.text}` : into.text || from.text,
    images: [...into.images, ...from.images],
    elements: [...into.elements, ...from.elements],
    pending: pending.slice(0, MAX_PENDING_TERMINAL_ATTACHMENTS),
    refused: [...pending.slice(MAX_PENDING_TERMINAL_ATTACHMENTS), ...into.refused, ...from.refused],
    ...(heldPrompt !== undefined ? { heldPrompt } : {}),
  };
}

/** A cleared or first-written conversation's draft moved under `chatKey`, part by part: each part `into` holds is kept over the moved one. */
export function movedDraft(into: StoredDraft | undefined, from: StoredDraft, chatKey: string): StoredDraft {
  if (!into) return { ...from, chatKey };
  const pick = <T>(own: readonly T[], moved: readonly T[]): readonly T[] => (own.length > 0 ? own : moved);
  const heldPrompt = into.heldPrompt ?? from.heldPrompt;
  return {
    ...into,
    text: into.text || from.text,
    images: pick(into.images, from.images),
    elements: pick(into.elements, from.elements),
    pending: pick(into.pending, from.pending),
    refused: pick(into.refused, from.refused),
    ...(heldPrompt !== undefined ? { heldPrompt } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const CONTROL = /\p{Cc}/u;
// rendered as text only, never used as a path
const isImageFileName = (value: unknown): value is string => isText(value, MAX_IMAGE_FILE_NAME_CHARS) && value !== '' && !CONTROL.test(value);

/** What a part may hold: the composer's text, a message's images, the picker's bounds (src/shared/types/browser.ts). */
interface PartBounds {
  readonly text: number;
  readonly images: number;
  readonly imageData: number;
  readonly elements: number;
  readonly elementText: number;
  readonly entries: number;
  readonly tag: number;
}

const BOUNDS: PartBounds = {
  text: MAX_HELD_PROMPT_CHARS, images: MAX_IMAGES_PER_MESSAGE, imageData: MAX_IMAGE_BASE64_LENGTH, elements: MAX_DRAFT_ELEMENTS, elementText: MAX_ELEMENT_TEXT, entries: MAX_ELEMENT_ENTRIES, tag: MAX_ELEMENT_TAG_CHARS,
};
// a part well-formed under these but not under BOUNDS is refused as too large, never as malformed
const UNBOUNDED: PartBounds = { text: Infinity, images: Infinity, imageData: Infinity, elements: Infinity, elementText: Infinity, entries: Infinity, tag: Infinity };

/**
 * Image data as the composer sends it (classifyInlineImage), rebuilt from its own fields; only the design preview's origin and a
 * file name isImageFileName takes are kept, and any other name is dropped with the image kept.
 */
function draftImage(raw: unknown, bounds: PartBounds): DraftImage | undefined {
  if (!isImageBlock(raw)) return undefined;
  const { media_type, data } = raw.source;
  const image = classifyInlineImage(data, media_type);
  if (!image.ok && !(image.reason === 'tooLarge' && data.length <= bounds.imageData)) return undefined;
  const { origin, fileName } = raw as { readonly origin?: unknown; readonly fileName?: unknown };
  return { type: 'image', source: { type: 'base64', media_type, data }, ...(origin === 'designPreview' ? { origin } : {}), ...(isImageFileName(fileName) ? { fileName } : {}) };
}

function stringRecord(raw: unknown, bounds: PartBounds): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > bounds.entries || !entries.every(([key, value]) => key.length <= bounds.elementText && isText(value, bounds.elementText))) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

function consoleEntry(raw: unknown, bounds: PartBounds): ConsoleEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const level = field(raw, 'level');
  const text = field(raw, 'text');
  const timestamp = field(raw, 'timestamp');
  return isText(level, 64) && isText(text, bounds.elementText) && isCount(timestamp) ? { level, text, timestamp } : undefined;
}

function networkError(raw: unknown, bounds: PartBounds): NetworkError | undefined {
  if (!isRecord(raw)) return undefined;
  const url = field(raw, 'url');
  const status = field(raw, 'status');
  const statusText = field(raw, 'statusText');
  const type = field(raw, 'type');
  const timestamp = field(raw, 'timestamp');
  if (!isText(url, bounds.elementText) || (type !== 'failed' && type !== 'error') || !isCount(timestamp)) return undefined;
  if ((status !== undefined && !isCount(status)) || (statusText !== undefined && !isText(statusText, bounds.elementText))) return undefined;
  return { url, type, timestamp, ...(status !== undefined ? { status } : {}), ...(statusText !== undefined ? { statusText } : {}) };
}

function list<T>(raw: unknown, parse: (item: unknown) => T | undefined, max: number): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > max) return undefined;
  const parsed = (raw as unknown[]).map(parse);
  return parsed.every((item): item is T => item !== undefined) ? parsed : undefined;
}

/** A screenshot the composer shows as an image: none, or base64 of a PNG or a JPEG. */
function isScreenshot(raw: unknown, bounds: PartBounds): raw is string {
  return isText(raw, bounds.text) && (raw === '' || (BASE64.test(raw) && SCREENSHOT_PREFIXES.some((prefix) => raw.startsWith(prefix))));
}

// An element pick's fields but its screenshot, rebuilt from its own fields within bounds.
function elementFields(raw: Record<string, unknown>, bounds: PartBounds): Omit<ElementAttachment, 'elementScreenshot'> | undefined {
  const id = field(raw, 'id');
  const selector = field(raw, 'selector');
  const tagName = field(raw, 'tagName');
  const outerHTML = field(raw, 'outerHTML');
  const attributes = stringRecord(field(raw, 'attributes'), bounds);
  const computedStyles = stringRecord(field(raw, 'computedStyles'), bounds);
  const box = field(raw, 'boundingBox');
  const consoleMessages = list(field(raw, 'consoleMessages'), (item) => consoleEntry(item, bounds), bounds.entries);
  const networkErrors = list(field(raw, 'networkErrors'), (item) => networkError(item, bounds), bounds.entries);
  if (!isText(id, MAX_ID_LENGTH) || id === '' || !isText(selector, bounds.elementText) || !isText(tagName, bounds.tag) || !isText(outerHTML, bounds.elementText)) return undefined;
  if (!attributes || !computedStyles || !consoleMessages || !networkErrors || !isRecord(box)) return undefined;
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((key) => field(box, key));
  if (![x, y, width, height].every(isCount)) return undefined;
  const optional: Partial<Pick<ElementAttachment, 'htmlPath' | 'matchedRules' | 'innerText'>> = {};
  for (const key of ['htmlPath', 'matchedRules', 'innerText'] as const) {
    const value = field(raw, key);
    if (value === undefined) continue;
    if (!isText(value, bounds.elementText)) return undefined;
    optional[key] = value;
  }
  return { id, selector, tagName, attributes, outerHTML, computedStyles, boundingBox: { x: x as number, y: y as number, width: width as number, height: height as number }, consoleMessages, networkErrors, ...optional };
}

/** An element pick rebuilt from its own fields within bounds; undefined for anything else. */
export function parseElementAttachment(raw: unknown, bounds: PartBounds = BOUNDS): ElementAttachment | undefined {
  if (!isRecord(raw)) return undefined;
  const fields = elementFields(raw, bounds);
  const elementScreenshot = field(raw, 'elementScreenshot');
  return fields && isScreenshot(elementScreenshot, bounds) ? { ...fields, elementScreenshot } : undefined;
}

function parseBlobRef(raw: unknown): DraftBlobRef | undefined {
  if (!isRecord(raw)) return undefined;
  const blob = field(raw, 'blob');
  const size = field(raw, 'size');
  return typeof blob === 'string' && isDraftBlobName(blob) && Number.isSafeInteger(size) && (size as number) > 0 && (size as number) <= MAX_HELD_PROMPT_CHARS ? { blob, size: size as number } : undefined;
}

function parseStoredImage(raw: unknown): StoredImage | undefined {
  const ref = parseBlobRef(raw);
  if (!ref || !isRecord(raw)) return undefined;
  const mediaType = field(raw, 'mediaType');
  const origin = field(raw, 'origin');
  const fileName = field(raw, 'fileName');
  if (!isImageMediaType(mediaType) || (origin !== undefined && origin !== 'designPreview') || (fileName !== undefined && !isImageFileName(fileName))) return undefined;
  return { ...ref, mediaType, ...(origin !== undefined ? { origin } : {}), ...(fileName !== undefined ? { fileName } : {}) };
}

function parseStoredElement(raw: unknown): StoredElement | undefined {
  if (!isRecord(raw)) return undefined;
  const fields = elementFields(raw, BOUNDS);
  const screenshot = field(raw, 'screenshot');
  if (!fields || screenshot === undefined) return fields;
  const ref = parseBlobRef(screenshot);
  return ref ? { ...fields, screenshot: ref } : undefined;
}

export const isDraftPartKind = (value: unknown): value is DraftPart['kind'] => value === 'text' || value === 'images' || value === 'elements';

/** A page's part: well-formed within its bounds, or well-formed past them (`overBound`), which the page hears as too large. */
export type ParsedDraftPart = { readonly part: DraftPart } | { readonly overBound: DraftPart['kind']; readonly sessionId: string | null };

function draftPartWithin(raw: unknown, bounds: PartBounds): DraftPart | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  const sessionId = field(raw, 'sessionId');
  if (sessionId !== null && (!isText(sessionId, MAX_ID_LENGTH) || sessionId === '')) return undefined;
  if (kind === 'text') {
    const text = field(raw, 'text');
    return isText(text, bounds.text) ? { kind, sessionId, text } : undefined;
  }
  if (kind === 'images') {
    const images = list(field(raw, 'images'), (item) => draftImage(item, bounds), bounds.images);
    return images ? { kind, sessionId, images } : undefined;
  }
  if (kind === 'elements') {
    const elements = list(field(raw, 'elements'), (item) => parseElementAttachment(item, bounds), bounds.elements);
    return elements && uniqueIds(elements) ? { kind, sessionId, elements } : undefined;
  }
  return undefined;
}

/** One part a page posted, with the conversation it names; undefined when it is malformed. */
export function parseDraftPart(raw: unknown): ParsedDraftPart | undefined {
  const part = draftPartWithin(raw, BOUNDS);
  if (part) return { part };
  const unbounded = draftPartWithin(raw, UNBOUNDED);
  return unbounded ? { overBound: unbounded.kind, sessionId: unbounded.sessionId } : undefined;
}

/** A stored draft read back from its file, or undefined when any part is malformed or the whole does not fit (draftFits). */
export function parseStoredDraft(raw: unknown): StoredDraft | undefined {
  if (!isRecord(raw) || field(raw, 'version') !== DRAFT_VERSION) return undefined;
  const keys = [field(raw, 'authority'), field(raw, 'chatKey'), field(raw, 'projectKey')];
  const text = field(raw, 'text');
  const images = list(field(raw, 'images'), parseStoredImage, Infinity);
  const elements = list(field(raw, 'elements'), parseStoredElement, Infinity);
  const pending = list(field(raw, 'pending'), parseChatAttachmentInput, Infinity);
  const refused = list(field(raw, 'refused'), parseChatAttachmentInput, Infinity);
  const heldPrompt = field(raw, 'heldPrompt');
  if (!keys.every((key) => typeof key === 'string' && key !== '') || typeof text !== 'string' || !images || !elements || !pending || !refused) return undefined;
  if (heldPrompt !== undefined && !(typeof heldPrompt === 'string' && isDraftBlobName(heldPrompt))) return undefined;
  const [authority, chatKey, projectKey] = keys as string[];
  const draft: StoredDraft = { authority: authority!, chatKey: chatKey!, projectKey: projectKey!, text, images, elements, pending, refused, ...(heldPrompt !== undefined ? { heldPrompt } : {}) };
  return draftFits(draft) ? draft : undefined;
}

/**
 * Queued messages a quit took back, as the composer gets them back: text after the draft's, images after its images. A
 * composer holds MAX_IMAGES_PER_MESSAGE images, so `droppedImages` counts those past it, for the caller to log. `blobs`: the
 * queued images' data.
 */
export function withUndelivered(draft: StoredDraft, blocks: readonly UserContentBlock[]): { readonly draft: StoredDraft; readonly droppedImages: number; readonly blobs: DraftBlobs } {
  const texts = blocks.flatMap((block) => (block.type === 'text' && block.text.trim() !== '' ? [block.text] : []));
  const queued = storedImages(blocks.flatMap((block) => (block.type === 'image' ? [block] : [])));
  const images = [...draft.images, ...queued.value];
  const text = [draft.text, ...texts].filter((part) => part !== '').join('\n\n');
  return { draft: { ...draft, text, images: images.slice(0, MAX_IMAGES_PER_MESSAGE) }, droppedImages: Math.max(0, images.length - MAX_IMAGES_PER_MESSAGE), blobs: queued.blobs };
}
