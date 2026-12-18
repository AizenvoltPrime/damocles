/** A selection's turn: `current` tells, after each await, whether a later selection overtook it; `settle` ends it. */
export interface SelectionTurn {
  readonly current: () => boolean;
  // no selection the user started began after this one; one that follows another action (a close's) does not count
  readonly userCurrent: () => boolean;
  readonly settle: () => void;
}

/** `current` of a show no selection turn tracks, which nothing overtakes. */
export const UNTRACKED = (): boolean => true;

/** The user's selections in order: one a later selection overtook while it awaited does nothing more. */
export class SelectionTurns {
  private latest = 0;
  private settled = 0;
  private latestByUser = 0;
  private overtakes: AbortController | undefined;

  // userStarted false: a selection that follows another action, as selectProject's userStarted names it
  begin(userStarted = true): SelectionTurn {
    const turn = ++this.latest;
    if (userStarted) this.latestByUser = turn;
    this.overtakes?.abort();
    this.overtakes = undefined;
    return {
      current: () => turn === this.latest,
      userCurrent: () => turn === this.latestByUser,
      settle: () => { if (turn === this.latest) this.settled = turn; },
    };
  }

  /** Aborted once a selection begins after now: the latest selection's `current` turning false, as an event. */
  overtaking(): AbortSignal {
    this.overtakes ??= new AbortController();
    return this.overtakes.signal;
  }

  /** A re-check no selection asked for: none while a selection is in flight, and overtaken by any selection that starts. */
  join(): (() => boolean) | undefined {
    if (this.settled !== this.latest) return undefined;
    const turn = this.latest;
    return () => turn === this.latest;
  }
}
