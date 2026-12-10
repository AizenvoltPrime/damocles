// The source control and worktree work desktop main asks Damocles Core for by name; core serves each name from its own
// ScmService, Repository objects and worktree registry (core-host/scm.ts, worktrees.ts), and nothing outside these lists.
import type { WorktreeFile, WorktreeOptions } from '../../core/worktrees/create';
import type { ApplyOutcome, MergeOutcome, RemoveOptions, RemoveOutcome, UpdateOutcome, WorktreeFolderState } from '../../core/worktrees/integrate';
import type { LeftoverFinding } from '../../core/worktrees/leftovers';
import type { AdoptInput } from '../../core/worktrees/registry';
import type { ForgeRepository } from '../../shared/forge/tools';

export const SCM_CALLS = [
  'setProjects', 'setAutofetchProject', 'autofetchNow', 'refresh', 'rediscover', 'init', 'openFolder', 'close', 'reopen', 'openParents', 'trustUnsafe',
  'stage', 'stageAll', 'unstage', 'discard', 'discardAll', 'currentStatus', 'commitInput', 'undoLastCommit', 'move', 'remove',
  'abortOperation', 'addToGitignore', 'artifacts', 'checkout', 'fastForward', 'createBranch', 'renameBranch', 'deleteBranch',
  'deleteRemoteRef', 'remoteTags', 'integrate', 'stash', 'stashApply', 'stashDrop', 'stashClear', 'diffStash', 'diffRefs', 'entryPatch',
  'emptyTree', 'quickDiffBase', 'stageRanges', 'blame', 'timeline', 'historyLoad', 'historyPage', 'headRefs', 'mergeBase', 'isCommit',
  'resolveTypedCommit', 'commitMessage', 'commitDetails', 'commitAttachment', 'cherryPick', 'mergeInputs', 'noteWorktreeConflicts',
  'mergeFile', 'completeMerge', 'createTag', 'deleteTag', 'pushTags', 'addWorktree', 'worktreeDirty', 'removeWorktree', 'cancel',
  'cancelClone', 'remotes', 'remoteEndpoints', 'commitOnRemote', 'remoteBranches', 'addRemote', 'removeRemote', 'renameRemote', 'fetch', 'pull', 'push', 'sync', 'clone', 'worktreeFolder',
] as const;
export type ScmCall = (typeof SCM_CALLS)[number];

/** The Repository reads main makes on an open repository. */
export const REPOSITORY_CALLS = ['confinedEntry', 'commitTemplate', 'isValidBranchName', 'diff', 'commitObject', 'show', 'unpushedCount', 'ignoresCase'] as const;
export type RepositoryCall = (typeof REPOSITORY_CALLS)[number];

/** WorktreeController's git and registry work (core-host/worktrees.ts). */
export const WORKTREE_CALLS = [
  'options', 'continueRows', 'apply', 'targetBranch', 'isRewritten', 'uncommittedFiles', 'mergeInto', 'rebaseOnto', 'updateFrom',
  'folderState', 'deleteFacts', 'removeWorktree', 'scanLeftovers', 'prune', 'markUsed', 'upsertAdopted', 'markAdoptedRemoved',
  'adoptOpenWorktrees', 'squashMerged', 'forgeRepository',
] as const;
export type WorktreeCall = (typeof WORKTREE_CALLS)[number];

/** The finish actions, which core runs only under a hold it gave out (worktree.beginFinish) for that worktree. */
export type FinishCall = 'apply' | 'mergeInto' | 'rebaseOnto' | 'updateFrom' | 'removeWorktree';

/** A live chat worktree's row of the New menu's Continue in a worktree, as core reads it. */
export interface ContinueRow {
  readonly worktreeId: string;
  readonly branch: string;
  readonly added: number;
  readonly removed: number;
  readonly behind: number;
  readonly baseBranch?: string;
  readonly createdAt: number;
}

export interface DeleteFacts {
  readonly uncommitted: readonly WorktreeFile[];
  readonly unmerged: readonly { readonly hash: string; readonly subject: string }[];
  readonly contained: boolean;
  readonly submodules: { readonly initialized: boolean; readonly changed: readonly string[] };
  // the branch tip these facts were read at; absent from a core without 'worktrees.merged'
  readonly branchSha?: string;
}

/** The repository a chat worktree belongs to, as a Git hosting server matches it; pending while core's projects still load. */
export type WorktreeRepository = { readonly kind: 'repository'; readonly repository: ForgeRepository } | { readonly kind: 'pending' } | { readonly kind: 'none' };

/** Each of WORKTREE_CALLS as core serves it, records named by id; a finish action names its hold second. */
export interface WorktreeCalls {
  options(projectPath: string): Promise<WorktreeOptions>;
  // the project's live chat worktrees whose folder exists, but the held ones
  continueRows(projectPath: string, held: readonly string[]): Promise<readonly ContinueRow[]>;
  apply(worktreeId: string, hold: string): Promise<ApplyOutcome>;
  targetBranch(worktreeId: string): Promise<string | undefined>;
  isRewritten(worktreeId: string, target: string): Promise<boolean>;
  uncommittedFiles(worktreeId: string): Promise<readonly WorktreeFile[]>;
  mergeInto(worktreeId: string, hold: string, message?: string): Promise<MergeOutcome>;
  rebaseOnto(worktreeId: string, hold: string): Promise<UpdateOutcome>;
  updateFrom(worktreeId: string, hold: string): Promise<UpdateOutcome>;
  folderState(worktreeId: string): Promise<WorktreeFolderState>;
  deleteFacts(worktreeId: string): Promise<DeleteFacts>;
  // an older core ignores options.branchSha and answers undefined
  removeWorktree(worktreeId: string, hold: string, options: RemoveOptions): Promise<RemoveOutcome | undefined>;
  scanLeftovers(projects: readonly string[]): Promise<readonly LeftoverFinding[]>;
  prune(projectPath: string): Promise<void>;
  markUsed(worktreeId: string): Promise<void>;
  upsertAdopted(input: AdoptInput): Promise<void>;
  markAdoptedRemoved(worktreePath: string): Promise<void>;
  adoptOpenWorktrees(projects: readonly { readonly key: string; readonly fsPath: string }[]): Promise<void>;
  // null unless the branch is ahead of its baseCommit and not contained in its target; a daemon serves it only with 'worktrees.merged'
  squashMerged(worktreeId: string): Promise<'squash' | 'rebase' | null>;
  // read from the worktree's own folder, so a project in a subfolder of its repository has one too; served with squashMerged
  forgeRepository(worktreeId: string): Promise<WorktreeRepository>;
}

// The most arguments any listed call takes.
export const MAX_CALL_ARGS = 8;
