import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitRunner, type GitRunner } from '../../../core/scm/git-runner';
import { folder, git, GIT_PATH, HAS_GIT, makeRepo, useGitSandbox, watchers, write } from '../../../core/scm/__tests__/git-harness';
import { folderKey } from '../../../core/workspace-folders/folder-key';
import { createChatWorktree } from '../../../core/worktrees/create';
import type { WorktreeMergeFacts } from '../../../core/worktrees/merged';
import { WorktreeRegistry, type ChatWorktreeRecord } from '../../../core/worktrees/registry';
import type { Disposable } from '../../../platform/disposable';
import type { FileWatcherFactory } from '../../../platform/file-watcher';
import { createFinishHolds, createMergePublisher, mergeTriggers, worktreeCalls, type MergePublisher } from '../worktrees';

// The worktreeMerge publisher against real git: published whole, once per change, read again only when a ref moved.
useGitSandbox();

const disposables: Array<{ dispose(): void }> = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d.dispose();
});

function runner(): GitRunner {
  const version = git(['version'], process.cwd()).trim().match(/(\d+)\.(\d+)\.(\d+)/)!;
  return createGitRunner({ git: { path: GIT_PATH!, version: { major: +version[1]!, minor: +version[2]!, patch: +version[3]! } }, log: { appendLine: () => undefined }, isTrusted: () => true });
}

// the subcommands it ran, and a subcommand that fails while `failing` names it
interface Watched {
  readonly runner: GitRunner;
  readonly subcommands: string[];
  failing: string | undefined;
}

function watched(inner: GitRunner): Watched {
  const state: Watched = {
    subcommands: [],
    failing: undefined,
    runner: {
      git: inner.git,
      envFor: (call, credentials) => inner.envFor(call, credentials),
      run: (call) => {
        const subcommand = call.args[0] ?? '';
        state.subcommands.push(subcommand);
        return subcommand === state.failing ? Promise.reject(new Error(`${subcommand} failed`)) : inner.run(call);
      },
    } satisfies GitRunner,
  };
  return state;
}

describe.skipIf(!HAS_GIT)('the worktreeMerge publisher', { timeout: 120_000 }, () => {
  it('publishes once per change, reads facts again only when a ref moved, and leaves out a record whose git fails', async () => {
    const project = makeRepo(folder('publisher'));
    const registry = new WorktreeRegistry({ rootDir: folder('publisher-wt'), watcherFactory: watchers, log: () => undefined });
    disposables.push(registry);
    const run = runner();
    const { record } = await createChatWorktree({ git: run, registry, projectPath: project, startRef: 'refs/heads/main', bringChanges: false, slugSource: 'Publisher case', branchPrefix: '' });
    const git2 = watched(run);
    const published: (readonly WorktreeMergeFacts[])[] = [];
    const logs: string[] = [];
    const publisher: MergePublisher = createMergePublisher({ registry, git: () => git2.runner, publish: (facts) => published.push(facts), log: (line) => logs.push(line) });
    disposables.push(publisher);
    const every = (): boolean => true;

    await publisher.refresh(every);
    expect(published).toHaveLength(1);
    expect(published[0]).toEqual([expect.objectContaining({ worktreeId: record.id, target: 'main', ahead: false, contained: true })]);
    expect(logs).toEqual([`[worktrees] published the merge facts of ${record.id}`]);

    git2.subcommands.length = 0;
    await Promise.all([publisher.refresh(every), publisher.refresh(every), publisher.refresh(every)]);
    expect(published).toHaveLength(1);
    expect(git2.subcommands).not.toContain('rev-list');
    expect(git2.subcommands).not.toContain('merge-base');

    write(path.join(record.worktreeRoot, 'b.txt'), 'chat\n');
    git(['add', '-A'], record.worktreeRoot);
    git(['commit', '--quiet', '-m', 'chat work'], record.worktreeRoot);
    await publisher.refresh(every);
    expect(published).toHaveLength(2);
    expect(published[1]).toEqual([expect.objectContaining({ worktreeId: record.id, ahead: true, contained: false })]);
    // the delete dialog trusts merged facts only at the tip deleteFacts read
    const calls = worktreeCalls({ registry, git: () => run, isTrusted: () => true, projectRepository: async (projectPath) => projectPath, holds: createFinishHolds(), patchIds: new Map(), repository: async () => ({ ok: false, text: 'unused' }), log: () => undefined });
    expect((await calls.deleteFacts(record.id)).branchSha).toBe(published[1]![0]!.branchSha);

    // another project's trigger reads nothing of this one
    git2.subcommands.length = 0;
    await publisher.refresh(() => false);
    expect(git2.subcommands).toEqual([]);

    git2.failing = 'for-each-ref';
    await publisher.refresh(every);
    expect(published).toHaveLength(3);
    expect(published[2]).toEqual([]);
    const failures = (): number => logs.filter((line) => line.includes(record.worktreeRoot) && line.includes('for-each-ref failed')).length;
    expect(failures()).toBe(1);
    await publisher.refresh(every);
    expect(failures()).toBe(1);
  });

  it('serves the squash check from the facts the publisher holds, reading no tips again', async () => {
    const project = makeRepo(folder('held'));
    const registry = new WorktreeRegistry({ rootDir: folder('held-wt'), watcherFactory: watchers, log: () => undefined });
    disposables.push(registry);
    const run = runner();
    const { record } = await createChatWorktree({ git: run, registry, projectPath: project, startRef: 'refs/heads/main', bringChanges: false, slugSource: 'Held case', branchPrefix: '' });
    write(path.join(record.worktreeRoot, 'b.txt'), 'chat\n');
    git(['add', '-A'], record.worktreeRoot);
    git(['commit', '--quiet', '-m', 'chat work'], record.worktreeRoot);
    const publisher = createMergePublisher({ registry, git: () => run, publish: () => undefined, log: () => undefined });
    disposables.push(publisher);
    await publisher.refresh(() => true);
    expect(publisher.facts(record.id)).toEqual(expect.objectContaining({ worktreeId: record.id, ahead: true }));
    const counted = watched(run);
    const calls = worktreeCalls({ registry, git: () => counted.runner, isTrusted: () => true, projectRepository: async (projectPath) => projectPath, holds: createFinishHolds(), patchIds: new Map(), heldFacts: (id) => publisher.facts(id), repository: async () => ({ ok: false, text: 'unused' }), log: () => undefined });
    expect(await calls.squashMerged(record.id)).toBeNull();
    expect(counted.subcommands).not.toContain('for-each-ref');
  });

  it('leaves out a record of an untrusted project without logging it, and reads it once trust is granted', async () => {
    const project = makeRepo(folder('untrusted'));
    const registry = new WorktreeRegistry({ rootDir: folder('untrusted-wt'), watcherFactory: watchers, log: () => undefined });
    disposables.push(registry);
    const { record } = await createChatWorktree({ git: runner(), registry, projectPath: project, startRef: 'refs/heads/main', bringChanges: false, slugSource: 'Untrusted case', branchPrefix: '' });
    const trust = { granted: false };
    const version = git(['version'], process.cwd()).trim().match(/(\d+)\.(\d+)\.(\d+)/)!;
    const gated = createGitRunner({ git: { path: GIT_PATH!, version: { major: +version[1]!, minor: +version[2]!, patch: +version[3]! } }, log: { appendLine: () => undefined }, isTrusted: () => trust.granted });
    const published: (readonly WorktreeMergeFacts[])[] = [];
    const logs: string[] = [];
    const publisher = createMergePublisher({ registry, git: () => gated, publish: (facts) => published.push(facts), log: (line) => logs.push(line) });
    disposables.push(publisher);
    await publisher.refresh(() => true);
    expect(published).toEqual([[]]);
    expect(logs).toEqual(['[worktrees] published the merge facts of no worktree']);
    trust.granted = true;
    await publisher.refresh(() => true);
    expect(published[1]).toEqual([expect.objectContaining({ worktreeId: record.id })]);
  });
});

describe.skipIf(!HAS_GIT)('the worktreeMerge publisher\'s triggers', { timeout: 120_000 }, () => {
  interface Watch {
    readonly base: string;
    readonly glob: string;
    readonly fire: (fsPath: string) => void;
    disposed: boolean;
  }

  function fakeWatchers(): { readonly factory: FileWatcherFactory; readonly watches: Watch[] } {
    const watches: Watch[] = [];
    const factory: FileWatcherFactory = {
      watch: (base, glob) => {
        const listeners: Array<(fsPath: string) => void> = [];
        const watch: Watch = { base, glob, fire: (fsPath) => listeners.forEach((listener) => listener(fsPath)), disposed: false };
        watches.push(watch);
        const on = (listener: (fsPath: string) => void): Disposable => {
          listeners.push(listener);
          return { dispose: () => undefined };
        };
        return { ready: Promise.resolve(), onDidCreate: on, onDidChange: on, onDidDelete: on, dispose: () => { watch.disposed = true; } };
      },
      watchWorkspace: () => { throw new Error('unused'); },
      onDidRenameFiles: () => ({ dispose: () => undefined }),
    };
    return { factory, watches };
  }

  const chatRecord = (id: string, projectPath: string, over: Partial<ChatWorktreeRecord> = {}): ChatWorktreeRecord => ({ id, kind: 'chat', projectPath, repositoryRoot: projectPath, worktreeRoot: `${projectPath}-wt/${id}`, workingFolder: `${projectPath}-wt/${id}`, branch: `damocles/${id}`, index: 1, baseCommit: 'a'.repeat(40), createdAt: 1, ...over });

  function setUp(initial: ChatWorktreeRecord[]) {
    let records = initial;
    const registryListeners: Array<() => void> = [];
    const trustListeners: Array<() => void> = [];
    const refreshed: string[][] = [];
    const { factory, watches } = fakeWatchers();
    const triggers = mergeTriggers({
      registry: { records: () => records, onDidChange: (listener) => (registryListeners.push(listener), { dispose: () => undefined }) },
      watchers: factory,
      onDidChangeTrust: (listener) => (trustListeners.push(listener), { dispose: () => undefined }),
      refresh: (which) => refreshed.push(records.filter((record): record is ChatWorktreeRecord => record.kind === 'chat' && which(record)).map((record) => record.id)),
      delayMs: 0,
      log: () => undefined,
    });
    disposables.push(triggers);
    return {
      triggers,
      watches,
      refreshed,
      setRecords: (next: ChatWorktreeRecord[]) => {
        records = next;
        registryListeners.forEach((listener) => listener());
      },
      trustChanged: () => trustListeners.forEach((listener) => listener()),
    };
  }

  it('reads the facts again when a ref of a live worktree\'s project repository moves, with no Source control watching it', async () => {
    const project = makeRepo(folder('refs'));
    const other = makeRepo(folder('refs-other'));
    const h = setUp([chatRecord('w1', project), chatRecord('w2', other)]);
    const refs = path.join(project, '.git', 'refs');
    await vi.waitFor(() => expect(h.watches.find((watch) => watch.base === path.join(project, '.git') && watch.glob === 'refs/**')).toBeDefined());
    h.watches.find((watch) => watch.base === path.join(project, '.git') && watch.glob === 'refs/**')!.fire(path.join(refs, 'heads', 'damocles', 'w1'));
    await vi.waitFor(() => expect(h.refreshed).toEqual([['w1']]));
    h.watches.find((watch) => watch.base === path.join(project, '.git') && watch.glob !== 'refs/**')!.fire(path.join(project, '.git', 'HEAD'));
    await vi.waitFor(() => expect(h.refreshed).toEqual([['w1'], ['w1']]));
    // a project with no live chat worktree is watched no longer
    h.setRecords([chatRecord('w2', other)]);
    expect(h.watches.filter((watch) => watch.base === path.join(project, '.git')).every((watch) => watch.disposed)).toBe(true);
  });

  it('reads again only the records a registry change touched, and every record on a trust change', async () => {
    const project = folder('records');
    const h = setUp([chatRecord('w1', project), chatRecord('w2', project)]);
    h.setRecords([chatRecord('w1', project), chatRecord('w2', project, { baseCommit: 'b'.repeat(40) })]);
    expect(h.refreshed).toEqual([['w2']]);
    h.setRecords([chatRecord('w1', project), chatRecord('w2', project, { baseCommit: 'b'.repeat(40) })]);
    expect(h.refreshed).toHaveLength(1);
    h.trustChanged();
    expect(h.refreshed).toEqual([['w2'], ['w1', 'w2']]);
  });

  it('reads a project once for chat list reads that come together', async () => {
    const project = folder('lists');
    const h = setUp([chatRecord('w1', project), chatRecord('w2', folder('lists-other'))]);
    h.triggers.chatListRead(folderKey(project));
    h.triggers.chatListRead(folderKey(project));
    h.triggers.chatListRead(folderKey(project));
    expect(h.refreshed).toEqual([]);
    await vi.waitFor(() => expect(h.refreshed).toEqual([['w1']]));
  });
});
