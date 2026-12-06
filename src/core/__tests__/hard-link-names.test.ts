import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hardLinkNames, hardLinkNamesLater } from '../hard-link-names';

describe.runIf(process.platform === 'win32')('the names of a file on NTFS (FindFirstFileNameW)', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hard-link-names-')));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const sorted = (names: readonly string[]): string[] => [...names].map((name) => name.toLowerCase()).sort();

  it('gives every name of a file as a full path, on the calling thread and off it', async () => {
    const first = path.join(root, 'a.txt');
    fs.writeFileSync(first, 'shared');
    fs.mkdirSync(path.join(root, 'sub'));
    const second = path.join(root, 'sub', 'b.txt');
    const third = path.join(root, 'é κ.txt');
    fs.linkSync(first, second);
    fs.linkSync(first, third);
    const all = sorted([first, second, third]);
    expect(sorted(hardLinkNames(first))).toEqual(all);
    expect(sorted(await hardLinkNamesLater(second))).toEqual(all);
  });

  it('gives a file with one name that name alone, and fails for a file that is not there', async () => {
    const lone = path.join(root, 'lone.txt');
    fs.writeFileSync(lone, 'x');
    expect(sorted(hardLinkNames(lone))).toEqual([lone.toLowerCase()]);
    expect(sorted(await hardLinkNamesLater(lone))).toEqual([lone.toLowerCase()]);
    expect(() => hardLinkNames(path.join(root, 'missing.txt'))).toThrow(/FindFirstFileNameW/);
    await expect(hardLinkNamesLater(path.join(root, 'missing.txt'))).rejects.toThrow(/FindFirstFileNameW/);
  });

  it('gives every name of a file whose path passes 260 characters, as pnpm lays out node_modules', async () => {
    let deep = root;
    while (deep.length < 420) deep = path.join(deep, 'node_modules.pnpm-segment-0123456789');
    fs.mkdirSync(deep, { recursive: true });
    const first = path.join(root, 'store.txt');
    fs.writeFileSync(first, 'shared');
    const long = path.join(deep, 'index.js');
    fs.linkSync(first, long);
    expect(long.length).toBeGreaterThan(260);
    const all = sorted([first, long]);
    expect(sorted(hardLinkNames(long))).toEqual(all);
    expect(sorted(await hardLinkNamesLater(long))).toEqual(all);
  });
});
