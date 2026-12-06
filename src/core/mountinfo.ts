// The rows of a Linux /proc/self/mountinfo text (proc(5)): `id parent major:minor root mountPoint options [optional...] - type
// source superOptions`.

export interface MountRow {
  // the `st_dev` of the mounted file system's files, encoded from `major:minor` as glibc's makedev, which libuv's stat reports
  readonly device: bigint | undefined;
  // the folder of the mounted file system the mount shows
  readonly root: string;
  readonly mountPoint: string;
  readonly type: string;
  readonly source: string;
  readonly superOptions: string;
}

// mountinfo writes a space, tab, newline or backslash in a path as a three-digit octal escape
const unescapeMountPath = (text: string): string => text.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));

function deviceOf(field: string | undefined): bigint | undefined {
  const parts = /^(\d+):(\d+)$/.exec(field ?? '');
  if (parts === null) return undefined;
  const [major, minor] = [BigInt(parts[1]!), BigInt(parts[2]!)];
  return ((major & 0xfffff000n) << 32n) | ((major & 0xfffn) << 8n) | ((minor & 0xffffff00n) << 12n) | (minor & 0xffn);
}

/** The rows of a mountinfo text that name a mount point and a type, in the text's order. */
export function mountRows(mountinfo: string): MountRow[] {
  const rows: MountRow[] = [];
  for (const line of mountinfo.split('\n')) {
    const separator = line.indexOf(' - ');
    if (separator < 0) continue;
    const fields = line.slice(0, separator).split(' ');
    const [type, source, ...superOptions] = line.slice(separator + 3).split(' ');
    if (fields[3] === undefined || fields[4] === undefined || type === undefined || type === '') continue;
    rows.push({ device: deviceOf(fields[2]), root: unescapeMountPath(fields[3]), mountPoint: unescapeMountPath(fields[4]), type, source: unescapeMountPath(source ?? ''), superOptions: superOptions.join(' ') });
  }
  return rows;
}

// Linux file systems served from outside this system, whose changes made there inotify never sees: systemd's fstype_is_network
// list, each also as a FUSE client's `fuse.<name>`, with WSL's and VMs' shares and the FUSE clients of object stores and cluster
// file systems.
export const NETWORK_FS: RegExp = /^(?:(?:fuse\.)?(?:nfs4?|cifs|smb3?|smbfs|ncpfs|ncp|afs|ceph|glusterfs|gfs2?|ocfs2|pvfs2|lustre|gpfs|beegfs|davfs|sshfs)|9p|virtiofs|fuse\.(?:rclone|s3fs|gcsfuse|juicefs|gvfsd-fuse|ceph-fuse))$/;

/** The deepest of `rows` holding Linux path `p`; a later row over the same mount point hides the earlier one. */
export function holdingMount(p: string, rows: readonly MountRow[]): MountRow | undefined {
  let held: MountRow | undefined;
  for (const row of rows) {
    const holds = row.mountPoint === '/' || p === row.mountPoint || p.startsWith(`${row.mountPoint}/`);
    if (holds && (held === undefined || row.mountPoint.length >= held.mountPoint.length)) held = row;
  }
  return held;
}

/** Why the file system `row` mounts lies on another computer (`NETWORK_FS`); undefined where it is local or no row holds a path. */
export const networkMount = (row: MountRow | undefined): string | undefined => (row !== undefined && NETWORK_FS.test(row.type) ? `on a ${row.type} mount` : undefined);

/**
 * Why reaching Linux path `p` may reach another computer, with the device of the mount holding it: a network file system, or an
 * automount not mounted yet that a lookup of `p` would mount from elsewhere; undefined where the mount holding `p` is this
 * computer's. An indirect map's own folder mounts nothing, and a mount below or over an automount holds what lies there.
 */
export function remoteMountAt(p: string, rows: readonly MountRow[]): { readonly reason: string; readonly device: bigint | undefined } | undefined {
  const held = holdingMount(p, rows);
  if (held?.type === 'autofs') {
    // statx without AT_NO_AUTOMOUNT, as libuv calls it, mounts a direct map's folder itself
    const ownFolder = p === held.mountPoint && held.superOptions.split(',').includes('indirect');
    return ownFolder ? undefined : { reason: 'on an autofs mount', device: held.device };
  }
  const reason = networkMount(held);
  return reason === undefined ? undefined : { reason, device: held?.device };
}

// WSL 2 serves a drive over 9p as the drvfs share; its virtiofs mode tags a drive drvfs, or drvfsa for an elevated process
// (WSL's lxinitshared.h LX_INIT_DRVFS_VIRTIO_TAG, LX_INIT_DRVFS_ADMIN_VIRTIO_TAG)
function isWindowsDrive(row: MountRow): boolean {
  if (row.type === 'drvfs') return true;
  if (row.type === '9p') return row.superOptions.split(/[,;]/).includes('aname=drvfs');
  return row.type === 'virtiofs' && (row.source === 'drvfs' || row.source === 'drvfsa');
}

export interface WindowsDriveMount {
  readonly mountPoint: string;
  // the drive's folder the mount point shows, as segments below the drive's root
  readonly prefix: readonly string[];
  // the drive's letter, lower case, where the mount names it (9p, drvfs); a virtiofs mount names only its tag
  readonly drive?: string;
}

const driveFolder = (path: string | undefined): string[] | undefined => {
  const drive = path === undefined ? undefined : /^[A-Za-z]:(?:\\(.*))?$/s.exec(path);
  return drive ? (drive[1] ?? '').split('\\').filter(Boolean) : undefined;
};

// 9p names the drive folder in its aname's `path=`, which it writes unescaped; drvfs in its source; virtiofs only by its tag,
// so a virtiofs mount of a drive's subfolder reads as the drive's root. A folder that cannot be read is the drive's root.
const drivePath = (row: MountRow): string | undefined => (row.type === '9p' ? row.superOptions.split(/[,;]/).find((option) => option.startsWith('path='))?.slice(5) : row.type === 'drvfs' ? row.source : undefined);

function drivePrefix(row: MountRow): string[] {
  return [...(driveFolder(drivePath(row)) ?? []), ...row.root.split('/').filter(Boolean)];
}

/** The Windows drive a mountinfo row mounts, with the drive folder it shows; undefined for any other file system. */
export function windowsDriveMount(row: MountRow): WindowsDriveMount | undefined {
  if (!isWindowsDrive(row)) return undefined;
  const letter = /^([A-Za-z]):/.exec(drivePath(row) ?? '')?.[1];
  return { mountPoint: row.mountPoint, prefix: drivePrefix(row), ...(letter !== undefined ? { drive: letter.toLowerCase() } : {}) };
}

/** The Windows drives a WSL distro's mountinfo lists (WSL 1's drvfs, WSL 2's 9p and virtiofs), with the drive folder each shows. */
export function windowsDriveMounts(mountinfo: string): WindowsDriveMount[] {
  return mountRows(mountinfo).flatMap((row) => windowsDriveMount(row) ?? []);
}
