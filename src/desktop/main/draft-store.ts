import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { DraftRecord } from '../../shared/damocles-bridge';
import { blobsOf, draftBlobName, DRAFT_VERSION, isDraftBlobName, pageParts, parseStoredDraft, type DraftBlobs, type StoredDraft } from './draft-parts';
import { HOT_EXIT_DELAY_MS, HotExitStore } from './hot-exit-store';
import { MAX_HELD_PROMPT_CHARS } from './panel-state-store';

// Under userData, a credential control file to every agent tool (src/core/control-files.ts).
export const DRAFT_DIR = 'drafts';
// Under DRAFT_DIR: each image's and screenshot's base64, named by its SHA-256.
export const DRAFT_BLOB_DIR = 'blobs';
const DRAFT_FILE = /^[0-9a-f]{64}\.json$/;
// A record within MAX_HELD_PROMPT_CHARS characters, each at most three UTF-8 bytes, and its framing; a blob's data within the same.
const MAX_DRAFT_FILE_BYTES: number = 3 * MAX_HELD_PROMPT_CHARS + 1024;

/** A draft's file name: the hash of its authority and chat key, so no id reaches the file system. */
export function draftFileName(authority: string, chatKey: string): string {
  return `${createHash('sha256').update(`${authority}\n${chatKey}`).digest('hex')}.json`;
}

/**
 * Each chat's composer draft in `<userData>/drafts/`: one small record per chat, written a second after its last change, and each
 * image and element screenshot it names in `blobs/`, written once, before the first record that names it (hot-exit-store.ts).
 */
export class DraftStore {
  private readonly log: (line: string) => void;
  private readonly records: HotExitStore;
  private readonly blobs: HotExitStore;
  // blobs on disk or handed to their store, so an unchanged image is never written again
  private readonly known = new Set<string>();

  constructor(userDataDir: string, log: (line: string) => void, delayMs: number = HOT_EXIT_DELAY_MS) {
    this.log = log;
    this.records = new HotExitStore(path.join(userDataDir, DRAFT_DIR), log, 'drafts', delayMs);
    this.blobs = new HotExitStore(path.join(userDataDir, DRAFT_DIR, DRAFT_BLOB_DIR), log, 'drafts', delayMs);
  }

  /** Data a change names: each blob not yet known is written now, and its store holds the data only until it lands. */
  keepBlobs(blobs: DraftBlobs): void {
    for (const [name, data] of blobs) {
      if (this.known.has(name)) continue;
      this.known.add(name);
      this.blobs.changed(name, () => data, true);
    }
  }

  /** The draft changed: its record is written a second after its last change, or at once when `now`, once every blob it names landed. */
  changed(draft: StoredDraft, now = false): void {
    const named = blobsOf(draft);
    this.records.changed(draftFileName(draft.authority, draft.chatKey), async () => {
      const landed = await Promise.all(named.map((name) => this.blobs.flush(name)));
      if (landed.includes(false)) throw new Error(`${landed.filter((each) => !each).length} of the blobs it names are not on disk`);
      return JSON.stringify({ version: DRAFT_VERSION, ...draft });
    }, now);
  }

  remove(authority: string, chatKey: string): void {
    this.records.remove(draftFileName(authority, chatKey));
  }

  /**
   * Writes pending drafts now, one chat's or every one, a failed one again, and resolves once its writes and removals, one queued
   * meanwhile included, settled: whether they landed. A park, an unload, a kept first prompt and the quit await it.
   */
  async flush(authority?: string, chatKey?: string): Promise<boolean> {
    if (authority === undefined || chatKey === undefined) {
      const [landed] = await Promise.all([this.records.flush(), this.blobs.flush()]);
      return landed;
    }
    return this.records.flush(draftFileName(authority, chatKey));
  }

  /**
   * Every readable draft's record, at launch before any write; a malformed one, or one filed under another chat's name, is logged and
   * left alone. Then the blobs no listed record names are removed, unless a record could not be read, which may name any of them.
   */
  async list(): Promise<StoredDraft[]> {
    const drafts: StoredDraft[] = [];
    for (const { name, text } of await this.records.list((name) => DRAFT_FILE.test(name), MAX_DRAFT_FILE_BYTES)) {
      const draft = text === undefined ? undefined : parseStoredDraft(parsedJson(text));
      if (draft && draftFileName(draft.authority, draft.chatKey) === name) drafts.push(draft);
      else this.log(`[drafts] ignoring malformed ${name}`);
    }
    const named = new Set(drafts.flatMap(blobsOf));
    const unnamed: string[] = [];
    for (const name of await this.blobs.names(isDraftBlobName)) {
      if (named.has(name) || !this.records.complete) this.known.add(name);
      else unnamed.push(name);
    }
    for (const name of unnamed) this.blobs.remove(name);
    if (unnamed.length > 0) this.log(`[drafts] removing ${unnamed.length} blobs no draft names`);
    return drafts;
  }

  /** The page's parts of a draft, its blobs read; an image or a screenshot whose blob is missing or unreadable is left out and counted. */
  async page(draft: StoredDraft): Promise<{ readonly record: DraftRecord; readonly missing: number }> {
    const names = [...new Set(blobsOf(draft))];
    const data = await Promise.all(names.map(async (name) => [name, await this.blob(name)] as const));
    return pageParts(draft, new Map(data.flatMap(([name, text]) => (text === undefined ? [] : [[name, text] as const]))));
  }

  private async blob(name: string): Promise<string | undefined> {
    const data = await this.blobs.read(name, MAX_DRAFT_FILE_BYTES);
    if (data === undefined || draftBlobName(data) === name) return data;
    this.log(`[drafts] ignoring blob ${name}, whose data does not match its name`);
    return undefined;
  }
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
