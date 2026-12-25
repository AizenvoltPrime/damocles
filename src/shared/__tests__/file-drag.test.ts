import { describe, expect, it } from 'vitest';
import {
  FILE_DRAG_MIME,
  FILES_ROW_DRAG_MIME,
  MAX_FILE_DRAG_CHARS,
  MAX_FILE_DRAG_PATHS,
  parseFileDragList,
  parseFileDragPayload,
  parseFileDragTarget,
  serializeFileDragPayload,
} from '../file-drag';
import { MAX_ROOT_KEY_LENGTH } from '../../desktop/preload/folder-root';
import { MAX_COPY_IN_PATHS } from '../../desktop/preload/shell-channels';

// The key bound is the shell's id bound, a worktree root key at its longest.
const overlongKey = 'k'.repeat(MAX_ROOT_KEY_LENGTH + 1);

describe('file drag payload', () => {
  it('round-trips a project key and a list of relative paths in order under its own MIME types', () => {
    expect(FILE_DRAG_MIME).toBe('application/x-damocles-file');
    expect(FILES_ROW_DRAG_MIME).toBe('application/x-damocles-files-row');
    const text = serializeFileDragPayload({ projectKey: 'c:\\proj', relativePaths: ['src/b.ts', 'src/a.ts'] });
    expect(JSON.parse(text)).toEqual({ projectKey: 'c:\\proj', relativePaths: ['src/b.ts', 'src/a.ts'] });
    expect(parseFileDragPayload(text)).toEqual({ projectKey: 'c:\\proj', relativePaths: ['src/b.ts', 'src/a.ts'] });
  });

  it('serializes exactly the two fields of the payload', () => {
    const payload = Object.assign({ projectKey: 'p', relativePaths: ['a'] }, { extra: 1 });
    expect(Object.keys(JSON.parse(serializeFileDragPayload(payload)) as object)).toEqual(['projectKey', 'relativePaths']);
  });

  it.each([
    ['not JSON', '{nope'],
    ['an array', '[]'],
    ['an array of payloads', JSON.stringify([{ projectKey: 'p', relativePaths: ['a'] }])],
    ['null', 'null'],
    ['an extra key', JSON.stringify({ projectKey: 'p', relativePaths: ['a'], relativePath: 'a' })],
    ['a missing key', JSON.stringify({ relativePaths: ['a'] })],
    ['a missing list', JSON.stringify({ projectKey: 'p' })],
    ['the one-path shape', JSON.stringify({ projectKey: 'p', relativePath: 'a' })],
    ['a list that is a string', JSON.stringify({ projectKey: 'p', relativePaths: 'a' })],
    ['an empty list', JSON.stringify({ projectKey: 'p', relativePaths: [] })],
    ['a duplicate path', JSON.stringify({ projectKey: 'p', relativePaths: ['a', 'b', 'a'] })],
    ['an escaping path last', JSON.stringify({ projectKey: 'p', relativePaths: ['a', '../x'] })],
    ['an absolute path first', JSON.stringify({ projectKey: 'p', relativePaths: ['/abs', 'a'] })],
    ['a drive path', JSON.stringify({ projectKey: 'p', relativePaths: ['C:x'] })],
    ['a backslash path in the middle', JSON.stringify({ projectKey: 'p', relativePaths: ['a', 'a\\b', 'c'] })],
    ['an empty path', JSON.stringify({ projectKey: 'p', relativePaths: ['a', ''] })],
    ['a path that is not a string', JSON.stringify({ projectKey: 'p', relativePaths: ['a', 1] })],
    ['an overlong key', JSON.stringify({ projectKey: overlongKey, relativePaths: ['a'] })],
  ])('refuses %s', (_name, raw) => {
    expect(parseFileDragPayload(raw)).toBeUndefined();
  });

  it('refuses a string that is not one, and one longer than MAX_FILE_DRAG_CHARS before parsing it', () => {
    expect(parseFileDragPayload('')).toBeUndefined();
    expect(parseFileDragPayload({ projectKey: 'p', relativePaths: ['a'] })).toBeUndefined();
    const valid = serializeFileDragPayload({ projectKey: 'p', relativePaths: ['a'] });
    expect(parseFileDragPayload(valid + ' '.repeat(MAX_FILE_DRAG_CHARS - valid.length))).toEqual({ projectKey: 'p', relativePaths: ['a'] });
    expect(parseFileDragPayload(valid + ' '.repeat(MAX_FILE_DRAG_CHARS - valid.length + 1))).toBeUndefined();
  });

  it('takes MAX_FILE_DRAG_PATHS paths and refuses one more', () => {
    const paths = Array.from({ length: MAX_FILE_DRAG_PATHS }, (_, index) => `f${index}`);
    expect(parseFileDragPayload(serializeFileDragPayload({ projectKey: 'p', relativePaths: paths }))?.relativePaths).toHaveLength(MAX_FILE_DRAG_PATHS);
    expect(parseFileDragPayload(serializeFileDragPayload({ projectKey: 'p', relativePaths: [...paths, 'one-more'] }))).toBeUndefined();
    expect(parseFileDragList('p', [...paths, 'one-more'])).toBeUndefined();
  });

  it('bounds a drag by the paths one copy-in request takes', () => {
    expect(MAX_FILE_DRAG_PATHS).toBe(MAX_COPY_IN_PATHS);
  });

  it('takes a key as long as a worktree root key can be', () => {
    const projectKey = 'k'.repeat(MAX_ROOT_KEY_LENGTH);
    expect(parseFileDragPayload(serializeFileDragPayload({ projectKey, relativePaths: ['a'] }))).toEqual({ projectKey, relativePaths: ['a'] });
    expect(parseFileDragTarget(projectKey, 'a')).toEqual({ projectKey, relativePath: 'a' });
  });

  it('takes the two fields of a message as a list, returns a copy, and refuses any other value without throwing', () => {
    const relativePaths = ['src/a.ts', 'b.ts'];
    const list = parseFileDragList('c:\\proj', relativePaths);
    expect(list).toEqual({ projectKey: 'c:\\proj', relativePaths: ['src/a.ts', 'b.ts'] });
    expect(list?.relativePaths).not.toBe(relativePaths);
    for (const [projectKey, paths] of [['p', 'a'], ['p', []], ['p', ['a', 'a']], ['p', ['a', '../x']], ['', ['a']], [overlongKey, ['a']], [1n, ['a']], ['p', { 0: 'a', length: 1 }], ['p', undefined]] as const) {
      expect(parseFileDragList(projectKey, paths)).toBeUndefined();
    }
  });

  it('takes the two fields of one path as they are, and refuses any other value without throwing', () => {
    expect(parseFileDragTarget('c:\\proj', 'src/a.ts')).toEqual({ projectKey: 'c:\\proj', relativePath: 'src/a.ts' });
    for (const [projectKey, relativePath] of [[1n, 'a.ts'], ['p', 1n], ['', 'a.ts'], ['p', '../a'], [overlongKey, 'a'], [{}, 'a']] as const) {
      expect(parseFileDragTarget(projectKey, relativePath)).toBeUndefined();
    }
  });
});
