import type { Platform } from '../../platform/platform';
import { UNWATCHED_TREES } from '../../platform/tree-watcher';
import type { HardLinkReads } from '../canonical-path';
import { log } from '../logger';
import { windowsHardLinks } from '../mapped-drives';
import { installedPlatform } from '../platform-host';
import type { CredentialFolder, Place } from './credential-files';
import { LinkIndex, linkKey, MAX_WALKED_ENTRIES, parentKey, readLinksAgain, RETARGETS_IN_PLACE, type IndexedLink, type LinkRereads } from './link-index';
import { windowsDriveLinks } from './windows-drive-links';

export { type CredentialFolder, type Place } from './credential-files';
export { climbsPastName, LinkIndex, LinksRefused, LinksUnknown, linkKey, MAX_KEPT_ENTRIES, MAX_KEPT_FOLDERS, MAX_WALKED_ENTRIES, NAMED_IDLE_MS, REMOTE_RETRY_MS, type IndexedLink, type LinksOptions, type RemoteFolder, type RemoteLinkSource } from './link-index';
export { nodeTreeWatchers } from './node-tree-watch';
export { automountRoot, windowsDriveFolder, windowsDriveLinks } from './windows-drive-links';
export { createWindowsLinkRelay, WindowsLinksRefused, type WindowsLinkRelay } from './windows-link-relay';

const indexes = new WeakMap<Platform, LinkIndex>();
// The folders one decision reads the links of; past it the decision cannot tell where its walkers go.
const MAX_FOLDERS = 4096;

/**
 * The process's link index on `host`'s tree watches, following its open projects and the folders their links lead into; made
 * on first use. A daemon's core asks its attached apps for the folders on a Windows drive of its WSL 2 distribution.
 */
export function linkIndexFor(host: Platform): LinkIndex {
  let index = indexes.get(host);
  if (index === undefined) {
    const write = (line: string): void => log('%s', line);
    index = new LinkIndex({ watchers: host.treeWatchers, folders: host.workspaceFolders, log: write, ...(host.remote !== undefined ? { remote: windowsDriveLinks(host.remote, write) } : {}) });
    indexes.set(host, index);
  }
  return index;
}

/** Closes the watches of `host`'s link index, if one was made; a check after it walks what it needs at its time. */
export function disposeLinkIndex(host: Platform): void {
  indexes.get(host)?.dispose();
}

let unwatched: LinkIndex | undefined;

/** The installed platform's link index; where no host installed one (a test, a worker), an index that walks each folder at the time of a check. */
export function linkIndexHere(): LinkIndex {
  const host = installedPlatform();
  if (host !== undefined) return linkIndexFor(host);
  unwatched ??= new LinkIndex({ watchers: UNWATCHED_TREES, log: (line) => log('%s', line) });
  return unwatched;
}

/**
 * A file's other names for a check that started at `since`, one per decision or search pass (docs/link-index.md "Credential
 * folders"): on Windows every name, as Windows lists them; elsewhere the names in the link index's tables of the credential
 * folders, which `followCredentialFolders` keeps.
 */
export function credentialLinkReads(since: number = performance.now()): HardLinkReads {
  return process.platform === 'win32' ? windowsHardLinks() : linkIndexHere().credentialFiles.reads(since);
}

/**
 * Keeps a table of the files of each of `folders`, the credential entries' folders a check reads, where no OS lists a file's names;
 * `place` is the decision's `credentialPlacer`.
 */
export async function followCredentialFolders(folders: readonly CredentialFolder[], place?: Place): Promise<void> {
  if (process.platform !== 'win32') await linkIndexHere().credentialFiles.follow(folders, place);
}

/**
 * One decision's placement of paths, which on Linux reaches no path on another computer, placing it from the mount table alone
 * (docs/link-index.md "Credential folders"); undefined on Windows, which keeps no tables.
 */
export function credentialPlacer(): Place | undefined {
  return process.platform === 'win32' ? undefined : linkIndexHere().credentialFiles.placer();
}

/** Places paths as the decision's own reads do: each one's canonical path where it is a folder of this computer, else undefined. */
export type PlaceFolders = (paths: readonly string[]) => Promise<ReadonlyArray<string | undefined>>;

/** A folder a run asked for the links below, and which of them it follows (`LinkReads.linksBelow`). */
interface AskedFolder {
  readonly folder: string;
  readonly shallow: boolean;
  readonly follows: Array<(link: IndexedLink) => boolean>;
}

const FOLLOWS_EVERY = (): boolean => true;

/** One decision's answers of `LinkIndex.links`, read between the check's runs (docs/link-index.md "The check"). */
export class LinkReads {
  private readonly index: LinkIndex;
  private readonly credentials: readonly string[] | undefined;
  private readonly since: number;
  private readonly answers = new Map<string, readonly IndexedLink[] | null>();
  /** The folders a run took every link below from memory, by the key `answers` uses. */
  private readonly remembered = new Set<string>();
  private readonly lacking = new Map<string, AskedFolder>();
  private readonly budget = { left: MAX_WALKED_ENTRIES };
  private readonly rereads: LinkRereads = new Map();
  /** Where links retarget in place, each link as read in this decision, by path; null for one gone since. */
  private readonly current = new Map<string, IndexedLink | null>();
  private readonly lackingLinks = new Map<string, IndexedLink>();
  /** The paths of the lacking links whose targets a run follows. */
  private readonly followedLinks = new Set<string>();
  private read = 0;

  /**
   * `credentials`: the decision's credential entries, spelled and resolved; given, the index may keep a folder the decision walks.
   * `since`: when the decision started, no later than its `LinkIndex.checkRoots`.
   */
  constructor(index: LinkIndex, credentials?: readonly string[], since: number = performance.now()) {
    this.index = index;
    this.credentials = credentials;
    this.since = since;
  }

  /** Starts a run of the check: only what the last run lacked is read. */
  beginRun(): void {
    this.lacking.clear();
    this.lackingLinks.clear();
    this.followedLinks.clear();
  }

  /**
   * The links strictly below `folder` (absolute, resolved), `shallow` only those directly in it; undefined until fetched, null
   * where they cannot all be read. What each names is as `now` reads it. `follows`: the links found whose targets the run reads
   * the links below, which a fetch reads ahead.
   */
  linksBelow(folder: string, shallow = false, follows: (link: IndexedLink) => boolean = FOLLOWS_EVERY): readonly IndexedLink[] | null | undefined {
    const key = `${shallow ? '1' : '*'}${linkKey(folder)}`;
    const answer = this.answers.get(key);
    if (answer !== undefined) return answer;
    const now = this.fromMemory(folder, shallow);
    if (now !== undefined) {
      if (!shallow) this.remembered.add(key);
      return now;
    }
    const asked = this.lacking.get(key);
    if (asked === undefined) this.lacking.set(key, { folder, shallow, follows: [follows] });
    else asked.follows.push(follows);
    return undefined;
  }

  /**
   * `link`, from `linksBelow`, as it reads in this decision: on Windows an index's link is read again here, once a decision and
   * only for the links a run asks this for (docs/link-index.md "What is indexed"); undefined until fetched, null where it is gone.
   * `follows`: the run reads the links below its target, which a fetch reads ahead.
   */
  now(link: IndexedLink, follows = true): IndexedLink | null | undefined {
    if (!RETARGETS_IN_PLACE) return link;
    const read = this.current.get(link.path);
    if (read !== undefined) return read;
    this.lackingLinks.set(link.path, link);
    if (follows) this.followedLinks.add(link.path);
    return undefined;
  }

  /** The index's answer from memory where it needs no read. */
  private fromMemory(folder: string, shallow: boolean): readonly IndexedLink[] | undefined {
    return this.index.linksNow(folder, shallow, this.since);
  }

  /** Whether the last run asked for a folder or a link no answer holds. */
  get lacks(): boolean {
    return this.lacking.size > 0 || this.lackingLinks.size > 0;
  }

  /** Reads `links` again where links retarget in place, each once a decision; those that are links still. */
  private async readAgain(links: readonly IndexedLink[]): Promise<readonly IndexedLink[]> {
    if (!RETARGETS_IN_PLACE || links.length === 0) return [];
    const now = await readLinksAgain(links, this.rereads);
    const byPath = new Map(now.map((link) => [link.path, link]));
    for (const { path } of links) this.current.set(path, byPath.get(path) ?? null);
    return now;
  }

  /**
   * Reads every folder and link the last run lacked and, given `place`, the folders the links a run follows lead to, in turn,
   * so a run meets a chain of links already read; past MAX_FOLDERS in one decision, each answers that its links cannot be read.
   */
  async fetch(place?: PlaceFolders): Promise<void> {
    let asked = [...this.lacking];
    this.lacking.clear();
    const followed = new Set(this.followedLinks);
    let relinked: Promise<readonly IndexedLink[]> | undefined = this.lackingLinks.size === 0 ? undefined : this.readAgain([...this.lackingLinks.values()]).then((links) => links.filter((link) => followed.has(link.path)));
    this.lackingLinks.clear();
    this.followedLinks.clear();
    const expanded = new Set<string>();
    while (asked.length > 0 || relinked !== undefined) {
      const found = await Promise.all(asked.map(async ([key, { folder, shallow, follows }]): Promise<readonly IndexedLink[]> => {
        // counted before any read starts, as every read of one round starts at once
        if (this.read++ >= MAX_FOLDERS) {
          this.answers.set(key, null);
          return [];
        }
        const answer = await this.index.links(folder, this.budget, { shallow, since: this.since, credentials: this.credentials, rereads: this.rereads }).catch((err: unknown) => {
          log('[link-index] the links below %s could not be read: %O', folder, err);
          return null;
        });
        this.answers.set(key, answer);
        // read at this call, as `links` reads each
        if (RETARGETS_IN_PLACE) for (const link of answer ?? []) this.current.set(link.path, link);
        // a run follows no link below a folder it reads only directly
        return shallow ? [] : (answer ?? []).filter((link) => follows.some((follow) => follow(link)));
      }));
      // a link whose text stays below a folder read already leads where a run reads with that folder, as a run judges it
      const links = [...found.flat(), ...await relinked ?? []].filter((link) => link.target !== undefined && (link.climbs || !this.answered(link.target)));
      relinked = undefined;
      if (place === undefined || links.length === 0) return;
      const next = new Map<string, AskedFolder>();
      const held: IndexedLink[] = [];
      for (const folder of await place(links.map((link) => link.path))) {
        if (folder === undefined) continue;
        const key = `*${linkKey(folder)}`;
        if (next.has(key) || expanded.has(key) || this.answered(folder)) continue;
        const memory = this.fromMemory(folder, false);
        if (memory === undefined) {
          next.set(key, { folder, shallow: false, follows: [FOLLOWS_EVERY] });
          continue;
        }
        // an index's folder a link leads into: where its links are read again, they are read here, so a chain of links takes one fetch
        expanded.add(key);
        if (this.read++ < MAX_FOLDERS) held.push(...memory.filter((link) => !this.current.has(link.path)));
      }
      asked = [...next];
      if (RETARGETS_IN_PLACE && held.length > 0) relinked = this.readAgain(held);
    }
  }

  /** Whether an answer for `folder` or a folder above it holds the links below it already, as a run takes them. */
  private answered(folder: string): boolean {
    for (let at: string | undefined = linkKey(folder); at !== undefined; at = parentKey(at)) {
      if (this.answers.has(`*${at}`) || this.remembered.has(`*${at}`)) return true;
    }
    return false;
  }
}
