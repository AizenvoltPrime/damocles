import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// koffi is reached through `require`, which vi.mock does not intercept, so a fake binding is put in its cache entry.
const nodeRequire = createRequire(import.meta.url);
const koffiId = nodeRequire.resolve('koffi');
const realKoffi = nodeRequire.cache[koffiId];

// Tcpip\Parameters\DataBasePath as RegGetValueW answers it: absent, a string of its type (1 REG_SZ, 2 REG_EXPAND_SZ), or a status
type DataBasePathAnswer = 'absent' | { readonly type: number; readonly text: string } | { readonly status: number };

// a drive letter mapped to a share, as mappedDrivePath answers it; every other letter is a volume
const MAPPED = (root: string): string | null => (root.toUpperCase() === 'Z:\\' ? '\\\\server\\share' : null);

/** A fake kernel32 and advapi32: names by COMPUTER_NAME_FORMAT, DataBasePath, and %SystemRoot% expanded to systemRoot. */
async function withWindows(names: Record<number, string | { error: number }>, registry: { dataBasePath?: DataBasePathAnswer; systemRoot?: string } = {}) {
  let lastError = 0;
  const asked: number[] = [];
  const getComputerNameEx = (format: number, buffer: Buffer | null, size: number[]): number => {
    asked.push(format);
    const name = names[format] ?? { error: 87 };
    if (typeof name !== 'string') {
      lastError = name.error;
      return 0;
    }
    if (buffer === null || size[0]! <= name.length) {
      size[0] = name.length + 1;
      lastError = 234;
      return 0;
    }
    buffer.write(name, 'utf16le');
    size[0] = name.length;
    return 1;
  };
  const regAsked: unknown[][] = [];
  const regGetValue = (key: number, subKey: string, value: string, flags: number, type: number[], data: Buffer, size: number[]): number => {
    regAsked.push([key, subKey, value, flags]);
    const answer = registry.dataBasePath ?? 'absent';
    if (answer === 'absent') return 2;
    if ('status' in answer) return answer.status;
    const bytes = Buffer.from(`${answer.text}\0`, 'utf16le');
    if (bytes.length > size[0]!) return 234;
    bytes.copy(data);
    type[0] = answer.type;
    size[0] = bytes.length;
    return 0;
  };
  const expandEnvironmentStrings = (source: string, buffer: Buffer, size: number): number => {
    const expanded = `${source.replace(/%SystemRoot%/gi, registry.systemRoot ?? 'C:\\Windows')}\0`;
    if (expanded.length <= size) buffer.write(expanded, 'utf16le');
    return expanded.length;
  };
  // koffi's `.async` runs a call on its worker pool, where the thread's last error is not this one's
  const onPool = (call: (...args: never[]) => number) => Object.assign(call, {
    async: (...args: unknown[]) => {
      const done = args.pop() as (err: unknown, result?: number) => void;
      setImmediate(() => {
        const before = lastError;
        try {
          done(null, call(...(args as never[])));
        } catch (err) {
          done(err);
        } finally {
          lastError = before;
        }
      });
    },
  });
  const functions: Record<string, unknown> = {
    GetComputerNameExW: onPool(getComputerNameEx),
    GetLastError: () => lastError,
    RegGetValueW: onPool(regGetValue),
    ExpandEnvironmentStringsW: expandEnvironmentStrings,
  };
  const library = { func: (prototype: string) => functions[/(\w+)\(/.exec(prototype)![1]!] };
  nodeRequire.cache[koffiId] = { id: koffiId, filename: koffiId, loaded: true, exports: { load: () => library } } as unknown as NodeJS.Module;
  vi.resetModules();
  return { module: await import('../this-computer'), asked, regAsked };
}

afterEach(() => {
  if (realKoffi) nodeRequire.cache[koffiId] = realKoffi;
  else delete nodeRequire.cache[koffiId];
  vi.unstubAllEnvs();
});

describe.runIf(process.platform === 'win32')('this computer as Windows answers (win32, fake kernel32 and advapi32)', () => {
  it('asks every computer name format but the DNS domain ones, and keeps the names Windows gives, on the host thread and off it', async () => {
    const { module, asked } = await withWindows({ 0: 'NB-NAME', 1: 'pc-dns', 3: 'pc-dns.corp.example', 4: 'NB-NAME', 5: 'pc-dns', 7: '' });
    expect(module.computerNames()).toEqual(['NB-NAME', 'pc-dns', 'pc-dns.corp.example', 'NB-NAME', 'pc-dns']);
    expect(new Set(asked)).toEqual(new Set([0, 1, 3, 4, 5, 7]));
    expect(await module.computerNamesLater()).toEqual(['NB-NAME', 'pc-dns', 'pc-dns.corp.example', 'NB-NAME', 'pc-dns']);
  });

  it('throws a name format Windows fails to answer, with its Win32 code on the host thread', async () => {
    const { module } = await withWindows({ 0: 'NB', 1: { error: 5 } });
    expect(() => module.computerNames()).toThrow('GetComputerNameExW(1) failed with Win32 error 5');
    await expect(module.computerNamesLater()).rejects.toThrow('GetComputerNameExW(1) failed');
  });

  it('reads the hosts file under %SystemRoot% when DataBasePath is absent, and none when the file is missing', async () => {
    const { module, regAsked } = await withWindows({});
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-this-computer-'));
    try {
      vi.stubEnv('SystemRoot', root);
      expect(module.hostsFileText(MAPPED)).toBeUndefined();
      expect(await module.hostsFileTextLater(async (drive) => MAPPED(drive))).toBeUndefined();
      fs.mkdirSync(path.join(root, 'System32', 'drivers', 'etc'), { recursive: true });
      fs.writeFileSync(path.join(root, 'System32', 'drivers', 'etc', 'hosts'), '127.0.0.1 dev.test\r\n');
      expect(module.hostsFileText(MAPPED)).toBe('127.0.0.1 dev.test\r\n');
      expect(await module.hostsFileTextLater(async (drive) => MAPPED(drive))).toBe('127.0.0.1 dev.test\r\n');
      // HKEY_LOCAL_MACHINE, both string types with no expansion by the call (RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND)
      expect(regAsked[0]).toEqual([0x80000002, 'SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters', 'DataBasePath', 0x10000006]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the hosts file from the folder DataBasePath names, a REG_EXPAND_SZ expanded as Windows expands it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-this-computer-'));
    const moved = path.join(root, 'moved', 'etc');
    try {
      fs.mkdirSync(moved, { recursive: true });
      fs.writeFileSync(path.join(moved, 'hosts'), '127.0.0.1 moved.test\r\n');
      const expanded = await withWindows({}, { dataBasePath: { type: 2, text: '%SystemRoot%\\moved\\etc' }, systemRoot: root });
      expect(expanded.module.hostsFileText(MAPPED)).toBe('127.0.0.1 moved.test\r\n');
      expect(await expanded.module.hostsFileTextLater(async (drive) => MAPPED(drive))).toBe('127.0.0.1 moved.test\r\n');
      const plain = await withWindows({}, { dataBasePath: { type: 1, text: moved } });
      expect(plain.module.hostsFileText(MAPPED)).toBe('127.0.0.1 moved.test\r\n');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads no hosts file when DataBasePath names no local absolute folder, though the default folder holds one', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-this-computer-'));
    try {
      vi.stubEnv('SystemRoot', root);
      fs.mkdirSync(path.join(root, 'System32', 'drivers', 'etc'), { recursive: true });
      fs.writeFileSync(path.join(root, 'System32', 'drivers', 'etc', 'hosts'), '127.0.0.1 dev.test\r\n');
      for (const dataBasePath of [{ type: 2, text: '\\\\server\\share\\etc' }, { type: 1, text: '' }, { type: 1, text: 'drivers\\etc' }, { type: 2, text: '\\\\?\\C:\\etc' }, { status: 1630 }, { status: 234 }]) {
        const { module } = await withWindows({}, { dataBasePath });
        expect(module.hostsFileText(MAPPED), JSON.stringify(dataBasePath)).toBeUndefined();
        expect(await module.hostsFileTextLater(async (drive) => MAPPED(drive)), JSON.stringify(dataBasePath)).toBeUndefined();
      }
      // a drive letter this logon session maps to a share
      const mapped = await withWindows({}, { dataBasePath: { type: 1, text: `Z:\\etc` } });
      expect(mapped.module.hostsFileText(MAPPED)).toBeUndefined();
      expect(await mapped.module.hostsFileTextLater(async (drive) => MAPPED(drive))).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws when the registry cannot be read, so the decision that needed the hosts file blocks', async () => {
    const { module } = await withWindows({}, { dataBasePath: { status: 5 } });
    const failure = 'RegGetValueW HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters DataBasePath failed with Win32 error 5';
    expect(() => module.hostsFileText(MAPPED)).toThrow(failure);
    await expect(module.hostsFileTextLater(async (drive) => MAPPED(drive))).rejects.toThrow(failure);
  });
});

describe.runIf(process.platform === 'win32')('this computer as Windows answers (win32, real calls)', () => {
  it('names this computer as its host name does, on the host thread and off it', async () => {
    vi.resetModules();
    const { computerNames, computerNamesLater } = await import('../this-computer');
    expect(computerNames().map((name) => name.toLowerCase())).toContain(os.hostname().toLowerCase());
    expect(await computerNamesLater()).toEqual(computerNames());
  });

  it('reads the hosts file through the real DataBasePath, the default one on a test computer', async () => {
    const { hostsFileText, hostsFileTextLater } = await import('../this-computer');
    const hosts = path.join(process.env['SystemRoot']!, 'System32', 'drivers', 'etc', 'hosts');
    const expected = fs.existsSync(hosts) ? fs.readFileSync(hosts, 'utf8') : undefined;
    expect(hostsFileText(() => null)).toBe(expected);
    expect(await hostsFileTextLater(async () => null)).toBe(expected);
  });
});
