// An artifact page's call as both the preload and main check it (docs/artifacts.md "Saved state"); imports no host API, so
// the sandboxed preload and main share every rule.
import {
  ACTION_CALL_BURST,
  ACTION_CALL_REFILL_PER_SECOND,
  ARTIFACT_PAGE_OPS,
  MAX_ACTION_ARGS_BYTES,
  MAX_ARTIFACT_MODEL_PROMPT_BYTES,
  MAX_ARTIFACT_MODEL_SYSTEM_BYTES,
  MAX_ARTIFACT_MODEL_TOKENS_ASKED,
  MAX_ARTIFACT_OPEN_LINE,
  MAX_ARTIFACT_OPEN_PATH_CHARS,
  MAX_ARTIFACT_PAGE_TOOL_NAME_CHARS,
  MAX_ARTIFACT_SEND_BYTES,
  MAX_ARTIFACT_TOOL_INPUT_BYTES,
  MAX_STATE_DEPTH,
  MAX_STATE_KEYS,
  STATE_CALL_BURST,
  STATE_CALL_REFILL_PER_SECOND,
  STATE_QUOTA_BYTES,
  STATE_WRITE_BYTES_PER_SECOND,
  isStateKey,
  jsonDepthWithin,
  stateEntryBytes,
  utf8Bytes,
  type ArtifactActionRequest,
  type ArtifactPageError,
  type ArtifactPageRequest,
  type ArtifactPageResult,
  type ArtifactStateRequest,
} from '../../shared/artifact-page-api';

// The design renderer starts an artifact page's renderer with this switch to check it or render it for an export (check mode):
// its saved state starts as the snapshot the design renderer process holds for the page (none for an export) and lives in the
// page's memory; no call reaches main, core or state.json.
export const ARTIFACT_CHECK_SWITCH = '--damocles-artifact-check';
// check mode's one call, to the design renderer process: the page's snapshot, `[key, json][]`
export const ARTIFACT_CHECK_STATE_CHANNEL = 'damocles:artifact-page:check-state';

/** A saved state snapshot, `[key, json][]` of distinct keys within the key rules, the key count and the quota; undefined otherwise. */
export function parseStateSnapshot(raw: unknown): Array<[string, string]> | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_STATE_KEYS) return undefined;
  const seen = new Set<string>();
  const entries: Array<[string, string]> = [];
  let bytes = 0;
  for (const entry of raw as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined;
    const [key, json] = entry as unknown[];
    if (typeof key !== 'string' || typeof json !== 'string' || !isStateKey(key) || seen.has(key)) return undefined;
    bytes += stateEntryBytes(key, json);
    if (bytes > STATE_QUOTA_BYTES || !jsonDepthWithin(json, MAX_STATE_DEPTH)) return undefined;
    seen.add(key);
    entries.push([key, json]);
  }
  return entries;
}

/** Check mode's store, from `seed`: answers a call that passed `stateCallRefusal` as main and core would, with the same quota and key count. */
export function memoryState(seed: Iterable<readonly [string, string]> = []): (request: ArtifactStateRequest) => ArtifactPageResult {
  const values = new Map<string, string>(seed);
  let used = 0;
  for (const [key, json] of values) used += stateEntryBytes(key, json);
  const bytesOf = (key: string): number => {
    const json = values.get(key);
    return json === undefined ? 0 : stateEntryBytes(key, json);
  };
  return (request) => {
    switch (request.op) {
      case 'state.get': {
        const json = values.get(request.args[0]);
        return json === undefined ? { ok: true } : { ok: true, value: json };
      }
      case 'state.set': {
        const [key, json] = request.args;
        const next = used - bytesOf(key) + stateEntryBytes(key, json);
        if (next > STATE_QUOTA_BYTES || (!values.has(key) && values.size >= MAX_STATE_KEYS)) return { ok: false, error: 'quotaExceeded' };
        values.set(key, json);
        used = next;
        return { ok: true };
      }
      case 'state.remove':
        used -= bytesOf(request.args[0]);
        values.delete(request.args[0]);
        return { ok: true };
      case 'state.keys':
        return { ok: true, value: [...values.keys()] };
    }
  };
}

type ArgKind = 'string' | 'number' | 'string?' | 'number?';
// each call's arguments in order; `?` takes null too
const SIGNATURES: Readonly<Record<ArtifactPageRequest['op'], readonly ArgKind[]>> = {
  'state.get': ['string'],
  'state.set': ['string', 'string'],
  'state.remove': ['string'],
  'state.keys': [],
  'chat.send': ['string'],
  'openFile': ['string', 'number'],
  'model.complete': ['string', 'string?', 'number?'],
  'tools.call': ['string', 'string'],
};

const argFits = (arg: unknown, kind: ArgKind): boolean => (arg === null && kind.endsWith('?')) || typeof arg === kind.replace('?', '');

/** `{op, args}` with exactly those two own keys, a known call, its exact arity and argument types; undefined otherwise. */
export function parseArtifactPageRequest(raw: unknown): ArtifactPageRequest | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes('op') || !keys.includes('args')) return undefined;
  const { op, args } = raw as { op: unknown; args: unknown };
  if (!(ARTIFACT_PAGE_OPS as readonly unknown[]).includes(op) || !Array.isArray(args)) return undefined;
  const known = op as ArtifactPageRequest['op'];
  const signature = SIGNATURES[known];
  if (args.length !== signature.length) return undefined;
  // by index: `every` skips the holes a structured clone keeps
  for (let at = 0; at < args.length; at++) if (!argFits(args[at], signature[at]!)) return undefined;
  // the signature checks above are what make this the op's tuple
  return { op: known, args } as unknown as ArtifactPageRequest;
}

export const isStateRequest = (request: ArtifactPageRequest): request is ArtifactStateRequest => request.op.startsWith('state.');

/** One view's bucket of calls other than saved state, refilled by the time since `at` (milliseconds). */
export interface ActionRate {
  calls: number;
  at: number;
}

/** One view's buckets: saved state calls and the other calls apart. */
export interface PageRate {
  readonly state: StateRate;
  readonly actions: ActionRate;
}

export const newPageRate = (now: number): PageRate => ({ state: newStateRate(now), actions: { calls: ACTION_CALL_BURST, at: now } });

/** Why a parsed call is refused, spending the bucket of its kind for one it lets past them. */
export function pageCallRefusal(request: ArtifactPageRequest, rate: PageRate, now: number): ArtifactPageError | undefined {
  return isStateRequest(request) ? stateCallRefusal(request, rate.state, now) : actionCallRefusal(request, rate.actions, now);
}

const textLength = (text: string | null): number => text?.length ?? 0;
const isCount = (value: number | null, max: number): boolean => value === null || (Number.isInteger(value) && value >= 1 && value <= max);

/**
 * Why a call other than saved state is refused, spending the view's bucket for one it lets past it. Lengths in UTF-16 units,
 * which never exceed UTF-8 bytes, bound it before the bucket and the byte counts after it, so a flood costs no count. Each
 * argument's own bound keeps their sum within MAX_ACTION_ARGS_BYTES.
 */
export function actionCallRefusal(request: ArtifactActionRequest, rate: ActionRate, now: number): ArtifactPageError | undefined {
  const texts: ReadonlyArray<readonly [string | null, number]> = request.op === 'chat.send'
    ? [[request.args[0], MAX_ARTIFACT_SEND_BYTES]]
    : request.op === 'model.complete' ? [[request.args[0], MAX_ARTIFACT_MODEL_PROMPT_BYTES], [request.args[1], MAX_ARTIFACT_MODEL_SYSTEM_BYTES]]
      : request.op === 'tools.call' ? [[request.args[1], MAX_ARTIFACT_TOOL_INPUT_BYTES]] : [];
  if (request.args.reduce<number>((sum, arg) => sum + (typeof arg === 'string' ? arg.length : 0), 0) > MAX_ACTION_ARGS_BYTES) return 'invalid';
  if (texts.some(([text, max]) => textLength(text) > max)) return 'invalid';
  if (request.op === 'openFile') {
    const [path, line] = request.args;
    if (path.length === 0 || path.length > MAX_ARTIFACT_OPEN_PATH_CHARS || !isCount(line, MAX_ARTIFACT_OPEN_LINE)) return 'invalid';
  }
  if (request.op === 'model.complete' && !isCount(request.args[2], MAX_ARTIFACT_MODEL_TOKENS_ASKED)) return 'invalid';
  if (request.op === 'tools.call' && (request.args[0].length === 0 || request.args[0].length > MAX_ARTIFACT_PAGE_TOOL_NAME_CHARS)) return 'invalid';
  rate.calls = Math.min(ACTION_CALL_BURST, rate.calls + ((now - rate.at) / 1000) * ACTION_CALL_REFILL_PER_SECOND);
  rate.at = now;
  if (rate.calls < 1) return 'rateLimited';
  rate.calls -= 1;
  if (texts.some(([text, max]) => text !== null && utf8Bytes(text) > max)) return 'invalid';
  // a tool input is one JSON object, nested no deeper than a saved value, so core's one parse never recurses past it
  return request.op === 'tools.call' && (!request.args[1].startsWith('{') || !jsonDepthWithin(request.args[1], MAX_STATE_DEPTH)) ? 'invalid' : undefined;
}

/** One view's state call buckets, refilled by the time since `at` (milliseconds). */
export interface StateRate {
  calls: number;
  writeBytes: number;
  at: number;
}

export const newStateRate = (now: number): StateRate => ({ calls: STATE_CALL_BURST, writeBytes: STATE_WRITE_BYTES_PER_SECOND, at: now });

/**
 * Why a parsed call is refused, spending the view's buckets for one it lets past them. The checks that cost at most a key's
 * length run before the buckets and the scans of a set's JSON text after them, so a flood costs no scan. A get, remove or
 * keys call carries at most one key, which bounds its arguments.
 */
export function stateCallRefusal(request: ArtifactStateRequest, rate: StateRate, now: number): ArtifactPageError | undefined {
  const key = request.op === 'state.keys' ? undefined : request.args[0];
  if (key !== undefined && !isStateKey(key)) return 'invalid';
  const json = request.op === 'state.set' ? request.args[1] : undefined;
  if (json !== undefined && json.length > STATE_QUOTA_BYTES) return 'quotaExceeded';
  const seconds = (now - rate.at) / 1000;
  rate.at = now;
  rate.calls = Math.min(STATE_CALL_BURST, rate.calls + seconds * STATE_CALL_REFILL_PER_SECOND);
  rate.writeBytes = Math.min(STATE_WRITE_BYTES_PER_SECOND, rate.writeBytes + seconds * STATE_WRITE_BYTES_PER_SECOND);
  // UTF-16 units never exceed UTF-8 bytes: a set is admitted on its length and charged its exact size once counted
  const least = key !== undefined && json !== undefined ? key.length + json.length : 0;
  if (rate.calls < 1 || rate.writeBytes < least) return 'rateLimited';
  rate.calls -= 1;
  if (key === undefined || json === undefined) return undefined;
  const bytes = stateEntryBytes(key, json);
  rate.writeBytes -= bytes;
  if (bytes > STATE_QUOTA_BYTES) return 'quotaExceeded';
  return jsonDepthWithin(json, MAX_STATE_DEPTH) ? undefined : 'invalid';
}
