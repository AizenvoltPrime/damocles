import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonTokenFiles, runPaths } from '../server-folder';

const busy = vi.hoisted(() => ({ file: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (async (file: string, options?: unknown) => {
      if (file === busy.file) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' });
      return actual.readFile(file, options as BufferEncoding);
    }) as typeof actual.readFile,
  };
});

const windows = process.platform === 'win32';
const home = os.homedir();
const paths = runPaths(home, '0123456789abcdef');

afterEach(() => {
  busy.file = '';
  fs.rmSync(paths.runDir, { recursive: true, force: true });
});

// A daemon renames its pid file into place, which a reader on Windows can meet as EBUSY or EPERM.
describe('daemonTokenFiles and a pid file that cannot be read', () => {
  it.runIf(windows)('reads no pid file on Windows, where a daemon keeps its token in the run folder', async () => {
    fs.mkdirSync(paths.runDir, { recursive: true });
    fs.writeFileSync(paths.pidFile, '{}');
    busy.file = paths.pidFile;
    expect(await daemonTokenFiles(home)).toEqual([path.join(paths.runDir, 'token')]);
  });

  it.skipIf(windows)('throws elsewhere, since the pid file names the socket folder that holds the token', async () => {
    fs.mkdirSync(paths.runDir, { recursive: true });
    fs.writeFileSync(paths.pidFile, '{}');
    busy.file = paths.pidFile;
    await expect(daemonTokenFiles(home)).rejects.toThrow(/EBUSY/);
  });
});

// A terminal host signs its clients in with a token of its own, which outlives the daemon that started the host.
describe('daemonTokenFiles and terminal hosts', () => {
  it.runIf(windows)('names the token beside each terminal host record or token in the run folder', async () => {
    fs.mkdirSync(paths.terminalHostsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.terminalHostsDir, '4242.json'), '{}');
    fs.writeFileSync(path.join(paths.terminalHostsDir, '77.token'), 'x');
    fs.writeFileSync(path.join(paths.terminalHostsDir, '4242.terminals'), '[]');
    expect((await daemonTokenFiles(home)).sort()).toEqual([
      path.join(paths.runDir, 'token'),
      path.join(paths.terminalHostsDir, '4242.token'),
      path.join(paths.terminalHostsDir, '77.token'),
    ].sort());
  });

  it.skipIf(windows)('names the token in the socket folder each terminal host record names', async () => {
    const socketFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-'));
    try {
      fs.mkdirSync(paths.terminalHostsDir, { recursive: true });
      const record = { version: '1.0.0', pid: 4242, endpoint: path.join(socketFolder, 'host.sock'), socketFolder, updatedAt: 1 };
      fs.writeFileSync(path.join(paths.terminalHostsDir, '4242.json'), JSON.stringify(record));
      expect(await daemonTokenFiles(home)).toContain(path.join(socketFolder, 'token'));
    } finally {
      fs.rmSync(socketFolder, { recursive: true, force: true });
    }
  });

  it.skipIf(windows)('throws when a terminal host record cannot be read for another reason than its absence', async () => {
    fs.mkdirSync(paths.terminalHostsDir, { recursive: true });
    const file = path.join(paths.terminalHostsDir, '4242.json');
    fs.writeFileSync(file, '{}');
    busy.file = file;
    await expect(daemonTokenFiles(home)).rejects.toThrow(/EBUSY/);
  });
});
