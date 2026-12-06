// An artifact page's preload: `window.damocles`, built in the page's own world, so its errors are that world's and its
// objects stay frozen there. The page reaches main only through `send` (docs/artifacts.md "Saved state", "Page actions").
import { contextBridge, ipcRenderer } from 'electron';
import { ARTIFACT_PAGE_API_VERSION, ARTIFACT_PAGE_CHANNEL, QUOTA_EXCEEDED_ERROR_NAME, type ArtifactPageResult, type ArtifactStateRequest } from '../../shared/artifact-page-api';
import { ARTIFACT_CHECK_STATE_CHANNEL, ARTIFACT_CHECK_SWITCH, isStateRequest, memoryState, newPageRate, pageCallRefusal, parseArtifactPageRequest, parseStateSnapshot } from './artifact-page-channels';

// main keeps the same buckets per view; these keep a flood off main
const rate = newPageRate(performance.now());
const checkMode = process.argv.includes(ARTIFACT_CHECK_SWITCH);
// asked at the page's first call; a snapshot that fails or does not parse leaves every call unavailable
let checkStore: Promise<((request: ArtifactStateRequest) => ArtifactPageResult) | undefined> | undefined;
const snapshotStore = (): NonNullable<typeof checkStore> => (checkStore ??= (ipcRenderer.invoke(ARTIFACT_CHECK_STATE_CHANNEL) as Promise<unknown>).then((raw) => {
  const seed = parseStateSnapshot(raw);
  return seed && memoryState(seed);
}, () => undefined));
// Main logs a view's first overflow, so one overflowing call at a time still goes to main until main refused one.
let mainRefused = false;
let probing = false;

/** The page's one way to main: the preload's own checks and rate first, then the one invoke channel. */
async function send(op: unknown, args: unknown): Promise<ArtifactPageResult> {
  const request = parseArtifactPageRequest({ op, args });
  if (!request) return { ok: false, error: 'invalid' };
  const refusal = pageCallRefusal(request, rate, performance.now());
  if (checkMode) {
    if (refusal) return { ok: false, error: refusal };
    // a checked or exported page sends nothing and opens nothing
    if (!isStateRequest(request)) return { ok: false, error: 'unavailable' };
    const store = await snapshotStore();
    return store ? store(request) : { ok: false, error: 'unavailable' };
  }
  // only a saved state overflow probes main, whose log names that rate
  const probe = refusal === 'rateLimited' && isStateRequest(request) && !mainRefused && !probing;
  if (refusal && !probe) return { ok: false, error: refusal };
  probing ||= probe;
  // main logs why it refused; Electron's rejection text names the channel, which the page must not see
  const result = await (ipcRenderer.invoke(ARTIFACT_PAGE_CHANNEL, request) as Promise<ArtifactPageResult>).catch((): ArtifactPageResult => ({ ok: false, error: 'unavailable' }));
  if (probe) {
    probing = false;
    mainRefused = !result.ok && result.error === 'rateLimited';
  }
  return result;
}

/**
 * Defines the frozen `window.damocles` in the page's main world. executeInMainWorld runs this function from its source text,
 * so its body may name nothing outside itself but the page world's globals; JSON is read before any page script runs.
 */
function installPageApi(call: typeof send, version: number, quotaErrorName: string): void {
  const { parse, stringify } = JSON;
  const freeze = Object.freeze;
  // Chromium's DOMException subclass, which localStorage throws; a realm without it gets a DOMException of that name
  const QuotaError = (globalThis as { QuotaExceededError?: new (message: string) => DOMException }).QuotaExceededError;
  const quotaError = (message: string): DOMException => (typeof QuotaError === 'function' ? new QuotaError(message) : new DOMException(message, quotaErrorName));
  const answer = async (op: string, args: readonly string[]): Promise<unknown> => {
    const result = await call(op, args);
    if (result.ok) return result.value;
    if (result.error === 'quotaExceeded') throw quotaError('The artifact\'s saved state has no room for this value.');
    if (result.error === 'invalid') throw new TypeError('The saved state key or value is not allowed.');
    if (result.error === 'rateLimited') throw new Error('Too many saved state calls; try again shortly.');
    throw new Error('Saved state is unavailable.');
  };
  const ACTION_ERRORS: Readonly<Record<string, string>> = {
    rateLimited: 'Too many calls; try again shortly.',
    noGesture: 'This call needs a click or key press in the page first.',
    busy: 'A model call of this page is still running.',
    denied: 'The user denied the model call.',
    refused: 'The chat refused the call.',
    cancelled: 'The call was cancelled.',
    failed: 'The model call failed.',
    timeout: 'The model call timed out.',
  };
  const act = async (op: string, args: ReadonlyArray<string | number | null>): Promise<unknown> => {
    const result = await call(op, args);
    if (result.ok) return result.value;
    if (result.error === 'invalid') throw new TypeError('The call\'s arguments are not allowed.');
    throw new Error(ACTION_ERRORS[result.error] ?? 'This call is unavailable.');
  };
  const optional = <T>(value: unknown, type: 'string' | 'number', name: string): T | null => {
    if (value === undefined) return null;
    if (typeof value !== type) throw new TypeError(`The model call's ${name} is a ${type}.`);
    return value as T;
  };
  const keyOf = (key: unknown): string => {
    if (typeof key !== 'string') throw new TypeError('A saved state key is a string.');
    return key;
  };
  const state = freeze({
    get: freeze(async (key: unknown): Promise<unknown> => {
      const json = await answer('state.get', [keyOf(key)]);
      return typeof json === 'string' ? parse(json) : undefined;
    }),
    set: freeze(async (key: unknown, value: unknown): Promise<void> => {
      const name = keyOf(key);
      let json: string | undefined;
      try {
        json = stringify(value);
      } catch (err) {
        throw new TypeError('The value has no JSON form.', { cause: err });
      }
      if (json === undefined) throw new TypeError('The value has no JSON form.');
      await answer('state.set', [name, json]);
    }),
    remove: freeze(async (key: unknown): Promise<void> => {
      await answer('state.remove', [keyOf(key)]);
    }),
    keys: freeze(async (): Promise<unknown> => answer('state.keys', [])),
  });
  const chat = freeze({
    send: freeze(async (text: unknown): Promise<void> => {
      if (typeof text !== 'string') throw new TypeError('The text is a string.');
      await act('chat.send', [text]);
    }),
  });
  const openFile = freeze(async (path: unknown, line: unknown = 1): Promise<void> => {
    if (typeof path !== 'string' || typeof line !== 'number') throw new TypeError('The path is a string and the line a number.');
    await act('openFile', [path, line]);
  });
  const model = freeze({
    complete: freeze(async (request: unknown): Promise<string> => {
      if (typeof request !== 'object' || request === null) throw new TypeError('The model call takes {prompt, system?, maxTokens?}.');
      const { prompt, system, maxTokens } = request as { prompt?: unknown; system?: unknown; maxTokens?: unknown };
      if (typeof prompt !== 'string') throw new TypeError('The model call\'s prompt is a string.');
      const reply = await act('model.complete', [prompt, optional<string>(system, 'string', 'system'), optional<number>(maxTokens, 'number', 'maxTokens')]);
      if (typeof reply !== 'string') throw new Error('This call is unavailable.');
      return reply;
    }),
  });
  const tools = freeze({
    call: freeze(async (name: unknown, input: unknown): Promise<unknown> => {
      if (typeof name !== 'string' || typeof input !== 'object' || input === null || Array.isArray(input)) throw new TypeError('A tool call takes a tool name and an input object.');
      let json: string | undefined;
      try {
        json = stringify(input);
      } catch (err) {
        throw new TypeError('The tool input has no JSON form.', { cause: err });
      }
      const result = await call('tools.call', [name, json]);
      if (result.ok) {
        const value = result.value as { text?: unknown; isError?: unknown } | undefined;
        if (typeof value?.text !== 'string') throw new Error('This call is unavailable.');
        return freeze({ text: value.text, isError: value.isError === true });
      }
      if (result.error === 'invalid') throw new TypeError('The tool name or input is not allowed: the input is one object of at most 64 KiB as JSON.');
      if (result.error === 'busy') throw new Error('Too many tool calls of this page are running; wait for one to finish.');
      throw new Error(result.message ?? ACTION_ERRORS[result.error] ?? 'This call is unavailable.');
    }),
  });
  Object.defineProperty(globalThis, 'damocles', { value: freeze({ version, state, chat, openFile, model, tools }), enumerable: true });
}

// contextBridge copies an exposed object into the page without its prototype chain's DOMException, and freezing in this
// world does not carry; building the API in the page's world keeps both.
contextBridge.executeInMainWorld({ func: installPageApi, args: [send, ARTIFACT_PAGE_API_VERSION, QUOTA_EXCEEDED_ERROR_NAME] });
