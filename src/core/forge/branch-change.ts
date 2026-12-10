// The merged pull or merge request of a branch: GitHub's pulls by head, GitLab's merged merge requests by source branch, on
// the repository history details resolve (index.ts ciResolve, 'upstream' first). A change counts only when its head is the
// branch's tip and its base the given branch, so a commit added after the merge or a change into another branch says nothing.
import type { ContainingChange } from '../../shared/forge/history';
import { FULL_SHA } from '../../shared/forge/links';
import type { CiRepo, CiResolution } from './ci-watch';
import { field, numberField, stringField } from './http';
import { repoOnServer } from './remote-url';
import { checkedRepoPath, type RepoContext } from './tools/api';
import { ForgeHttpError } from './types';

export type BranchChange = ContainingChange;

/** No account serves the repository (none on its server, a binding to Git's own credentials, none that can read it). */
export const NO_ACCOUNT = 'noAccount';

export type BranchChangeResult = BranchChange | typeof NO_ACCOUNT | null;

export interface BranchChangeQuery {
  readonly branch: string;
  // the branch the change must have merged into, on the server
  readonly base: string;
  readonly branchSha: string;
}

export interface BranchChangeDeps {
  readonly resolve: (repo: CiRepo, signal: AbortSignal) => Promise<CiResolution>;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const changeNumber = (value: number | undefined): number | undefined => (value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined);
const errorName = (err: unknown): string => (err instanceof ForgeHttpError ? `${err.name} ${err.kind}` : err instanceof Error ? err.name : typeof err);

async function mergedPull(ctx: RepoContext, owner: string, query: BranchChangeQuery): Promise<number | undefined> {
  const params = new URLSearchParams({ head: `${owner}:${query.branch}`, state: 'all', per_page: '100' });
  const response = await ctx.http.request({
    server: ctx.server,
    url: `/repos/${ctx.repoPath}/pulls?${params.toString()}`,
    template: '/repos/{owner}/{repo}/pulls',
    credential: { bearer: ctx.token },
    signal: ctx.signal,
  });
  for (const pull of list(response.body)) {
    const head = field(pull, 'head');
    if (stringField(pull, 'merged_at') === undefined || stringField(head, 'ref') !== query.branch || stringField(head, 'sha') !== query.branchSha) continue;
    if (stringField(field(pull, 'base'), 'ref') !== query.base) continue;
    const number = changeNumber(numberField(pull, 'number'));
    if (number !== undefined) return number;
  }
  return undefined;
}

async function mergedMergeRequest(ctx: RepoContext, query: BranchChangeQuery): Promise<number | undefined> {
  const params = new URLSearchParams({ source_branch: query.branch, state: 'merged', per_page: '100' });
  const response = await ctx.http.request({
    server: ctx.server,
    url: `/projects/${encodeURIComponent(ctx.repoPath)}/merge_requests?${params.toString()}`,
    template: '/projects/{path}/merge_requests',
    credential: { bearer: ctx.token },
    signal: ctx.signal,
  });
  for (const request of list(response.body)) {
    if (stringField(request, 'state') !== 'merged' || stringField(request, 'source_branch') !== query.branch || stringField(request, 'sha') !== query.branchSha) continue;
    if (stringField(request, 'target_branch') !== query.base) continue;
    const iid = changeNumber(numberField(request, 'iid'));
    if (iid !== undefined) return iid;
  }
  return undefined;
}

/**
 * The merged change whose head is branchSha and whose base is base; null for none, NO_ACCOUNT when no account serves the
 * repository. Rejects when the server or the account could not answer, which says nothing about the branch.
 */
export async function branchChange(deps: BranchChangeDeps, repo: CiRepo, query: BranchChangeQuery, signal: AbortSignal): Promise<BranchChangeResult> {
  if (!FULL_SHA.test(query.branchSha)) return null;
  const resolution = await deps.resolve(repo, signal);
  if (resolution.kind === 'error') throw new Error(`the merged change of a branch of ${repo.project}: the account did not resolve`);
  if (resolution.kind !== 'target') return NO_ACCOUNT;
  const { target } = resolution;
  const { server } = target;
  // a fork's pull request names its head by the fork's owner, which the push remote on the same server holds
  const pushed = repoOnServer(repo, [server], 'tracking');
  const pushedPath = pushed !== undefined ? checkedRepoPath(server.kind, pushed.repoPath) : undefined;
  const owner = (pushedPath ?? target.repoPath).split('/')[0]!;
  try {
    const number = await target.run((ctx) => (server.kind === 'github' ? mergedPull(ctx, owner, query) : mergedMergeRequest(ctx, query)), signal);
    return number !== undefined ? { kind: server.kind === 'github' ? 'pullRequest' : 'mergeRequest', number, serverName: target.serverName } : null;
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error(`the merged change of a branch on ${server.id} failed: ${errorName(err)}`);
  }
}
