// The link locations below a folder on a Windows drive a WSL 2 distribution mounts, from this computer's app, whose native watch
// sees every change there (docs/link-index.md "Folders on a Windows drive").
import * as fs from 'node:fs/promises';
import type { RemoteHost } from '../../platform/remote-host';
import { isWindowsRelativePath, linuxName, windowsName, WINDOWS_LINKS_DIGEST, WINDOWS_LINKS_FEATURE, type WindowsLinksAnswer, type WindowsLinksFolder } from '../../shared/windows-links';
import { mountRows, windowsDriveMount } from '../mountinfo';
import type { RemoteFolder, RemoteLinkSource } from './link-index';

type Log = (line: string) => void;

// An answer later than this, a first walk of a whole drive on the Windows side included, counts as none.
const ANSWER_TIMEOUT_MS = 120_000;

/** wsl.conf's `[automount] root`, ending in `/`; `/mnt/` where it sets none (wsl.conf(5)). */
export function automountRoot(wslConf: string): string {
  let section = '';
  let root: string | undefined;
  for (const raw of wslConf.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!.trim().toLowerCase();
      continue;
    }
    const pair = /^([^=]+)=(.*)$/.exec(line);
    if (section === 'automount' && pair && pair[1]!.trim().toLowerCase() === 'root') root = pair[2]!.trim().replace(/^"(.*)"$/, '$1');
  }
  if (root === undefined || !root.startsWith('/')) return '/mnt/';
  return root.endsWith('/') ? root : `${root}/`;
}

/**
 * The drive folder at `real` (a resolved Linux path), in Windows' names, where the deepest mount holding it is a whole drive
 * mounted at `root` plus its letter and nothing is mounted below it; undefined otherwise.
 */
export function windowsDriveFolder(real: string, mountinfo: string, root: string): WindowsLinksFolder | undefined {
  let holder: ReturnType<typeof mountRows>[number] | undefined;
  for (const row of mountRows(mountinfo)) {
    // a file system mounted below the folder is not on the drive, so the Windows side never sees it
    if (row.mountPoint.startsWith(`${real}/`)) return undefined;
    const holds = row.mountPoint === '/' || real === row.mountPoint || real.startsWith(`${row.mountPoint}/`);
    // a later row over the same mount point hides the earlier one
    if (holds && (holder === undefined || row.mountPoint.length >= holder.mountPoint.length)) holder = row;
  }
  const drive = holder === undefined ? undefined : windowsDriveMount(holder);
  if (drive?.drive === undefined || drive.prefix.length > 0 || drive.mountPoint !== `${root}${drive.drive}`) return undefined;
  const below = real.slice(drive.mountPoint.length + 1);
  return { drive: drive.drive, folder: below === '' ? '' : below.split('/').map(windowsName).join('/') };
}

/** `answer` as the asker may use it: a digest, and every location a path below the folder; without paths only for `known`. */
function checkedAnswer(answer: WindowsLinksAnswer, known: string | undefined): WindowsLinksAnswer {
  if (!WINDOWS_LINKS_DIGEST.test(answer.digest)) throw new Error('The link locations came with no digest');
  if (answer.paths === undefined) {
    if (answer.digest !== known) throw new Error('The link locations changed but came without their paths');
    return answer;
  }
  if (!answer.paths.every(isWindowsRelativePath)) throw new Error('A link location does not lie below its folder');
  return answer;
}

interface HostFiles {
  readonly mountinfo: string;
  readonly wslConf: string;
}

/** The mount table and wsl.conf of a WSL 2 distribution; undefined anywhere else. */
async function wsl2Files(): Promise<HostFiles | undefined> {
  if (process.platform !== 'linux') return undefined;
  const release = await fs.readFile('/proc/sys/kernel/osrelease', 'utf8').catch(() => '');
  // WSL 1 ends its release with -Microsoft, where inotify misses changes the Windows side's watch would report anyway
  if (!/microsoft/i.test(release) || release.trim().endsWith('-Microsoft')) return undefined;
  const [mountinfo, wslConf] = await Promise.all([fs.readFile('/proc/self/mountinfo', 'utf8'), fs.readFile('/etc/wsl.conf', 'utf8').catch(() => '')]);
  return { mountinfo, wslConf };
}

const withTimeout = <T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`no answer within ${ms / 1000} s`)), ms);
  timer.unref();
  return Promise.race([
    run(abort.signal),
    new Promise<never>((_resolve, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason as Error), { once: true })),
  ]).finally(() => clearTimeout(timer));
};

/**
 * Places a folder on a Windows drive of this WSL 2 distribution with the attached apps that list WINDOWS_LINKS_FEATURE, the one
 * that answered last asked first; each app's main answers only for a WSL distribution of its own computer.
 */
export function windowsDriveLinks(host: Pick<RemoteHost, 'clients' | 'windowsLinks' | 'windowsLinksRelease'>, log: Log, files: () => Promise<HostFiles | undefined> = wsl2Files): RemoteLinkSource {
  let preferred: string | undefined;
  const askable = (): string[] => {
    const clients = host.clients.attachedClients().filter((clientId) => host.clients.features(clientId)?.includes(WINDOWS_LINKS_FEATURE) === true);
    return preferred !== undefined && clients.includes(preferred) ? [preferred, ...clients.filter((clientId) => clientId !== preferred)] : clients;
  };
  return {
    place: async (real): Promise<RemoteFolder | undefined> => {
      const placed = async (): Promise<WindowsLinksFolder | undefined> => {
        const read = await files();
        return read === undefined ? undefined : windowsDriveFolder(real, read.mountinfo, automountRoot(read.wslConf));
      };
      const folder = await placed();
      if (folder === undefined) return undefined;
      // every app asked may hold the folder, an ask that failed included
      const holders = new Set<string>();
      let released = false;
      const releaseOn = (clientId: string): void => {
        host.windowsLinksRelease(clientId, folder).catch((err: unknown) => log(`[link-index] releasing ${real} on the Windows side failed: ${err instanceof Error ? err.message : String(err)}`));
      };
      return {
        sync: async (known) => {
          // a file system mounted below the folder since it was placed is one the Windows side never sees
          const now = await placed();
          if (now?.drive !== folder.drive || now.folder !== folder.folder) throw new Error(`${real} is no longer a folder of a whole Windows drive with nothing mounted below it`);
          const clients = askable();
          if (clients.length === 0) throw new Error('no app of the computer this distribution runs on is attached');
          let failure: unknown;
          for (const clientId of clients) {
            if (released) throw new Error(`${real} was released`);
            holders.add(clientId);
            let answer: WindowsLinksAnswer | undefined;
            try {
              answer = checkedAnswer(await withTimeout((signal) => host.windowsLinks(clientId, { ...folder, ...(known !== undefined ? { known } : {}) }, signal), ANSWER_TIMEOUT_MS), known);
            } catch (err) {
              failure = err;
            }
            // released while the ask was on its way: the app may have taken the folder after its release
            if (released) {
              releaseOn(clientId);
              throw new Error(`${real} was released`);
            }
            if (answer === undefined) continue;
            preferred = clientId;
            return { digest: answer.digest, ...(answer.paths !== undefined ? { paths: answer.paths.map((p) => p.split('/').map(linuxName).join('/')) } : {}) };
          }
          throw failure;
        },
        release: () => {
          released = true;
          for (const clientId of holders) releaseOn(clientId);
          holders.clear();
        },
      };
    },
  };
}
