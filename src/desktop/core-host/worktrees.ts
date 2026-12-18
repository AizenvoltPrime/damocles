// Damocles Core's worktree services: the registry, the git work of the finish actions and the leftover scan, which main's
// WorktreeController asks for over worktrees.call, and the worktree UI main keeps, which core reaches over worktrees.* requests.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { WORKTREES_ROOT_DIR } from '../../core/paths';
import { l } from '../../core/l10n';
import { LocalizedError } from '../../shared/localized-text';
import { GitUntrustedError } from '../../core/scm/errors';
import { SCM_SETTING_KEYS } from '../../core/scm/settings-keys';
import { revision, type GitRunner } from '../../core/scm/git-runner';
import { folderKey } from '../../core/workspace-folders/folder-key';
import { findGitDir, GIT_FILE_READ_LIMIT, reachesAnotherHost, readBounded } from '../../core/workspace-folders/git-head';
import { nulList, projectGit, removeAbandonedTempFolders, worktreeOptions } from '../../core/worktrees/create';
import type { WorktreeHostServices } from '../../core/worktrees/host';
import {
  aheadBehind,
  apply,
  branchContained,
  isRewritten,
  lineChangesSinceBase,
  mergeInto,
  rebaseOnto,
  removeWorktree,
  targetBranch,
  uncommittedFiles,
  unmergedCommits,
  updateFrom,
  worktreeFolderState,
} from '../../core/worktrees/integrate';
import { folderInRepository, linkedWorktreeOf, pruneWorktrees, scanLeftovers } from '../../core/worktrees/leftovers';
import { mergeFacts, mergeTips, squashMerged, type PatchIdCache, type WorktreeMergeFacts } from '../../core/worktrees/merged';
import { WorktreeRegistry, type ChatWorktreeRecord } from '../../core/worktrees/registry';
import type { Disposable } from '../../platform/disposable';
import type { FileWatcherFactory } from '../../platform/file-watcher';
import type { ChatRepository } from '../../shared/forge/tools';
import type { WorktreeCalls } from '../core-protocol';
import { createChatRepositories } from './forge-repository';
import type { CoreScm } from './scm';
import type { CorePlatform } from './platform';

export interface CoreWorktrees extends Disposable {
  readonly registry: WorktreeRegistry;
  readonly services: WorktreeHostServices;
  // reads the merge facts of the project's live chat worktrees again, as when its chat list is read
  refreshProject(projectKey: string): void;
}

/** The worktree's checked-out submodules (git refuses to remove a worktree holding one without --force), and those with uncommitted work. */
export async function submoduleState(record: ChatWorktreeRecord, runner: GitRunner): Promise<{ readonly initialized: boolean; readonly changed: string[] }> {
  const git = projectGit(runner, record.projectPath);
  const listed = await git.text(record.worktreeRoot, ['submodule', 'status', '--recursive']);
  const initialized = listed.split('\n').some((line) => line.trim() !== '' && !line.startsWith('-'));
  if (!initialized) return { initialized, changed: [] };
  const entries = nulList((await git.run(record.worktreeRoot, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none'], { kind: 'status' })).stdout);
  return { initialized, changed: changedSubmodules(entries) };
}

/** Paths of porcelain v2 entries for a submodule with tracked changes (M) or untracked files (U) inside it. */
export function changedSubmodules(entries: readonly string[]): string[] {
  const changed: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const kind = entry[0];
    // a rename or copy entry is followed by its original path
    if (kind === '2') index++;
    if (kind !== '1' && kind !== '2') continue;
    const fields = entry.split(' ');
    const sub = fields[2] ?? '';
    if (!sub.startsWith('S') || (sub[2] !== 'M' && sub[3] !== 'U')) continue;
    changed.push(fields.slice(kind === '1' ? 8 : 9).join(' '));
  }
  return changed;
}

async function exists(folder: string): Promise<boolean> {
  try {
    await fs.access(folder);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** D33's finish holds main took on this core (worktree.beginFinish), by the id core gave each; a restarted core knows none. */
export interface FinishHolds extends Disposable {
  add(worktreeId: string, hold: Disposable): string;
  release(id: string): void;
  // throws unless id names a hold of worktreeId this core gave out and still keeps
  require(id: string, worktreeId: string): void;
}

export function createFinishHolds(): FinishHolds {
  const holds = new Map<string, { readonly worktreeId: string; readonly hold: Disposable }>();
  return {
    add: (worktreeId, hold) => {
      const id = randomUUID();
      holds.set(id, { worktreeId, hold });
      return id;
    },
    release: (id) => {
      holds.get(id)?.hold.dispose();
      holds.delete(id);
    },
    require: (id, worktreeId) => {
      if (holds.get(id)?.worktreeId !== worktreeId) throw new Error('This worktree action no longer holds the worktree, so it did not run.');
    },
    dispose: () => {
      for (const { hold } of holds.values()) hold.dispose();
      holds.clear();
    },
  };
}

export interface WorktreeCallDeps {
  readonly registry: WorktreeRegistry;
  // undefined when main's probe found no git
  readonly git: () => GitRunner | undefined;
  readonly isTrusted: (folder: string) => boolean;
  // the repository source control opened for a project folder (WorktreeHostServices.projectRepository), once its discovery settled
  readonly projectRepository: (projectPath: string) => Promise<string | undefined>;
  readonly holds: FinishHolds;
  readonly patchIds: PatchIdCache;
  // the merge publisher's facts of a record, undefined where it holds none
  readonly heldFacts?: (worktreeId: string) => WorktreeMergeFacts | undefined;
  // a folder's repository as the GitHub and GitLab tools read it (forge-repository.ts)
  readonly repository: (folder: string) => Promise<ChatRepository>;
  readonly log: (line: string) => void;
}

/** WorktreeController's git and registry work, by the names main calls them with (worktrees.call), records named by id. */
export function worktreeCalls(deps: WorktreeCallDeps): WorktreeCalls {
  const { registry, holds, log } = deps;
  const requireGit = (): GitRunner => {
    const git = deps.git();
    if (!git) throw new LocalizedError(l('Git was not found, so the worktree action cannot run.'));
    return git;
  };
  const liveChat = (worktreeId: string): ChatWorktreeRecord => {
    const record = registry.get(worktreeId);
    if (record?.kind !== 'chat' || record.deletedAt !== undefined) throw new LocalizedError(l('This worktree no longer exists.'));
    return record;
  };
  // a finish action runs only while this core holds its worktree's chats (D33)
  const held = (worktreeId: string, hold: string): ChatWorktreeRecord => {
    holds.require(hold, worktreeId);
    return liveChat(worktreeId);
  };
  const isTrusted = (folder: string): boolean => deps.isTrusted(folder);
  return {
    options: async (projectPath) => {
      const git = requireGit();
      // a parent repository source control has not opened stays closed until D9's answer
      if ((await deps.projectRepository(projectPath)) === undefined) return { available: false, reason: 'notGit' };
      return worktreeOptions(git, projectPath);
    },
    // the project's live chat worktrees whose folder exists, but those a finish action holds, with their changes against baseCommit
    continueRows: async (projectPath, heldIds) => {
      const git = requireGit();
      const skip = new Set(heldIds);
      const records = registry.liveChatRecords(projectPath).filter((record) => !skip.has(record.id));
      const present = (await Promise.all(records.map(async (record) => ((await exists(record.worktreeRoot)) ? record : undefined)))).filter((record) => record !== undefined);
      const settled = await Promise.allSettled(present.map(async (record) => {
        const target = await targetBranch(record, git);
        const [changes, { behind }] = await Promise.all([lineChangesSinceBase(record, git), aheadBehind(record, git, target)]);
        return { worktreeId: record.id, branch: record.branch, ...changes, behind, ...(target !== undefined ? { baseBranch: target } : {}), createdAt: record.createdAt };
      }));
      // a worktree whose git fails is left out of the list, never the list itself
      return settled.flatMap((result, index) => {
        if (result.status === 'fulfilled') return [result.value];
        log(`[worktrees] reading ${present[index]!.worktreeRoot} for the New menu failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
        return [];
      });
    },
    apply: async (id, hold) => apply(held(id, hold), requireGit(), registry),
    targetBranch: async (id) => targetBranch(liveChat(id), requireGit()),
    isRewritten: async (id, target) => isRewritten(liveChat(id), requireGit(), target),
    uncommittedFiles: async (id) => uncommittedFiles(liveChat(id), requireGit()),
    mergeInto: async (id, hold, message) => mergeInto(held(id, hold), requireGit(), registry, message !== undefined ? { message } : {}),
    rebaseOnto: async (id, hold) => rebaseOnto(held(id, hold), requireGit(), registry),
    updateFrom: async (id, hold) => updateFrom(held(id, hold), requireGit(), registry),
    folderState: async (id) => worktreeFolderState(liveChat(id)),
    deleteFacts: async (id) => {
      const record = liveChat(id);
      const git = requireGit();
      // the tip main checks merged-state's facts against, so a commit made after them never reads as merged
      const tip = projectGit(git, record.projectPath).text(record.projectPath, ['rev-parse', '--verify', `refs/heads/${revision(record.branch)}^{commit}`]);
      const [uncommitted, unmerged, contained, submodules, branchSha] = await Promise.all([uncommittedFiles(record, git), unmergedCommits(record, git), branchContained(record, git), submoduleState(record, git), tip]);
      return { uncommitted, unmerged, contained, submodules, branchSha };
    },
    squashMerged: async (id) => (await squashMerged(liveChat(id), requireGit(), deps.patchIds, deps.heldFacts?.(id))) ?? null,
    forgeRepository: async (id) => {
      const read = await deps.repository(liveChat(id).workingFolder);
      if (read.ok) return { kind: 'repository', repository: read.repository };
      return read.pending ? { kind: 'pending' } : { kind: 'none' };
    },
    removeWorktree: async (id, hold, options) => removeWorktree(held(id, hold), requireGit(), registry, options),
    scanLeftovers: (projects) => scanLeftovers({ registry, git: deps.git(), projects, isTrusted }),
    prune: async (projectPath) => pruneWorktrees(requireGit(), projectPath),
    markUsed: (id) => registry.markUsed(id),
    upsertAdopted: async (input) => {
      await registry.upsertAdopted(input);
    },
    // git removed the worktree: its adopted record is marked deleted, so its chats list read-only
    markAdoptedRemoved: async (worktreePath) => {
      const removed = registry.records().filter((record) => record.kind === 'adopted' && record.deletedAt === undefined && folderKey(record.worktreeRoot) === folderKey(worktreePath));
      for (const record of removed) await registry.markDeleted(record.id);
    },
    // Rule 16's pass: an open project that is a linked worktree gets an adopted record under the open project holding its
    // main worktree, so its chats list under that project read-only once its folder goes; with that project closed, none.
    adoptOpenWorktrees: async (projects) => {
      for (const project of projects) {
        if (registry.liveChatRecordAt(project.fsPath)) continue;
        const linked = await linkedWorktreeOf(project.fsPath);
        if (!linked) continue;
        const others = projects.filter((candidate) => candidate.key !== project.key);
        const mainPath = await folderInRepository(linked.repositoryRoot, others.map((candidate) => candidate.fsPath));
        const main = others.find((candidate) => candidate.fsPath === mainPath);
        const existing = registry.records().find((record) => record.kind === 'adopted' && record.deletedAt === undefined && folderKey(record.workingFolder) === project.key);
        const sameProject = existing && (existing.projectPath === undefined ? main === undefined : main !== undefined && folderKey(existing.projectPath) === main.key);
        if (sameProject) continue;
        await registry.upsertAdopted({
          worktreeRoot: linked.worktreeRoot,
          workingFolder: project.fsPath,
          repositoryRoot: linked.repositoryRoot,
          ...(main ? { projectPath: main.fsPath } : {}),
          ...(linked.branch !== undefined ? { branch: linked.branch } : {}),
        });
      }
    },
  };
}

export interface MergePublisherDeps {
  readonly registry: WorktreeRegistry;
  readonly git: () => GitRunner | undefined;
  readonly publish: (facts: readonly WorktreeMergeFacts[]) => void;
  readonly log: (line: string) => void;
}

export interface MergePublisher extends Disposable {
  // reads again the facts of the live chat records `which` picks whose branch, target, upstream or base moved; settles once
  // a read that covers this call ended
  refresh(which: (record: ChatWorktreeRecord) => boolean): Promise<void>;
  // the record's facts as last read, which the squash check takes instead of reading them again
  facts(worktreeId: string): WorktreeMergeFacts | undefined;
}

/** The worktreeMerge publisher: the facts of every live chat record, published whole and only when they changed. */
export function createMergePublisher(deps: MergePublisherDeps): MergePublisher {
  const { registry, log } = deps;
  // by record id: what the facts were read at, and the facts, undefined where mergeFacts has none
  const held = new Map<string, { readonly at: string; readonly facts: WorktreeMergeFacts | undefined }>();
  // records whose last read failed and was logged
  const failing = new Set<string>();
  let published: string | undefined;
  let queued: Array<{ readonly which: (record: ChatWorktreeRecord) => boolean; readonly done: () => void }> = [];
  let running = false;
  let disposed = false;

  const read = async (which: (record: ChatWorktreeRecord) => boolean): Promise<void> => {
    const git = deps.git();
    const live = registry.records().filter((record): record is ChatWorktreeRecord => record.kind === 'chat' && record.deletedAt === undefined);
    const ids = new Set(live.map((record) => record.id));
    for (const id of held.keys()) if (!ids.has(id) || git === undefined) held.delete(id);
    for (const id of failing) if (!ids.has(id)) failing.delete(id);
    if (git !== undefined) {
      await Promise.all(live.filter(which).map(async (record) => {
        try {
          const tips = await mergeTips(record, git);
          const at = JSON.stringify([tips ?? null, record.baseCommit, record.landedCommit ?? null, record.pendingBase ?? null]);
          if (held.get(record.id)?.at === at) return;
          held.set(record.id, { at, facts: tips === undefined ? undefined : await mergeFacts(record, git, tips) });
          failing.delete(record.id);
        } catch (err) {
          held.delete(record.id);
          // an untrusted project runs no git; a trust change reads it again
          if (err instanceof GitUntrustedError) return;
          // logged once until the record reads again, since every chat list read retries it
          if (!failing.has(record.id)) log(`[worktrees] reading the merge facts of ${record.worktreeRoot} failed: ${err instanceof Error ? err.message : String(err)}`);
          failing.add(record.id);
        }
      }));
    }
    if (disposed) return;
    const facts = live.flatMap((record) => {
      const entry = held.get(record.id)?.facts;
      return entry !== undefined ? [entry] : [];
    });
    const text = JSON.stringify(facts);
    if (text === published) return;
    published = text;
    deps.publish(facts);
    // e2e/remote/worktree-merged.spec.ts waits for this line before asserting that an older app ignores the facts
    log(`[worktrees] published the merge facts of ${facts.length === 0 ? 'no worktree' : facts.map((entry) => entry.worktreeId).join(', ')}`);
  };

  // one read at a time; triggers that arrive meanwhile are joined into the next one
  const drain = async (): Promise<void> => {
    running = true;
    while (queued.length > 0 && !disposed) {
      const batch = queued;
      queued = [];
      try {
        await read((record) => batch.some((entry) => entry.which(record)));
      } catch (err) {
        log(`[worktrees] reading the merge facts failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      }
      for (const entry of batch) entry.done();
    }
    running = false;
  };

  return {
    refresh: (which) => {
      if (disposed) return Promise.resolve();
      const done = new Promise<void>((resolve) => queued.push({ which, done: resolve }));
      if (!running) void drain();
      return done;
    },
    facts: (worktreeId) => held.get(worktreeId)?.facts,
    dispose: () => {
      disposed = true;
      for (const entry of queued) entry.done();
      queued = [];
    },
  };
}

export interface MergeTriggerDeps {
  readonly registry: Pick<WorktreeRegistry, 'records' | 'onDidChange'>;
  readonly watchers: FileWatcherFactory;
  readonly onDidChangeTrust: (listener: () => void) => Disposable;
  readonly refresh: (which: (record: ChatWorktreeRecord) => boolean) => void;
  // ref events and chat list reads of a project within this long of the first read it once
  readonly delayMs?: number;
  readonly log: (line: string) => void;
}

export interface MergeTriggers extends Disposable {
  chatListRead(projectKey: string): void;
}

const MERGE_TRIGGER_DELAY_MS = 300;

// What a record's facts read from it besides git: a change of anything else reads nothing again.
const factsInputs = (record: ChatWorktreeRecord): string => JSON.stringify([record.projectPath, record.branch, record.baseCommit, record.landedCommit ?? null, record.pendingBase ?? null]);

/**
 * When the merge publisher reads facts again: a registry change, for the records it touched; a ref, HEAD or config change in
 * a live record's project repository, watched here whatever Source control watches; a trust change; a chat list read.
 */
export function mergeTriggers(deps: MergeTriggerDeps): MergeTriggers {
  const delayMs = deps.delayMs ?? MERGE_TRIGGER_DELAY_MS;
  const liveChats = (): ChatWorktreeRecord[] => deps.registry.records().filter((record): record is ChatWorktreeRecord => record.kind === 'chat' && record.deletedAt === undefined);

  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = (projectKey: string): void => {
    pending.add(projectKey);
    timer ??= setTimeout(() => {
      timer = undefined;
      const keys = new Set(pending);
      pending.clear();
      deps.refresh((record) => keys.has(folderKey(record.projectPath)));
    }, delayMs);
  };

  // by project key
  const watches = new Map<string, { disposed: boolean; readonly watchers: Disposable[] }>();
  const watchRefs = async (projectKey: string, projectPath: string, held: { disposed: boolean; readonly watchers: Disposable[] }): Promise<void> => {
    const gitDir = await findGitDir(projectPath);
    if (gitDir === undefined || held.disposed) return;
    // a project folder that is a linked worktree keeps its HEAD in its own git dir and its refs in the common one
    const common = await readBounded(path.join(gitDir, 'commondir'), GIT_FILE_READ_LIMIT);
    const commonDir = common === undefined ? gitDir : path.resolve(gitDir, common.trim());
    if (held.disposed || reachesAnotherHost(commonDir, projectPath)) return;
    const globs: ReadonlyArray<readonly [string, string]> = commonDir === gitDir
      ? [[commonDir, 'refs/**'], [commonDir, '{HEAD,packed-refs,config}']]
      : [[commonDir, 'refs/**'], [commonDir, '{packed-refs,config}'], [gitDir, 'HEAD']];
    const changed = (): void => later(projectKey);
    for (const [base, glob] of globs) {
      const watcher = deps.watchers.watch(base, glob);
      watcher.onDidCreate(changed);
      watcher.onDidChange(changed);
      watcher.onDidDelete(changed);
      held.watchers.push(watcher);
    }
  };
  const release = (held: { disposed: boolean; readonly watchers: Disposable[] }): void => {
    held.disposed = true;
    for (const watcher of held.watchers.splice(0)) watcher.dispose();
  };
  const syncWatches = (live: readonly ChatWorktreeRecord[]): void => {
    const wanted = new Map(live.map((record) => [folderKey(record.projectPath), record.projectPath]));
    for (const [key, held] of watches) {
      if (wanted.has(key)) continue;
      release(held);
      watches.delete(key);
    }
    for (const [key, projectPath] of wanted) {
      if (watches.has(key)) continue;
      const held = { disposed: false, watchers: [] };
      watches.set(key, held);
      watchRefs(key, projectPath, held).catch((err: unknown) => deps.log(`[worktrees] watching the refs of ${projectPath} failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  };

  let seen = new Map(liveChats().map((record) => [record.id, factsInputs(record)]));
  syncWatches(liveChats());
  const records = deps.registry.onDidChange(() => {
    const live = liveChats();
    const now = new Map(live.map((record) => [record.id, factsInputs(record)]));
    const touched = new Set([...now].filter(([id, inputs]) => seen.get(id) !== inputs).map(([id]) => id));
    const left = [...seen.keys()].some((id) => !now.has(id));
    seen = now;
    syncWatches(live);
    // a record that left is dropped from the facts by the read itself
    if (touched.size > 0 || left) deps.refresh((record) => touched.has(record.id));
  });
  const trust = deps.onDidChangeTrust(() => deps.refresh(() => true));

  return {
    chatListRead: (projectKey) => later(projectKey),
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      records.dispose();
      trust.dispose();
      for (const held of watches.values()) release(held);
      watches.clear();
    },
  };
}

export function startCoreWorktrees(platform: CorePlatform, scm: CoreScm, holds: FinishHolds, log: (line: string) => void): CoreWorktrees {
  const { endpoint } = platform;
  const registry = new WorktreeRegistry({ rootDir: WORKTREES_ROOT_DIR, watcherFactory: platform.fileWatchers, log, lastRecords: platform.init.worktreeRecords });
  removeAbandonedTempFolders(os.tmpdir(), Date.now()).catch((err: unknown) => log(`[worktrees] could not look for abandoned temp folders: ${err instanceof Error ? err.message : String(err)}`));
  const publish = (): void => endpoint.publish('worktrees', { records: [...registry.records()] });
  const changes = registry.onDidChange(publish);
  publish();
  const merge = createMergePublisher({ registry, git: () => scm.runner, publish: (facts) => endpoint.publish('worktreeMerge', { facts }), log });
  const mergeTriggered = mergeTriggers({ registry, watchers: platform.fileWatchers, onDidChangeTrust: (listener) => platform.trust.onDidChangeTrust(listener), refresh: (which) => void merge.refresh(which), log });
  void merge.refresh(() => true);
  const calls = worktreeCalls({ registry, git: () => scm.runner, isTrusted: (folder) => platform.trust.isTrusted(folder), projectRepository: (projectPath) => scm.discoveredProjectRepository(projectPath), holds, patchIds: new Map(), heldFacts: (id) => merge.facts(id), repository: createChatRepositories(scm, log), log });
  // main is trusted to send each call's own arguments; the protocol checked them as bounded JSON
  endpoint.serve('worktrees.call', ({ method, args }) => (calls[method] as (...callArgs: readonly unknown[]) => Promise<unknown>)(...args));

  // a step of each running setup, by worktree
  const setupSteps = new Map<string, (step: { readonly index: number; readonly total: number; readonly command: string }) => void>();
  const steps = endpoint.onEvent('worktrees.setupStep', ({ worktreeId, ...step }) => setupSteps.get(worktreeId)?.(step));
  const services: WorktreeHostServices = {
    registry,
    git: () => scm.runner,
    branchPrefix: () => platform.settings.get<string>(SCM_SETTING_KEYS.branchPrefix, '') ?? '',
    reviewSetup: (request) => endpoint.request('worktrees.reviewSetup', { projectPath: request.projectPath, projectName: request.projectName, commands: request.commands }),
    runSetup: async (request, onStep) => {
      setupSteps.set(request.worktreeId, onStep);
      try {
        return await endpoint.request('worktrees.runSetup', { worktreeId: request.worktreeId, cwd: request.cwd, commands: request.commands, env: request.env });
      } finally {
        if (setupSteps.get(request.worktreeId) === onStep) setupSteps.delete(request.worktreeId);
      }
    },
    showSetupTerminal: (worktreeId) => {
      endpoint.request('worktrees.showSetupTerminal', { worktreeId }).catch((err: unknown) => log(`[worktrees] showing the Setup terminal failed: ${String(err)}`));
    },
    endTerminals: (worktreeId) => endpoint.request('worktrees.endTerminals', { worktreeId }).catch((err: unknown) => log(`[worktrees] ending the worktree's terminals failed: ${String(err)}`)),
    newChatInWorktree: (projectPath, worktreeId) => endpoint.emit('worktrees.newChatInWorktree', { projectPath, worktreeId }),
    onDidChangeRefs: (listener) => scm.onDidChangeRefs(listener),
    projectRepository: (projectPath) => scm.projectRepository(projectPath),
    onDidChangeProjectRepository: (listener) => scm.onDidChangeProjectRepository(listener),
    confirmHandOff: (request) => endpoint.request('worktrees.confirmHandOff', { direction: request.direction, ...(request.branch !== undefined ? { branch: request.branch } : {}), files: request.files }),
    showRefusal: (request) => endpoint.request('worktrees.showRefusal', { kind: request.kind, files: request.files }),
    showApplyConflicts: (record, files) => endpoint.request('worktrees.showApplyConflicts', { worktreeId: record.id, files }),
    newChatInProject: (projectPath) => endpoint.emit('worktrees.newChatInProject', { projectPath }),
  };
  return {
    registry,
    services,
    refreshProject: (projectKey) => mergeTriggered.chatListRead(projectKey),
    dispose: () => {
      steps.dispose();
      changes.dispose();
      mergeTriggered.dispose();
      merge.dispose();
      registry.dispose();
    },
  };
}
