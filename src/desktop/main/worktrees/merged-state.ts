// Whether each live chat worktree of one authority's core has landed in its project folder's branch, from that core's
// worktreeMerge facts, the Git hosting server and that core's squash check (docs/invariants.md "Worktree chats").
import type { CiRepo } from '../../../core/forge/ci-watch';
import type { WorktreeMergeFacts } from '../../../core/worktrees/merged';
import type { BranchChange } from '../../../core/forge/branch-change';
import type { ChatWorktreeRecord } from '../../../core/worktrees/registry';
import { parseWorktreeRepository, type WorktreeRepository } from '../../core-protocol';
import type { WorktreeMerged } from '../../preload/shell-channels';

/** This computer's core on a repository's Git hosting server: no account serves it, or its merged change (null: none). */
export type BranchChangeAnswer = { readonly kind: 'noAccount' } | { readonly kind: 'change'; readonly change: BranchChange | null };

export interface MergedStateDeps {
  readonly authority: string;
  // the live chat record a fact names
  readonly record: (worktreeId: string) => ChatWorktreeRecord | undefined;
  // main's key of the record's project, which its Git hosting account binding is kept under
  readonly projectKey: (record: ChatWorktreeRecord) => string;
  // whether this computer has any Git hosting account; undefined until its forge mirror arrived
  readonly accounts: () => boolean | undefined;
  // the authority's core reads the repository the worktree belongs to, wherever its project folder sits in it
  readonly repository: (worktreeId: string) => Promise<WorktreeRepository>;
  // this computer's core, for local and remote repositories alike, since the tokens stay there
  readonly branchChange: (repo: CiRepo, request: { readonly branch: string; readonly base: string; readonly branchSha: string }) => Promise<BranchChangeAnswer>;
  // the authority's core serves squashMerged and forgeRepository: this computer's always, a daemon's only when it lists worktrees.merged
  readonly servesMergeCalls: () => boolean;
  readonly squashMerged: (worktreeId: string) => Promise<'squash' | 'rebase' | null>;
  // the record's group shows another merged state
  readonly changed: (record: ChatWorktreeRecord) => void;
  readonly log: (line: string) => void;
}

type Landed = Omit<WorktreeMerged, 'into'>;

// One check's answer: it proved how the branch landed, it answered no or does not apply (neither proves nor blocks), or it
// could not answer.
type Check = { readonly kind: 'merged'; readonly landed: Landed } | { readonly kind: 'no' } | { readonly kind: 'unknown'; readonly failure?: string };

// The server's and the squash check's answers combined. complete: no check that could show stronger evidence went
// unanswered, so the verdict is kept for its facts; unknown is never kept.
type Verdict =
  | { readonly kind: 'merged'; readonly landed: Landed; readonly complete: boolean; readonly failure?: string }
  | { readonly kind: 'notMerged' }
  | { readonly kind: 'unknown'; readonly failure?: string };
type Settled = Exclude<Verdict, { readonly kind: 'unknown' }>;

const UNKNOWN: { readonly kind: 'unknown' } = { kind: 'unknown' };
const NO: Check = { kind: 'no' };
const NOT_MERGED: Verdict = { kind: 'notMerged' };

// The question a verdict answers: the branch tip and the base its change names. A fetch or a target commit only moves the shas.
const subjectOf = (facts: WorktreeMergeFacts): string => [facts.worktreeId, facts.branchSha, facts.target, facts.upstreamBranch ?? ''].join('\0');
// A fetch moves the upstream sha, so the server is asked again only after one.
const keyOf = (facts: WorktreeMergeFacts): string => [subjectOf(facts), facts.targetSha, facts.upstreamSha ?? ''].join('\0');
// What the squash check reads: the branch, the target, the upstream and the base the branch's own commits start from.
const squashKeyOf = (record: ChatWorktreeRecord, facts: WorktreeMergeFacts): string => [facts.branchSha, facts.targetSha, facts.upstreamSha ?? '', record.baseCommit, record.pendingBase?.commit ?? ''].join('\0');
const isSquashAnswer = (value: unknown): value is 'squash' | 'rebase' | null => value === 'squash' || value === 'rebase' || value === null;
const failureOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * One authority's merged results, from every check that applies: ancestry, the Git hosting server when an account serves
 * the repository, and the squash check. Merged when any proves it, showing a pull or merge request first, then a merge, then
 * a squash or rebase; not merged only when every check answered no.
 */
export class MergedState {
  private readonly deps: MergedStateDeps;
  private facts = new Map<string, WorktreeMergeFacts>();
  // the last verdict of the server and the squash check, and the facts it was given for
  private readonly settled = new Map<string, { readonly key: string; readonly subject: string; readonly verdict: Settled }>();
  // the squash check's last answer, by what it read
  private readonly squashed = new Map<string, { readonly key: string; readonly via: 'squash' | 'rebase' | null }>();
  // again: a trigger came while the check ran, so a check that could not answer runs once more
  private readonly running = new Map<string, { readonly key: string; again: boolean }>();
  // the facts key a failure was last logged for: once per facts
  private readonly loggedFailure = new Map<string, string>();
  // each worktree's merged result as its group last showed it, as JSON
  private readonly shown = new Map<string, string>();

  constructor(deps: MergedStateDeps) {
    this.deps = deps;
  }

  /** The core's worktreeMerge facts, whole; none once its core ended. */
  setFacts(facts: readonly WorktreeMergeFacts[]): void {
    this.facts = new Map(facts.map((entry) => [entry.worktreeId, entry]));
    for (const id of new Set([...this.settled.keys(), ...this.squashed.keys(), ...this.loggedFailure.keys()])) {
      if (this.deps.record(id)) continue;
      this.settled.delete(id);
      this.squashed.delete(id);
      this.loggedFailure.delete(id);
    }
    for (const entry of facts) this.ask(entry);
    this.publish();
  }

  /** The worktree's merged result for the current facts; asks again for one main could not judge yet. */
  merged(worktreeId: string): WorktreeMerged | undefined {
    const facts = this.facts.get(worktreeId);
    if (!facts) return undefined;
    this.ask(facts);
    return this.resultOf(facts);
  }

  /** merged, only while its facts were read at branchSha, the tip Delete worktree just read; a later commit is not merged. */
  mergedAt(worktreeId: string, branchSha: string): WorktreeMerged | undefined {
    return this.facts.get(worktreeId)?.branchSha === branchSha ? this.merged(worktreeId) : undefined;
  }

  /** Asks again for every result main could not judge yet, as when the Git hosting accounts or a host's core arrived. */
  recheck(): void {
    for (const facts of this.facts.values()) this.ask(facts);
  }

  private resultOf(facts: WorktreeMergeFacts): WorktreeMerged | undefined {
    if (!facts.ahead) return undefined;
    const settled = this.settled.get(facts.worktreeId);
    // until the current facts have a verdict, the last one for the same tip and base stands
    const verdict = settled?.subject === subjectOf(facts) ? settled.verdict : undefined;
    const found = verdict?.kind === 'merged' ? verdict.landed : undefined;
    if (found?.via === 'pullRequest') return { into: facts.target, ...found };
    if (facts.contained) return { into: facts.target, via: 'merge' };
    return found ? { into: facts.target, ...found } : undefined;
  }

  private ask(facts: WorktreeMergeFacts): void {
    if (!facts.ahead) return;
    const id = facts.worktreeId;
    const key = keyOf(facts);
    const settled = this.settled.get(id);
    if (settled?.key === key && (settled.verdict.kind === 'notMerged' || settled.verdict.complete)) {
      // a run for other facts answers a question these facts no longer ask
      this.running.delete(id);
      return;
    }
    const running = this.running.get(id);
    if (running?.key === key) {
      running.again = true;
      return;
    }
    const record = this.deps.record(id);
    if (!record) return;
    const run = { key, again: false };
    this.running.set(id, run);
    void this.verdictOf(record, facts).then((verdict) => {
      if (this.running.get(id) !== run) return;
      this.running.delete(id);
      const failure = verdict.kind === 'notMerged' ? undefined : verdict.failure;
      if (failure !== undefined && this.loggedFailure.get(id) !== key) {
        this.loggedFailure.set(id, key);
        this.deps.log(`[worktrees] merged check of ${record.branch} failed: ${failure}`);
      }
      if (verdict.kind !== 'unknown') {
        this.settled.set(id, { key, subject: subjectOf(facts), verdict });
        this.publish();
      }
      if (verdict.kind === 'notMerged' || (verdict.kind === 'merged' && verdict.complete)) return;
      const current = this.facts.get(id);
      if (run.again && current !== undefined && keyOf(current) === key) this.ask(current);
    });
  }

  private async verdictOf(record: ChatWorktreeRecord, facts: WorktreeMergeFacts): Promise<Verdict> {
    // a remote host with no client serves no merge calls until it connects again
    if (!this.deps.servesMergeCalls()) return UNKNOWN;
    const forge = await this.forgeCheck(record, facts);
    if (forge.kind === 'merged') return { ...forge, complete: true };
    // the target contains the branch: a merge outranks anything the squash check could prove
    if (facts.contained) return forge.kind === 'no' ? NOT_MERGED : forge;
    const squash = await this.squashCheck(record, facts);
    if (squash.kind === 'merged') return { ...squash, complete: forge.kind === 'no', ...(forge.kind === 'unknown' && forge.failure !== undefined ? { failure: forge.failure } : {}) };
    if (forge.kind === 'no' && squash.kind === 'no') return NOT_MERGED;
    const failures = [forge, squash].flatMap((check) => (check.kind === 'unknown' && check.failure !== undefined ? [check.failure] : []));
    return failures.length > 0 ? { kind: 'unknown', failure: failures.join('; ') } : UNKNOWN;
  }

  private async forgeCheck(record: ChatWorktreeRecord, facts: WorktreeMergeFacts): Promise<Check> {
    try {
      const accounts = this.deps.accounts();
      if (accounts === undefined) return UNKNOWN;
      if (!accounts) return NO;
      const read = parseWorktreeRepository(await this.deps.repository(record.id));
      if (read === undefined) return { kind: 'unknown', failure: 'its core answered the repository read with an unknown shape' };
      if (read.kind === 'pending') return UNKNOWN;
      if (read.kind === 'none') return NO;
      const { project, endpoints, pushRemote, branch } = read.repository;
      const repo: CiRepo = { projectKey: this.deps.projectKey(record), authorityKey: this.deps.authority, project, endpoints, ...(pushRemote !== undefined ? { pushRemote } : {}), ...(branch !== undefined ? { branch } : {}) };
      // a pull or merge request merged into another branch never says merged into the target
      const answer = await this.deps.branchChange(repo, { branch: record.branch, base: facts.upstreamBranch ?? facts.target, branchSha: facts.branchSha });
      if (answer.kind === 'noAccount' || !answer.change) return NO;
      return { kind: 'merged', landed: { via: 'pullRequest', change: { kind: answer.change.kind, number: answer.change.number } } };
    } catch (err) {
      return { kind: 'unknown', failure: failureOf(err) };
    }
  }

  private async squashCheck(record: ChatWorktreeRecord, facts: WorktreeMergeFacts): Promise<Check> {
    const key = squashKeyOf(record, facts);
    let held = this.squashed.get(record.id);
    if (held?.key !== key) {
      try {
        const via: unknown = await this.deps.squashMerged(record.id);
        if (!isSquashAnswer(via)) return { kind: 'unknown', failure: 'its core answered the squash check with an unknown value' };
        held = { key, via };
        this.squashed.set(record.id, held);
      } catch (err) {
        return { kind: 'unknown', failure: failureOf(err) };
      }
    }
    return held.via ? { kind: 'merged', landed: { via: held.via } } : NO;
  }

  private publish(): void {
    for (const id of new Set([...this.shown.keys(), ...this.facts.keys()])) {
      const facts = this.facts.get(id);
      const result = facts ? this.resultOf(facts) : undefined;
      const now = result ? JSON.stringify(result) : undefined;
      if (now === this.shown.get(id)) continue;
      if (now === undefined) this.shown.delete(id);
      else this.shown.set(id, now);
      const record = this.deps.record(id);
      if (record) this.deps.changed(record);
    }
  }
}
