import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// kernel32 as this file's fake koffi gives it: a volume mounted at `C:\` and at a folder of another volume, and the names
// FindFirstFileNameW and FindNextFileNameW list, which a test sets
const ERROR_HANDLE_EOF = 38;
const VOLUME = '\\\\?\\Volume{00000000-0000-0000-0000-000000000001}\\';
const MOUNTS = ['C:\\', 'E:\\mnt\\c\\'];
const kernel = { listed: [] as string[], at: 0, lastError: 0, volumeAsks: 0, volumePath: 'C:\\', failFirst: 0, calls: [] as string[] };

const write = (buffer: Buffer, text: string): void => {
  buffer.fill(0);
  buffer.write(text, 'utf16le');
};
const calls: Record<string, (...args: never[]) => number> = {
  GetVolumePathNameW: (_file: string, buffer: Buffer) => (write(buffer, kernel.volumePath), 1),
  GetVolumeNameForVolumeMountPointW: (mount: string, buffer: Buffer) => (kernel.volumeAsks++, write(buffer, mount === 'C:\\' || mount === VOLUME ? VOLUME : ''), 1),
  GetVolumePathNamesForVolumeNameW: (volume: string, buffer: Buffer, _size: number, returned: number[]) => {
    if (volume !== VOLUME) return 0;
    const text = `${MOUNTS.join('\0')}\0\0`;
    write(buffer, text);
    returned[0] = text.length;
    return 1;
  },
  FindFirstFileNameW: (_file: string, _flags: number, size: number[], buffer: Buffer) => {
    if (kernel.failFirst !== 0) {
      kernel.lastError = kernel.failFirst;
      return -1;
    }
    kernel.at = 0;
    const name = kernel.listed[kernel.at++]!;
    write(buffer, name);
    size[0] = name.length + 1;
    return 7;
  },
  FindNextFileNameW: (_handle: number, size: number[], buffer: Buffer) => {
    const name = kernel.listed[kernel.at++];
    if (name === undefined) {
      kernel.lastError = ERROR_HANDLE_EOF;
      return 0;
    }
    write(buffer, name);
    size[0] = name.length + 1;
    return 1;
  },
  FindClose: () => 1,
  GetLastError: () => kernel.lastError,
};
const fakeKoffi = {
  load: () => ({
    func: (prototype: string) => {
      const name = /(\w+)\(/.exec(prototype)![1]!;
      const call = calls[name]!;
      // as koffi keeps it, a thread's last error holds until its next call sets it
      return Object.assign((...args: never[]) => {
        kernel.calls.push(name);
        if (name !== 'GetLastError') kernel.lastError = 0;
        return call(...args);
      }, {
        async: (...args: unknown[]) => {
          const done = args.pop() as (err: unknown, result: number) => void;
          setImmediate(() => done(null, call(...(args as never[]))));
        },
      });
    },
  }),
};

describe.runIf(process.platform === 'win32')('the names of a file on a volume mounted at several places', () => {
  const nodeRequire = createRequire(import.meta.url);
  const koffiPath = nodeRequire.resolve('koffi');
  const real = nodeRequire.cache[koffiPath];
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hard-link-volumes-')));
  const first = path.join(root, 'a.txt');
  const second = path.join(root, 'b.txt');
  const onVolume = (file: string): string => file.slice(2);
  let names: typeof import('../hard-link-names');
  beforeAll(async () => {
    nodeRequire.cache[koffiPath] = { id: koffiPath, filename: koffiPath, loaded: true, exports: fakeKoffi } as NodeJS.Module;
    names = await import('../hard-link-names');
    fs.writeFileSync(first, 'shared');
    fs.linkSync(first, second);
  });
  afterAll(() => {
    if (real === undefined) delete nodeRequire.cache[koffiPath];
    else nodeRequire.cache[koffiPath] = real;
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    kernel.lastError = 0;
    kernel.volumeAsks = 0;
    kernel.volumePath = 'C:\\';
    kernel.failFirst = 0;
    kernel.calls = [];
  });

  it('keeps a volume GUID path GetVolumePathNameW gives, and names the file under it and under each of its mount points', async () => {
    kernel.volumePath = VOLUME;
    kernel.listed = [onVolume(first), onVolume(second)];
    const all = [VOLUME, ...MOUNTS].flatMap((mount) => [first, second].map((file) => `${mount}${onVolume(file).slice(1)}`)).sort();
    expect([...names.hardLinkNames(first)].sort()).toEqual(all);
    expect([...await names.hardLinkNamesLater(first)].sort()).toEqual(all);
  });

  it('reads the last error of a failed call on the calling thread before any other call', async () => {
    kernel.failFirst = 2;
    kernel.listed = [onVolume(first)];
    expect(() => names.hardLinkNames(first)).toThrow(/FindFirstFileNameW\(.+\) failed with Win32 error 2$/);
    expect(kernel.calls.slice(kernel.calls.indexOf('FindFirstFileNameW'))).toEqual(['FindFirstFileNameW', 'GetLastError']);
    await expect(names.hardLinkNamesLater(first)).rejects.toThrow(/FindFirstFileNameW\(.+\) failed$/);
  });

  it('gives each name under every mount point of its volume, asking the mount points once a volume', async () => {
    kernel.listed = [onVolume(first), onVolume(second)];
    const all = MOUNTS.flatMap((mount) => [first, second].map((file) => `${mount}${onVolume(file).slice(1)}`)).sort();
    const volumes = new Map<string, readonly string[]>();
    expect([...names.hardLinkNames(first, volumes)].sort()).toEqual(all);
    expect([...await names.hardLinkNamesLater(first, volumes)].sort()).toEqual(all);
    expect(kernel.volumeAsks).toBe(1);
  });

  // a thread's last error may be another call's by the time it is read, so an end of the list it reports proves nothing
  it('fails where the list ends before the file\'s link count, on the calling thread and off it', async () => {
    kernel.listed = [onVolume(first)];
    expect(() => names.hardLinkNames(first)).toThrow(/1 of its 2 names/);
    await expect(names.hardLinkNamesLater(first)).rejects.toThrow(/1 of its 2 names/);
  });
});
