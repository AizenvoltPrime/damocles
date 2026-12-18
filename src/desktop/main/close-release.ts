// The questions a close or quit asks before it goes on: docs/invariants.md "Desktop host", the quit lifecycle.
import type { RemoteRelease } from './remote/close-remote';
import { bounded } from './shutdown';

export interface CloseReleaseDeps {
  // the remote agents' question; undefined when the user cancelled, else what the close does with the runs once it goes on
  readonly remote: ((unattended: boolean) => Promise<RemoteRelease | undefined>) | undefined;
  // running terminals; false when the user cancelled
  readonly terminals: () => Promise<boolean>;
  // the Settings page's unsaved models.json or form edits; false when the user keeps editing
  readonly settings: () => Promise<boolean>;
  // unsaved editors; false when the user cancelled
  readonly editors: () => Promise<boolean>;
  // the close goes on: each local chat's core gives back its undelivered queued messages, which join its draft before its page
  // closes; waited for at most keepQueuedMs, so a core that does not answer never holds the close
  readonly keepQueued: () => Promise<void>;
  readonly keepQueuedMs: number;
  // then the drafts are written, the queues kept by then included
  readonly flushDrafts: () => Promise<void>;
  readonly log: (line: string) => void;
}

/**
 * Remote agents first, then running terminals, the Settings page's unsaved edits and unsaved editors, one question at a time;
 * the remote answer acts only once every question passed, so a later Cancel leaves the agents as they were. The answers hold
 * until a cancel or a new window, so the window's own close event does not ask twice; the editors' holds through a cancel too,
 * so no question may follow it. Once the close goes on, each local chat's queued messages join its draft, waited for at most
 * keepQueuedMs, and the drafts are written.
 */
export class CloseRelease {
  private readonly deps: CloseReleaseDeps;
  private remoteReleased = false;
  private terminalsReleased = false;
  private unattended = false;

  constructor(deps: CloseReleaseDeps) {
    this.deps = deps;
  }

  /** The close under way passed the terminals' question (the window's close event closes at once only then). */
  get terminalsAgreed(): boolean {
    return this.terminalsReleased;
  }

  /** An OS shutdown or an update's quit: the next close keeps the remote runs with no question, unless it is cancelled. */
  keepRunsWithoutAsking(): void {
    this.unattended = true;
  }

  /** A window opened: its close asks every question again. */
  windowOpened(): void {
    this.remoteReleased = false;
    this.terminalsReleased = false;
  }

  /** true when the close may go on. */
  async release(): Promise<boolean> {
    let released = false;
    try {
      released = await this.ask();
      return released;
    } finally {
      if (!released) {
        this.terminalsReleased = false;
        this.unattended = false;
      }
    }
  }

  private async ask(): Promise<boolean> {
    let remote: RemoteRelease | undefined;
    if (this.deps.remote && !this.remoteReleased) {
      remote = await this.deps.remote(this.unattended);
      if (!remote) return false;
    }
    if (!this.terminalsReleased) this.terminalsReleased = await this.deps.terminals();
    if (!this.terminalsReleased || !(await this.deps.settings()) || !(await this.deps.editors())) return false;
    if (remote) {
      await remote();
      this.remoteReleased = true;
    }
    await bounded(this.deps.keepQueued(), this.deps.keepQueuedMs, () => this.deps.log(`[drafts] the chats' cores did not give back their queued messages within ${this.deps.keepQueuedMs} ms; closing without the rest`));
    await this.deps.flushDrafts();
    return true;
  }
}
