import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeSettings, FakeTrust, folder, git, GIT_PATH, HAS_GIT, MapMemento, makeRepo, useGitSandbox, waitFor, watchers } from '../../../core/scm/__tests__/git-harness';
import { parseGitVersion } from '../../../core/scm/git-version';
import { SCM_SETTING_KEYS } from '../../../core/scm/settings-keys';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { createCoreEndpoint, createLoopback, createMainEndpoint } from '../../core-protocol';
import type { CorePlatform } from '../platform';
import { startCoreScm, type CoreScm } from '../scm';
import { createFinishHolds, startCoreWorktrees, type CoreWorktrees } from '../worktrees';

useGitSandbox();

const running: Array<CoreScm | CoreWorktrees> = [];
afterEach(() => {
  for (const started of running.splice(0).reverse()) started.dispose();
});

// A project folder below the top level of a repository, which source control finds only as a parent (D9).
function monorepo(name: string): { readonly root: string; readonly project: string } {
  const root = makeRepo(folder(name));
  const project = path.join(root, 'packages', 'app');
  fs.mkdirSync(project, { recursive: true });
  return { root, project };
}

function start(project: string, parentSetting: 'prompt' | 'never', notice: Promise<number | undefined>) {
  const { main, core } = createLoopback();
  const mainEndpoint = createMainEndpoint(main, () => undefined, () => undefined);
  const trust = new FakeTrust();
  trust.trusted.add(path.resolve(project).toLowerCase());
  const settings = new FakeSettings();
  settings.values.set(SCM_SETTING_KEYS.openRepositoryInParentFolders, parentSetting);
  const notices: string[] = [];
  const platform = {
    endpoint: createCoreEndpoint(core, () => undefined),
    init: { git: { available: true, path: GIT_PATH, version: parseGitVersion(git(['--version'], project)) }, paths: { unpackedRoot: '/app', askpass: { askpass: '/a', sshAskpass: '/s', node: '/n', main: '/m' } } },
    localization: { t: (message: string) => message },
    trust,
    fileWatchers: watchers,
    settings,
    state: { global: new MapMemento() },
    notifications: {
      info: (message: string) => {
        notices.push(message);
        return notice;
      },
    },
    secrets: { get: async () => undefined },
  } as unknown as CorePlatform;
  const scm = startCoreScm(platform, { appendLine: () => undefined, show: () => undefined, dispose: () => undefined }, () => undefined);
  running.push(scm);
  const worktrees = startCoreWorktrees(platform, scm, createFinishHolds(), () => undefined);
  running.push(worktrees);
  // what the worktree services answer for the project each time they say it may have changed
  const answers: Array<string | undefined> = [];
  worktrees.services.onDidChangeProjectRepository((changed) => {
    if (folderKey(changed) === folderKey(project)) answers.push(worktrees.services.projectRepository(project));
  });
  const listed = mainEndpoint.request('scm.call', { method: 'setProjects', args: [[{ key: folderKey(project), path: project }]] });
  // the New menu's worktree options for the project
  const options = (): Promise<unknown> => mainEndpoint.request('worktrees.call', { method: 'options', args: [project] });
  const unlist = (): Promise<unknown> => mainEndpoint.request('scm.call', { method: 'setProjects', args: [[]] });
  return { scm, services: worktrees.services, notices, answers, listed, options, unlist };
}

// Long enough for any top-level lookup git might run from the project folder to answer.
const gitAnswered = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1500));

describe.runIf(HAS_GIT)('the repository worktree chats use for a project inside a parent repository (D9)', { timeout: 60_000 }, () => {
  it('is none after the user answered Never, since source control opened no repository', async () => {
    const { project } = monorepo('never');
    const h = start(project, 'never', Promise.resolve(undefined));
    await h.listed;
    await waitFor(() => h.scm.service.view(folderKey(project))?.state === 'noRepository', 'discovery settled');
    expect(h.services.projectRepository(project)).toBeUndefined();
    await gitAnswered();
    expect(h.services.projectRepository(project)).toBeUndefined();
    expect(h.answers.filter((answer) => answer !== undefined)).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(await h.options()).toEqual({ available: false, reason: 'notGit' });
  });

  it('is none while the parent question is unanswered, and the parent once the user answers Yes, told by the change event', async () => {
    const { root, project } = monorepo('prompt');
    let answer: (choice: number | undefined) => void = () => undefined;
    const h = start(project, 'prompt', new Promise((resolve) => { answer = resolve; }));
    await h.listed;
    await waitFor(() => h.notices.length > 0, 'the parent notice');
    expect(h.services.projectRepository(project)).toBeUndefined();
    await gitAnswered();
    expect(h.services.projectRepository(project)).toBeUndefined();
    expect(h.answers.filter((answered) => answered !== undefined)).toEqual([]);
    expect(await h.options()).toEqual({ available: false, reason: 'notGit' });

    answer(0);
    await waitFor(() => h.answers.includes(root), 'the change event once source control opened the parent');
    expect(h.services.projectRepository(project)).toBe(root);
    expect(await h.options()).toMatchObject({ available: true, currentBranch: 'main' });
  });

  it('is the project\'s own repository once discovery settles, the New menu\'s options asked meanwhile waiting for it', async () => {
    const project = makeRepo(folder('own'));
    const h = start(project, 'never', Promise.resolve(undefined));
    const asked = h.options();
    await h.listed;
    expect(await asked).toMatchObject({ available: true, currentBranch: 'main' });
    await waitFor(() => h.answers.includes(project), 'the change event once source control opened the repository');
    expect(h.services.projectRepository(project)).toBe(project);
  });

  it('ends the New menu\'s wait when the project leaves the list before its discovery settled, and when source control is disposed', async () => {
    const project = makeRepo(folder('removed'));
    const h = start(project, 'never', Promise.resolve(undefined));
    const asked = h.options();
    await h.listed;
    expect(h.scm.service.view(folderKey(project))?.state).toBe('loading');
    await h.unlist();
    expect(await asked).toEqual({ available: false, reason: 'notGit' });

    const other = makeRepo(folder('disposed'));
    const second = start(other, 'never', Promise.resolve(undefined));
    await second.listed;
    expect(second.scm.service.view(folderKey(other))?.state).toBe('loading');
    const waiting = second.scm.discoveredProjectRepository(other);
    second.scm.dispose();
    expect(await waiting).toBeUndefined();
  });
});
