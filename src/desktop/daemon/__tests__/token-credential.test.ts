import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyControlPath } from '../../../__mocks__/control-file-probes';
import { initPiLoader } from '../../../core/pi-session/pi-loader';
import { runPaths, tokenPath, writePidFile, writeToken } from '../token';

const socketFolder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-')));
afterAll(() => fs.rmSync(socketFolder, { recursive: true, force: true }));
beforeAll(async () => {
  await initPiLoader();
});

// A client that reads the token signs in to the daemon as the user, so no tool may read it (docs/permissions.md "Control files").
describe('the token a daemon writes', () => {
  it('is a credential in the run folder and, on POSIX, in the socket folder the pid file names, where the bridge reads it', async () => {
    const home = os.homedir();
    const paths = runPaths(home, 'fedcba9876543210');
    fs.mkdirSync(paths.runDir, { recursive: true });
    // a Windows daemon listens on a pipe and names no socket folder
    const endpoint = process.platform === 'win32' ? { endpoint: '\\\\.\\pipe\\damocles-fedcba9876543210', socketFolder: null } : { endpoint: path.join(socketFolder, 'daemon.sock'), socketFolder };
    const record = { version: '1', pid: process.pid, hostname: os.hostname(), ...endpoint, updatedAt: Date.now() };
    await writePidFile(paths.pidFile, record);
    for (const file of new Set([tokenPath(paths, { socketFolder: null }), tokenPath(paths, record)])) {
      await writeToken(file);
      expect({ file, match: await classifyControlPath(file, home) }).toMatchObject({ file, match: { class: 'credential' } });
    }
  });
});
