import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installProcessLauncher, LauncherWorkerDiedError, processLauncher, runProcess, type LaunchedProcess } from '../../process-launcher';
import { findOnAbsolutePathAsync, windowsPowerShell, windowsSystemTool } from '../../system-tools';
import { restrictToUserAndSystem, type ToolRunner } from '../../owner-only-acl';
import PRIVATIZE_WINDOWS from '../privatize-windows.ps1';
import { checkDamoclesHome, ensurePrivateDamoclesHome, homeIsRepaired, privatizeHome, quarantineHome, type HomeDeps, type RepairOutcome } from '..';
import { classifyHome, homeIsPrivate } from '../local';
import { forgetFilledHome, homeFilledAtCreation } from '../create-home';
import { classifyOutcome } from '../privatize';
import { aclIsPrivate, mayBeNobody, savedDescriptor } from '../windows-acl';
import { stageFrame, WINDOWS_ADD_TYPE } from '../windows-stage0';

// the stages inherit this process's environment
beforeEach(() => vi.stubEnv('CODEX_HOME', ''));

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A home under the temp folder, its .damocles not made yet; every test names it, so none reaches this user's own. */
function tempHome(): { readonly home: string; readonly folder: string } {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-home-')));
  made.push(home);
  return { home, folder: path.join(home, '.damocles') };
}

const recorder = (codes: Readonly<Record<string, number>> = {}): { readonly calls: string[]; readonly run: ToolRunner } => {
  const calls: string[] = [];
  return {
    calls,
    run: async (file, args) => {
      calls.push([path.basename(file), ...args].join(' '));
      return { code: codes[path.basename(file)] ?? 0, stdout: '' };
    },
  };
};

describe('ensurePrivateDamoclesHome', () => {
  it('leaves an existing folder alone, starting no tool', async () => {
    const { folder } = tempHome();
    fs.mkdirSync(folder);
    const { calls, run } = recorder();
    for (const platform of ['win32', 'darwin', 'linux'] as const) await ensurePrivateDamoclesHome({ folder, platform, run });
    expect(calls).toEqual([]);
  });

  it('removes the inherited ACL of a folder it makes on macOS with the system\'s own chmod', async () => {
    const { folder } = tempHome();
    const { calls, run } = recorder();
    await ensurePrivateDamoclesHome({ folder, platform: 'darwin', run: (file, args) => run(file, args) });
    expect(calls).toEqual([`chmod -N ${folder}`]);
    expect(fs.statSync(folder).isDirectory()).toBe(true);
  });

  it('never throws: a failed step is logged, and the folder is there', async () => {
    const { folder } = tempHome();
    const lines: string[] = [];
    await ensurePrivateDamoclesHome({ folder, platform: 'darwin', run: recorder({ chmod: 1 }).run, log: (line) => lines.push(line) });
    expect(fs.existsSync(folder)).toBe(true);
    expect(lines.join('\n')).toContain('removing the inherited ACL');
    await ensurePrivateDamoclesHome({ folder: path.join(folder, 'missing', '.damocles'), log: (line) => lines.push(line) });
    expect(lines.join('\n')).toContain('failed');
  });

  it('remembers a folder another account filled while it was made, which its own permissions do not show', async () => {
    const { folder, lines } = await filledHome();
    expect(homeFilledAtCreation(folder)).toBe(true);
    expect(lines.join('\n')).toContain('hooks.json');
    expect(homeFilledAtCreation(tempHome().folder)).toBe(false);
  });

  it('takes an entry of this user\'s own on macOS and Linux for another Damocles process that started with it', async () => {
    const own = process.getuid?.() ?? 1000;
    if (process.getuid === undefined) Object.defineProperty(process, 'getuid', { value: () => own, configurable: true });
    try {
      expect(homeFilledAtCreation((await filledHome(own)).folder)).toBe(false);
    } finally {
      if (process.platform === 'win32') delete (process as { getuid?: unknown }).getuid;
    }
  });
});

/** A home whose folder held a file of the account `uid` right after it was made, as an inherited ACL lets one in on macOS. */
async function filledHome(uid = 4242): Promise<{ readonly home: string; readonly folder: string; readonly lines: readonly string[] }> {
  const { home, folder } = tempHome();
  const lines: string[] = [];
  const { lstat } = fs.promises;
  const stub = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file: fs.PathLike) => Object.assign(await lstat(file), { uid })) as typeof lstat);
  try {
    await ensurePrivateDamoclesHome({
      folder,
      platform: 'darwin',
      run: async () => {
        fs.writeFileSync(path.join(folder, 'hooks.json'), '{}');
        return { code: 0, stdout: '' };
      },
      log: (line) => lines.push(line),
    });
  } finally {
    stub.mockRestore();
  }
  // what the Windows form of the creation would have done
  await restrictToUserAndSystem(folder);
  return { home, folder, lines };
}

const HOME_PARAMS = { access: 'change', whoKind: 'user', whoName: 'bob', acl: 0, sshKeys: 0 } as const;
/** A stage that only classifies: nothing found, a class of folder, or no answer. */
const classified = (folder: string, exposure?: 'read' | 'write' | 'failed'): NonNullable<HomeDeps['stage']> => async () => (exposure === 'failed'
  ? { code: 1, lines: [] }
  : { code: 0, lines: [JSON.stringify({ kind: 'home', ...(exposure === undefined ? {} : { params: { ...HOME_PARAMS, folder, exposure, entry: path.join(folder, 'hooks.json') } }) })] });

describe('a home another account filled as it was made', () => {
  const marker = (folder: string): string => path.join(folder, 'server', 'repair-pending');

  it('is marked by the launch check that finds something there to change, so a process that never saw it made still asks for the repair', async () => {
    const { folder } = await filledHome();
    const finding = { kind: 'open', folder, exposure: 'write', evidence: { ...HOME_PARAMS, folder, exposure: 'write', entry: path.join(folder, 'hooks.json') } };
    await expect(checkDamoclesHome({ folder, log: () => undefined, stage: classified(folder, 'write') })).resolves.toEqual(finding);
    expect(fs.readFileSync(marker(folder), 'utf8')).toBe('');
    await expect(checkDamoclesHome({ folder, log: () => undefined, stage: classified(folder, 'write') })).resolves.toEqual(finding);
    // the next process knows only the folder
    forgetFilledHome(folder);
    await expect(homeIsRepaired({ folder, log: () => undefined, stage: classified(folder) })).resolves.toBe(false);
    await expect(checkDamoclesHome({ folder, log: () => undefined })).resolves.toEqual({ kind: 'pending', folder, hosts: [] });
  });

  it.each(['already', 'absent'])('is remembered no more once a write repair answers %s, since another app repaired it', async (kind) => {
    const { folder } = await filledHome();
    const stage = async () => ({ code: 0, lines: ['{"kind":"step","step":"stop"}', JSON.stringify({ kind })] });
    await expect(quarantineHome({ folder, log: () => undefined, stage })).resolves.toMatchObject({ ok: true });
    expect(homeFilledAtCreation(folder)).toBe(false);
  });

  it('is not marked while nothing in it can be changed', async () => {
    const { folder } = await filledHome();
    await checkDamoclesHome({ folder, log: () => undefined, stage: classified(folder, 'read') });
    expect(fs.existsSync(path.join(folder, 'server'))).toBe(false);
  });

  // what the other account left at `server` decides neither whether the folder is marked nor where the marker goes
  it.each<[string, (server: string, elsewhere: string) => void]>([
    ['a link', (server, elsewhere) => fs.symlinkSync(elsewhere, server, 'junction')],
    ['a file', (server) => fs.writeFileSync(server, '')],
    ['a folder of that account', (server) => fs.mkdirSync(server)],
  ])('is marked in a server folder of its own when %s is in its place, which is set aside', async (what, plant) => {
    const { home, folder } = await filledHome();
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const server = path.join(folder, 'server');
    plant(server, elsewhere);
    const { lstat } = fs.promises;
    const { getuid } = process;
    const planted = what === 'a folder of that account' ? fs.statSync(server).ino : undefined;
    const stub = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file: fs.PathLike) => {
      const stat = await lstat(file);
      return Object.assign(stat, { uid: stat.ino === planted ? 4242 : 1000 });
    }) as typeof lstat);
    Object.defineProperty(process, 'getuid', { value: () => 1000, configurable: true });
    try {
      await expect(checkDamoclesHome({ folder, log: () => undefined, stage: classified(folder, 'write') })).resolves.toMatchObject({ exposure: 'write' });
    } finally {
      stub.mockRestore();
      if (getuid === undefined) delete (process as { getuid?: unknown }).getuid;
      else Object.defineProperty(process, 'getuid', { value: getuid, configurable: true });
    }
    expect(fs.lstatSync(server).isDirectory()).toBe(true);
    expect(fs.readFileSync(marker(folder), 'utf8')).toBe('');
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(fs.readdirSync(folder).filter((name) => name.startsWith('.server-aside-'))).toHaveLength(1);
  });

  // Windows shows no owner there: one whose ACL shuts this user out is told by the refused write
  it('is marked in a server folder of its own when the one in its place refuses the marker', async () => {
    const { folder } = await filledHome();
    fs.mkdirSync(path.join(folder, 'server'));
    const stub = vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }));
    try {
      await checkDamoclesHome({ folder, log: () => undefined, stage: classified(folder, 'write') });
    } finally {
      stub.mockRestore();
    }
    expect(fs.readFileSync(marker(folder), 'utf8')).toBe('');
    expect(fs.readdirSync(folder).filter((name) => name.startsWith('.server-aside-'))).toHaveLength(1);
  });
});

describe('whether the folder still needs its repair', () => {
  // a closed top keeps other accounts from an entry they may read on macOS and Linux, and not on Windows
  it('is settled by the classification once the top is private and unmarked: no more while nothing in it can be changed or, on Windows, read', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    const repaired = (exposure?: 'read' | 'write' | 'failed') => homeIsRepaired({ folder, log: () => undefined, stage: classified(folder, exposure) });
    await expect(repaired()).resolves.toBe(true);
    await expect(repaired('read')).resolves.toBe(process.platform !== 'win32');
    await expect(repaired('write')).resolves.toBe(false);
    await expect(repaired('failed')).resolves.toBe(false);
  });

  it('starts no stage while the top is open or marked', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    fs.mkdirSync(path.join(folder, 'server'));
    fs.writeFileSync(path.join(folder, 'server', 'repair-pending'), '');
    const stage = vi.fn(classified(folder));
    await expect(homeIsRepaired({ folder, log: () => undefined, stage })).resolves.toBe(false);
    fs.rmSync(path.join(folder, 'server'), { recursive: true });
    await expect(homeIsRepaired({ folder, log: () => undefined, stage, ...opened(folder) })).resolves.toBe(false);
    expect(stage).not.toHaveBeenCalled();
  });
});

/** Opens the folder to others; on Windows, as an icacls that saves no ACL reads it, which also counts as open. */
function opened(folder: string): Pick<HomeDeps, 'run'> {
  if (process.platform === 'win32') return { run: async () => ({ code: 1, stdout: '' }) };
  fs.chmodSync(folder, 0o755);
  return {};
}

describe('the launch check', () => {
  it('finds nothing without a folder, starting no tool', async () => {
    const { folder } = tempHome();
    const { calls, run } = recorder();
    await expect(checkDamoclesHome({ folder, log: () => undefined, run })).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('reads only one home line of a stage that exited 0', () => {
    const params = { folder: '/home/ci/.damocles', exposure: 'read', entry: '/home/ci/.damocles', access: 'read', whoKind: 'group', whoName: 'staff', acl: 0, sshKeys: 1 };
    expect(classifyOutcome([JSON.stringify({ kind: 'home', params })], 0)).toEqual(params);
    expect(classifyOutcome(['{"kind":"home"}'], 0)).toBe('private');
    for (const [lines, code] of [[[], 0], [['{"kind":"home"}'], 1], [['{"kind":"home"}', '{"kind":"home"}'], 0], [['{"kind":"privated"}'], 0], [[JSON.stringify({ kind: 'home', params: { ...params, exposure: 'none' } })], 0], [['nope'], 0]] as const) {
      expect(classifyOutcome(lines, code), JSON.stringify(lines)).toBeUndefined();
    }
  });
});

describe('the read repair on this computer', () => {
  const line = (kind: string, item: object): string => JSON.stringify({ kind, ...item });
  const NOT_DELETED = '{"kind":"fail","code":"notDeleted","params":{}}';

  it('takes the stage\'s word on what stays, whose list of it outlives this process, and logs each item once', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    const [key, tokens] = [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'mcp', entry: 'mcp/oauth/a' }];
    const logged: string[] = [];
    const privatize = (code: number, ...lines: readonly string[]) => privatizeHome({ folder, log: (text) => logged.push(text), stage: async () => ({ code, lines }) });
    await expect(privatize(1, line('exposed', tokens), line('kept', key), NOT_DELETED)).resolves.toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [tokens], kept: [key] });
    expect(logged.filter((text) => /mcp\/oauth\/a|id_ed25519/.test(text))).toEqual(['[repair] deleted mcp/oauth/a (mcp), which other accounts could read', '[repair] ssh/id_ed25519 (sshKey) stays: it could not be deleted']);
    await expect(privatize(3)).resolves.toEqual({ ok: false, code: 'stageFailed', params: { code: 'exit', exitCode: '3' } });
    await expect(privatize(0, line('exposed', key), '{"kind":"privated"}')).resolves.toEqual({ ok: true, exposed: [key] });
  });

  it('names each provider of pi\'s sign-in file, and the file once for those past the stage\'s own limit', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    fs.mkdirSync(path.join(folder, 'pi', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'pi', 'agent', 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key' }, openai: { type: 'api_key' } }));
    const [file, anthropic, openai] = [{ secret: 'piAuth', entry: 'pi/agent/auth.json' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'openai' }];
    const privatize = (...items: readonly object[]) => privatizeHome({ folder, log: () => undefined, stage: async () => ({ code: 0, lines: [...items.map((item) => line('exposed', item)), '{"kind":"privated"}'] }) });
    await expect(privatize(file)).resolves.toEqual({ ok: true, exposed: [anthropic, openai] });
    await expect(privatize(anthropic, file)).resolves.toEqual({ ok: true, exposed: [anthropic, file] });
  });

  it('is no success while the folder it leaves is open, whatever the stage said, and is one where there is no folder', async () => {
    const { folder } = tempHome();
    const stage = async () => ({ code: 0, lines: [line('exposed', { secret: 'sshKey', entry: 'ssh/id_ed25519' }), '{"kind":"privated"}'] });
    const exposed = [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }];
    await expect(privatizeHome({ folder, log: () => undefined, stage })).resolves.toEqual({ ok: true, exposed });
    await ensurePrivateDamoclesHome({ folder });
    await expect(privatizeHome({ folder, log: () => undefined, stage, ...opened(folder) })).resolves.toEqual({ ok: false, code: 'notMadePrivate', params: { folder, reason: '', cause: 'stillOpen' }, exposed });
  });
});

describe('a stage on this computer whose process is lost', () => {
  const lines = ['{"kind":"step","step":"stop"}', '{"kind":"step","step":"private"}', '{"kind":"step","step":"quarantine"}', JSON.stringify({ kind: 'quarantine', path: '/q' })];

  // a process whose lines arrive before its launcher worker dies, or that never starts
  async function lost(started: boolean, sent: readonly string[]): Promise<RepairOutcome> {
    const { folder } = tempHome();
    const error = new LauncherWorkerDiedError();
    const previous = installProcessLauncher({
      launch: () => {
        const rejected = Promise.reject(error);
        rejected.catch(() => undefined);
        return {
          pid: started ? Promise.resolve(1) : rejected,
          onData: (stream, listener) => void (stream === 'stdout' && started && listener(Buffer.from(sent.map((sentLine) => `@@DAMOCLES ${sentLine}\n`).join('')))),
          pauseOutput: () => undefined, resumeOutput: () => undefined, write: async () => undefined, end: () => undefined,
          exited: rejected, closed: rejected, leftRunning: Promise.resolve(false), exitAnchors: Promise.resolve([]), kill: () => undefined,
        };
      },
      createSessionJob: () => ({ id: 1, dispose: () => undefined }),
      dispose: async () => undefined,
    });
    try {
      return await quarantineHome({ folder, log: () => undefined });
    } finally {
      installProcessLauncher(previous!);
    }
  }

  it('keeps the lines that arrived, so a folder that moved stays named, and rejects only when it never started', async () => {
    await expect(lost(true, [...lines, '{"kind":"moved"}'])).resolves.toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, quarantine: '/q', left: [] });
    await expect(lost(false, [])).rejects.toThrow('stopped');
  });

  it('names the move it had planned when it was lost right before it said so', async () => {
    await expect(lost(true, lines)).resolves.toEqual({ ok: false, code: 'stageFailed', params: { code: 'killed' }, planned: { quarantine: '/q', left: [] } });
  });

  it('names that move as done when the folder is at its new place, or, where its entries move one by one, the server folder that goes last', async () => {
    const { home } = tempHome();
    const quarantine = path.join(home, '.damocles-quarantine-1');
    const at = (place: string): readonly string[] => [...lines.slice(0, -1), JSON.stringify({ kind: 'quarantine', path: place })];
    const failed = { ok: false, code: 'stageFailed', params: { code: 'killed' } };
    fs.mkdirSync(quarantine);
    await expect(lost(true, at(quarantine))).resolves.toEqual({ ...failed, quarantine, left: [] });
    const entries = `${quarantine}-*`;
    fs.mkdirSync(`${quarantine}-chats`);
    await expect(lost(true, at(entries))).resolves.toEqual({ ...failed, planned: { quarantine: entries, left: [] } });
    fs.mkdirSync(`${quarantine}-server`);
    await expect(lost(true, at(entries))).resolves.toEqual({ ...failed, quarantine: entries, left: [] });
  });
});

describe('the Windows ACL rules in TypeScript', () => {
  const user = 'S-1-5-21-1-2-3-1001';

  it('take the user, SYSTEM, Administrators and the owner\'s own accounts, and no other read or write grant', () => {
    expect(aclIsPrivate(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)`, user)).toBe(true);
    expect(aclIsPrivate(`O:${user}G:S-1-5-21-1-2-3-513D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${user})`, user)).toBe(true);
    // traverse alone shows nothing of the folder
    expect(aclIsPrivate(`D:(A;;FA;;;${user})(A;;WPRC;;;BU)`, user)).toBe(true);
    expect(aclIsPrivate(`D:(A;;FA;;;${user})(D;;FA;;;WD)`, user)).toBe(true);
    for (const entry of ['(A;OICI;0x1200a9;;;BU)', '(A;;FR;;;WD)', '(A;;GR;;;AU)', '(A;OICIIO;GA;;;AU)', '(A;;SD;;;S-1-5-21-1-2-3-1002)', '(A;;CC;;;BU)', '(XA;;FA;;;WD;(Member_of {SID(BA)}))', '(A;;QQ;;;BU)']) {
      expect(aclIsPrivate(`D:(A;;FA;;;${user})${entry}`, user), entry).toBe(false);
    }
  });

  it('refuse another owner where the descriptor names one, a missing or null DACL and text that is no descriptor', () => {
    for (const sddl of [`O:S-1-5-21-1-2-3-1002D:(A;;FA;;;${user})`, 'D:NO_ACCESS_CONTROL', `O:${user}`, '', `D:(A;;FA;;;${user}`, 'D:(A;;FA)']) expect(aclIsPrivate(sddl, user), sddl).toBe(false);
  });

  it('take a grant to an app container or a capability as no other account\'s, but never one as the owner', () => {
    for (const sid of ['AC', 'S-1-15-2-2', 'S-1-15-3-1024-1-2-3-4-5-6-7-8']) {
      expect(aclIsPrivate(`D:(A;;FA;;;${user})(A;OICI;FA;;;${sid})`, user), sid).toBe(true);
      expect(aclIsPrivate(`O:${sid}D:(A;;FA;;;${user})`, user), sid).toBe(false);
    }
  });

  it('read LA as the user only while the user is the built-in Administrator', () => {
    expect(aclIsPrivate('D:(A;;FA;;;LA)', 'S-1-5-21-1-2-3-500')).toBe(true);
    expect(aclIsPrivate('D:(A;;FA;;;LA)', user)).toBe(false);
  });

  // whether such an account is gone only Windows can say, so the check asks a stage about it
  it('leave out the entries of an account nobody may have only when told to, and never as the owner', () => {
    const [local, foreign] = ['S-1-5-21-1-2-3-1002', 'S-1-5-21-1-2-1002'];
    const left = (sddl: string): boolean => aclIsPrivate(sddl, user, mayBeNobody);
    expect([aclIsPrivate(`D:(A;;FA;;;${user})(A;OICI;FA;;;${local})`, user), left(`D:(A;;FA;;;${user})(A;OICI;FA;;;${local})`)]).toEqual([false, true]);
    for (const account of [foreign, 'BU', 'LG', 'S-1-5-32-545', 'S-1-12-1-1-2-3-4', '']) expect(left(`D:(A;;FA;;;${user})(A;;FR;;;${local})(A;;FR;;;${account})`), account).toBe(false);
    expect(left(`O:${local}D:(A;;FA;;;${user})`)).toBe(false);
  });

  it('take the descriptor line of what icacls saves', () => {
    expect(savedDescriptor(Buffer.from('.damocles\r\nD:PAI(A;;FA;;;SY)\r\n', 'utf16le'))).toBe('D:PAI(A;;FA;;;SY)');
    expect(savedDescriptor(Buffer.from('', 'utf16le'))).toBeUndefined();
  });
});

describe('this computer\'s ~/.damocles on Windows', { timeout: 180_000 }, () => {
  const windows = process.platform === 'win32';
  const log = (): void => undefined;
  const powerShell = async (script: string): Promise<string> => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'));
    const { exit, stdout, stderr } = await runProcess({ file: windowsPowerShell(), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue'\n$ErrorActionPreference='Stop'\n${script}`, 'utf16le').toString('base64')], env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 120_000 });
    expect(exit?.code, stderr.toString('utf8')).toBe(0);
    return stdout.toString('utf8').trim();
  };
  const icacls = async (target: string, ...args: readonly string[]): Promise<void> => {
    const { exit } = await runProcess({ file: windowsSystemTool('icacls'), args: [target, ...args], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }, { timeoutMs: 60_000 });
    expect(exit?.code).toBe(0);
  };
  // an account of this machine's own numbering that none has, as a deleted one leaves it; the user's own SID may be a domain's
  const deletedAccount = (): Promise<string> => powerShell("[Console]::Out.Write(((Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=TRUE' | Where-Object { $_.SID -like '*-500' }).SID -replace '-500$', '-987654321'))");
  // icacls refuses an account Windows does not know
  const grant = (target: string, sid: string, rights: string): Promise<string> => powerShell([
    `$item = Get-Item -LiteralPath '${target}' -Force`,
    "$acl = $item.GetAccessControl('Access')",
    `$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier '${sid}'), '${rights}', '${fs.statSync(target).isDirectory() ? 'ContainerInherit, ObjectInherit' : 'None'}', 'None', 'Allow')))`,
    '$item.SetAccessControl($acl)',
  ].join('\n'));
  let user = '';
  // `<protected>|<sorted SIDs granted anything>`
  const aclOf = (target: string): Promise<string> => powerShell(`$acl = Get-Acl -LiteralPath '${target}'\n[Console]::Out.Write("$($acl.AreAccessRulesProtected)|" + ((@($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) | Sort-Object -Unique) -join ','))`);
  const ownAcl = (): string => [user, 'S-1-5-18'].sort().join(',');

  beforeAll(async () => {
    if (!windows) return;
    user = await powerShell('[Console]::Out.Write([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)');
    // the write repair ends every Damocles server of this user on the machine, so one running here outside the test stops the suite
    const outside = await powerShell("[Console]::Out.Write((@(Get-Process | Where-Object { $_.Path -match '\\\\\\d+\\.\\d+\\.\\d+[^\\\\]*-win32-(x64|arm64)\\\\node\\\\node\\.exe$' } | ForEach-Object { $_.Path }) -join ';'))");
    if (outside !== '') throw new Error(`a Damocles server runs on this machine: ${outside}`);
  }, 120_000);

  it.runIf(windows)('is made with the protected ACL of the user and SYSTEM alone, which everything in it inherits, and passes the check', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    expect(await aclOf(folder)).toBe(`True|${ownAcl()}`);
    fs.mkdirSync(path.join(folder, 'ssh'));
    fs.writeFileSync(path.join(folder, 'ssh', 'id_ed25519'), '');
    expect(await aclOf(path.join(folder, 'ssh', 'id_ed25519'))).toBe(`False|${ownAcl()}`);
    await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
  });

  it.runIf(windows)('passes the check with the profile\'s default ACL (user, SYSTEM and Administrators), starting icacls once and no stage', async () => {
    const { home, folder } = tempHome();
    await icacls(home, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F');
    fs.mkdirSync(folder);
    const files: string[] = [];
    await expect(checkDamoclesHome({ folder, log, run: async (file, args) => {
      files.push(path.basename(file));
      const { exit, stdout } = await runProcess({ file, args: [...args], windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return { code: exit?.code ?? null, stdout: stdout.toString('utf8') };
    } })).resolves.toBeUndefined();
    expect(files.filter((name) => name !== 'whoami.exe')).toEqual(['icacls.exe']);
  });

  it.runIf(windows)('finds a Users read grant as read and a Users write grant as write, naming the account', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    await icacls(folder, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
    expect(await checkDamoclesHome({ folder, log })).toMatchObject({ kind: 'open', folder, exposure: 'read', evidence: { entry: folder, access: 'read', whoKind: 'group', whoName: expect.stringMatching(/^[^\\]+\\[^\\]+$/), acl: 0, sshKeys: 0 } });
    await icacls(folder, '/grant', '*S-1-5-32-545:(OI)(CI)M');
    expect(await checkDamoclesHome({ folder, log })).toMatchObject({ kind: 'open', exposure: 'write', evidence: { entry: folder, access: 'change', whoKind: 'group' } });
    await icacls(folder, '/remove:g', '*S-1-5-32-545', '/grant', '*S-1-1-0:(OI)(CI)R');
    expect(await classifyHome({ folder, log })).toMatchObject({ exposure: 'read', whoKind: 'everyone', whoName: '' });
  });

  it.runIf(windows)('needs no repair for a deleted account\'s entries alone, on the folder and in it, and says so once; one of an account this machine has does', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    const hooks = path.join(folder, 'hooks.json');
    fs.writeFileSync(hooks, '{}');
    const deleted = await deletedAccount();
    await grant(folder, deleted, 'Modify');
    await grant(hooks, deleted, 'FullControl');
    const lines: string[] = [];
    await expect(checkDamoclesHome({ folder, log: (line) => lines.push(line) })).resolves.toBeUndefined();
    expect(lines.filter((line) => line.includes(deleted)), lines.join('\n')).toEqual([expect.stringContaining(folder)]);
    await expect(homeIsRepaired({ folder, log })).resolves.toBe(true);
    await expect(quarantineHome({ folder, log })).resolves.toMatchObject({ ok: true, already: true });
    // Guest, which none can delete
    await grant(folder, deleted.replace(/\d+$/, '501'), 'Modify');
    await expect(checkDamoclesHome({ folder, log })).resolves.toMatchObject({ kind: 'open', exposure: 'write', evidence: { entry: folder, access: 'change', whoKind: 'user' } });
    await expect(homeIsRepaired({ folder, log })).resolves.toBe(false);
  });

  it.runIf(windows)('needs no repair for the entries of an account Codex\'s sandbox made up on a computer joined to a domain, once the CODEX_HOME this app was started with lists it', async () => {
    const { home, folder } = tempHome();
    const madeUp = 'S-1-5-21-1111111111-2222222222-3333333333-1234567890';
    const codex = path.join(home, 'codex');
    await icacls(home, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F');
    await ensurePrivateDamoclesHome({ folder });
    await grant(folder, madeUp, 'Modify');
    fs.mkdirSync(codex);
    fs.writeFileSync(path.join(codex, 'cap_sid'), JSON.stringify({ workspace: madeUp, readonly: madeUp.replace(/\d+$/, '1') }));
    // the stage as such a computer runs it, the folders above this home, whose permissions differ by machine, left out of the judgement
    const joined = (chunk: string | Uint8Array): Buffer => {
      const frame = Buffer.from(chunk);
      const stage = frame.subarray(frame.indexOf('\n') + 1).toString('utf8');
      const edited = stage.replace('role != 0 && role != 2', 'role < 99').replace('int others = Others(', `int others = at.Length < ${home.length} ? 0 : Others(`);
      expect(edited.length).toBeGreaterThan(stage.length);
      return stageFrame(edited);
    };
    const inner = processLauncher();
    installProcessLauncher({
      launch: (spec, options) => new Proxy(inner.launch(spec, options), {
        get: (child, key: keyof LaunchedProcess) => (key === 'write' ? (chunk: string | Uint8Array) => child.write(joined(chunk)) : typeof child[key] === 'function' ? child[key].bind(child) : child[key]),
      }),
      createSessionJob: () => inner.createSessionJob(),
      dispose: () => inner.dispose(),
    });
    try {
      await expect(checkDamoclesHome({ folder, log })).resolves.toMatchObject({ kind: 'open', exposure: 'write', evidence: { entry: folder, whoKind: 'user', whoName: madeUp } });
      vi.stubEnv('CODEX_HOME', codex);
      await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
      await expect(homeIsRepaired({ folder, log })).resolves.toBe(true);
    } finally {
      installProcessLauncher(inner);
    }
  });

  // the junction's own permissions are the profile's, whatever the folder it leads to grants
  it.runIf(windows)('is judged and repaired by the folder a junction there leads to', async () => {
    const { home, folder } = tempHome();
    const target = path.join(home, 'elsewhere');
    await ensurePrivateDamoclesHome({ folder: target });
    fs.mkdirSync(path.join(target, 'ssh'));
    fs.writeFileSync(path.join(target, 'ssh', 'id_ed25519-0123'), '');
    fs.symlinkSync(target, folder, 'junction');
    await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
    await icacls(target, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
    expect(await checkDamoclesHome({ folder, log })).toMatchObject({ kind: 'open', folder, exposure: 'read', evidence: { folder, entry: folder, access: 'read', whoKind: 'group', sshKeys: 1 } });
    await icacls(target, '/grant', '*S-1-5-32-545:(OI)(CI)M');
    expect(await checkDamoclesHome({ folder, log })).toMatchObject({ exposure: 'write', evidence: { entry: folder, access: 'change' } });
    await icacls(target, '/grant:r', '*S-1-5-32-545:(OI)(CI)RX');
    await expect(privatizeHome({ folder, log })).resolves.toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519-0123' }] });
    expect(await aclOf(target)).toBe(`True|${ownAcl()}`);
    expect(fs.lstatSync(folder).isSymbolicLink()).toBe(true);
    await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
  });

  it.runIf(windows)('is open, never private, while its permissions cannot be read, and its repair says why it cannot help', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    // an OWNER RIGHTS entry takes the owner's own right to read the ACL; the delete right lets the test remove the folder
    await icacls(folder, '/reset');
    await icacls(folder, '/inheritance:r', '/grant:r', `*${user}:(RD,RA,D,S)`, '*S-1-3-4:(RD,RA,D,S)');
    await expect(classifyHome({ folder, log })).resolves.toBeUndefined();
    await expect(checkDamoclesHome({ folder, log })).resolves.toEqual({ kind: 'open', folder, exposure: 'read' });
    await expect(privatizeHome({ folder, log })).resolves.toEqual({ ok: false, code: 'notMadePrivate', params: { folder, reason: expect.stringMatching(/\S/) } });
  });

  it.runIf(windows)('still needs its repair while Users can read a key in it past the closed top, and none once nothing in it grants them anything', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    const key = path.join(folder, 'ssh', 'id_ed25519');
    fs.mkdirSync(path.dirname(key));
    fs.writeFileSync(key, '');
    await icacls(key, '/grant', '*S-1-5-32-545:R');
    await expect(homeIsPrivate({ folder, log })).resolves.toBe(true);
    await expect(homeIsRepaired({ folder, log })).resolves.toBe(false);
    await icacls(key, '/reset');
    await expect(homeIsRepaired({ folder, log })).resolves.toBe(true);
  });

  it.runIf(windows)('finds an interrupted repair\'s marker in a private folder, with the other machines it names', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    fs.mkdirSync(path.join(folder, 'server'));
    fs.writeFileSync(path.join(folder, 'server', 'repair-pending'), `build-02\n${os.hostname()}\nnot a host\n`);
    await expect(checkDamoclesHome({ folder, log })).resolves.toEqual({ kind: 'pending', folder, hosts: ['build-02'] });
  });

  it.runIf(windows)('agrees with Test-DamoclesFolderPrivate on every descriptor, its owner included', async () => {
    const { home } = tempHome();
    const deleted = await deletedAccount();
    const grants: Readonly<Record<string, readonly string[]>> = {
      own: [],
      // named as the check that asks a stage about the account takes a home
      'gone/.damocles': [],
      goneAndUsers: ['*S-1-5-32-545:(OI)(CI)R'],
      guest: [`*${deleted.replace(/\d+$/, '501')}:(OI)(CI)R`],
      administrators: ['*S-1-5-32-544:(OI)(CI)F'],
      usersRead: ['*S-1-5-32-545:(OI)(CI)R'],
      usersListOnly: ['*S-1-5-32-545:(RD)'],
      usersTraverse: ['*S-1-5-32-545:(X)'],
      usersReadAttributes: ['*S-1-5-32-545:(RA,RC,S)'],
      usersWriteInherited: ['*S-1-5-32-545:(OI)(CI)(IO)W'],
      everyone: ['*S-1-1-0:(OI)(CI)R'],
      authenticated: ['*S-1-5-11:(OI)(CI)M'],
      creatorOwner: ['*S-1-3-0:(OI)(CI)(IO)F', '*S-1-3-4:(OI)(CI)F'],
      guests: ['*S-1-5-32-546:(DE)'],
      appPackages: ['*S-1-15-2-1:(OI)(CI)F'],
      appCapability: ['*S-1-15-3-1:(OI)(CI)M'],
    };
    for (const [name, extra] of Object.entries(grants)) {
      fs.mkdirSync(path.join(home, name), { recursive: true });
      await icacls(path.join(home, name), '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, ...extra);
    }
    for (const name of ['gone/.damocles', 'goneAndUsers']) await grant(path.join(home, name), deleted, 'Modify');
    // as a home on another account's drive root: what the parent hands down
    fs.mkdirSync(path.join(home, 'parent'));
    await icacls(path.join(home, 'parent'), '/grant', '*S-1-5-11:(OI)(CI)M');
    fs.mkdirSync(path.join(home, 'parent', 'inherited'));
    const folders = [...Object.keys(grants).map((name) => path.join(home, name)), path.join(home, 'parent', 'inherited'), process.env['SystemRoot'] ?? 'C:\\Windows', path.join(process.env['SystemDrive'] ?? 'C:', path.sep)];
    // the user's alone by its descriptor, and no folder
    const file = path.join(home, 'file');
    fs.writeFileSync(file, '');
    await icacls(file, '/inheritance:r', '/grant:r', `*${user}:F`);
    const stage = [
      WINDOWS_ADD_TYPE,
      PRIVATIZE_WINDOWS.slice(0, PRIVATIZE_WINDOWS.indexOf('# BEGIN MAIN')),
      `foreach ($folder in @(${[...folders, file].map((folder) => `'${folder}'`).join(', ')})) { [Console]::Out.WriteLine("$(Test-DamoclesFolderPrivate $folder $true $true)|$((New-Object Security.AccessControl.DirectorySecurity($folder, [Security.AccessControl.AccessControlSections]'Access, Owner')).GetSecurityDescriptorSddlForm('Access, Owner'))") }`,
    ].join('\n');
    const script = path.join(home, 'stage.ps1');
    fs.writeFileSync(script, `\uFEFF${stage}`);
    const lines = (await powerShell(`$env:PSExecutionPolicyPreference = 'Bypass'\n& '${script}'`)).split(/\r?\n/);
    const ofFile = lines.pop();
    expect(ofFile).toMatch(/^False\|/);
    await expect(homeIsPrivate({ folder: file, log })).resolves.toBe(false);
    expect(lines).toHaveLength(folders.length);
    const seen = new Map(folders.map((folder, index) => [folder, lines[index]!]));
    for (const [folder, line] of seen) expect(aclIsPrivate(line.slice(line.indexOf('|') + 1), user, (account) => account === deleted), `${folder}: ${line}`).toBe(line.startsWith('True|'));
    // both answers, so the comparison means something
    expect(lines.filter((line) => line.startsWith('True|')).length).toBeGreaterThanOrEqual(4);
    expect(lines.filter((line) => line.startsWith('False|')).length).toBeGreaterThanOrEqual(6);
    // what icacls saves, without an owner, answers the same for folders the user owns
    for (const name of Object.keys(grants)) expect(await homeIsPrivate({ folder: path.join(home, name), log }), name).toBe(seen.get(path.join(home, name))!.startsWith('True|'));
  });

  it.runIf(windows)('is private after the read repair, which deletes and names only what others could read', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    for (const dir of ['server', 'ssh', path.join('pi', 'agent')]) fs.mkdirSync(path.join(folder, dir), { recursive: true });
    fs.writeFileSync(path.join(folder, 'ssh', 'id_ed25519-0123'), '');
    fs.writeFileSync(path.join(folder, 'pi', 'agent', 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'k' } }));
    await icacls(path.join(folder, 'server'), '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`);
    await icacls(folder, '/grant', '*S-1-5-32-545:(OI)(CI)R');
    const lines: string[] = [];
    await expect(privatizeHome({ folder, log: (line) => lines.push(line) })).resolves.toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519-0123' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }] });
    expect(lines).toContain('[repair] deleted ssh/id_ed25519-0123 (sshKey), which other accounts could read');
    expect(await aclOf(folder)).toBe(`True|${ownAcl()}`);
    await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
    // a second app's click on the same notice finds nothing left to do
    await expect(privatizeHome({ folder, log })).resolves.toEqual({ ok: true, exposed: [] });
  });

  it.runIf(windows)('never calls a secret deleted that a program keeps open, and deletes it on the next run though the folder is private by then', async () => {
    const { folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    const cookies = path.join(folder, 'browser-profile', 'Default', 'Cookies');
    fs.mkdirSync(path.dirname(cookies), { recursive: true });
    fs.writeFileSync(cookies, '');
    fs.mkdirSync(path.join(folder, 'ssh'));
    fs.writeFileSync(path.join(folder, 'ssh', 'id_ed25519-0123'), '');
    await icacls(folder, '/grant', '*S-1-5-32-545:(OI)(CI)R');
    // as Chrome holds its profile: no other process may delete it
    const holder = processLauncher().launch({ file: windowsPowerShell(), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::Open('${cookies}','Open','ReadWrite','ReadWrite');[Console]::Out.WriteLine('open');[void][Console]::In.ReadLine();$f.Close()`], windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise<void>((resolve) => holder.onData('stdout', () => resolve()));
    const profile = { secret: 'browserProfile', entry: 'browser-profile' };
    try {
      await expect(privatizeHome({ folder, log })).resolves.toEqual({ ok: false, code: 'notDeleted', params: {}, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519-0123' }], kept: [profile] });
      expect(await aclOf(folder)).toBe(`True|${ownAcl()}`);
      await expect(privatizeHome({ folder, log })).resolves.toMatchObject({ code: 'notDeleted', exposed: [], kept: [profile] });
    } finally {
      holder.end('\n');
      await holder.closed;
    }
    await expect(privatizeHome({ folder, log })).resolves.toEqual({ ok: true, exposed: [profile] });
    expect(fs.existsSync(path.join(folder, 'browser-profile'))).toBe(false);
    await expect(privatizeHome({ folder, log })).resolves.toEqual({ ok: true, exposed: [] });
  });

  it.runIf(windows)('moves aside in the write repair, leaving a fresh private folder', async () => {
    const { home, folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    fs.mkdirSync(path.join(folder, 'ssh'));
    fs.writeFileSync(path.join(folder, 'ssh', 'id_ed25519-0123'), '');
    fs.writeFileSync(path.join(folder, 'hooks.json'), '{}');
    await icacls(path.join(folder, 'hooks.json'), '/grant', '*S-1-5-32-545:M');
    const lines: string[] = [];
    const outcome = await quarantineHome({ folder, log: (line) => lines.push(line) });
    expect(outcome).toMatchObject({ ok: true, left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519-0123' }], evidence: { entry: path.join(folder, 'hooks.json'), access: 'change', whoKind: 'group' } });
    const quarantine = outcome.quarantine!;
    expect(path.dirname(quarantine)).toBe(home);
    expect(fs.readdirSync(path.join(quarantine, 'ssh'))).toEqual(['id_ed25519-0123']);
    expect(fs.readdirSync(folder)).toEqual([]);
    expect(await aclOf(folder)).toBe(`True|${ownAcl()}`);
    expect(lines).toEqual(expect.arrayContaining(['[repair] step stop', '[repair] step quarantine', `[repair] moved the folder to ${quarantine}`]));
    await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
  });

  it.runIf(windows)('stays where it is while a file in it is open, saying why, private and marked for the next launch', async () => {
    const { home, folder } = tempHome();
    await ensurePrivateDamoclesHome({ folder });
    fs.writeFileSync(path.join(folder, 'memory.db'), 'x');
    await icacls(folder, '/grant', '*S-1-5-32-545:(OI)(CI)M');
    const open = fs.openSync(path.join(folder, 'memory.db'), 'r');
    try {
      const outcome = await quarantineHome({ folder, log });
      expect(outcome).toMatchObject({ ok: false, code: 'quarantineFailed', params: { folder } });
      expect(outcome.quarantine).toBeUndefined();
      // the system's text in its language, then the path it is about
      const { reason } = (outcome as { readonly params: { readonly reason: string } }).params;
      expect(reason).toMatch(/^\S.*\S: \S.*\.damocles$/);
      expect(reason).not.toContain('Exception calling');
    } finally {
      fs.closeSync(open);
    }
    expect(fs.readdirSync(home).filter((name) => name.startsWith('.damocles'))).toEqual(['.damocles']);
    expect(await aclOf(folder)).toBe(`True|${ownAcl()}`);
    await expect(checkDamoclesHome({ folder, log })).resolves.toEqual({ kind: 'pending', folder, hosts: [] });
    await expect(quarantineHome({ folder, log })).resolves.toMatchObject({ ok: true });
  });
});

describe('this computer\'s ~/.damocles on macOS', { timeout: 60_000 }, () => {
  const log = (): void => undefined;
  const chmod = async (...args: readonly string[]): Promise<void> => {
    const { exit } = await runProcess({ file: '/bin/chmod', args: [...args], stdio: ['ignore', 'ignore', 'ignore'] }, { timeoutMs: 10_000 });
    expect(exit?.code).toBe(0);
  };

  // mode bits do not mask an inherited allow entry there, so 0700 alone would leave the folder open
  it.runIf(process.platform === 'darwin')('is made without the allow entries its home hands down, and is found open with one', async () => {
    const { home, folder } = tempHome();
    await chmod('+a', 'everyone allow list,search,readattr,readextattr,readsecurity,read,file_inherit,directory_inherit', home);
    await ensurePrivateDamoclesHome({ folder });
    await expect(checkDamoclesHome({ folder, log })).resolves.toBeUndefined();
    await chmod('+a', 'everyone allow list,search', folder);
    await expect(checkDamoclesHome({ folder, log })).resolves.toMatchObject({ kind: 'open', exposure: 'read', evidence: { entry: folder, whoKind: 'everyone' } });
    await chmod('+a', 'everyone allow add_file', folder);
    await expect(checkDamoclesHome({ folder, log })).resolves.toMatchObject({ exposure: 'write' });
  });
});

// pinned as scripts/server-targets.ts pins its alpineImage
const NODE_ALPINE = 'node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c';

describe('this computer\'s ~/.damocles in a Linux container', async () => {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  const linux = docker !== undefined && (await runProcess({ file: docker, args: ['info', '--format', '{{.OSType}}'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 })).stdout.toString('utf8').trim() === 'linux';
  const FOLDER = '/home/dev';
  // each case's setup in its own home, the steps of container-entry.ts, and what is printed after them; broken, what takes a program
  // of the system away while the case runs and what gives it back
  const cases: Readonly<Record<string, { readonly root?: string; readonly dev?: string; readonly steps: string; readonly after?: string; readonly broken?: readonly [string, string] }>> = {
    umask: { dev: 'umask 022', steps: 'ensure check', after: "stat -c '%a' .damocles" },
    defaultAcl: { root: 'setfacl -m d:u:bob:rwx .', steps: 'ensure check', after: "stat -c '%a' .damocles; getfacl -s .damocles 2>/dev/null; touch .damocles/later; getfacl -s .damocles/later 2>/dev/null" },
    // setfacl gone: the 0700 mask still denies the inherited entry
    // an open folder whose classification was killed, or could list nothing
    killedAwk: { dev: 'mkdir -m 755 .damocles', steps: 'check', broken: [`rm /usr/bin/awk && printf '%s\\n' '#!/bin/sh' '[ -z "\${CL_SERVER+x}" ] || kill -KILL $$' 'exec /bin/busybox awk "$@"' > /usr/bin/awk && chmod 755 /usr/bin/awk`, 'ln -sf /bin/busybox /usr/bin/awk'] },
    noFind: { dev: 'mkdir -m 755 .damocles', steps: 'check', broken: ['mv /usr/bin/find /usr/bin/find.off', 'mv /usr/bin/find.off /usr/bin/find'] },
    noSetfacl: { broken: ['mv /usr/bin/setfacl /usr/bin/setfacl.off', 'mv /usr/bin/setfacl.off /usr/bin/setfacl'], root: 'setfacl -m d:u:bob:rwx .', steps: 'ensure check', after: "stat -c '%a' .damocles; su bob -s /bin/sh -c 'ls $HOME_UNDER_TEST/.damocles' 2>&1 | tail -n 1" },
    read: { dev: 'mkdir -m 755 .damocles && mkdir -m 700 .damocles/server && mkdir -p .damocles/ssh .damocles/pi/agent && : > .damocles/ssh/id_ed25519 && printf \'{"anthropic":{"type":"api_key","key":"k"},"github-copilot":{"type":"oauth"}}\' > .damocles/pi/agent/auth.json', steps: 'check privatize check', after: "stat -c '%a' .damocles; find .damocles -type f" },
    write: { dev: 'mkdir -m 700 .damocles .damocles/ssh && (umask 077 && : > .damocles/ssh/id_ed25519 && : > .damocles/hooks.json) && chmod 755 .damocles && setfacl -m u:bob:rw- .damocles/hooks.json', steps: 'check quarantine check', after: "stat -c '%a' .damocles; ls -A .damocles; ls -A .damocles-quarantine-*" },
    openFile: { dev: 'mkdir -m 755 .damocles && : > .damocles/memory.db && chmod 666 .damocles/memory.db && exec 8<> .damocles/memory.db', steps: 'quarantine check', after: "echo later >&8; cat .damocles-quarantine-*/memory.db; ls -A .damocles" },
    privateFolder: { dev: 'mkdir -m 700 .damocles && : > .damocles/x && chmod 666 .damocles/x', steps: 'check' },
    linked: { dev: 'mkdir -m 755 elsewhere && ln -s elsewhere .damocles', steps: 'ensure check', after: 'readlink .damocles' },
    // another account's folder, which this user cannot even enter
    closed: { root: 'mkdir -m 700 .damocles', steps: 'check privatize quarantine' },
    // a profile holding a folder of root's, which this user cannot delete, beside a config file that is never deleted
    stuck: { root: 'mkdir -p .damocles/browser-profile/cache && : > .damocles/browser-profile/cache/file && chown dev:dev .damocles .damocles/browser-profile', dev: 'mkdir -m 700 .damocles/server && : > .damocles/mcp.json', steps: 'privatize privatize', after: "stat -c '%a %n' .damocles .damocles/mcp.json; :" },
  };
  const results = new Map<string, { readonly steps: Readonly<Record<string, unknown[]>>; readonly after: readonly string[] }>();

  beforeAll(async () => {
    if (!linux) return;
    const bundle = await build({ entryPoints: [path.join(__dirname, 'container-entry.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node24', loader: { '.sh': 'text', '.ps1': 'text' }, external: ['koffi'], logLevel: 'error' });
    const code = Buffer.from(bundle.outputFiles[0]!.contents).toString('base64').replace(/.{1,76}/g, '$&\n');
    const script = [
      'apk add --no-cache acl >/dev/null 2>&1 || exit 90',
      'adduser -D dev && adduser -D bob && chmod 755 /home/dev',
      ...Object.entries(cases).map(([name, { root }]) => `mkdir ${FOLDER}/${name} && cd ${FOLDER}/${name} && ${root ?? ':'} && chown dev:dev ${FOLDER}/${name}`),
      "base64 -d > /tmp/entry.cjs <<'BUNDLE'",
      `${code}BUNDLE`,
      ...Object.entries(cases).flatMap(([name, { dev, steps, after, broken }]) => [
        `cat > /tmp/${name}.sh <<'CASE'`,
        `cd ${FOLDER}/${name} || exit 1`,
        dev ?? ':',
        `HOME=${FOLDER}/${name} node /tmp/entry.cjs ${steps}`,
        "echo '-- after'",
        after ?? ':',
        'CASE',
        `printf '== %s\\n' ${name}`,
        ...(broken ? [broken[0]] : []),
        ...(name === 'noSetfacl' ? [`(cd ${FOLDER}/${name}; su dev -s /bin/sh /tmp/${name}.sh; su bob -s /bin/sh -c 'ls ${FOLDER}/${name}/.damocles' 2>&1 | sed 's/.*: /bob: /')`] : [`su dev -s /bin/sh /tmp/${name}.sh`]),
        ...(broken ? [broken[1]] : []),
      ]),
    ].join('\n');
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', NODE_ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 300_000 });
    expect(output.exit?.code, output.stderr.toString('utf8')).toBe(0);
    for (const part of output.stdout.toString('utf8').split(/^== /m).slice(1)) {
      const [name, ...lines] = part.split('\n');
      const at = lines.indexOf('-- after');
      const steps: Record<string, unknown[]> = {};
      for (const line of lines.slice(0, at)) {
        const space = line.indexOf(' ');
        (steps[line.slice(0, space)] ??= []).push(JSON.parse(line.slice(space + 1)));
      }
      results.set(name!, { steps, after: lines.slice(at + 1).filter((line) => line !== '') });
    }
    if (results.size < Object.keys(cases).length) throw new Error(output.stderr.toString('utf8'));
  }, 320_000);

  const skip = !linux ? 'needs Docker with Linux containers' : false;
  const of = (name: string) => results.get(name)!;

  it.skipIf(skip)('is made 0700 under umask 022 and under a home\'s default ACL, whose entries go, so a later file inherits none (needs Docker with Linux containers)', () => {
    expect(of('umask')).toEqual({ steps: { ensure: [null], check: [null] }, after: ['700'] });
    expect(of('defaultAcl')).toEqual({ steps: { ensure: [null], check: [null] }, after: ['700'] });
  });

  it.skipIf(skip)('is as private without setfacl: the mode masks the inherited entry (needs Docker with Linux containers)', () => {
    expect(of('noSetfacl').steps).toEqual({ ensure: [null], check: [null] });
    expect(of('noSetfacl').after).toEqual(expect.arrayContaining(['700', 'bob: Permission denied']));
  });

  it.skipIf(skip)('is read class at 0755, and private after the read repair, whose sign-ins are named one by one (needs Docker with Linux containers)', () => {
    const { steps, after } = of('read');
    expect(steps['check']).toEqual([expect.objectContaining({ kind: 'open', exposure: 'read', evidence: expect.objectContaining({ entry: `${FOLDER}/read/.damocles`, whoKind: 'everyone' }) }), null]);
    expect(steps['privatize']).toEqual([{ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }, { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }] }]);
    expect(after).toEqual(['700']);
  });

  it.skipIf(skip)('is write class once another account may change an entry, and starts fresh in the write repair (needs Docker with Linux containers)', () => {
    const { steps, after } = of('write');
    expect(steps['check']).toEqual([expect.objectContaining({ exposure: 'write', evidence: expect.objectContaining({ entry: `${FOLDER}/write/.damocles/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 1 }) }), null]);
    expect(steps['quarantine']).toEqual([expect.objectContaining({ ok: true, quarantine: expect.stringMatching(/^\/home\/dev\/write\/\.damocles-quarantine-\d{8}-\d{6}$/), left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] })]);
    expect(after).toEqual(['700', 'hooks.json', 'server', 'ssh']);
  });

  it.skipIf(skip)('moves with a file in it open, which then belongs to the quarantine (needs Docker with Linux containers)', () => {
    expect(of('openFile').steps).toMatchObject({ quarantine: [{ ok: true }], check: [null] });
    expect(of('openFile').after).toEqual(['later']);
  });

  it.skipIf(skip)('is private by its top folder alone, and a link the user made there is judged by what it reaches (needs Docker with Linux containers)', () => {
    expect(of('privateFolder').steps).toEqual({ check: [null] });
    expect(of('linked')).toMatchObject({ steps: { ensure: [null], check: [{ kind: 'open', exposure: 'read' }] }, after: ['elsewhere'] });
  });

  it.skipIf(skip)('is open, never private, when no stage could look into it, and either repair names the account whose folder it is (needs Docker with Linux containers)', () => {
    const folder = `${FOLDER}/closed/.damocles`;
    const notEntered = { ok: false, code: 'notMadePrivate', params: { folder, reason: 'root', cause: 'notEntered' } };
    expect(of('closed').steps).toEqual({ check: [{ kind: 'open', folder, exposure: 'read' }], privatize: [notEntered], quarantine: [notEntered] });
  });

  it.skipIf(skip)('is open, never private, when the classification was killed or listed nothing (needs Docker with Linux containers)', () => {
    for (const name of ['killedAwk', 'noFind']) expect(of(name).steps, name).toEqual({ check: [{ kind: 'open', folder: `${FOLDER}/${name}/.damocles`, exposure: 'read' }] });
  });

  it.skipIf(skip)('names a secret it could not delete as kept in every run until it is gone, and never deletes a config file it named (needs Docker with Linux containers)', () => {
    const kept = [{ secret: 'browserProfile', entry: 'browser-profile' }];
    expect(of('stuck').steps['privatize']).toEqual([
      { ok: false, code: 'notDeleted', params: {}, exposed: [{ secret: 'configTokens', entry: 'mcp.json' }], kept },
      { ok: false, code: 'notDeleted', params: {}, exposed: [], kept },
    ]);
    expect(of('stuck').after).toEqual(['700 .damocles', '600 .damocles/mcp.json']);
  });
});
