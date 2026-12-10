import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ForgeService } from '..';
import type { CiRepo } from '../ci-watch';
import { createHarness, type Harness } from './support/harness';

// A branch's merged pull or merge request against the stub: only a merged change whose head is the branch's tip and whose
// base is the given branch counts.

let harness: Harness;
let service: ForgeService;
let githubRepo: CiRepo;
let gitlabRepo: CiRepo;
const signal = new AbortController().signal;
const sha = (n: number): string => n.toString(16).padStart(40, '0');
const branch = 'damocles/fix-the-login';

function repoOn(webUrl: string, path: string): CiRepo {
  const url = new URL(webUrl);
  return { authorityKey: 'local', projectKey: 'c:/src/branch-change', project: 'branch-change', endpoints: [{ remote: 'origin', fetch: { protocol: 'https', host: url.hostname, port: Number(url.port), path, aliasResolved: false } }] };
}

beforeAll(async () => {
  harness = await createHarness();
  service = harness.service();
  await service.load();
  await service.signIn({ serverId: 'gitlab.com', route: 'token', token: 'glpat-stubAlexiosSApi000000008', agentShells: false });
  await service.signIn({ serverId: 'github.com', route: 'token', token: 'ghp_stubAstefanopoulosRepo0000000001', agentShells: false });
  githubRepo = repoOn(harness.stub.github.webUrl, 'astefanopoulos/damocles.git');
  gitlabRepo = repoOn(harness.stub.gitlab.webUrl, 'alexios-s/damocles.git');
}, 60_000);

afterAll(async () => {
  service.dispose();
  await harness.close();
});

afterEach(() => {
  harness.stub.github.history.branchChanges.length = 0;
  harness.stub.gitlab.history.branchChanges.length = 0;
});

describe('the merged change of a branch on GitHub', () => {
  it('answers a merged pull request whose head is the branch tip and whose base is the target', async () => {
    harness.stub.github.history.branchChanges.push({ number: 12, state: 'merged', branch, headSha: sha(1), base: 'main' });
    const asked = harness.stub.github.history.branchChangeRequests;
    expect(await service.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(1) }, signal)).toEqual({ kind: 'pullRequest', number: 12, serverName: 'github.com' });
    expect(harness.stub.github.history.branchChangeRequests).toBe(asked + 1);
  });

  it('answers null once a commit was added after the merge', async () => {
    harness.stub.github.history.branchChanges.push({ number: 12, state: 'merged', branch, headSha: sha(1), base: 'main' });
    expect(await service.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(2) }, signal)).toBeNull();
  });

  it('answers null for a pull request merged into another branch', async () => {
    harness.stub.github.history.branchChanges.push({ number: 13, state: 'merged', branch, headSha: sha(1), base: 'release' });
    expect(await service.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(1) }, signal)).toBeNull();
  });

  it('answers null for an open or closed pull request', async () => {
    harness.stub.github.history.branchChanges.push({ number: 14, state: 'opened', branch, headSha: sha(1), base: 'main' }, { number: 15, state: 'closed', branch, headSha: sha(1), base: 'main' });
    expect(await service.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(1) }, signal)).toBeNull();
  });

  it('answers null for a branch of the same name from another owner', async () => {
    harness.stub.github.history.branchChanges.push({ number: 16, state: 'merged', branch, headSha: sha(1), base: 'main', headOwner: 'someone-else' });
    expect(await service.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(1) }, signal)).toBeNull();
  });

  it('answers noAccount for a repository on no server with an account, and null for a sha that is not one, asking nothing', async () => {
    const asked = harness.stub.github.history.branchChangeRequests;
    expect(await service.branchChange(repoOn('https://code.example.com', 'grp/proj.git'), { branch, base: 'main', branchSha: sha(1) }, signal)).toBe('noAccount');
    expect(await service.branchChange(githubRepo, { branch, base: 'main', branchSha: 'HEAD' }, signal)).toBeNull();
    expect(harness.stub.github.history.branchChangeRequests).toBe(asked);
  });

  it('rejects on a failure, naming the server and the error\'s kind, so no caller reads it as no change', async () => {
    harness.stub.github.history.branchChanges.push({ number: 12, state: 'merged', branch, headSha: sha(1), base: 'main' });
    harness.stub.github.unreachable = true;
    try {
      await expect(service.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(1) }, signal)).rejects.toThrow(/^the merged change of a branch on github\.com failed: /);
    } finally {
      harness.stub.github.unreachable = false;
    }
  });

  it('rejects while the accounts are not loaded', async () => {
    const unloaded = harness.service();
    try {
      await expect(unloaded.branchChange(githubRepo, { branch, base: 'main', branchSha: sha(1) }, signal)).rejects.toThrow('Git hosting accounts are not loaded');
    } finally {
      unloaded.dispose();
    }
  });
});

describe('the merged change of a branch on GitLab', () => {
  it('answers a merged merge request whose head is the branch tip and whose target is the base', async () => {
    harness.stub.gitlab.history.branchChanges.push({ number: 7, state: 'merged', branch, headSha: sha(3), base: 'main' });
    expect(await service.branchChange(gitlabRepo, { branch, base: 'main', branchSha: sha(3) }, signal)).toEqual({ kind: 'mergeRequest', number: 7, serverName: 'gitlab.com' });
  });

  it('answers null for a later commit, another target branch or an open merge request', async () => {
    harness.stub.gitlab.history.branchChanges.push({ number: 7, state: 'merged', branch, headSha: sha(3), base: 'develop' }, { number: 8, state: 'opened', branch, headSha: sha(4), base: 'main' });
    expect(await service.branchChange(gitlabRepo, { branch, base: 'main', branchSha: sha(3) }, signal)).toBeNull();
    expect(await service.branchChange(gitlabRepo, { branch, base: 'develop', branchSha: sha(5) }, signal)).toBeNull();
    expect(await service.branchChange(gitlabRepo, { branch, base: 'main', branchSha: sha(4) }, signal)).toBeNull();
  });
});
