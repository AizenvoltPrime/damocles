import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// renameFails makes the rename fail as a locked target does once its retries are spent; refuse overrides the session-file check
const control = vi.hoisted(() => ({ renameFails: false, refuse: undefined as ((file: string) => boolean) | undefined }));
vi.mock('../../../core/config/json-config-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/config/json-config-write')>();
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string, before?: () => Promise<void>) => {
      if (!control.renameFails) return actual.renameWithRetry(from, to, before);
      await before?.();
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    },
  };
});
vi.mock('../../workspace/session-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/session-guard')>();
  return { ...actual, isSessionFile: async (file: string, home: string) => (control.refuse ? control.refuse(file) : actual.isSessionFile(file, home)) };
});

import { openSaveFile, saveFile, SaveFileError, SessionFileRefusedError } from '../platform/save-file';

const deps = () => ({ platform: process.platform, log: () => undefined });

describe('save-file', () => {
  let dir: string;
  let target: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'save-file-'));
    target = path.join(dir, 'lease-agreement (filled).pdf');
  });

  afterEach(async () => {
    control.renameFails = false;
    control.refuse = undefined;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const once = async function* (text: string): AsyncGenerator<Uint8Array> {
    yield new TextEncoder().encode(text);
  };

  it('saveFile removes the temp file and leaves the target as it was when the rename fails', async () => {
    await fs.writeFile(target, 'original');
    control.renameFails = true;
    const saving = saveFile(target, once('replacement'), deps());
    await expect(saving).rejects.toBeInstanceOf(SaveFileError);
    await expect(saving).rejects.toMatchObject({ cause: { code: 'EPERM' } });
    expect(await fs.readdir(dir)).toEqual([path.basename(target)]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });

  it('refuses a session file of any Damocles home before it creates the temp file, as itself rather than a write failure', async () => {
    const sessions = path.join(dir, '.damocles', 'pi', 'agent', 'sessions', '--project--');
    await fs.mkdir(sessions, { recursive: true });
    const session = path.join(sessions, '2026-01-01T00-00-00-000Z_0b6f.jsonl');
    await fs.writeFile(session, '{"type":"session"}\n');
    const saving = saveFile(session, once('%PDF-1.7'), deps());
    await expect(saving).rejects.toBeInstanceOf(SessionFileRefusedError);
    await expect(saving).rejects.not.toBeInstanceOf(SaveFileError);
    expect(await fs.readdir(sessions)).toEqual([path.basename(session)]);
    expect(await fs.readFile(session, 'utf8')).toBe('{"type":"session"}\n');
  });

  it('checks the target again just before the rename, so a path that became a session file meanwhile is refused', async () => {
    await fs.writeFile(target, 'original');
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(8);
      control.refuse = (file) => file === target;
    };
    await expect(saveFile(target, chunks(), deps())).rejects.toBeInstanceOf(SessionFileRefusedError);
    expect(await fs.readdir(dir)).toEqual([path.basename(target)]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });

  it('runs the caller\'s own check before the rename, and a throw there leaves the target as it was', async () => {
    await fs.writeFile(target, 'original');
    const writer = await openSaveFile(target, deps());
    await writer.write(new Uint8Array(8));
    await expect(writer.commit(async () => { throw new Error('the target is the source now'); })).rejects.toThrow('the target is the source now');
    await writer.abort();
    expect(await fs.readdir(dir)).toEqual([path.basename(target)]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });

  it('writes into a temp file beside the target and renames it there only on commit', async () => {
    const writer = await openSaveFile(target, deps());
    expect(path.dirname(writer.temp)).toBe(dir);
    await writer.write(new TextEncoder().encode('%PDF-1.7 '));
    await writer.write(new TextEncoder().encode('rest'));
    await expect(fs.access(target)).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([path.basename(writer.temp)]);
    await writer.commit();
    expect(await fs.readFile(target, 'utf8')).toBe('%PDF-1.7 rest');
    expect(await fs.readdir(dir)).toEqual([path.basename(target)]);
  });

  it('refuses a second write while one is under way, so the bytes land in the order given', async () => {
    const writer = await openSaveFile(target, deps());
    const first = writer.write(new Uint8Array(1024));
    await expect(writer.write(new Uint8Array(1))).rejects.toThrow('still under way');
    await first;
    await writer.abort();
  });

  it('abort removes the temp file and leaves the target as it was', async () => {
    await fs.writeFile(target, 'original');
    const writer = await openSaveFile(target, deps());
    await writer.write(new Uint8Array(16));
    await writer.abort();
    expect(await fs.readdir(dir)).toEqual([path.basename(target)]);
    expect(await fs.readFile(target, 'utf8')).toBe('original');
  });

  it('saveFile removes the temp file when a chunk fails, and rethrows', async () => {
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(8);
      throw new Error('the host went away');
    };
    await expect(saveFile(target, chunks(), deps())).rejects.toThrow('the host went away');
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('saveFile stops at an aborted signal between chunks and removes the temp file', async () => {
    const controller = new AbortController();
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(8);
      controller.abort();
      yield new Uint8Array(8);
    };
    await expect(saveFile(target, chunks(), deps(), controller.signal)).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('saveFile names a failure to open the file a write failure, keeping the fs error as its cause, and a failed source as itself', async () => {
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(1);
    };
    const opened = saveFile(path.join(dir, 'gone', 'x.pdf'), chunks(), deps());
    await expect(opened).rejects.toBeInstanceOf(SaveFileError);
    await expect(opened).rejects.toMatchObject({ cause: { code: 'ENOENT' } });
    const broken = async function* (): AsyncGenerator<Uint8Array> {
      yield* [];
      throw new Error('the host went away');
    };
    const failed = saveFile(target, broken(), deps());
    await expect(failed).rejects.toThrow('the host went away');
    await expect(failed).rejects.not.toBeInstanceOf(SaveFileError);
  });

  it('saveFile writes every chunk in order through the rename', async () => {
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode('a');
      yield new TextEncoder().encode('b');
    };
    await saveFile(target, chunks(), deps());
    expect(await fs.readFile(target, 'utf8')).toBe('ab');
  });
});
