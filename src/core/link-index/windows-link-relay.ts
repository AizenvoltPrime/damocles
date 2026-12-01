// This computer's answer to a WSL 2 distribution's core: where the links below a folder on one of its drives are, from an index
// its native watch keeps exact (docs/link-index.md "Folders on a Windows drive").
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { Disposable } from '../../platform/disposable';
import type { TreeWatcherFactory } from '../../platform/tree-watcher';
import type { EndpointAsker } from '../../shared/endpoint-relay';
import { MAX_WINDOWS_LINK_CHARS, MAX_WINDOWS_LINK_FOLDERS, MAX_WINDOWS_LINKS, windowsFolderPath, type WindowsLinksAnswer, type WindowsLinksFolder, type WindowsLinksRequest } from '../../shared/windows-links';
import { LinkIndex, LinksRefused, MAX_KEPT_ENTRIES, remoteReason } from './link-index';

type Log = (line: string) => void;

// A folder no ask named for this long is released, its watch closed.
export const WINDOWS_LINKS_IDLE_MS = 600_000;
// A folder its attach released stays indexed this long, so an ask naming it again takes its index instead of walking it anew.
export const WINDOWS_LINKS_LINGER_MS = 60_000;
// The entries the folders of one attach hold together.
export const MAX_WINDOWS_LINK_ENTRIES = 2_000_000;
// The links the folders of one attach hold together, each about 600 bytes in the index.
export const MAX_WINDOWS_ATTACH_LINKS = 200_000;
// A folder the index refused is refused at once for this long, rather than walked again at each ask.
const REFUSED_MS = 600_000;

/** Why the relay answers nothing for a request; its message reaches the asking core. */
export class WindowsLinksRefused extends Error {}

export interface WindowsLinkRelay extends Disposable {
  /** The link locations below the request's folder once this computer's watch reported every change made before the call. */
  sync(asker: EndpointAsker, request: WindowsLinksRequest): Promise<WindowsLinksAnswer>;
  /** Releases the folder for that attach, or every folder of the attach (its detach). */
  release(asker: EndpointAsker, folder?: WindowsLinksFolder): void;
}

interface WindowsLinkRelayOptions {
  readonly watchers: TreeWatcherFactory;
  readonly log: Log;
  readonly platform?: NodeJS.Platform;
  /** Why a path lies off this computer; undefined where local (`remoteReason`). */
  readonly placement?: (real: string) => Promise<string | undefined>;
  /** Entries one folder's walk reads before it is refused. */
  readonly entries?: number;
  /** Entries the folders of one attach hold together. */
  readonly attachEntries?: number;
  /** Links one answer carries, past which the folder is refused; MAX_WINDOWS_LINKS by default. */
  readonly links?: number;
  /** Links the folders of one attach hold together. */
  readonly attachLinks?: number;
  /** Characters of the paths one answer carries, past which the folder is refused; MAX_WINDOWS_LINK_CHARS by default. */
  readonly chars?: number;
  readonly idleMs?: number;
  readonly lingerMs?: number;
}

/**
 * Three turns of the event loop, each polling for I/O: libuv reads a watch's completed read in one, a change the system held
 * while no read was pending completes the read reissued there, which a later turn reads, and the third is a margin.
 */
async function drained(): Promise<void> {
  for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const askerKey = (asker: EndpointAsker): string => `${asker.hostId}\u0000${asker.attachId}`;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const below = (folder: string): string => (folder.endsWith('\\') ? folder : `${folder}\\`);

/** A folder an attach asked for, as the index tracks it. */
interface Held {
  /** Its real path when it was tracked. */
  readonly real: string;
  /** The Windows paths as asked, their case kept, that named it and that its attach has not released. */
  readonly spellings: Set<string>;
  readonly track: Disposable;
  /** The entries its walk may read and the links it may hold, which count against the attach's until its walk ends. */
  readonly entries: number;
  readonly links: number;
  usedAt: number;
  /** Set once its attach released every spelling of it: it closes when this fires, unless an ask names it again first. */
  lingering: NodeJS.Timeout | undefined;
}

interface Attach {
  /** By real path. */
  readonly folders: Map<string, Held>;
  /** Real paths the index refused, with when and why. */
  readonly refused: Map<string, { readonly at: number; readonly reason: string }>;
  /** When the attach ended; an ask still on its way then is refused. */
  endedAt: number | undefined;
}

/** Serves the WSL distributions of this computer, each attach with its own folders, from an index of its own. */
export function createWindowsLinkRelay({
  watchers, log, platform = process.platform, placement = remoteReason, entries = MAX_KEPT_ENTRIES, attachEntries = MAX_WINDOWS_LINK_ENTRIES, links: maxLinks = MAX_WINDOWS_LINKS,
  attachLinks = MAX_WINDOWS_ATTACH_LINKS, chars: maxChars = MAX_WINDOWS_LINK_CHARS, idleMs = WINDOWS_LINKS_IDLE_MS, lingerMs = WINDOWS_LINKS_LINGER_MS,
}: WindowsLinkRelayOptions): WindowsLinkRelay {
  if (platform !== 'win32') {
    return {
      sync: () => Promise.reject(new WindowsLinksRefused('Only an app on Windows answers for the drives of a WSL distribution')),
      release: () => undefined,
      dispose: () => undefined,
    };
  }
  /** Why real path `real` is off this computer's local drives; undefined where it is on one. */
  const offDrive = async (real: string): Promise<string | undefined> => (/^[A-Za-z]:\\/.test(real) ? placement(real) : 'not on a drive');
  // its own index: the folders a distribution asks for take no place among, and change nothing of, this computer's own checks
  const index = new LinkIndex({ watchers, log, trackedEntries: entries, trackedLinks: maxLinks, trackRefusal: offDrive, background: true });
  const attaches = new Map<string, Attach>();
  let disposed = false;

  const free = (attach: Attach, folder: Held): void => {
    clearTimeout(folder.lingering);
    folder.track.dispose();
    if (attach.folders.get(folder.real) === folder) attach.folders.delete(folder.real);
  };
  const forget = (key: string, attach: Attach): void => {
    if (attach.endedAt === undefined && attach.folders.size === 0 && attaches.get(key) === attach) attaches.delete(key);
  };
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, attach] of attaches) {
      if (attach.endedAt !== undefined) {
        if (now - attach.endedAt >= idleMs) attaches.delete(key);
        continue;
      }
      for (const folder of attach.folders.values()) if (now - folder.usedAt >= idleMs) free(attach, folder);
      for (const [real, { at }] of attach.refused) if (now - at >= REFUSED_MS) attach.refused.delete(real);
      if (attach.refused.size === 0) forget(key, attach);
    }
  }, Math.max(1000, Math.floor(idleMs / 4)));
  sweeper.unref();

  /** The folder's real path, once it is a folder on a local drive of this computer by both its path and its real path. */
  const place = async (written: string): Promise<string> => {
    const off = await placement(written);
    if (off !== undefined) throw new WindowsLinksRefused(`${written} is ${off}`);
    const stats = await fs.stat(written).catch(() => undefined);
    if (stats?.isDirectory() !== true) throw new WindowsLinksRefused(`${written} is not a folder`);
    const real = await fs.realpath(written);
    // a junction on the way may lead to a share
    const realOff = await offDrive(real);
    if (realOff !== undefined) throw new WindowsLinksRefused(`${written} leads to ${real}, ${realOff}`);
    return real;
  };

  /** The outermost folder of `attach` at or above real path `real`. */
  const holding = (attach: Attach, real: string): Held | undefined => {
    let found: Held | undefined;
    for (const folder of attach.folders.values()) {
      if ((folder.real === real || real.startsWith(below(folder.real))) && (found === undefined || folder.real.length < found.real.length)) found = folder;
    }
    return found;
  };

  /** The folder of `attach` that answers for `real`, asked as `written`: the outermost one holding it, else one tracked anew. */
  const holderOf = (attach: Attach, written: string, real: string): Held => {
    // the real path behind a spelling changed: what was tracked for it is another folder
    for (const folder of [...attach.folders.values()]) {
      if (folder.real !== real && folder.spellings.delete(written) && folder.spellings.size === 0) free(attach, folder);
    }
    const held = holding(attach, real);
    if (held !== undefined) {
      if (held.real === real) held.spellings.add(written);
      return held;
    }
    const refused = attach.refused.get(real);
    if (refused !== undefined && Date.now() - refused.at < REFUSED_MS) throw new WindowsLinksRefused(refused.reason);
    // the folders inside this one stay until its walk is done, but take nothing from its budget
    const others = [...attach.folders.values()].filter((folder) => !folder.real.startsWith(below(real)));
    if (others.length >= MAX_WINDOWS_LINK_FOLDERS) throw new WindowsLinksRefused(`This app indexes ${MAX_WINDOWS_LINK_FOLDERS} folders for the distribution already`);
    // what each walk read and holds, or may while it runs
    const entriesLeft = Math.min(entries, attachEntries - others.reduce((sum, folder) => sum + (index.entriesOf(folder.real) ?? folder.entries), 0));
    if (entriesLeft <= 0) throw new WindowsLinksRefused(`This app indexes ${attachEntries} entries for the distribution already`);
    const linksLeft = Math.min(maxLinks, attachLinks - others.reduce((sum, folder) => sum + (index.linksOf(folder.real) ?? folder.links), 0));
    if (linksLeft <= 0) throw new WindowsLinksRefused(`This app indexes ${attachLinks} links for the distribution already`);
    const folder: Held = { real, spellings: new Set([written]), track: index.track(real, { entries: entriesLeft, links: linksLeft }), entries: entriesLeft, links: linksLeft, usedAt: Date.now(), lingering: undefined };
    attach.folders.set(real, folder);
    return folder;
  };

  /** Frees a folder the index refused; the refusal is remembered unless a bound the attach's other folders narrowed made it. */
  const refuse = (attach: Attach, folder: Held, err: LinksRefused): void => {
    free(attach, folder);
    const narrowed = err.bound === 'entries' ? folder.entries < entries : err.bound === 'links' ? folder.links < maxLinks : false;
    if (!narrowed) attach.refused.set(folder.real, { at: Date.now(), reason: messageOf(err) });
  };

  return {
    sync: async (asker, request) => {
      const since = performance.now();
      if (disposed) throw new WindowsLinksRefused('This app is shutting down');
      const written = windowsFolderPath(request);
      if (written === undefined) throw new WindowsLinksRefused('The folder is not a path on a drive');
      const real = await place(written);
      const key = askerKey(asker);
      let attach = attaches.get(key);
      if (attach === undefined) {
        attach = { folders: new Map(), refused: new Map(), endedAt: undefined };
        attaches.set(key, attach);
      }
      let folder: Held;
      let links: readonly string[];
      for (;;) {
        if (attach.endedAt !== undefined) throw new WindowsLinksRefused('The attach that asked has ended');
        folder = holderOf(attach, written, real);
        folder.usedAt = Date.now();
        clearTimeout(folder.lingering);
        folder.lingering = undefined;
        await drained();
        try {
          links = await index.locations(folder.real, since);
          break;
        } catch (err) {
          if (!(err instanceof LinksRefused)) throw err;
          // a refused folder holds nothing worth its watch; a folder inside it that it was to replace answers instead
          refuse(attach, folder, err);
          if (folder.real === real || holding(attach, real) === undefined) throw new WindowsLinksRefused(messageOf(err));
        }
      }
      for (const other of [...attach.folders.values()]) if (other.real.startsWith(below(folder.real))) free(attach, other);
      const inner = folder.real === real ? '' : `${real.slice(below(folder.real).length).split('\\').join('/')}/`;
      const paths = inner === '' ? links : links.filter((link) => link.startsWith(inner)).map((link) => link.slice(inner.length));
      if (paths.length > maxLinks || paths.reduce((sum, p) => sum + p.length, 0) > maxChars) {
        const reason = `More links lie below ${real} than one answer carries`;
        refuse(attach, folder, new LinksRefused(reason));
        throw new WindowsLinksRefused(reason);
      }
      // NUL never appears in a name
      const digest = createHash('sha256').update(paths.join('\u0000')).digest('hex');
      return request.known === digest ? { digest } : { digest, paths };
    },
    release: (asker, request) => {
      const key = askerKey(asker);
      const attach = attaches.get(key);
      // the attach ended: nothing will ask for its folders again, and an ask still on its way tracks none
      if (request === undefined) {
        for (const folder of attach?.folders.values() ?? []) free(attach!, folder);
        if (attach !== undefined) attach.endedAt = Date.now();
        else attaches.set(key, { folders: new Map(), refused: new Map(), endedAt: Date.now() });
        return;
      }
      const written = windowsFolderPath(request);
      const folder = written === undefined || attach === undefined ? undefined : [...attach.folders.values()].find((held) => held.spellings.has(written));
      if (attach === undefined || written === undefined || folder === undefined) return;
      folder.spellings.delete(written);
      if (folder.spellings.size > 0 || folder.lingering !== undefined) return;
      if (lingerMs <= 0) {
        free(attach, folder);
        forget(key, attach);
        return;
      }
      folder.lingering = setTimeout(() => {
        free(attach, folder);
        forget(key, attach);
      }, lingerMs);
      folder.lingering.unref();
    },
    dispose: () => {
      disposed = true;
      clearInterval(sweeper);
      for (const attach of attaches.values()) for (const folder of attach.folders.values()) clearTimeout(folder.lingering);
      attaches.clear();
      index.dispose();
    },
  };
}
