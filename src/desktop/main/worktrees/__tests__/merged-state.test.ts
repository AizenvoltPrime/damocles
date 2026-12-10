import { describe, expect, it } from 'vitest';
import type { CiRepo } from '../../../../core/forge/ci-watch';
import type { WorktreeMergeFacts } from '../../../../core/worktrees/merged';
import type { ChatWorktreeRecord } from '../../../../core/worktrees/registry';
import type { RemoteEndpoint } from '../../../../shared/forge/bindings';
import type { WorktreeRepository } from '../../../core-protocol';
import { MergedState, type BranchChangeAnswer, type MergedStateDeps } from '../merged-state';

const record: ChatWorktreeRecord = { id: 'w1', kind: 'chat', projectPath: '/p', repositoryRoot: '/p', worktreeRoot: '/w/w1', workingFolder: '/w/w1', branch: 'damocles/fix', index: 1, baseCommit: 'a'.repeat(40), createdAt: 1 };
// a project folder two levels below its repository's top level, so no repository has its root there
const inSubfolder: ChatWorktreeRecord = { ...record, projectPath: '/r/packages/app', repositoryRoot: '/r', workingFolder: '/w/w1/packages/app' };
const facts = (over: Partial<WorktreeMergeFacts> = {}): WorktreeMergeFacts => ({ worktreeId: 'w1', branchSha: 'b'.repeat(40), ahead: true, target: 'main', targetSha: 'c'.repeat(40), upstreamSha: 'd'.repeat(40), upstreamBranch: 'trunk', contained: false, ...over });
// the facts of a project folder branch with no upstream
const noUpstream = (over: Partial<WorktreeMergeFacts> = {}): WorktreeMergeFacts => {
  const { upstreamSha: _sha, upstreamBranch: _branch, ...rest } = facts(over);
  return rest;
};
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const origin: RemoteEndpoint = { remote: 'origin', fetch: { protocol: 'https', host: 'github.com', path: 'acme/app.git', aliasResolved: false } };
const read: WorktreeRepository = { kind: 'repository', repository: { projectPath: '/p', project: 'app', endpoints: [origin], pushRemote: 'fork', branch: 'damocles/fix' } };

interface SetUp {
  // whether any Git hosting account exists; undefined until the forge mirror arrived
  accounts?: () => boolean | undefined;
  answer?: () => Promise<BranchChangeAnswer>;
  repository?: () => Promise<WorktreeRepository>;
  squash?: () => Promise<'squash' | 'rebase' | null>;
  // false also while a remote host has no client
  servesMergeCalls?: () => boolean;
  record?: ChatWorktreeRecord;
}

function setUp(over: SetUp = {}) {
  const held = over.record ?? record;
  const asked: Array<{ readonly branch: string; readonly base: string; readonly branchSha: string }> = [];
  const repos: CiRepo[] = [];
  const reads: string[] = [];
  const squashed: string[] = [];
  const changed: string[] = [];
  const logged: string[] = [];
  const deps: MergedStateDeps = {
    authority: 'ssh+h1',
    record: (id) => (id === held.id ? held : undefined),
    projectKey: (of) => `key:${of.projectPath}`,
    accounts: over.accounts ?? (() => over.answer !== undefined),
    repository: async (id) => {
      reads.push(id);
      return (over.repository ?? (async () => read))();
    },
    branchChange: async (repo, request) => {
      repos.push(repo);
      asked.push(request);
      return (over.answer ?? (async () => ({ kind: 'noAccount' as const })))();
    },
    servesMergeCalls: over.servesMergeCalls ?? (() => true),
    squashMerged: async (id) => {
      squashed.push(id);
      return (over.squash ?? (async () => null))();
    },
    changed: (changedRecord) => changed.push(changedRecord.id),
    log: (line) => logged.push(line),
  };
  return { state: new MergedState(deps), asked, repos, reads, squashed, changed, logged };
}

describe('MergedState', () => {
  it('reads a branch the target contains as merged at once, asking neither the server nor the squash check', async () => {
    const h = setUp();
    h.state.setFacts([facts({ contained: true })]);
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'merge' });
    expect(h.asked).toEqual([]);
    expect(h.squashed).toEqual([]);
    expect(h.changed).toEqual(['w1']);
  });

  it('never reads a branch with no commits of its own as merged, whatever else holds', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: { kind: 'pullRequest', number: 3, serverName: 'github.com' } }), squash: async () => 'squash' });
    h.state.setFacts([facts({ ahead: false, contained: true })]);
    await flush();
    expect(h.state.merged('w1')).toBeUndefined();
    expect(h.asked).toEqual([]);
    expect(h.squashed).toEqual([]);
    expect(h.changed).toEqual([]);
  });

  it('asks the server with an account for a change into the upstream\'s branch, and never runs the squash check then', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: { kind: 'mergeRequest', number: 12, serverName: 'gitlab.com' } }), squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.asked).toEqual([{ branch: 'damocles/fix', base: 'trunk', branchSha: 'b'.repeat(40) }]);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'mergeRequest', number: 12 } });
    expect(h.squashed).toEqual([]);
    expect(h.changed).toEqual(['w1']);
  });

  it('asks the server about the repository the worktree belongs to as its core reads it, under the project\'s key on this authority', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: null }) });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.reads).toEqual(['w1']);
    expect(h.repos).toEqual([{ projectKey: 'key:/p', authorityKey: 'ssh+h1', project: 'app', endpoints: [origin], pushRemote: 'fork', branch: 'damocles/fix' }]);
  });

  it('asks the server about a project in a subfolder of its repository, which no repository has its root at', async () => {
    const h = setUp({ record: inSubfolder, answer: async () => ({ kind: 'change', change: { kind: 'pullRequest', number: 4, serverName: 'github.com' } }), squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.repos.map((repo) => [repo.projectKey, repo.endpoints])).toEqual([['key:/r/packages/app', [origin]]]);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 4 } });
    expect(h.squashed).toEqual([]);
  });

  it('runs the squash check of a project in a subfolder without an account, reading no repository for the server', async () => {
    const h = setUp({ record: inSubfolder, squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.reads).toEqual([]);
    expect(h.asked).toEqual([]);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
  });

  it('runs the squash check when no account serves the repository the worktree belongs to', async () => {
    const h = setUp({ accounts: () => true, answer: async () => ({ kind: 'noAccount' }), squash: async () => 'rebase' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.asked).toHaveLength(1);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'rebase' });
  });

  it('runs the squash check when its core cannot read the repository for the server, and reads it again while its projects still load', async () => {
    const answer: { read: WorktreeRepository } = { read: { kind: 'pending' } };
    const h = setUp({ accounts: () => true, repository: async () => answer.read, answer: async () => ({ kind: 'change', change: null }), squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.reads).toEqual(['w1']);
    answer.read = { kind: 'none' };
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
    await flush();
    expect(h.reads).toEqual(['w1', 'w1']);
    h.state.merged('w1');
    await flush();
    expect(h.reads).toEqual(['w1', 'w1']);
    expect(h.asked).toEqual([]);
    expect(h.squashed).toEqual(['w1']);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
    expect(h.changed).toEqual(['w1']);
  });

  it('names the target itself as the change\'s base when it has no upstream', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: null }) });
    h.state.setFacts([noUpstream()]);
    await flush();
    expect(h.asked.map((request) => request.base)).toEqual(['main']);
  });

  // GitLab's rebase merge method merges a rebased head, which no merge request names as the branch's tip
  it('runs the squash check when the server has no merged change, so a squash or rebase on the server still shows', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: null }), squash: async () => 'rebase' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.asked).toHaveLength(1);
    expect(h.squashed).toEqual(['w1']);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'rebase' });
  });

  it('reads a branch as not merged only once the server and the squash check both answered no, and keeps that', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: null }), squash: async () => null });
    h.state.setFacts([facts()]);
    await flush();
    h.state.recheck();
    h.state.merged('w1');
    await flush();
    expect(h.state.merged('w1')).toBeUndefined();
    expect(h.asked).toHaveLength(1);
    expect(h.squashed).toEqual(['w1']);
    expect(h.changed).toEqual([]);
  });

  it('shows a squash merge while the server cannot answer, and the pull request once it does', async () => {
    const server: { down: boolean } = { down: true };
    const h = setUp({ answer: async () => (server.down ? Promise.reject(new Error('server down')) : { kind: 'change', change: { kind: 'pullRequest', number: 21, serverName: 'github.com' } }), squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
    await flush();
    expect(h.asked).toHaveLength(2);
    // the squash check reads git once per branch, target and upstream sha
    expect(h.squashed).toEqual(['w1']);
    server.down = false;
    h.state.recheck();
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 21 } });
    h.state.recheck();
    await flush();
    expect(h.asked).toHaveLength(3);
    expect(h.changed).toEqual(['w1', 'w1']);
  });

  it('never reads a branch as not merged while the server cannot answer, and asks again at the next trigger', async () => {
    const h = setUp({ answer: async () => Promise.reject(new Error('server down')), squash: async () => null });
    h.state.setFacts([facts()]);
    await flush();
    h.state.recheck();
    await flush();
    expect(h.asked).toHaveLength(2);
    expect(h.squashed).toEqual(['w1']);
    expect(h.state.merged('w1')).toBeUndefined();
  });

  it('shows the pull request of a branch the target contains, and the merge while the server cannot answer', async () => {
    const pr = setUp({ answer: async () => ({ kind: 'change', change: { kind: 'pullRequest', number: 30, serverName: 'github.com' } }), squash: async () => 'squash' });
    pr.state.setFacts([facts({ contained: true })]);
    expect(pr.state.merged('w1')).toEqual({ into: 'main', via: 'merge' });
    await flush();
    expect(pr.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 30 } });
    expect(pr.squashed).toEqual([]);
    const down = setUp({ answer: async () => Promise.reject(new Error('server down')) });
    down.state.setFacts([facts({ contained: true })]);
    await flush();
    expect(down.state.merged('w1')).toEqual({ into: 'main', via: 'merge' });
    expect(down.squashed).toEqual([]);
  });

  it('runs the squash check without an account, telling a squash from a rebase merge', async () => {
    for (const via of ['squash', 'rebase'] as const) {
      const h = setUp({ squash: async () => via });
      h.state.setFacts([facts()]);
      await flush();
      expect(h.squashed).toEqual(['w1']);
      expect(h.state.merged('w1')).toEqual({ into: 'main', via });
    }
  });

  it('asks once per branch, target and upstream sha, and again only after the upstream sha moved', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: null }) });
    h.state.setFacts([facts()]);
    await flush();
    h.state.setFacts([facts()]);
    h.state.merged('w1');
    h.state.merged('w1');
    await flush();
    expect(h.asked).toHaveLength(1);
    h.state.setFacts([facts({ upstreamSha: 'e'.repeat(40) })]);
    await flush();
    expect(h.asked).toHaveLength(2);
  });

  it('drops a result once the branch moves, so a commit after the merge is not merged until asked again', async () => {
    let answer: BranchChangeAnswer = { kind: 'change', change: { kind: 'pullRequest', number: 7, serverName: 'github.com' } };
    const h = setUp({ answer: async () => answer });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.merged('w1')?.via).toBe('pullRequest');
    answer = { kind: 'change', change: null };
    h.state.setFacts([facts({ branchSha: 'f'.repeat(40) })]);
    expect(h.state.merged('w1')).toBeUndefined();
    await flush();
    expect(h.state.merged('w1')).toBeUndefined();
    expect(h.changed).toEqual(['w1', 'w1']);
  });

  it('asks nothing of a remote core that does not serve the merge calls, and logs nothing', async () => {
    for (const accounts of [false, true]) {
      const h = setUp({ accounts: () => accounts, servesMergeCalls: () => false, squash: async () => 'squash' });
      h.state.setFacts([facts()]);
      await flush();
      expect(h.reads).toEqual([]);
      expect(h.squashed).toEqual([]);
      expect(h.state.merged('w1')).toBeUndefined();
      expect(h.logged).toEqual([]);
    }
  });

  it('never keeps a failed server check as an answer: logs it once for its facts and asks again at the next trigger', async () => {
    const server: { down: boolean } = { down: true };
    const h = setUp({ answer: async () => (server.down ? Promise.reject(new Error('server down')) : { kind: 'change', change: { kind: 'pullRequest', number: 9, serverName: 'github.com' } }) });
    h.state.setFacts([facts()]);
    await flush();
    h.state.setFacts([facts()]);
    await flush();
    expect(h.asked).toHaveLength(2);
    expect(h.logged).toEqual(['[worktrees] merged check of damocles/fix failed: server down']);
    expect(h.changed).toEqual([]);
    server.down = false;
    expect(h.state.merged('w1')).toBeUndefined();
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 9 } });
    expect(h.changed).toEqual(['w1']);
  });

  it('never keeps a failed repository read or squash check as an answer', async () => {
    const reads: Array<() => Promise<WorktreeRepository>> = [async () => Promise.reject(new Error('host gone')), async () => read];
    const h = setUp({ accounts: () => true, repository: () => reads.shift()!(), answer: async () => ({ kind: 'change', change: { kind: 'pullRequest', number: 2, serverName: 'github.com' } }) });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.merged('w1')).toBeUndefined();
    await flush();
    expect(h.state.merged('w1')?.via).toBe('pullRequest');

    const squashes: Array<() => Promise<'squash' | 'rebase' | null>> = [async () => Promise.reject(new Error('git failed')), async () => 'squash'];
    const s = setUp({ squash: () => squashes.shift()!() });
    s.state.setFacts([facts()]);
    await flush();
    s.state.recheck();
    await flush();
    expect(s.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
  });

  it('asks a remote host again once it reconnects, after it had no client, and reads its merge then', async () => {
    const host: { connected: boolean } = { connected: false };
    const h = setUp({ servesMergeCalls: () => host.connected, squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.merged('w1')).toBeUndefined();
    host.connected = true;
    // the reconnected core publishes its facts again
    h.state.setFacts([facts()]);
    await flush();
    expect(h.squashed).toEqual(['w1']);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
    expect(h.changed).toEqual(['w1']);
  });

  it('asks again once a check that could not answer ends, when a trigger came while it ran', async () => {
    const pending: Array<(answer: BranchChangeAnswer | Error) => void> = [];
    const h = setUp({ answer: () => new Promise((resolve, reject) => pending.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer)))) });
    h.state.setFacts([facts()]);
    await flush();
    h.state.recheck();
    pending.shift()!(new Error('offline'));
    await flush();
    expect(h.asked).toHaveLength(2);
    pending.shift()!({ kind: 'change', change: { kind: 'pullRequest', number: 5, serverName: 'github.com' } });
    await flush();
    expect(h.state.merged('w1')?.via).toBe('pullRequest');
  });

  it('keeps definitive answers, merged or not, for their facts', async () => {
    const merged = setUp({ answer: async () => ({ kind: 'change', change: { kind: 'pullRequest', number: 6, serverName: 'github.com' } }) });
    merged.state.setFacts([facts()]);
    await flush();
    merged.state.setFacts([facts()]);
    merged.state.recheck();
    merged.state.merged('w1');
    await flush();
    expect(merged.asked).toHaveLength(1);
    const notSquashed = setUp({ squash: async () => null });
    notSquashed.state.setFacts([facts()]);
    await flush();
    notSquashed.state.recheck();
    notSquashed.state.merged('w1');
    await flush();
    expect(notSquashed.squashed).toEqual(['w1']);
  });

  it('keeps showing the last answer for the same tip and base while a check after a fetch cannot answer', async () => {
    const server: { down: boolean } = { down: false };
    const h = setUp({ answer: async () => (server.down ? Promise.reject(new Error('server down')) : { kind: 'change', change: { kind: 'pullRequest', number: 8, serverName: 'github.com' } }) });
    h.state.setFacts([facts()]);
    await flush();
    server.down = true;
    h.state.setFacts([facts({ upstreamSha: 'e'.repeat(40), targetSha: 'f'.repeat(40) })]);
    await flush();
    expect(h.asked).toHaveLength(2);
    expect(h.state.merged('w1')?.via).toBe('pullRequest');
    expect(h.changed).toEqual(['w1']);
  });

  it('asks again on the next read when main could not tell whether a Git hosting account exists, showing what the squash check proved meanwhile', async () => {
    const server: { accounts?: boolean } = {};
    const h = setUp({ accounts: () => server.accounts, squash: async () => 'rebase' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'rebase' });
    await flush();
    server.accounts = false;
    h.state.merged('w1');
    await flush();
    h.state.merged('w1');
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'rebase' });
    expect(h.squashed).toEqual(['w1']);
    expect(h.changed).toEqual(['w1']);
  });

  it('never reads a branch as not merged before main can tell whether a Git hosting account exists', async () => {
    const server: { accounts?: boolean } = {};
    const h = setUp({ accounts: () => server.accounts, answer: async () => ({ kind: 'change', change: { kind: 'pullRequest', number: 4, serverName: 'github.com' } }), squash: async () => null });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.merged('w1')).toBeUndefined();
    server.accounts = true;
    await flush();
    h.state.recheck();
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 4 } });
  });

  it('asks the server again when the project folder is on another branch at the same sha', async () => {
    const h = setUp({ answer: async () => ({ kind: 'change', change: null }) });
    h.state.setFacts([noUpstream()]);
    await flush();
    h.state.setFacts([noUpstream({ target: 'release' })]);
    await flush();
    expect(h.asked.map((request) => request.base)).toEqual(['main', 'release']);
  });

  it('answers Delete worktree only for the tip its facts were read at', async () => {
    const h = setUp({ squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    expect(h.state.mergedAt('w1', 'b'.repeat(40))).toEqual({ into: 'main', via: 'squash' });
    expect(h.state.mergedAt('w1', 'f'.repeat(40))).toBeUndefined();
  });

  it('asks again for every result it could not judge once the Git hosting accounts arrive', async () => {
    const server: { accounts?: boolean } = {};
    const h = setUp({ accounts: () => server.accounts, squash: async () => 'squash' });
    h.state.setFacts([facts()]);
    await flush();
    server.accounts = false;
    h.state.recheck();
    await flush();
    expect(h.changed).toEqual(['w1']);
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
  });

  it('keeps the answer for the newer facts when a slow check for older facts ends after it', async () => {
    const pending: Array<(answer: BranchChangeAnswer) => void> = [];
    const h = setUp({ answer: () => new Promise((resolve) => pending.push(resolve)) });
    h.state.setFacts([facts()]);
    await flush();
    h.state.setFacts([facts({ upstreamSha: 'e'.repeat(40) })]);
    await flush();
    pending[1]!({ kind: 'change', change: { kind: 'pullRequest', number: 2, serverName: 'github.com' } });
    await flush();
    expect(h.state.merged('w1')?.change?.number).toBe(2);
    pending[0]!({ kind: 'change', change: { kind: 'pullRequest', number: 1, serverName: 'github.com' } });
    await flush();
    expect(h.state.merged('w1')?.change?.number).toBe(2);
    expect(h.asked).toHaveLength(2);
  });

  it('drops a check for other facts once the facts it settled come back, as when a branch is reset', async () => {
    const pending: Array<(answer: BranchChangeAnswer) => void> = [];
    const h = setUp({ answer: () => new Promise((resolve) => pending.push(resolve)) });
    h.state.setFacts([facts()]);
    await flush();
    pending[0]!({ kind: 'change', change: { kind: 'pullRequest', number: 1, serverName: 'github.com' } });
    await flush();
    h.state.setFacts([facts({ upstreamSha: 'e'.repeat(40) })]);
    await flush();
    h.state.setFacts([facts()]);
    pending[1]!({ kind: 'change', change: null });
    await flush();
    expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 1 } });
    expect(h.asked).toHaveLength(2);
  });

  it('takes no daemon answer outside the merge calls\' shapes as an answer, and logs it', async () => {
    const squash = setUp({ squash: async () => 'merged' as unknown as 'squash' });
    squash.state.setFacts([facts()]);
    await flush();
    expect(squash.state.merged('w1')).toBeUndefined();
    expect(squash.logged).toHaveLength(1);
    const reads: WorktreeRepository[] = [
      { kind: 'repository', repository: { projectPath: '/p', project: 7, endpoints: 'origin' } } as unknown as WorktreeRepository,
      { kind: 'shared' } as unknown as WorktreeRepository,
    ];
    for (const malformed of reads) {
      const h = setUp({ accounts: () => true, repository: async () => malformed, answer: async () => ({ kind: 'change', change: null }), squash: async () => 'squash' });
      h.state.setFacts([facts()]);
      await flush();
      expect(h.repos).toEqual([]);
      expect(h.logged).toHaveLength(1);
      // the squash check still proves the merge
      expect(h.state.merged('w1')).toEqual({ into: 'main', via: 'squash' });
    }
  });

  it('tells the group only when its merged state changed, and when its facts left', async () => {
    const h = setUp();
    h.state.setFacts([facts({ contained: true })]);
    h.state.setFacts([facts({ contained: true, targetSha: 'e'.repeat(40) })]);
    expect(h.changed).toEqual(['w1']);
    h.state.setFacts([]);
    expect(h.changed).toEqual(['w1', 'w1']);
    expect(h.state.merged('w1')).toBeUndefined();
  });
});
