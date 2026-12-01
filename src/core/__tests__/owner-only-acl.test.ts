import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeOwnerOnly } from '../owner-only-acl';
import { runProcess } from '../process-launcher';
import { windowsSystemTool } from '../system-tools';

const made: string[] = [];

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-owner-only-'));
  made.push(dir);
  const file = path.join(dir, 'models.applied.json');
  fs.writeFileSync(file, '{}');
  return file;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('makeOwnerOnly', () => {
  it('leaves a missing file alone', async () => {
    await expect(makeOwnerOnly(path.join(os.tmpdir(), 'damocles-owner-only-missing', 'models.applied.json'))).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('takes every group and other bit off a file, and leaves an owner-only one as it is', async () => {
    const file = tempFile();
    fs.chmodSync(file, 0o644);
    await makeOwnerOnly(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o400);
    await makeOwnerOnly(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o400);
  });

  // `(OI)(CI)`, which a folder's grant carries, grants no one on a file
  it.runIf(process.platform === 'win32')('leaves a file the user alone can read and write, inheriting nothing', async () => {
    const file = tempFile();
    await makeOwnerOnly(file);
    await makeOwnerOnly(file);
    fs.writeFileSync(file, '{"providers":{}}');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"providers":{}}');
    const { stdout } = await runProcess({ file: windowsSystemTool('icacls'), args: [file], windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }, { timeoutMs: 30_000 });
    const entries = stdout.toString('utf8').split(/\r?\n/).map((line) => line.replace(file, '').trim()).filter((line) => /:\(/.test(line));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.toLowerCase()).toContain(`\\${os.userInfo().username.toLowerCase()}:(f)`);
  }, 60_000);
});
