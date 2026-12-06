// A design as a `.damocles-design` bundle (docs/design-mode.md "Export and import"): bundle.json, decisions.json, files/** (the
// files of one version a design folder may take in), versions/v<n>.json and that version's objects. A bundle is hostile: it is
// read whole and checked before anything is written, and an import writes only a new design folder and its new state folder.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { MAX_DATE_MS } from '../../shared/date-range';
import type { LocalizedText } from '../../shared/localized-text';
import { pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { isUnsafeWindowsName } from '../../shared/relative-path';
import { DESIGN_BUNDLE_EXTENSION, MAX_BUNDLE_BYTES, type DesignVersionChoice, type DesignVersionList, type NewerBundleSummary } from '../../shared/types/bundles';
import type { DesignCheckIssue, DesignResultDecision } from '../../shared/types/design';
import { slugify } from '../../shared/utils';
import { boundedVisible, visibleText } from '../../shared/visible-text';
import {
  ArchiveRefusedError, BUNDLE_LIMITS, entryText, isUncarried, MAX_ENTRY_NAME_BYTES, openZip, pathClash, uncarriedRefusal, writeZip, type ZipRefusal, type ZipWriteEntry,
} from '../bundles';
import { l, verbatim } from '../l10n';
import { canonicalPath } from '../canonical-path';
import { log } from '../logger';
import { placedReads } from '../mapped-drives';
import { DAMOCLES_DESIGNS_DIR } from '../paths';
import { isSha256, MAX_SERVED_FILE_BYTES, sha256Of } from '../page-folders';
import { ASSET_EXTENSIONS } from './assets';
import { MAX_DECISION_FIELD_CHARS, MAX_DECISION_REFS, MAX_TITLE_CHARS } from './design-entries';
import { contentHashOf, designContentFiles, versionFileOf } from './design-files';
import { designFolderOf, designStateDirOf, INVENTORY_FILE, isDesignerRelative, MAX_DESIGN_FILES, MAX_DESIGN_SCREENS, TOKENS_FILE } from './design-paths';
import { isVersionFile, readDesignLink, readVersionRecord, versionNumbers, versionObjects, type DesignLinkFile, type DesignVersionFile, type DesignVersionRecord } from './design-state';
import { isInventory, MAX_INVENTORY_BYTES } from './inventory';
import { MAX_MARKUP_JSON_BYTES } from './markup';
import { MAX_REFERENCE_JSON_BYTES } from './references';

/** The bundle format this Damocles writes and reads; a bundle of a higher number is refused as newer. */
export const DESIGN_BUNDLE_SCHEMA_VERSION = 1;
const BUNDLE_FILE = 'bundle.json';
const DECISIONS_FILE = 'decisions.json';
const FILES_PREFIX = 'files/';
const LINK_FILE = 'link.json';
const VERSIONS_DIR = 'versions';
const MAX_BUNDLE_JSON_BYTES = 64 * 1024;
const MAX_BUNDLE_DECISIONS = 1024;
const MAX_BUNDLE_TITLE_CHARS = 1024;
const MAX_ISSUES = 4096;
const MAX_TEXT_CHARS = 4000;
const MAX_NAME_CHARS = 512;
// a changedSinceLast line names a decision's id, title and choice, and what it replaces
const MAX_CHANGE_LINE_CHARS = 2 * MAX_DECISION_FIELD_CHARS + 1024;
// The most bytes JSON.stringify writes for a record or decision list these readers take, so every one an export writes reads back:
// FIELD_BYTES per key, number or ASCII id, 6 bytes per UTF-16 unit of a string (a control character or lone surrogate is \uXXXX).
const FIELD_BYTES = 32;
const textBytes = (chars: number): number => FIELD_BYTES + 6 * chars;
const MAX_DECISION_BYTES = 3 * FIELD_BYTES + 2 * textBytes(MAX_DECISION_FIELD_CHARS) + MAX_DECISION_REFS * FIELD_BYTES;
const MAX_DECISIONS_BYTES = FIELD_BYTES + MAX_BUNDLE_DECISIONS * MAX_DECISION_BYTES;
const MAX_ISSUE_BYTES = 3 * FIELD_BYTES + textBytes(8) + 2 * textBytes(128) + textBytes(64) + textBytes(MAX_NAME_CHARS) + 3 * textBytes(MAX_TEXT_CHARS);
const MAX_RECORD_BYTES = 16 * FIELD_BYTES + textBytes(MAX_TITLE_CHARS) + textBytes(MAX_TEXT_CHARS) + 2 * textBytes(64)
  + MAX_DECISIONS_BYTES + MAX_BUNDLE_DECISIONS * FIELD_BYTES
  + MAX_DESIGN_SCREENS * (textBytes(MAX_NAME_CHARS) + 2 * (textBytes(MAX_NAME_CHARS) + textBytes(128)))
  + MAX_ISSUES * MAX_ISSUE_BYTES
  + 2 * MAX_BUNDLE_DECISIONS * textBytes(MAX_CHANGE_LINE_CHARS)
  + MAX_DESIGN_FILES * (textBytes(MAX_NAME_CHARS) + textBytes(64) + 2 * FIELD_BYTES);
// the next decision a design chat records must still be a decision id
const MAX_DECISION_NUMBER = 999_999;
const RECORD_ENTRY = /^versions\/v([1-9][0-9]{0,8})\.json$/;
const OBJECT_ENTRY = /^versions\/objects\/([0-9a-f]{64})$/;
const APP_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
const ORIGINAL_ID = /^[0-9a-f]{32}$/;
const DECISION_ID = /^D[1-9][0-9]{0,5}$/;
const REFERENCE_FILE = /^references\/R[1-9][0-9]{0,5}\.(?:png|jpg|gif|webp|json)$/;
const REFERENCE_IMAGE = /^references\/R[1-9][0-9]{0,5}\.(?:png|jpg|gif|webp)$/;
const REFERENCE_NOTE = /^references\/(R[1-9][0-9]{0,5})\.json$/;
const FEEDBACK_FILE = /^feedback\/F[1-9][0-9]{0,5}\.(?:png|json)$/;
const FEEDBACK_NOTE = /^feedback\/F[1-9][0-9]{0,5}\.png$/;
const JOURNEY_FILE = /^screens\/[^/]+\.journey\.(?:json|spec\.ts)$/;
// ImportAsset's names (assets.ts assetName), at most a file name long
const ASSET_FILE = /^assets\/([A-Za-z0-9_][A-Za-z0-9._-]{0,254})$/;
// Types already compressed are stored as they are.
const STORED_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|woff2?)$/i;

/** Why a design bundle is refused: the zip's own checks, then the bundle's. */
export type DesignBundleRefusal = ZipRefusal | 'badBundle' | 'badRecord' | 'hashMismatch' | 'missingObject' | 'filesMismatch' | 'badDecisions' | 'badFile' | 'controlFile';

/** A bundle read whole and checked: what an import writes. */
export interface DesignBundle {
  /** bundle.json's title on one line. */
  readonly title: string;
  readonly originalDesignId: string;
  readonly exportedAt: number;
  readonly appVersion: string;
  /** Ascending by version; the last one is the exported version, the only one with `files`, which are files/. */
  readonly records: readonly DesignVersionRecord[];
  /** Raw bytes by SHA-256, each hashing to its name. */
  readonly objects: ReadonlyMap<string, Uint8Array>;
  /** The exported version's current decisions, which the design chat starts with. */
  readonly decisions: readonly DesignResultDecision[];
  readonly includesReferences: boolean;
}

const refused = (reason: DesignBundleRefusal, text: LocalizedText, cause?: unknown): ArchiveRefusedError<DesignBundleRefusal> =>
  new ArchiveRefusedError(reason, text, cause === undefined ? undefined : { cause });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const oneLine = (text: string, max: number): string => boundedVisible(text.replace(/\s+/g, ' ').trim(), max).trim();
const shownName = (name: string): LocalizedText => verbatim(visibleText(name).slice(0, 200));
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const unavailableBeforeFiles = (): LocalizedText => l('Finished before Damocles kept version files');
const tooLarge = (): LocalizedText => l('This design holds more than a bundle carries ({0} files, {1} MB).', String(BUNDLE_LIMITS.entries), String(BUNDLE_LIMITS.uncompressedBytes / 1024 / 1024));

/** Whether a design-folder-relative path is a reference image or note, or a markup feedback file, which travel only when included. */
const isReferenceFile = (relPath: string): boolean => REFERENCE_FILE.test(relPath) || FEEDBACK_FILE.test(relPath);

/**
 * Whether design-folder-relative `relPath` travels in a bundle and lands in an imported folder: a designer file (D65), tokens.css,
 * inventory.json or an asset, and the reference and feedback files when `includeReferences`. Journey files, manifest.json and
 * decisions.md never do: core makes them again.
 */
export function carriedDesignFile(relPath: string, includeReferences: boolean): boolean {
  if (relPath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || segment.includes('\\') || isUnsafeWindowsName(segment))) return false;
  // a bundle travels between hosts, so it carries a designer file only as spelled, which the designer can edit on any host
  if (isDesignerRelative(relPath, false) || relPath === TOKENS_FILE || relPath === INVENTORY_FILE) return true;
  const asset = ASSET_FILE.exec(relPath);
  if (asset) return ASSET_EXTENSIONS.has(path.posix.extname(asset[1]!).slice(1).toLowerCase());
  return includeReferences && isReferenceFile(relPath);
}

/** bundle.json's opaque design id: names the design across its bundles, never the chat it came from. */
export function opaqueDesignId(designId: string): string {
  return createHash('sha256').update(designId).digest('hex').slice(0, 32);
}

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const isTextList = (value: unknown, maxItems: number, maxChars: number): value is string[] => Array.isArray(value) && value.length <= maxItems && value.every((item) => isText(item, maxChars));
const isCount = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const isDecisionId = (value: unknown): value is string => typeof value === 'string' && DECISION_ID.test(value) && Number(value.slice(1)) < MAX_DECISION_NUMBER;
const isDecisionIdList = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every(isDecisionId);

function resultDecisionOf(value: unknown): DesignResultDecision | undefined {
  if (!isRecord(value)) return undefined;
  const { id, title, chosen, replaces } = value;
  if (!isDecisionId(id) || !isText(title, MAX_DECISION_FIELD_CHARS) || !isText(chosen, MAX_DECISION_FIELD_CHARS)) return undefined;
  if (replaces !== undefined && !isDecisionIdList(replaces, MAX_DECISION_REFS)) return undefined;
  return { id, title: oneLine(title, MAX_DECISION_FIELD_CHARS), chosen: oneLine(chosen, MAX_DECISION_FIELD_CHARS), ...(replaces && replaces.length > 0 ? { replaces: [...replaces] } : {}) };
}

/** A list of current decisions: each well formed, each id once, none replacing another listed one, at most MAX_BUNDLE_DECISIONS. */
function decisionListOf(value: unknown): DesignResultDecision[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_BUNDLE_DECISIONS) return undefined;
  const decisions = value.map(resultDecisionOf);
  if (decisions.some((decision) => decision === undefined)) return undefined;
  const ids = new Set(decisions.map((decision) => decision!.id));
  if (ids.size !== decisions.length || decisions.some((decision) => decision!.replaces?.some((id) => ids.has(id)))) return undefined;
  return decisions as DesignResultDecision[];
}

function issueOf(value: unknown): DesignCheckIssue | undefined {
  if (!isRecord(value)) return undefined;
  const { rule, severity, screen, element, message, hint, skill, width, breakpoint, more } = value;
  if (!isText(rule, 128) || (severity !== 'error' && severity !== 'warning') || !isText(screen, MAX_NAME_CHARS) || !isText(element, MAX_TEXT_CHARS) || !isText(message, MAX_TEXT_CHARS)) return undefined;
  if ((hint !== undefined && !isText(hint, MAX_TEXT_CHARS)) || (skill !== undefined && !isText(skill, 128)) || (breakpoint !== undefined && !isText(breakpoint, 64))) return undefined;
  if ((width !== undefined && !isCount(width, 100_000)) || (more !== undefined && !isCount(more, 1_000_000))) return undefined;
  return {
    rule: oneLine(rule, 128), severity, screen: oneLine(screen, MAX_NAME_CHARS), element: oneLine(element, MAX_TEXT_CHARS), message: oneLine(message, MAX_TEXT_CHARS),
    ...(hint !== undefined ? { hint: oneLine(hint, MAX_TEXT_CHARS) } : {}), ...(skill !== undefined ? { skill: oneLine(skill, 128) } : {}), ...(width !== undefined ? { width } : {}),
    ...(breakpoint !== undefined ? { breakpoint: oneLine(breakpoint, 64) } : {}), ...(more !== undefined ? { more } : {}),
  };
}

function hashMapOf(value: unknown, maxEntries: number): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > maxEntries || !entries.every(([key, hash]) => key.length <= MAX_NAME_CHARS && isText(hash, 128))) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

/** A version's `files`: each a carried path naming a SHA-256 and a size, rebuilt from those fields only. */
function fileMapOf(value: unknown): Record<string, DesignVersionFile> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_DESIGN_FILES || !entries.every(([relPath, file]) => relPath.length <= MAX_NAME_CHARS && carriedDesignFile(relPath, true) && isVersionFile(file))) return undefined;
  return Object.fromEntries((entries as [string, DesignVersionFile][]).map(([relPath, { sha256, bytes }]) => [relPath, { sha256, bytes }]));
}

/**
 * A version record as a bundle carries it, rebuilt from its known fields only, with no design, chat or call id; `files` only
 * when `withFiles`. Undefined for anything else.
 */
function bundleRecordOf(value: unknown, version: number, withFiles: boolean): DesignVersionRecord | undefined {
  if (!isRecord(value) || value['schemaVersion'] !== 1 || value['version'] !== version) return undefined;
  const { designId, sessionId, toolCallId, title, contentHash, summary, finishedAt, screens, changedSinceLast, uncheckedDecisions, check, journeys: rawJourneys } = value;
  if (designId !== '' || sessionId !== '' || toolCallId !== '') return undefined;
  if (!isText(title, MAX_TITLE_CHARS) || !isSha256(contentHash) || !isText(summary, MAX_TEXT_CHARS)) return undefined;
  // the wire carries the time as ms since the epoch, never before it
  if (!isText(finishedAt, 64) || !(Date.parse(finishedAt) >= 0)) return undefined;
  const decisions = decisionListOf(value['decisions']);
  if (!decisions || !isTextList(screens, MAX_DESIGN_SCREENS, MAX_NAME_CHARS) || !isTextList(changedSinceLast, 2 * MAX_BUNDLE_DECISIONS, MAX_CHANGE_LINE_CHARS)) return undefined;
  if (uncheckedDecisions !== undefined && !isDecisionIdList(uncheckedDecisions, MAX_BUNDLE_DECISIONS)) return undefined;
  const screenHashes = value['screenHashes'] === undefined ? undefined : hashMapOf(value['screenHashes'], MAX_DESIGN_SCREENS);
  const renderHashes = value['renderHashes'] === undefined ? undefined : hashMapOf(value['renderHashes'], MAX_DESIGN_SCREENS);
  if ((value['screenHashes'] !== undefined && !screenHashes) || (value['renderHashes'] !== undefined && !renderHashes)) return undefined;
  if (!isRecord(check) || check['errors'] !== 0 || !Array.isArray(check['warnings']) || check['warnings'].length > MAX_ISSUES) return undefined;
  const warnings = check['warnings'].map(issueOf);
  if (warnings.some((issue) => issue === undefined) || !Array.isArray(rawJourneys) || rawJourneys.length > MAX_DESIGN_SCREENS) return undefined;
  let files: Record<string, DesignVersionFile> | undefined;
  if (withFiles) {
    files = fileMapOf(value['files']);
    if (!files) return undefined;
  } else if (value['files'] !== undefined) return undefined;
  return {
    schemaVersion: 1, version, designId: '', title: oneLine(title, MAX_TITLE_CHARS), sessionId: '', toolCallId: '', contentHash, decisions,
    ...(uncheckedDecisions !== undefined && uncheckedDecisions.length > 0 ? { uncheckedDecisions: [...uncheckedDecisions] } : {}),
    screens: screens.map((screen) => oneLine(screen, MAX_NAME_CHARS)),
    ...(screenHashes ? { screenHashes } : {}),
    ...(renderHashes ? { renderHashes } : {}),
    check: { errors: 0, warnings: warnings as DesignCheckIssue[] },
    // the journey files never travel, so no record of them does: the import runs its journeys again
    journeys: [],
    summary,
    changedSinceLast: [...changedSinceLast],
    finishedAt,
    ...(files ? { files } : {}),
  };
}

/** A version record as a bundle carries it: no design, chat or call id, and `files` only on the exported version. */
function exportedRecord(record: DesignVersionRecord, files: Readonly<Record<string, DesignVersionFile>> | undefined): DesignVersionRecord | undefined {
  const { files: _kept, ...rest } = record;
  return bundleRecordOf({ ...rest, designId: '', sessionId: '', toolCallId: '', ...(files ? { files } : {}) }, record.version, files !== undefined);
}

/** A reference's R<n>.json as a bundle carries it: its user message id emptied, since no entry of the source chat travels. */
function exportedReferenceJson(bytes: Uint8Array): Uint8Array | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
  return isRecord(value) ? Buffer.from(`${JSON.stringify({ ...value, ...(value['userEntryId'] !== undefined ? { userEntryId: '' } : {}) })}\n`) : undefined;
}

/**
 * The files of version `record` that `carries` keeps, by path: from its stored objects, or, for the latest version that predates
 * them, from the folder while it still holds exactly that version's content. Why not, otherwise, as soon as they pass a bundle's
 * unpacked bytes.
 */
async function versionFiles(designId: string, record: DesignVersionRecord, latest: boolean, imported: boolean, carries: (relPath: string) => boolean): Promise<Map<string, Uint8Array> | { readonly unavailable: LocalizedText }> {
  const files = new Map<string, Uint8Array>();
  if (record.files) {
    const kept = Object.entries(record.files).filter(([relPath]) => carries(relPath));
    if (kept.reduce((sum, [, file]) => sum + file.bytes, 0) > BUNDLE_LIMITS.uncompressedBytes) return { unavailable: tooLarge() };
    const store = versionObjects(designStateDirOf(designId));
    for (const [relPath, file] of kept) {
      const bytes = await store.read(file.sha256, file.bytes);
      if (!bytes) return { unavailable: l('The files of this version are missing.') };
      files.set(relPath, bytes);
    }
    return files;
  }
  // an import carries the files of its exported version only
  if (imported) return { unavailable: l('This version came in a bundle without its files.') };
  if (!latest) return { unavailable: unavailableBeforeFiles() };
  const hashes: Record<string, DesignVersionFile> = {};
  let size = 0;
  for await (const file of designContentFiles(designFolderOf(designId))) {
    hashes[file.path] = versionFileOf(file.bytes);
    if (!carries(file.path)) continue;
    size += file.bytes.length;
    if (size > BUNDLE_LIMITS.uncompressedBytes) return { unavailable: tooLarge() };
    files.set(file.path, file.bytes);
  }
  return contentHashOf(hashes) === record.contentHash ? files : { unavailable: unavailableBeforeFiles() };
}

/** What a version's files, by path to their byte count, add to its bundle: the files it always carries, then its references and feedback. */
function versionSizes(files: Iterable<readonly [string, number]>): Pick<Extract<DesignVersionChoice, { size: number }>, 'size' | 'referencesSize' | 'references' | 'feedback'> {
  let size = 0;
  let referencesSize = 0;
  let references = 0;
  let feedback = 0;
  for (const [relPath, bytes] of files) {
    if (carriedDesignFile(relPath, false)) size += bytes;
    else if (carriedDesignFile(relPath, true)) {
      referencesSize += bytes;
      if (REFERENCE_IMAGE.test(relPath)) references++;
      if (FEEDBACK_NOTE.test(relPath)) feedback++;
    }
  }
  return { size, referencesSize, references, feedback };
}

/** Whether the version store holds every object of `files`, read without inflating any. */
async function storedObjects(designId: string, files: Readonly<Record<string, DesignVersionFile>>): Promise<boolean> {
  const store = versionObjects(designStateDirOf(designId));
  for (const sha256 of new Set(Object.values(files).map((file) => file.sha256))) {
    if (!(await store.has(sha256))) return false;
  }
  return true;
}

/**
 * The export dialog's versions of design `designId`: each version with stored files, and the latest one that predates them while
 * the folder holds exactly its content, each with what its own files add; every other is offered disabled with why. Read fresh
 * at each call.
 */
export async function designVersionList(designId: string): Promise<DesignVersionList> {
  const stateDir = designStateDirOf(designId);
  const numbers = await versionNumbers(stateDir);
  const link = await readDesignLink(stateDir);
  const versions: DesignVersionChoice[] = [];
  let title: string | undefined;
  for (const version of numbers) {
    let record: DesignVersionRecord;
    try {
      record = await readVersionRecord(stateDir, version);
    } catch (err) {
      log('[DesignBundle] version %d of design %s cannot be read: %s', version, designId, err instanceof Error ? err.message : String(err));
      versions.push({ version, finishedAt: 0, unavailable: l('Damocles cannot read this version.') });
      continue;
    }
    title = record.title;
    const finishedAt = Date.parse(record.finishedAt) || 0;
    const counts = { decisions: record.decisions.length, screens: record.screens.length };
    if (record.files) {
      versions.push(await storedObjects(designId, record.files)
        ? { version, finishedAt, ...counts, ...versionSizes(Object.entries(record.files).map(([relPath, file]) => [relPath, file.bytes])) }
        : { version, finishedAt, unavailable: l('The files of this version are missing.') });
      continue;
    }
    const files = await versionFiles(designId, record, version === numbers.at(-1), link?.imported !== undefined, (relPath) => carriedDesignFile(relPath, true));
    if ('unavailable' in files) versions.push({ version, finishedAt, unavailable: files.unavailable });
    else versions.push({ version, finishedAt, ...counts, ...versionSizes([...files].map(([relPath, bytes]) => [relPath, bytes.length])) });
  }
  return { title: oneLine(title ?? link?.title ?? parsePageFolderId(designId)!.name, MAX_TITLE_CHARS), versions };
}

export interface DesignExportOptions {
  readonly version: number;
  readonly includeReferences: boolean;
  readonly appVersion: string;
  readonly now: number;
}

/**
 * Version `options.version` of design `designId` as a bundle, read only from its design folder and its state folder: the files a
 * folder may take in at that version (references and feedback only when asked for), v1 to that version's records with no chat
 * identity, that version's objects and decisions. Refused, with why, for a version the export dialog offers disabled or one
 * whose bundle would pass the bundle's bounds.
 */
export async function exportDesignBundle(designId: string, options: DesignExportOptions): Promise<{ readonly bytes: Uint8Array; readonly fileName: string } | { readonly refused: LocalizedText }> {
  const stateDir = designStateDirOf(designId);
  const numbers = await versionNumbers(stateDir);
  if (!numbers.includes(options.version)) return { refused: l('This design has no version {0}.', String(options.version)) };
  const records: DesignVersionRecord[] = [];
  for (const version of numbers.filter((number) => number <= options.version)) {
    let record: DesignVersionRecord;
    try {
      record = await readVersionRecord(stateDir, version);
    } catch (err) {
      log('[DesignBundle] version %d of design %s cannot be read: %s', version, designId, err instanceof Error ? err.message : String(err));
      return { refused: l('Damocles cannot read version {0} of this design, so it cannot be exported.', String(version)) };
    }
    records.push(record);
  }
  const chosen = records.at(-1)!;
  const link = await readDesignLink(stateDir);
  const carries = (relPath: string): boolean => {
    if (carriedDesignFile(relPath, options.includeReferences)) return true;
    if (!JOURNEY_FILE.test(relPath) && !isReferenceFile(relPath)) log('[DesignBundle] %s of design %s is no file a design folder takes in, so the bundle leaves it out', relPath, designId);
    return false;
  };
  const read = await versionFiles(designId, chosen, chosen.version === numbers.at(-1), link?.imported !== undefined, carries);
  if ('unavailable' in read) return { refused: read.unavailable };
  const carried = new Map<string, Uint8Array>();
  for (const [relPath, bytes] of read) {
    const kept = relPath.startsWith('references/') && relPath.endsWith('.json') ? exportedReferenceJson(bytes) : bytes;
    if (kept) carried.set(relPath, kept);
    else log('[DesignBundle] %s of design %s is not JSON, so the bundle leaves it out', relPath, designId);
  }
  const files = Object.fromEntries([...carried].map(([relPath, bytes]) => [relPath, versionFileOf(bytes)]));
  const exported = records.map((record) => exportedRecord(record, record === chosen ? files : undefined));
  const unreadable = exported.findIndex((record) => record === undefined);
  if (unreadable >= 0) return { refused: l('Damocles cannot read version {0} of this design, so it cannot be exported.', String(records[unreadable]!.version)) };
  const decisions = exported.at(-1)!.decisions;
  const title = oneLine(chosen.title, MAX_TITLE_CHARS) || parsePageFolderId(designId)!.name;
  const encoder = new TextEncoder();
  const bundleJson = {
    kind: 'design', schemaVersion: DESIGN_BUNDLE_SCHEMA_VERSION, title, version: chosen.version,
    originalDesignId: link?.imported?.originalDesignId ?? opaqueDesignId(designId), exportedAt: options.now, appVersion: options.appVersion,
  };
  const entries: ZipWriteEntry[] = [
    { name: BUNDLE_FILE, bytes: encoder.encode(`${JSON.stringify(bundleJson, null, 2)}\n`) },
    { name: DECISIONS_FILE, bytes: encoder.encode(`${JSON.stringify(decisions)}\n`) },
  ];
  for (const [relPath, bytes] of carried) entries.push({ name: `${FILES_PREFIX}${relPath}`, bytes, stored: STORED_EXTENSIONS.test(relPath) });
  for (const record of exported) entries.push({ name: `${VERSIONS_DIR}/v${record!.version}.json`, bytes: encoder.encode(`${JSON.stringify(record)}\n`) });
  const objects = new Map([...carried].map(([relPath, bytes]) => [files[relPath]!.sha256, bytes]));
  for (const [sha256, bytes] of objects) entries.push({ name: `${VERSIONS_DIR}/objects/${sha256}`, bytes });
  const badName = entries.find((entry) => Buffer.byteLength(entry.name) > MAX_ENTRY_NAME_BYTES || entryText(Buffer.from(entry.name, 'utf8').toString('latin1')) === undefined);
  if (badName) return { refused: l('This design has a file named {0}, which a bundle cannot carry. Rename it, then export again.', shownName(badName.name)) };
  const unpacked = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
  if (entries.length > BUNDLE_LIMITS.entries || unpacked > BUNDLE_LIMITS.uncompressedBytes) return { refused: tooLarge() };
  const bytes = await writeZip(entries);
  if (bytes.length > MAX_BUNDLE_BYTES) return { refused: l('This design\'s bundle would be larger than {0} MB, the most Damocles writes.', String(MAX_BUNDLE_BYTES / 1024 / 1024)) };
  // one reader decides what a bundle may hold, so an export never writes a bundle its own import refuses
  try {
    await readDesignBundle(bytes);
  } catch (err) {
    if (!(err instanceof ArchiveRefusedError)) throw err;
    log('[DesignBundle] the bundle of design %s v%d would be refused on import: %s', designId, chosen.version, err.reason);
    return { refused: err.text };
  }
  return { bytes, fileName: `${slugify(title) || 'design'}-v${chosen.version}${DESIGN_BUNDLE_EXTENSION}` };
}

function parseJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

/** `bytes` as JSON, or the refusal `reason` naming `what` when it is not UTF-8 JSON. */
function jsonOf(bytes: Uint8Array, reason: DesignBundleRefusal, what: LocalizedText): unknown {
  try {
    return parseJson(bytes);
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof TypeError) throw refused(reason, l('{0} in this bundle is not JSON.', what), err);
    throw err;
  }
}

/** bundle.json's fields, or why it is no design bundle's; a newer schema returns before any other field is read. */
function bundleJsonOf(bytes: Uint8Array): { readonly newer: NewerBundleSummary } | { readonly title: string; readonly version: number; readonly originalDesignId: string; readonly exportedAt: number; readonly appVersion: string } {
  const raw = jsonOf(bytes, 'badBundle', verbatim(BUNDLE_FILE));
  if (!isRecord(raw) || raw['kind'] !== 'design') throw refused('badBundle', l('This file is not a design bundle.'));
  const { schemaVersion, title, version, originalDesignId, exportedAt, appVersion } = raw;
  if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) throw refused('badBundle', l('bundle.json in this file names no format version.'));
  if (schemaVersion > DESIGN_BUNDLE_SCHEMA_VERSION) {
    return { newer: { kind: 'newer', schemaVersion, supported: DESIGN_BUNDLE_SCHEMA_VERSION, ...(typeof appVersion === 'string' && APP_VERSION.test(appVersion) ? { appVersion } : {}) } };
  }
  const valid = isText(title, MAX_BUNDLE_TITLE_CHARS) && typeof version === 'number' && Number.isSafeInteger(version) && version >= 1 && version <= 999_999_999
    && typeof originalDesignId === 'string' && ORIGINAL_ID.test(originalDesignId)
    && typeof exportedAt === 'number' && Number.isSafeInteger(exportedAt) && exportedAt >= 0 && exportedAt <= MAX_DATE_MS
    && typeof appVersion === 'string' && APP_VERSION.test(appVersion);
  if (!valid) throw refused('badBundle', l('bundle.json in this file is not a design bundle\'s.'));
  return { title: oneLine(title, MAX_TITLE_CHARS), version, originalDesignId, exportedAt, appVersion };
}

/**
 * A carried file core reads again after the import: inventory.json an inventory, a reference or feedback note a JSON object with
 * no user message id, and a reference's note naming its own image, which MapReference echoes.
 */
function checkCarriedContent(relPath: string, bytes: Uint8Array): void {
  const bad = (): ArchiveRefusedError<DesignBundleRefusal> => refused('badFile', l('{0} in this bundle is not one Damocles reads.', shownName(relPath)));
  if (relPath === INVENTORY_FILE) {
    if (bytes.length > MAX_INVENTORY_BYTES || !isInventory(jsonOf(bytes, 'badFile', shownName(relPath)))) throw bad();
    return;
  }
  const reference = REFERENCE_NOTE.exec(relPath);
  if (!reference && !(relPath.startsWith('feedback/') && relPath.endsWith('.json'))) return;
  if (bytes.length > (reference ? MAX_REFERENCE_JSON_BYTES : MAX_MARKUP_JSON_BYTES)) throw bad();
  const value = jsonOf(bytes, 'badFile', shownName(relPath));
  if (!isRecord(value) || (value['userEntryId'] !== undefined && value['userEntryId'] !== '')) throw bad();
  const image = value['image'];
  if (reference && (typeof image !== 'string' || !REFERENCE_IMAGE.test(image) || !image.startsWith(`references/${reference[1]!}.`))) throw bad();
}

/**
 * `bytes` read whole as a design bundle and checked before anything uses it: every bound, each entry's name and kind, each object
 * against its SHA-256, each version record whole, numbered up to bundle.json's version, with `files` only on that version and
 * naming only objects present, files/ equal to those files and each a file a design folder may take in, and decisions.json. A
 * newer format answers what it is. Throws ArchiveRefusedError naming the first refusal.
 */
export async function readDesignBundle(bytes: Uint8Array): Promise<DesignBundle | NewerBundleSummary> {
  const zip = openZip(bytes, BUNDLE_LIMITS);
  const bundleBytes = await zip.read(BUNDLE_FILE, MAX_BUNDLE_JSON_BYTES);
  if (!bundleBytes) throw refused('badBundle', l('This file holds no bundle.json, so it is not a design bundle.'));
  const head = bundleJsonOf(bundleBytes);
  if ('newer' in head) return head.newer;
  const fileEntries = new Map<string, string>();
  const recordEntries = new Map<number, string>();
  const objectEntries = new Map<string, string>();
  let decisionsEntry: string | undefined;
  for (const name of zip.names) {
    const text = entryText(name);
    if (text === undefined) throw refused('badName', l('This bundle holds an entry named {0}, which could reach outside it.', shownName(Buffer.from(name, 'latin1').toString('utf8'))));
    if (text === BUNDLE_FILE) continue;
    const record = RECORD_ENTRY.exec(text);
    const object = OBJECT_ENTRY.exec(text);
    if (text === DECISIONS_FILE) decisionsEntry = name;
    else if (record) recordEntries.set(Number(record[1]), name);
    else if (object) objectEntries.set(object[1]!, name);
    else if (text.startsWith(FILES_PREFIX) && carriedDesignFile(text.slice(FILES_PREFIX.length), true)) {
      const relPath = text.slice(FILES_PREFIX.length);
      if (isUncarried(relPath)) throw refused('controlFile', uncarriedRefusal(shownName(text)));
      fileEntries.set(relPath, name);
    } else throw refused('unexpectedEntry', l('This bundle holds {0}, which a design folder does not take in.', shownName(text)));
  }
  const clash = pathClash(fileEntries.keys(), (relPath) => shownName(`${FILES_PREFIX}${relPath}`));
  if (clash) throw refused('duplicate', clash);
  if (fileEntries.size > MAX_DESIGN_FILES) throw refused('filesMismatch', l('This bundle holds more than {0} files.', String(MAX_DESIGN_FILES)));
  const objects = new Map<string, Uint8Array>();
  for (const [sha256, name] of objectEntries) {
    await tick();
    const content = (await zip.read(name, MAX_SERVED_FILE_BYTES))!;
    if (sha256Of(content) !== sha256) throw refused('hashMismatch', l('{0} in this bundle does not match its SHA-256.', shownName(`versions/objects/${sha256}`)));
    objects.set(sha256, content);
  }
  const records: DesignVersionRecord[] = [];
  for (const version of [...recordEntries.keys()].sort((a, b) => a - b)) {
    if (version > head.version) throw refused('badRecord', l('This bundle holds version {0}, past the version {1} it exports.', String(version), String(head.version)));
    const raw = jsonOf((await zip.read(recordEntries.get(version)!, MAX_RECORD_BYTES))!, 'badRecord', l('Version {0}', String(version)));
    const record = bundleRecordOf(raw, version, version === head.version);
    if (!record) throw refused('badRecord', l('Version {0} in this bundle is not a version Damocles reads.', String(version)));
    records.push(record);
  }
  const exported = records.at(-1);
  if (!exported?.files || exported.version !== head.version) throw refused('badRecord', l('This bundle holds no record of the version {0} it exports.', String(head.version)));
  const files = exported.files;
  const missing = Object.entries(files).find(([, file]) => !objects.has(file.sha256));
  if (missing) throw refused('missingObject', l('Version {0} in this bundle names {1}, which the bundle does not hold.', String(head.version), shownName(missing[0])));
  const named = new Set(Object.values(files).map((file) => file.sha256));
  const unnamed = [...objects.keys()].find((sha256) => !named.has(sha256));
  if (unnamed !== undefined) throw refused('unexpectedEntry', l('{0} in this bundle belongs to no version.', shownName(`versions/objects/${unnamed}`)));
  if (fileEntries.size !== Object.keys(files).length) throw refused('filesMismatch', l('The files in this bundle are not its version\'s.'));
  for (const [relPath, file] of Object.entries(files)) {
    const name = fileEntries.get(relPath);
    const content = name === undefined ? undefined : await zip.read(name, MAX_SERVED_FILE_BYTES);
    if (!content || content.length !== file.bytes || sha256Of(content) !== file.sha256) throw refused('filesMismatch', l('The files in this bundle are not its version\'s.'));
    checkCarriedContent(relPath, content);
  }
  if (decisionsEntry === undefined) throw refused('badDecisions', l('This bundle holds no decisions.json.'));
  const decisions = decisionListOf(jsonOf((await zip.read(decisionsEntry, MAX_DECISIONS_BYTES))!, 'badDecisions', verbatim(DECISIONS_FILE)));
  if (!decisions) throw refused('badDecisions', l('decisions.json in this bundle is not a list of decisions Damocles reads.'));
  if (JSON.stringify(decisions) !== JSON.stringify(exported.decisions)) throw refused('badDecisions', l('decisions.json in this bundle is not its version\'s decisions.'));
  return {
    title: head.title, originalDesignId: head.originalDesignId, exportedAt: head.exportedAt, appVersion: head.appVersion, records, objects, decisions,
    includesReferences: Object.keys(files).some(isReferenceFile),
  };
}

/** `relPath` below `folder`, refused when it would land anywhere else. */
function within(folder: string, relPath: string): string {
  const target = path.join(folder, ...relPath.split('/'));
  const relative = path.relative(folder, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`The bundle path ${relPath} lands outside ${folder}`);
  return target;
}

/** Whether `dir` below the designs folder resolves to where its path says, through no link at the chat's folder or its state folder. */
function inPlace(dir: string): Promise<boolean> {
  return placedReads().settle((queries) => path.relative(canonicalPath(DAMOCLES_DESIGNS_DIR, queries), canonicalPath(dir, queries)).split(path.sep).join('/') === path.relative(DAMOCLES_DESIGNS_DIR, dir).split(path.sep).join('/'));
}

/** Removes an imported design's two folders, which only its import made, when its commit cannot be completed. */
export async function removeImportedDesign(designId: string): Promise<void> {
  await fs.rm(designFolderOf(designId), { recursive: true, force: true });
  await fs.rm(designStateDirOf(designId), { recursive: true, force: true });
}

export interface DesignImportTarget {
  /** The importing chat, whose folder the design lands in and which becomes its main chat. */
  readonly chatId: string;
  /** The new folder's name, `importedName`'s. */
  readonly name: string;
  /** The bundle file's name, kept in link.json. */
  readonly file: string;
}

/**
 * Writes `bundle` as the new design `<chat>.<name>`: its new state folder, whose link.json, written first, marks it imported and
 * names the importing chat as its main chat, so a commit cut short never leaves the design reading as the user's own; then the
 * new design folder with the exported version's files, every object and every version record under its own number with the new
 * design's id. A folder already there is refused, never filled; a failed write removes both folders.
 */
export async function commitDesignBundle(bundle: DesignBundle, target: DesignImportTarget): Promise<{ readonly designId: string; readonly folder: string; readonly records: readonly DesignVersionRecord[] } | { readonly refused: LocalizedText }> {
  const designId = pageFolderId(target.chatId, target.name);
  if (designId === undefined) return { refused: l('This chat cannot hold designs, so nothing was imported.') };
  const folder = designFolderOf(designId);
  const stateDir = designStateDirOf(designId);
  const taken = (): { readonly refused: LocalizedText } => ({ refused: l('A design folder named {0} is already there, so nothing was imported. Import the bundle again.', verbatim(target.name)) });
  await fs.mkdir(path.dirname(stateDir), { recursive: true, mode: 0o700 });
  try {
    await fs.mkdir(stateDir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return taken();
    throw err;
  }
  const made = [stateDir];
  const exported = bundle.records.at(-1)!;
  // the new folder holds exactly the exported version's files, so it reads as that version until an edit
  const records = bundle.records.map((record) => ({ ...record, designId, ...(record === exported ? { contentHash: contentHashOf(exported.files!) } : {}) }));
  const unplaced = (): { readonly refused: LocalizedText } => ({ refused: l('This chat\'s designs folder is not where Damocles keeps it, so nothing was imported.') });
  try {
    if (!(await inPlace(stateDir))) {
      await fs.rm(stateDir, { recursive: true, force: true });
      return unplaced();
    }
    const link: DesignLinkFile = {
      schemaVersion: 1, designId, folder, title: bundle.title || target.name, parentSessionId: target.chatId, designSessionId: null, superseded: [],
      imported: { file: target.file, originalDesignId: bundle.originalDesignId },
    };
    await fs.writeFile(within(stateDir, LINK_FILE), `${JSON.stringify(link, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    try {
      await fs.mkdir(folder, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        await fs.rm(stateDir, { recursive: true, force: true });
        return taken();
      }
      throw err;
    }
    made.push(folder);
    if (!(await inPlace(folder))) {
      for (const dir of made.reverse()) await fs.rm(dir, { recursive: true, force: true });
      return unplaced();
    }
    for (const [relPath, { sha256 }] of Object.entries(exported.files!)) {
      const file = within(folder, relPath);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, bundle.objects.get(sha256)!, { flag: 'wx' });
    }
    await fs.mkdir(within(stateDir, VERSIONS_DIR), { mode: 0o700 });
    const store = versionObjects(stateDir);
    for (const bytes of bundle.objects.values()) await store.put(bytes);
    for (const record of records) await fs.writeFile(within(stateDir, `${VERSIONS_DIR}/v${record.version}.json`), `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    for (const dir of made.reverse()) await fs.rm(dir, { recursive: true, force: true });
    throw err;
  }
  log('[DesignBundle] imported %d versions as design %s at %s', records.length, designId, folder);
  return { designId, folder, records };
}
