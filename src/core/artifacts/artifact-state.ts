// An artifact's saved state, its state.json (docs/artifacts.md "Saved state"). A process keeps one copy of each artifact's state
// for all its chats. A change takes the artifact's lock (write lane and proper-lockfile) and holds it until the change is written,
// so every process checks the quota against the state as it is under the lock. Logs carry ids and paths, never keys or values.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ArtifactStateSnapshot } from '../../shared/artifact-check';
import { isStateKey, jsonDepthWithin, MAX_STATE_DEPTH, MAX_STATE_KEYS, STATE_QUOTA_BYTES, stateEntryBytes } from '../../shared/artifact-page-api';
import { renameWithRetry } from '../config/json-config-write';
import { log } from '../logger';
import { readFolderFile, writeTextAtomic } from '../page-folders';
import { withArtifactLock } from './artifact-meta';
import { artifactFolderOf, INDEX_FILE, STATE_FILE } from './artifact-paths';

/** The quiet time after an artifact's last state change before it is written. */
export const STATE_WRITE_DELAY_MS = 100;
/** A run of changes holds the artifact's lock at most this long before it is written, so other writers wait no longer. */
export const STATE_MAX_HOLD_MS = 1000;
// state.json as core writes it: per entry at most 8 bytes of indent and punctuation plus twice its counted bytes (an escaped key).
export const MAX_STATE_FILE_BYTES: number = 2 * STATE_QUOTA_BYTES + 8 * MAX_STATE_KEYS + 8;
const MAX_KEPT_STATES = 8;
const MISSING = 'missing';

interface State {
  // key to the value's JSON text as JSON.stringify writes it, which the quota counts
  readonly values: Map<string, string>;
  bytes: number;
  // state.json's identity when this state was read or written
  stamp: string;
}

interface Hold {
  readonly state: State;
  readonly started: number;
  dirty: boolean;
  closing: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  release: () => void;
}

interface Entry {
  state: State | undefined;
  // from the first change until the hold starts closing
  hold: Promise<Hold> | undefined;
}

const entries = new Map<string, Entry>();
// per artifact id, its hold from opening until its write settled, which `peekArtifactStateBytes` reads without awaiting it
const openedHolds = new Map<string, Hold>();
// the lock runs not yet settled, which flushArtifactStates waits for
const running = new Set<Promise<void>>();
// per artifact id, the last state call queued (`inOrder`)
const queues = new Map<string, Promise<unknown>>();

const emptyState = (stamp: string): State => ({ values: new Map(), bytes: 0, stamp });

/** The artifact's entry, kept as the most recent; past MAX_KEPT_STATES the least recent one holding no lock is dropped. */
function entryOf(artifactId: string): Entry {
  const entry = entries.get(artifactId) ?? { state: undefined, hold: undefined };
  entries.delete(artifactId);
  entries.set(artifactId, entry);
  for (const [id, other] of entries) {
    if (entries.size <= MAX_KEPT_STATES) break;
    if (other.hold === undefined && id !== artifactId) entries.delete(id);
  }
  return entry;
}

const stateFileOf = (artifactId: string): string => path.join(artifactFolderOf(artifactId), STATE_FILE);

async function stampOf(file: string): Promise<string> {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return MISSING;
    throw err;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/** state.json's bytes as a state: an object of at most MAX_STATE_KEYS valid keys within the quota; undefined for anything else. */
function stateOf(bytes: Buffer, stamp: string): State | undefined {
  const text = bytes.toString('utf8');
  // checked before the parse, as JSON.stringify of each value recurses; the file's object is one level above its values
  if (!jsonDepthWithin(text, MAX_STATE_DEPTH + 1)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const state = emptyState(stamp);
  for (const [key, value] of Object.entries(parsed)) {
    if (!isStateKey(key) || state.values.size >= MAX_STATE_KEYS) return undefined;
    const json = JSON.stringify(value);
    state.values.set(key, json);
    state.bytes += stateEntryBytes(key, json);
  }
  return state.bytes <= STATE_QUOTA_BYTES ? state : undefined;
}

/** What is at state.json after a read found no file there: nothing, a link or other non-file, or a regular file after all. */
async function entryKindOf(file: string): Promise<'gone' | 'notFile' | 'file'> {
  try {
    const stat = await fs.lstat(file);
    return stat.isFile() && stat.nlink === 1 ? 'file' : 'notFile';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'gone';
    throw err;
  }
}

async function moveAside(artifactId: string, entry: Entry, file: string, why: string): Promise<State> {
  const aside = path.join(path.dirname(file), `state.corrupt-${Date.now()}.json`);
  await renameWithRetry(file, aside);
  log('[ArtifactState] the state.json of artifact %s is no saved state (%s), so its state starts empty; the file is now %s', artifactId, why, aside);
  return (entry.state = emptyState(MISSING));
}

/**
 * The artifact's state from disk, under its lock; `fresh` reads the file whatever its stamp, as a hold does, since an NFS home
 * answers lstat from a cache. A file that is no saved state is moved aside and the state starts empty.
 */
async function loadLocked(artifactId: string, entry: Entry, fresh: boolean): Promise<State> {
  const folder = artifactFolderOf(artifactId);
  const file = path.join(folder, STATE_FILE);
  for (let attempt = 0; ; attempt++) {
    // taken before the read, so a write between the two leaves a stamp the next check finds changed
    const stamp = await stampOf(file);
    if (!fresh && entry.state?.stamp === stamp) return entry.state;
    const read = await readFolderFile(folder, STATE_FILE, MAX_STATE_FILE_BYTES);
    if (read.kind === 'file') {
      const state = stateOf(read.bytes, stamp);
      return state ? (entry.state = state) : moveAside(artifactId, entry, file, 'invalid');
    }
    if (read.kind === 'tooLarge') return moveAside(artifactId, entry, file, 'tooLarge');
    const kind = await entryKindOf(file);
    if (kind === 'gone') return (entry.state = emptyState(MISSING));
    if (kind === 'notFile') return moveAside(artifactId, entry, file, 'not a file of its own');
    // the walk and the open saw different files: a write outside the lock, or a cached lstat on a network home
    if (attempt > 0) throw new Error(`The state.json of artifact ${artifactId} changed while it was read`);
  }
}

/** The state a read answers from: the held one, else the kept one while state.json is unchanged, else the file's. */
async function current(artifactId: string): Promise<State> {
  const entry = entryOf(artifactId);
  const held = await entry.hold;
  if (held && !held.closing) return held.state;
  const stamp = await stampOf(stateFileOf(artifactId));
  if (entry.state?.stamp === stamp) return entry.state;
  if (stamp === MISSING) return (entry.state = emptyState(MISSING));
  return withArtifactLock(artifactFolderOf(artifactId), () => loadLocked(artifactId, entry, false));
}

/**
 * The state's size (`stateEntryBytes` summed) as a page's read would count it now, this process's pending change included, without joining
 * the call order or taking the lock, and changing nothing: a state.json that is no saved state counts as 0 and stays for the
 * page's own read to move aside. Any error but a missing file or folder rejects.
 */
export async function peekArtifactStateBytes(artifactId: string): Promise<number> {
  const folder = artifactFolderOf(artifactId);
  const file = path.join(folder, STATE_FILE);
  for (let attempt = 0; ; attempt++) {
    // a hold still waiting for the lock has changed nothing yet, so the kept state or the file answers for it
    const held = openedHolds.get(artifactId);
    if (held) return held.state.bytes;
    const stamp = await stampOf(file);
    const kept = entries.get(artifactId)?.state;
    if (kept?.stamp === stamp) return kept.bytes;
    if (stamp === MISSING) return 0;
    const read = await readFolderFile(folder, STATE_FILE, MAX_STATE_FILE_BYTES);
    if (read.kind === 'file') return stateOf(read.bytes, stamp)?.bytes ?? 0;
    if (read.kind === 'tooLarge' || (await entryKindOf(file)) !== 'file') return 0;
    // the walk and the open saw different files, as in loadLocked
    if (attempt > 0) throw new Error(`The state.json of artifact ${artifactId} changed while it was read`);
  }
}

/** A saved state's keys with their values' JSON text as state.json's text, as core writes it. */
export function stateFileText(values: Iterable<readonly [key: string, json: string]>): string {
  // one entry per line, so the agent can read the file
  const lines = Array.from(values, ([key, json]) => `  ${JSON.stringify(key)}: ${json}`);
  return lines.length === 0 ? '{}\n' : `{\n${lines.join(',\n')}\n}\n`;
}

/** `bytes` as state.json's text as core writes it, when they hold a saved state within every bound; undefined otherwise. */
export function savedStateText(bytes: Buffer): string | undefined {
  const state = bytes.length <= MAX_STATE_FILE_BYTES ? stateOf(bytes, MISSING) : undefined;
  return state ? stateFileText(state.values) : undefined;
}

/**
 * The saved state an export carries: the state as a page's read takes it from disk, a file that is no saved state moved aside
 * and logged; undefined while it holds no key. The caller holds the artifact's lock, taken once `releaseArtifactState` let the
 * pending change be written.
 */
export async function exportedState(artifactId: string): Promise<ArtifactStateSnapshot | undefined> {
  const state = await loadLocked(artifactId, entryOf(artifactId), true);
  return state.values.size === 0 ? undefined : [...state.values];
}

async function writeState(artifactId: string, entry: Entry, state: State): Promise<void> {
  const file = stateFileOf(artifactId);
  // a pending change never brings back an artifact removed meanwhile
  if (!(await isFile(path.join(artifactFolderOf(artifactId), INDEX_FILE)))) {
    if (entry.state === state) entry.state = undefined;
    log('[ArtifactState] artifact %s was removed, so its pending saved state is not written', artifactId);
    return;
  }
  try {
    await writeTextAtomic(file, stateFileText(state.values), { mode: 0o600, createFolder: false });
    state.stamp = await stampOf(file);
  } catch (err) {
    // the kept state holds what never reached the file, so the next read takes the file again
    if (entry.state === state) entry.state = undefined;
    throw err;
  }
}

/** Takes the artifact's lock and holds it, with the state as it is under it, until the hold is released and its changes written. */
function openHold(artifactId: string, entry: Entry): Promise<Hold> {
  let opened = false;
  const hold = new Promise<Hold>((resolve, reject) => {
    const run = withArtifactLock(artifactFolderOf(artifactId), async () => {
      const state = await loadLocked(artifactId, entry, true);
      let quiet!: () => void;
      const released = new Promise<void>((resolveQuiet) => {
        quiet = resolveQuiet;
      });
      const held: Hold = {
        state,
        started: Date.now(),
        dirty: false,
        closing: false,
        timer: undefined,
        release: () => {
          clearTimeout(held.timer);
          held.closing = true;
          if (entry.hold === hold) entry.hold = undefined;
          quiet();
        },
      };
      opened = true;
      openedHolds.set(artifactId, held);
      resolve(held);
      try {
        await released;
        if (held.dirty) await writeState(artifactId, entry, state);
      } finally {
        openedHolds.delete(artifactId);
      }
    });
    const settled = run.then(() => undefined, (err: unknown) => {
      if (entry.hold === hold) entry.hold = undefined;
      if (!opened) reject(err);
      else log('[ArtifactState] writing the saved state of artifact %s to %s failed: %O', artifactId, stateFileOf(artifactId), err);
    });
    running.add(settled);
    void settled.then(() => running.delete(settled));
  });
  return hold;
}

function schedule(held: Hold): void {
  clearTimeout(held.timer);
  const left = held.started + STATE_MAX_HOLD_MS - Date.now();
  held.timer = setTimeout(held.release, Math.max(0, Math.min(STATE_WRITE_DELAY_MS, left)));
}

/** Runs `apply` on the state under the artifact's lock; a change is written STATE_WRITE_DELAY_MS after the last one. */
async function change<T>(artifactId: string, apply: (state: State) => { readonly result: T; readonly changed: boolean }): Promise<T> {
  // a change never brings back a removed artifact's folder
  if (!(await isFile(path.join(artifactFolderOf(artifactId), INDEX_FILE)))) throw new Error(`Artifact ${artifactId} has no index.html`);
  const entry = entryOf(artifactId);
  const held = await (entry.hold ??= openHold(artifactId, entry));
  if (held.closing) return change(artifactId, apply);
  const { result, changed } = apply(held.state);
  if (changed) {
    held.dirty = true;
    schedule(held);
  } else if (!held.dirty) held.release();
  return result;
}

function checkedKey(key: string): string {
  if (!isStateKey(key)) throw new Error('Not a saved state key');
  return key;
}

/** Whether the asking chat may open the artifact; it throws when not. */
export type StateAccessCheck = () => Promise<void>;

/**
 * Runs `fn` once every state call on `artifactId` queued before it settled, `check` first, so a page's calls apply in the order
 * they arrive whatever IO each one waits for.
 */
function inOrder<T>(artifactId: string, check: StateAccessCheck, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(artifactId) ?? Promise.resolve()).then(async () => {
    await check();
    return fn();
  });
  const settled = run.then(() => undefined, () => undefined);
  queues.set(artifactId, settled);
  void settled.then(() => {
    if (queues.get(artifactId) === settled) queues.delete(artifactId);
  });
  return run;
}

/** The value's JSON text under `key`; undefined when it has none. */
export function artifactStateGet(artifactId: string, key: string, check: StateAccessCheck): Promise<{ readonly json: string } | undefined> {
  return inOrder(artifactId, check, async () => {
    const json = (await current(artifactId)).values.get(checkedKey(key));
    return json === undefined ? undefined : { json };
  });
}

/** The keys and the state's size (`stateEntryBytes` summed). */
export function artifactStateKeys(artifactId: string, check: StateAccessCheck): Promise<{ readonly keys: readonly string[]; readonly bytes: number }> {
  return inOrder(artifactId, check, async () => {
    const state = await current(artifactId);
    return { keys: [...state.values.keys()], bytes: state.bytes };
  });
}

/** Every key with its value's JSON text, as `artifactStateGet` would answer each one at this point of the call order. */
export function artifactStateSnapshot(artifactId: string, check: StateAccessCheck): Promise<ArtifactStateSnapshot> {
  return inOrder(artifactId, check, async () => [...(await current(artifactId)).values]);
}

/**
 * Sets `key` to the value `json` holds, kept as JSON.stringify writes it; 'quotaExceeded', changing nothing, when the state would
 * pass STATE_QUOTA_BYTES or MAX_STATE_KEYS. Answers the state's size after it.
 */
export function artifactStateSet(artifactId: string, key: string, json: string, check: StateAccessCheck): Promise<{ readonly bytes: number } | 'quotaExceeded'> {
  return inOrder(artifactId, check, async () => {
    checkedKey(key);
    if (!jsonDepthWithin(json, MAX_STATE_DEPTH)) throw new Error(`A saved state value nests more than ${MAX_STATE_DEPTH} arrays and objects`);
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch (err) {
      // a SyntaxError's message quotes the text
      if (err instanceof SyntaxError) throw new Error('A saved state value is not JSON text');
      throw err;
    }
    const text = JSON.stringify(value);
    const entryBytes = stateEntryBytes(key, text);
    if (entryBytes > STATE_QUOTA_BYTES) return 'quotaExceeded';
    return change<{ readonly bytes: number } | 'quotaExceeded'>(artifactId, (state) => {
      const old = state.values.get(key);
      if (old === text) return { result: { bytes: state.bytes }, changed: false };
      const bytes = state.bytes - (old === undefined ? 0 : stateEntryBytes(key, old)) + entryBytes;
      if (bytes > STATE_QUOTA_BYTES || (old === undefined && state.values.size >= MAX_STATE_KEYS)) return { result: 'quotaExceeded', changed: false };
      state.values.set(key, text);
      state.bytes = bytes;
      return { result: { bytes }, changed: true };
    });
  });
}

/** Removes `key`; answers the state's size after it. */
export function artifactStateRemove(artifactId: string, key: string, check: StateAccessCheck): Promise<{ readonly bytes: number }> {
  return inOrder(artifactId, check, () => {
    checkedKey(key);
    return change(artifactId, (state) => {
      const old = state.values.get(key);
      if (old === undefined) return { result: { bytes: state.bytes }, changed: false };
      state.values.delete(key);
      state.bytes -= stateEntryBytes(key, old);
      return { result: { bytes: state.bytes }, changed: true };
    });
  });
}

/** Removes every key. */
export function artifactStateClear(artifactId: string, check: StateAccessCheck): Promise<{ readonly bytes: number }> {
  return inOrder(artifactId, check, () => change(artifactId, (state) => {
    const changed = state.values.size > 0;
    state.values.clear();
    state.bytes = 0;
    return { result: { bytes: 0 }, changed };
  }));
}

/**
 * Lets `artifactId`'s pending change go to be written now. Its write holds the artifact's write lane, so a `withArtifactLock` body
 * queued after this resolves runs once that write landed or failed (logged).
 */
export async function releaseArtifactState(artifactId: string): Promise<void> {
  const hold = entries.get(artifactId)?.hold;
  if (!hold) return;
  const [opened] = await Promise.allSettled([hold]);
  // a hold that failed to open refused its change to the caller, so there is nothing of it to write
  if (opened.status === 'fulfilled') opened.value.release();
}

/** Writes every pending change now and settles once every write landed or failed (logged), as the process ends. */
export async function flushArtifactStates(): Promise<void> {
  const holds = await Promise.allSettled([...entries.values()].flatMap((entry) => entry.hold ?? []));
  // a hold that failed to open refused its change to the caller, so there is nothing of it to write
  for (const hold of holds) if (hold.status === 'fulfilled') hold.value.release();
  await Promise.all([...running]);
}
