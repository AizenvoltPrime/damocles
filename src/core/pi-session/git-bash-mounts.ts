// Git Bash's mount table as msys2-runtime reads it at start, which places every `/`-separated path its programs open
// (docs/invariants.md "Permissions and plan mode", Git Bash's paths).
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PathNamespace } from '../canonical-path';

const win32 = path.win32;
const RUNTIME = 'msys-2.0.dll';
// The tables parsed, by their files' text; cleared whole when full.
const MAX_TABLES = 16;
// The fstab options msys2-runtime knows (mount.cc `oopts`); a line with any other is skipped.
const FSTAB_OPTIONS: ReadonlySet<string> = new Set(['acl', 'auto', 'binary', 'bind', 'cygexec', 'dos', 'exec', 'ihash', 'noacl', 'nosuid', 'notexec', 'nouser', 'override', 'posix=0', 'posix=1', 'sparse', 'text', 'user']);
/** Git for Windows' own `/etc/fstab`: the cygdrive prefix `/`, and `/tmp` on GetTempPathW's folder. */
const GIT_FSTAB = 'none / cygdrive binary,posix=0,noacl,user 0 0\nnone /tmp usertemp binary,posix=0,noacl 0 0\n';

/**
 * Where a mount lies in Windows: a folder; `temp`, the `/`-separated path below GetTempPathW's folder, which each environment
 * gives (a `usertemp` mount, or a `bind` into one); `unknown`, below an install folder the check cannot name.
 */
type Placement = { readonly folder: string } | { readonly temp: string } | { readonly unknown: true };

interface Mount {
  readonly posix: string;
  readonly native: Placement;
  /** `posix=0`: the POSIX path matches in any case, and so does the Windows folder when a Windows path is spelled. */
  readonly caseless: boolean;
  readonly system: boolean;
  readonly immutable: boolean;
}

/** Git Bash's mounts (msys2-runtime mount.cc `mount_info::init`), read from its own files. */
export interface GitBashMounts {
  readonly mounts: readonly Mount[];
  /** The cygdrive prefix, ending in `/`, below which a letter names a drive. */
  readonly cygdrive: string;
  /**
   * An fstab line may make the runtime start a Windows program as one of its own, which then gets its words unconverted under
   * MSYS's `wincmdln` (spawn.cc `av::setup`): a `cygexec` mount, or one with ACLs, where a program it cannot read counts as one.
   */
  readonly cygexec: boolean;
}

/** An fstab the check could not read, which the runtime may have read, so its mounts are unknown. */
export interface GitBashUnreadable {
  readonly unreadable: { readonly file: string; readonly error: string };
}

/** A Git Bash namespace (`gitBashNamespace`). */
export interface GitBashNamespace extends PathNamespace {
  /** `p` with the runtime's own links read: `/proc/self/root` as `/` and `/proc/cygdrive` as the cygdrive prefix. */
  unlinked(p: string): string;
  /** Whether `p`, without `..`, is one of the runtime's descriptor devices, which no root places and no file is. */
  isDevice(p: string): boolean;
  /**
   * Rooted POSIX path `p` without `..` as the runtime's `path_conv` hands it to a native program, `/`-separated with a trailing
   * `/` kept, a descriptor device as its `/proc/self/fd` link; undefined below the runtime's other virtual folders, or a mount it
   * cannot place.
   */
  argument(p: string): string | undefined;
  /** The Windows folders a walk of Windows folder `native` reaches besides it, the mounts below its spelling here; undefined where one cannot be placed. */
  mountsBelow(native: string): string[] | undefined;
  /** Whether a walk of Windows folder `native` reaches every drive, as the cygdrive folder lies at or below its spelling here. */
  reachesDrives(native: string): boolean;
  /**
   * Whether a walk of Windows folder `native` that follows links meets `/proc`'s links (a process's `cwd`, `root` and `fd`, the
   * NT namespace's), which lead anywhere: directly in it for `entries`, else at any depth. `/proc/registry` holds no link.
   */
  reachesProc(native: string, entries: boolean): boolean;
}

// Each install folder's table, by the text of its fstab and the user's fstab.
const tables = new Map<string, GitBashMounts>();

/**
 * The mounts of the Git Bash `bash` (a `bash.exe`), from the msys2 runtime beside it, in `usr\bin` for Git's `bin\bash.exe`, or
 * beside the program a Scoop shim's `.shim` file names. A bash of no runtime found so gets Git for Windows' default table over
 * an install folder the check cannot name (`mountTable` without a root). Every call reads the files again, since the agent may
 * write them, and a table is kept only by the text it was parsed from.
 */
export async function gitBashMounts(bash: string): Promise<GitBashMounts | GitBashUnreadable> {
  let runtime = await runtimeFolder(bash);
  if (runtime === undefined) {
    const text = await readText(`${bash.replace(/\.exe$/i, '')}.shim`);
    const target = typeof text === 'string' ? shimTarget(text) : undefined;
    if (target !== undefined) runtime = await runtimeFolder(target);
  }
  if (runtime === undefined) return DEFAULT_MOUNTS;
  // the runtime's own folder as GetFinalPathNameByHandleW gives it, two folders up (mm/cygheap.cc `init_installation_root`)
  const root = win32.dirname(win32.dirname(await fs.realpath(runtime)));
  const etc = win32.join(root, 'etc');
  const texts: string[] = [];
  for (const file of [win32.join(etc, 'fstab'), win32.join(etc, 'fstab.d', os.userInfo().username)]) {
    const text = await readText(file);
    if (typeof text !== 'string' && text !== null) return { unreadable: { file, error: text.error } };
    texts.push(text ?? '');
  }
  const key = JSON.stringify([root, ...texts]);
  const kept = tables.get(key);
  if (kept !== undefined) return kept;
  if (tables.size >= MAX_TABLES) tables.clear();
  const table = mountTable(root, texts[0]!, texts[1]!);
  tables.set(key, table);
  return table;
}

/** The folder holding the msys2 runtime `program` loads: its own, or for Git's `bin\bash.exe` wrapper the `usr\bin` beside it. */
async function runtimeFolder(program: string): Promise<string | undefined> {
  const folder = win32.dirname(program);
  for (const candidate of [folder, win32.join(win32.dirname(folder), 'usr', 'bin')]) {
    if (await fs.stat(win32.join(candidate, RUNTIME)).then((stat) => stat.isFile(), () => false)) return candidate;
  }
  return undefined;
}

/** The absolute `path` a Scoop shim's `.shim` text names, as the shim reads it. */
function shimTarget(text: string): string | undefined {
  const named = /^[ \t]*path[ \t]*=[ \t]*(.*?)[ \t]*\r?$/m.exec(text)?.[1]?.replace(/^"(.*)"$/, '$1');
  return named !== undefined && win32.isAbsolute(named) ? named : undefined;
}

/**
 * A file's text: null where it is missing (msys2's defaults apply), the error's code where it cannot be read, which
 * msys2-runtime might still read (mount.cc `from_fstab` opens it for backup).
 */
async function readText(file: string): Promise<string | null | { readonly error: string }> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return { error: code ?? (err instanceof Error ? err.message : String(err)) };
  }
}

/**
 * The mount table of install folder `root` (undefined: one the check cannot name): `/` on it, then `fstab`'s lines, `/bin` on
 * `usr\bin` unless fstab mounts `/bin`, then `userFstab`'s. A `bind` line is placed once, through the table read so far
 * (mount.cc `from_fstab_line`), so a later line never changes it.
 */
export function mountTable(root: string | undefined, fstab: string, userFstab: string): GitBashMounts {
  const under = (...parts: string[]): Placement => (root === undefined ? { unknown: true } : { folder: win32.join(win32.normalize(root), ...parts) });
  const mounts: Mount[] = [{ posix: '/', native: under(), caseless: false, system: true, immutable: true }];
  let cygdrive = '/cygdrive/';
  let cygexec = false;
  const add = (mount: Mount, override: boolean): void => {
    const at = mounts.findIndex((each) => each.posix === mount.posix);
    if (at < 0) mounts.push(mount);
    else if ((!mounts[at]!.system || mount.system) && (!mounts[at]!.immutable || override)) mounts[at] = { ...mount, immutable: mount.immutable || mounts[at]!.immutable };
  };
  const read = (text: string, user: boolean): void => {
    for (const line of text.split(/\r?\n/)) {
      const fields = line.replace(/^[ \t]+/, '').split(/[ \t]+/);
      const [nativeField = '', posixField] = fields;
      if (nativeField === '' || nativeField.startsWith('#') || posixField === undefined || posixField === '') continue;
      const posix = mountPoint(spaces(posixField));
      const native = spaces(nativeField);
      // a line of two fields ends at its POSIX path
      if (fields.length === 2) {
        const folder = nativeFolder(native);
        if (posix !== undefined && folder !== undefined) add({ posix, native: { folder }, caseless: true, system: true, immutable: false }, false);
        continue;
      }
      const [, , type = '', options = ''] = fields;
      if (type === '' || options === '' || posix === undefined) continue;
      const flags = options.split(',');
      if (!flags.every((flag) => FSTAB_OPTIONS.has(flag))) continue;
      let caseless = type === 'cygdrive';
      let system = !user;
      let acl = true;
      for (const flag of flags) {
        if (flag === 'posix=0') caseless = true;
        if (flag === 'posix=1') caseless = false;
        if (flag === 'user') system = false;
        if (flag === 'nouser' && !user) system = true;
        if (flag === 'acl' || flag === 'noacl') acl = flag === 'acl';
      }
      // a `bind` line without `noacl` may take the bound folder's flags, and counts as one with ACLs
      cygexec ||= acl || flags.includes('cygexec');
      if (type === 'cygdrive') {
        cygdrive = posix === '/' ? '/' : `${posix}/`;
        continue;
      }
      const override = flags.includes('override');
      if (type === 'usertemp') {
        add({ posix, native: { temp: '' }, caseless, system, immutable: true }, override);
        continue;
      }
      const bound = flags.includes('bind') ? mountPoint(native) : undefined;
      const folder = bound === undefined ? nativeFolder(native) : undefined;
      if (bound !== undefined) add({ posix, native: placement(bound, mounts, cygdrive), caseless, system, immutable: false }, override);
      else if (folder !== undefined) add({ posix, native: { folder }, caseless, system, immutable: false }, override);
    }
  };
  read(fstab, false);
  if (!mounts.some((mount) => mount.posix === '/bin')) mounts.push({ posix: '/bin', native: under('usr', 'bin'), caseless: false, system: true, immutable: false });
  read(userFstab, true);
  return { mounts, cygdrive, cygexec };
}

/** Git for Windows' default table over an install folder the check cannot name, whose `/` and `/bin` it cannot place. */
export const DEFAULT_MOUNTS: GitBashMounts = mountTable(undefined, GIT_FSTAB, '');

/** fstab's `\040`, a space. */
function spaces(field: string): string {
  return field.replaceAll('\\040', ' ');
}

/** An fstab POSIX path as a mount point, without `.`, `..` or a trailing `/`; undefined where the runtime refuses it. */
function mountPoint(field: string): string | undefined {
  if (!field.startsWith('/') || /^\/\/|^[A-Za-z]:/.test(field) || field.includes('\\')) return undefined;
  const normal = path.posix.normalize(field);
  return normal.length > 1 ? normal.replace(/\/+$/, '') : normal;
}

/** An fstab Windows path as a folder; undefined where it names no drive or share, which the runtime refuses. */
function nativeFolder(field: string): string | undefined {
  const drive = /^([A-Za-z]):[\\/]*$/.exec(field);
  if (drive) return `${drive[1]!.toUpperCase()}:\\`;
  if (!/^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(field)) return undefined;
  return win32.normalize(field.replace(/^[a-z]/, (letter) => letter.toUpperCase())).replace(/\\+$/, '');
}

/** Whether `p` is `prefix` or below it, as msys2-runtime's `path_prefix_p` compares; `/` holds every path but a `//` one. */
function atOrBelow(prefix: string, p: string, caseless: boolean, separator: string): boolean {
  const head = prefix.endsWith(separator) ? prefix.slice(0, -1) : prefix;
  if (head === '') return p.startsWith(separator) && !p.startsWith(separator + separator);
  const start = p.slice(0, head.length);
  return (caseless ? start.toLowerCase() === head.toLowerCase() : start === head) && (p.length === head.length || p[head.length] === separator);
}

/** `rest`, `/`-separated with `..` kept, below Windows folder `folder`. */
function below(folder: string, rest: string): string {
  const parts = rest.split('/').filter((part) => part !== '');
  if (parts.length === 0) return folder;
  return `${folder.endsWith('\\') ? folder : `${folder}\\`}${parts.join('\\')}`;
}

/**
 * An NT object path the runtime's `/proc/sys` opens, as Windows names it: a drive or share through `\??`, `\GLOBAL??` or
 * `\DosDevices`, any other object through `\\?\GLOBALROOT`.
 */
function ntObject(rest: string): string {
  const nt = rest.replaceAll('/', '\\');
  const dos = /^\\(?:\?\?|GLOBAL\?\?|DosDevices)\\([A-Za-z]:)(\\.*)?$/i.exec(nt);
  if (dos) return `${dos[1]!.toUpperCase()}${dos[2] ?? '\\'}`;
  const share = /^\\(?:\?\?|GLOBAL\?\?|DosDevices)\\UNC(\\.+)$/i.exec(nt);
  return share ? `\\${share[1]!}` : `\\\\?\\GLOBALROOT${nt === '' ? '\\' : nt}`;
}

/**
 * Where POSIX path `p`, without `.` or `..`, lies under `mounts` (mount.cc `conv_to_win32_path`): `/proc/sys` in the NT
 * namespace, a `//` path on its share, a letter below the cygdrive prefix on its drive, else below its deepest mount.
 */
function placement(p: string, mounts: readonly Mount[], cygdrive: string): Placement {
  if (/^\/proc\/sys(?=\/|$)/.test(p)) return { folder: ntObject(p.slice('/proc/sys'.length)) };
  if (p.startsWith('//')) return { folder: p.replaceAll('/', '\\') };
  if (atOrBelow(cygdrive, p, false, '/')) {
    const drive = /^([A-Za-z])(?=\/|$)(.*)$/.exec(p.slice(cygdrive.length));
    if (drive) return { folder: below(`${drive[1]!.toUpperCase()}:\\`, drive[2]!) };
  }
  // `/` is always mounted, so every other path lies below a mount
  let deepest = mounts[0]!;
  for (const mount of mounts) if (atOrBelow(mount.posix, p, mount.caseless, '/') && mount.posix.length > deepest.posix.length) deepest = mount;
  const rest = p.slice(deepest.posix === '/' ? 1 : deepest.posix.length);
  const { native } = deepest;
  if ('folder' in native) return { folder: below(native.folder, rest) };
  if ('temp' in native) return { temp: [native.temp, rest].filter((part) => part !== '').join('/') };
  return native;
}

/**
 * Git Bash's namespace where GetTempPathW gives `temp`: `native` is mount.cc `conv_to_win32_path` (deepest mount), undefined
 * below a mount it cannot place, `spelled` its `conv_to_posix_path` (`sort_by_longest_posix_name`, else the cygdrive
 * spelling); both keep a `..` as text.
 */
export function gitBashNamespace({ mounts, cygdrive }: GitBashMounts, temp: string | undefined): GitBashNamespace {
  const tempFolder = temp === undefined ? undefined : win32.resolve(temp).replace(/(?<!^[A-Za-z]:)\\+$/, '');
  const folderOf = (placed: Placement): string | undefined => {
    if ('folder' in placed) return placed.folder;
    return 'temp' in placed && tempFolder !== undefined ? below(tempFolder, placed.temp) : undefined;
  };
  const placed = mounts.map((mount) => ({ mount, folder: folderOf(mount.native) }));
  const cygdriveHead = cygdrive.slice(0, -1);
  const unlinked = (p: string): string => {
    if (/^\/proc\/self\/root(?=\/|$)/.test(p)) return `/${p.slice('/proc/self/root'.length).replace(/^\/+/, '')}`;
    if (/^\/proc\/cygdrive(?=\/|$)/.test(p)) return `${cygdriveHead}${p.slice('/proc/cygdrive'.length)}` || '/';
    return p;
  };
  const spelled = (native: string): string => {
    // a path already in this namespace, as a value the command assigns HOME may be
    if (!/^[A-Za-z]:|\\/.test(native)) return native;
    const windows = native.replaceAll('/', '\\');
    let best: { mount: Mount; folder: string } | undefined;
    for (const { mount, folder } of placed) {
      if (folder === undefined || !atOrBelow(folder, windows, mount.caseless, '\\')) continue;
      const gain = mount.posix.length - folder.length;
      if (best === undefined || gain > best.mount.posix.length - best.folder.length) best = { mount, folder };
    }
    if (best !== undefined) {
      const rest = windows.slice(best.folder.length).split('\\').filter((part) => part !== '').join('/');
      return rest === '' ? best.mount.posix : `${best.mount.posix === '/' ? '' : best.mount.posix}/${rest}`;
    }
    const drive = /^([A-Za-z]):\\?(.*)$/.exec(windows);
    if (drive) return `${cygdrive}${drive[1]!.toLowerCase()}${drive[2] === '' ? '' : `/${drive[2]!.split('\\').filter((part) => part !== '').join('/')}`}`;
    return windows.replaceAll('\\', '/');
  };
  const cygdriveFolder = cygdriveHead === '' ? '/' : cygdriveHead;
  const native = (p: string): string | undefined => folderOf(placement(unlinked(p), mounts, cygdrive));
  return {
    native,
    spelled,
    unlinked,
    isDevice: (p) => DESCRIPTOR_DEVICE.test(path.posix.normalize(unlinked(p))),
    argument: (p) => {
      const posix = path.posix.normalize(unlinked(p));
      if (posix === '/dev/null') return 'nul';
      const device = DESCRIPTOR_DEVICE.exec(posix);
      if (device !== null) return `/proc/self/fd/${device[1] === undefined ? device[2] : STANDARD_STREAMS.indexOf(device[1])}`;
      if (/^\/(?:proc|dev)(?:\/|$)/.test(posix)) return undefined;
      const folder = native(posix.length > 1 ? posix.replace(/\/+$/, '') : posix);
      if (folder === undefined) return undefined;
      const slashed = folder.replaceAll('\\', '/');
      return posix.endsWith('/') && !slashed.endsWith('/') ? `${slashed}/` : slashed;
    },
    mountsBelow: (native) => {
      const folder = spelled(native);
      const reached = placed.filter(({ mount }) => mount.posix !== folder && atOrBelow(folder, mount.posix, true, '/'));
      return reached.every((each) => each.folder !== undefined) ? reached.map((each) => each.folder!) : undefined;
    },
    reachesDrives: (native) => cygdriveHead !== '' && atOrBelow(spelled(native), cygdriveFolder, false, '/'),
    reachesProc: (native, entries) => {
      if (/^\\\\\?\\GLOBALROOT(?:\\|$)/i.test(native)) return true;
      const folder = spelled(native);
      if (atOrBelow('/proc', folder, false, '/')) return PROC_LINKS.test(folder);
      return !entries && atOrBelow(folder, '/proc', false, '/');
    },
  };
}

// The `/proc` folders that hold or are links leading anywhere (fhandler_process.cc, fhandler_procsys.cc): a process's folder,
// its `fd`, `cwd` and `root`, the NT namespace and the cygdrive link; a descriptor itself (`fd/0`) and `/proc/registry` are none.
const PROC_LINKS = /^\/proc(?:\/(?:sys|cygdrive)(?:\/.*)?|\/(?:\d+|self|thread-self)(?:\/task\/\d+)?(?:\/(?:fd|cwd(?:\/.*)?|root(?:\/.*)?))?)?$/;

const STANDARD_STREAMS = ['stdin', 'stdout', 'stderr'];
// The runtime's descriptor devices, links into `/proc/self/fd` whatever its root (devices.in), which open no file of their own.
const DESCRIPTOR_DEVICE = /^\/dev\/(?:(stdin|stdout|stderr)|fd\/(\d+))$|^\/dev\/null$/;
