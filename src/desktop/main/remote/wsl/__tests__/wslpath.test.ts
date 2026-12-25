import { describe, expect, it } from 'vitest';
import { isWindowsDrivePath, parseWslpathOutput, windowsPathsInDistro, wslpathInDistro, type WslpathRun } from '../reopen-in-wsl';

const env = { SystemRoot: 'C:\\Windows' };

describe('wslpath -w in a distro', () => {
  // a distro that mounts C: at /mnt/c, D:\work at /work and a share at /net, and says nothing of /odd
  const distro = (calls: Array<readonly string[]>): WslpathRun => async (_file, args) => {
    calls.push(args);
    const answers = args.slice(args.indexOf('sh', 5) + 1).map((folder) => (folder === '/odd' ? '' : folder.replace(/^\/mnt\/c/, 'C:').replace(/^\/work/, 'D:\\work').replace(/^\/net/, '\\\\nas\\docs').replace(/^\/(?=srv)/, '\\\\wsl.localhost\\Ubuntu\\').replaceAll('/', '\\')));
    return { code: 0, stdout: `${answers.join('\n')}\n`, stderr: '' };
  };

  it('tells a folder on a mount of a drive or a share from one of the distro\'s own, all in one call', async () => {
    const calls: Array<readonly string[]> = [];
    expect([...(await windowsPathsInDistro('Ubuntu', ['/mnt/c/app', '/work/c', '/net/x', '/srv/app', '/odd', '/a\nb'], distro(calls), env))]).toEqual([
      ['/mnt/c/app', 'C:\\app'], ['/work/c', 'D:\\work\\c'], ['/net/x', '\\\\nas\\docs\\x'], ['/srv/app', undefined],
    ]);
    expect(calls).toEqual([['-d', 'Ubuntu', '--exec', '/bin/sh', '-c', 'for p; do wslpath -w "$p" || echo; done', 'sh', '/mnt/c/app', '/work/c', '/net/x', '/srv/app', '/odd']]);
  });

  it('asks again for the rest where one command line would grow too long, and takes nothing from an answer of another length', async () => {
    const calls: Array<readonly string[]> = [];
    const folders = Array.from({ length: 30 }, (_, index) => `/srv/${String(index).padStart(2, '0')}${'x'.repeat(1_000)}`);
    expect((await windowsPathsInDistro('Ubuntu', folders, distro(calls), env)).size).toBe(30);
    expect(calls).toHaveLength(2);
    expect((await windowsPathsInDistro('Ubuntu', ['/srv/a', '/srv/b'], async () => ({ code: 0, stdout: 'C:\\x\n', stderr: '' }), env)).size).toBe(0);
    await expect(windowsPathsInDistro('-d', ['/srv'], distro(calls), env)).rejects.toThrow(RangeError);
  });
});

describe('wslpath -u in a distro', () => {
  it('takes only one absolute Linux path on one line', () => {
    expect(parseWslpathOutput('/mnt/c/work/app\n')).toBe('/mnt/c/work/app');
    expect(parseWslpathOutput('/mnt/c/My Work/app')).toBe('/mnt/c/My Work/app');
    for (const untrusted of ['', '\n', 'mnt/c/app\n', '/mnt/c/app\n/etc\n', '/mnt/c/app\r\n', '/mnt/c/\u202eppa\n', '/mnt/c/../../etc\n', '/mnt/c/a\0b']) {
      expect(parseWslpathOutput(untrusted), JSON.stringify(untrusted)).toBeUndefined();
    }
  });

  it('maps only a folder on a Windows drive', () => {
    expect(isWindowsDrivePath('C:\\work\\app')).toBe(true);
    expect(isWindowsDrivePath('d:\\')).toBe(true);
    for (const other of ['\\\\wsl.localhost\\Ubuntu\\app', '\\\\server\\share', 'C:work', '/home/me', 'C:/work']) expect(isWindowsDrivePath(other), other).toBe(false);
  });

  it('runs System32\\wsl.exe -d <distro> --exec wslpath -u <folder> and reports its own message on a failure', async () => {
    const calls: Array<readonly string[]> = [];
    const run = (answer: Awaited<ReturnType<WslpathRun>>): WslpathRun => async (file, args) => {
      calls.push([file, ...args]);
      return answer;
    };
    expect(await wslpathInDistro('Ubuntu', 'C:\\work\\app', run({ code: 0, stdout: '/mnt/c/work/app\n', stderr: '' }), env)).toEqual({ ok: true, path: '/mnt/c/work/app' });
    expect(calls[0]).toEqual(['C:\\Windows\\System32\\wsl.exe', '-d', 'Ubuntu', '--exec', 'wslpath', '-u', 'C:\\work\\app']);
    expect(await wslpathInDistro('Ubuntu', 'C:\\work\\app', run({ code: 1, stdout: '', stderr: 'wslpath: C:\\work\\app: No such file or directory\n' }), env))
      .toEqual({ ok: false, message: 'wslpath: C:\\work\\app: No such file or directory' });
    expect(await wslpathInDistro('Ubuntu', 'C:\\work\\app', run({ code: 0, stdout: '/mnt/c/app\n/etc/passwd\n', stderr: '' }), env)).toEqual({ ok: false, message: '/mnt/c/app /etc/passwd' });
    expect(await wslpathInDistro('Ubuntu', 'C:\\work\\app', () => Promise.reject(new Error('spawn failed')), env)).toEqual({ ok: false, message: 'spawn failed' });
    await expect(wslpathInDistro('-d', 'C:\\work\\app', run({ code: 0, stdout: '', stderr: '' }), env)).rejects.toThrow(RangeError);
    await expect(wslpathInDistro('Ubuntu', '\\\\server\\share', run({ code: 0, stdout: '', stderr: '' }), env)).rejects.toThrow(RangeError);
  });

  it('runs wsl.exe with WSL_UTF8=1 in place of an inherited one in any case, so a message of its own reads as UTF-8', async () => {
    const seen: NodeJS.ProcessEnv[] = [];
    const run: WslpathRun = async (_file, _args, given) => {
      seen.push(given);
      return { code: 0, stdout: '/mnt/c/work/app\n', stderr: '' };
    };
    await wslpathInDistro('Ubuntu', 'C:\\work\\app', run, { ...env, wsl_utf8: '0', PATH: 'C:\\bin' });
    expect(seen).toEqual([{ SystemRoot: 'C:\\Windows', PATH: 'C:\\bin', WSL_UTF8: '1' }]);
  });
});
