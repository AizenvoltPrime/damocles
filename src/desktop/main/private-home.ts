// The banner about this computer's ~/.damocles (D15 to D17) as main runs it: what the launch check found, the two repairs and
// their results. Main is its only publisher (ShellState.privateHome); the page sends actions.
import { carryRepair, toldSoFar, type HomeEvidence, type HomeFinding, type LocalRepairOutcome, type PrivatizeOutcome, type RepairHistory } from '../../core/private-home';
import { isInsideFolder, pathFor } from '../../shared/project-location';
import type { FolderRepairEvidence } from '../preload/overlay-channels';
import type { PrivateHomeAction, ShellHomeFailure, ShellPrivateHome } from '../preload/shell-channels';

export interface PrivateHomeDeps {
  readonly folder: string;
  readonly check: () => Promise<HomeFinding | undefined>;
  // the folder needs no repair any more: another app repaired it since the check, or this one's fresh folder is private
  readonly isRepaired: () => Promise<boolean>;
  readonly privatize: () => Promise<PrivatizeOutcome>;
  readonly quarantine: () => Promise<LocalRepairOutcome>;
  readonly sshKeys: () => Promise<number>;
  // the terminals this app runs in the folder, which starting fresh ends
  readonly terminals: () => number;
  readonly confirm: (question: { readonly folder: string; readonly sshKeys: number; readonly terminals: number }) => Promise<boolean>;
  // runs work while no Damocles Core runs, and starts one again whatever work does (CoreHost.reloadAround); false: the quit came first
  readonly withoutCore: (work: () => Promise<void>) => Promise<boolean>;
  // ends what this app itself keeps open in the folder; the answer takes it up again, fresh once the folder moved
  readonly release: () => Promise<(fresh: boolean) => Promise<void>>;
  // marks the hosts that still trust a key the repair deleted or moved (D20)
  readonly checkKeyFiles: () => Promise<void>;
  readonly changed: () => void;
  readonly log: (line: string) => void;
}

const OFFERED: Readonly<Record<PrivateHomeAction, ReadonlyArray<ShellPrivateHome['phase']>>> = {
  makePrivate: ['read'],
  startFresh: ['write', 'pending'],
  tryAgain: ['readFailed', 'writeFailed'],
  dismiss: ['read', 'write', 'pending', 'readFailed', 'writeFailed', 'checking', 'readDone', 'writeDone', 'repaired'],
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const evidenceOf = ({ entry, access, whoKind, whoName, acl }: HomeEvidence): FolderRepairEvidence => ({ entry, access, whoKind, whoName, acl });
const threwFailure = (err: unknown): ShellHomeFailure => ({ code: 'threw', params: { reason: errorText(err) } });

/**
 * Moves this process, when it was started in folder, to the folder that holds it: Windows moves no folder a process works in, and
 * every process started from here inherits the working folder.
 */
export function leaveFolder(folder: string, self: Pick<NodeJS.Process, 'cwd' | 'chdir' | 'platform'> = process): void {
  let cwd: string;
  try {
    cwd = self.cwd();
  } catch {
    // the working folder was deleted
    return;
  }
  if (isInsideFolder({ os: self.platform }, folder, cwd)) self.chdir(pathFor({ os: self.platform }).dirname(folder));
}

export class PrivateHome {
  private readonly deps: PrivateHomeDeps;
  private shown: ShellPrivateHome | undefined;
  // Not now or Close: nothing shows again in this run
  private dismissed = false;
  private asking = false;
  // what the repairs of this run did until now, which every result tells whole
  private history: RepairHistory = {};

  constructor(deps: PrivateHomeDeps) {
    this.deps = deps;
  }

  state(): ShellPrivateHome | undefined {
    return this.shown;
  }

  /** The launch check, once per run. */
  async check(): Promise<void> {
    if (this.shown || this.dismissed) return;
    const { folder } = this.deps;
    const found = await this.deps.check();
    if (!found) {
      this.deps.log(`[home] ${folder} needs no repair`);
      return;
    }
    if (found.kind === 'open' && found.exposure === 'write' && found.evidence) this.history = carryRepair(this.history, { evidence: evidenceOf(found.evidence) });
    this.show(found.kind === 'pending' ? { folder, phase: 'pending', hosts: found.hosts } : { folder, phase: found.exposure, ...(found.evidence !== undefined ? { evidence: evidenceOf(found.evidence) } : {}) });
  }

  async act(action: PrivateHomeAction): Promise<void> {
    const { shown } = this;
    if (shown === undefined || !OFFERED[action].includes(shown.phase)) throw new Error(`${action} is not offered while the folder's notice is ${shown?.phase ?? 'hidden'}`);
    if (action === 'dismiss') {
      this.dismissed = true;
      this.show(undefined);
      return;
    }
    if (action === 'makePrivate' || shown.phase === 'readFailed') return this.makePrivate();
    // the folder there now is the fresh one, which another start would move aside too
    if (shown.phase === 'writeFailed' && (shown.quarantine !== undefined || shown.failure.code === 'freshOpen')) return this.checkFresh();
    if (action === 'startFresh' && !(await this.confirmed())) return;
    return this.startFresh();
  }

  // One question at a time: a second click while it is asked asks nothing more.
  private async confirmed(): Promise<boolean> {
    if (this.asking) return false;
    this.asking = true;
    try {
      return await this.deps.confirm({ folder: this.deps.folder, sshKeys: await this.deps.sshKeys(), terminals: this.deps.terminals() });
    } finally {
      this.asking = false;
    }
  }

  private async makePrivate(): Promise<void> {
    const { folder } = this.deps;
    this.show({ folder, phase: 'readRunning' });
    let failure: ShellHomeFailure | undefined;
    try {
      const outcome = await this.deps.privatize();
      this.history = carryRepair(this.history, outcome);
      if (!outcome.ok && outcome.code === 'needsFullRepair') {
        const evidence = evidenceOf(outcome.params);
        this.history = carryRepair(this.history, { evidence });
        this.show({ folder, phase: 'write', evidence });
        return;
      }
      if (!outcome.ok) failure = { code: outcome.code, params: outcome.params };
    } catch (err) {
      this.deps.log(`[home] the repair did not run: ${errorText(err)}`);
      failure = threwFailure(err);
    }
    await this.markHosts();
    const { exposed = [], kept } = this.history;
    if (failure === undefined) this.show({ folder, phase: 'readDone', exposed });
    else this.show({ folder, phase: 'readFailed', failure, exposed, ...(kept !== undefined ? { kept } : {}) });
  }

  private async startFresh(): Promise<void> {
    const { deps } = this;
    const { folder } = deps;
    const before = this.shown;
    this.show({ folder, phase: 'writeRunning' });
    if (await this.isRepaired()) return this.showRepaired();
    let outcome: LocalRepairOutcome | undefined;
    let repaired = false;
    let ran = false;
    let threw: unknown;
    const answered = await deps.withoutCore(async () => {
      ran = true;
      try {
        const takeUp = await deps.release();
        try {
          // another app may have finished its repair while Core drained, and its fresh folder must not move too
          repaired = await this.isRepaired();
          if (!repaired) outcome = await deps.quarantine();
        } finally {
          // a stage that found none to move, or one another app had repaired, leaves a fresh folder too
          await takeUp(repaired || outcome?.ok === true || outcome?.quarantine !== undefined);
        }
      } catch (err) {
        threw = err;
        deps.log(`[home] starting ${folder} fresh failed: ${errorText(err)}`);
      }
    }).catch((err: unknown) => {
      // once the work ran, the crash path or Restart Engine starts the core that did not
      if (!ran) threw = err;
      deps.log(`[home] Damocles Core did not ${ran ? 'start after' : 'stop for'} the repair: ${errorText(err)}`);
      return true;
    });
    if (!answered) {
      this.show(before);
      return;
    }
    if (repaired) return this.showRepaired();
    if (outcome !== undefined) this.history = carryRepair(this.history, outcome);
    if ((outcome?.ok || outcome?.quarantine !== undefined) && !(await this.isRepaired())) {
      await this.markHosts();
      this.showFreshOpen();
    } else if (outcome?.ok && outcome.already) await this.showRepaired();
    else {
      await this.markHosts();
      const told = toldSoFar(this.history);
      this.show(outcome?.ok ? { folder, phase: 'writeDone', ...told } : { folder, phase: 'writeFailed', failure: outcome ? { code: outcome.code, params: outcome.params } : threwFailure(threw), ...told });
    }
  }

  private isRepaired(): Promise<boolean> {
    return this.deps.isRepaired().catch(() => false);
  }

  // Another app repaired the folder, unless a run of this one that was lost had moved it unseen.
  private async showRepaired(): Promise<void> {
    const { folder } = this.deps;
    this.history = carryRepair(this.history, { ok: true });
    await this.markHosts();
    const told = toldSoFar(this.history);
    if (told.quarantine !== undefined) this.show({ folder, phase: 'writeDone', ...told });
    else this.show({ folder, phase: 'repaired', ...(told.exposed !== undefined ? { exposed: told.exposed } : {}) });
  }

  // The old folder is out of the way, but other accounts may reach the fresh one: the notice says so with the commands that close it.
  private showFreshOpen(): void {
    this.show({ folder: this.deps.folder, phase: 'writeFailed', failure: { code: 'freshOpen', params: {} }, ...toldSoFar(this.history) });
  }

  // Try again once the folder moved: the fresh one is only looked at.
  private async checkFresh(): Promise<void> {
    const { folder } = this.deps;
    this.show({ folder, phase: 'checking' });
    const repaired = await this.isRepaired();
    // Not now came meanwhile
    if (this.dismissed) return;
    if (repaired) this.show({ folder, phase: 'writeDone', ...toldSoFar(this.history) });
    else this.showFreshOpen();
  }

  // before the result shows, so its host list and Replace the keys name every host at once
  private async markHosts(): Promise<void> {
    await this.deps.checkKeyFiles().catch((err: unknown) => this.deps.log(`[home] checking the SSH key files failed: ${errorText(err)}`));
  }

  private show(state: ShellPrivateHome | undefined): void {
    this.shown = state;
    this.deps.changed();
  }
}
