import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAMOCLES_HOME_DIR } from '../../../../../core/paths';
import { runProcess, type RunOutput, type SpawnSpec } from '../../../../../core/process-launcher';
import type { AskpassMode } from '../../../../../core/scm/askpass/askpass-server';
import { resolveSshKeygenExecutable, windowsSystemTool } from '../../../../../core/system-tools';
import { MAX_RETIRED_KEYS, type InstalledKey } from '../../host-store';
import { deleteRemovedKey, derivedPublicKey, HostNotConnectedError, hostKeyFile, keyCommentName, keyFolder, keygenArgs, oldLinesOf, parseFingerprint, setUpPasswordless, type KeySetupDeps, type KeySetupTarget } from '../key-setup';
import { optionArg } from '../ssh-args';
import type { InstallKeyResult, RemoveKeyResult } from '../../../../daemon/control-messages';

const BLOB = `AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
// a host id as the store draws it, base64url, which may start or end with - or _
const HOST = '-h1_';
const KEY = `id_ed25519-${HOST}`;
const FINGERPRINT = `SHA256:${'b'.repeat(43)}`;
const output = (code: number, stdout = '', stderr = ''): RunOutput => ({ exit: { code, signal: null }, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) });

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

// ssh's last line when the host's own sshd refused every key
const DENIED = 'dev@prod: Permission denied (publickey,password).\n';

interface SetupOptions {
  // null: the check's own timeout ended ssh
  readonly verifyCode?: number | null;
  // what the check's ssh -v writes to stderr; DENIED for a verifyCode of 255 that says nothing else
  readonly verifyStderr?: string;
  readonly install?: InstallKeyResult;
  readonly keygenCode?: number;
  // what `ssh -G` prints for PreferredAuthentications, from the saved options and the user's config
  // null: the option is unset, so ssh -G prints no line for it
  readonly preferred?: string | null;
  // whether the daemon's welcome lists ssh.installAuthorizedKey.unsafePath
  readonly namesUnsafePath?: boolean;
  // the key lines the record holds when the run starts
  readonly held?: KeySetupTarget['held'];
  // whether the daemon's welcome lists ssh.removeAuthorizedKey
  readonly canRemove?: boolean;
  // the daemon's answer to each removal, by the entry's blob letter; an Error is thrown
  readonly removeAnswer?: (entry: string) => RemoveKeyResult | Error;
  // what `ssh-keygen -y` answers instead of the key the private key file holds; an Error is thrown
  readonly derive?: RunOutput | Error;
}

async function setup(options: SetupOptions = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'key-setup-'));
  folders.push(home);
  const folder = path.join(home, '.damocles', 'ssh');
  // ssh-keygen as it behaves: -t writes the pair, -y prints the public key, -l the fingerprint; ssh verifies with exit 0
  const run = vi.fn(async (spec: SpawnSpec): Promise<RunOutput> => {
    if (spec.file === '/usr/bin/ssh-keygen' && spec.args[0] === '-t') {
      if (options.keygenCode !== undefined) return { exit: { code: options.keygenCode, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from('Saving key failed') };
      const file = spec.args[spec.args.indexOf('-f') + 1]!;
      await new Promise((resolve) => setImmediate(resolve));
      await fs.writeFile(file, 'private', { flag: 'wx' });
      await fs.writeFile(`${file}.pub`, `ssh-ed25519 ${BLOB} damocles@laptop\n`, { flag: 'wx' });
      return output(0);
    }
    if (spec.file === '/usr/bin/ssh-keygen' && spec.args[0] === '-y') {
      if (options.derive instanceof Error) throw options.derive;
      const held = /^private (.+)$/.exec(await fs.readFile(spec.args.at(-1)!, 'utf8'))?.[1];
      return options.derive ?? output(0, `${held ?? `ssh-ed25519 ${BLOB}`} damocles@laptop\n`);
    }
    if (spec.file === '/usr/bin/ssh-keygen') return output(0, `256 ${FINGERPRINT} damocles@laptop (ED25519)\n`);
    const { verifyCode = 0 } = options;
    const check = output(verifyCode ?? 0, '', options.verifyStderr ?? (verifyCode === 255 ? DENIED : ''));
    return verifyCode === null ? { ...check, exit: null } : check;
  });
  const registrations: Array<{ mode: AskpassMode; disposed: boolean }> = [];
  const logs: string[] = [];
  const queries: Array<readonly string[]> = [];
  const sshQuery = vi.fn(async (_file: string, args: readonly string[]) => {
    queries.push(args);
    const preferred = options.preferred === null ? '' : `preferredauthentications ${options.preferred ?? 'gssapi-with-mic,publickey,keyboard-interactive,password'}\n`;
    return { code: 0, stdout: `user dev\nhostname prod\n${preferred}port 22\n`, stderr: '' };
  });
  const deps: KeySetupDeps = {
    folder,
    clientName: 'laptop',
    resolveKeygen: async () => '/usr/bin/ssh-keygen',
    resolveSsh: async () => '/usr/bin/ssh',
    run,
    sshQuery,
    askpass: async () => ({
      register: async (mode: AskpassMode) => {
        const registration = { mode, disposed: false };
        registrations.push(registration);
        return { env: { SSH_ASKPASS: '/askpass.sh', SSH_ASKPASS_REQUIRE: 'force', DAMOCLES_ASKPASS_NONCE: 'n', GIT_ASKPASS: '/git.sh' }, cancelled: new AbortController().signal, dispose: () => { registration.disposed = true; } };
      },
    }),
    sshVersion: async () => [8, 1],
    env: { PATH: '/bin' },
    log: (line) => logs.push(line),
  };
  const steps: string[] = [];
  const installs: string[] = [];
  const recorded: InstalledKey[] = [];
  const removes: string[] = [];
  const dropped: string[] = [];
  // every step event, the fourth step's and the record's writes in the order they happened
  const order: string[] = [];
  const target: KeySetupTarget = {
    hostId: HOST,
    destination: { kind: 'alias', alias: 'prod-1' },
    canInstall: true,
    namesUnsafePath: options.namesUnsafePath ?? false,
    install: async (publicKey) => {
      installs.push(publicKey);
      order.push('install:sent');
      return options.install ?? { result: 'installed', path: '/home/dev/.ssh/authorized_keys' };
    },
    retire: async (line) => {
      order.push(`retired:${line.entry.at(-1)}`);
    },
    recordInstalled: async (installed) => {
      recorded.push(installed);
      order.push(`named:${installed.file === undefined ? 'before the install' : installed.file}`);
    },
    recordPasswordless: async (file) => {
      order.push(`recorded:${path.basename(file)}`);
    },
    progress: (step, state, failure) => {
      const event = `${step}:${state}${failure ? `:${failure.code}` : ''}`;
      steps.push(event);
      order.push(event);
    },
    held: options.held ?? {},
    canRemove: options.canRemove ?? true,
    remove: async (entry) => {
      removes.push(entry);
      order.push('remove:sent');
      const answer = options.removeAnswer?.(entry) ?? { result: 'removed', path: '/home/dev/.ssh/authorized_keys' };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    lineRemoved: async ({ key, line }) => {
      dropped.push(`${key}:${line.entry}`);
      order.push(`dropped:${key}`);
    },
    removal: (step) => order.push(step === undefined ? 'remove:none' : `remove:${step.key}:${step.state}`),
  };
  // a pair already at the host's key path: the private key of entry, and publicText in its .pub, none for null
  const writePair = async (entry: string, publicText: string | null = `${entry} damocles@laptop\n`): Promise<void> => {
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, KEY), `private ${entry}`);
    if (publicText !== null) await fs.writeFile(path.join(folder, `${KEY}.pub`), publicText);
  };
  return { home, folder, deps, target, run, steps, order, installs, recorded, removes, dropped, registrations, logs, queries, writePair };
}
const NEW_ENTRY = `ssh-ed25519 ${BLOB}`;
const generations = (run: ReturnType<typeof vi.fn>): number => run.mock.calls.filter(([spec]) => (spec as SpawnSpec).args[0] === '-t').length;

const FILE = '/home/dev/.ssh/authorized_keys';
const ADMINS = 'C:\\ProgramData\\ssh\\administrators_authorized_keys';
const slotOf = (letter: string, file = FILE): InstalledKey => ({ fingerprint: `SHA256:${letter.toLowerCase().repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`, file });

const verifyCall = (run: ReturnType<typeof vi.fn>): SpawnSpec => run.mock.calls.map(([spec]) => spec as SpawnSpec).find((spec) => spec.file === '/usr/bin/ssh')!;

describe('Set up passwordless login', () => {
  it('generates an ed25519 key with no passphrase and the Damocles comment', () => {
    expect(keygenArgs('/h/.damocles/ssh/id_ed25519', 'DESKTOP 1')).toEqual(['-t', 'ed25519', '-N', '', '-C', 'damocles@DESKTOP-1', '-f', '/h/.damocles/ssh/id_ed25519', '-q']);
    expect(keyCommentName('')).toBe('client');
    expect(parseFingerprint(`256 ${FINGERPRINT} damocles@laptop (ED25519)`)).toBe(FINGERPRINT);
    expect(parseFingerprint('garbage')).toBeUndefined();
  });

  it('keeps the key folder main uses under Damocles\' home, never ~/.ssh', () => {
    const folder = keyFolder(DAMOCLES_HOME_DIR);
    expect(folder).toBe(path.join(DAMOCLES_HOME_DIR, 'ssh'));
    expect(path.relative(path.join(os.homedir(), '.ssh'), folder).startsWith('..')).toBe(true);
  });

  it('generates, installs the public key line through the daemon, verifies with the key offered first and reports each step', async () => {
    const { folder, deps, target, run, steps, order, installs, recorded } = await setup();
    const outcome = await setUpPasswordless(deps, target);
    const file = path.join(folder, KEY);
    expect(outcome).toEqual({ result: { ok: true }, identityFile: file, installed: { result: 'installed', path: '/home/dev/.ssh/authorized_keys' }, check: { exit: 0, output: '' } });
    // the record names the line before the host is asked to add it, so an answer lost on the way leaves none unnamed
    expect(recorded).toEqual([{ fingerprint: FINGERPRINT, entry: NEW_ENTRY }, { fingerprint: FINGERPRINT, entry: NEW_ENTRY, file: '/home/dev/.ssh/authorized_keys' }]);
    expect(order.filter((event) => event.startsWith('named:') || event === 'install:sent')).toEqual(['named:before the install', 'install:sent', 'named:/home/dev/.ssh/authorized_keys']);
    expect(installs).toEqual([`ssh-ed25519 ${BLOB} damocles@laptop`]);
    expect(steps).toEqual(['generate:running', 'generate:done', 'install:running', 'install:done', 'verify:running', 'verify:done']);
    const verify = verifyCall(run);
    expect(verify.args).toEqual(expect.arrayContaining(['-v', 'BatchMode=yes', 'IdentitiesOnly=yes', optionArg('IdentityFile', file), 'ControlPath=none']));
    expect(verify.args.slice(-3)).toEqual(['--', 'prod-1', 'exit 0']);
  });

  it('checks under a background askpass registration, so a jump host\'s question is answered cancel and never reaches a tty', async () => {
    const { deps, target, run, registrations } = await setup();
    await setUpPasswordless(deps, target);
    expect(registrations).toEqual([{ mode: 'background', disposed: true }]);
    // the askpass variables only, and DISPLAY for the OpenSSH before 8.4 this client runs
    expect(verifyCall(run).env).toEqual({ PATH: '/bin', SSH_ASKPASS: '/askpass.sh', SSH_ASKPASS_REQUIRE: 'force', DAMOCLES_ASKPASS_NONCE: 'n', DISPLAY: 'damocles:0' });
  });

  it('doubles a % of the key\'s path for ssh, which expands IdentityFile, and records the path as it is', async () => {
    const { home, deps, target, run } = await setup();
    const folder = path.join(home, '100%x', 'ssh');
    const outcome = await setUpPasswordless({ ...deps, folder }, target);
    const file = path.join(folder, KEY);
    expect(outcome.identityFile).toBe(file);
    expect(verifyCall(run).args).toContain(optionArg('IdentityFile', file.replaceAll('%', '%%')));
  });

  it('refuses before generating when the PreferredAuthentications ssh -G resolves asks for a password before publickey', async () => {
    for (const value of ['password', 'keyboard-interactive,publickey', 'password,publickey']) {
      const { deps, target, run, steps } = await setup({ preferred: value });
      expect(await setUpPasswordless(deps, target), value).toEqual({ result: { ok: false, step: 'generate', code: 'publickeyNotPreferred', params: {} } });
      expect(steps).toEqual(['generate:running', 'generate:failed:publickeyNotPreferred']);
      expect(run).not.toHaveBeenCalled();
    }
    const { deps, target } = await setup({ preferred: 'gssapi-with-mic,publickey,password' });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true });
  });

  it('asks ssh -G with the saved options and the e2e config file, so an alias host\'s ssh config is read too', async () => {
    const { deps, target, queries } = await setup({ preferred: 'keyboard-interactive,password,publickey' });
    const destination = { kind: 'address' as const, host: 'prod', user: 'dev', options: [{ name: 'PreferredAuthentications' as const, value: 'publickey' }] };
    // ssh keeps the first value, so the saved option on the command line wins over the config; this ssh printed the config's
    expect((await setUpPasswordless(deps, { ...target, destination, configFile: '/e2e/config' })).result).toMatchObject({ code: 'publickeyNotPreferred' });
    expect(queries).toEqual([['-F', '/e2e/config', '-l', 'dev', '-o', 'PreferredAuthentications="publickey"', '-G', '--', 'prod']]);
  });

  it('goes on with ssh\'s default order when PreferredAuthentications is unset, which ssh -G leaves out of its output', async () => {
    const { deps, target, run } = await setup({ preferred: null });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true });
    expect(run).toHaveBeenCalled();
  });

  it('fails generate with configUnreadable, with a log line, when ssh -G fails or does not run', async () => {
    const failing = await setup();
    const exited = { ...failing.deps, sshQuery: async () => ({ code: 255, stdout: '', stderr: 'Bad configuration option: foo' }) };
    expect(await setUpPasswordless(exited, failing.target)).toEqual({ result: { ok: false, step: 'generate', code: 'configUnreadable', params: {} } });
    expect(failing.logs).toContain('[ssh] ssh -G exited 255: Bad configuration option: foo');
    expect(failing.run).not.toHaveBeenCalled();
    const thrown = await setup();
    expect((await setUpPasswordless({ ...thrown.deps, sshQuery: () => Promise.reject(new Error('spawn EPERM')) }, thrown.target)).result).toMatchObject({ step: 'generate', code: 'configUnreadable' });
    expect(thrown.logs).toContain('[ssh] ssh -G did not run: spawn EPERM');
  });

  it('uses the pair here again only while it is the key the record names in use, asking the host again either way', async () => {
    const held = { installedKey: { fingerprint: FINGERPRINT, entry: NEW_ENTRY } };
    const same = await setup({ install: { result: 'present', path: FILE }, held });
    await same.writePair(NEW_ENTRY);
    expect((await setUpPasswordless(same.deps, same.target)).identityFile).toBe(path.join(same.folder, KEY));
    expect(generations(same.run)).toBe(0);
    expect(same.installs).toEqual([`${NEW_ENTRY} damocles@laptop`]);
    // a line the host had already is the record's too: its file is known now
    expect(same.recorded.at(-1)).toEqual({ fingerprint: FINGERPRINT, entry: NEW_ENTRY, file: FILE });
    for (const [why, options] of [['no line in use', {}], ['another key in use', { held: { installedKey: slotOf('K') } }], ['a key given up', { held: { retiredKeys: [slotOf('Z')] } }]] as const) {
      const other = await setup(options);
      await other.writePair(slotOf('Z').entry);
      expect((await setUpPasswordless(other.deps, other.target)).result.ok, why).toBe(true);
      expect(generations(other.run), why).toBe(1);
      expect(other.installs, why).toEqual([`${NEW_ENTRY} damocles@laptop`]);
      expect(await fs.readFile(path.join(other.folder, `${KEY}.pub`), 'utf8'), why).toBe(`${NEW_ENTRY} damocles@laptop\n`);
    }
  });

  it('gives the recorded key up before its pair goes, and nothing when a file cannot be read or the bound is reached', async () => {
    const lost = await setup({ held: { installedKey: slotOf('K') }, keygenCode: 1 });
    await fs.mkdir(path.dirname(lost.folder), { recursive: true });
    expect((await setUpPasswordless(lost.deps, lost.target)).result).toMatchObject({ ok: false, code: 'keygenFailed' });
    expect(lost.order).toEqual(['generate:running', 'retired:K', 'generate:failed:keygenFailed']);
    // Damocles' home is away, so the key file is not known to be gone
    const away = await setup({ held: { installedKey: slotOf('K') } });
    expect((await setUpPasswordless(away.deps, away.target)).result).toMatchObject({ ok: false, code: 'keygenFailed' });
    expect(away.order).toEqual(['generate:running', 'generate:failed:keygenFailed']);
    const full = await setup({ held: { installedKey: slotOf('K'), retiredKeys: [...'BCDEFGH'].map((letter) => slotOf(letter)) } });
    await full.writePair(slotOf('Z').entry);
    expect((await setUpPasswordless(full.deps, full.target)).result).toEqual({ ok: false, step: 'generate', code: 'oldKeysFull', params: {} });
    expect(full.order).toEqual(['generate:running', 'generate:failed:oldKeysFull']);
    expect(generations(full.run)).toBe(0);
    expect(await fs.readdir(full.folder)).toEqual([KEY, `${KEY}.pub`]);
    expect(full.logs).toContain(`[ssh] the passwordless key: the host record names ${MAX_RETIRED_KEYS} own keys whose lines wait for removal, so no new key is made`);
    // the bound counts keys, however many files hold a key's line
    const twice = await setup({ held: { installedKey: { ...slotOf('K'), otherFiles: [ADMINS] }, retiredKeys: [...'BCDEFG'].flatMap((letter) => [slotOf(letter), slotOf(letter, ADMINS)]) } });
    await twice.writePair(slotOf('Z').entry);
    expect((await setUpPasswordless(twice.deps, twice.target)).result).toMatchObject({ ok: true });
  });

  it('records the key line it appended even when the check then fails, and no key file for ssh', async () => {
    const { deps, target, recorded, steps, order } = await setup({ verifyCode: 255 });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: false, step: 'verify', code: 'verifyFailed', params: {} });
    expect(recorded.at(-1)).toEqual({ fingerprint: FINGERPRINT, entry: NEW_ENTRY, file: FILE });
    expect(steps.at(-1)).toBe('verify:failed:verifyFailed');
    expect(order.some((event) => event.startsWith('recorded:'))).toBe(false);
  });

  it('names the folder other users can write to, with the chmod that fixes it, when the check fails', async () => {
    const unsafePath = { path: '/home/dev', problem: 'writable', mode: 0o775 } as const;
    const { deps, target, steps, recorded } = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath } });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: false, step: 'verify', code: 'unsafeWritable', params: { path: '/home/dev', command: "chmod go-w '/home/dev'" } });
    expect(steps.at(-1)).toBe('verify:failed:unsafeWritable');
    expect(recorded.at(-1)).toMatchObject({ file: FILE });
    // a present key's reply names it too, and a quote in the path is quoted for sh
    const present = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'present', path: "/home/o'neil/.ssh/authorized_keys", unsafePath: { path: "/home/o'neil", problem: 'writable', mode: 0o777 } } });
    expect((await setUpPasswordless(present.deps, present.target)).result).toEqual({ ok: false, step: 'verify', code: 'unsafeWritable', params: { path: "/home/o'neil", command: "chmod go-w '/home/o'\\''neil'" } });
  });

  it('leaves the command out when the path cannot be quoted for sh', async () => {
    const odd = '/home/dev/odd\nname';
    const { deps, target } = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath: { path: odd, problem: 'writable', mode: 0o775 } } });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: false, step: 'verify', code: 'unsafeWritable', params: { path: odd } });
    const root = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'installed', path: FILE, unsafePath: { path: odd, problem: 'writable', mode: 0o775, rootOwned: true } } });
    expect((await setUpPasswordless(root.deps, root.target)).result).toEqual({ ok: false, step: 'verify', code: 'unsafeWritable', params: { path: odd, owner: 'root' } });
  });

  it('gives a writable folder root owns the command with sudo, for the host\'s admin to run', async () => {
    const { deps, target } = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'installed', path: FILE, unsafePath: { path: '/home/dev', problem: 'writable', mode: 0o775, rootOwned: true } } });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: false, step: 'verify', code: 'unsafeWritable', params: { path: '/home/dev', owner: 'root', command: "sudo chmod go-w '/home/dev'" } });
  });

  it('names the folder another user owns, with no command, when the check fails', async () => {
    const { deps, target } = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath: { path: '/home/dev/.ssh', problem: 'owner', mode: 0o700 } } });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: false, step: 'verify', code: 'unsafeOwner', params: { path: '/home/dev/.ssh' } });
  });

  it('fails with verifyRefused when the daemon looks for unsafe folders and named none, and verifyFailed when it cannot', async () => {
    const refused = await setup({ verifyCode: 255, namesUnsafePath: true });
    expect((await setUpPasswordless(refused.deps, refused.target)).result).toEqual({ ok: false, step: 'verify', code: 'verifyRefused', params: {} });
    expect(refused.steps.at(-1)).toBe('verify:failed:verifyRefused');
    const older = await setup({ verifyCode: 255, namesUnsafePath: false });
    expect((await setUpPasswordless(older.deps, older.target)).result).toEqual({ ok: false, step: 'verify', code: 'verifyFailed', params: {} });
    // a reply's unsafePath counts only from a daemon that lists the feature
    const unlisted = await setup({ verifyCode: 255, namesUnsafePath: false, install: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath: { path: '/home/dev', problem: 'writable', mode: 0o775 } } });
    expect((await setUpPasswordless(unlisted.deps, unlisted.target)).result).toEqual({ ok: false, step: 'verify', code: 'verifyFailed', params: {} });
  });

  it('blames the host only for its own denial: a check that got no answer from it says so, with the cause or the jump host it knows', async () => {
    const unsafePath = { path: '/home/dev', problem: 'writable', mode: 0o775 } as const;
    const cases: ReadonlyArray<readonly [string, Pick<SetupOptions, 'verifyCode' | 'verifyStderr'>, Readonly<Record<string, string>>]> = [
      ['the check\'s timeout', { verifyCode: null, verifyStderr: 'debug1: Connecting to prod [10.0.0.7] port 22.\n' }, { cause: 'timedOut' }],
      ['a connect error', { verifyCode: 255, verifyStderr: 'debug1: x\nssh: connect to host prod port 22: Connection refused\n' }, { cause: 'refused' }],
      ['a changed host key', { verifyCode: 255, verifyStderr: 'Host key for prod has changed and you have requested strict checking.\nHost key verification failed.\n' }, { cause: 'hostKeyChanged' }],
      ['a jump host\'s denial', { verifyCode: 255, verifyStderr: 'ops@bastion: Permission denied (publickey,password).\nkex_exchange_identification: Connection closed by remote host\nConnection closed by UNKNOWN port 65535\n' }, { hop: 'ops@bastion' }],
      ['a jump host\'s denial as OpenSSH 9.5 ends it', { verifyCode: 255, verifyStderr: 'ops@bastion: Permission denied (keyboard-interactive).\nConnection closed by UNKNOWN port 65535\n' }, { hop: 'ops@bastion' }],
      ['an exit that names nothing', { verifyCode: 1, verifyStderr: 'This account is currently not available.\n' }, {}],
      ['a denial only an environment value holds', { verifyCode: 255, verifyStderr: 'debug1: channel 0: setting env K = "a\nPermission denied (publickey).\nb"\ndebug1: x\n' }, {}],
    ];
    for (const [why, check, params] of cases) {
      for (const namesUnsafePath of [true, false]) {
        const { deps, target, steps } = await setup({ ...check, namesUnsafePath, install: { result: 'installed', path: FILE, unsafePath } });
        expect((await setUpPasswordless(deps, target)).result, why).toEqual({ ok: false, step: 'verify', code: 'verifyUnanswered', params });
        expect(steps.at(-1), why).toBe('verify:failed:verifyUnanswered');
      }
    }
    // the host's own denial, one its connection closed on included
    const denied = await setup({ verifyCode: 255, verifyStderr: `${DENIED}Connection closed by 10.0.0.7 port 22\n`, namesUnsafePath: true });
    expect((await setUpPasswordless(denied.deps, denied.target)).result).toMatchObject({ code: 'verifyRefused' });
  });

  it('succeeds when the check passes although the daemon named an unsafe folder (StrictModes off), and logs it', async () => {
    const { folder, deps, target, logs } = await setup({ namesUnsafePath: true, install: { result: 'present', path: '/home/dev/.ssh/authorized_keys', unsafePath: { path: '/home/dev', problem: 'writable', mode: 0o775 } } });
    expect(await setUpPasswordless(deps, target)).toMatchObject({ result: { ok: true }, identityFile: path.join(folder, KEY) });
    expect(logs).toContain('[ssh] the passwordless check passed although sshd\'s StrictModes would refuse /home/dev: writable (mode 0775)');
  });

  it('returns the install\'s reply for Show log, with the unsafe folder only from a daemon that lists the feature', async () => {
    const unsafePath = { path: '/home/dev', problem: 'writable', mode: 0o777 } as const;
    const listed = await setup({ verifyCode: 255, namesUnsafePath: true, install: { result: 'present', path: '/home/dev/.ssh/authorized_keys', unsafePath } });
    expect((await setUpPasswordless(listed.deps, listed.target)).installed).toEqual({ result: 'present', path: '/home/dev/.ssh/authorized_keys', unsafePath });
    const unlisted = await setup({ verifyCode: 255, install: { result: 'installed', path: '/home/dev/.ssh/authorized_keys', unsafePath } });
    expect((await setUpPasswordless(unlisted.deps, unlisted.target)).installed).toEqual({ result: 'installed', path: '/home/dev/.ssh/authorized_keys' });
  });

  it('returns ssh -v\'s output of the check without its environment lines or commands, and logs only its exit and ssh\'s own failure lines', async () => {
    const stderr = [
      'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13 30 Jan 2024',
      'debug1: Reading configuration data /etc/ssh/ssh_config',
      'debug1: Executing command: \'/usr/bin/check-vpn --token s3cr3t-match\'',
      'debug1: Setting implicit ProxyCommand from ProxyJump: ssh -l s3cr3t-jump -W \'[%h]:%p\' bastion',
      'debug1: Executing proxy command: exec /usr/bin/corp-proxy --token s3cr3t-proxy %h',
      'debug1: Executing proxy dialer command: /usr/bin/fd-proxy --token s3cr3t-dialer %h',
      'Welcome to corp, s3cr3t-banner',
      'debug1: channel 0: setting env LC_SECRET = "s3cr3t-env"',
      'debug1: Sending env API_TOKEN = s3cr3t-sent',
      'debug2: channel 0: setting env LANG = "s3cr3t-debug2"',
      'debug1: Authentications that can continue: publickey,password',
      'dev@10.0.4.12: Permission denied (publickey,password).',
    ].join('\r\n') + '\r\n';
    const { deps, target, logs } = await setup({ verifyCode: 255, verifyStderr: stderr });
    const outcome = await setUpPasswordless(deps, target);
    expect(outcome.check).toEqual({
      exit: 255,
      output: [
        'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13 30 Jan 2024',
        'debug1: Reading configuration data /etc/ssh/ssh_config',
        'debug1: Executing command: (hidden)',
        'debug1: Setting implicit ProxyCommand from ProxyJump: (hidden)',
        'debug1: Executing proxy command: (hidden)',
        'debug1: Executing proxy dialer command: (hidden)',
        'Welcome to corp, s3cr3t-banner',
        'debug1: Authentications that can continue: publickey,password',
        'dev@10.0.4.12: Permission denied (publickey,password).',
        '',
      ].join('\n'),
    });
    expect(logs).toContain('[ssh] the passwordless check exited 255: dev@10.0.4.12: Permission denied (publickey,password).');
    expect(logs.join('\n')).not.toMatch(/debug|s3cr3t|OpenSSH/);
  });

  it('hides a Match exec command in the errors ssh prints with no debug prefix, quotes in it included', async () => {
    const command = "sh -c 'check --token s3cr3t-a' 'exited abnormally' error s3cr3t-b";
    // as readconf.c prints them for a shell that did not start, a command a signal ended, and the config line that ran it
    const stderr = [
      `Unable to execute '${command}': No such file or directory`,
      `proxy-sayscommand '${command}' exited abnormally`,
      `/home/dev/.ssh/config line 12: match exec '${command}' error`,
    ].join('\r\n') + '\r\n';
    const { deps, target, logs } = await setup({ verifyCode: 255, verifyStderr: stderr });
    expect((await setUpPasswordless(deps, target)).check!.output).toBe([
      'Unable to execute (hidden): No such file or directory',
      'proxy-sayscommand (hidden) exited abnormally',
      '/home/dev/.ssh/config line 12: match exec (hidden) error',
      '',
    ].join('\n'));
    expect(logs.join('\n')).not.toContain('s3cr3t');
  });

  it('drops every line of a multi-line environment value up to ssh\'s next debug line, in Show log and main\'s log alike', async () => {
    const stderr = [
      'debug1: channel 0: setting env K = "a',
      'b',
      'Permission denied (s3cr3t-value).',
      'c"',
      'debug1: Sending env MULTI = x',
      'y debug1: s3cr3t-inner',
      'debug1: Next authentication method: publickey',
      'Permission denied (publickey).',
    ].join('\n');
    const { deps, target, logs } = await setup({ verifyCode: 255, verifyStderr: stderr });
    expect((await setUpPasswordless(deps, target)).check!.output).toBe('debug1: Next authentication method: publickey\nPermission denied (publickey).\n');
    expect(logs).toContain('[ssh] the passwordless check exited 255: Permission denied (publickey).');
    expect(logs.join('\n')).not.toMatch(/s3cr3t|\bb\b|c"/);
  });

  it('reads a lone carriage return as a line break, and finds a hidden line glued to a child\'s unterminated output', async () => {
    const stderr = 'proxy-saysdebug1: channel 0: setting env K = "s3cr3t-glued"\rdebug1: x\rproxy-saysdebug1: Executing proxy command: exec s3cr3t-proxy\n';
    const { deps, target } = await setup({ verifyCode: 255, verifyStderr: stderr });
    expect((await setUpPasswordless(deps, target)).check!.output).toBe('debug1: x\ndebug1: Executing proxy command: (hidden)\n');
  });

  it('keeps only ssh\'s own failure lines in main\'s log, one log line joined by " | " and bounded to its end', async () => {
    const forged = 'Permission denied (publickey).\n2026-07-14 [remote] forged entry';
    const many = Array.from({ length: 200 }, (_, index) => `ssh: connect to host h${index} port 22: Connection refused`);
    const { deps, target, logs } = await setup({ verifyCode: 255, verifyStderr: `${forged}\n${many.join('\n')}\nHost key verification failed.\n` });
    await setUpPasswordless(deps, target);
    const line = logs.find((entry) => entry.startsWith('[ssh] the passwordless check exited 255: '))!;
    expect(line).not.toContain('\n');
    expect(line).not.toContain('forged');
    expect(line.endsWith('ssh: connect to host h199 port 22: Connection refused | Host key verification failed.')).toBe(true);
    expect(line.length).toBeLessThanOrEqual('[ssh] the passwordless check exited 255: '.length + 2000);
  });

  it('keeps the last 16 KiB of the check\'s output, its first line whole', async () => {
    const lines = Array.from({ length: 2000 }, (_, index) => `debug1: line ${index}`);
    const { deps, target } = await setup({ verifyCode: 255, verifyStderr: `${lines.join('\n')}\n` });
    const output = (await setUpPasswordless(deps, target)).check!.output;
    expect(output.length).toBeLessThanOrEqual(16 * 1024);
    expect(output.length).toBeGreaterThan(16 * 1024 - 'debug1: line 1999\n'.length);
    expect(output).toMatch(/^debug1: line \d+\n/);
    expect(output.endsWith('debug1: line 1999\n')).toBe(true);
    expect(output).not.toContain('debug1: line 0\n');
  });

  it('tells a check that timed out or ended by a signal, and returns no output for one that never ran', async () => {
    const timedOut = await setup();
    const run = vi.fn(async (spec: SpawnSpec): Promise<RunOutput> => (spec.file === '/usr/bin/ssh' ? { exit: null, stdout: Buffer.alloc(0), stderr: Buffer.from('debug1: Connecting to prod\n') } : timedOut.run(spec)));
    expect((await setUpPasswordless({ ...timedOut.deps, run }, timedOut.target)).check).toEqual({ exit: null, output: 'debug1: Connecting to prod\n' });
    expect(timedOut.logs).toContain('[ssh] the passwordless check exited after the timeout');
    const killed = await setup();
    const kill = vi.fn(async (spec: SpawnSpec): Promise<RunOutput> => (spec.file === '/usr/bin/ssh' ? { exit: { code: null, signal: 'SIGTERM' }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } : killed.run(spec)));
    expect((await setUpPasswordless({ ...killed.deps, run: kill }, killed.target)).check).toEqual({ exit: 'SIGTERM', output: '' });
    const unstarted = await setup();
    const refuse = vi.fn(async (spec: SpawnSpec) => (spec.file === '/usr/bin/ssh' ? Promise.reject(new Error('spawn EPERM')) : unstarted.run(spec)));
    expect((await setUpPasswordless({ ...unstarted.deps, run: refuse }, unstarted.target)).check).toBeUndefined();
  });

  it('stops at a failing install with its code, the record naming the line it asked for without a file', async () => {
    const refused = await setup({ install: { result: 'failed', code: 'ownership', path: '/home/dev/.ssh' } });
    expect(await setUpPasswordless(refused.deps, refused.target)).toEqual({ result: { ok: false, step: 'install', code: 'ownership', params: { path: '/home/dev/.ssh' } } });
    expect(refused.steps.at(-1)).toBe('install:failed:ownership');
    expect(refused.recorded).toEqual([{ fingerprint: FINGERPRINT, entry: NEW_ENTRY }]);
    const old = await setup();
    expect(await setUpPasswordless(old.deps, { ...old.target, canInstall: false })).toEqual({ result: { ok: false, step: 'install', code: 'unsupported', params: {} } });
    expect(old.logs).toContain('[ssh] the host\'s Damocles server does not serve ssh.installAuthorizedKey');
    expect(old.recorded).toEqual([]);
  });

  it('records the file of an install that added the line but could not set its permissions', async () => {
    const { deps, target, recorded } = await setup({ install: { result: 'failed', code: 'aclFailed', path: ADMINS } });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: false, step: 'install', code: 'aclFailed', params: { path: ADMINS } });
    expect(recorded.at(-1)).toEqual({ fingerprint: FINGERPRINT, entry: NEW_ENTRY, file: ADMINS });
  });

  it('maps a closed connection during the install to notConnected, with a log line', async () => {
    const { deps, target, steps, logs, recorded } = await setup();
    const outcome = await setUpPasswordless(deps, { ...target, install: () => Promise.reject(new HostNotConnectedError('the connection closed')) });
    expect(outcome).toEqual({ result: { ok: false, step: 'install', code: 'notConnected', params: {} } });
    expect(steps.at(-1)).toBe('install:failed:notConnected');
    expect(logs).toContain('[ssh] installing the key failed: the connection closed');
    expect(recorded).toEqual([{ fingerprint: FINGERPRINT, entry: NEW_ENTRY }]);
  });

  it('maps an error the daemon answered the install with to installFailed, never notConnected, with a log line', async () => {
    const { deps, target, steps, logs, recorded } = await setup();
    const outcome = await setUpPasswordless(deps, { ...target, install: () => Promise.reject(new Error('EROFS: read-only file system')) });
    expect(outcome).toEqual({ result: { ok: false, step: 'install', code: 'installFailed', params: {} } });
    expect(steps.at(-1)).toBe('install:failed:installFailed');
    expect(logs).toContain('[ssh] installing the key failed: EROFS: read-only file system');
    expect(recorded).toEqual([{ fingerprint: FINGERPRINT, entry: NEW_ENTRY }]);
  });

  it('fails generate before anything is written, with a log line, when ssh cannot be found', async () => {
    const missing = await setup();
    expect((await setUpPasswordless({ ...missing.deps, resolveSsh: async () => undefined }, missing.target)).result).toMatchObject({ step: 'generate', code: 'configUnreadable' });
    expect(missing.logs).toContain('[ssh] no ssh on this computer for passwordless login');
    expect(missing.run).not.toHaveBeenCalled();
    const lookup = await setup();
    expect((await setUpPasswordless({ ...lookup.deps, resolveSsh: () => Promise.reject(new Error('EACCES')) }, lookup.target)).result).toMatchObject({ step: 'generate', code: 'configUnreadable' });
    expect(lookup.logs).toContain('[ssh] finding ssh for passwordless login failed: EACCES');
  });

  it('fails the check, with a log line, when ssh cannot be started or askpass cannot register', async () => {
    const start = await setup();
    const run = vi.fn(async (spec: SpawnSpec) => (spec.file === '/usr/bin/ssh' ? Promise.reject(new Error('spawn EPERM')) : start.run(spec)));
    // ssh never ran, so nothing the daemon named explains it
    const unsafe: InstallKeyResult = { result: 'installed', path: FILE, unsafePath: { path: '/home/dev', problem: 'writable', mode: 0o775 } };
    expect((await setUpPasswordless({ ...start.deps, run }, { ...start.target, namesUnsafePath: true, install: async () => unsafe })).result).toEqual({ ok: false, step: 'verify', code: 'verifyUnanswered', params: {} });
    expect(start.logs).toContain('[ssh] the passwordless check did not run: spawn EPERM');
    const askpass = await setup();
    expect((await setUpPasswordless({ ...askpass.deps, askpass: async () => ({ register: () => Promise.reject(new Error('disposed')) }) }, askpass.target)).result).toEqual({ ok: false, step: 'verify', code: 'verifyUnanswered', params: {} });
    expect(askpass.logs).toContain('[ssh] the passwordless check did not run: disposed');
  });

  it('fails generate with keygenFailed when ssh-keygen is missing, cannot be looked up or exits non-zero', async () => {
    const missing = await setup();
    expect((await setUpPasswordless({ ...missing.deps, resolveKeygen: async () => undefined }, missing.target)).result).toMatchObject({ step: 'generate', code: 'keygenFailed' });
    expect(missing.logs).toContain('[ssh] no ssh-keygen on this computer');
    const lookup = await setup();
    expect((await setUpPasswordless({ ...lookup.deps, resolveKeygen: () => Promise.reject(new Error('EACCES')) }, lookup.target)).result).toMatchObject({ step: 'generate', code: 'keygenFailed' });
    const failing = await setup({ keygenCode: 1 });
    expect((await setUpPasswordless(failing.deps, failing.target)).result).toMatchObject({ step: 'generate', code: 'keygenFailed' });
    expect(failing.logs.some((line) => line.includes('ssh-keygen exited 1: Saving key failed'))).toBe(true);
  });

  it('keeps the key in use whatever its .pub says, writing a wrong, malformed or missing one anew from the private key', async () => {
    for (const publicText of [`${slotOf('Z').entry} damocles@laptop\n`, 'ssh-ed25519 AAAA', `${NEW_ENTRY}\n`, null]) {
      const { folder, deps, target, run, installs, order, writePair } = await setup({ held: { installedKey: { ...slotOf('A'), entry: NEW_ENTRY } } });
      await writePair(NEW_ENTRY, publicText);
      const why = String(publicText);
      expect((await setUpPasswordless(deps, target)).result, why).toEqual({ ok: true });
      expect(generations(run), why).toBe(0);
      expect(order.some((event) => event.startsWith('retired:')), why).toBe(false);
      expect(await fs.readFile(path.join(folder, `${KEY}.pub`), 'utf8'), why).toBe(`${NEW_ENTRY} damocles@laptop\n`);
      expect(installs, why).toEqual([`${NEW_ENTRY} damocles@laptop`]);
      // without -P '' ssh-keygen would ask for the passphrase of a key that has one, or reads as one
      expect(run.mock.calls.map(([spec]) => spec.args), why).toContainEqual(['-y', '-P', '', '-f', path.join(folder, KEY)]);
    }
  });

  it('replaces a private key ssh-keygen calls invalid, its .pub intact, giving the recorded key up first', async () => {
    // as OpenSSH 8.9 to 10.6 answers for a truncated file on Windows, Linux with OpenSSL 3 and Alpine
    for (const said of ['invalid format', 'incomplete message', 'error in libcrypto', 'error in libcrypto: unsupported']) {
      const { folder, deps, target, run, order, removes, writePair } = await setup({ held: { installedKey: slotOf('K') }, derive: output(255, '', `Load key "C:\\\\Users\\\\dev\\\\${KEY}": ${said}\r\n`) });
      await writePair(slotOf('K').entry);
      expect((await setUpPasswordless(deps, target)).result, said).toMatchObject({ ok: true });
      expect(generations(run), said).toBe(1);
      expect(order.slice(0, 3), said).toEqual(['generate:running', 'retired:K', 'generate:done']);
      expect(removes, said).toEqual([`${slotOf('K').entry} damocles@laptop`]);
      expect(await fs.readFile(path.join(folder, `${KEY}.pub`), 'utf8'), said).toBe(`${NEW_ENTRY} damocles@laptop\n`);
    }
  });

  it('gives up and deletes nothing when ssh-keygen cannot tell what the private key is', async () => {
    const banner = `Bad permissions. Try removing permissions for user: \\\\Everyone (S-1-1-0) on file C:/Users/dev/${KEY}.\r\n${'@'.repeat(59)}\r\n@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @\r\n${'@'.repeat(59)}\r\nPermissions for 'C:\\\\Users\\\\dev\\\\${KEY}' are too open.\r\nIt is required that your private key files are NOT accessible by others.\r\nThis private key will be ignored.\r\n`;
    const cases: ReadonlyArray<readonly [derive: RunOutput | Error, logged: string]> = [
      [output(255, '', `${banner}Load key "C:\\\\Users\\\\dev\\\\${KEY}": bad permissions\r\n`), 'bad permissions'],
      [output(255, '', `Load key "/k/${KEY}": Permission denied\n`), 'Permission denied'],
      [output(255, '', `Load key "/k/${KEY}": incorrect passphrase supplied to decrypt private key\n`), 'incorrect passphrase'],
      [{ exit: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 'after the timeout'],
      [output(0, ''), 'exited 0'],
      [new Error('spawn EPERM'), 'spawn EPERM'],
    ];
    for (const [derive, logged] of cases) {
      const { folder, deps, target, run, order, logs, writePair } = await setup({ held: { installedKey: slotOf('K') }, derive });
      await writePair(slotOf('K').entry);
      expect((await setUpPasswordless(deps, target)).result, logged).toEqual({ ok: false, step: 'generate', code: 'keygenFailed', params: {} });
      expect(order, logged).toEqual(['generate:running', 'generate:failed:keygenFailed']);
      expect(generations(run), logged).toBe(0);
      expect(await fs.readFile(path.join(folder, KEY), 'utf8'), logged).toBe(`private ${slotOf('K').entry}`);
      expect(logs.some((line) => line.includes(logged)), logged).toBe(true);
    }
  });

  it('makes a new pair in place of a .pub left without its private key', async () => {
    const { folder, deps, target, run } = await setup();
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, `${KEY}.pub`), `${slotOf('Z').entry} damocles@laptop\n`);
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true });
    expect(generations(run)).toBe(1);
    expect(await fs.readFile(path.join(folder, `${KEY}.pub`), 'utf8')).toBe(`${NEW_ENTRY} damocles@laptop\n`);
  });

  it('never races ssh-keygen over one host\'s pair, nor a removed key\'s deletion against the pair made after it', async () => {
    const twice = await setup();
    const [a, b] = await Promise.all([setUpPasswordless(twice.deps, twice.target), setUpPasswordless(twice.deps, twice.target)]);
    expect([a.result, b.result]).toEqual([{ ok: true }, { ok: true }]);
    const { folder, deps, target, writePair } = await setup();
    await writePair(slotOf('Z').entry);
    const [made] = await Promise.all([setUpPasswordless(deps, target), deleteRemovedKey(deps, HOST, [slotOf('Z').entry])]);
    expect(made.result).toEqual({ ok: true });
    expect(await fs.readdir(folder)).toEqual([KEY, `${KEY}.pub`]);
  });

  it('deletes a pair only while its public key is a removed one, never another host\'s or the shared pair', async () => {
    const { folder, deps, logs, writePair } = await setup();
    await writePair(slotOf('Z').entry);
    for (const name of ['id_ed25519', 'id_ed25519-h2']) {
      await fs.writeFile(path.join(folder, name), 'private');
      await fs.writeFile(path.join(folder, `${name}.pub`), `${slotOf('Z').entry} damocles@laptop\n`);
    }
    const others = ['id_ed25519', 'id_ed25519-h2', 'id_ed25519-h2.pub', 'id_ed25519.pub'];
    await deleteRemovedKey(deps, HOST, [slotOf('K').entry]);
    expect((await fs.readdir(folder)).sort()).toEqual([KEY, `${KEY}.pub`, ...others].sort());
    await deleteRemovedKey(deps, HOST, [slotOf('K').entry, slotOf('Z').entry]);
    expect((await fs.readdir(folder)).sort()).toEqual(others);
    expect(logs).toEqual([KEY, `${KEY}.pub`].map((name) => `[ssh] deleted ${path.join(folder, name)}, whose line was removed from the host`));
    // no pair, and a folder that is gone
    await deleteRemovedKey(deps, HOST, [slotOf('Z').entry]);
    await fs.rm(folder, { recursive: true });
    await deleteRemovedKey(deps, HOST, [slotOf('Z').entry]);
    expect(logs).toHaveLength(2);
  });

  it('generates each host its own key pair, two hosts at once included', async () => {
    const { folder, deps, target, run } = await setup();
    const [a, b] = await Promise.all([setUpPasswordless(deps, target), setUpPasswordless(deps, { ...target, hostId: 'h2' })]);
    expect([a.identityFile, b.identityFile]).toEqual([path.join(folder, KEY), path.join(folder, 'id_ed25519-h2')]);
    expect(run.mock.calls.filter(([spec]) => spec.args[0] === '-t').map(([spec]) => spec.args[spec.args.indexOf('-f') + 1]).sort()).toEqual([path.join(folder, KEY), path.join(folder, 'id_ed25519-h2')]);
    expect((await fs.readdir(folder)).sort()).toEqual([KEY, `${KEY}.pub`, 'id_ed25519-h2', 'id_ed25519-h2.pub']);
  });

  it('names a host\'s key file by its host id under the key folder, and refuses an id the store never draws', async () => {
    expect(hostKeyFile('/k', '-a_B9')).toBe(path.join('/k', 'id_ed25519--a_B9'));
    for (const id of ['', '..', 'a/b', 'a\\b', 'a.b', 'x'.repeat(65)]) expect(() => hostKeyFile('/k', id), id).toThrow('Not a host id');
    const { deps, target, run, logs } = await setup();
    expect(await setUpPasswordless(deps, { ...target, hostId: '../x' })).toEqual({ result: { ok: false, step: 'generate', code: 'keygenFailed', params: {} } });
    expect(run).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes('Not a host id'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('creates the key folder for this user alone', async () => {
    const { folder, deps, target } = await setup();
    await setUpPasswordless(deps, target);
    expect((await fs.stat(folder)).mode & 0o777).toBe(0o700);
  });
});

describe('this computer\'s ssh-keygen on a private key file', async () => {
  const keygen = await resolveSshKeygenExecutable();
  const run = (file: string, args: readonly string[]): Promise<RunOutput> => runProcess({ file, args: [...args], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });

  it.skipIf(keygen === undefined)('gives a good key\'s entry, calls a truncated one invalid, and throws for one others can read, or that is not there', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'key-setup-'));
    folders.push(folder);
    const file = path.join(folder, 'key');
    const logs: string[] = [];
    const derived = (): Promise<string | undefined> => derivedPublicKey({ run: runProcess, log: (line) => logs.push(line) }, keygen!, file);
    expect((await run(keygen!, keygenArgs(file, 'laptop'))).exit?.code).toBe(0);
    expect(await derived()).toBe((await fs.readFile(`${file}.pub`, 'utf8')).split(' ').slice(0, 2).join(' '));
    if (process.platform === 'win32') await run(windowsSystemTool('icacls'), [file, '/grant', '*S-1-1-0:R']);
    else await fs.chmod(file, 0o644);
    await expect(derived()).rejects.toThrow('bad permissions');
    if (process.platform === 'win32') await run(windowsSystemTool('icacls'), [file, '/remove', '*S-1-1-0']);
    else await fs.chmod(file, 0o600);
    expect(logs).toEqual([]);
    await fs.truncate(file, 200);
    expect(await derived()).toBeUndefined();
    expect(logs).toHaveLength(1);
    await fs.rm(file);
    await expect(derived()).rejects.toThrow('No such file or directory');
  });
});

describe('Removing the old key lines after the new key verified', () => {
  // Damocles' home, whose folder of keys a setup makes itself
  const makeHome = async (folder: string): Promise<void> => void (await fs.mkdir(path.dirname(folder), { recursive: true }));

  it('never takes the line of the key in use, whatever the record lists', () => {
    const inUse = { ...slotOf('A'), entry: NEW_ENTRY };
    expect(oldLinesOf({ installedKey: inUse, retiredKeys: [slotOf('P'), inUse, slotOf('Q')], sharedInstalledKey: slotOf('S') }, NEW_ENTRY)).toEqual([
      { key: 'shared', line: slotOf('S') },
      { key: 'own', line: slotOf('P') },
      { key: 'own', line: slotOf('Q') },
    ]);
    expect(oldLinesOf({ sharedInstalledKey: inUse }, NEW_ENTRY)).toEqual([]);
  });

  it('removes the shared key\'s line only once the check passed and ssh has the new key, then drops the slot', async () => {
    const { deps, target, order, removes, dropped } = await setup({ held: { sharedInstalledKey: slotOf('S') } });
    const outcome = await setUpPasswordless(deps, target);
    expect(outcome.result).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'removed' }] });
    // the comment the daemon's validator requires; it matches lines by type and blob only
    expect(removes).toEqual([`${slotOf('S').entry} damocles@laptop`]);
    expect(dropped).toEqual([`shared:${slotOf('S').entry}`]);
    expect(order).toEqual(['generate:running', 'generate:done', 'remove:shared:pending', 'install:running', 'named:before the install', 'install:sent', 'install:done', `named:${FILE}`, 'verify:running', 'verify:done', `recorded:${KEY}`, 'remove:shared:running', 'remove:sent', 'dropped:shared', 'remove:shared:done']);
  });

  it('drops a slot whose line was already gone, and says the old key is out of the file', async () => {
    const { deps, target, dropped } = await setup({ held: { sharedInstalledKey: slotOf('S') }, removeAnswer: () => ({ result: 'absent', path: FILE }) });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'absent' }] });
    expect(dropped).toEqual([`shared:${slotOf('S').entry}`]);
  });

  it('removes nothing and leaves step 4 waiting when a step before it fails, the check included', async () => {
    const cases: Array<[string, SetupOptions, Partial<KeySetupDeps>]> = [
      ['keygen', { keygenCode: 1 }, {}],
      ['install', { install: { result: 'failed', code: 'writeFailed', path: FILE } }, {}],
      ['check', { verifyCode: 255 }, {}],
      ['check not run', {}, { askpass: async () => ({ register: () => Promise.reject(new Error('disposed')) }) }],
    ];
    for (const [name, options, deps] of cases) {
      const run = await setup({ ...options, held: { sharedInstalledKey: slotOf('S') } });
      const outcome = await setUpPasswordless({ ...run.deps, ...deps }, run.target);
      expect(outcome.result.ok, name).toBe(false);
      expect(run.removes, name).toEqual([]);
      expect(run.dropped, name).toEqual([]);
      expect(run.order.filter((event) => event.startsWith('remove:') || event.startsWith('recorded:')), name).toEqual(name === 'keygen' ? [] : ['remove:shared:pending']);
    }
  });

  it('keeps the slot and says why when the daemon could not remove the line', async () => {
    const { deps, target, order, dropped, logs } = await setup({ held: { sharedInstalledKey: slotOf('S') }, removeAnswer: () => ({ result: 'failed', code: 'writeFailed', path: FILE, reason: 'EACCES: permission denied' }) });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'writeFailed', reason: 'EACCES: permission denied' }] });
    expect(dropped).toEqual([]);
    expect(order.at(-1)).toBe('remove:shared:unfinished');
    expect(logs.some((line) => line.includes('writeFailed') && line.includes('EACCES: permission denied'))).toBe(true);
  });

  it('stops before ssh is given the new key when the shared key\'s line could not be recorded, removing nothing, and says why', async () => {
    const { file: _unnamed, ...unrecordedShared } = slotOf('S');
    const { folder, deps, target, order, removes, logs } = await setup({ held: { retiredKeys: [slotOf('P')] } });
    await makeHome(folder);
    const recordShared = () => Promise.reject(new Error('EROFS: read-only file system'));
    const outcome = await setUpPasswordless(deps, { ...target, unrecordedShared, recordShared });
    // Show log still says the key was added
    expect(outcome).toEqual({ result: { ok: false, step: 'install', code: 'recordFailed', params: { path: FILE, reason: 'EROFS: read-only file system' } }, installed: { result: 'installed', path: FILE } });
    expect(removes).toEqual([]);
    expect(order.slice(-2)).toEqual([`named:${FILE}`, 'install:failed:recordFailed']);
    expect(order.filter((event) => event.startsWith('remove:'))).toEqual(['remove:shared:pending']);
    expect(logs).toContain(`[ssh] the shared key's line in ${FILE} could not be recorded, so the setup stops: EROFS: read-only file system`);
  });

  it('keeps the slot when the connection closed or the call failed', async () => {
    for (const [error, code] of [[new HostNotConnectedError('closed'), 'notConnected'], [new Error('boom'), 'removeFailed']] as const) {
      const { deps, target, dropped } = await setup({ held: { sharedInstalledKey: slotOf('S') }, removeAnswer: () => error });
      expect((await setUpPasswordless(deps, target)).result, code).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code }] });
      expect(dropped, code).toEqual([]);
    }
  });

  it('keeps the slot when the daemon answered for another file than the one the line went into', async () => {
    const { deps, target, dropped } = await setup({ held: { sharedInstalledKey: slotOf('S', 'C:\\ProgramData\\ssh\\administrators_authorized_keys') }, removeAnswer: () => ({ result: 'absent', path: 'C:\\Users\\dev\\.ssh\\authorized_keys' }) });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true, removals: [{ key: 'shared', file: 'C:\\ProgramData\\ssh\\administrators_authorized_keys', outcome: 'kept', code: 'otherFile', other: 'C:\\Users\\dev\\.ssh\\authorized_keys' }] });
    expect(dropped).toEqual([]);
  });

  it('keeps the slot, asking nothing, when the daemon does not serve ssh.removeAuthorizedKey', async () => {
    const { deps, target, removes, dropped, order } = await setup({ held: { sharedInstalledKey: slotOf('S') }, canRemove: false });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true, removals: [{ key: 'shared', file: FILE, outcome: 'kept', code: 'unsupported' }] });
    expect([removes, dropped]).toEqual([[], []]);
    expect(order.at(-1)).toBe('remove:shared:unfinished');
  });

  it('never sends the line of the key in use, and has no fourth step for it', async () => {
    const inUse = { ...slotOf('A'), entry: NEW_ENTRY };
    const { deps, target, removes, order, writePair } = await setup({ held: { installedKey: inUse, retiredKeys: [inUse] }, install: { result: 'present', path: FILE } });
    await writePair(NEW_ENTRY);
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true });
    expect(removes).toEqual([]);
    expect(order).toContain('remove:none');
  });

  it('removes the lines of the own key it gave up and of those given up before, and the shared key\'s first', async () => {
    const { folder, deps, target, removes, dropped, order } = await setup({ held: { installedKey: slotOf('K'), retiredKeys: [slotOf('P'), slotOf('Q')], sharedInstalledKey: slotOf('S') } });
    await makeHome(folder);
    const removed = (key: 'own' | 'shared') => ({ key, file: FILE, outcome: 'removed' });
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true, removals: [removed('shared'), removed('own'), removed('own'), removed('own')] });
    expect(removes).toEqual(['S', 'P', 'Q', 'K'].map((letter) => `${slotOf(letter).entry} damocles@laptop`));
    expect(dropped).toEqual([`shared:${slotOf('S').entry}`, ...['P', 'Q', 'K'].map((letter) => `own:${slotOf(letter).entry}`)]);
    expect(order.indexOf('retired:K')).toBeLessThan(order.indexOf('generate:done'));
    expect(order).toContain('remove:shared:pending');
  });

  it('never sends the key in use for the other file that holds its line, and removes both lines once it gave that key up', async () => {
    const reused = await setup({ held: { installedKey: { ...slotOf('A', ADMINS), entry: NEW_ENTRY, otherFiles: [FILE] } }, install: { result: 'present', path: ADMINS } });
    await reused.writePair(NEW_ENTRY);
    expect((await setUpPasswordless(reused.deps, reused.target)).result).toEqual({ ok: true });
    expect(reused.removes).toEqual([]);
    const { folder, deps, target, removes, dropped } = await setup({ held: { installedKey: { ...slotOf('K', ADMINS), otherFiles: [FILE] } }, removeAnswer: () => ({ result: 'removed', path: ADMINS }) });
    await makeHome(folder);
    expect((await setUpPasswordless(deps, target)).result).toEqual({ ok: true, removals: [{ key: 'own', file: ADMINS, outcome: 'removed' }, { key: 'own', file: FILE, outcome: 'kept', code: 'otherFile', other: ADMINS }] });
    expect(removes).toHaveLength(2);
    expect(dropped).toEqual([`own:${slotOf('K').entry}`]);
  });

  it('removes an own line that names no file from the file the daemon edits, and names that file for one that stays', async () => {
    const asked = { fingerprint: slotOf('P').fingerprint, entry: slotOf('P').entry };
    const gone = await setup({ held: { retiredKeys: [asked] }, removeAnswer: () => ({ result: 'absent', path: FILE }) });
    expect((await setUpPasswordless(gone.deps, gone.target)).result).toEqual({ ok: true, removals: [{ key: 'own', file: FILE, outcome: 'absent' }] });
    expect(gone.dropped).toEqual([`own:${asked.entry}`]);
    const stays = await setup({ held: { retiredKeys: [asked] }, removeAnswer: () => ({ result: 'failed', code: 'ownership', path: FILE }) });
    expect((await setUpPasswordless(stays.deps, stays.target)).result).toEqual({ ok: true, removals: [{ key: 'own', file: FILE, outcome: 'kept', code: 'ownership' }] });
    const older = await setup({ held: { retiredKeys: [asked] }, canRemove: false });
    expect((await setUpPasswordless(older.deps, older.target)).result).toEqual({ ok: true, removals: [{ key: 'own', file: 'authorized_keys', outcome: 'kept', code: 'unsupported' }] });
    expect([stays.dropped, older.dropped]).toEqual([[], []]);
  });

  it('installs a new key, never one given up whose file came back, and removes that key\'s line', async () => {
    const { deps, target, installs, removes, dropped, run, writePair } = await setup({ held: { installedKey: slotOf('K'), retiredKeys: [slotOf('P')] } });
    await writePair(slotOf('P').entry);
    expect((await setUpPasswordless(deps, target)).result.ok).toBe(true);
    expect(generations(run)).toBe(1);
    expect(installs).toEqual([`${NEW_ENTRY} damocles@laptop`]);
    expect(removes).toEqual(['P', 'K'].map((letter) => `${slotOf(letter).entry} damocles@laptop`));
    expect(dropped).toEqual(['P', 'K'].map((letter) => `own:${slotOf(letter).entry}`));
  });
});
