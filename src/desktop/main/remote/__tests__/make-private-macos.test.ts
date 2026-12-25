// The read and the write repair with macOS' own sh, awk, find, ls, chmod, stat, ps and mv, as this Mac's user in scratch homes.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { damoclesSecretEntries } from '../../../../core/damocles-secrets';
import { buildPosixPrivatize, buildPosixRepair, privatizeOutcome, repairOutcome, shellQuote, stageLineReader, type RepairOutcome } from '../../../../core/private-home';
import { processLauncher, runProcess, type LaunchedProcess } from '../../../../core/process-launcher';
import { machineRunKey } from '../../../daemon/machine-id';
import { POSIX_STAGE0_SCRIPT, stage1Frame } from '../bootstrap/stage0';
import REMOVE_POSIX from '../bootstrap/remove-posix.sh';
import { insertAfter, runSh, scratchDir, stageMessages, withPosixDefinitions } from '../bootstrap/__tests__/shells';

const secrets = damoclesSecretEntries();
const VERSION = '3.7.0-darwin-arm64';
const STAGE_TIMEOUT_MS = 90_000;
const definitionsOf = (stage: string): string => stage.split('# BEGIN MAIN')[0]!;

interface Ran {
  readonly lines: readonly string[];
  readonly code: number | null;
  // the stage's own log, shown when a case fails
  readonly said: string;
}

/** Runs a stage on the home as a host's connect starts it, or, with local, as this computer's repair does (local.ts runLocalStage). */
async function runStage(home: string, stage: string, local = false): Promise<Ran> {
  const output = await runProcess(
    { file: '/bin/sh', args: local ? ['-s'] : ['-c', POSIX_STAGE0_SCRIPT], cwd: '/', env: { ...process.env, HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    { input: local ? `{\n${stage}\n} </dev/null\n` : stage1Frame(stage).toString('utf8'), timeoutMs: STAGE_TIMEOUT_MS },
  );
  const reader = stageLineReader({ log: () => undefined });
  reader.push(output.stdout);
  return { lines: reader.lines, code: output.exit?.code ?? null, said: output.stderr.toString('utf8') };
}

/** What body prints, run in the home with macOS' own tools and a login shell's umask; a command that fails fails the test. */
async function inHome(home: string, body: string): Promise<string[]> {
  const output = await runSh(`set -e\nPATH=/usr/bin:/bin:/usr/sbin:/sbin\nHOME=${shellQuote(home)}\ncd "$HOME"\numask 022\n${body}\n`);
  expect(output.exit?.code, output.stderr.toString('utf8')).toBe(0);
  return output.stdout.toString('utf8').split('\n').filter(Boolean);
}

const modeOf = (file: string): number => statSync(file).mode & 0o777;
/** Every allow entry on what the shell words name, links aside, as ls -le prints it. */
const allowEntries = async (home: string, words: string): Promise<string[]> => (await inHome(home, `find ${words} ! -type l -exec ls -lde {} +`)).filter((line) => /^ *\d+: .* allow /.test(line));
/** Every file and folder but links that grants a group or other account anything by its mode. */
const openByMode = (home: string, folder: string): Promise<string[]> => inHome(home, `find ${folder} ! -type l -perm +077 | sort`);

describe.runIf(process.platform === 'darwin')('the read repair on macOS', { timeout: 120_000 }, () => {
  const privatize = (home: string, installFolder?: string): Promise<Ran> => runStage(home, buildPosixPrivatize({ secrets, ...(installFolder !== undefined ? { installFolder } : {}) }));

  it('closes what other accounts could read by mode, deletes and names only the secrets among it, and changes nothing a link or a second name reaches', async () => {
    const home = scratchDir('read-modes-');
    await inHome(home, [
      'mkdir -m 755 .damocles elsewhere store',
      'mkdir -m 700 .damocles/server',
      'mkdir -p .damocles/server/1.0.0-darwin-arm64/node .damocles/ssh .damocles/pi/agent .damocles/mcp/oauth/sha256-a .damocles/mcp/oauth/sha256-b',
      ': > .damocles/server/1.0.0-darwin-arm64/server-package.json',
      'for file in ssh/id_ed25519 ssh/id_ed25519.pub mcp/oauth/sha256-a/tokens.json settings.json; do : > ".damocles/$file"; done',
      'printf \'{"anthropic":{}}\' > .damocles/pi/agent/auth.json',
      '(umask 077; : > .damocles/ssh/id_ed25519-kept; : > .damocles/mcp/oauth/sha256-b/tokens.json)',
      // the staff group every Mac account is in
      'mkdir .damocles/mcp/oauth/sha256-c; (umask 027; : > .damocles/mcp/oauth/sha256-c/tokens.json)',
      ': > elsewhere/Cookies; ln -s "$HOME/elsewhere" .damocles/browser-profile; ln -s ../../elsewhere/Cookies .damocles/ssh/id_ed25519-link',
      ': > store/file; ln store/file .damocles/linked',
    ].join('\n'));
    // the installed server's Node, which names the providers of auth.json as the real one reads them
    writeFileSync(path.join(home, '.damocles/server/1.0.0-darwin-arm64/node/node'), '#!/bin/sh\nprintf "oauth\\tgithub-copilot\\napi_key\\tanthropic\\n"\n', { mode: 0o755 });

    const ran = await privatize(home);
    const outcome = privatizeOutcome(ran.lines, ran.code);
    expect(outcome, ran.said).toMatchObject({ ok: true });
    expect([...(outcome.exposed ?? [])].sort((a, b) => (`${a.entry}${a.provider ?? ''}` < `${b.entry}${b.provider ?? ''}` ? -1 : 1))).toEqual([
      { secret: 'browserProfile', entry: 'browser-profile' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-c' },
      { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' },
      { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
      { secret: 'sshKey', entry: 'ssh/id_ed25519' },
      { secret: 'sshKey', entry: 'ssh/id_ed25519-link' },
    ]);
    expect(await openByMode(home, '.damocles')).toEqual(['.damocles/linked']);
    expect(readdirSync(path.join(home, '.damocles/ssh'))).toEqual(['id_ed25519-kept']);
    expect(readdirSync(path.join(home, '.damocles/mcp/oauth'))).toEqual(['sha256-b']);
    expect([modeOf(path.join(home, 'store/file')), modeOf(path.join(home, 'elsewhere')), modeOf(path.join(home, 'elsewhere/Cookies'))]).toEqual([0o644, 0o755, 0o644]);
  });

  it('takes a private mode with an allow entry as open, and removes every entry, those handed down included, so a later file inherits none', async () => {
    const home = scratchDir('read-acl-');
    const installs = scratchDir('read-acl-installs-');
    // an entry on the install folder that lets another account put a program there, so its Node never runs
    await inHome(installs, `mkdir -p '${userInfo().username}/1.0.0-darwin-arm64/node'; : > '${userInfo().username}/1.0.0-darwin-arm64/server-package.json'; chmod +a 'user:nobody allow add_file' .`);
    writeFileSync(path.join(installs, userInfo().username, '1.0.0-darwin-arm64/node/node'), `#!/bin/sh\n: > '${installs}/ran'\n`, { mode: 0o755 });
    await inHome(home, [
      'umask 077',
      // the server folder comes first: one that inherits the entry would make the folder write class
      'mkdir .damocles .damocles/server store',
      "chmod +a 'group:everyone allow list,search,readattr,readextattr,readsecurity,file_inherit,directory_inherit' .damocles",
      'mkdir -p .damocles/ssh .damocles/pi/agent .damocles/mcp/oauth/sha256-a .damocles/mcp/oauth/sha256-b',
      'for file in ssh/id_ed25519 ssh/id_ed25519-own mcp/oauth/sha256-a/tokens.json mcp/oauth/sha256-b/tokens.json; do : > ".damocles/$file"; done',
      'printf \'{"anthropic":{}}\' > .damocles/pi/agent/auth.json',
      'chmod -N .damocles/mcp/oauth/sha256-b/tokens.json .damocles/ssh/id_ed25519-own',
      'chmod +a "user:$(id -un) allow read" .damocles/ssh/id_ed25519-own',
      ": > store/file; chmod +a 'user:nobody allow read' store/file; ln store/file .damocles/linked",
    ].join('\n'));
    expect(await allowEntries(home, '.damocles/ssh/id_ed25519')).toEqual([expect.stringMatching(/^ 0: group:everyone inherited allow read/)]);
    expect(await openByMode(home, '.damocles')).toEqual([]);

    const ran = await privatize(home, installs);
    expect(privatizeOutcome(ran.lines, ran.code), ran.said).toEqual({ ok: true, exposed: [
      { secret: 'sshKey', entry: 'ssh/id_ed25519' },
      { secret: 'piAuth', entry: 'pi/agent/auth.json' },
      { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
    ] });
    expect(existsSync(path.join(installs, 'ran'))).toBe(false);
    expect(readdirSync(path.join(home, '.damocles/ssh'))).toEqual(['id_ed25519-own']);
    await inHome(home, 'mkdir .damocles/later; : > .damocles/later/file; : > .damocles/ssh/later');
    // the file with a second name keeps its entry, which that name shares
    expect(await allowEntries(home, '.damocles')).toEqual([' 0: user:nobody allow read']);
    expect(await allowEntries(home, '.damocles/linked store/file')).toEqual([' 0: user:nobody allow read', ' 0: user:nobody allow read']);
  });

  it('refuses a folder an allow entry lets another account change, naming the entry and the account, and changes nothing', async () => {
    const home = scratchDir('read-write-');
    const data = path.join(home, '.damocles');
    await inHome(home, "mkdir -m 755 .damocles; mkdir -m 700 .damocles/server; : > .damocles/settings.json; (umask 077; : > .damocles/hooks.json); chmod +a 'user:nobody allow write' .damocles/hooks.json");
    const listed = (): Promise<string[]> => inHome(home, 'find .damocles -exec ls -ldeT {} +');
    const before = await listed();
    const ran = await privatize(home);
    expect(privatizeOutcome(ran.lines, ran.code), ran.said).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: `${data}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'nobody', acl: 1, sshKeys: 0 } });
    expect(await listed()).toEqual(before);
  });

  // stat -L there names a link that reaches nothing by its own mode, which the umask shapes
  it('refuses a server folder that is a link to nothing, which any account could make', async () => {
    const home = scratchDir('read-dangling-');
    const data = path.join(home, '.damocles');
    await inHome(home, 'mkdir -m 755 .damocles; umask 077; ln -s "$HOME/nowhere" .damocles/server');
    const ran = await privatize(home);
    expect(privatizeOutcome(ran.lines, ran.code), ran.said).toMatchObject({ ok: false, code: 'needsFullRepair', params: { entry: `${data}/server`, access: 'change', whoKind: 'everyone' } });
  });

  it('refuses a private folder that holds only a repair\'s marker, naming the marker and its owner', async () => {
    const home = scratchDir('read-marker-');
    const data = path.join(home, '.damocles');
    await inHome(home, 'umask 077; mkdir .damocles .damocles/server; : > .damocles/server/repair-pending');
    const ran = await privatize(home);
    expect(privatizeOutcome(ran.lines, ran.code), ran.said).toEqual({ ok: false, code: 'needsFullRepair', params: { folder: data, exposure: 'write', entry: `${data}/server/repair-pending`, access: 'change', whoKind: 'user', whoName: userInfo().username, acl: 0, sshKeys: 0 } });
  });

  it('is done once the folder itself is private, logging an entry inside it could not change, and says why the folder itself could not be closed', async () => {
    const home = scratchDir('read-locked-');
    const setup = 'mkdir -m 755 .damocles .damocles/ssh; mkdir -m 700 .damocles/server; : > .damocles/ssh/id_ed25519';
    await inHome(home, `${setup}; : > .damocles/locked; chflags uchg .damocles/locked`);
    try {
      const ran = await privatize(home);
      expect(privatizeOutcome(ran.lines, ran.code), ran.said).toEqual({ ok: true, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] });
      expect(ran.said).toMatch(/\.damocles\/locked: Operation not permitted/);
      expect(await openByMode(home, '.damocles')).toEqual(['.damocles/locked']);
    } finally {
      await inHome(home, 'chflags nouchg .damocles/locked');
    }
    const open = scratchDir('read-locked-top-');
    await inHome(open, `${setup}; chflags uchg .damocles`);
    try {
      const ran = await privatize(open);
      expect(privatizeOutcome(ran.lines, ran.code), ran.said).toEqual({ ok: false, code: 'notMadePrivate', params: { folder: path.join(open, '.damocles'), reason: 'Operation not permitted' }, exposed: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }] });
    } finally {
      await inHome(open, 'chflags nouchg .damocles');
    }
  });
});

/**
 * The stage, proving only processes whose version folder lies below one of roots: it stops this user's servers wherever they are
 * installed, and a Mac that runs these tests may run one of its own.
 */
function confined(stage: string, roots: readonly string[]): string {
  const [prove, main] = ['\nruns_damocles_node() {\n', '\n# BEGIN MAIN\n'];
  for (const text of [prove, main]) if (stage.split(text).length !== 2) throw new Error(`the stage has no single ${text.trim()}`);
  const below = roots.map((root) => `${shellQuote(realpathSync(root))}/*`).join(' | ');
  return stage.replace(prove, '\nproves_damocles_node() {\n').replace(main, () => `\nruns_damocles_node() { proves_damocles_node "$1" || return 1; case "$rn_version" in ${below}) ;; *) return 1 ;; esac; }${main}`);
}

interface RepairRun {
  readonly installFolder?: string;
  readonly previousInstallFolder?: string;
  readonly edit?: (stage: string) => string;
  readonly local?: boolean;
}

describe.runIf(process.platform === 'darwin')('the write repair on macOS', { timeout: 180_000 }, () => {
  const user = userInfo().username;
  // the stage ends there as a lost connection or a cancel ends it, inside a subshell too
  const KILL = 'kill -KILL $$; exit 137';
  const PRIVATE_STEP = `say '{"kind":"step","step":"private"}'`;

  async function repair(home: string, { installFolder, previousInstallFolder, edit, local }: RepairRun = {}): Promise<Ran & { readonly outcome: RepairOutcome; readonly quarantine: string }> {
    const built = buildPosixRepair({ secrets, ...(installFolder !== undefined ? { installFolder } : {}), ...(previousInstallFolder !== undefined ? { previousInstallFolder } : {}) });
    const roots = [home, installFolder, previousInstallFolder].filter((root): root is string => root !== undefined);
    const ran = await runStage(home, confined((edit ?? ((text) => text))(built), roots), local);
    const planned = ran.lines.map((line) => JSON.parse(line) as { readonly kind: string; readonly path?: string }).find(({ kind }) => kind === 'quarantine')?.path ?? '';
    return { ...ran, outcome: repairOutcome(ran.lines, ran.code, 'posix'), quarantine: planned };
  }
  /** What stage 1 makes of the home on the next connect: settled, or the code it refuses with. */
  const connect = async (home: string): Promise<string[]> => {
    const messages = stageMessages(await runSh(withPosixDefinitions(`HOME=${shellQuote(home)}\nprepare_data_folder; say '{"kind":"settled"}'`)));
    return messages.map((message) => (message.kind === 'fail' ? message.code : message.kind));
  };
  const quarantinesIn = (folder: string): string[] => readdirSync(folder).filter((name) => name.startsWith('.damocles-quarantine-'));
  const QUARANTINE = /\/\.damocles-quarantine-\d{8}-\d{6}$/;
  // ~/.damocles whose modes are private and whose allow entry lets nobody change it, and its server folder
  const openHome = "(umask 077; mkdir .damocles .damocles/server; : > .damocles/settings.json); chmod +a 'user:nobody allow list,search,add_file,add_subdirectory,delete_child' .damocles";

  it.each([['a host\'s', false], ['this computer\'s', true]] as const)('moves the folder aside and leaves a fresh private one without the entries the home hands down, as %s stage starts', async (_, local) => {
    const home = scratchDir('repair-move-');
    const data = path.join(home, '.damocles');
    const [installFolder, previousInstallFolder] = [scratchDir('repair-installs-'), scratchDir('repair-previous-')];
    await inHome(installFolder, `umask 077; mkdir -p '${user}/${VERSION}' '${user}/.staging-0a1b' '${user}/install.lock'; : > '${user}/${VERSION}/server-package.json'; : > '${user}/security-floor'; printf '%s 999999\\n' "$(uname -n)" > '${user}/install.lock/owner'`);
    await inHome(previousInstallFolder, `umask 077; mkdir -p '${user}/3.6.0-darwin-x64'; : > '${user}/3.6.0-darwin-x64/server-package.json'`);
    await inHome(home, [
      "chmod +a 'user:nobody allow list,search,add_file,add_subdirectory,delete_child,file_inherit,directory_inherit' .",
      'umask 077',
      'mkdir -p .damocles/server .damocles/ssh .damocles/pi/agent',
      'printf \'{"anthropic":{}}\' > .damocles/pi/agent/auth.json; : > .damocles/ssh/id_ed25519; : > .damocles/settings.json',
    ].join('\n'));
    expect(await allowEntries(home, '.damocles/settings.json')).toEqual([expect.stringMatching(/^ 0: user:nobody inherited allow /)]);

    const { outcome, lines, said, quarantine } = await repair(home, { installFolder, previousInstallFolder, local });
    expect(quarantine).toMatch(QUARANTINE);
    expect(path.dirname(quarantine)).toBe(realpathSync(home));
    expect(outcome, said).toEqual({
      ok: true,
      quarantine,
      left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'piAuth', entry: 'pi/agent/auth.json' }],
      evidence: { entry: data, access: 'change', whoKind: 'user', whoName: 'nobody', acl: 1 },
    });
    const installed = path.join(realpathSync(installFolder), user);
    expect(lines.filter((line) => line.includes('"deleted"')).sort()).toEqual([
      `{"kind":"deleted","path":"${installed}/.staging-0a1b"}`, `{"kind":"deleted","path":"${installed}/.staging-repair-${VERSION}"}`, `{"kind":"deleted","path":"${path.join(realpathSync(previousInstallFolder), user)}/.staging-repair-3.6.0-darwin-x64"}`,
    ].sort());
    expect([readdirSync(installed), readdirSync(path.join(previousInstallFolder, user))]).toEqual([['security-floor'], []]);
    expect([modeOf(data), modeOf(quarantine), modeOf(path.join(quarantine, 'server'))]).toEqual([0o700, 0o700, 0o700]);
    expect(readdirSync(data)).toEqual([]);
    await inHome(home, ': > .damocles/later');
    // only the top and its server folder are closed: what lies inside keeps its entries as evidence
    expect(await allowEntries(home, `.damocles ${shellQuote(quarantine)} ${shellQuote(`${quarantine}/server`)} -maxdepth 0`)).toEqual([]);
    expect(await allowEntries(home, '.damocles/later')).toEqual([]);
    expect(await allowEntries(home, shellQuote(`${quarantine}/settings.json`))).toHaveLength(1);
    expect(await connect(home)).toEqual(['settled']);
  });

  // macOS' ps names a program by its argv[0], in the locale's characters
  it('stops only the processes running an installed version\'s Node, started through a link or below a folder with an accent too, and kills one that ignores TERM', async () => {
    const home = scratchDir('repair-stop-');
    const installFolder = scratchDir('repair-stop-\u00e9t\u00e9-');
    await inHome(home, `${openHome}; mkdir -p .damocles/server/${VERSION}/node .damocles/server/run-0123456789abcdef x/node; : > .damocles/server/${VERSION}/server-package.json; ln -s ../${VERSION} .damocles/server/run-0123456789abcdef/active`);
    mkdirSync(path.join(installFolder, user, VERSION, 'node'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(installFolder, user, VERSION, 'server-package.json'), '{}');
    const node = (folder: string): string => {
      const file = path.join(folder, 'node/node');
      if (!existsSync(file)) symlinkSync(process.execPath, file);
      return file;
    };
    // resolves once the process runs its script
    const start = async (file: string, script = ''): Promise<LaunchedProcess> => {
      const child = processLauncher().launch({ file, args: ['-e', `${script}setInterval(() => {}, 1000); process.stdout.write('ready')`], cwd: '/', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise<void>((resolve, reject) => {
        child.onData('stdout', () => resolve());
        child.exited.then(() => reject(new Error(`${file} ended before the stage ran`)), reject);
      });
      return child;
    };
    const server = path.join(home, '.damocles/server');
    const started: LaunchedProcess[] = [];
    try {
      for (const [file, script] of [
        [node(path.join(server, VERSION))], [path.join(server, 'run-0123456789abcdef/active/node/node')], [node(path.join(installFolder, user, VERSION)), "process.on('SIGTERM', () => {}); "],
        // a node/node of no version folder, and Node itself
        [node(path.join(home, 'x'))], [process.execPath],
      ] as const) started.push(await start(file, script));
      const pids = await Promise.all(started.map((child) => child.pid));
      const { outcome, lines, said } = await repair(home, { installFolder });
      expect(outcome, said).toMatchObject({ ok: true });
      const named = (kind: string): number[] => (JSON.parse(lines.find((line) => line.includes(`"${kind}"`))!) as { readonly pids: string }).pids.split(' ').map(Number).sort((a, b) => a - b);
      expect(named('stopping')).toEqual(pids.slice(0, 3).sort((a, b) => a - b));
      expect(named('killed')).toEqual([pids[2]]);
      expect(await Promise.all(started.slice(0, 3).map(async (child) => (await child.exited).signal))).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
      for (const pid of pids.slice(3)) expect(process.kill(pid, 0)).toBe(true);
    } finally {
      for (const child of started) child.kill({ signal: 'SIGKILL' });
    }
  });

  // stage 1 and the removal keep a folder a process runs from, which they read as the repair does
  it('is read from a folder with an accent by stage 1 and the removal too', async () => {
    const home = scratchDir('repair-ps-\u00e9t\u00e9-');
    const folder = path.join(home, VERSION);
    mkdirSync(path.join(folder, 'node'), { recursive: true });
    writeFileSync(path.join(folder, 'server-package.json'), '{}');
    symlinkSync(process.execPath, path.join(folder, 'node/node'));
    const child = processLauncher().launch({ file: path.join(folder, 'node/node'), args: ['-e', "setInterval(() => {}, 1000); process.stdout.write('ready')"], cwd: '/', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise<void>((resolve, reject) => {
        child.onData('stdout', () => resolve());
        child.exited.then(() => reject(new Error('the process ended')), reject);
      });
      const pid = await child.pid;
      await inHome(home, `mkdir -p .damocles/server/run-0123456789abcdef; printf '{"pid":${pid}}' > .damocles/server/run-0123456789abcdef/daemon.pid`);
      const stage1 = await runSh(withPosixDefinitions(`HOME=${shellQuote(home)}\nif daemon_runs_from "$(canonical ${shellQuote(folder)})"; then echo runs; fi`));
      const removal = await runSh(`${definitionsOf(REMOVE_POSIX)}\nif runs_from_install ${pid}; then echo runs; fi`);
      expect([stage1, removal].map(({ stdout }) => stdout.toString('utf8').trim())).toEqual(['runs', 'runs']);
    } finally {
      child.kill({ signal: 'SIGKILL' });
    }
  });

  const FINAL_MARKER = 'if ! write_marker "$others"; then fail_not_private "repair-pending could not be written into $top/server"; fi';
  it.each([
    ['the first marker', 'write_marker "$others" || echo "[repair] writing repair-pending into $top/server failed; it is settled below" >&2', 'folderNotPrivate'],
    ['other accounts lost write on the top', `(in_top && deny_others_write) 2>"$errors" || echo "[repair] taking other accounts' write off $top failed" >&2`, 'folderNotPrivate'],
    ['the server folder was closed', '    close_here || exit 1', 'folderNotPrivate'],
    ['the top was closed', FINAL_MARKER, 'repairPending'],
  ] as const)('leaves a folder every connect refuses when cut off after %s, and the next run finishes', async (_, anchor, refused) => {
    const home = scratchDir('repair-cut-');
    await inHome(home, openHome);
    const cut = await repair(home, { edit: (stage) => insertAfter(stage, anchor, KILL) });
    expect(cut.code, cut.said).not.toBe(0);
    expect(await connect(home)).toEqual([refused]);
    if (anchor.includes('deny_others_write')) {
      const entries = await inHome(home, 'ls -lde .damocles | tail -n +2');
      expect(entries.slice(0, 2)).toEqual([expect.stringMatching(new RegExp(`^ 0: user:${user} allow .*add_file`)), expect.stringMatching(/^ 1: group:everyone deny .*add_file/)]);
    }
    expect(quarantinesIn(home)).toEqual([]);
    const again = await repair(home);
    expect(again.outcome, again.said).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
    expect(await connect(home)).toEqual(['settled']);
  });

  it('leaves no folder when cut off right after the move, which the next run and the next connect take', async () => {
    const home = scratchDir('repair-moved-');
    await inHome(home, openHome);
    const cut = await repair(home, { edit: (stage) => insertAfter(stage, '# the canonical path again, so a link the user made at ~/.damocles still reaches it; stage 1 refuses one not empty', KILL) });
    expect(cut.code, cut.said).not.toBe(0);
    expect([existsSync(path.join(home, '.damocles')), quarantinesIn(home).length]).toEqual([false, 1]);
    const again = await repair(home);
    expect(again.outcome, again.said).toEqual({ ok: true, left: [] });
    expect(await connect(home)).toEqual(['settled']);
  });

  it('writes nothing into a folder another repair made fresh meanwhile', async () => {
    const home = scratchDir('repair-twice-');
    await inHome(home, openHome);
    const { outcome, lines, said } = await repair(home, { edit: (stage) => insertAfter(stage, PRIVATE_STEP, 'mv "$top" "$HOME/first"; mkdir -m 700 "$top"') });
    expect(outcome, said).toEqual({ ok: true, already: true, left: [] });
    expect(lines).toContain('{"kind":"already"}');
    expect([readdirSync(path.join(home, '.damocles')), readdirSync(path.join(home, 'first/server')), quarantinesIn(home)]).toEqual([[], [], []]);
  });

  it('keeps the folder private and marked while another machine runs from it, never counting a stale, a future-dated or an own record', async () => {
    const home = scratchDir('repair-hosts-');
    await inHome(home, openHome);
    const record = (folder: string, host: string | undefined, touched = new Date()): void => {
      const file = path.join(home, '.damocles/server', folder, 'daemon.pid');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ version: '3.7.0', pid: 4242, ...(host !== undefined ? { hostname: host } : {}), endpoint: '/tmp/x', socketFolder: null, updatedAt: 0 }));
      utimesSync(file, touched, touched);
    };
    record('run-aaaaaaaaaaaaaaaa', 'build-02');
    record('run-bbbbbbbbbbbbbbbb', 'build-04', new Date('2099-01-01T00:00:00Z'));
    record('run-cccccccccccccccc', 'build-05', new Date(Date.now() - 1501 * 60_000));
    record('run-dddddddddddddddd', hostname());
    record('run-eeeeeeeeeeeeeeee', undefined);
    record(`run-${await machineRunKey()}`, 'build-06');
    const { outcome, said } = await repair(home);
    expect(outcome, said).toEqual({ ok: false, code: 'otherMachines', params: { hosts: '? build-02' } });
    expect(readFileSync(path.join(home, '.damocles/server/repair-pending'), 'utf8')).toBe('build-02\n');
    expect([modeOf(path.join(home, '.damocles')), quarantinesIn(home)]).toEqual([0o700, []]);
    expect(await connect(home)).toEqual(['repairPending']);
  });

  it('moves a linked folder aside beside what the link reaches, and replaces a link where the marker goes without entering it', async () => {
    const home = scratchDir('repair-linked-');
    await inHome(home, `mkdir data elsewhere; : > elsewhere/notes; cd data; ${openHome}; mv .damocles dam; cd ..; ln -s "$HOME/data/dam" .damocles; ln -s "$HOME/elsewhere" .damocles/server/repair-pending`);
    const { outcome, said, quarantine } = await repair(home);
    expect(outcome, said).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
    expect(path.dirname(quarantine)).toBe(path.join(realpathSync(home), 'data'));
    expect(readlinkSync(path.join(home, '.damocles'))).toBe(`${home}/data/dam`);
    expect([readdirSync(path.join(home, '.damocles')), modeOf(path.join(home, 'data/dam'))]).toEqual([[], 0o700]);
    expect(readdirSync(path.join(home, 'elsewhere'))).toEqual(['notes']);
    expect(lstatSync(path.join(quarantine, 'server/repair-pending')).isFile()).toBe(true);
  });

  it('sets a server folder that is a link aside as the link, leaving what it reaches', async () => {
    const home = scratchDir('repair-server-link-');
    await inHome(home, `${openHome}; rmdir .damocles/server; mkdir -m 755 kept; : > kept/notes; ln -s "$HOME/kept" .damocles/server`);
    const { outcome, said, quarantine } = await repair(home);
    expect(outcome, said).toMatchObject({ ok: true, quarantine: expect.stringMatching(QUARANTINE) });
    expect([readdirSync(path.join(home, 'kept')), modeOf(path.join(home, 'kept'))]).toEqual([['notes'], 0o755]);
    const aside = readdirSync(quarantine).filter((name) => name.startsWith('.server-aside-'));
    expect(aside).toHaveLength(1);
    expect(readlinkSync(path.join(quarantine, aside[0]!))).toBe(`${home}/kept`);
    expect(lstatSync(path.join(quarantine, 'server')).isDirectory()).toBe(true);
  });

  it('moves nothing while a live stage holds an install lock', async () => {
    const [home, installFolder] = [scratchDir('repair-held-'), scratchDir('repair-held-installs-')];
    await inHome(home, openHome);
    await inHome(installFolder, `umask 077; mkdir -p '${user}/${VERSION}' '${user}/install.lock'; : > '${user}/${VERSION}/server-package.json'; printf '%s ${process.pid}\\n' "$(uname -n)" > '${user}/install.lock/owner'`);
    const { outcome, said } = await repair(home, { installFolder });
    expect(outcome, said).toEqual({ ok: false, code: 'installInProgress', params: {} });
    expect(readdirSync(path.join(installFolder, user)).sort()).toEqual([VERSION, 'install.lock']);
    expect(quarantinesIn(home)).toEqual([]);
    expect(await connect(home)).toEqual(['repairPending']);
  });

  // an entry another account could use to swap a link into the walk
  it('leaves a configured install folder with an allow entry on a folder above it as it is', async () => {
    const [home, installFolder] = [scratchDir('repair-unsafe-'), scratchDir('repair-unsafe-installs-')];
    await inHome(home, openHome);
    await inHome(installFolder, `umask 077; mkdir -p '${user}/${VERSION}'; : > '${user}/${VERSION}/server-package.json'; chmod +a 'user:nobody allow delete_child' .`);
    const { outcome, lines, said } = await repair(home, { installFolder });
    expect(outcome, said).toMatchObject({ ok: true });
    expect(lines.filter((line) => line.includes('"deleted"'))).toEqual([]);
    expect(readdirSync(path.join(installFolder, user))).toEqual([VERSION]);
  });

  it('leaves no runnable version folder when one cannot be deleted', async () => {
    const [home, installFolder] = [scratchDir('repair-stuck-'), scratchDir('repair-stuck-installs-')];
    await inHome(home, openHome);
    await inHome(installFolder, `umask 077; mkdir -p '${user}/${VERSION}'; : > '${user}/${VERSION}/server-package.json'; : > '${user}/${VERSION}/stuck'; chflags uchg '${user}/${VERSION}/stuck'`);
    try {
      const { outcome, said, quarantine } = await repair(home, { installFolder });
      expect(outcome, said).toMatchObject({ ok: false, code: 'deleteFailed', params: { quarantine, installFolder: path.join(realpathSync(installFolder), user) }, quarantine });
      expect(readdirSync(path.join(installFolder, user))).toEqual([`.staging-repair-${VERSION}`]);
    } finally {
      await inHome(installFolder, "find . -name stuck -exec chflags nouchg {} +");
    }
  });

  // no ordinary user mounts a volume on a CI Mac, so what a mount point gets runs in a plain folder
  it('tells a mount point from a folder, and renames each entry of one in place', async () => {
    const home = scratchDir('repair-mount-');
    await inHome(home, `${openHome}; mkdir .damocles/.damocles-quarantine-20200101-000000-old; : > .damocles/.hidden`);
    const told = await runSh(`${definitionsOf(buildPosixRepair({ secrets }))}\nfor folder in /dev ${shellQuote(realpathSync(home))}; do if is_mount_point "$folder"; then echo mount; else echo folder; fi; done`);
    expect(told.stdout.toString('utf8').split('\n').filter(Boolean), told.stderr.toString('utf8')).toEqual(['mount', 'folder']);
    const top = realpathSync(path.join(home, '.damocles'));
    const { outcome, said, quarantine } = await repair(home, { edit: (stage) => {
      const forced = stage.replace('\nif is_mount_point "$top"; then mount=1; fi\n', '\nmount=1\n');
      if (forced === stage) throw new Error('the stage no longer asks is_mount_point');
      return forced;
    } });
    expect(quarantine).toMatch(/\/\.damocles\/\.damocles-quarantine-\d{8}-\d{6}-\*$/);
    expect(outcome, said).toMatchObject({ ok: true, quarantine });
    const prefix = path.basename(quarantine).slice(0, -1);
    expect(readdirSync(top).sort()).toEqual(['.damocles-quarantine-20200101-000000-old', `${prefix}.hidden`, `${prefix}server`, `${prefix}settings.json`].sort());
    expect(modeOf(top)).toBe(0o700);
    expect(await allowEntries(home, '.damocles -maxdepth 0')).toEqual([]);
  });

  it('keys its run folder as this Mac\'s daemon does', async () => {
    const output = await runSh(`${definitionsOf(buildPosixRepair({ secrets }))}\nprintf %s "$(run_key)"`);
    expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe(await machineRunKey());
  });

  describe('and the git worktrees in it', () => {
    const git = 'export GIT_AUTHOR_NAME=dev GIT_AUTHOR_EMAIL=dev@x GIT_COMMITTER_NAME=dev GIT_COMMITTER_EMAIL=dev@x\nrepo() { git init -q "$1"; (cd "$1"; echo one > file; git add file; git commit -qm one); }\n'
      + 'tree() { git -C "$1" worktree add -q -b "damocles/$2" "$HOME/.damocles/worktrees/app-0a1b2c/$2"; (cd ".damocles/worktrees/app-0a1b2c/$2"; echo two > staged; git add staged; echo edit >> file; echo new > untracked); }\n';
    const status = (home: string, project: string, worktree: string): Promise<string[]> => inHome(home, `git -C ${shellQuote(project)} worktree prune; git -C ${shellQuote(worktree)} status --porcelain --branch`);
    const work = (id: string): string[] => [`## damocles/${id}`, ' M file', 'A  staged', '?? untracked'];
    const LOCK = 'Damocles repair: this worktree moves to';

    it('reconnects one with its unsaved work, and leaves one whose link was changed and one an allow entry opens for review', async () => {
      const home = scratchDir('repair-trees-');
      const app = 'my app';
      // only the registry names the project of s1, whose own link leads nowhere
      const solo = 'solo "q"';
      await inHome(home, `${git}${openHome}; repo '${app}'; repo '${solo}'; for id in x1 y1 f1; do tree '${app}' "$id"; done; tree '${solo}' s1
cd .damocles/worktrees/app-0a1b2c; cp x1/.git y1/.git; chmod +a 'user:nobody allow write' f1/file; echo 'gitdir: /nowhere/worktrees/s1' > s1/.git`);
      writeFileSync(path.join(home, '.damocles/worktrees/registry.json'), JSON.stringify({ worktrees: [{ id: 's1', repositoryRoot: path.join(home, solo), worktreeRoot: 'x' }] }, null, 2));

      const { outcome, said, quarantine } = await repair(home);
      expect(outcome, said).toMatchObject({ ok: true });
      const trees = `${quarantine}/worktrees/app-0a1b2c`;
      const project = path.join(realpathSync(home), app);
      expect(outcome.worktrees![0]).toEqual({ from: `${realpathSync(home)}/.damocles/worktrees/app-0a1b2c/x1`, to: `${trees}/x1`, project, record: `${project}/.git/worktrees/x1`, branch: 'damocles/x1', state: 'reconnected' });
      expect(outcome.worktrees!.slice(1).map((worktree) => [path.basename(worktree.to), worktree.state === 'review' ? worktree.cause : worktree.state]).sort()).toEqual([['f1', 'foreign'], ['s1', 'changed'], ['y1', 'changed']]);
      expect(await status(home, app, `${trees}/x1`)).toEqual(work('x1'));
      const record = (root: string, id: string, file: string): string => path.join(home, root, '.git/worktrees', id, file);
      expect(existsSync(record(app, 'x1', 'locked'))).toBe(false);
      for (const [root, id] of [[app, 'y1'], [app, 'f1'], [solo, 's1']] as const) expect(readFileSync(record(root, id, 'locked'), 'utf8'), id).toContain(`${LOCK} ${trees}/${id} `);
      expect([record(app, 'y1', 'gitdir'), record(app, 'f1', 'gitdir')].map((file) => readFileSync(file, 'utf8'))).toEqual([`${trees}/y1/.git\n`, `${realpathSync(home)}/.damocles/worktrees/app-0a1b2c/f1/.git\n`]);
    });

    it('keep their place without the repair\'s lock when the folder cannot be moved, saying why', async () => {
      const home = scratchDir('repair-unmoved-');
      await inHome(home, `${git}${openHome}; repo app; tree app x1; chflags uchg .`);
      try {
        const { outcome, said, quarantine } = await repair(home);
        expect(outcome, said).toEqual({ ok: false, code: 'quarantineFailed', params: { folder: path.join(home, '.damocles'), quarantine, reason: 'Operation not permitted' } });
      } finally {
        await inHome(home, 'chflags nouchg .');
      }
      expect(existsSync(path.join(home, 'app/.git/worktrees/x1/locked'))).toBe(false);
      expect(await status(home, 'app', '.damocles/worktrees/app-0a1b2c/x1')).toEqual(work('x1'));
      expect(await connect(home)).toEqual(['repairPending']);
    });
  });
});
