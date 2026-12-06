import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isWholeFileSystemMount, readMountInfo } from '../mount-points';

// /proc/self/mountinfo of a WSL distro running a dev container: the root file system, procfs, Windows' C: drive (9p, a whole
// drive), a project bind-mounted from a subfolder of the distro's disk, an ext4 disk mounted whole at a path with a space (with
// optional fields), a bind of a whole file system's root, drvfs mounts of a drive's folder and of a drive, Docker Desktop's 9p
// mount of a drive's folder, and a folder of the disk bind-mounted over a whole-disk mount point.
const MOUNTINFO = [
  '24 1 8:48 / / rw,relatime shared:1 - ext4 /dev/sdd rw,discard,errors=remount-ro',
  '25 24 0:22 / /proc rw,nosuid,nodev,noexec,relatime shared:12 - proc proc rw',
  '81 24 0:63 / /mnt/c rw,noatime - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000',
  '412 24 8:48 /home/ada/src/shop /workspaces/shop rw,relatime master:1 - ext4 /dev/sdd rw',
  '413 24 8:64 / /media/ada/Backup\\040Disk rw,relatime shared:40 master:2 propagate_from:2 - ext4 /dev/sde1 rw',
  '414 24 8:48 / /srv/host rw,relatime - ext4 /dev/sdd rw',
  '415 24 0:5 / /mnt/proj rw,noatime - drvfs C:\\134work\\134proj rw,uid=1000',
  '416 24 0:5 / /mnt/d rw,noatime - drvfs D:\\134 rw,uid=1000',
  '417 24 0:90 / /Docker/host rw,noatime shared:1 master:2 - 9p C:\\134Program\\040Files\\134Docker rw,aname=drvfs;path=C:\\Program Files\\Docker;uid=1000',
  '418 24 8:64 / /mnt/data rw,relatime - ext4 /dev/sdf1 rw',
  '419 418 8:48 /home/ada/data /mnt/data rw,relatime - ext4 /dev/sdd rw',
].join('\n') + '\n';

describe('the Linux mount table', () => {
  const read = (): string => MOUNTINFO;

  it('calls a mount point whose root is its file system root a whole file system', () => {
    expect(isWholeFileSystemMount(['/mnt/c'], 'linux', read)).toBe(true);
    expect(isWholeFileSystemMount(['/mnt/d'], 'linux', read)).toBe(true);
    expect(isWholeFileSystemMount(['/media/ada/Backup Disk'], 'linux', read)).toBe(true);
    expect(isWholeFileSystemMount(['/srv/host'], 'linux', read)).toBe(true);
    expect(isWholeFileSystemMount(['/proc'], 'linux', read)).toBe(true);
    expect(isWholeFileSystemMount(['/workspaces/shop', '/mnt/c'], 'linux', read)).toBe(true);
  });

  it('calls a bind mount of a subfolder, a Windows drive mount of a drive folder, a folder below a mount point and a covered mount point none', () => {
    expect(isWholeFileSystemMount(['/workspaces/shop'], 'linux', read)).toBe(false);
    expect(isWholeFileSystemMount(['/mnt/proj'], 'linux', read)).toBe(false);
    expect(isWholeFileSystemMount(['/Docker/host'], 'linux', read)).toBe(false);
    expect(isWholeFileSystemMount(['/mnt/c/Users/ada/shop'], 'linux', read)).toBe(false);
    expect(isWholeFileSystemMount(['/mnt'], 'linux', read)).toBe(false);
    expect(isWholeFileSystemMount(['/media/ada/Backup\\040Disk'], 'linux', read)).toBe(false);
    expect(isWholeFileSystemMount(['/mnt/data'], 'linux', read)).toBe(false);
  });

  it('reads the table once per question', () => {
    const counted = vi.fn(read);
    isWholeFileSystemMount(['/workspaces/shop', '/home/ada/src/shop'], 'linux', counted);
    expect(counted).toHaveBeenCalledTimes(1);
  });

  it('reads a table the system lacks or refuses as no mount, which leaves the folder checkpointed, and throws on any other failure', () => {
    expect(isWholeFileSystemMount(['/mnt/c'], 'linux', () => undefined)).toBe(false);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mountinfo-'));
    try {
      expect(readMountInfo(path.join(folder, 'mountinfo'))).toBeUndefined();
      expect(() => readMountInfo(folder)).toThrow();
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('macOS volumes', () => {
  it('calls a folder directly under /Volumes a volume, and nothing else, without reading a table', () => {
    const read = vi.fn(() => MOUNTINFO);
    expect(isWholeFileSystemMount(['/Volumes/Backup'], 'darwin', read)).toBe(true);
    expect(isWholeFileSystemMount(['/Users/ada/shop', '/Volumes/Backup'], 'darwin', read)).toBe(true);
    expect(isWholeFileSystemMount(['/Volumes'], 'darwin', read)).toBe(false);
    expect(isWholeFileSystemMount(['/Volumes/Backup/shop'], 'darwin', read)).toBe(false);
    expect(isWholeFileSystemMount(['/mnt/c'], 'darwin', read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('other platforms', () => {
  it('read no mount table: a drive root is placed by its path', () => {
    const read = vi.fn(() => MOUNTINFO);
    expect(isWholeFileSystemMount(['/mnt/c'], 'win32', read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});
