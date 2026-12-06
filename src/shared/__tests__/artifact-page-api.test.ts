import { describe, expect, it } from 'vitest';
import { isStateKey, jsonDepthWithin, MAX_STATE_KEY_CHARS, stateEntryBytes, utf8Bytes } from '../artifact-page-api';

describe('the artifact page API checks', () => {
  it('counts UTF-8 bytes as an encoder does, a lone surrogate as its replacement character', () => {
    for (const text of ['', 'abc', 'é', 'κλειδί', '€', '😀', 'a\ud800b', '\udc00', '\ud83d']) {
      expect(utf8Bytes(text), JSON.stringify(text)).toBe(new TextEncoder().encode(text).byteLength);
    }
    expect(stateEntryBytes('κλειδί', '[1,"é"]')).toBe(20);
  });

  it('takes keys of 1 to 1024 UTF-16 code units with no C0, DEL or C1 control', () => {
    expect(isStateKey('a')).toBe(true);
    expect(isStateKey('😀'.repeat(MAX_STATE_KEY_CHARS / 2))).toBe(true);
    expect(isStateKey('k'.repeat(MAX_STATE_KEY_CHARS + 1))).toBe(false);
    for (const key of ['', 'a\u0000', '\u001f', '\u007f', '\u0080', '\u009f', 1, undefined]) expect(isStateKey(key), JSON.stringify(key)).toBe(false);
    expect(isStateKey('\u00a0 tab-free é')).toBe(true);
  });

  it('measures nesting by brackets outside strings, escapes included', () => {
    expect(jsonDepthWithin('1', 0)).toBe(true);
    expect(jsonDepthWithin('[]', 0)).toBe(false);
    expect(jsonDepthWithin('[[{"a":[]}]]', 4)).toBe(true);
    expect(jsonDepthWithin('[[{"a":[]}]]', 3)).toBe(false);
    expect(jsonDepthWithin('["[[[[", "\\"[[[", {"k\\\\": "]"}]', 2)).toBe(true);
    expect(jsonDepthWithin(`${'['.repeat(1_000_000)}${']'.repeat(1_000_000)}`, 32)).toBe(false);
  });
});
