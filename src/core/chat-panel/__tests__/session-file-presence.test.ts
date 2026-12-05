import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionFileIn } from '../session-file-presence';

const SESSION = '0198c0de-0000-7000-8000-000000000001';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-session-file-'));
  roots.push(dir);
  return dir;
}

describe('sessionFileIn', () => {
  it('finds a session\'s file in any of the directories, and none of another session or of another kind', async () => {
    const base = root();
    const own = path.join(base, 'own');
    const worktree = path.join(base, 'worktree');
    fs.mkdirSync(own);
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(own, `2026-01-01T00-00-00-000Z_${SESSION}.json`), '');
    fs.writeFileSync(path.join(own, '2026-01-01T00-00-00-000Z_0198c0de-0000-7000-8000-000000000002.jsonl'), '');
    expect(await sessionFileIn([own, worktree], SESSION)).toBe(false);
    fs.writeFileSync(path.join(worktree, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`), '');
    expect(await sessionFileIn([own, worktree], SESSION)).toBe(true);
  });

  it('reads a directory that does not exist as holding none', async () => {
    expect(await sessionFileIn([path.join(root(), 'never-made')], SESSION)).toBe(false);
  });

  // a positive "no file" is what lets a held message go to another chat, so a directory it could not read decides nothing
  it('rejects when a directory cannot be read', async () => {
    const file = path.join(root(), 'not-a-directory');
    fs.writeFileSync(file, '');
    await expect(sessionFileIn([file], SESSION)).rejects.toThrow();
  });
});
