import { describe, expect, it } from 'vitest';
import type { GitResult } from '../git-runner';
import type { Repository } from '../repository';
import { stashApply } from '../stash';
import { l } from '../../../shared/localized-text';

const HASH = 'a'.repeat(40);

// git as stashApply's mutation slot sees it: the apply fails with the given output, and leaves unmerged entries when asked to
function repo(failure: { stdout?: string; stderr?: string; unmerged?: boolean }): Repository {
  let applied = false;
  const result = (stdout: string, exitCode = 0, stderr = ''): GitResult => ({ exitCode, stdout: Buffer.from(stdout), stderr });
  const git = async (args: readonly string[]): Promise<GitResult> => {
    if (args[0] === 'ls-files') return result(applied && failure.unmerged ? '100644 1 a.txt\0' : '');
    if (args[0] === 'stash') {
      applied = true;
      return result(failure.stdout ?? '', 1, failure.stderr ?? '');
    }
    if (args[0] === 'rev-parse') return result(`${'b'.repeat(40)}\n${'c'.repeat(40)}\n`);
    if (args.includes('diff')) return result('');
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  return { mutate: async <T>(task: (slot: typeof git) => Promise<T>) => task(git), endOfOptions: () => ['--end-of-options'] } as unknown as Repository;
}

const apply = (target: Repository) => stashApply(target, { index: 0, hash: HASH }, false, 'index', l('conflicted'));

describe('stashApply', () => {
  it('reads a lost index from the stash and the unmerged entries, whatever git printed', async () => {
    expect(await apply(repo({ unmerged: true }))).toEqual({ kind: 'conflict', indexLost: true });
  });

  it("reads git's --index refusal only from a line of stderr that starts with it", async () => {
    expect(await apply(repo({ stderr: 'error: conflicts in index. Try without --index.\n' }))).toEqual({ kind: 'indexConflict' });
    expect(await apply(repo({ stderr: 'error: patch failed: a.txt:1\nConflicts in index. Try without --index.\n' }))).toEqual({ kind: 'indexConflict' });
    const overwritten = 'error: Your local changes to the following files would be overwritten by merge:\n\tdocs/conflicts in index.md\n';
    await expect(apply(repo({ stderr: overwritten }))).rejects.toThrow('git stash exited with 1');
    await expect(apply(repo({ stdout: 'conflicts in index\n', stderr: 'error: could not write index\n' }))).rejects.toThrow('git stash exited with 1');
  });
});
