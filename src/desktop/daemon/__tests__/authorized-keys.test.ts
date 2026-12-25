import * as nodeFs from 'node:fs';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunOutput, SpawnSpec } from '../../../core/process-launcher';
import { INVALID } from '../../core-protocol/schema';
import { installAuthorizedKey, keyEntry, removeAuthorizedKey, strictModesProblem, type AuthorizedKeysDeps } from '../authorized-keys';
import { CLIENT_TO_CONTROL, DAMOCLES_PUBLIC_KEY } from '../control-messages';

const KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)} damocles@laptop`;
const OTHER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBBB other@host';
const ok: RunOutput = { exit: { code: 0, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };

const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
});

async function posixHome(overrides: Partial<AuthorizedKeysDeps> = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'authorized-keys-'));
  homes.push(home);
  const run = vi.fn(async (_spec: SpawnSpec, _options: { readonly timeoutMs: number }) => ok);
  const log = vi.fn();
  // the owner the file system reports for this user's files, which the daemon's uid must equal
  const uid = (await fs.stat(home)).uid;
  // a Windows test host reports no POSIX owner or modes, so the walk is judged against a fake tree below
  const deps: AuthorizedKeysDeps = { platform: 'linux', homedir: home, env: {}, uid, run, restorecon: async () => undefined, getent: async () => '/usr/bin/getent', strictModes: async () => undefined, log, ...overrides };
  return { home, deps, run, log, file: path.join(home, '.ssh', 'authorized_keys') };
}

describe('the key Damocles installs', () => {
  it('is one ssh-ed25519 line with the Damocles comment and nothing an authorized_keys line could carry as options', () => {
    expect(DAMOCLES_PUBLIC_KEY.test(KEY)).toBe(true);
    expect(DAMOCLES_PUBLIC_KEY.test(`command="sh" ${KEY}`)).toBe(false);
    expect(DAMOCLES_PUBLIC_KEY.test(`${KEY}\nssh-ed25519 AAAA x`)).toBe(false);
    expect(DAMOCLES_PUBLIC_KEY.test(KEY.replace('damocles@', 'other@'))).toBe(false);
  });

  it('is found by its type and blob whatever its comment or harmless options, and never in a comment line', () => {
    expect(keyEntry(`${OTHER}\nno-pty ${KEY.replace('damocles@laptop', 'renamed')}\n`, KEY)).toBe('present');
    expect(keyEntry(`# ${KEY}\n${OTHER}\n`, KEY)).toBe('absent');
  });

  it('is restricted when the first line holding it carries an option that keeps it from logging Damocles in', () => {
    for (const options of ['command="/bin/false"', 'from="10.0.0.0/8"', 'restrict', 'no-pty,RESTRICT', 'expiry-time="20200101"', 'cert-authority', 'from="a,b",no-pty']) {
      expect(keyEntry(`${options} ${KEY}\n`, KEY), options).toBe('restricted');
    }
    expect(keyEntry(`command="x" ${KEY}\n${KEY}\n`, KEY)).toBe('restricted');
    expect(keyEntry(`${KEY}\ncommand="x" ${KEY}\n`, KEY)).toBe('present');
  });

  it('never takes the key from inside a quoted option value of another key\'s line', () => {
    expect(keyEntry(`command="echo ${KEY.split(' ').slice(0, 2).join(' ')} \\"x\\"" ssh-rsa AAAAB3Nza other\n`, KEY)).toBe('absent');
    expect(keyEntry(`ssh-rsa AAAAB3Nza ${KEY}\n`, KEY)).toBe('absent');
  });

  it('reads a backslash in options as sshd does, escaping only a double quote', () => {
    // a\\"b: the first backslash is literal, the second escapes the quote, so the value closes after b
    expect(keyEntry(`command="a\\\\"b" ${KEY}\n`, KEY)).toBe('restricted');
    expect(keyEntry(`no-pty,command="a\\b" ${KEY}\n`, KEY)).toBe('restricted');
    // sshd takes the second key here, and none when the quote never closes
    expect(keyEntry(`command="a\\\\" ${KEY} " ${OTHER}\n`, KEY)).toBe('absent');
    expect(keyEntry(`command="a\\\\" ${KEY} "\n`, KEY)).toBe('absent');
    // outside quotes an escaped quote opens nothing
    expect(keyEntry(`no-pty\\" ${KEY}\n`, KEY)).toBe('present');
  });

  it('counts only the exact ssh-ed25519 type as installed, as every sshd from 7.7 reads it', () => {
    expect(keyEntry(`ed25519 ${KEY.split(' ')[1]} x\n`, KEY)).toBe('absent');
  });

  it('is absent from a line a byte order mark precedes, which sshd reads as no key', () => {
    expect(keyEntry(`\ufeff${KEY}\n`, KEY)).toBe('absent');
    expect(keyEntry(`\ufeff${KEY}\n${KEY}\n`, KEY)).toBe('present');
  });
});

describe('installAuthorizedKey on POSIX (ssh-copy-id semantics)', () => {
  it('creates ~/.ssh and authorized_keys and appends the key', async () => {
    const { deps, file } = await posixHome();
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'installed', path: file });
    expect(await fs.readFile(file, 'utf8')).toBe(`${KEY}${os.EOL}`);
  });

  it.runIf(process.platform !== 'win32')('makes ~/.ssh 0700 and authorized_keys 0600, also when they existed wider', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(path.join(home, '.ssh'), { mode: 0o755 });
    await fs.writeFile(file, `${OTHER}\n`, { mode: 0o644 });
    await installAuthorizedKey(KEY, deps);
    expect((await fs.stat(path.join(home, '.ssh'))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('adds a newline first when the file lacks a final one, and appends only when the key is absent', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(path.join(home, '.ssh'));
    await fs.writeFile(file, OTHER);
    expect((await installAuthorizedKey(KEY, deps)).result).toBe('installed');
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}${os.EOL}${KEY}${os.EOL}`);
    expect((await installAuthorizedKey(KEY, deps)).result).toBe('present');
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}${os.EOL}${KEY}${os.EOL}`);
  });

  it('reports restricted and writes nothing when the key\'s line carries a forced command', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(path.join(home, '.ssh'));
    await fs.writeFile(file, `command="/bin/false" ${KEY}\n`);
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'restricted', path: file });
    expect(await fs.readFile(file, 'utf8')).toBe(`command="/bin/false" ${KEY}\n`);
  });

  it('refuses a folder another user owns, writing nothing', async () => {
    const { deps, home, file } = await posixHome();
    const result = await installAuthorizedKey(KEY, { ...deps, uid: (deps.uid ?? 0) + 1 });
    expect(result).toEqual({ result: 'failed', code: 'ownership', path: path.join(home, '.ssh') });
    await expect(fs.access(file)).rejects.toThrow();
  });

  it('refuses an authorized_keys another user owns in the user\'s own ~/.ssh, writing nothing', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(path.join(home, '.ssh'));
    await fs.writeFile(file, `${OTHER}\n`);
    const realOpen = fs.open;
    vi.spyOn(nodeFs.promises, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      const realStat = handle.stat.bind(handle);
      // the file's owner as another user's file reports it
      handle.stat = (async () => Object.assign(Object.create(Object.getPrototypeOf(await realStat())), await realStat(), { uid: (deps.uid ?? 0) + 1 })) as typeof handle.stat;
      return handle;
    }) as typeof fs.open);
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'ownership', path: file });
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n`);
  });

  it('refuses an authorized_keys that is not a regular file', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(file, { recursive: true });
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'notFile', path: file });
    expect((await fs.readdir(path.join(home, '.ssh')))).toEqual(['authorized_keys']);
  });

  it('refuses a ~/.ssh that is not a folder', async () => {
    const { deps, home } = await posixHome();
    await fs.writeFile(path.join(home, '.ssh'), 'x');
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'notFile', path: path.join(home, '.ssh') });
    expect(await fs.readFile(path.join(home, '.ssh'), 'utf8')).toBe('x');
  });

  it('answers writeFailed and logs when ~/.ssh cannot be made or authorized_keys cannot be read', async () => {
    const { deps, home, log, file } = await posixHome();
    await fs.writeFile(path.join(home, 'plain'), '');
    const under = path.join(home, 'plain', 'home');
    expect(await installAuthorizedKey(KEY, { ...deps, homedir: under })).toEqual({ result: 'failed', code: 'writeFailed', path: path.join(under, '.ssh') });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`[keys] preparing ${path.join(under, '.ssh')} failed`));
    await fs.mkdir(path.join(home, '.ssh'));
    const realStat = fs.stat;
    vi.spyOn(nodeFs.promises, 'stat').mockImplementation(((target: nodeFs.PathLike, ...rest: unknown[]) =>
      String(target) === file ? Promise.reject(Object.assign(new Error('EACCES: denied'), { code: 'EACCES' })) : (realStat as (...args: unknown[]) => Promise<nodeFs.Stats>)(target, ...rest)) as typeof fs.stat);
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'writeFailed', path: file });
    expect(log).toHaveBeenCalledWith(`[keys] reading ${file} failed: EACCES: denied`);
  });

  it('runs restorecon -F on the folder and the file when SELinux tools are present, through the launcher at its absolute path', async () => {
    const { deps, run, home, file } = await posixHome({ restorecon: async () => '/usr/sbin/restorecon' });
    await installAuthorizedKey(KEY, deps);
    expect(run).toHaveBeenCalledTimes(1);
    const [spec] = run.mock.calls[0]!;
    expect(spec.file).toBe('/usr/sbin/restorecon');
    expect(spec.args).toEqual(['-F', path.join(home, '.ssh'), file]);
    expect(spec.shell).toBeUndefined();
  });

  it('keeps the install and logs when restorecon cannot start', async () => {
    const { deps, log, file } = await posixHome({ restorecon: async () => '/usr/sbin/restorecon', run: async () => Promise.reject(new Error('spawn EACCES')) });
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'installed', path: file });
    expect(log).toHaveBeenCalledWith('[keys] restorecon -F did not start: spawn EACCES');
  });

  it('starts no restorecon without SELinux tools', async () => {
    const { deps, run } = await posixHome();
    await installAuthorizedKey(KEY, deps);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('removeAuthorizedKey on POSIX', () => {
  const blob = KEY.split(' ')[1]!;
  const SECOND = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'B'.repeat(43)} damocles@desk`;
  const temps = async (folder: string) => (await fs.readdir(folder)).filter((name) => name.startsWith('.damocles-keys-'));

  async function withKeys(content: string | Buffer, overrides: Partial<AuthorizedKeysDeps> = {}) {
    const target = await posixHome(overrides);
    await fs.mkdir(path.join(target.home, '.ssh'));
    await fs.writeFile(target.file, content);
    return target;
  }

  it('takes out every line holding the key\'s type and blob whatever its options, comment or line break, keeping every other byte', async () => {
    const lines = [
      `${OTHER}\r\n`,
      `${KEY}\r\n`,
      `no-pty,from="a b" ssh-ed25519 ${blob} renamed\n`,
      `# ${KEY}\n`,
      `command="a\\\\"b" ssh-ed25519 ${blob} backslash\n`,
      `\t ssh-ed25519 ${blob}\tdamocles@tab  \n`,
      `ED25519 ${blob} short\n`,
      `SSH-ED25519 ${blob} upper\n`,
      `command="x ${KEY}" ssh-rsa AAAAB3Nza quoted\n`,
      `${SECOND}\n`,
      `caf\xc3\xa9 \xff\n`,
      `command="a\\\\" ssh-ed25519 ${blob} " ${OTHER}\n`,
      `command="x ssh-ed25519 ${blob}\n`,
      `${OTHER} ssh-ed25519 ${blob}\r\n`,
      `ssh-rsa AAAAB3Nza ssh-ed25519 ${blob}\n`,
      `sk-ssh-ed25519@openssh.com ${blob} c\n`,
      `ssh-ed25519 ${blob}AB longer\n`,
      `ssh-ed25519 ${blob.slice(0, -1)} prefix\n`,
      `no-pty\\" ssh-ed25519 ${blob} outside\r\n`,
      `ssh-ed25519 ${blob}`,
    ];
    const kept = [0, 3, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
    const { deps, file } = await withKeys(Buffer.from(lines.join(''), 'latin1'));
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'removed', path: file });
    expect((await fs.readFile(file)).toString('latin1')).toBe(kept.map((at) => lines[at]).join(''));
    expect(await temps(path.dirname(file))).toEqual([]);
  });

  it('answers absent and writes nothing when no line holds the key, the file is missing, or ~/.ssh is', async () => {
    const restorecon = vi.fn(async () => '/usr/sbin/restorecon');
    const missingFolder = await posixHome({ restorecon });
    expect(await removeAuthorizedKey(KEY, missingFolder.deps)).toEqual({ result: 'absent', path: missingFolder.file });
    await expect(fs.access(path.join(missingFolder.home, '.ssh'))).rejects.toThrow();
    await fs.mkdir(path.join(missingFolder.home, '.ssh'));
    expect(await removeAuthorizedKey(KEY, missingFolder.deps)).toEqual({ result: 'absent', path: missingFolder.file });
    await expect(fs.access(missingFolder.file)).rejects.toThrow();
    const { deps, file, run } = await withKeys(`${OTHER}\n# ${KEY}\n${SECOND}`, { restorecon });
    const before = await fs.stat(file);
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'absent', path: file });
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n# ${KEY}\n${SECOND}`);
    expect((await fs.stat(file)).ino).toBe(before.ino);
    expect(run).not.toHaveBeenCalled();
  });

  it('answers absent for an authorized_keys that is no regular file, which sshd reads no key from', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(file, { recursive: true });
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'absent', path: file });
    expect(await fs.readdir(path.join(home, '.ssh'))).toEqual(['authorized_keys']);
  });

  it('runs restorecon -F on the rewritten file at its absolute path when SELinux tools are present', async () => {
    const { deps, run, file } = await withKeys(`${KEY}\n${OTHER}\n`, { restorecon: async () => '/usr/sbin/restorecon' });
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'removed', path: file });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toMatchObject({ file: '/usr/sbin/restorecon', args: ['-F', await fs.realpath(file)] });
    expect(run.mock.calls[0]![0].shell).toBeUndefined();
  });

  it('keeps the removal and logs when restorecon fails', async () => {
    const failed: RunOutput = { exit: { code: 1, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('denied') };
    const { deps, log, file } = await withKeys(`${KEY}\n`, { restorecon: async () => '/usr/sbin/restorecon', run: async () => failed });
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'removed', path: file });
    expect(log).toHaveBeenCalledWith('[keys] restorecon -F exited 1: denied');
  });

  it.skipIf(process.platform === 'win32')('keeps the file\'s mode, owner and group (POSIX modes; Windows reports none)', async () => {
    const { deps, file } = await withKeys(`${OTHER}\n${KEY}\n`);
    await fs.chmod(file, 0o640);
    const before = await fs.stat(file);
    await removeAuthorizedKey(KEY, deps);
    const after = await fs.stat(file);
    expect(after.mode & 0o7777).toBe(0o640);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n`);
  });

  it('drops a group the user is not in only when the file\'s mode gives that group nothing', async () => {
    for (const [mode, result] of [[0o600, 'removed'], [0o640, 'failed']] as const) {
      const { deps, file, log } = await withKeys(`${OTHER}\n${KEY}\n`);
      const real = await fs.realpath(file);
      const realStat = fs.stat;
      // a file an admin made with sudo and gave the user but not the user's group
      vi.spyOn(nodeFs.promises, 'stat').mockImplementation((async (target: nodeFs.PathLike, ...rest: unknown[]) => {
        const stat = await (realStat as (...args: unknown[]) => Promise<nodeFs.Stats>)(target, ...rest);
        return String(target) === real ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { gid: stat.gid + 1, mode: FILE | mode }) : stat;
      }) as typeof fs.stat);
      const realOpen = fs.open;
      vi.spyOn(nodeFs.promises, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        handle.chown = (async () => Promise.reject(Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' }))) as typeof handle.chown;
        return handle;
      }) as typeof fs.open);
      const answer = await removeAuthorizedKey(KEY, deps);
      expect(answer.result, mode.toString(8)).toBe(result);
      expect(await fs.readFile(file, 'utf8')).toBe(result === 'removed' ? `${OTHER}\n` : `${OTHER}\n${KEY}\n`);
      if (result === 'removed') expect(log).toHaveBeenCalledWith(expect.stringContaining('which the user is not in'));
      else expect(answer).toEqual({ result: 'failed', code: 'writeFailed', path: file, reason: 'EPERM: operation not permitted, fchown' });
      expect(await temps(path.dirname(file))).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('writes the temp file exclusively with mode 0600 in the file\'s own folder, syncs it, and renames it over the file', async () => {
    const { deps, file } = await withKeys(`${KEY}\n${OTHER}\n`);
    const realOpen = fs.open;
    const order: string[] = [];
    const open = vi.spyOn(nodeFs.promises, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        order.push('sync');
        return sync();
      };
      return handle;
    }) as typeof fs.open);
    const realRename = fs.rename;
    const rename = vi.spyOn(nodeFs.promises, 'rename').mockImplementation(async (from, to) => {
      order.push('rename');
      return realRename(from, to);
    });
    await removeAuthorizedKey(KEY, deps);
    expect(order).toEqual(['sync', 'rename']);
    const real = await fs.realpath(file);
    const created = open.mock.calls.find(([, flags]) => flags === 'wx');
    expect(created).toBeDefined();
    expect(path.dirname(String(created![0]))).toBe(path.dirname(real));
    expect(path.basename(String(created![0]))).toMatch(/^\.damocles-keys-[0-9a-f]{16}$/);
    expect(created![2]).toBe(0o600);
    expect(rename.mock.calls).toEqual([[created![0], real]]);
  });

  it.skipIf(process.platform === 'win32')('follows a symlinked authorized_keys as install and sshd do: the target loses the line and the link stays', async () => {
    const { deps, home, file } = await posixHome();
    await fs.mkdir(path.join(home, '.ssh'));
    await fs.mkdir(path.join(home, 'keys'));
    const target = path.join(home, 'keys', 'authorized_keys');
    await fs.writeFile(target, `${OTHER}\n${KEY}\n`);
    await fs.symlink(target, file);
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'removed', path: file });
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe(`${OTHER}\n`);
    expect(await temps(path.join(home, 'keys'))).toEqual([]);
    expect(await temps(path.join(home, '.ssh'))).toEqual([]);
  });

  it('refuses an authorized_keys another user owns, writing nothing', async () => {
    const { deps, file } = await withKeys(`${OTHER}\n${KEY}\n`);
    const result = await removeAuthorizedKey(KEY, { ...deps, uid: (deps.uid ?? 0) + 1 });
    expect(result).toEqual({ result: 'failed', code: 'ownership', path: file });
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n${KEY}\n`);
    expect(await temps(path.dirname(file))).toEqual([]);
    // another account's file without the key trusts nothing of Damocles'
    await fs.writeFile(file, `${OTHER}\n`);
    expect(await removeAuthorizedKey(KEY, { ...deps, uid: (deps.uid ?? 0) + 1 })).toEqual({ result: 'absent', path: file });
  });

  it('answers ownership for another user\'s file the daemon may not read, and writeFailed for the user\'s own', async () => {
    const { deps, file, log } = await withKeys(`${KEY}\n`);
    const real = await fs.realpath(file);
    const realReadFile = fs.readFile;
    vi.spyOn(nodeFs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === real) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return realReadFile(...args);
    }) as typeof fs.readFile);
    expect(await removeAuthorizedKey(KEY, { ...deps, uid: (deps.uid ?? 0) + 1 })).toEqual({ result: 'failed', code: 'ownership', path: file });
    expect(log).toHaveBeenCalledWith(`[keys] reading ${file} failed: EACCES: permission denied`);
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'writeFailed', path: file, reason: 'EACCES: permission denied' });
  });

  it('deletes the temp files a daemon left in a killed rewrite before it rewrites, and nothing else', async () => {
    const { deps, file, log } = await withKeys(`${KEY}\n${OTHER}\n`);
    const folder = path.dirname(file);
    const old = new Date(Date.now() - 11 * 60_000);
    const make = async (name: string, at = old): Promise<string> => {
      await fs.writeFile(path.join(folder, name), 'x');
      await fs.utimes(path.join(folder, name), at, at);
      return name;
    };
    const left = [await make(`.damocles-keys-${'0a'.repeat(8)}`), await make(`.damocles-keys-${'1b'.repeat(8)}`)];
    const foreign = `.damocles-keys-${'2c'.repeat(8)}`;
    const kept = [
      await make(foreign),
      // another administrator's daemon may still be writing one
      await make(`.damocles-keys-${'3d'.repeat(8)}`, new Date(Date.now() - 9 * 60_000)),
      await make('.damocles-keys-0a0a'),
      await make(`.damocles-keys-${'AB'.repeat(8)}`),
      await make(`x.damocles-keys-${'4e'.repeat(8)}`),
      await make(`.damocles-keys-${'5f'.repeat(8)}.bak`),
    ];
    const nested = `.damocles-keys-${'6a'.repeat(8)}`;
    await fs.mkdir(path.join(folder, nested));
    await fs.utimes(path.join(folder, nested), old, old);
    const realLstat = fs.lstat;
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation((async (target: nodeFs.PathLike, ...rest: unknown[]) => {
      const stat = await (realLstat as (...args: unknown[]) => Promise<nodeFs.Stats>)(target, ...rest);
      return path.basename(String(target)) === foreign ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: (deps.uid ?? 0) + 1 }) : stat;
    }) as typeof fs.lstat);
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'removed', path: file });
    const names = await fs.readdir(folder);
    for (const name of left) {
      expect(names, name).not.toContain(name);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(name));
    }
    expect(names.sort()).toEqual([...kept, nested, 'authorized_keys'].sort());
  });

  it('logs what keeps an old temp file from being looked for or deleted, and removes the key all the same', async () => {
    const { deps, file, log } = await withKeys(`${KEY}\n`);
    const left = path.join(await fs.realpath(path.dirname(file)), `.damocles-keys-${'0a'.repeat(8)}`);
    await fs.writeFile(left, 'x');
    const old = new Date(Date.now() - 11 * 60_000);
    await fs.utimes(left, old, old);
    const denied = (what: string) => Promise.reject(Object.assign(new Error(`EACCES: permission denied, ${what}`), { code: 'EACCES' }));
    const realRm = fs.rm;
    vi.spyOn(nodeFs.promises, 'rm').mockImplementation(((...args: Parameters<typeof fs.rm>) => (String(args[0]) === left ? denied('rm') : realRm(...args))) as typeof fs.rm);
    expect((await removeAuthorizedKey(KEY, deps)).result).toBe('removed');
    expect(log).toHaveBeenCalledWith(`[keys] deleting ${left} failed: EACCES: permission denied, rm`);
    await fs.appendFile(file, `${KEY}\n`);
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation((() => denied('lstat')) as unknown as typeof fs.lstat);
    expect((await removeAuthorizedKey(KEY, deps)).result).toBe('removed');
    expect(log).toHaveBeenCalledWith(`[keys] judging ${left} failed: EACCES: permission denied, lstat`);
    await fs.appendFile(file, `${KEY}\n`);
    vi.spyOn(nodeFs.promises, 'readdir').mockImplementation((() => denied('scandir')) as unknown as typeof fs.readdir);
    expect((await removeAuthorizedKey(KEY, deps)).result).toBe('removed');
    expect(log).toHaveBeenCalledWith(`[keys] looking for old temp files in ${path.dirname(left)} failed: EACCES: permission denied, scandir`);
  });

  it('answers writeFailed with the reason when the rename fails, leaving the original whole and no temp file', async () => {
    const { deps, file, log } = await withKeys(`${OTHER}\n${KEY}\n`);
    vi.spyOn(nodeFs.promises, 'rename').mockRejectedValue(Object.assign(new Error('EXDEV: cross-device\nlink not permitted'), { code: 'EXDEV' }));
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'writeFailed', path: file, reason: 'EXDEV: cross-device link not permitted' });
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n${KEY}\n`);
    expect(await temps(path.dirname(file))).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[keys] rewriting'));
  });

  it('answers writeFailed when the temp file cannot be written, leaving the original whole and no temp file', async () => {
    const { deps, file } = await withKeys(`${OTHER}\n${KEY}\n`);
    const realOpen = fs.open;
    vi.spyOn(nodeFs.promises, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (args[1] === 'wx') handle.writeFile = (async () => Promise.reject(new Error('ENOSPC: no space left on device'))) as typeof handle.writeFile;
      return handle;
    }) as typeof fs.open);
    expect(await removeAuthorizedKey(KEY, deps)).toEqual({ result: 'failed', code: 'writeFailed', path: file, reason: 'ENOSPC: no space left on device' });
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n${KEY}\n`);
    expect(await temps(path.dirname(file))).toEqual([]);
  });

  it('loses no line an install appends meanwhile, in this daemon or from another writer', async () => {
    const { deps, file } = await withKeys(`${KEY}\n${OTHER}\n`);
    const [removed, installed] = await Promise.all([removeAuthorizedKey(KEY, deps), installAuthorizedKey(SECOND, deps)]);
    expect([removed.result, installed.result]).toEqual(['removed', 'installed']);
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n${SECOND}${os.EOL}`);
    // another machine's daemon on a shared home appends between the read and the rename
    await fs.appendFile(file, `${KEY}\n`);
    const realReadFile = fs.readFile;
    let reads = 0;
    vi.spyOn(nodeFs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (++reads === 2) await fs.appendFile(file, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICCCC late\n');
      return realReadFile(...args);
    }) as typeof fs.readFile);
    expect((await removeAuthorizedKey(KEY, deps)).result).toBe('removed');
    expect(await fs.readFile(file, 'utf8')).toBe(`${OTHER}\n${SECOND}${os.EOL}ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICCCC late\n`);
  });

  it('answers writeFailed when the file keeps changing under the rewrite, writing nothing', async () => {
    const { deps, file } = await withKeys(`${KEY}\n`);
    const realReadFile = fs.readFile;
    let reads = 0;
    vi.spyOn(nodeFs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (++reads % 2 === 0) await fs.appendFile(file, `# ${reads}\n`);
      return realReadFile(...args);
    }) as typeof fs.readFile);
    const result = await removeAuthorizedKey(KEY, deps);
    // no path: the wire refuses a reason with control characters or past 512 characters, and the card names the file
    expect(result).toEqual({ result: 'failed', code: 'writeFailed', path: file, reason: 'it changed while it was rewritten, 3 times' });
    expect(await fs.readFile(file, 'utf8')).toMatch(new RegExp(`^${KEY.replace(/[+/]/g, '\\$&')}\n`));
    expect(await temps(path.dirname(file))).toEqual([]);
  });
});

describe('ssh.removeAuthorizedKey on the wire', () => {
  const { params, result } = CLIENT_TO_CONTROL.requests['ssh.removeAuthorizedKey'];

  it('takes only a Damocles public key line as the entry', () => {
    expect(params({ entry: KEY })).toEqual({ entry: KEY });
    for (const entry of [KEY.split(' ').slice(0, 2).join(' '), OTHER, `command="sh" ${KEY}`, KEY.replace('damocles@', 'other@'), `${KEY}\n${OTHER}`, 7]) {
      expect(params({ entry }), String(entry)).toBe(INVALID);
    }
  });

  it('answers removed or absent with the file, or a failure code with the file and a one-line reason', () => {
    expect(result({ result: 'removed', path: KEYS })).toEqual({ result: 'removed', path: KEYS });
    expect(result({ result: 'absent', path: 'C:\\Users\\dev\\.ssh\\authorized_keys' })).not.toBe(INVALID);
    expect(result({ result: 'failed', code: 'writeFailed', path: KEYS, reason: 'EACCES: permission denied' })).toEqual({ result: 'failed', code: 'writeFailed', path: KEYS, reason: 'EACCES: permission denied' });
    expect(result({ result: 'failed', code: 'accountFailed', path: '' })).toEqual({ result: 'failed', code: 'accountFailed', path: '' });
    for (const code of ['ownership', 'aclFailed']) expect(result({ result: 'failed', code, path: KEYS }), code).not.toBe(INVALID);
    for (const bad of [
      { result: 'removed', path: '' },
      { result: 'absent' },
      { result: 'installed', path: KEYS },
      { result: 'failed', code: 'notFile', path: KEYS },
      { result: 'failed', code: 'restricted', path: KEYS },
      { result: 'failed', code: 'writeFailed', path: KEYS, reason: 'two\nlines' },
      { result: 'failed', code: 'writeFailed', path: KEYS, reason: 'x'.repeat(513) },
    ]) expect(result(bad), JSON.stringify(bad)).toBe(INVALID);
  });
});

const DIR = 0o040000;
const FILE = 0o100000;
const USER = 1000;

const DEBIAN_MARK = '/etc/debian_version';

// A POSIX tree as stat and realpath report it: each entry's owner, group and st_mode, and the symlinks realpath resolves.
function fakeTree(entries: Readonly<Record<string, { readonly uid: number; readonly gid?: number; readonly mode: number } | 'EACCES'>>, links: Readonly<Record<string, string>> = {}) {
  const stat = vi.spyOn(nodeFs.promises, 'stat').mockImplementation((async (target: nodeFs.PathLike) => {
    const entry = entries[String(target)];
    if (entry === 'EACCES') throw Object.assign(new Error(`EACCES: permission denied, stat '${String(target)}'`), { code: 'EACCES' });
    if (entry === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${String(target)}'`), { code: 'ENOENT' });
    return { uid: entry.uid, gid: entry.gid ?? USER, mode: entry.mode } as nodeFs.Stats;
  }) as typeof fs.stat);
  vi.spyOn(nodeFs.promises, 'realpath').mockImplementation((async (target: nodeFs.PathLike) => {
    const resolved = links[String(target)];
    if (resolved === 'ENOENT') throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${String(target)}'`), { code: 'ENOENT' });
    return resolved ?? String(target);
  }) as typeof fs.realpath);
  // a second tree in one test re-spies the same function
  stat.mockClear();
  return { judged: () => stat.mock.calls.map(([target]) => String(target)).filter((target) => target !== DEBIAN_MARK), marks: () => stat.mock.calls.filter(([target]) => String(target) === DEBIAN_MARK).length };
}

// getent's group and passwd databases: dev's private group 1000, root, and ops in its own group 1001
const PASSWD = ['root:x:0:0:root:/root:/bin/bash', 'dev:x:1000:1000:Dev:/home/dev:/bin/bash', 'ops:x:1001:1001::/home/ops:/bin/sh'];
function lookupOf(groups: Readonly<Record<string, string>>, passwd: readonly string[] = PASSWD) {
  return vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'passwd' && args[1] === undefined) return { found: true as const, lines: passwd };
    if (args[0] === 'passwd') {
      const entry = passwd.find((line) => line.split(':')[2] === args[1]);
      return entry === undefined ? { found: false as const } : { found: true as const, lines: [entry] };
    }
    const line = groups[args[1]!];
    return line === undefined ? { found: false as const } : { found: true as const, lines: [line] };
  });
}

// /home/dev's tree as sshd accepts it: root's / and /home, the user's home, ~/.ssh and authorized_keys
const SAFE = {
  '/': { uid: 0, mode: DIR | 0o755 },
  '/home': { uid: 0, mode: DIR | 0o755 },
  '/home/dev': { uid: USER, mode: DIR | 0o750 },
  '/home/dev/.ssh': { uid: USER, mode: DIR | 0o700 },
  '/home/dev/.ssh/authorized_keys': { uid: USER, mode: FILE | 0o600 },
};
const KEYS = '/home/dev/.ssh/authorized_keys';
const DEBIAN = { ...SAFE, [DEBIAN_MARK]: { uid: 0, mode: FILE | 0o644 } };

const walk = (log = vi.fn(), lookup: ReturnType<typeof lookupOf> = lookupOf({})) => strictModesProblem(KEYS, '/home/dev', { uid: USER, lookup, log });

describe('strictModesProblem (openssh misc.c safe_path)', () => {
  it('names a home other users can write to, with its permission bits', async () => {
    const tree = fakeTree({ ...SAFE, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    expect(await walk()).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
    expect(tree.judged()).toEqual([KEYS, '/home/dev/.ssh', '/home/dev']);
  });

  it('names an authorized_keys file already present with mode 0664', async () => {
    fakeTree({ ...SAFE, [KEYS]: { uid: USER, mode: FILE | 0o664 } });
    expect(await walk()).toEqual({ path: KEYS, problem: 'writable', mode: 0o664 });
  });

  it('names a folder another user owns, owner before writable on the same folder, and keeps setuid and sticky bits in mode', async () => {
    fakeTree({ ...SAFE, '/home/dev/.ssh': { uid: USER + 1, mode: DIR | 0o700 } });
    expect(await walk()).toEqual({ path: '/home/dev/.ssh', problem: 'owner', mode: 0o700 });
    fakeTree({ ...SAFE, '/home/dev': { uid: USER + 1, mode: DIR | 0o1777 } });
    expect(await walk()).toEqual({ path: '/home/dev', problem: 'owner', mode: 0o1777 });
  });

  it('passes folders and a file root owns with mode 0755', async () => {
    fakeTree({ ...SAFE, '/home/dev': { uid: 0, mode: DIR | 0o755 }, '/home/dev/.ssh': { uid: 0, mode: DIR | 0o755 }, [KEYS]: { uid: 0, mode: FILE | 0o644 } });
    expect(await walk()).toBeUndefined();
  });

  it('stops after judging the home\'s realpath, so a writable folder above the home is never named', async () => {
    const tree = fakeTree({ ...SAFE, '/home': { uid: 0, mode: DIR | 0o777 }, '/': { uid: USER + 1, mode: DIR | 0o777 } });
    expect(await walk()).toBeUndefined();
    expect(tree.judged()).toEqual([KEYS, '/home/dev/.ssh', '/home/dev']);
    // a home reached through a symlink stops at its target, and the folders of the link's own path are never judged
    const linked = fakeTree({
      '/data': { uid: 0, mode: DIR | 0o777 },
      '/data/dev': { uid: USER, mode: DIR | 0o700 },
      '/data/dev/.ssh': { uid: USER, mode: DIR | 0o700 },
      '/data/dev/.ssh/authorized_keys': { uid: USER, mode: FILE | 0o600 },
    }, { '/home/dev': '/data/dev', [KEYS]: '/data/dev/.ssh/authorized_keys' });
    expect(await walk()).toBeUndefined();
    expect(linked.judged()).toEqual(['/data/dev/.ssh/authorized_keys', '/data/dev/.ssh', '/data/dev']);
  });

  it('walks to / and judges it when the file\'s realpath is outside the home, a sticky folder included', async () => {
    const outside = {
      ...SAFE,
      '/srv': { uid: 0, mode: DIR | 0o755 },
      '/srv/keys': { uid: USER, mode: DIR | 0o700 },
      '/srv/keys/authorized_keys': { uid: USER, mode: FILE | 0o600 },
    };
    const links = { [KEYS]: '/srv/keys/authorized_keys' };
    const tree = fakeTree(outside, links);
    expect(await walk()).toBeUndefined();
    expect(tree.judged()).toEqual(['/srv/keys/authorized_keys', '/srv/keys', '/srv', '/']);
    fakeTree({ ...outside, '/': { uid: 0, mode: DIR | 0o1777 } }, links);
    expect(await walk()).toEqual({ path: '/', problem: 'writable', mode: 0o1777, rootOwned: true });
  });

  it('says when root owns the writable element, whose mode the user cannot change, and not when the user is root', async () => {
    fakeTree({ ...SAFE, '/home/dev': { uid: 0, mode: DIR | 0o775 } });
    expect(await walk()).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775, rootOwned: true });
    fakeTree({ ...SAFE, '/home/dev': { uid: 0, mode: DIR | 0o757 } });
    expect(await walk()).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o757, rootOwned: true });
    fakeTree({ '/root': { uid: 0, mode: DIR | 0o775 }, '/root/.ssh': { uid: 0, mode: DIR | 0o700 }, '/root/.ssh/authorized_keys': { uid: 0, mode: FILE | 0o600 } });
    expect(await strictModesProblem('/root/.ssh/authorized_keys', '/root', { uid: 0, lookup: lookupOf({}), log: vi.fn() })).toEqual({ path: '/root', problem: 'writable', mode: 0o775 });
  });

  it('walks to / when the home\'s realpath fails, as sshd does, and logs it', async () => {
    const log = vi.fn();
    const tree = fakeTree({ ...SAFE, '/home': { uid: 0, mode: DIR | 0o775 } }, { '/home/dev': 'ENOENT' });
    expect(await walk(log)).toEqual({ path: '/home', problem: 'writable', mode: 0o775, rootOwned: true });
    expect(tree.judged()).toEqual([KEYS, '/home/dev/.ssh', '/home/dev', '/home']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[keys] realpath /home/dev failed'));
  });

  it('names nothing and logs when the file\'s realpath or a folder\'s stat fails', async () => {
    const log = vi.fn();
    fakeTree(SAFE, { [KEYS]: 'ENOENT' });
    expect(await walk(log)).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`[keys] realpath ${KEYS} failed`));
    const { '/home/dev/.ssh': _unreadable, ...rest } = SAFE;
    fakeTree({ ...rest, '/home/dev': { uid: USER, mode: DIR | 0o777 } });
    expect(await walk(log)).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[keys] stat /home/dev/.ssh failed'));
  });
});

describe('strictModesProblem on a Debian-family host (user-group-modes.patch)', () => {
  it('passes a group write bit when the element\'s group is the user\'s private group, looking up only for that element', async () => {
    const tree = fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 }, [KEYS]: { uid: USER, mode: FILE | 0o664 } });
    const lookup = lookupOf({ 1000: 'dev:x:1000:' });
    expect(await walk(vi.fn(), lookup)).toBeUndefined();
    expect(lookup.mock.calls.map(([args]) => args)).toEqual([['group', '1000'], ['passwd'], ['passwd', '1000'], ['group', '1000'], ['passwd'], ['passwd', '1000']]);
    // the owner is looked up by uid, as getpwuid finds a network user that enumeration leaves out
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    const unlisted = vi.fn(async (args: readonly string[]) => (args.length === 1 ? { found: true as const, lines: PASSWD.filter((line) => !line.startsWith('dev:')) } : lookupOf({ 1000: 'dev:x:1000:dev' })(args)));
    expect(await walk(vi.fn(), unlisted)).toBeUndefined();
    expect(tree.marks()).toBe(1);
    // the owner alone listed as a supplementary member passes too
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    expect(await walk(vi.fn(), lookupOf({ 1000: 'dev:x:1000:dev' }))).toBeUndefined();
  });

  it('refuses a group with another supplementary member, or one member who is not the owner', async () => {
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    expect(await walk(vi.fn(), lookupOf({ 1000: 'dev:x:1000:dev,ops' }))).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
    expect(await walk(vi.fn(), lookupOf({ 1000: 'dev:x:1000:ops' }))).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
  });

  it('refuses a group that is another user\'s primary group too', async () => {
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    const passwd = [...PASSWD, 'guest:x:1002:1000::/home/guest:/bin/sh'];
    expect(await walk(vi.fn(), lookupOf({ 1000: 'dev:x:1000:' }, passwd))).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
  });

  it('refuses a group getent does not find, a group nobody is in, and an owner getent does not find', async () => {
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, gid: 1005, mode: DIR | 0o775 } });
    expect(await walk(vi.fn(), lookupOf({}))).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
    expect(await walk(vi.fn(), lookupOf({ 1005: 'empty:x:1005:' }))).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    expect(await walk(vi.fn(), lookupOf({ 1000: 'dev:x:1000:' }, PASSWD.filter((line) => !line.startsWith('dev:'))))).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
  });

  it('refuses an other-write bit without looking anything up', async () => {
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o757 } });
    const lookup = lookupOf({ 1000: 'dev:x:1000:' });
    expect(await walk(vi.fn(), lookup)).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o757 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('names nothing and logs when getent cannot answer or the Debian mark cannot be read', async () => {
    const log = vi.fn();
    fakeTree({ ...DEBIAN, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    const lookup = vi.fn(async () => Promise.reject(new Error('getent group 1000 exited 1: boom')));
    expect(await walk(log, lookup)).toBeUndefined();
    expect(log).toHaveBeenCalledWith('[keys] getent failed, so the StrictModes check names nothing: getent group 1000 exited 1: boom');
    fakeTree({ ...SAFE, [DEBIAN_MARK]: 'EACCES', '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    expect(await walk(log)).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`[keys] stat ${DEBIAN_MARK} failed, so the StrictModes check names nothing`));
  });

  it('refuses a group write bit on any other host, even in a private group, without looking anything up', async () => {
    const tree = fakeTree({ ...SAFE, '/home/dev': { uid: USER, mode: DIR | 0o775 } });
    const lookup = lookupOf({ 1000: 'dev:x:1000:' });
    expect(await walk(vi.fn(), lookup)).toEqual({ path: '/home/dev', problem: 'writable', mode: 0o775 });
    expect(lookup).not.toHaveBeenCalled();
    expect(tree.marks()).toBe(1);
  });
});

describe('the StrictModes problem on the install reply', () => {
  it('rides on an installed and on a present reply', async () => {
    const unsafePath = { path: '/home/dev', problem: 'writable', mode: 0o775 } as const;
    const strictModes = vi.fn(async () => unsafePath);
    const { deps, home, file } = await posixHome({ strictModes });
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'installed', path: file, unsafePath });
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'present', path: file, unsafePath });
    expect(strictModes).toHaveBeenCalledWith(file, home, { uid: deps.uid, lookup: expect.any(Function), log: deps.log });
  });

  it('looks groups and users up with getent at its absolute path, exit 2 as no such entry and any other exit as no answer', async () => {
    const strictModes = vi.fn<AuthorizedKeysDeps['strictModes']>(async () => undefined);
    const answers: RunOutput[] = [
      { exit: { code: 0, signal: null }, stdout: Buffer.from('dev:x:1000:\n'), stderr: Buffer.alloc(0) },
      { exit: { code: 2, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
      { exit: { code: 1, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('Unknown database') },
    ];
    const run = vi.fn(async (_spec: SpawnSpec, _options: { readonly timeoutMs: number }) => answers.shift()!);
    const { deps } = await posixHome({ strictModes, run });
    await installAuthorizedKey(KEY, deps);
    const { lookup } = strictModes.mock.calls[0]![2];
    expect(await lookup(['group', '1000'])).toEqual({ found: true, lines: ['dev:x:1000:'] });
    expect(run.mock.calls[0]![0]).toMatchObject({ file: '/usr/bin/getent', args: ['group', '1000'] });
    expect(await lookup(['group', '1005'])).toEqual({ found: false });
    await expect(lookup(['passwd'])).rejects.toThrow('getent passwd exited 1: Unknown database');
    const missing = await posixHome({ strictModes, getent: async () => undefined });
    await installAuthorizedKey(KEY, missing.deps);
    await expect(strictModes.mock.calls[1]![2].lookup(['passwd'])).rejects.toThrow('getent is not installed');
  });

  it('is not looked for after a failed install', async () => {
    const strictModes = vi.fn(async () => undefined);
    const { deps, home, file } = await posixHome({ strictModes });
    await fs.mkdir(path.join(home, '.ssh'));
    await fs.writeFile(file, `command="/bin/false" ${KEY}\n`);
    expect((await installAuthorizedKey(KEY, deps)).result).toBe('failed');
    expect(strictModes).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('names a real home made group-writable with chmod 0775 (POSIX modes; Windows reports none)', async () => {
    // getent finds no group, so a Debian-family runner, whose real groups vary, refuses the group write bit too
    const noEntry: RunOutput = { exit: { code: 2, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    const { deps, home, file } = await posixHome({ strictModes: strictModesProblem, run: async () => noEntry });
    await fs.chmod(home, 0o775);
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'installed', path: file, unsafePath: { path: await fs.realpath(home), problem: 'writable', mode: 0o775 } });
    await fs.chmod(home, 0o755);
    expect(await installAuthorizedKey(KEY, deps)).toEqual({ result: 'present', path: file });
  });

  it('crosses the wire only as an absolute path, owner or writable, permission bits and whether root owns it', () => {
    const parse = CLIENT_TO_CONTROL.requests['ssh.installAuthorizedKey'].result;
    const reply = (unsafePath: unknown) => parse({ result: 'installed', path: KEYS, unsafePath });
    expect(reply({ path: '/home/dev', problem: 'writable', mode: 0o775 })).toEqual({ result: 'installed', path: KEYS, unsafePath: { path: '/home/dev', problem: 'writable', mode: 0o775 } });
    expect(reply({ path: '/srv', problem: 'writable', mode: 0o777, rootOwned: true })).toMatchObject({ unsafePath: { path: '/srv', rootOwned: true } });
    expect(parse({ result: 'present', path: KEYS, unsafePath: { path: '/', problem: 'owner', mode: 0o7777 } })).not.toBe(INVALID);
    expect(parse({ result: 'present', path: KEYS })).toEqual({ result: 'present', path: KEYS });
    for (const bad of [
      { path: '', problem: 'writable', mode: 0o775 },
      { path: 'home/dev', problem: 'writable', mode: 0o775 },
      { path: 7, problem: 'writable', mode: 0o775 },
      { path: '/home/dev', problem: 'group', mode: 0o775 },
      { path: '/home/dev', problem: 'writable', mode: 0o10000 },
      { path: '/home/dev', problem: 'writable', mode: -1 },
      { path: '/home/dev', problem: 'writable', mode: 1.5 },
      { path: '/home/dev', problem: 'writable' },
      { path: '/home/dev', problem: 'writable', mode: 0o775, rootOwned: 'yes' },
      'writable',
    ]) expect(reply(bad), JSON.stringify(bad)).toBe(INVALID);
  });
});
