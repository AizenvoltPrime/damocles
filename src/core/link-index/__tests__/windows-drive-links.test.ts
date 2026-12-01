import { describe, expect, it, vi } from 'vitest';
import type { RemoteHost } from '../../../platform/remote-host';
import { isWindowsRelativePath, linuxName, windowsFolderPath, windowsName, WINDOWS_LINKS_FEATURE, type WindowsLinksAnswer, type WindowsLinksRequest } from '../../../shared/windows-links';
import { automountRoot, windowsDriveFolder, windowsDriveLinks } from '..';

// rows as WSL 2 (Ubuntu-24.04, kernel 6.18) lists them
const MOUNTINFO = [
  '22 1 8:48 / / rw,relatime - ext4 /dev/sdd rw,discard,errors=remount-ro,data=ordered',
  '411 22 0:117 / /mnt/c rw,noatime - 9p C:\\134 rw,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,cache=0x5,access=client,msize=65536,trans=fd,rfd=6,wfd=6',
  '412 22 0:118 / /mnt/d rw,noatime - 9p D:\\134 rw,aname=drvfs;path=D:\\;uid=1000;gid=1000;symlinkroot=/mnt/,cache=0x5,access=client,msize=65536,trans=fd,rfd=6,wfd=6',
  '1693 22 0:242 / /Docker/host rw,noatime - 9p C:\\134Program\\040Files\\134Docker rw,aname=drvfs;path=C:\\Program Files\\Docker;symlinkroot=/mnt/,cache=0x5,access=client,msize=65536,trans=fd,rfd=3,wfd=3',
  '1700 22 0:250 / /windir/e rw,noatime - 9p E:\\134 rw,aname=drvfs;path=E:\\;symlinkroot=/windir/,cache=0x5,access=client,trans=fd,rfd=3,wfd=3',
  '1701 411 0:251 / /mnt/c/proj/mounted rw,relatime - tmpfs tmpfs rw',
  '1702 22 0:252 / /mnt/v rw,relatime - virtiofs drvfs rw',
  '1703 22 0:253 / /mnt/x rw,noatime - 9p D:\\134 rw,aname=drvfs;path=D:\\;symlinkroot=/mnt/,trans=fd,rfd=3,wfd=3',
].join('\n');

describe('windowsDriveFolder', () => {
  it('maps a folder on a drive mounted at the automount root to the drive and its Windows names', () => {
    expect(windowsDriveFolder('/mnt/c/Users/me/proj', MOUNTINFO, '/mnt/')).toEqual({ drive: 'c', folder: 'Users/me/proj' });
    expect(windowsDriveFolder('/mnt/d', MOUNTINFO, '/mnt/')).toEqual({ drive: 'd', folder: '' });
    expect(windowsDriveFolder('/mnt/c/a/co:lon', MOUNTINFO, '/mnt/')).toEqual({ drive: 'c', folder: 'a/co\uf03alon' });
    expect(windowsDriveFolder('/windir/e/src', MOUNTINFO, '/windir/')).toEqual({ drive: 'e', folder: 'src' });
  });

  it('places nothing off a whole drive at its automount place, or with a file system mounted below it', () => {
    expect(windowsDriveFolder('/home/me/proj', MOUNTINFO, '/mnt/')).toBeUndefined();
    // a drive's subfolder mounted elsewhere
    expect(windowsDriveFolder('/Docker/host/x', MOUNTINFO, '/mnt/')).toBeUndefined();
    // a drive away from the automount root wsl.conf names
    expect(windowsDriveFolder('/windir/e/src', MOUNTINFO, '/mnt/')).toBeUndefined();
    expect(windowsDriveFolder('/mnt/c/proj', MOUNTINFO, '/mnt/')).toBeUndefined();
    expect(windowsDriveFolder('/mnt/c/proj/mounted/x', MOUNTINFO, '/mnt/')).toBeUndefined();
    // virtiofs names no drive letter
    expect(windowsDriveFolder('/mnt/v/x', MOUNTINFO, '/mnt/')).toBeUndefined();
    // the letter of the mount point is not the drive it mounts
    expect(windowsDriveFolder('/mnt/x/y', MOUNTINFO, '/mnt/')).toBeUndefined();
  });

  it('reads the automount root from wsl.conf', () => {
    expect(automountRoot('')).toBe('/mnt/');
    expect(automountRoot('[boot]\nsystemd=true\n')).toBe('/mnt/');
    expect(automountRoot('[automount]\r\nenabled = true\r\nroot = /windir # where drives go\r\n')).toBe('/windir/');
    expect(automountRoot('[automount]\nroot="/w/"\n[network]\nroot=/x\n')).toBe('/w/');
    expect(automountRoot('[automount]\nroot=relative\n')).toBe('/mnt/');
  });

  it('maps the names WSL stores in private-use characters both ways', () => {
    expect(windowsName('a:b*c?')).toBe('a\uf03ab\uf02ac\uf03f');
    expect(linuxName('a\uf03ab\uf02ac\uf03f')).toBe('a:b*c?');
    expect(linuxName('plain\uf0a0')).toBe('plain\uf0a0');
  });

  it('names a Windows folder only for a drive letter and names below its root', () => {
    expect(windowsFolderPath({ drive: 'c', folder: 'Users/me' })).toBe('C:\\Users\\me');
    expect(windowsFolderPath({ drive: 'c', folder: '' })).toBe('C:\\');
    expect(windowsFolderPath({ drive: 'cc', folder: 'x' })).toBeUndefined();
    expect(windowsFolderPath({ drive: 'c', folder: 'a/../b' })).toBeUndefined();
    expect(windowsFolderPath({ drive: 'c', folder: '/a' })).toBeUndefined();
    expect(windowsFolderPath({ drive: 'c', folder: 'a\\b' })).toBeUndefined();
    expect(windowsFolderPath({ drive: 'c', folder: 'a:b' })).toBeUndefined();
    expect(isWindowsRelativePath('a/./b')).toBe(false);
  });
});

const DIGEST = 'a'.repeat(64);

function fakeHost(features: Record<string, readonly string[]>, answer: (clientId: string, request: WindowsLinksRequest) => Promise<WindowsLinksAnswer>) {
  const windowsLinks = vi.fn((clientId: string, request: WindowsLinksRequest) => answer(clientId, request));
  const windowsLinksRelease = vi.fn(async () => undefined);
  const host = {
    clients: { attachedClients: () => Object.keys(features), features: (clientId: string) => features[clientId] },
    windowsLinks,
    windowsLinksRelease,
  } as unknown as Pick<RemoteHost, 'clients' | 'windowsLinks' | 'windowsLinksRelease'>;
  return { host, windowsLinks, windowsLinksRelease };
}

const wsl = async () => ({ mountinfo: MOUNTINFO, wslConf: '' });

describe('windowsDriveLinks', () => {
  it('asks only an app that lists the feature, the one that answered last first, and maps the names it answers', async () => {
    const { host, windowsLinks, windowsLinksRelease } = fakeHost({ old: [], ssh: [WINDOWS_LINKS_FEATURE], here: [WINDOWS_LINKS_FEATURE] }, async (clientId) => {
      if (clientId === 'ssh') throw new Error('Only a WSL distribution of this computer may ask');
      return { digest: DIGEST, paths: ['node_modules/a', 'b/co\uf03alon'] };
    });
    const folder = await windowsDriveLinks(host, () => undefined, wsl).place('/mnt/c/proj2');
    expect(await folder!.sync(undefined)).toEqual({ digest: DIGEST, paths: ['node_modules/a', 'b/co:lon'] });
    expect(windowsLinks.mock.calls.map(([clientId]) => clientId)).toEqual(['ssh', 'here']);
    expect(windowsLinks.mock.calls[1]![1]).toEqual({ drive: 'c', folder: 'proj2' });
    windowsLinks.mockClear();
    await folder!.sync(DIGEST).catch(() => undefined);
    expect(windowsLinks.mock.calls.map(([clientId, request]) => [clientId, request.known])).toEqual([['here', DIGEST]]);
    folder!.release();
    expect(windowsLinksRelease).toHaveBeenCalledWith('here', { drive: 'c', folder: 'proj2' });
  });

  it('places no folder off a Windows drive, and has no answer with no app attached that answers', async () => {
    const { host } = fakeHost({ old: [] }, async () => ({ digest: DIGEST, paths: [] }));
    const source = windowsDriveLinks(host, () => undefined, wsl);
    expect(await source.place('/home/me/proj')).toBeUndefined();
    expect(await windowsDriveLinks(host, () => undefined, async () => undefined).place('/mnt/c/proj2')).toBeUndefined();
    await expect((await source.place('/mnt/c/proj2'))!.sync(undefined)).rejects.toThrow(/no app/);
  });

  it('has no answer once a file system is mounted below the folder, which the Windows side never sees', async () => {
    let mountinfo = MOUNTINFO;
    const { host, windowsLinks } = fakeHost({ here: [WINDOWS_LINKS_FEATURE] }, async () => ({ digest: DIGEST, paths: [] }));
    const folder = (await windowsDriveLinks(host, () => undefined, async () => ({ mountinfo, wslConf: '' })).place('/mnt/c/proj2'))!;
    expect(await folder.sync(undefined)).toEqual({ digest: DIGEST, paths: [] });
    mountinfo = `${MOUNTINFO}\n1800 411 0:300 / /mnt/c/proj2/fuse rw,relatime - fuse.sshfs remote:/x rw`;
    windowsLinks.mockClear();
    await expect(folder.sync(DIGEST)).rejects.toThrow(/mounted below/);
    expect(windowsLinks).not.toHaveBeenCalled();
  });

  it('releases the folder on every app it asked, also one whose ask was still on its way', async () => {
    let answerLate: (() => void) | undefined;
    const { host, windowsLinksRelease } = fakeHost({ refusing: [WINDOWS_LINKS_FEATURE], late: [WINDOWS_LINKS_FEATURE] }, async (clientId) => {
      if (clientId === 'refusing') throw new Error('still being indexed');
      await new Promise<void>((resolve) => (answerLate = resolve));
      return { digest: DIGEST, paths: [] };
    });
    const folder = (await windowsDriveLinks(host, () => undefined, wsl).place('/mnt/c/proj2'))!;
    const asking = folder.sync(undefined);
    await vi.waitFor(() => expect(answerLate).toBeDefined());
    const released = (): unknown[] => windowsLinksRelease.mock.calls.map((call) => (call as unknown[])[0]).sort();
    folder.release();
    expect(released()).toEqual(['late', 'refusing']);
    answerLate!();
    await expect(asking).rejects.toThrow(/released/);
    // the late app took the folder after its release, so it is released again
    expect(released()).toEqual(['late', 'late', 'refusing']);
  });

  it('refuses an answer naming a path outside the folder, or a changed digest without its paths', async () => {
    const answers: WindowsLinksAnswer[] = [{ digest: DIGEST, paths: ['../escape'] }, { digest: DIGEST }, { digest: 'nope', paths: [] }];
    const { host } = fakeHost({ here: [WINDOWS_LINKS_FEATURE] }, async () => answers.shift()!);
    const folder = (await windowsDriveLinks(host, () => undefined, wsl).place('/mnt/c/proj2'))!;
    await expect(folder.sync(undefined)).rejects.toThrow(/below its folder/);
    await expect(folder.sync(undefined)).rejects.toThrow(/without their paths/);
    await expect(folder.sync(undefined)).rejects.toThrow(/digest/);
  });
});
