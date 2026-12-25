import { describe, expect, it, vi } from 'vitest';
import { reopenInWsl, type ReopenDeps } from '../reopen-in-wsl';
import { linuxToWindowsPath, wslUncAlias, wslUncToLinux } from '../wsl-paths';

describe('WSL UNC paths', () => {
  it('maps \\\\wsl.localhost and \\\\wsl$ paths to the distro and the Linux path, in any case and with either separator', () => {
    expect(wslUncToLinux('\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\app')).toEqual({ distro: 'Ubuntu-24.04', path: '/home/me/app' });
    expect(wslUncToLinux('\\\\wsl$\\Ubuntu\\home\\me\\app')).toEqual({ distro: 'Ubuntu', path: '/home/me/app' });
    expect(wslUncToLinux('\\\\WSL.LOCALHOST\\Ubuntu\\srv')).toEqual({ distro: 'Ubuntu', path: '/srv' });
    expect(wslUncToLinux('\\\\Wsl$\\Ubuntu\\srv\\')).toEqual({ distro: 'Ubuntu', path: '/srv' });
    expect(wslUncToLinux('//wsl.localhost/Ubuntu/home/me')).toEqual({ distro: 'Ubuntu', path: '/home/me' });
    expect(wslUncToLinux('\\\\wsl.localhost\\Ubuntu')).toEqual({ distro: 'Ubuntu', path: '/' });
  });

  it('refuses a path that names no distro, a distro wsl.exe could not name, or another share', () => {
    for (const notWsl of [
      '\\\\wsl.localhost\\',
      '\\\\wsl.localhost',
      '\\\\wsl$',
      '\\\\wsl.localhost\\-d\\x',
      '\\\\wsl.localhost\\Ub untu\\x',
      '\\\\wsl.localhost\\Ubuntu\\home\\..\\etc',
      '\\\\server\\share\\app',
      '\\\\wsl.localhostx\\Ubuntu\\app',
      'C:\\work\\app',
      '\\wsl.localhost\\Ubuntu\\app',
      '\\\\wsl.localhost\\..\\x',
      '\\\\wsl$\\.\\x',
      '\\\\wsl.localhost\\...\\x',
    ]) expect(wslUncToLinux(notWsl), notWsl).toBeUndefined();
    // a name with dots and other characters is a name
    expect(wslUncToLinux('\\\\wsl.localhost\\.alpine.3\\x')).toEqual({ distro: '.alpine.3', path: '/x' });
  });

  it('swaps \\\\wsl$ and \\\\wsl.localhost in the server segment, in any case and with either separator, and nothing else', () => {
    expect(wslUncAlias('\\\\wsl.localhost\\Ubuntu\\home\\me')).toBe('\\\\wsl$\\Ubuntu\\home\\me');
    expect(wslUncAlias('\\\\wsl$\\Ubuntu\\home\\me')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\me');
    expect(wslUncAlias('\\\\WSL.LOCALHOST\\Ubuntu')).toBe('\\\\wsl$\\Ubuntu');
    expect(wslUncAlias('\\\\Wsl$\\Ubuntu\\')).toBe('\\\\wsl.localhost\\Ubuntu\\');
    expect(wslUncAlias('//wsl.localhost/Ubuntu/srv')).toBe('//wsl$/Ubuntu/srv');
    expect(wslUncAlias('\\\\wsl$')).toBe('\\\\wsl.localhost');
    for (const other of ['\\\\wsl.localhostx\\Ubuntu', '\\\\wsl$x\\Ubuntu', '\\\\server\\wsl$\\x', '\\wsl$\\Ubuntu', 'C:\\wsl$\\Ubuntu', '\\\\?\\wsl$\\Ubuntu', '/home/wsl$']) {
      expect(wslUncAlias(other), other).toBeUndefined();
    }
  });

  it('names a Linux folder for File Explorer, refusing a path it cannot name', () => {
    expect(linuxToWindowsPath('Ubuntu-24.04', '/home/me/app')).toBe('\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\app');
    expect(linuxToWindowsPath('Ubuntu', '/')).toBe('\\\\wsl.localhost\\Ubuntu');
    // the share refuses a drive the distro mounts, and spells a character no Windows name holds as the drive mount does
    expect(linuxToWindowsPath('Ubuntu', '/mnt/c/Users/me/app')).toBe('C:\\Users\\me\\app');
    expect(linuxToWindowsPath('Ubuntu', '/mnt/d')).toBe('D:\\');
    expect(linuxToWindowsPath('Ubuntu', '/mnt/wsl/x')).toBe('\\\\wsl.localhost\\Ubuntu\\mnt\\wsl\\x');
    expect(linuxToWindowsPath('Ubuntu', '/srv/10:30 "x"')).toBe('\\\\wsl.localhost\\Ubuntu\\srv\\10\uf03a30 \uf022x\uf022');
    for (const [distro, linuxPath] of [['Ubuntu', 'home/me'], ['Ubuntu', '/home/../etc'], ['Ubuntu', '/a\\b'], ['Ubuntu', '/a\nb'], ['-x', '/home'], ['..', '/home'], ['.', '/home']] as const) {
      expect(linuxToWindowsPath(distro, linuxPath)).toBeUndefined();
    }
  });
});

describe('Reopen in WSL', () => {
  function deps(local: { fsPath: string; trusted: boolean } | undefined, overrides: Partial<ReopenDeps> = {}) {
    const calls: string[] = [];
    const made: ReopenDeps = {
      localProject: () => local,
      wslpath: vi.fn(async () => ({ ok: true as const, path: '/mnt/c/work/app' })),
      distroHost: async (distro) => {
        calls.push(`host ${distro}`);
        return distro === 'Missing' ? undefined : { hostId: 'h1', authorityKey: `wsl+${distro}` };
      },
      connect: async (hostId) => {
        calls.push(`connect ${hostId}`);
        return undefined;
      },
      open: async (authorityKey, folder, trusted) => {
        calls.push(`open ${authorityKey} ${folder} ${String(trusted)}`);
        return `${authorityKey}|${folder}`;
      },
      log: () => undefined,
      ...overrides,
    };
    return { made, calls };
  }

  it('opens a UNC project\'s folder in its own distro, connected first, with the local project\'s trust', async () => {
    const { made, calls } = deps({ fsPath: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\app', trusted: true });
    expect(await reopenInWsl(made, 'key')).toEqual({ ok: true, projectKey: 'wsl+Ubuntu-24.04|/home/me/app' });
    expect(calls).toEqual(['host Ubuntu-24.04', 'connect h1', 'open wsl+Ubuntu-24.04 /home/me/app true']);
    expect(made.wslpath).not.toHaveBeenCalled();
    const untrusted = deps({ fsPath: '\\\\wsl$\\Ubuntu\\srv', trusted: false });
    await reopenInWsl(untrusted.made, 'key');
    expect(untrusted.calls.at(-1)).toBe('open wsl+Ubuntu /srv false');
  });

  it('opens a Windows-drive project through wslpath in the chosen distro, and an untrusted one stays untrusted', async () => {
    const { made, calls } = deps({ fsPath: 'C:\\work\\app', trusted: false });
    expect(await reopenInWsl(made, 'key', 'Ubuntu')).toEqual({ ok: true, projectKey: 'wsl+Ubuntu|/mnt/c/work/app' });
    expect(made.wslpath).toHaveBeenCalledWith('Ubuntu', 'C:\\work\\app');
    expect(calls.at(-1)).toBe('open wsl+Ubuntu /mnt/c/work/app false');
  });

  it('answers each refusal with its code', async () => {
    expect(await reopenInWsl(deps({ fsPath: 'C:\\work\\app', trusted: true }).made, 'key')).toEqual({ ok: false, code: 'notWindowsFolder' });
    expect(await reopenInWsl(deps({ fsPath: '\\\\server\\share\\app', trusted: true }).made, 'key', 'Ubuntu')).toEqual({ ok: false, code: 'notWindowsFolder' });
    expect(await reopenInWsl(deps({ fsPath: 'C:\\work\\app', trusted: true }).made, 'key', 'Missing')).toEqual({ ok: false, code: 'unknownDistro' });
    const failing = deps({ fsPath: 'C:\\work\\app', trusted: true }, { wslpath: async () => ({ ok: false, message: 'wslpath: C:\\work\\app: Invalid argument' }) });
    expect(await reopenInWsl(failing.made, 'key', 'Ubuntu')).toEqual({ ok: false, code: 'wslpathFailed', message: 'wslpath: C:\\work\\app: Invalid argument' });
    await expect(reopenInWsl(deps(undefined).made, 'key')).rejects.toThrow('Not a local project');
  });

  it('answers a failed connection with its whole failure and host, and one the user cancelled as cancelled, opening nothing', async () => {
    const failure = { code: 'glibcTooOld', params: { found: '2.17', needed: '2.28' } } as const;
    const offline = deps({ fsPath: '\\\\wsl$\\Ubuntu\\srv', trusted: true }, { connect: async () => failure });
    expect(await reopenInWsl(offline.made, 'key')).toEqual({ ok: false, code: 'connectFailed', hostId: 'h1', failure });
    const cancelled = deps({ fsPath: 'C:\\work\\app', trusted: true }, { connect: async () => ({ code: 'cancelled', params: {} }) });
    expect(await reopenInWsl(cancelled.made, 'key', 'Ubuntu')).toEqual({ ok: false, code: 'cancelled' });
    expect([...offline.calls, ...cancelled.calls].filter((call) => call.startsWith('open'))).toEqual([]);
  });
});
