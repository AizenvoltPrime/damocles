import type { Disposable } from './disposable';

/** What a tree watch reports about the entries below its root (docs/link-index.md). */
export interface TreeChanges {
  /**
   * `fsPath`, below the root, may have been created, removed, replaced or retargeted; `structural` false when only its content or
   * attributes changed. A folder created or moved in is reported; what it holds is reported too, unless the watch has `enter`.
   */
  changed(fsPath: string, structural: boolean): void;
  /** Changes may have gone unreported (an overflow, a watch opened again); the watch reports every change from now on. */
  rescan(): void;
  /** The watch reports nothing from now on, until a `rescan`. */
  unwatched(): void;
  /** The watch cannot see every change below the root, for good (WSL 1, a Windows drive's mount, no inotify watches left), and reports nothing more. */
  unwatchable(): void;
}

export interface TreeWatch extends Disposable {
  /** Settles, never rejects, once every change made after it is reported, or once the watch called `unwatched` or `unwatchable`. */
  readonly ready: Promise<void>;
  /**
   * Given, the watch sees a folder below the root only once the consumer enters it, before listing it: the consumer walks every folder
   * reported structural, and every folder after a `rescan`, calling this first.
   */
  readonly enter?: (folder: string) => void;
}

/** Whose share of a bounded watch resource a tree takes: the open folders' link index, or the credential folders' tables. */
export type WatchPool = 'trees' | 'credentials';

/** Recursive watches that follow no link and leave nothing out. */
export interface TreeWatcherFactory {
  /**
   * `root` is an absolute path, watched as its real path; every reported path lies below that real path. `pool` is `trees` by
   * default. `names` (folded where names compare without case): the consumer needs only `root`'s entries whose names start with
   * one of them, with what lies below those, and enters only folders among them (`TreeWatch.enter`), so the watch may see
   * nothing else below `root`.
   */
  watchTree(root: string, changes: TreeChanges, pool?: WatchPool, names?: readonly string[]): TreeWatch;
}

/**
 * A macOS tree watch on the host's shared FSEvents streams, with `watchTree`'s contract and no `enter`; `log` takes one line per
 * stream that fails or cannot be had.
 */
export type SubscribeTree = (root: string, changes: TreeChanges, log: (line: string) => void, names?: readonly string[]) => TreeWatch;

/** Watches that report every tree unwatched, so a link index on them walks each folder at the time of a check. */
export const UNWATCHED_TREES: TreeWatcherFactory = {
  watchTree: (_root, changes) => {
    changes.unwatched();
    return { ready: Promise.resolve(), dispose: () => undefined };
  },
};
