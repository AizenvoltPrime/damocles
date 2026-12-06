// One file watch per artifact an open tab shows, held by its tabs' leases, so every writer's change reloads them
// (docs/artifacts.md "The tab"). Core's own files (meta.json, thumbnail.jpg, state.json, versions/) change nothing a page shows;
// a temp file below assets/ (ImportAsset, a restore) does count, and the debounce folds it into its write's reload.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Disposable } from '../../platform/disposable';
import type { FileWatcher, FileWatcherFactory } from '../../platform/file-watcher';
import { log } from '../logger';
import { artifactFolderOf, INDEX_FILE, isAgentArtifactRelative } from './artifact-paths';

/** The quiet time after the last change before the tabs reload. */
export const ARTIFACT_CHANGE_DEBOUNCE_MS = 150;

export interface ArtifactChange {
  readonly artifactId: string;
  readonly removed?: true;
}

export interface ArtifactWatchesDeps {
  readonly fileWatchers: FileWatcherFactory;
  readonly changed: (change: ArtifactChange) => void;
}

interface Watch {
  readonly holders: Set<string>;
  readonly watcher: FileWatcher;
  readonly subscriptions: readonly Disposable[];
  timer: ReturnType<typeof setTimeout> | undefined;
}

async function indexExists(folder: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(folder, INDEX_FILE))).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/** The leases on artifact watches, keyed by holder (a chat panel) and artifact id. */
export class ArtifactWatches {
  private readonly deps: ArtifactWatchesDeps;
  private readonly watches = new Map<string, Watch>();

  constructor(deps: ArtifactWatchesDeps) {
    this.deps = deps;
  }

  /** Holds (`on`) or lets go of `holder`'s lease on `artifactId`; the watch starts with the first lease and stops with the last. */
  lease(holder: string, artifactId: string, on: boolean): void {
    const watch = this.watches.get(artifactId);
    if (!on) {
      watch?.holders.delete(holder);
      if (watch && watch.holders.size === 0) this.stop(artifactId, watch);
      return;
    }
    if (watch) {
      watch.holders.add(holder);
      return;
    }
    const folder = artifactFolderOf(artifactId);
    const watcher = this.deps.fileWatchers.watch(folder, '**');
    const touched = (fsPath: string): void => {
      const relative = path.relative(folder, fsPath).split(path.sep).join('/');
      // the folder itself, assets/ or an agent-shaped path, a temp file below assets/ included; core's other files never
      if (relative !== '' && relative.toLowerCase() !== 'assets' && !isAgentArtifactRelative(relative)) return;
      const current = this.watches.get(artifactId);
      if (current?.watcher === watcher) this.schedule(artifactId, folder, current);
    };
    const subscriptions = [watcher.onDidCreate(touched), watcher.onDidChange(touched), watcher.onDidDelete(touched)];
    this.watches.set(artifactId, { holders: new Set([holder]), watcher, subscriptions, timer: undefined });
    log('[ArtifactWatches] watching artifact %s', artifactId);
  }

  /** Lets go of every lease `holder` holds, as when its chat panel closes. */
  dropHolder(holder: string): void {
    for (const [artifactId, watch] of [...this.watches]) {
      if (watch.holders.delete(holder) && watch.holders.size === 0) this.stop(artifactId, watch);
    }
  }

  /** Whether `artifactId` is watched now, for tests and logs. */
  isWatched(artifactId: string): boolean {
    return this.watches.has(artifactId);
  }

  dispose(): void {
    for (const [artifactId, watch] of [...this.watches]) this.stop(artifactId, watch);
  }

  private schedule(artifactId: string, folder: string, watch: Watch): void {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      watch.timer = undefined;
      if (this.watches.get(artifactId) !== watch) return;
      indexExists(folder).then((exists) => {
        if (this.watches.get(artifactId) === watch) this.deps.changed(exists ? { artifactId } : { artifactId, removed: true });
      }, (err: unknown) => log('[ArtifactWatches] reading artifact %s after a change failed: %O', artifactId, err));
    }, ARTIFACT_CHANGE_DEBOUNCE_MS);
  }

  private stop(artifactId: string, watch: Watch): void {
    clearTimeout(watch.timer);
    for (const subscription of watch.subscriptions) subscription.dispose();
    watch.watcher.dispose();
    this.watches.delete(artifactId);
    log('[ArtifactWatches] stopped watching artifact %s', artifactId);
  }
}
