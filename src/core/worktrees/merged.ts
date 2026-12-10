// Git facts that say whether a chat worktree's branch landed in the branch checked out in its project folder, read through
// the GitRunner with argv only. Main combines them with the forge into the merged state (main/worktrees/merged-state.ts).
import { revision, type GitRunner } from '../scm/git-runner';
import { currentBranchRef, projectGit, type ProjectGit } from './create';
import { currentBases } from './integrate';
import type { ChatWorktreeRecord } from './registry';

export interface WorktreeMergeFacts {
  readonly worktreeId: string;
  readonly branchSha: string;
  // the branch has commits since baseCommit, or is the commit a Merge into landed; without either it is never merged
  readonly ahead: boolean;
  readonly target: string;
  readonly targetSha: string;
  readonly upstreamSha?: string;
  // the branch name of target@{upstream} on its remote, the base a pull or merge request names
  readonly upstreamBranch?: string;
  readonly contained: boolean;
}

/** The refs the facts are read from: what a trigger compares before it reads the facts again. */
export interface MergeTips {
  readonly target: string;
  readonly branchSha: string;
  readonly targetSha: string;
  readonly upstreamSha?: string;
  readonly upstreamBranch?: string;
}

/** Patch-ids by commit sha or "<from>..<to>" ('' no patch, UNREAD_PATCH_ID past the bound), and mergesChange's by "cc:<sha>"; immutable. */
export type PatchIdCache = Map<string, string>;

/** Not hex, so it never equals a patch-id: an unread patch never counts as landed. */
export const UNREAD_PATCH_ID = 'unread';
const OWN_CHANGES = 'changes';

// commits read on each side of a squash or rebase check
const MAX_SCANNED_COMMITS = 500;
const MAX_PATCH_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_PATCH_IDS = 20_000;
// one diff form for every patch-id, so a user's diff.noprefix, renames or signature settings never change one side alone;
// diff.relative needs no option, since every patch is read at the repository's root
const PATCH_OPTIONS = ['-p', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

function gitOf(record: ChatWorktreeRecord, runner: GitRunner): ProjectGit {
  return projectGit(runner, record.projectPath);
}

async function isAncestor(git: ProjectGit, cwd: string, commit: string, of: string): Promise<boolean> {
  const result = await git.run(cwd, ['merge-base', '--is-ancestor', revision(commit), revision(of)], { allowFailure: true });
  if (result.exitCode > 1) throw new Error(`git merge-base --is-ancestor exited with ${result.exitCode}: ${result.stderr.trim()}`);
  return result.exitCode === 0;
}

async function commitOf(git: ProjectGit, cwd: string, ref: string): Promise<string | undefined> {
  const result = await git.run(cwd, ['rev-parse', '--verify', '--quiet', `${revision(ref)}^{commit}`], { allowFailure: true });
  return result.exitCode === 0 ? result.stdout.toString('utf8').trim() : undefined;
}

/** The branch, the project folder's branch and its upstream; undefined on a detached project folder or a branch that is gone. */
export async function mergeTips(record: ChatWorktreeRecord, runner: GitRunner): Promise<MergeTips | undefined> {
  const git = gitOf(record, runner);
  const cwd = record.projectPath;
  const targetRef = await currentBranchRef(git, cwd);
  if (targetRef === undefined) return undefined;
  const branchRef = `refs/heads/${revision(record.branch)}`;
  // a pattern also matches refs below it, so rows are taken by their exact name
  const listed = await git.text(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remoteref)', branchRef, revision(targetRef)]);
  const rows = new Map(listed.split('\n').map((line) => line.split('\0')).map(([name, sha, upstream, remoteRef]) => [name, { sha: sha ?? '', upstream: upstream ?? '', remoteRef: remoteRef ?? '' }]));
  const branch = rows.get(branchRef);
  const target = rows.get(targetRef);
  if (branch === undefined || target === undefined) return undefined;
  // only a remote-tracking upstream is a server's branch; a local one (branch.<name>.remote = .) names none
  const upstreamSha = target.upstream.startsWith('refs/remotes/') ? await commitOf(git, cwd, target.upstream) : undefined;
  const upstreamBranch = upstreamSha !== undefined && target.remoteRef.startsWith('refs/heads/') ? target.remoteRef.slice('refs/heads/'.length) : undefined;
  return {
    target: targetRef.slice('refs/heads/'.length),
    branchSha: branch.sha,
    targetSha: target.sha,
    ...(upstreamSha !== undefined ? { upstreamSha } : {}),
    ...(upstreamBranch ? { upstreamBranch } : {}),
  };
}

/** The record's merge facts; undefined on a detached project folder, a branch that is gone or a base commit that is gone. */
export async function mergeFacts(record: ChatWorktreeRecord, runner: GitRunner, tips?: MergeTips): Promise<WorktreeMergeFacts | undefined> {
  const at = tips ?? (await mergeTips(record, runner));
  if (at === undefined) return undefined;
  const git = gitOf(record, runner);
  const cwd = record.projectPath;
  const { baseCommit, landedCommit } = await currentBases(record, git);
  if ((await commitOf(git, cwd, baseCommit)) === undefined) return undefined;
  const own = Number(await git.text(cwd, ['rev-list', '--count', `${revision(baseCommit)}..${revision(at.branchSha)}`]));
  const contained = (await isAncestor(git, cwd, at.branchSha, at.targetSha)) || (at.upstreamSha !== undefined && (await isAncestor(git, cwd, at.branchSha, at.upstreamSha)));
  return { worktreeId: record.id, ...at, ahead: own > 0 || at.branchSha === landedCommit, contained };
}

function remember(cache: PatchIdCache, key: string, id: string): void {
  cache.set(key, id);
  while (cache.size > MAX_CACHED_PATCH_IDS) cache.delete(cache.keys().next().value!);
}

// "<patch-id> <commit>" rows of `git patch-id --stable`, by commit
async function patchIdsOf(git: ProjectGit, cwd: string, patches: Buffer): Promise<Map<string, string>> {
  const out = await git.text(cwd, ['patch-id', '--stable'], { input: patches });
  return new Map(out.split('\n').filter((line) => line !== '').map((line) => {
    const [id, commit] = line.split(' ');
    return [commit!, id!];
  }));
}

const isPatchId = (id: string | undefined): id is string => id !== undefined && id !== '' && id !== UNREAD_PATCH_ID;

/** Each commit's patch-id, '' for one with no patch, UNREAD_PATCH_ID for one whose patch alone is past the output bound. */
async function commitPatchIds(git: ProjectGit, cwd: string, commits: readonly string[], cache: PatchIdCache): Promise<Map<string, string>> {
  let missing = commits.filter((commit) => !cache.has(commit));
  while (missing.length > 0) {
    const log = await git.run(cwd, ['log', '--no-walk=unsorted', '--stdin', '--format=commit %H', '--no-show-signature', ...PATCH_OPTIONS], { input: `${missing.join('\n')}\n`, maxOutputBytes: MAX_PATCH_BYTES, preview: true });
    // past the output bound the last commit's patch is cut, so it and the commits after it are read again by the next pass
    const patches = log.truncated ? log.stdout.subarray(0, Math.max(0, log.stdout.lastIndexOf('\ncommit '))) : log.stdout;
    const read = [...patches.toString('latin1').matchAll(/^commit ([0-9a-f]+)$/gm)].map((match) => match[1]!);
    const ids = read.length > 0 ? await patchIdsOf(git, cwd, patches) : new Map<string, string>();
    for (const commit of read) remember(cache, commit, ids.get(commit) ?? '');
    if (!log.truncated) for (const commit of missing.filter((unread) => !cache.has(unread))) remember(cache, commit, UNREAD_PATCH_ID);
    else if (read.length === 0) remember(cache, missing[0]!, UNREAD_PATCH_ID);
    missing = missing.filter((commit) => !cache.has(commit));
  }
  return new Map(commits.flatMap((commit) => {
    const id = cache.get(commit);
    return id === undefined ? [] : [[commit, id] as const];
  }));
}

/** The patch-id of the whole diff from..to, '' for an empty diff or one past the output bound. */
async function diffPatchId(git: ProjectGit, cwd: string, from: string, to: string, cache: PatchIdCache): Promise<string> {
  const key = `${from}..${to}`;
  const held = cache.get(key);
  if (held !== undefined) return held;
  const diff = await git.run(cwd, ['diff', ...PATCH_OPTIONS, revision(from), revision(to), '--'], { maxOutputBytes: MAX_PATCH_BYTES, preview: true });
  const id = diff.truncated ? UNREAD_PATCH_ID : diff.stdout.length === 0 ? '' : ((await patchIdsOf(git, cwd, diff.stdout)).values().next().value ?? '');
  remember(cache, key, id);
  return id;
}

/** Whether any merge holds a change no parent holds (a non-empty `--cc` diff); undefined when one could not be read. */
async function mergesChange(git: ProjectGit, cwd: string, merges: readonly string[], cache: PatchIdCache): Promise<boolean | undefined> {
  let missing = merges.filter((merge) => !cache.has(`cc:${merge}`));
  while (missing.length > 0) {
    const log = await git.run(cwd, ['log', '--no-walk=unsorted', '--stdin', '--format=commit %H', '--no-show-signature', '--cc', ...PATCH_OPTIONS], { input: `${missing.join('\n')}\n`, maxOutputBytes: MAX_PATCH_BYTES, preview: true });
    const text = log.stdout.toString('latin1');
    // a header the output bound cut has no newline yet, so a partial sha is never taken for a whole one
    const headers = [...text.matchAll(/^commit ([0-9a-f]+)\n/gm)];
    headers.forEach((header, index) => {
      const body = text.slice(header.index + header[0].length, headers[index + 1]?.index ?? text.length);
      // an empty body the output bound may have cut is read again by the next pass
      if (/\S/.test(body)) remember(cache, `cc:${header[1]!}`, OWN_CHANGES);
      else if (!log.truncated || index < headers.length - 1) remember(cache, `cc:${header[1]!}`, '');
    });
    const left = missing.filter((merge) => !cache.has(`cc:${merge}`));
    if (left.length === missing.length) remember(cache, `cc:${left[0]!}`, UNREAD_PATCH_ID);
    missing = missing.filter((merge) => !cache.has(`cc:${merge}`));
  }
  const read = merges.map((merge) => cache.get(`cc:${merge}`));
  if (read.some((state) => state === undefined || state === UNREAD_PATCH_ID)) return undefined;
  return read.includes(OWN_CHANGES);
}

async function commitsIn(git: ProjectGit, cwd: string, from: string, to: string, max: number, kind: '--no-merges' | '--merges' = '--no-merges'): Promise<string[]> {
  const out = await git.text(cwd, ['rev-list', kind, `--max-count=${max}`, `${revision(from)}..${revision(to)}`]);
  return out === '' ? [] : out.split('\n');
}

/**
 * How a branch that is ahead and not contained landed in the target or its upstream: 'squash' when the patch-id of its whole
 * diff since the merge base is a target commit's, 'rebase' when each of its own commits' is (git cherry's rule). Undefined
 * for no match, an own commit left unread, and a branch that is not ahead or already contained. held: the caller's facts.
 */
export async function squashMerged(record: ChatWorktreeRecord, runner: GitRunner, cache: PatchIdCache, held?: WorktreeMergeFacts): Promise<'squash' | 'rebase' | undefined> {
  const facts = held ?? (await mergeFacts(record, runner));
  if (facts === undefined || !facts.ahead || facts.contained) return undefined;
  const git = gitOf(record, runner);
  // the repository's root, so a user's diff.relative never narrows a patch to the project's subfolder
  const cwd = record.repositoryRoot;
  const { baseCommit } = await currentBases(record, git);
  // commits since the base only, so a base an Update merged in is never the branch's own
  const ownCommits = await commitsIn(git, cwd, baseCommit, facts.branchSha, MAX_SCANNED_COMMITS + 1);
  const ownRead = ownCommits.length > MAX_SCANNED_COMMITS ? new Map<string, string>() : await commitPatchIds(git, cwd, ownCommits, cache);
  if ([...ownRead.values()].includes(UNREAD_PATCH_ID)) return undefined;
  // a rebase merge needs every own commit read and at least one with a patch
  const own = ownRead.size === ownCommits.length ? [...ownRead.values()].filter(isPatchId) : [];
  let mergesCovered: boolean | undefined;
  // --no-merges leaves out the branch's own merges, whose changes of their own no patch-id covers
  const ownMergesCovered = async (): Promise<boolean> => {
    if (mergesCovered !== undefined) return mergesCovered;
    const merges = await commitsIn(git, cwd, baseCommit, facts.branchSha, MAX_SCANNED_COMMITS + 1, '--merges');
    mergesCovered = merges.length <= MAX_SCANNED_COMMITS && (await mergesChange(git, cwd, merges, cache)) === false;
    return mergesCovered;
  };
  for (const tip of [facts.targetSha, facts.upstreamSha]) {
    if (tip === undefined) continue;
    const base = await git.run(cwd, ['merge-base', revision(facts.branchSha), revision(tip)], { allowFailure: true });
    // 1: unrelated histories
    if (base.exitCode === 1) continue;
    if (base.exitCode !== 0) throw new Error(`git merge-base exited with ${base.exitCode}: ${base.stderr.trim()}`);
    const mergeBase = base.stdout.toString('utf8').trim();
    const landed = new Set([...(await commitPatchIds(git, cwd, await commitsIn(git, cwd, mergeBase, tip, MAX_SCANNED_COMMITS), cache)).values()].filter(isPatchId));
    if (landed.size === 0) continue;
    const whole = await diffPatchId(git, cwd, mergeBase, facts.branchSha, cache);
    if (isPatchId(whole) && landed.has(whole)) return 'squash';
    if (own.length > 0 && own.every((id) => landed.has(id)) && (await ownMergesCovered())) return 'rebase';
  }
  return undefined;
}
