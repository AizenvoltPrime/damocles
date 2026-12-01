// The link locations a WSL 2 distribution's core asks this computer for, for folders on a Windows drive (docs/link-index.md
// "Folders on a Windows drive").

/** The daemon and client feature of user.links.sync and user.links.release. */
export const WINDOWS_LINKS_FEATURE = 'user.links';

// Link locations one answer carries at most, and their characters together; past either the folder is validated at each use.
export const MAX_WINDOWS_LINKS = 100_000;
export const MAX_WINDOWS_LINK_CHARS: number = 16 * 1024 * 1024;
// Folders one attach may have this computer index at once, each holding one watch.
export const MAX_WINDOWS_LINK_FOLDERS = 64;

/** A folder on a drive of this computer: its drive letter, lower case, and its path below the drive's root in Windows' names, `/`-separated, '' for the root. */
export interface WindowsLinksFolder {
  readonly drive: string;
  readonly folder: string;
}

export interface WindowsLinksRequest extends WindowsLinksFolder {
  /** The digest of the last answer the asker holds; an answer with the same digest carries no paths. */
  readonly known?: string;
}

export interface WindowsLinksAnswer {
  /** SHA-256 of the locations, in hex. */
  readonly digest: string;
  /** Every symbolic link, junction and other reparse point below the folder, as `/`-separated paths below it, in Windows' names; absent when the digest is `known`. */
  readonly paths?: readonly string[];
}

export const WINDOWS_LINKS_DIGEST: RegExp = /^[0-9a-f]{64}$/;
export const WINDOWS_DRIVE_LETTER: RegExp = /^[a-z]$/;

// Characters a Windows name cannot hold, which WSL's drive mounts store as U+F000 plus the character (measured with WSL 2's 9p mount).
const unnameable = (c: string): boolean => (c.length === 1 && c.charCodeAt(0) < 0x20) || '"*:<>?\\|'.includes(c);
const STORED_UNNAMEABLE = /[\uf001-\uf01f\uf022\uf02a\uf03a\uf03c\uf03e\uf03f\uf05c\uf07c]/g;

/** A Linux name on a Windows drive mount as Windows stores it. */
export function windowsName(name: string): string {
  return [...name].map((c) => (c !== '\u0000' && unnameable(c) ? String.fromCharCode(0xf000 + c.charCodeAt(0)) : c)).join('');
}

/** A name Windows lists as a Linux process on the drive mount reads it. */
export function linuxName(name: string): string {
  return name.replace(STORED_UNNAMEABLE, (c) => String.fromCharCode(c.charCodeAt(0) - 0xf000));
}

/** Whether `relative` is a path below a folder: names joined by `/`, none empty, `.` or `..`, none holding a separator, a NUL or a character Windows cannot name. */
export function isWindowsRelativePath(relative: string): boolean {
  return relative !== '' && relative.split('/').every((name) => name !== '' && name !== '.' && name !== '..' && ![...name].some(unnameable));
}

/** The Windows path of `request`'s folder (`C:\Users\me\proj`), or undefined where it names none. */
export function windowsFolderPath({ drive, folder }: WindowsLinksFolder): string | undefined {
  if (!WINDOWS_DRIVE_LETTER.test(drive)) return undefined;
  if (folder !== '' && !isWindowsRelativePath(folder)) return undefined;
  return `${drive.toUpperCase()}:\\${folder.split('/').join('\\')}`;
}
