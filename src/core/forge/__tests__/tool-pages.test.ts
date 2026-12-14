import { describe, expect, it } from 'vitest';
import { toolPageUrl } from '../tools/pages';

// A card row's page: built from the server's web URL, the checked repository path and a numeric id, never a server's URL.

const gitlab = { kind: 'gitlab', webUrl: 'https://gitlab.example.com/prefix' } as const;
const github = { kind: 'github', webUrl: 'https://github.com' } as const;

describe('toolPageUrl', () => {
  it('builds merge request and issue pages on GitLab and GitHub', () => {
    expect(toolPageUrl(gitlab, 'grp/sub/proj', 'mergeRequest', 45)).toBe('https://gitlab.example.com/prefix/grp/sub/proj/-/merge_requests/45');
    expect(toolPageUrl(gitlab, 'grp/proj', 'issue', 12)).toBe('https://gitlab.example.com/prefix/grp/proj/-/issues/12');
    expect(toolPageUrl(github, 'owner/repo', 'mergeRequest', 45)).toBe('https://github.com/owner/repo/pull/45');
    expect(toolPageUrl(github, 'owner/repo', 'issue', 12)).toBe('https://github.com/owner/repo/issues/12');
  });

  it('builds pipeline and job pages on GitLab and GitHub, a GitHub job under its run when the row names it', () => {
    expect(toolPageUrl(gitlab, 'grp/sub/proj', 'pipeline', 4312)).toBe('https://gitlab.example.com/prefix/grp/sub/proj/-/pipelines/4312');
    expect(toolPageUrl(gitlab, 'grp/proj', 'job', 9102)).toBe('https://gitlab.example.com/prefix/grp/proj/-/jobs/9102');
    expect(toolPageUrl(gitlab, 'grp/proj', 'job', 9102, 4312)).toBe('https://gitlab.example.com/prefix/grp/proj/-/jobs/9102');
    expect(toolPageUrl(github, 'owner/repo', 'pipeline', 64312)).toBe('https://github.com/owner/repo/actions/runs/64312');
    expect(toolPageUrl(github, 'owner/repo', 'job', 9402, 64312)).toBe('https://github.com/owner/repo/actions/runs/64312/job/9402');
    expect(toolPageUrl(github, 'owner/repo', 'job', 9402)).toBe('https://github.com/owner/repo/actions');
  });

  it('refuses a pipeline id on any page but a job, and a pipeline or job id that is no safe positive integer', () => {
    for (const id of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(toolPageUrl(gitlab, 'grp/proj', 'pipeline', id), String(id)).toBeUndefined();
      expect(toolPageUrl(github, 'owner/repo', 'job', id, 64312), String(id)).toBeUndefined();
      expect(toolPageUrl(github, 'owner/repo', 'job', 9402, id), String(id)).toBeUndefined();
    }
    expect(toolPageUrl(github, 'owner/repo', 'pipeline', 64312, 64312)).toBeUndefined();
    expect(toolPageUrl(gitlab, 'grp/proj', 'issue', 12, 4312)).toBeUndefined();
    expect(toolPageUrl(gitlab, 'grp/../proj', 'job', 9102)).toBeUndefined();
  });

  it('refuses a path checkedRepoPath refuses and an id that is no safe positive integer', () => {
    for (const path of ['..', 'grp/..', 'grp/./proj', 'grp//proj', 'grp/pro%2fj', 'grp/proj?x=1', 'https://evil.example/grp/proj', 'grp/proj#x', 'proj']) {
      expect(toolPageUrl(gitlab, path, 'issue', 1), path).toBeUndefined();
    }
    expect(toolPageUrl(github, 'grp/sub/proj', 'issue', 1)).toBeUndefined();
    for (const id of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(toolPageUrl(github, 'owner/repo', 'mergeRequest', id), String(id)).toBeUndefined();
    }
  });
});
