import { isPositiveSafeInteger, type ForgePageTarget } from '../../../shared/forge/tool-details';
import { githubCi } from '../ci-github';
import { gitlabCi } from '../ci-gitlab';
import type { ForgeServer } from '../types';
import { checkedRepoPath } from './api';

/**
 * A card row's page on the server, built from the server's web URL, the checked repository path and the ids alone (a pipeline
 * or job page by the CI adapters' webUrl, pipelineId being a GitHub job's run); undefined when checkedRepoPath refuses the
 * path or an id is no safe positive integer.
 */
export function toolPageUrl(server: Pick<ForgeServer, 'kind' | 'webUrl'>, repoPath: string, page: ForgePageTarget['page'], id: number, pipelineId?: number): string | undefined {
  const path = checkedRepoPath(server.kind, repoPath);
  if (path === undefined || !isPositiveSafeInteger(id) || (pipelineId !== undefined && (page !== 'job' || !isPositiveSafeInteger(pipelineId)))) return undefined;
  const ci = server.kind === 'gitlab' ? gitlabCi : githubCi;
  if (page === 'pipeline') return ci.webUrl(server, path, { pipelineId: id });
  if (page === 'job') return ci.webUrl(server, path, { jobId: id, ...(pipelineId !== undefined ? { pipelineIdOfJob: pipelineId } : {}) });
  if (server.kind === 'gitlab') return `${server.webUrl}/${path}/-/${page === 'mergeRequest' ? 'merge_requests' : 'issues'}/${id}`;
  return `${server.webUrl}/${path}/${page === 'mergeRequest' ? 'pull' : 'issues'}/${id}`;
}
