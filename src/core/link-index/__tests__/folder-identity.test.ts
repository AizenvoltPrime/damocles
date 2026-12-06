import type { BigIntStats } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { folderIdentity, isSameFolder } from '../folder-identity';

const folder = (times: { readonly birthtimeNs: bigint; readonly ctimeNs: bigint }, ino = 7n): BigIntStats =>
  ({ dev: 1n, ino, ...times, isDirectory: () => true }) as unknown as BigIntStats;

/** What an `lstat` or `stat` of a path answers in a test, by path; others are read from disk. */
const answers = vi.hoisted(() => new Map<string, { readonly birthtimeNs: bigint; readonly ctimeNs: bigint }>());
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const answered = <F extends (...args: never[]) => unknown>(read: F) => ((p: string, ...rest: unknown[]) => answers.get(p) ?? (read as unknown as (...args: unknown[]) => unknown)(p, ...rest)) as unknown as F;
  return { ...actual, lstatSync: answered(actual.lstatSync), statSync: answered(actual.statSync) };
});

describe('a folder identity', () => {
  it('tells a folder made again under the inode of a removed one by its birth time', () => {
    const before = folderIdentity(folder({ birthtimeNs: 10n, ctimeNs: 20n }));
    expect(isSameFolder(before, folder({ birthtimeNs: 10n, ctimeNs: 30n }), () => true)).toBe(true);
    expect(isSameFolder(before, folder({ birthtimeNs: 15n, ctimeNs: 30n }), () => true)).toBe(false);
    expect(isSameFolder(before, folder({ birthtimeNs: 10n, ctimeNs: 30n }, 8n), () => true)).toBe(false);
    // a folder made and filled within one tick of the clock has its change time as its birth time
    expect(isSameFolder(folderIdentity(folder({ birthtimeNs: 20n, ctimeNs: 20n })), folder({ birthtimeNs: 30n, ctimeNs: 30n }), () => true)).toBe(false);
  });

  it('reads no birth time where the system gives none, which Node then reports as the change time', () => {
    const before = folderIdentity(folder({ birthtimeNs: 20n, ctimeNs: 20n }));
    expect(isSameFolder(before, folder({ birthtimeNs: 30n, ctimeNs: 30n }), () => false)).toBe(true);
    expect(isSameFolder(before, folder({ birthtimeNs: 15n, ctimeNs: 30n }), () => false)).toBe(false);
  });
});

describe('whether birth times are read (Linux)', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    answers.clear();
    vi.resetModules();
  });
  const onLinux = async (): Promise<typeof import('../folder-identity')> => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    vi.resetModules();
    return import('../folder-identity');
  };

  // a fresh container's temporary folder, made and never changed, shows its change time as its birth time with statx too
  it('reads them with statx however untouched the temporary folder is, so a folder made again is told apart', async () => {
    const { tmpdir } = await import('node:os');
    answers.set(tmpdir(), { birthtimeNs: 5n, ctimeNs: 5n });
    answers.set('/proc/self/stat', { birthtimeNs: 0n, ctimeNs: 1_000n });
    const identity = await onLinux();
    expect(identity.birthTimesRead()).toBe(true);
    expect(identity.isSameFolder(folderIdentity(folder({ birthtimeNs: 20n, ctimeNs: 20n })), folder({ birthtimeNs: 30n, ctimeNs: 30n }))).toBe(false);
  });

  it('reads none where statx is refused, which libuv reports as a birth time equal to the change time everywhere', async () => {
    answers.set('/proc/self/stat', { birthtimeNs: 1_000n, ctimeNs: 1_000n });
    const identity = await onLinux();
    expect(identity.birthTimesRead()).toBe(false);
    expect(identity.isSameFolder(folderIdentity(folder({ birthtimeNs: 20n, ctimeNs: 20n })), folder({ birthtimeNs: 30n, ctimeNs: 30n }))).toBe(true);
  });
});
