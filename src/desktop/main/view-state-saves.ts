// Which key a shell's view state save lands under, if any (docs/invariants.md "Main applies the bounds of the shell's slots").
// No electron and no files of its own: the store it writes through is given.
import type { ShellViewState, ShellViewStateSave, ViewStateKind } from '../preload/shell-channels';
import { parseRootKey, rootKey } from '../preload/folder-root';
import { isInsideFolder, movedWithFolder } from '../../shared/project-location';
import type { WindowLayoutStore } from './window-layout-store';

// A folder on the machine `os` names: a listed project's, or a live chat worktree's of one.
export interface LiveFolder {
  readonly fsPath: string;
  readonly os: NodeJS.Platform;
}

export interface LiveRoot extends LiveFolder {
  // the root key (folder-root.ts)
  readonly key: string;
}

export interface ViewStateScope {
  readonly roots: readonly LiveRoot[];
  // a listed project, the home target, or a move's destination whose list change is pending (projectStays)
  readonly stays: (projectKey: string) => boolean;
  // the folders moves of staying projects went to, which roots may not list yet
  readonly destinations: readonly LiveFolder[];
}

/** A repository root belongs to a folder it is inside of, or to one it holds (a parent repository). */
export function holdsGraphRoot(folder: LiveFolder, repositoryRoot: string): boolean {
  return isInsideFolder(folder, folder.fsPath, repositoryRoot) || isInsideFolder(folder, repositoryRoot, folder.fsPath);
}

/** Whether a save's key names something that exists now: a project that stays, a live root, a repository of one. */
export function isLiveKey(kind: ViewStateKind, key: string, scope: ViewStateScope): boolean {
  switch (kind) {
    case 'search':
    case 'repositories':
    case 'folded':
      return scope.stays(key);
    case 'files':
      return scope.roots.some((root) => root.key === key) || (parseRootKey(key)?.worktreeId === undefined && scope.stays(key));
    case 'graph':
      return [...scope.roots, ...scope.destinations].some((folder) => holdsGraphRoot(folder, key));
  }
}

/**
 * A Graph choice stays while a folder that stays holds its repository (a staying project's, a live worktree's of one, a
 * pending move's destination), and while some staying project's worktrees cannot be told (its registry not known yet).
 */
export function graphRootStays(repositoryRoot: string, staying: { readonly folders: readonly LiveFolder[]; readonly registriesKnown: boolean }): boolean {
  return !staying.registriesKnown || staying.folders.some((folder) => holdsGraphRoot(folder, repositoryRoot));
}

interface Rename {
  // a project key, or a chat worktree's root key
  readonly fromKey: string;
  readonly toKey: string;
  readonly fromPath: string;
  readonly toPath: string;
  readonly os: NodeJS.Platform;
}

const projectOf = (key: string): string => parseRootKey(key)?.projectKey ?? key;

/**
 * The completed relocations of this run, oldest first, so a late save under a moved key lands under its new one; a worktree's
 * root key follows its project, and a repository root under a moved folder the same place under the new one.
 */
export class ViewStateRedirects {
  private renames: Rename[] = [];

  record(from: { readonly key: string; readonly fsPath: string }, to: { readonly key: string; readonly fsPath: string }, os: NodeJS.Platform): void {
    if (from.key === to.key && from.fsPath === to.fsPath) return;
    // the destination is a key and a folder again, so no earlier rename may carry a save away from it
    this.renames = this.renames.filter((rename) => rename.fromKey !== to.key && rename.fromPath !== to.fsPath);
    this.renames.push({ fromKey: from.key, toKey: to.key, fromPath: from.fsPath, toPath: to.fsPath, os });
  }

  /** A project listed again under a key a move left is a new project there, so saves under it are its own. */
  forgetListed(listedAgain: (projectKey: string) => boolean): void {
    this.renames = this.renames.filter((rename) => !listedAgain(projectOf(rename.fromKey)));
  }

  /** The key a save under `key` lands under now. */
  redirect(kind: ViewStateKind, key: string): string {
    return this.renames.reduce((current, rename) => (kind === 'graph' ? movedPath(rename, current) : movedKey(rename, current)), key);
  }

  /** The folders the moves of projects `stays` keeps went to, which the list may not name yet. */
  destinations(stays: (projectKey: string) => boolean): LiveFolder[] {
    return this.renames.filter((rename) => stays(projectOf(rename.toKey))).map((rename) => ({ fsPath: rename.toPath, os: rename.os }));
  }
}

function movedKey(rename: Rename, key: string): string {
  if (key === rename.fromKey) return rename.toKey;
  const root = parseRootKey(key);
  // only a project's move carries its worktrees' root keys
  if (root?.worktreeId === undefined || root.projectKey !== rename.fromKey) return key;
  return rootKey({ projectKey: rename.toKey, worktreeId: root.worktreeId });
}

function movedPath(rename: Rename, root: string): string {
  return movedWithFolder(rename, rename.fromPath, rename.toPath, root) ?? root;
}

/** The save as it lands, under its key redirected through the moves of this run, or undefined when that key is gone. */
export function routeSave(save: ShellViewStateSave, scope: ViewStateScope, redirects: ViewStateRedirects): ShellViewStateSave | undefined {
  const key = redirects.redirect(save.kind, save.key);
  if (!isLiveKey(save.kind, key, scope)) return undefined;
  return key === save.key ? save : { ...save, key };
}

export interface ViewStateOwnerDeps {
  readonly store: Pick<WindowLayoutStore, 'saveViewState' | 'viewStateFor' | 'relocateProject' | 'forgetProjectsExcept' | 'forgetRoot' | 'forgetHost' | 'clearSearchHistory'>;
  // each listed project's folder and its live chat worktrees', only projectKey's when given
  readonly roots: (projectKey?: string) => readonly LiveRoot[];
  // a listed project, the home target, or a move's destination whose list change is pending (projectStays)
  readonly stays: (projectKey: string) => boolean;
  // listed, with no move from it under way
  readonly listedAgain: (projectKey: string) => boolean;
  // every staying project's worktree registry is known, so which roots are its worktrees can be told
  readonly registriesKnown: () => boolean;
  // ShellState changed; never the layout's revision, so no pane size reloads
  readonly published: () => void;
}

/** Main's side of the view state: every change the shell or main makes, and what the window is shown of it. */
export class ViewStateOwner {
  private readonly redirects = new ViewStateRedirects();
  private readonly deps: ViewStateOwnerDeps;

  constructor(deps: ViewStateOwnerDeps) {
    this.deps = deps;
  }

  /**
   * A shell's save of one key: redirected through this run's moves, dropped when its key is gone, refused below its revision.
   * It publishes nothing: the shell applies main's state only on a new key or revision, which a save never makes.
   */
  save(save: ShellViewStateSave): void {
    const routed = routeSave(save, { roots: this.deps.roots(), stays: this.deps.stays, destinations: this.redirects.destinations(this.deps.stays) }, this.redirects);
    if (routed) this.deps.store.saveViewState(routed);
  }

  /** A move: the keys follow with their revisions, and so do later saves under the old ones. */
  relocate(from: { readonly key: string; readonly fsPath: string }, to: { readonly key: string; readonly fsPath: string }, os: NodeJS.Platform): void {
    this.deps.store.relocateProject(from, to, { os });
    this.redirects.record(from, to, os);
    this.deps.published();
  }

  /** What the projects no longer listed held goes (docs/invariants.md "Main applies the bounds of the shell's slots"). */
  forgetUnlisted(): void {
    this.redirects.forgetListed(this.deps.listedAgain);
    const folders = [...this.deps.roots(), ...this.redirects.destinations(this.deps.stays)];
    const registriesKnown = this.deps.registriesKnown();
    this.deps.store.forgetProjectsExcept(this.deps.stays, (root) => graphRootStays(root, { folders, registriesKnown }));
    this.deps.published();
  }

  /** A deleted worktree's root key and the Graph choices of repositories in its folder. */
  forgetRoot(key: string, folder: LiveFolder | undefined): void {
    this.deps.store.forgetRoot(key, folder);
    this.deps.published();
  }

  forgetHost(authority: string): void {
    this.deps.store.forgetHost(authority);
    this.deps.published();
  }

  /** Every project's Search history; the shown project's key gets a new revision even if main held no history for it. */
  clearSearchHistory(shownProjectKey: string | undefined): void {
    this.deps.store.clearSearchHistory(shownProjectKey);
    this.deps.published();
  }

  /** The saved state of the shown folder's root and the selected project's (ShellState.viewState). */
  shown(projectKey: string | undefined, filesKey: string | undefined): ShellViewState {
    const roots = projectKey === undefined ? [] : this.deps.roots(projectKey);
    return this.deps.store.viewStateFor({
      ...(projectKey !== undefined ? { projectKey } : {}),
      ...(filesKey !== undefined ? { filesKey } : {}),
      graphRoot: (root) => roots.some((folder) => holdsGraphRoot(folder, root)),
    });
  }
}
