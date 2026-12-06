import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IMPORTED_NOTICES_FILE, ImportedNotices, MAX_IMPORTED_NOTICES } from '../artifacts/imported-notices';

const ARTIFACT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard';
let dir: string;
// the store once it read its file
const loaded = (folder: string): Promise<ImportedNotices> => new Promise((resolve) => {
  const notices: ImportedNotices = new ImportedNotices(folder, (line) => logs.push(line), () => resolve(notices));
});
let logs: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imported-notices-'));
  logs = [];
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('ImportedNotices', () => {
  it('knows nothing until it read its file, then keeps a Got it per authority and artifact across a restart', async () => {
    expect(new ImportedNotices(dir, (line) => logs.push(line), () => undefined).has('local', ARTIFACT)).toBeUndefined();
    const notices = await loaded(dir);
    expect(notices.has('local', ARTIFACT)).toBe(false);
    await notices.dismiss('local', ARTIFACT);
    expect(notices.has('local', ARTIFACT)).toBe(true);
    expect(notices.has('ssh:box', ARTIFACT)).toBe(false);
    const again = await loaded(dir);
    expect(again.has('local', ARTIFACT)).toBe(true);
    expect(logs).toEqual([]);
  });

  it('records nothing for an id that names no artifact, and reads a damaged file as none dismissed', async () => {
    const notices = await loaded(dir);
    await notices.dismiss('local', '../../etc');
    expect(fs.existsSync(path.join(dir, IMPORTED_NOTICES_FILE))).toBe(false);
    fs.writeFileSync(path.join(dir, IMPORTED_NOTICES_FILE), '{"version": 1, "dismissed": [{"authority": "local", "artifactId": "x/y"}, 3]}');
    expect((await loaded(dir)).has('local', 'x/y')).toBe(false);
    fs.writeFileSync(path.join(dir, IMPORTED_NOTICES_FILE), 'not json');
    expect((await loaded(dir)).has('local', ARTIFACT)).toBe(false);
    expect(logs).toHaveLength(1);
  });

  it(`keeps the newest ${MAX_IMPORTED_NOTICES} dismissals, dropping the oldest as it reads and writes`, async () => {
    const id = (index: number): string => `0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.page-${index}`;
    const dismissed = Array.from({ length: MAX_IMPORTED_NOTICES + 1 }, (_, index) => ({ authority: 'local', artifactId: id(index) }));
    fs.writeFileSync(path.join(dir, IMPORTED_NOTICES_FILE), JSON.stringify({ version: 1, dismissed }));
    const notices = await loaded(dir);
    expect(notices.has('local', id(0))).toBe(false);
    expect(notices.has('local', id(1))).toBe(true);
    expect(notices.has('local', id(MAX_IMPORTED_NOTICES))).toBe(true);
    await notices.dismiss('ssh:box', ARTIFACT);
    expect(notices.has('local', id(1))).toBe(false);
    expect(notices.has('ssh:box', ARTIFACT)).toBe(true);
    const written = JSON.parse(fs.readFileSync(path.join(dir, IMPORTED_NOTICES_FILE), 'utf8')) as { dismissed: unknown[] };
    expect(written.dismissed).toHaveLength(MAX_IMPORTED_NOTICES);
    expect(written.dismissed[0]).toEqual({ authority: 'local', artifactId: id(2) });
  });
});
