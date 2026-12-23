import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extract, refProblem } from '../../e2e/remote/support/reference-package.mjs';

const ROOT = join(__dirname, '..', '..');
const SCRIPT = join(ROOT, 'e2e', 'remote', 'support', 'reference-package.mjs');
const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  const result = spawnSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
};

describe('the reference tag check', () => {
  it('names the owner\'s fix when the reference tag is missing, and passes once the tag names a commit', () => {
    const repo = tempDir('reference-ref-');
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'reference');
    expect(refProblem('remote-protocol-ref', repo)).toContain('git tag remote-protocol-ref 8ada422f && git push origin remote-protocol-ref');
    expect(refProblem('no-such-ref', repo)).toBe('no-such-ref names no commit in this clone');
    git(repo, 'tag', 'remote-protocol-ref');
    expect(refProblem('remote-protocol-ref', repo)).toBeUndefined();
  });

  it('--check fails on a ref the clone lacks before it builds anything', () => {
    const out = tempDir('reference-out-');
    const run = spawnSync(process.execPath, [SCRIPT, '--ref', 'refs/tags/no-such-reference-tag', '--check', '--target', 'linux-x64', '--out', out], { cwd: ROOT, encoding: 'utf8' });
    expect({ status: run.status, stdout: run.stdout, stderr: run.stderr.trim() }).toEqual({ status: 1, stdout: '', stderr: 'refs/tags/no-such-reference-tag names no commit in this clone' });
  });
});

describe('the reference tree', () => {
  // tmpdir() is a drive path on Windows, which the tar on PATH must take whichever tar that is
  it('is the ref\'s files, written into the out folder at its absolute path', async () => {
    const repo = tempDir('reference-src-');
    mkdirSync(join(repo, 'scripts'));
    // no line end, which core.autocrlf would rewrite on the way out
    writeFileSync(join(repo, 'scripts', 'build.txt'), 'reference build');
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'reference');
    const out = tempDir('reference-tree-');
    await extract('HEAD', out, repo);
    expect(readFileSync(join(out, 'scripts', 'build.txt'), 'utf8')).toBe('reference build');
  });
});
