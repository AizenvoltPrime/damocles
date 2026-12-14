// Stash argv and outcomes. Apply and Pop pass `--index`, which VS Code's applyStash and popStash (extensions/git/src/git.ts)
// do not; Migrate Changes pops without it, as VS Code does. A stash is named by the commit main listed: apply takes the
// commit itself, and pop and drop, which need its reflog entry, check that stash@{n} still names that commit in the same
// mutation slot.
import { gitAtLeast, type GitVersion } from './git-runner';
import { failed, hasUnmerged } from './branches';
import { isObjectName } from './artifacts';
import { checkRepoPath, DIFF, type Repository } from './repository';
import { LocalizedError, type LocalizedText } from '../../shared/localized-text';

export type StashScope = 'default' | 'includeUntracked' | 'staged';

export interface StashTarget {
  readonly index: number;
  readonly hash: string;
}

/** Stash Staged needs git 2.35 (AD4); without git it is never offered. */
export function canStashStaged(version: GitVersion | undefined): boolean {
  return version !== undefined && gitAtLeast(version, 2, 35);
}

/** `stash push`: --include-untracked and --staged by scope, the message, paths (Stash Changes) after --, read literally. */
export function stashPushArgs(scope: StashScope, message: string, paths: readonly string[]): string[] {
  return [
    'stash',
    'push',
    ...(scope === 'includeUntracked' ? ['--include-untracked'] : []),
    ...(scope === 'staged' ? ['--staged'] : []),
    // one argument, so a message such as '--' never reads as the pathspec separator
    ...(message !== '' ? [`--message=${message}`] : []),
    ...(paths.length > 0 ? ['--', ...paths] : []),
  ];
}

/** noCommits: the repository has no commit to stash on; noChanges: git found nothing to save. */
export async function stashPush(repo: Repository, scope: StashScope, message: string, paths: readonly string[] = []): Promise<'ok' | 'noCommits' | 'noChanges'> {
  if (scope === 'staged' && !canStashStaged(repo.gitVersion)) throw new Error('Stash Staged needs git 2.35 or later');
  for (const entry of paths) checkRepoPath(entry);
  const args = stashPushArgs(scope, message, paths);
  const result = await repo.write(args, { english: true, allowFailure: true, ...(paths.length > 0 ? { literalPathspecs: true as const } : {}) });
  if (result.exitCode === 0) return /No local changes to save/.test(result.stdout.toString('utf8')) ? 'noChanges' : 'ok';
  if (/You do not have the initial commit yet/.test(result.stderr)) return 'noCommits';
  if (/No local changes to save/.test(result.stderr)) return 'noChanges';
  throw failed(args, result);
}

const stashRef = (index: number): string => {
  if (!Number.isInteger(index) || index < 0) throw new Error('A stash index is a non-negative integer');
  return `stash@{${index}}`;
};

/** index: restore the stash's staged changes as staged (`--index`); unstaged: restore everything unstaged. */
export type StashApplyMode = 'index' | 'unstaged';

/**
 * conflict: git stopped with unmerged entries and kept the stash; indexLost: the stash had staged changes and was applied
 * with `--index`, and git left every cleanly merged path staged, its unstaged changes included. moved: stash@{n} no longer
 * names the commit (pop only). indexConflict: git refused `--index` because the stash's staged changes do not apply to the
 * current index, before it wrote anything. indexBusy: not run, since the stash has staged changes and other changes are
 * staged, which git's `--index` apply would unstage before it fails.
 */
export type StashApplyOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'conflict'; readonly indexLost: boolean }
  | { readonly kind: 'moved' }
  | { readonly kind: 'indexConflict' }
  | { readonly kind: 'indexBusy' };

/**
 * Apply or Pop. Refused with conflicted as the message while the index has unmerged entries, which git cannot write, so any
 * found after the apply are its own; `--quiet` prints no CONFLICT line to read instead. git's words are read in the C locale.
 */
export function stashApply(repo: Repository, target: StashTarget, pop: boolean, mode: StashApplyMode, conflicted: LocalizedText): Promise<StashApplyOutcome> {
  if (!isObjectName(target.hash)) throw new Error('A stash is named by its full object name');
  return repo.mutate(async (git): Promise<StashApplyOutcome> => {
    if (await hasUnmerged(git)) throw new LocalizedError(conflicted);
    if (pop && !(await names(git, target))) return { kind: 'moved' };
    if (mode === 'index' && (await stagedAnything(git, target.hash)) && (await indexChanged(git))) return { kind: 'indexBusy' };
    // --quiet: otherwise git runs a status that enters every submodule, a declined project's included
    const args = ['stash', pop ? 'pop' : 'apply', ...(mode === 'index' ? ['--index'] : []), '--quiet', ...repo.endOfOptions(), pop ? stashRef(target.index) : target.hash];
    const result = await git(args, { allowFailure: true, english: true });
    if (result.exitCode === 0) return { kind: 'ok' };
    if (await hasUnmerged(git)) return { kind: 'conflict', indexLost: mode === 'index' && (await stagedAnything(git, target.hash)) };
    // git-stash.sh wrote "Conflicts in index."
    if (mode === 'index' && /^(?:error: )?conflicts in index/im.test(result.stderr)) return { kind: 'indexConflict' };
    throw failed(args, result);
  });
}

/** Drop: moved when stash@{n} no longer names the commit. */
export function stashDrop(repo: Repository, target: StashTarget): Promise<'ok' | 'moved'> {
  if (!isObjectName(target.hash)) throw new Error('A stash is named by its full object name');
  return repo.mutate(async (git) => {
    if (!(await names(git, target))) return 'moved';
    await git(['stash', 'drop', ...repo.endOfOptions(), stashRef(target.index)]);
    return 'ok';
  });
}

/** Drop All Stashes: `stash clear`. */
export async function stashClear(repo: Repository): Promise<void> {
  await repo.write(['stash', 'clear']);
}

// A stash whose index tree equals its base's has nothing staged, and `--index` changes nothing for it.
async function stagedAnything(git: Parameters<Parameters<Repository['mutate']>[0]>[0], hash: string): Promise<boolean> {
  const result = await git(['rev-parse', `${hash}^1^{tree}`, `${hash}^2^{tree}`], { allowFailure: true, english: true });
  const [base, index] = result.stdout.toString('utf8').trim().split('\n');
  return result.exitCode === 0 && base !== index;
}

// exit 1: the index differs from HEAD (the empty tree on an unborn branch); a staged gitlink counts whatever diff.ignoreSubmodules says
async function indexChanged(git: Parameters<Parameters<Repository['mutate']>[0]>[0]): Promise<boolean> {
  const args = [...DIFF, '--cached', '--quiet', '--ignore-submodules=none'];
  const result = await git(args, { allowFailure: true });
  if (result.exitCode > 1) throw failed(args, result);
  return result.exitCode === 1;
}

async function names(git: Parameters<Parameters<Repository['mutate']>[0]>[0], target: StashTarget): Promise<boolean> {
  const result = await git(['rev-parse', '-q', '--verify', stashRef(target.index)], { allowFailure: true, english: true });
  return result.exitCode === 0 && result.stdout.toString('utf8').trim() === target.hash;
}
