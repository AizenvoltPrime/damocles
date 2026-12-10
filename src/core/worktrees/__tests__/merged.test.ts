import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGitRunner, type GitRunner } from '../../scm/git-runner';
import { folder, git, GIT_PATH, HAS_GIT, makeRepo, useGitSandbox, watchers, write } from '../../scm/__tests__/git-harness';
import { createChatWorktree } from '../create';
import { mergeInto, settlePendingBase, updateFrom } from '../integrate';
import { mergeFacts, squashMerged, UNREAD_PATCH_ID, type PatchIdCache } from '../merged';
import { WorktreeRegistry, type ChatWorktreeRecord } from '../registry';

// Merge facts and squash or rebase detection against real git, each case in its own sandboxed repository.
useGitSandbox();

let registries: WorktreeRegistry[] = [];
afterEach(() => {
  for (const r of registries) r.dispose();
  registries = [];
});

function runner(): GitRunner {
  const version = git(['version'], process.cwd()).trim().match(/(\d+)\.(\d+)\.(\d+)/)!;
  return createGitRunner({ git: { path: GIT_PATH!, version: { major: +version[1]!, minor: +version[2]!, patch: +version[3]! } }, log: { appendLine: () => undefined }, isTrusted: () => true });
}

interface Setup {
  readonly project: string;
  readonly registry: WorktreeRegistry;
  readonly run: GitRunner;
  readonly record: ChatWorktreeRecord;
}

async function setup(name: string): Promise<Setup> {
  const project = makeRepo(folder(name));
  const registry = new WorktreeRegistry({ rootDir: folder(`${name}-wt`), watcherFactory: watchers, log: () => undefined });
  registries.push(registry);
  const run = runner();
  const { record } = await createChatWorktree({ git: run, registry, projectPath: project, startRef: 'refs/heads/main', bringChanges: false, slugSource: 'Merged detection case', branchPrefix: '' });
  return { project, registry, run, record };
}

function commitFile(dir: string, file: string, text: string, message: string): string {
  write(path.join(dir, file), text);
  git(['add', '-A'], dir);
  git(['commit', '--quiet', '-m', message], dir);
  return git(['rev-parse', 'HEAD'], dir).trim();
}

const current = (s: Setup): ChatWorktreeRecord => s.registry.get(s.record.id) as ChatWorktreeRecord;

// oldGit: refuses --no-relative as git before 2.28 does; logBytes: the output bound of every `git log`; subcommands: what ran
function wrapped(inner: GitRunner, over: { readonly oldGit?: true; readonly logBytes?: number; readonly subcommands?: string[] }): GitRunner {
  return {
    git: inner.git,
    envFor: (call, credentials) => inner.envFor(call, credentials),
    run: (call) => {
      over.subcommands?.push(call.args[0] ?? '');
      if (over.oldGit && call.args.includes('--no-relative')) return Promise.reject(new Error('error: unknown option `no-relative\''));
      return inner.run(call.args[0] === 'log' && over.logBytes !== undefined ? { ...call, maxOutputBytes: over.logBytes } : call);
    },
  };
}

async function squashedOnProject(name: string): Promise<Setup> {
  const s = await setup(name);
  commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
  commitFile(s.record.worktreeRoot, 'c.txt', 'two\n', 'second');
  commitFile(s.project, 'd.txt', 'project\n', 'project work');
  git(['merge', '--quiet', '--squash', s.record.branch], s.project);
  git(['commit', '--quiet', '-m', 'squashed'], s.project);
  return s;
}

describe.skipIf(!HAS_GIT)('merged detection against real git', { timeout: 120_000 }, () => {
  it('never reads a fresh worktree as merged', async () => {
    const s = await setup('fresh');
    const facts = await mergeFacts(s.record, s.run);
    expect(facts).toMatchObject({ worktreeId: s.record.id, target: 'main', ahead: false, contained: true });
    expect(facts?.upstreamSha).toBeUndefined();
    expect(await squashMerged(s.record, s.run, new Map())).toBeUndefined();
  });

  it('reads a merge commit from Merge into as merged, and a commit added after it as not contained', async () => {
    const s = await setup('merge-into');
    const tip = commitFile(s.record.worktreeRoot, 'b.txt', 'chat\n', 'chat work');
    commitFile(s.project, 'c.txt', 'project\n', 'project work');
    expect(await mergeInto(s.record, s.run, s.registry)).toEqual({ kind: 'ok' });
    expect(git(['rev-list', '--parents', '-1', 'main'], s.project).trim().split(' ')).toHaveLength(3);
    expect(current(s)).toMatchObject({ baseCommit: tip, landedCommit: tip });
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ branchSha: tip, ahead: true, contained: true });
    commitFile(s.record.worktreeRoot, 'd.txt', 'later\n', 'later work');
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ ahead: true, contained: false });
    expect(await squashMerged(current(s), s.run, new Map())).toBeUndefined();
  });

  it('reads a fast-forward Merge into as merged, and an Update after it as not merged', async () => {
    const s = await setup('merge-into-ff');
    const tip = commitFile(s.record.worktreeRoot, 'b.txt', 'chat\n', 'chat work');
    expect(await mergeInto(s.record, s.run, s.registry)).toEqual({ kind: 'ok' });
    expect(git(['rev-parse', 'main'], s.project).trim()).toBe(tip);
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ ahead: true, contained: true });
    commitFile(s.project, 'c.txt', 'project\n', 'project work');
    expect(await updateFrom(current(s), s.run, s.registry)).toEqual({ kind: 'ok' });
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ ahead: false, contained: true });
  });

  it('never reads a Merge into with nothing of the worktree to merge as merged', async () => {
    const s = await setup('merge-into-nothing');
    commitFile(s.project, 'c.txt', 'project\n', 'project work');
    expect(await mergeInto(s.record, s.run, s.registry)).toEqual({ kind: 'ok' });
    expect(current(s).landedCommit).toBeUndefined();
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ ahead: false, contained: true });
  });

  it('records the landed commit of a conflicted Merge into once it is finished and settled', async () => {
    const s = await setup('merge-into-conflict');
    const tip = commitFile(s.record.worktreeRoot, 'a.txt', 'worktree\n', 'chat work');
    commitFile(s.project, 'a.txt', 'project\n', 'project work');
    expect(await mergeInto(s.record, s.run, s.registry)).toEqual({ kind: 'conflicts', files: ['a.txt'] });
    write(path.join(s.project, 'a.txt'), 'resolved\n');
    git(['add', 'a.txt'], s.project);
    git(['commit', '--quiet', '--no-edit'], s.project);
    // a finished merge counts before its base is settled
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ ahead: true, contained: true });
    const settled = await settlePendingBase(current(s), s.run, s.registry);
    expect(settled).toMatchObject({ baseCommit: tip, landedCommit: tip });
    expect(settled.pendingBase).toBeUndefined();
    expect(await mergeFacts(settled, s.run)).toMatchObject({ ahead: true, contained: true });
  });

  it('reads a fast-forward made outside Damocles as merged', async () => {
    const s = await setup('ff');
    commitFile(s.record.worktreeRoot, 'b.txt', 'chat\n', 'chat work');
    git(['merge', '--quiet', '--ff-only', s.record.branch], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: true });
    expect(await squashMerged(s.record, s.run, new Map())).toBeUndefined();
  });

  it('finds a squash merge, and not once a commit is added after it', async () => {
    const s = await setup('squash');
    commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
    commitFile(s.record.worktreeRoot, 'c.txt', 'two\n', 'second');
    commitFile(s.project, 'd.txt', 'project\n', 'project work');
    git(['merge', '--quiet', '--squash', s.record.branch], s.project);
    git(['commit', '--quiet', '-m', 'squashed'], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: false });
    const cache: PatchIdCache = new Map();
    expect(await squashMerged(s.record, s.run, cache)).toBe('squash');
    expect(cache.size).toBeGreaterThan(0);
    expect(await squashMerged(s.record, s.run, cache)).toBe('squash');
    commitFile(s.record.worktreeRoot, 'e.txt', 'after\n', 'after the squash');
    expect(await squashMerged(s.record, s.run, cache)).toBeUndefined();
  });

  it('finds a squash merge with a git that predates --no-relative (2.28)', async () => {
    const s = await squashedOnProject('old-git');
    expect(await squashMerged(s.record, wrapped(s.run, { oldGit: true }), new Map())).toBe('squash');
  });

  it('reads past a target commit whose patch alone is over the output bound, keeping it as unread', async () => {
    const s = await squashedOnProject('huge-commit');
    const huge = commitFile(s.project, 'huge.txt', 'x'.repeat(80).concat('\n').repeat(100), 'huge');
    const cache: PatchIdCache = new Map();
    expect(await squashMerged(s.record, wrapped(s.run, { logBytes: 4000 }), cache)).toBe('squash');
    expect(cache.get(huge)).toBe(UNREAD_PATCH_ID);
  });

  it('takes the facts its caller holds, reading no tips again', async () => {
    const s = await squashedOnProject('held-facts');
    const facts = await mergeFacts(s.record, s.run);
    const subcommands: string[] = [];
    expect(await squashMerged(s.record, wrapped(s.run, { subcommands }), new Map(), facts)).toBe('squash');
    expect(subcommands).not.toContain('for-each-ref');
    expect(subcommands).not.toContain('symbolic-ref');
  });

  it('finds a rebase merge', async () => {
    const s = await setup('rebase');
    commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
    commitFile(s.record.worktreeRoot, 'c.txt', 'two\n', 'second');
    commitFile(s.project, 'd.txt', 'project\n', 'project work');
    git(['cherry-pick', `${s.record.baseCommit}..${s.record.branch}`], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: false });
    expect(await squashMerged(s.record, s.run, new Map())).toBe('rebase');
  });

  it('never reads an Update that merged the base into the branch as merged', async () => {
    const s = await setup('update');
    commitFile(s.record.worktreeRoot, 'b.txt', 'chat\n', 'chat work');
    commitFile(s.project, 'c.txt', 'project\n', 'project work');
    expect(await updateFrom(s.record, s.run, s.registry)).toEqual({ kind: 'ok' });
    expect(await mergeFacts(current(s), s.run)).toMatchObject({ ahead: true, contained: false });
    expect(await squashMerged(current(s), s.run, new Map())).toBeUndefined();
    // the base moves on with a commit of its own, so the target side has commits to match against
    commitFile(s.project, 'e.txt', 'more\n', 'more project work');
    expect(await squashMerged(current(s), s.run, new Map())).toBeUndefined();
  });

  it('never reads a branch whose changes add up to nothing as squash merged', async () => {
    const s = await setup('empty-diff');
    commitFile(s.record.worktreeRoot, 'b.txt', 'chat\n', 'add');
    git(['rm', '--quiet', 'b.txt'], s.record.worktreeRoot);
    git(['commit', '--quiet', '-m', 'remove'], s.record.worktreeRoot);
    git(['commit', '--quiet', '--allow-empty', '-m', 'empty on main'], s.project);
    commitFile(s.project, 'c.txt', 'project\n', 'project work');
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: false });
    expect(await squashMerged(s.record, s.run, new Map())).toBeUndefined();
  });

  it('never reads a branch as merged while one of its commits is over the output bound and unlanded', async () => {
    const s = await setup('huge-unlanded');
    const first = commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
    const second = commitFile(s.record.worktreeRoot, 'c.txt', 'two\n', 'second');
    const huge = commitFile(s.record.worktreeRoot, 'huge.txt', 'x'.repeat(80).concat('\n').repeat(100), 'huge');
    commitFile(s.project, 'd.txt', 'project\n', 'project work');
    git(['cherry-pick', first, second], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: false });
    const cache: PatchIdCache = new Map();
    expect(await squashMerged(s.record, wrapped(s.run, { logBytes: 4000 }), cache)).toBeUndefined();
    expect(cache.get(huge)).toBe(UNREAD_PATCH_ID);
    // the cached marker answers the same without reading the commit again
    expect(await squashMerged(s.record, wrapped(s.run, { logBytes: 4000 }), cache)).toBeUndefined();
  });

  it('reads a commit over the output bound that landed by a fast-forward as merged through ancestry', async () => {
    const s = await setup('huge-landed');
    commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
    commitFile(s.record.worktreeRoot, 'huge.txt', 'x'.repeat(80).concat('\n').repeat(100), 'huge');
    git(['merge', '--quiet', '--ff-only', s.record.branch], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: true });
    expect(await squashMerged(s.record, wrapped(s.run, { logBytes: 4000 }), new Map())).toBeUndefined();
  });

  it('finds a rebase merge past an empty commit of the branch', async () => {
    const s = await setup('empty-commit');
    const work = commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
    git(['commit', '--quiet', '--allow-empty', '-m', 'empty'], s.record.worktreeRoot);
    const empty = git(['rev-parse', 'HEAD'], s.record.worktreeRoot).trim();
    const later = commitFile(s.record.worktreeRoot, 'c.txt', 'two\n', 'second');
    commitFile(s.project, 'd.txt', 'project\n', 'project work');
    git(['cherry-pick', work, later], s.project);
    const cache: PatchIdCache = new Map();
    expect(await squashMerged(s.record, s.run, cache)).toBe('rebase');
    expect(cache.get(empty)).toBe('');
  });

  it('finds a rebase merge of a branch with a clean merge commit of its own', async () => {
    const s = await setup('clean-merge');
    git(['switch', '--quiet', '-c', 'side', s.record.baseCommit], s.record.worktreeRoot);
    const side = commitFile(s.record.worktreeRoot, 'c.txt', 'side\n', 'side work');
    git(['switch', '--quiet', s.record.branch], s.record.worktreeRoot);
    const work = commitFile(s.record.worktreeRoot, 'b.txt', 'branch\n', 'branch work');
    git(['merge', '--quiet', '--no-ff', '--no-edit', 'side'], s.record.worktreeRoot);
    commitFile(s.project, 'd.txt', 'project\n', 'project work');
    git(['cherry-pick', work, side], s.project);
    expect(await squashMerged(s.record, s.run, new Map())).toBe('rebase');
  });

  it('never reads a branch whose own merge commit carries resolution edits as rebase merged', async () => {
    const s = await setup('evil-merge');
    git(['switch', '--quiet', '-c', 'side', s.record.baseCommit], s.record.worktreeRoot);
    const side = commitFile(s.record.worktreeRoot, 'a.txt', 'side\n', 'side work');
    git(['switch', '--quiet', s.record.branch], s.record.worktreeRoot);
    const work = commitFile(s.record.worktreeRoot, 'a.txt', 'branch\n', 'branch work');
    expect(() => git(['merge', '--quiet', '--no-edit', 'side'], s.record.worktreeRoot)).toThrow();
    write(path.join(s.record.worktreeRoot, 'a.txt'), 'resolved by hand\n');
    git(['add', 'a.txt'], s.record.worktreeRoot);
    git(['commit', '--quiet', '--no-edit'], s.record.worktreeRoot);
    // both own patches land on the target, so only the merge's resolution is missing there
    commitFile(s.project, 'd.txt', 'project\n', 'project work');
    git(['cherry-pick', work], s.project);
    git(['revert', '--no-edit', 'HEAD'], s.project);
    git(['cherry-pick', side], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: false });
    expect(await squashMerged(s.record, s.run, new Map())).toBeUndefined();
  });

  it('has no facts on a detached project folder or once the branch is gone', async () => {
    const s = await setup('detached');
    git(['checkout', '--quiet', '--detach'], s.project);
    expect(await mergeFacts(s.record, s.run)).toBeUndefined();
    git(['checkout', '--quiet', 'main'], s.project);
    expect(await mergeFacts(s.record, s.run)).toBeDefined();
    git(['worktree', 'remove', '--force', s.record.worktreeRoot], s.project);
    git(['branch', '-D', s.record.branch], s.project);
    expect(await mergeFacts(s.record, s.run)).toBeUndefined();
  });

  it('reads a server merge that was fetched but not pulled as contained through the upstream, on a remote whose name has a slash', async () => {
    const s = await setup('server');
    const remote = path.join(folder('server-remote'), 'repo.git');
    git(['clone', '--quiet', '--bare', s.project, remote], s.project);
    git(['remote', 'add', 'team/origin', remote], s.project);
    git(['fetch', '--quiet', 'team/origin'], s.project);
    git(['branch', '--quiet', '--set-upstream-to=team/origin/main', 'main'], s.project);
    const tip = commitFile(s.record.worktreeRoot, 'b.txt', 'chat\n', 'chat work');
    git(['push', '--quiet', 'team/origin', s.record.branch], s.record.worktreeRoot);
    const server = folder('server-clone');
    git(['clone', '--quiet', remote, server], server);
    git(['config', 'user.email', 'server@damocles.invalid'], server);
    git(['config', 'user.name', 'Server'], server);
    git(['merge', '--quiet', '--no-ff', '-m', 'Merge pull request', `origin/${s.record.branch}`], server);
    git(['push', '--quiet', 'origin', 'main'], server);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ ahead: true, contained: false });
    git(['fetch', '--quiet', 'team/origin'], s.project);
    const upstreamSha = git(['rev-parse', 'team/origin/main'], s.project).trim();
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ branchSha: tip, target: 'main', upstreamSha, upstreamBranch: 'main', ahead: true, contained: true });
  });

  it('finds a squash merge on the server that was fetched but not pulled', async () => {
    const s = await setup('server-squash');
    const remote = path.join(folder('server-squash-remote'), 'repo.git');
    git(['clone', '--quiet', '--bare', s.project, remote], s.project);
    git(['remote', 'add', 'origin', remote], s.project);
    git(['fetch', '--quiet', 'origin'], s.project);
    git(['branch', '--quiet', '--set-upstream-to=origin/main', 'main'], s.project);
    commitFile(s.record.worktreeRoot, 'b.txt', 'one\n', 'first');
    commitFile(s.record.worktreeRoot, 'c.txt', 'two\n', 'second');
    git(['push', '--quiet', 'origin', s.record.branch], s.record.worktreeRoot);
    const server = folder('server-squash-clone');
    git(['clone', '--quiet', remote, server], server);
    git(['config', 'user.email', 'server@damocles.invalid'], server);
    git(['config', 'user.name', 'Server'], server);
    commitFile(server, 'd.txt', 'other\n', 'other pull request');
    git(['merge', '--quiet', '--squash', `origin/${s.record.branch}`], server);
    git(['commit', '--quiet', '-m', 'Squashed pull request'], server);
    git(['push', '--quiet', 'origin', 'main'], server);
    git(['fetch', '--quiet', 'origin'], s.project);
    expect(await mergeFacts(s.record, s.run)).toMatchObject({ upstreamBranch: 'main', ahead: true, contained: false });
    expect(await squashMerged(s.record, s.run, new Map())).toBe('squash');
  });
});
