// Main's side of worktree chats (D30 to D33, slice 12a): the worktree UI core's services reach, the New menu's options, the
// finish actions and their questions, and every worktree delete in rule 14's order (close what runs there first, then
// `git worktree remove`). The git and registry work runs in Damocles Core (WorktreeEngine).
import type { HandOffConfirmRequest, RefusalRequest, SetupReviewRequest, SetupRunRequest, SetupStep } from '../../../core/worktrees/host';
import type { UpdateOutcome } from '../../../core/worktrees/integrate';
import type { LeftoverFinding } from '../../../core/worktrees/leftovers';
import type { ChatWorktreeRecord } from '../../../core/worktrees/registry';
import { DEFAULT_BRANCH_PREFIX } from '../../../core/worktrees/slug';
import { rootKey } from '../../preload/folder-root';
import type { HostWorktreeUi } from '../core-services/host-services';
import type { ChatsContinueWorktree, ChatsWorktreeOptions, WorktreeFinishAction, WorktreeFinishState, WorktreeMerged } from '../../preload/shell-channels';
import type { AskMessage } from '../message-dialog';
import type { TerminalTaskRequest } from '../terminal/terminal-service';
import { EngineStoppedError, type FinishHold, type WorktreeEngine } from './engine';
import { endTerminals, type CloseOutcome, type CloseWorktreeDeps } from './close-worktree';
import type { WorktreeRecordReader } from './records';
import type { WorktreeRoots } from './roots';
import { setupArgs, type SetupShell } from './setup-terminal';
import type { AskWorktreeDialog, WorktreeDialogOf } from './worktree-dialogs';
import { boundWorktreeDialog } from '../overlay';
import { MAX_WORKTREE_DIALOG_CHATS } from '../../preload/overlay-channels';
import { keptChatsMessage } from '../chat-delete';
import { visibleLines, visibleText } from '../../../shared/visible-text';
import type { LocalizedText } from '../../../shared/localized-text';

// A loaded chat that uses a worktree, as core last reported it.
export interface WorktreeChatUse {
  readonly panelId: string;
  // running, waiting on the user, or with subagents or a team working; browser pages never count (D33)
  readonly busy: boolean;
}

// A chat the Chats list groups under a worktree, loaded or not.
export interface WorktreeChat {
  readonly id: string;
  // '' is untitled
  readonly title: string;
  // running or waiting on the user, as its row shows it
  readonly busy: boolean;
}

// What a confirmed Delete removes besides the worktree; a Retry carries it.
export interface DeleteChoice {
  readonly deleteBranch: boolean;
  // the branch tip the confirmation showed, which the branch is deleted only at; absent from a core without 'worktrees.merged'
  readonly branchSha?: string;
  // the chats the confirmation listed, deleted once the worktree is removed; empty: they stay as read-only history
  readonly chats: readonly WorktreeChat[];
  readonly deleteArtifacts: boolean;
}

export interface WorktreeControllerDeps {
  // the core whose registry and git hold these worktrees, and which gives their finish holds: 'local' or a remote host's key
  readonly authority: string;
  // the key that host's project at a record's project path has (the path is native to that host)
  readonly projectKeyOf: (projectPath: string) => string;
  readonly records: WorktreeRecordReader;
  readonly engine: WorktreeEngine;
  readonly roots: WorktreeRoots;
  // main's startup probe found git
  readonly gitFound: boolean;
  // damocles.desktop.git.branchPrefix, '' when unset
  readonly branchPrefix: () => string;
  readonly isTrusted: (folder: string) => boolean;
  readonly askDialog: AskWorktreeDialog;
  readonly ask: AskMessage;
  readonly notify: {
    info(message: string, ...actions: string[]): Promise<string | undefined>;
    warn(message: string, ...actions: string[]): Promise<string | undefined>;
    error(message: string, ...actions: string[]): Promise<string | undefined>;
  };
  readonly t: (message: string, ...args: Array<string | number>) => string;
  // core's text in main's language
  readonly render: (text: LocalizedText) => string;
  readonly log: (line: string) => void;
  // the Setup tab (rule 23)
  readonly setupShell: () => SetupShell | undefined;
  readonly runTask: (request: TerminalTaskRequest) => void;
  readonly retrySetup: (worktreeId: string) => Promise<void>;
  readonly worktreeEnv: (record: ChatWorktreeRecord) => Readonly<Record<string, string>>;
  // the loaded chats whose latest worktree entry names this worktree
  readonly chatsUsing: (worktreeId: string) => readonly WorktreeChatUse[];
  // the stored sessions whose latest worktree entry names it, loaded or not
  readonly sessionsUsing: (worktreeId: string) => Promise<readonly string[]>;
  // another Damocles process holds the session's lease
  readonly leasedElsewhere: (sessionId: string) => Promise<boolean>;
  // Rule 14's first half (close-worktree.ts): every question first (dirty editor tabs, then terminals running a process), then
  // stop, then the tabs close, the chats using it unload, the terminals end and the formatter host, watchers and source
  // control of the root stop. stop takes the delete's hold and closes the root; it is called after the last question and
  // before anything stops, and false refuses as the user's cancel does. Anything but 'closed': nothing was stopped.
  readonly closeWorktree: (worktreeId: string, root: string, stop: () => Promise<boolean>) => Promise<CloseOutcome>;
  // after the delete, whether it removed the worktree or not
  readonly afterClose: (worktreeId: string, removed: boolean) => void;
  readonly showProjectFolder: (projectKey: string) => void;
  // core refuses sends to the worktree's chats while held, and runs the hold's actions only on itself; undefined, and nothing
  // held, when one of them is busy (D33)
  readonly beginFinish: (worktreeId: string, action: 'apply' | 'merge' | 'update' | 'delete') => Promise<FinishHold | undefined>;
  // the terminal tab running the task named key shows and becomes active; false when it was closed
  readonly showTask: (key: string) => boolean;
  // a root's terminals, each killed and closed, settling once its processes ended
  readonly terminals: Pick<CloseWorktreeDeps['terminals'], 'idsIn' | 'killEnded'>;
  // the project's chats by the worktree their latest worktree entry names, loaded or listed
  readonly worktreeChats: (projectPath: string) => Promise<ReadonlyMap<string, { readonly count: number; readonly lastActivity: number }>>;
  // the merge editor for the conflicted files of the repository holding folder (slice 12)
  readonly openConflicts: (folder: string, files: readonly string[], applyBranch?: string) => Promise<void>;
  // slice 11's Publish Branch on the repository of the worktree's root key, with its remote picker
  readonly publish: (worktreeRootKey: string) => Promise<void>;
  // from the project folder's repository status: it has a remote (Push branch), its HEAD is detached (Merge)
  readonly targetFacts: (record: ChatWorktreeRecord) => { readonly hasRemote: boolean; readonly detached: boolean };
  // D24's generator over the worktree's uncommitted changes; undefined when it told the user why not
  readonly generateMessage: (record: ChatWorktreeRecord) => Promise<string | undefined>;
  // shown folders, chat rows and menus read registry and git state that a finish action changed
  readonly changed: () => void;
  // Reveal in File Explorer
  readonly reveal: (absolutePath: string) => Promise<void>;
  // the chats the Chats list groups under the worktree, in its order, and how many artifacts they have
  readonly chatsOf: (worktreeId: string) => Promise<{ readonly chats: readonly WorktreeChat[]; readonly artifactCount: number }>;
  // deletes each chat as Delete Chat does, after its worktree is removed; tells the user which it could not delete
  readonly deleteChats: (chats: readonly WorktreeChat[], deleteArtifacts: boolean) => Promise<void>;
  // how the worktree's branch landed in its project folder's branch while its tip is branchSha (merged-state.ts); undefined: not
  // merged, not known, or known only for another tip
  readonly merged: (worktreeId: string, branchSha: string) => WorktreeMerged | undefined;
}

type Told = 'done' | 'cancelled' | 'refused';

export class WorktreeController {
  private readonly deps: WorktreeControllerDeps;
  // one finish action per worktree at a time
  private readonly running = new Set<string>();
  // the worktrees of the open mergeMessage dialogs, the newest last, for the Generate button of the dialog on top
  private readonly generating: ChatWorktreeRecord[] = [];

  constructor(deps: WorktreeControllerDeps) {
    this.deps = deps;
  }

  /** The worktree UI core's worktree services reach (core/worktrees/host.ts). */
  ui(): HostWorktreeUi {
    return {
      reviewSetup: (request, signal) => this.reviewSetup(request, signal),
      runSetup: (request, onStep) => this.runSetup(request, onStep),
      showSetupTerminal: (worktreeId) => this.showSetupTerminal(worktreeId),
      endTerminals: async (worktreeId) => {
        const record = this.liveChat(worktreeId);
        if (record) await endTerminals(this.deps.terminals, this.rootKeyOf(record));
      },
      confirmHandOff: (request, signal) => this.confirmHandOff(request as HandOffConfirmRequest, signal),
      showRefusal: (request, signal) => this.showRefusal(request as RefusalRequest, signal),
      showApplyConflicts: async (worktreeId, files) => {
        const record = this.liveChat(worktreeId);
        if (record) await this.applyConflicts(record, files);
      },
    };
  }

  /** The New menu's worktree options (D30, D63) for an open project. */
  async options(project: { readonly fsPath: string; readonly name: string }): Promise<ChatsWorktreeOptions> {
    if (!this.deps.isTrusted(project.fsPath)) return { available: false, reason: 'untrusted' };
    if (!this.deps.gitFound) return { available: false, reason: 'notGit' };
    // core answers only for the repository source control opened, so a parent waits on D9's answer
    const options = await this.deps.engine.options(project.fsPath);
    if (!options.available) return options;
    const prefix = this.deps.branchPrefix();
    return { ...options, projectName: project.name, branchPrefix: prefix === '' ? DEFAULT_BRANCH_PREFIX : prefix };
  }

  // The New menu's Continue in a worktree: the project's live chat worktrees whose folder exists, most recently used first, with their changes against baseCommit.
  async continueWorktrees(project: { readonly fsPath: string }): Promise<ChatsContinueWorktree[]> {
    if (!this.deps.gitFound || !this.deps.isTrusted(project.fsPath)) return [];
    const chats = await this.deps.worktreeChats(project.fsPath);
    // a worktree a finish action holds takes no new chat
    const rows = (await this.deps.engine.continueRows(project.fsPath, [...this.running])).map((row): ChatsContinueWorktree & { readonly createdAt: number } => {
      const used = chats.get(row.worktreeId);
      return { ...row, chatCount: used?.count ?? 0, lastActivity: Math.max(used?.lastActivity ?? 0, row.createdAt) };
    });
    return mostRecentlyUsed(rows).map(({ createdAt: _createdAt, ...row }) => row);
  }

  /** The New menu's choice checked against fresh options: a listed ref, and bringChanges only from the current branch. */
  async checkOptIn(project: { readonly fsPath: string; readonly name: string }, startRef: string, bringChanges: boolean): Promise<boolean> {
    const options = await this.options(project);
    if (!options.available) return false;
    const branch = options.branches.find((candidate) => candidate.ref === startRef);
    return branch !== undefined && (!bringChanges || (branch.current && options.uncommittedCount > 0));
  }

  /** The finish actions' enablement for a live chat worktree (D33). */
  finishState(record: ChatWorktreeRecord): WorktreeFinishState {
    const facts = this.deps.targetFacts(record);
    return { busy: this.busy(record.id), hasRemote: facts.hasRemote, detachedTarget: facts.detached };
  }

  /** A finish action runs on the worktree, so it takes no new chat. */
  isFinishing(worktreeId: string): boolean {
    return this.running.has(worktreeId);
  }

  busy(worktreeId: string): boolean {
    return this.running.has(worktreeId) || this.deps.chatsUsing(worktreeId).some((chat) => chat.busy);
  }

  /** The mergeMessage dialog's Generate: D24's message for the open dialog's worktree. */
  async generateForOpenDialog(): Promise<{ readonly message: string } | null> {
    const record = this.generating.at(-1);
    if (!record) return null;
    const message = await this.deps.generateMessage(record);
    return message === undefined ? null : { message };
  }

  /**
   * A finish action from a command, the Files chip or a chat row; it tells the user every outcome itself. retried: a Delete's
   * Retry, which finishes the remove the user confirmed, branch and chats choices included.
   */
  async finish(worktreeId: string, action: WorktreeFinishAction, retried?: DeleteChoice): Promise<void> {
    const t = this.deps.t;
    const record = this.liveChat(worktreeId);
    if (!record) {
      void this.deps.notify.info(t('This worktree no longer exists.'));
      return;
    }
    if (this.running.has(worktreeId)) {
      void this.deps.notify.info(t('Another action is running on this worktree. Try again once it ends.'));
      return;
    }
    // Push branch publishes the branch and writes nothing in the worktree, so a working chat does not hold it (D33)
    if (action === 'push') {
      await this.runFinish(record, action);
      return;
    }
    if (this.busy(worktreeId)) {
      void this.deps.notify.info(t('A chat using this worktree is working. Try again once it is idle.'));
      return;
    }
    this.running.add(worktreeId);
    this.deps.changed();
    try {
      await this.runFinish(record, action, retried);
    } finally {
      this.running.delete(worktreeId);
      this.deps.changed();
    }
  }

  private async runFinish(record: ChatWorktreeRecord, action: WorktreeFinishAction, retried?: DeleteChoice): Promise<void> {
    if (!this.requireGit()) return;
    try {
      switch (action) {
        case 'apply':
          await this.apply(record);
          return;
        case 'merge':
          await this.merge(record);
          return;
        case 'update':
          await this.update(record);
          return;
        case 'push':
          if (!this.deps.targetFacts(record).hasRemote) {
            void this.deps.notify.info(this.deps.t('This repository has no remote, so the branch cannot be pushed.'));
            return;
          }
          await this.deps.publish(this.rootKeyOf(record));
          return;
        case 'delete':
          await this.deleteChatWorktree(record, retried);
          return;
      }
    } catch (err) {
      this.deps.log(`[worktrees] ${action} on ${record.worktreeRoot} failed: ${errorText(err)}`);
      void this.deps.notify.error(err instanceof EngineStoppedError ? this.engineStopped() : this.deps.t('The worktree action failed: {0}', visibleLines(errorText(err))));
    }
  }

  private engineStopped(): string {
    return this.deps.t('The Damocles engine stopped during the worktree action, so it may not have finished. Check the worktree and the project folder, then try again.');
  }

  // After the last question: core holds the worktree's chats, or one of them started working and the action stops.
  private async hold(record: ChatWorktreeRecord, action: 'apply' | 'merge' | 'update' | 'delete'): Promise<FinishHold | undefined> {
    const held = await this.deps.beginFinish(record.id, action);
    if (!held) void this.deps.notify.info(this.deps.t('A chat using this worktree is working. Try again once it is idle.'));
    return held;
  }

  private async apply(record: ChatWorktreeRecord): Promise<Told> {
    const t = this.deps.t;
    const held = await this.hold(record, 'apply');
    if (!held) return 'refused';
    let outcome;
    try {
      outcome = await held.apply();
    } finally {
      await held.release();
    }
    if (outcome.kind === 'refused') {
      await this.deps.askDialog({ dialog: 'refusal', action: 'apply', files: outcome.files });
      return 'refused';
    }
    if (outcome.kind === 'conflicts') {
      this.deps.showProjectFolder(this.projectKeyOf(record));
      await this.applyConflicts(record, outcome.files);
      return 'done';
    }
    this.offerProjectFolder(record, outcome.files.length === 1 ? t('Applied 1 file to the project folder.') : t('Applied {0} files to the project folder.', outcome.files.length));
    return 'done';
  }

  // D31: a clean Merge or Apply keeps the shown folder; the project folder shows only on the notice's action, answered after the action ends.
  private offerProjectFolder(record: ChatWorktreeRecord, message: string): void {
    const show = this.deps.t('Show project folder');
    void this.deps.notify.info(message, show)
      .then((picked) => {
        if (picked === show) this.deps.showProjectFolder(this.projectKeyOf(record));
      })
      .catch((err: unknown) => this.deps.log(`[worktrees] showing the project folder of ${record.projectPath} failed: ${errorText(err)}`));
  }

  // D33: an Apply that left files in conflict opens them in the merge editor.
  private async applyConflicts(record: ChatWorktreeRecord, files: readonly string[]): Promise<void> {
    void this.deps.notify.warn(this.deps.t('There are merge conflicts. Please resolve them before committing your changes.'));
    await this.deps.openConflicts(record.projectPath, files, record.branch);
  }

  private async merge(record: ChatWorktreeRecord): Promise<void> {
    const t = this.deps.t;
    const { engine } = this.deps;
    const target = await engine.targetBranch(record.id);
    if (target === undefined) {
      void this.deps.notify.info(t('The project folder is on a detached HEAD, so there is no branch to merge into.'));
      return;
    }
    // D33: a rewritten target asks before anything is committed
    if (await engine.isRewritten(record.id, target)) {
      const rewritten = await this.rewritten(record, target);
      if (rewritten !== 'merge') return;
    }
    let message: string | undefined;
    const files = await engine.uncommittedFiles(record.id);
    if (files.length > 0) {
      this.generating.push(record);
      let answer;
      try {
        answer = await this.deps.askDialog({ dialog: 'mergeMessage', branch: record.branch, target, files });
      } finally {
        this.generating.splice(this.generating.lastIndexOf(record), 1);
      }
      if (answer.choice !== 'commit') return;
      message = answer.message;
    }
    const held = await this.hold(record, 'merge');
    if (!held) return;
    let outcome;
    try {
      outcome = await held.mergeInto(message);
    } finally {
      await held.release();
    }
    switch (outcome.kind) {
      case 'ok':
        this.offerProjectFolder(record, t('Merged {0} into {1}.', visibleText(record.branch), visibleText(target)));
        return;
      case 'needsMessage':
        void this.deps.notify.warn(t('The worktree changed while Damocles was asking, so nothing was merged. Try again.'));
        return;
      case 'detached':
        void this.deps.notify.info(t('The project folder is on a detached HEAD, so there is no branch to merge into.'));
        return;
      case 'rewritten':
        void this.deps.notify.warn(t('{0} was rewritten after this worktree started', visibleText(outcome.branch)));
        return;
      case 'conflicts':
        // the conflicted files are only in the project folder
        this.deps.showProjectFolder(this.projectKeyOf(record));
        void this.deps.notify.warn(t('There are merge conflicts. Please resolve them before committing your changes.'));
        await this.deps.openConflicts(record.projectPath, outcome.files);
        return;
      case 'refused':
        void this.deps.notify.error(visibleLines(this.deps.render(outcome.message)));
        return;
    }
  }

  // D33's question; 'merge': rebased cleanly, so the merge goes on and fast-forwards.
  private async rewritten(record: ChatWorktreeRecord, target: string): Promise<'merge' | 'stop'> {
    const answer = await this.deps.askDialog({ dialog: 'rewritten', branch: target });
    if (answer.choice === 'apply') {
      await this.apply(record);
      return 'stop';
    }
    if (answer.choice !== 'rebase') return 'stop';
    const rebased = await this.rebase(record, 'merge');
    if (!rebased) return 'stop';
    return (await this.updated(record, rebased, target)) ? 'merge' : 'stop';
  }

  private async rebase(record: ChatWorktreeRecord, action: 'merge' | 'update'): Promise<UpdateOutcome | undefined> {
    const held = await this.hold(record, action);
    if (!held) return undefined;
    try {
      return await held.rebaseOnto();
    } finally {
      await held.release();
    }
  }

  private async update(record: ChatWorktreeRecord): Promise<void> {
    const t = this.deps.t;
    const target = await this.deps.engine.targetBranch(record.id);
    if (target === undefined) {
      void this.deps.notify.info(t('The project folder is on a detached HEAD, so there is no branch to update from.'));
      return;
    }
    const held = await this.hold(record, 'update');
    if (!held) return;
    let outcome: UpdateOutcome;
    try {
      outcome = await held.updateFrom();
    } finally {
      await held.release();
    }
    if (outcome.kind === 'rewritten') {
      const answer = await this.deps.askDialog({ dialog: 'rewritten', branch: outcome.branch });
      if (answer.choice !== 'rebase') return;
      const rebased = await this.rebase(record, 'update');
      if (!rebased) return;
      outcome = rebased;
    }
    if (await this.updated(record, outcome, target)) void this.deps.notify.info(t('Updated {0} from {1}.', visibleText(record.branch), visibleText(target)));
  }

  // An update or rebase's outcome told to the user; true when it went through.
  private async updated(record: ChatWorktreeRecord, outcome: UpdateOutcome, target: string): Promise<boolean> {
    const t = this.deps.t;
    switch (outcome.kind) {
      case 'ok':
        return true;
      case 'detached':
        void this.deps.notify.info(t('The project folder is on a detached HEAD, so there is no branch to update from.'));
        return false;
      case 'rewritten':
        void this.deps.notify.warn(t('{0} was rewritten after this worktree started', visibleText(target)));
        return false;
      case 'conflicts':
        void this.deps.notify.warn(t('There are merge conflicts. Please resolve them before committing your changes.'));
        await this.deps.openConflicts(record.workingFolder, outcome.files);
        return false;
      case 'refused':
        void this.deps.notify.error(visibleLines(this.deps.render(outcome.message)));
        return false;
    }
  }

  /**
   * D33 Delete on a chat worktree: refused while a chat using it works or another process holds one of its chats; the
   * confirmation names what would be lost; then rule 14: close first, remove second. A failure keeps the worktree
   * registered, names the path, and offers Retry. The chats the user chose to delete go only once the worktree is removed,
   * and only a confirmed Delete deletes chats.
   */
  async deleteChatWorktree(record: ChatWorktreeRecord, retried?: DeleteChoice): Promise<void> {
    const t = this.deps.t;
    const sessions = await this.deps.sessionsUsing(record.id);
    if ((await Promise.all(sessions.map((sessionId) => this.deps.leasedElsewhere(sessionId)))).some(Boolean)) {
      void this.deps.notify.warn(t('Another Damocles window has a chat of this worktree open, so the worktree was not deleted.'));
      return;
    }
    // Removed outside Damocles: nothing is left to lose or ask about, and the remove prunes git's record, keeping the branch.
    // Left without its .git link by a remove git could not finish: a Retry of that confirmed Delete removes what is left with
    // the user's branch choice; any other Delete asks before the folder and everything in it go.
    const state = await this.deps.engine.folderState(record.id);
    // its work may still be re-linked once the repository is back, so nothing is asked or removed
    if (state === 'unreachable') {
      void this.deps.notify.warn(t('The repository {0} of this worktree is not available, so the worktree was not deleted. Reconnect its drive or locate the project first.', visibleText(record.repositoryRoot)));
      return;
    }
    const keepChats: DeleteChoice = { deleteBranch: false, chats: [], deleteArtifacts: false };
    if (state === 'gone' || (state === 'leftover' && retried)) {
      await this.removeThenDeleteChats(record, retried ?? keepChats, false);
      return;
    }
    if (state === 'leftover') {
      const choice = await this.deps.ask({
        severity: 'danger',
        message: t('The folder of the worktree "{0}" is no longer a git worktree. Delete it and everything in it?', visibleText(record.worktreeRoot)),
        detail: t('A delete that could not finish may have left it behind. Its files go for good, not to the trash.'),
        actions: [t('Delete worktree')],
        cancelLabel: t('Cancel'),
      });
      if (choice === 0) await this.closeAndRemove(record, keepChats, false);
      return;
    }
    const [{ uncommitted, unmerged, contained, submodules, branchSha }, { chats, artifactCount }] = await Promise.all([this.deps.engine.deleteFacts(record.id), this.chatsOf(record)]);
    // a squash, rebase or server-side merge leaves the branch's own commits out of the target, though their changes landed;
    // a merged state read at another tip would hide a commit made after the merge
    const merged = branchSha !== undefined ? this.deps.merged(record.id, branchSha) : undefined;
    const answer = await this.deps.askDialog({
      dialog: 'delete',
      path: record.worktreeRoot,
      branch: record.branch,
      uncommitted,
      submoduleChanges: submodules.changed.map((path) => ({ path, letter: 'S' as const })),
      unmergedCommits: merged ? [] : unmerged,
      ...(merged ? { merged } : {}),
      deleteBranchDefault: merged !== undefined || (unmerged.length === 0 && contained),
      deleteBranchLocked: false,
      chats: chats.slice(0, MAX_WORKTREE_DIALOG_CHATS).map((chat) => chat.title),
      moreChats: Math.max(0, chats.length - MAX_WORKTREE_DIALOG_CHATS),
      artifactCount,
      busy: chats.some((chat) => chat.busy),
    });
    if (answer.choice !== 'delete') return;
    const branch = { deleteBranch: answer.deleteBranch, ...(branchSha !== undefined ? { branchSha } : {}) };
    const choice: DeleteChoice = answer.deleteChats ? { ...branch, chats, deleteArtifacts: answer.deleteArtifacts } : { ...keepChats, ...branch };
    // --force only for what the user was shown: work that appears after the question makes git refuse, which keeps it
    await this.removeThenDeleteChats(record, choice, uncommitted.length > 0 || submodules.initialized);
  }

  // The chats the confirmation lists; one that cannot be listed leaves the choice out, so Delete keeps every chat.
  private async chatsOf(record: ChatWorktreeRecord): Promise<{ readonly chats: readonly WorktreeChat[]; readonly artifactCount: number }> {
    try {
      return await this.deps.chatsOf(record.id);
    } catch (err) {
      this.deps.log(`[worktrees] listing the chats of ${record.worktreeRoot} for its Delete failed: ${errorText(err)}`);
      return { chats: [], artifactCount: 0 };
    }
  }

  private async removeThenDeleteChats(record: ChatWorktreeRecord, choice: DeleteChoice, force: boolean): Promise<void> {
    const removed = await this.closeAndRemove(record, choice, force);
    if (!removed || choice.chats.length === 0) return;
    try {
      await this.deps.deleteChats(choice.chats, choice.deleteArtifacts);
    } catch (err) {
      // the worktree is gone; only the chats' delete did not finish
      this.deps.log(`[worktrees] deleting the chats of ${record.worktreeRoot} failed: ${errorText(err)}`);
      void this.deps.notify.error(keptChatsMessage(this.deps.t, choice.chats));
    }
  }

  // true once the worktree is removed: core marked its record deleted, whatever failed after that
  private async closeAndRemove(record: ChatWorktreeRecord, choice: DeleteChoice, force: boolean): Promise<boolean> {
    const { deleteBranch, branchSha } = choice;
    const t = this.deps.t;
    let removed = false;
    let closed: CloseOutcome | undefined;
    let failed: string | undefined;
    let branchKept: LocalizedText | undefined;
    let held: FinishHold | undefined;
    let closing: { dispose(): void } | undefined;
    try {
      // the root stays open through the questions, so a Save writes and nothing keyed by root stops before the hold
      const stop = async (): Promise<boolean> => {
        held = await this.hold(record, 'delete');
        if (held) closing = this.deps.roots.close(record.id);
        return held !== undefined;
      };
      closed = await this.deps.closeWorktree(record.id, this.rootKeyOf(record), stop);
      if (closed === 'closed') {
        try {
          branchKept = (await held!.removeWorktree({ deleteBranch, force, ...(branchSha !== undefined ? { branchSha } : {}) }))?.branchKept;
          removed = true;
        } catch (err) {
          // core published the registry's change before its answer (the ordering rule)
          removed = this.deps.records.get(record.id)?.deletedAt !== undefined;
          this.deps.log(`[worktrees] deleting ${record.worktreeRoot} failed: ${errorText(err)}`);
          failed = err instanceof EngineStoppedError ? this.engineStopped()
            : removed ? visibleLines(errorText(err)) : t('Could not delete the worktree "{0}": {1}', visibleText(record.worktreeRoot), visibleLines(errorText(err)));
        }
      }
    } finally {
      // the root and the selection need nothing of core; only the notices below wait for the release
      const released = held?.release();
      closing?.dispose();
      this.deps.afterClose(record.id, removed);
      await released;
    }
    if (closed === 'edited') void this.deps.notify.warn(t('A file of the worktree was edited while Damocles was deleting it, so the worktree was not deleted. Try again.'));
    if (branchKept !== undefined) void this.deps.notify.warn(visibleLines(this.deps.render(branchKept)));
    if (failed !== undefined) {
      const retry = t('Retry');
      void this.deps.notify.error(failed, ...(removed ? [] : [retry]))
        .then((picked) => (picked === retry ? this.finish(record.id, 'delete', choice) : undefined))
        .catch((retryErr: unknown) => this.deps.log(`[worktrees] retrying the delete of ${record.worktreeRoot} failed: ${errorText(retryErr)}`));
    }
    if (removed) this.deps.showProjectFolder(this.projectKeyOf(record));
    return removed;
  }

  /**
   * R15's startup scan: one notice naming how many leftovers it found, whose Review lists them. Nothing is deleted, and
   * `git worktree prune` runs only from the dialog's Prune, on the repository that holds git's stale record.
   */
  async scanAtStartup(projects: readonly string[]): Promise<void> {
    const findings = await this.deps.engine.scanLeftovers(projects);
    if (findings.length === 0) return;
    const t = this.deps.t;
    const review = t('Review');
    const choice = await this.deps.notify.info(findings.length === 1 ? t('1 leftover worktree') : t('{0} leftover worktrees', findings.length), review);
    if (choice === review) await this.reviewLeftovers(findings, projects);
  }

  private async reviewLeftovers(initial: readonly LeftoverFinding[], projects: readonly string[]): Promise<void> {
    let findings = initial;
    while (findings.length > 0) {
      const dialog: WorktreeDialogOf<'leftovers'> = {
        dialog: 'leftovers',
        items: findings.map((finding) => ({ path: finding.path, reason: finding.reason, ...(finding.reason === 'gitRecordOnly' && finding.projectPath !== undefined ? { repository: finding.projectPath } : {}) })),
      };
      const answer = await this.deps.askDialog(dialog);
      if (answer.choice === 'close') return;
      // the dialog shows each path made visible and cut to bounds, so the answer is matched against those
      const shown = boundWorktreeDialog(dialog);
      const index = shown.dialog === 'leftovers' ? shown.items.findIndex((item) => item.path === answer.path) : -1;
      const finding = findings[index];
      if (!finding) return;
      if (answer.choice === 'reveal') {
        // a Reveal check that could not run rejects, and its message is in the user's language
        await this.deps.reveal(finding.path).catch((err: unknown) => void this.deps.notify.error(this.deps.t('Could not show {0} in File Explorer: {1}', visibleText(finding.path), visibleLines(errorText(err)))));
        return;
      }
      if (!this.requireGit()) return;
      // a no-chat worktree takes D33's Delete with its own confirmation
      if (answer.choice === 'delete' && finding.worktreeId !== undefined) await this.finish(finding.worktreeId, 'delete');
      else if (answer.choice === 'keep' && finding.worktreeId !== undefined) await this.deps.engine.markUsed(finding.worktreeId);
      else if (answer.choice === 'prune' && finding.projectPath !== undefined) await this.deps.engine.prune(finding.projectPath);
      else return;
      findings = await this.deps.engine.scanLeftovers(projects);
    }
  }

  private async reviewSetup(request: SetupReviewRequest, signal: AbortSignal): Promise<'run' | 'skip'> {
    return (await this.deps.askDialog({ dialog: 'setupReview', projectName: request.projectName, commands: request.commands }, signal)).choice;
  }

  private runSetup(request: SetupRunRequest, onStep: (step: SetupStep) => void): Promise<{ exitCode: number }> {
    const record = this.liveChat(request.worktreeId);
    // the commands are repository-authored (D32), and trust can be revoked before a Retry or Restart
    if (record && !this.deps.isTrusted(record.projectPath)) {
      void this.deps.notify.error(this.deps.t('Trust this folder to use worktrees'));
      return Promise.resolve({ exitCode: 1 });
    }
    const shell = this.deps.setupShell();
    if (!record || !shell) {
      if (!shell) void this.deps.notify.error(this.deps.t('No shell was found to run the worktree setup.'));
      return Promise.resolve({ exitCode: 1 });
    }
    let started = 0;
    return new Promise((resolve) => {
      this.deps.runTask({
        key: setupTaskKey(request.worktreeId),
        name: this.deps.t('Setup'),
        file: shell.file,
        args: setupArgs(shell, request.commands),
        projectKey: this.rootKeyOf(record),
        cwd: request.cwd,
        env: { ...this.deps.worktreeEnv(record), ...request.env },
        // a process that could not start or was stopped counts as a failed setup
        onExit: (exitCode) => resolve({ exitCode: exitCode ?? 1 }),
        onRestart: () => {
          this.deps.retrySetup(request.worktreeId).catch((err: unknown) => this.deps.log(`[worktrees] restarting the setup failed: ${errorText(err)}`));
        },
        onCommandStart: () => {
          const command = request.commands[started];
          started++;
          if (command !== undefined) onStep({ index: started, total: request.commands.length, command });
        },
      });
    });
  }

  private showSetupTerminal(worktreeId: string): void {
    if (!this.deps.showTask(setupTaskKey(worktreeId))) void this.deps.notify.info(this.deps.t('The Setup terminal was closed.'));
  }

  private async confirmHandOff(request: HandOffConfirmRequest, signal: AbortSignal): Promise<boolean> {
    const answer = await this.deps.askDialog({ dialog: 'handOffConfirm', direction: request.direction, ...(request.branch !== undefined ? { branch: request.branch } : {}), files: request.files }, signal);
    return answer.choice === 'move';
  }

  private async showRefusal(request: RefusalRequest, signal: AbortSignal): Promise<void> {
    await this.deps.askDialog({ dialog: 'refusal', action: request.kind, files: request.files }, signal);
  }

  private liveChat(worktreeId: string): ChatWorktreeRecord | undefined {
    const record = this.deps.records.get(worktreeId);
    return record?.kind === 'chat' && record.deletedAt === undefined ? record : undefined;
  }

  private requireGit(): boolean {
    if (!this.deps.gitFound) void this.deps.notify.error(this.deps.t('Git was not found, so the worktree action cannot run.'));
    return this.deps.gitFound;
  }

  private projectKeyOf(record: ChatWorktreeRecord): string {
    return this.deps.roots.ofWorktree(record.id, this.deps.authority)?.root.projectKey ?? this.deps.projectKeyOf(record.projectPath);
  }

  private rootKeyOf(record: ChatWorktreeRecord): string {
    return rootKey({ projectKey: this.projectKeyOf(record), worktreeId: record.id });
  }
}

export function setupTaskKey(worktreeId: string): string {
  return `setup:${worktreeId}`;
}

/** Continue in a worktree's order: the latest chat activity first, then the newer worktree. */
export function mostRecentlyUsed<T extends { readonly lastActivity: number; readonly createdAt: number }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => b.lastActivity - a.lastActivity || b.createdAt - a.createdAt);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
