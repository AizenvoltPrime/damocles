import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { namespaceWalk, type PathNamespace, type PathQueries } from '../../canonical-path';
import { gitBashMounts, gitBashNamespace, mountTable } from '../git-bash-mounts';
import { GIT_FSTAB } from './git-bash-fixture';
const ROOT = 'C:\\Program Files\\Git';
const SHORT_TEMP = 'C:\\Users\\ALICEL~1\\AppData\\Local\\Temp';
const LONG_TEMP = 'C:\\Users\\alicelongname\\AppData\\Local\\Temp';

/** Reads where every folder resolves to itself but the 8.3 home, as Windows' final path gives it. */
const reads = { realpath: (p: string) => p.replace('ALICEL~1', 'alicelongname') } as unknown as PathQueries;

/** `p` as the runtime walks it, as a Windows path; undefined where the namespace cannot place it. */
const walked = (p: string, namespace: PathNamespace): string | undefined => {
  const spelled = namespaceWalk(p, reads, namespace);
  return spelled === undefined ? undefined : namespace.native(spelled);
};

describe('Git Bash\'s mount table, as msys2-runtime 3.6 reads and applies it', () => {
  const git = gitBashNamespace(mountTable(ROOT, GIT_FSTAB, ''), SHORT_TEMP);

  it('places a POSIX path below its deepest mount, a cygdrive letter on its drive, and /proc/sys in the NT namespace', () => {
    const native: Record<string, string> = {
      '/': ROOT,
      '/etc/hosts': `${ROOT}\\etc\\hosts`,
      '/bin/x': `${ROOT}\\usr\\bin\\x`,
      '/usr/bin/x': `${ROOT}\\usr\\bin\\x`,
      // `/bin` is case-sensitive, `/tmp` and the drives take `posix=0`
      '/BIN/x': `${ROOT}\\BIN\\x`,
      '/TMP/x': `${SHORT_TEMP}\\x`,
      '/C/Users': 'C:\\Users',
      '/c': 'C:\\',
      '/q/../tmp/y': 'Q:\\..\\tmp\\y',
      '/cygdrive/c/x': `${ROOT}\\cygdrive\\c\\x`,
      '/mnt/c/x': `${ROOT}\\mnt\\c\\x`,
      '/proc/cygdrive/c/x': 'C:\\x',
      '/proc/self/root/etc': `${ROOT}\\etc`,
      '/proc/sys/??/C:/x': 'C:\\x',
      '/proc/sys/GLOBAL??/UNC/host/share/x': '\\\\host\\share\\x',
      '/proc/sys/Device/HarddiskVolume3/x': '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\x',
      '/tmp/../../..': `${SHORT_TEMP}\\..\\..\\..`,
    };
    expect(Object.fromEntries(Object.keys(native).map((p) => [p, git.native(p)]))).toEqual(native);
  });

  it('spells a Windows path through the mount giving the longest POSIX path over its folder, else below the cygdrive prefix', () => {
    const spelled: Record<string, string> = {
      [ROOT]: '/',
      [`${ROOT}\\usr\\bin`]: '/usr/bin',
      [SHORT_TEMP]: '/tmp',
      [`${SHORT_TEMP}\\x`]: '/tmp/x',
      [LONG_TEMP]: '/c/Users/alicelongname/AppData/Local/Temp',
      'C:\\': '/c',
      'D:\\work\\a': '/d/work/a',
      '/c/already': '/c/already',
    };
    expect(Object.fromEntries(Object.keys(spelled).map((p) => [p, git.spelled(p)]))).toEqual(spelled);
  });

  it('walks `..` through the folder each prefix resolves to, keeping a mount point\'s own spelling where it resolves to itself', () => {
    const walk = (p: string, namespace = git): string | undefined => walked(p, namespace);
    expect(walk('/bin/..')).toBe(ROOT);
    expect(walk('/etc/../tmp')).toBe(SHORT_TEMP);
    expect(walk('/c/..')).toBe(ROOT);
    // the mount's 8.3 spelling resolves to another one, whose parent is a Windows folder
    expect(walk('/tmp/../../../.npmrc')).toBe('C:\\Users\\alicelongname\\.npmrc');
    expect(walk('/tmp/../../../.npmrc', gitBashNamespace(mountTable(ROOT, GIT_FSTAB, ''), LONG_TEMP))).toBe(`${ROOT}\\.npmrc`);
  });

  it('reads fstab as the runtime does: its cygdrive prefix, case options, overrides, binds, and the user\'s file under the system\'s', () => {
    const fstab = [
      '# a comment',
      'none /cygdrive cygdrive binary,posix=0 0 0',
      'D:/data /data ntfs binary,posix=1 0 0',
      'D:/other /other ntfs binary,nosuchoption 0 0',
      'D:/root / ntfs binary 0 0',
      'E:/two\\040words /two',
      '/data/x /bound ntfs bind 0 0',
    ].join('\n');
    const namespace = gitBashNamespace(mountTable(ROOT, fstab, 'F:/mine /data ntfs binary 0 0\nF:/mine /mine ntfs binary 0 0\n'), undefined);
    const native: Record<string, string> = {
      '/c/x': `${ROOT}\\c\\x`,
      '/cygdrive/c/x': 'C:\\x',
      '/data/x': 'D:\\data\\x',
      '/DATA/x': `${ROOT}\\DATA\\x`,
      '/other/x': `${ROOT}\\other\\x`,
      '/etc': `${ROOT}\\etc`,
      '/TWO/x': 'E:\\two words\\x',
      '/bound/y': 'D:\\data\\x\\y',
      '/mine/x': 'F:\\mine\\x',
      '/tmp/x': `${ROOT}\\tmp\\x`,
    };
    expect(Object.fromEntries(Object.keys(native).map((p) => [p, namespace.native(p)]))).toEqual(native);
  });

  it('places each bind once, through the lines read before it, so a long chain of binds and two bound to each other resolve at once', () => {
    const chain = Array.from({ length: 24 }, (_, k) => `/b${k} /b${k + 1} ntfs bind 0 0`);
    const fstab = ['D:/data /b0 ntfs binary 0 0', ...chain, '/cycle /loop ntfs bind 0 0', '/loop /cycle ntfs bind 0 0'].join('\n');
    const namespace = gitBashNamespace(mountTable(ROOT, fstab, ''), undefined);
    expect(namespace.native('/b24/z')).toBe('D:\\data\\z');
    // `/loop` binds `/cycle` before any line mounts it, so the folder `/` holds there, and `/cycle` then binds where `/loop` leads
    expect(namespace.native('/loop/z')).toBe(`${ROOT}\\cycle\\z`);
    expect(namespace.native('/cycle/z')).toBe(`${ROOT}\\cycle\\z`);
  });

  it('reaches the mounts below a folder a walk names, and every drive where the cygdrive folder lies below it', () => {
    expect(git.mountsBelow(ROOT)?.sort()).toEqual([`${ROOT}\\usr\\bin`, SHORT_TEMP]);
    expect(git.mountsBelow(`${ROOT}\\usr`)).toEqual([]);
    expect(git.reachesDrives(ROOT)).toBe(false);
    const cygdrive = gitBashNamespace(mountTable(ROOT, 'none /cygdrive cygdrive binary,posix=0 0 0\n', ''), undefined);
    expect(cygdrive.reachesDrives(ROOT)).toBe(true);
    expect(cygdrive.reachesDrives(`${ROOT}\\etc`)).toBe(false);
  });
});

describe.runIf(process.platform === 'win32')('the mounts of the bash a chat runs', () => {
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gbm-')));
  afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const file = (p: string, text = ''): string => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };

  it('reads the runtime beside bash, in usr\\bin for Git\'s bin\\bash.exe, and beside the program a Scoop shim names', async () => {
    const root = path.join(scratch, 'git');
    for (const name of ['msys-2.0.dll', 'bash.exe']) file(path.join(root, 'usr', 'bin', name));
    file(path.join(root, 'bin', 'bash.exe'));
    file(path.join(root, 'etc', 'fstab'), GIT_FSTAB);
    const shim = file(path.join(scratch, 'shims', 'bash.exe'));
    file(path.join(scratch, 'shims', 'bash.shim'), `path = "${path.join(root, 'bin', 'bash.exe')}"\r\nargs = --login\r\n`);
    for (const bash of [path.join(root, 'usr', 'bin', 'bash.exe'), path.join(root, 'bin', 'bash.exe'), shim]) {
      expect(gitBashNamespace(await gitBashMounts(bash), SHORT_TEMP).native('/etc/fstab')).toBe(path.join(root, 'etc', 'fstab'));
    }
  });

  it('gives a bash whose runtime it cannot find Git\'s default table, which places drives and /tmp but nothing below the install folder', async () => {
    const namespace = gitBashNamespace(await gitBashMounts(file(path.join(scratch, 'other', 'bash.exe'))), SHORT_TEMP);
    expect(['/c/x', '/tmp/x', '/etc/hosts', '/bin/x', '/'].map((p) => namespace.native(p))).toEqual(['C:\\x', `${SHORT_TEMP}\\x`, undefined, undefined, undefined]);
    expect(walked('/c/Users/..', namespace)).toBe('C:\\');
    expect(walked('/c/..', namespace)).toBeUndefined();
    expect(namespace.spelled('C:\\Users\\alice')).toBe('/c/Users/alice');
  });
});
