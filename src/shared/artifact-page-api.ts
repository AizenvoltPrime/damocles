// The calls an artifact page makes through `window.damocles`, their limits and their answers (docs/artifacts.md "Saved state").
// The preload, main, core and a page outside Damocles all import this file, so it imports nothing and uses no host API.

/** `window.damocles.version`. */
export const ARTIFACT_PAGE_API_VERSION = 1;

/** The one invoke channel from an artifact page's preload to main. */
export const ARTIFACT_PAGE_CHANNEL = 'damocles:artifact-page:call';

/** The FEATURES name of the artifacts.state* wire messages. */
export const ARTIFACTS_STATE_FEATURE = 'artifacts.state';

export const ARTIFACT_PAGE_OPS = ['state.get', 'state.set', 'state.remove', 'state.keys', 'chat.send', 'openFile', 'model.complete', 'tools.call'] as const;
export type ArtifactPageOp = (typeof ARTIFACT_PAGE_OPS)[number];

/**
 * A page's call as the preload sends it; `json` is the value's or the tool input's JSON text, made in the page's world. A model
 * call's `system` and `maxTokens` are null when the page gave none.
 */
export type ArtifactPageRequest =
  | { readonly op: 'state.get'; readonly args: readonly [key: string] }
  | { readonly op: 'state.set'; readonly args: readonly [key: string, json: string] }
  | { readonly op: 'state.remove'; readonly args: readonly [key: string] }
  | { readonly op: 'state.keys'; readonly args: readonly [] }
  | { readonly op: 'chat.send'; readonly args: readonly [text: string] }
  | { readonly op: 'openFile'; readonly args: readonly [path: string, line: number] }
  | { readonly op: 'model.complete'; readonly args: readonly [prompt: string, system: string | null, maxTokens: number | null] }
  | { readonly op: 'tools.call'; readonly args: readonly [name: string, json: string] };

export type ArtifactStateRequest = Extract<ArtifactPageRequest, { readonly op: `state.${string}` }>;
export type ArtifactActionRequest = Exclude<ArtifactPageRequest, ArtifactStateRequest>;

/**
 * Why a call failed. noGesture: no click or activation key main observed in the shown page before it; busy: a model call of
 * this artifact is still running, or MAX_ARTIFACT_TOOL_CALLS_IN_FLIGHT tool calls of the view; denied: the user denied the
 * access; refused: the host chat refused (no model, the budget, a path outside its project, a tool call it does not run, with
 * `message` saying why); cancelled: the page navigated or its tab closed; failed: the model errored; timeout: the model call
 * ran out of time.
 */
export type ArtifactPageError = 'quotaExceeded' | 'invalid' | 'rateLimited' | 'unavailable' | 'noGesture' | 'busy' | 'denied' | 'refused' | 'cancelled' | 'failed' | 'timeout';

/** A tool call's result as the page gets it: the tool's text, and whether the tool reported an error. */
export interface ArtifactPageToolResult {
  readonly text: string;
  readonly isError: boolean;
}

/**
 * Main's answer to the preload: get's value is the JSON text (absent for a missing key), keys' the key list, a tool call's its
 * result. A refusal's `message` is the host chat's reason in the app's language.
 */
export type ArtifactPageResult =
  | { readonly ok: true; readonly value?: string | readonly string[] | ArtifactPageToolResult }
  | { readonly ok: false; readonly error: ArtifactPageError; readonly message?: string };

/** The DOMException name a set past the quota rejects with, as `localStorage.setItem` does. */
export const QUOTA_EXCEEDED_ERROR_NAME = 'QuotaExceededError';

/** An artifact's saved state: the sum of `stateEntryBytes` over its keys. */
export const STATE_QUOTA_BYTES: number = 5 * 1024 * 1024;
/** A key's length in UTF-16 code units (`String.length`), as localStorage counts. */
export const MAX_STATE_KEY_CHARS = 1024;
/** Keys in one artifact's state; `state.keys` answers them in one wire message, whose codec counts every value. */
export const MAX_STATE_KEYS = 100_000;
/** Arrays and objects nested in one value. */
export const MAX_STATE_DEPTH = 32;

/** Per view: state calls' token bucket and the bytes of state writes per second. */
export const STATE_CALL_BURST = 50;
export const STATE_CALL_REFILL_PER_SECOND = 20;
export const STATE_WRITE_BYTES_PER_SECOND: number = 10 * 1024 * 1024;

/** Per view: the other calls' token bucket. */
export const ACTION_CALL_BURST = 5;
export const ACTION_CALL_REFILL_PER_SECOND = 1;
/** A call other than saved state: the UTF-8 bytes of its string arguments together. */
export const MAX_ACTION_ARGS_BYTES: number = 256 * 1024;

/** The longest text a page sends to the chat, in UTF-8 bytes. */
export const MAX_ARTIFACT_SEND_BYTES: number = 16 * 1024;
/** The longest path a page opens, in UTF-16 code units. */
export const MAX_ARTIFACT_OPEN_PATH_CHARS = 4096;
/** The highest line a page opens a file at. */
export const MAX_ARTIFACT_OPEN_LINE = 10_000_000;
/** The longest prompt of a page's model call, in UTF-8 bytes. */
export const MAX_ARTIFACT_MODEL_PROMPT_BYTES: number = 64 * 1024;
/** The longest system text of a page's model call, in UTF-8 bytes. */
export const MAX_ARTIFACT_MODEL_SYSTEM_BYTES: number = 8 * 1024;
/** The largest `maxTokens` a page may pass; core clamps what it runs with far below it. */
export const MAX_ARTIFACT_MODEL_TOKENS_ASKED: number = 2 ** 31;
/** A tool call's input as JSON text, in UTF-8 bytes. */
export const MAX_ARTIFACT_TOOL_INPUT_BYTES: number = 64 * 1024;
/** The longest tool name a page passes, in UTF-16 units: a GitHub or GitLab read's name or an MCP tool's pi name. */
export const MAX_ARTIFACT_PAGE_TOOL_NAME_CHARS = 128;
/** One view's tool calls in flight at once. */
export const MAX_ARTIFACT_TOOL_CALLS_IN_FLIGHT = 4;

export interface PageApiChecks {
  /** The UTF-8 length of `text`, counted without encoding it; a lone surrogate counts 3, as its U+FFFD replacement does. */
  readonly utf8Bytes: (text: string) => number;
  /** What one key costs against the quota: the UTF-8 bytes of the key and of the value's JSON text. */
  readonly stateEntryBytes: (key: string, json: string) => number;
  /** A saved state key: 1 to MAX_STATE_KEY_CHARS UTF-16 code units, none a C0 control, DEL or a C1 control. */
  readonly isStateKey: (key: unknown) => key is string;
  /**
   * Whether JSON text nests at most `max` arrays and objects, by one scan of its brackets outside strings, so a hostile text
   * costs linear time and no stack. The answer for text that is not JSON means nothing; whoever stores it parses it.
   */
  readonly jsonDepthWithin: (json: string, max: number) => boolean;
}

/** The checks, built from their one limit; a standalone page's stub runs this function from its source text, so its body names nothing outside itself. */
export function pageApiChecks(maxKeyChars: number): PageApiChecks {
  const utf8Bytes = (text: string): number => {
    let bytes = 0;
    for (let at = 0; at < text.length; at++) {
      const unit = text.charCodeAt(at);
      if (unit < 0x80) bytes += 1;
      else if (unit < 0x800) bytes += 2;
      else if (unit >= 0xd800 && unit <= 0xdbff && at + 1 < text.length && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00) {
        bytes += 4;
        at++;
      } else bytes += 3;
    }
    return bytes;
  };
  const isStateKey = (key: unknown): key is string => {
    if (typeof key !== 'string' || key.length === 0 || key.length > maxKeyChars) return false;
    for (let at = 0; at < key.length; at++) {
      const unit = key.charCodeAt(at);
      if (unit < 0x20 || (unit >= 0x7f && unit <= 0x9f)) return false;
    }
    return true;
  };
  const jsonDepthWithin = (json: string, max: number): boolean => {
    let depth = 0;
    let inString = false;
    for (let at = 0; at < json.length; at++) {
      const unit = json.charCodeAt(at);
      if (inString) {
        if (unit === 0x5c) at++;
        else if (unit === 0x22) inString = false;
      } else if (unit === 0x22) inString = true;
      else if (unit === 0x5b || unit === 0x7b) {
        if (++depth > max) return false;
      } else if (unit === 0x5d || unit === 0x7d) depth--;
    }
    return true;
  };
  return { utf8Bytes, stateEntryBytes: (key, json) => utf8Bytes(key) + utf8Bytes(json), isStateKey, jsonDepthWithin };
}

const checks = pageApiChecks(MAX_STATE_KEY_CHARS);
export const utf8Bytes: PageApiChecks['utf8Bytes'] = checks.utf8Bytes;
export const stateEntryBytes: PageApiChecks['stateEntryBytes'] = checks.stateEntryBytes;
export const isStateKey: PageApiChecks['isStateKey'] = checks.isStateKey;
export const jsonDepthWithin: PageApiChecks['jsonDepthWithin'] = checks.jsonDepthWithin;
