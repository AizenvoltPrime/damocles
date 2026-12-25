import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { findOnAbsolutePathAsync, findPwsh } from '../../../../../core/system-tools';
import { processLauncher, runProcess } from '../../../../../core/process-launcher';
import { buildPosixStage1, buildWindowsStage1 } from '../stage1';
import POSIX_STAGE1 from '../stage1-posix.sh';
import WINDOWS_STAGE1 from '../stage1-windows.ps1';
import { absentDrive, codexRanIn, grantSid, joinedAt, MADE_UP, permissionsDenied, powerShell, protectedAcl, protectedStaleAce, revokeSid, runPowerShell, runSh, scratchDir, shellPath, SHORT_PATHS, stageMessages, windowsAccounts, withPosixDefinitions, withWindowsDefinitions } from './shells';

// pinned as scripts/server-targets.ts ALPINE_TARGET_IMAGE pins it
const ALPINE = 'alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a';

const ago = (file: string, minutes: number): void => {
  const at = new Date(Date.now() - minutes * 60_000);
  utimesSync(file, at, at);
};

function versionFolder(folder: string, name: string): void {
  mkdirSync(path.join(folder, name, 'bin'), { recursive: true });
  writeFileSync(path.join(folder, name, 'server-package.json'), '{}');
}

// Damocles' entries for target in a previous <install>, beside folders that only look like them: a Node or
// electron-packager download, a version-named folder without the package's manifest, and the user's own files.
function previousInstall(target: 'linux-x64' | 'win32-x64'): string {
  const folder = scratchDir('previous-');
  for (const name of [`3.6.0-${target}`, `3.5.0-${target}`]) versionFolder(folder, name);
  for (const dir of ['.staging-abc123', 'run-0123456789abcdef', 'shared-tool', '3.6.0-notes', `node-v20.11.0-${target}`, `MyApp-${target}`, `notes-${target}`, `3.4.0-${target}`]) mkdirSync(path.join(folder, dir));
  // a lock another host took 31 minutes ago and a takeover lock a stage died holding, both stale
  mkdirSync(path.join(folder, 'install.lock'));
  writeFileSync(path.join(folder, 'install.lock', 'owner'), 'other-machine 1\n');
  ago(path.join(folder, 'install.lock'), 31);
  mkdirSync(path.join(folder, 'install.lock.takeover'));
  ago(path.join(folder, 'install.lock.takeover'), 2);
  writeFileSync(path.join(folder, '.exec-test-zzz'), '');
  ago(path.join(folder, '.exec-test-zzz'), 2);
  writeFileSync(path.join(folder, 'README'), 'shared');
  return folder;
}
// Four installed versions, oldest first, under a home whose run folder holds a terminal host's record naming the oldest.
function hostedVersions(target: 'linux-x64' | 'win32-x64'): { readonly home: string; readonly install: string; readonly record: string } {
  const home = scratchDir('hosted-home-');
  const install = path.join(home, 'install');
  ['1.0.0', '2.0.0', '3.0.0', '4.0.0'].forEach((version, index) => {
    versionFolder(install, `${version}-${target}`);
    ago(path.join(install, `${version}-${target}`), (4 - index) * 60);
  });
  const hosts = path.join(home, '.damocles', 'server', 'run-0123456789abcdef', 'terminal-hosts');
  mkdirSync(hosts, { recursive: true });
  const record = path.join(hosts, '4242.json');
  writeFileSync(record, JSON.stringify({ version: '1.0.0', pid: 4242, hostname: 'nfs-peer', endpoint: '/tmp/damocles-x/host.sock', socketFolder: '/tmp/damocles-x', updatedAt: 1 }));
  // no <pid>.json: no daemon reads or removes it, so it keeps no version
  writeFileSync(path.join(hosts, 'notes.json'), JSON.stringify({ version: '2.0.0', pid: 4243, hostname: 'nfs-peer' }));
  return { home, install, record };
}

const leftAlone = (target: string): string[] => ['3.4.0', '3.6.0-notes', 'MyApp', 'README', 'node-v20.11.0', 'notes', 'run-0123456789abcdef', 'shared-tool']
  .map((name) => (/^(3\.4\.0|MyApp|node-v20\.11\.0|notes)$/.test(name) ? `${name}-${target}` : name)).sort();

// df as POSIX -P prints it, with this much free space: Git for Windows' df visits every drive, network ones included
const df = (freeKb: number): string => `df() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda1 100 50 ${freeKb} 50%% /\\n'; }`;
// Git for Windows' sh cannot set a folder's mode on NTFS (mkdir -m fails) and shows every folder 0755, so there the privacy
// checks pass for any folder; the real ones run on Linux, macOS and in the container below.
const GIT_BASH_MODES = process.platform === 'win32' ? 'mkdir() { if [ "$1" = -m ]; then shift 2; fi; command mkdir "$@"; }\nfolder_private() { [ -d "$1" ]; }' : '';

// stage 1's main up to its probe line, its checks of the machine passing; ending runs where main goes on after it
const untilProbe = (ending: string): string => [
  'check_nixos() { :; }', 'check_glibc() { :; }', 'check_glibcxx() { :; }', 'check_kernel() { :; }', 'check_macos() { :; }', 'detect_libc() { printf glibc; }',
  `forget_removal() { ${ending}; exit 0; }`,
  ...['LINUX_X64', 'LINUX_ARM64', 'DARWIN_X64', 'DARWIN_ARM64'].map((name) => `D_${name}='package.tar.gz - 1 3.7.0 -'`),
  POSIX_STAGE1.slice(POSIX_STAGE1.indexOf('# BEGIN MAIN')),
].join('\n');

describe('the install folder in a real sh', { timeout: 120_000 }, () => {
  const sh = async (body: string, home: string, freeKb = 10_000_000, input?: string) => runSh(withPosixDefinitions(`HOME='${shellPath(home)}'\n${df(freeKb)}\n${GIT_BASH_MODES}\n${body}`), input);
  const posixOnly = process.platform === 'win32';

  it('is <folder>/<user> with ~ as the target home, and ~/.damocles/server without a setting', async () => {
    const home = scratchDir('home-');
    const { stdout } = await sh(`install_dir '~' dev; echo; install_dir '~/tools' dev; echo; install_dir "/opt/my 'x' \\$y" dev; echo; install_dir '' dev`, home);
    expect(stdout.toString('utf8').split('\n').slice(0, 4)).toEqual([`${shellPath(home)}/dev`, `${shellPath(home)}/tools/dev`, "/opt/my 'x' $y/dev", `${shellPath(home)}/.damocles/server`]);
  });

  it('creates a missing <install> and leaves no exec test behind', async () => {
    const home = scratchDir('home-');
    const install = path.join(home, 'a b', 'dev');
    expect(stageMessages(await sh(`prepare_install '${shellPath(install)}' '${shellPath(path.dirname(install))}'; say '{"kind":"settled"}'`, home))).toEqual([{ kind: 'settled' }]);
    expect(readdirSync(install)).toEqual([]);
  });

  it.skipIf(posixOnly)('creates a missing configured folder with the user\'s umask and only <install> private', async () => {
    const home = scratchDir('home-');
    const folder = path.join(home, 'shared', 'tools');
    await sh(`umask 022; prepare_install '${folder}/dev' '${folder}'`, home);
    expect(statSync(folder).mode & 0o777).toBe(0o755);
    expect(statSync(path.join(home, 'shared')).mode & 0o777).toBe(0o755);
    expect(statSync(path.join(folder, 'dev')).mode & 0o777).toBe(0o700);
  });

  it.skipIf(posixOnly)('refuses an existing <install> of a configured folder other users may write, and takes one only its owner may', async () => {
    const home = scratchDir('home-');
    const install = path.join(home, 'dev');
    mkdirSync(install, { mode: 0o700 });
    expect(stageMessages(await sh(`prepare_install '${install}' '${home}'; say '{"kind":"settled"}'`, home))).toEqual([{ kind: 'settled' }]);
    for (const mode of ['g+w', 'o+w']) {
      const output = await sh(`chmod 700 '${install}'; chmod ${mode} '${install}'; prepare_install '${install}' '${home}'; say '{"kind":"settled"}'`, home);
      expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'installFolderUnsafe', params: { folder: install } }]);
    }
  });

  it.skipIf(posixOnly)('creates ~/.damocles and ~/.damocles/server readable only by the user under umask 022, and refuses ~/.damocles once others can read it', async () => {
    const home = scratchDir('home-');
    const data = path.join(home, '.damocles');
    expect(stageMessages(await sh(`umask 022; prepare_install "$HOME/.damocles/server" ''; say '{"kind":"settled"}'`, home))).toEqual([{ kind: 'settled' }]);
    expect([statSync(data).mode & 0o777, statSync(path.join(data, 'server')).mode & 0o777]).toEqual([0o700, 0o700]);
    const output = await sh(`chmod 755 "$HOME/.damocles"; prepare_install "$HOME/.damocles/server" ''; say '{"kind":"settled"}'`, home);
    expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'folderNotPrivate', params: { folder: data, exposure: 'read', entry: data, access: 'read', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 0 } }]);
  });

  it.skipIf(posixOnly)('refuses while a repair is pending, naming the other hosts in its marker', async () => {
    const home = scratchDir('home-');
    const data = path.join(home, '.damocles');
    mkdirSync(path.join(data, 'server'), { recursive: true, mode: 0o700 });
    const marker = `printf 'build-02\\n%s\\nnot a host\\nbuild-03\\n' "$(uname -n)" > "$HOME/.damocles/server/repair-pending"`;
    const pending = await sh(`${marker}; prepare_install "$HOME/.damocles/server" ''; say '{"kind":"settled"}'`, home);
    expect(stageMessages(pending)).toEqual([{ kind: 'fail', code: 'repairPending', params: { folder: data, hosts: 'build-02 build-03' } }]);
    const alone = await sh(`uname -n > "$HOME/.damocles/server/repair-pending"; prepare_install "$HOME/.damocles/server" ''; say '{"kind":"settled"}'`, home);
    expect(stageMessages(alone)).toEqual([{ kind: 'fail', code: 'repairPending', params: { folder: data, hosts: '' } }]);
  });

  it('checks the folders with the system\'s PATH and no variable that changes its tools\' output, hands the session\'s PATH on, and ends where the checks fail', async () => {
    const home = scratchDir('home-');
    // Git for Windows' uname names no system the stage takes
    const linux = process.platform === 'win32' ? 'uname() { case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) command uname "$@" ;; esac; }' : '';
    const body = (checks: string): string => `${linux}\nPATH="$PATH:/session"; export CLICOLOR_FORCE=1 POSIXLY_CORRECT=1\n${untilProbe('printf "later %s %s\\n" "$PATH" "$CLICOLOR_FORCE"')}`.replace('# BEGIN MAIN', `prepare_install() { ${checks}; }\n# BEGIN MAIN`);
    const passed = (await sh(body('printf "checks %s %s%s\\n" "$PATH" "${CLICOLOR_FORCE-}" "${POSIXLY_CORRECT-}"'), home)).stdout.toString('utf8').split('\n');
    expect(passed).toContain('checks /usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin ');
    expect(passed).toContainEqual(expect.stringMatching(/^later .*:\/session 1$/));
    expect(stageMessages(await sh(body('fail noexec "\\"folder\\":\\"/x\\""'), home))).toEqual([{ kind: 'step', step: 'checking' }, { kind: 'fail', code: 'noexec', params: { folder: '/x' } }]);
  });

  it('stops with lowSpace naming the folder when it has less free space than needed', async () => {
    const home = scratchDir('home-');
    const messages = stageMessages(await sh(`prepare_install '${shellPath(home)}' ''`, home, 200 * 1024));
    expect(messages).toEqual([{ kind: 'fail', code: 'lowSpace', params: { folder: shellPath(home), freeMb: 200, neededMb: 300 } }]);
  });

  it('removes Damocles\' own entries from the previous <install> and never the folder itself or anything else in it', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('linux-x64');
    const current = path.join(home, 'current');
    mkdirSync(current);
    expect(stageMessages(await sh(`clean_previous '${shellPath(previous)}' '${shellPath(current)}'`, home))).toEqual([{ kind: 'settled' }]);
    expect(readdirSync(previous).sort()).toEqual(leftAlone('linux-x64'));
  });

  it('takes a previous folder spelled differently, with a trailing slash or a .. part, as the current one', async () => {
    const home = scratchDir('home-');
    const current = path.join(home, 'current');
    versionFolder(current, '3.7.0-linux-x64');
    for (const spelled of [`${shellPath(current)}/`, `${shellPath(home)}/./x/../current`]) {
      expect(stageMessages(await sh(`clean_previous '${spelled}' '${shellPath(current)}'`, home))).toEqual([{ kind: 'settled' }]);
      expect(readdirSync(current)).toEqual(['3.7.0-linux-x64']);
    }
  });

  it('keeps a version another machine\'s live pid file names and defers settled, but not one this machine\'s names', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('linux-x64');
    const runs = path.join(home, '.damocles', 'server');
    mkdirSync(path.join(runs, 'run-fedcba9876543210'), { recursive: true });
    writeFileSync(path.join(runs, 'run-fedcba9876543210', 'daemon.pid'), JSON.stringify({ version: '3.6.0', pid: 1, hostname: 'nfs-peer' }));
    mkdirSync(path.join(runs, 'run-0123456789abcdef'), { recursive: true });
    const own = shellPath(path.join(runs, 'run-0123456789abcdef', 'daemon.pid'));
    const output = await sh(`printf '{"version":"3.5.0","pid":1,"hostname":"%s"}' "$(uname -n)" > '${own}'\nclean_previous '${shellPath(previous)}' '${shellPath(path.join(home, 'current'))}'`, home);
    expect(stageMessages(output)).toEqual([]);
    expect(readdirSync(previous).sort()).toEqual([...leftAlone('linux-x64'), '3.6.0-linux-x64'].sort());
  });

  it('keeps a version folder while a terminal host\'s record names its version, and prunes it once the record is gone or stale', async () => {
    const { home, install, record } = hostedVersions('linux-x64');
    const prune = (): Promise<unknown> => sh(`prune '${shellPath(install)}' '${shellPath(path.join(install, '4.0.0-linux-x64'))}'`, home);
    await prune();
    // 3.0.0 is the newest previous one; 1.0.0 stays for its terminal host alone
    expect(readdirSync(install).sort()).toEqual(['1.0.0-linux-x64', '3.0.0-linux-x64', '4.0.0-linux-x64']);
    ago(record, 26 * 60);
    await prune();
    expect(readdirSync(install).sort()).toEqual(['3.0.0-linux-x64', '4.0.0-linux-x64']);
  });

  it('keeps a version another machine\'s terminal host names in the previous <install> and defers settled', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('linux-x64');
    const hosts = path.join(home, '.damocles', 'server', 'run-fedcba9876543210', 'terminal-hosts');
    mkdirSync(hosts, { recursive: true });
    writeFileSync(path.join(hosts, '4242.json'), JSON.stringify({ version: '3.5.0', pid: 4242, hostname: 'nfs-peer', endpoint: '/tmp/damocles-x/host.sock', socketFolder: '/tmp/damocles-x', updatedAt: 1 }));
    expect(stageMessages(await sh(`clean_previous '${shellPath(previous)}' '${shellPath(path.join(home, 'current'))}'`, home))).toEqual([]);
    expect(readdirSync(previous).sort()).toEqual([...leftAlone('linux-x64'), '3.5.0-linux-x64'].sort());
  });

  it('leaves the previous <install> alone and defers settled while a live stage holds its lock', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('linux-x64');
    const lock = shellPath(path.join(previous, 'install.lock'));
    const output = await sh(`sleep 30 & holder=$!; printf '%s %s\\n' "$(uname -n)" "$holder" > '${lock}/owner'
clean_previous '${shellPath(previous)}' '${shellPath(path.join(home, 'current'))}'; kill "$holder"`, home);
    expect(stageMessages(output)).toEqual([]);
    expect(readdirSync(previous)).toEqual(expect.arrayContaining(['3.5.0-linux-x64', '3.6.0-linux-x64', '.staging-abc123', 'install.lock']));
  });

  it.skipIf(posixOnly || !existsSync('/proc/self/exe'))('defers while this machine\'s daemon runs from the previous folder, however it is spelled', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('linux-x64');
    const bin = path.join(previous, '3.6.0-linux-x64', 'bin');
    const pidFile = path.join(home, '.damocles', 'server', 'run-0123456789abcdef', 'daemon.pid');
    mkdirSync(path.dirname(pidFile), { recursive: true });
    const output = await sh(`cp "$(command -v sleep)" '${bin}/damocles-sleep'; '${bin}/damocles-sleep' 30 & daemon=$!
printf '{"version":"3.6.0","pid":%s,"hostname":"%s"}' "$daemon" "$(uname -n)" > '${pidFile}'
clean_previous '${previous}/' '${home}/current'; kill "$daemon"`, home);
    expect(stageMessages(output)).toEqual([]);
    expect(existsSync(bin)).toBe(true);
  });

  it.skipIf(posixOnly || process.platform !== 'linux')('stops before choosing <install> when the user name is empty', async () => {
    const home = scratchDir('home-');
    const stage = buildPosixStage1({ manifest: { version: '3.7.0', protocolVersion: 1, published: true, packages: {} }, releasesUrl: 'https://example.invalid/releases', installFolder: shellPath(home) });
    const output = await runSh(`HOME='${shellPath(home)}'\nid() { :; }\n${stage}`);
    expect(stageMessages(output)).toEqual([{ kind: 'step', step: 'checking' }, { kind: 'fail', code: 'unknown', params: { reason: 'noUserName' } }]);
    expect(readdirSync(home)).toEqual([]);
  });

  describe('install_version', () => {
    // a package whose self-test copies its stdin to a file, so a test sees what the protocol channel lost to it
    async function packageFixture(home: string): Promise<{ archive: string; sha: string; size: number }> {
      const pkg = path.join(home, 'pkg');
      mkdirSync(path.join(pkg, 'bin'), { recursive: true });
      writeFileSync(path.join(pkg, 'bin', 'damocles-server'), `#!/bin/sh\ncat > '${shellPath(path.join(home, 'self-test-stdin'))}'\nexit 0\n`, { mode: 0o755 });
      writeFileSync(path.join(pkg, 'server-package.json'), '{}');
      const archive = path.join(home, 'package.tar.gz');
      await runSh(`${tarPrelude}\ncd '${shellPath(pkg)}' && tar -czf '${shellPath(archive)}' bin server-package.json`);
      const bytes = readFileSync(archive);
      return { archive, sha: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    }
    // Git for Windows' GNU tar reads C:/x as a remote host's file
    const tarPrelude = process.platform === 'win32' ? 'tar() { command tar --force-local "$@"; }' : '';
    const installBody = (home: string, fixture: { archive: string; sha: string; size: number }, extra = ''): string => [
      tarPrelude,
      'umask 022',
      `install='${shellPath(path.join(home, 'install'))}'; mkdir -p "$install"`,
      'version_dir="$install/3.7.0-linux-x64"; lock="$install/install.lock"; takeover="$install/install.lock.takeover"',
      `package_file=package.tar.gz; package_sha=${fixture.sha}; package_size=${fixture.size}; package_url=unused`,
      `download() { cp '${shellPath(fixture.archive)}' "$1"; }`,
      extra,
      'install_version; say \'{"kind":"settled"}\'; printf "rest=%s\\n" "$(cat)"',
    ].join('\n');

    it('replaces an incomplete folder of the version, gives the self-test no stdin and releases the lock', async () => {
      const home = scratchDir('home-');
      const fixture = await packageFixture(home);
      const versionDir = path.join(home, 'install', '3.7.0-linux-x64');
      mkdirSync(path.join(versionDir, 'node'), { recursive: true });
      writeFileSync(path.join(versionDir, 'stray'), 'left by a failed removal');
      const output = await sh(installBody(home, fixture), home, 10_000_000, 'PROTOCOL BYTES');
      expect(stageMessages(output)).toEqual([{ kind: 'step', step: 'installing' }, { kind: 'settled' }]);
      expect(readdirSync(versionDir).sort()).toEqual(['bin', 'server-package.json']);
      expect(readdirSync(path.join(home, 'install'))).toEqual(['3.7.0-linux-x64']);
      expect(readFileSync(path.join(home, 'self-test-stdin'), 'utf8')).toBe('');
      expect(output.stdout.toString('utf8')).toContain('rest=PROTOCOL BYTES');
      if (!posixOnly) expect(statSync(versionDir).mode & 0o777).toBe(0o700);
    });

    // stage 1's main from its package line on: the folder is named by the line's server version
    const lineBody = (home: string, fixture: { archive: string; sha: string; size: number }, serverVersion: string, url: string): string => [
      tarPrelude,
      `install='${shellPath(path.join(home, 'install'))}'; mkdir -p "$install"; target=linux-x64`,
      `read_package 'package.tar.gz ${fixture.sha} ${fixture.size} ${serverVersion} ${url}'`,
      'version_dir="$install/$server_version-$target"; lock="$install/install.lock"; takeover="$install/install.lock.takeover"',
      // a download tool that ran leaves its mark; the upload hands over the fixture
      `curl() { : > '${shellPath(path.join(home, 'curl-ran'))}'; return 1; }`,
      `wget() { : > '${shellPath(path.join(home, 'wget-ran'))}'; return 1; }`,
      `upload() { say '{"kind":"upload"}'; cp '${shellPath(fixture.archive)}' "$1"; }`,
      'if ! installed "$version_dir"; then install_version; fi; say \'{"kind":"settled"}\'',
    ].join('\n');

    it('installs another build of the same version beside the plain version\'s folder, and the same build again installs nothing', async () => {
      const home = scratchDir('home-');
      const fixture = await packageFixture(home);
      const install = path.join(home, 'install');
      versionFolder(install, '3.7.0-linux-x64');
      writeFileSync(path.join(install, '3.7.0-linux-x64', 'bin', 'damocles-server'), '#!/bin/sh\n', { mode: 0o755 });
      const build = '3.7.0+0123456789ab';
      expect(stageMessages(await sh(lineBody(home, fixture, build, 'https://example.invalid/v3.7.0/package.tar.gz'), home))).toEqual([{ kind: 'step', step: 'installing' }, { kind: 'upload' }, { kind: 'settled' }]);
      expect(readdirSync(install).filter((name) => !name.startsWith('install.lock')).sort()).toEqual(['3.7.0+0123456789ab-linux-x64', '3.7.0-linux-x64']);
      expect(readdirSync(path.join(install, `${build}-linux-x64`)).sort()).toEqual(['bin', 'server-package.json']);
      expect(stageMessages(await sh(lineBody(home, fixture, build, 'https://example.invalid/v3.7.0/package.tar.gz'), home))).toEqual([{ kind: 'settled' }]);
    });

    it('asks for the upload at once for the URL -, running neither curl nor wget', async () => {
      const home = scratchDir('home-');
      const fixture = await packageFixture(home);
      expect(stageMessages(await sh(lineBody(home, fixture, '3.7.0+0123456789ab', '-'), home))).toEqual([{ kind: 'step', step: 'installing' }, { kind: 'upload' }, { kind: 'settled' }]);
      expect(readdirSync(path.join(home, 'install')).filter((name) => !name.startsWith('install.lock'))).toEqual(['3.7.0+0123456789ab-linux-x64']);
      expect([existsSync(path.join(home, 'curl-ran')), existsSync(path.join(home, 'wget-ran'))]).toEqual([false, false]);
    });

    it('fails with notWritable, releasing the lock, when the staging folder cannot be made', async () => {
      const home = scratchDir('home-');
      const fixture = await packageFixture(home);
      const output = await sh(installBody(home, fixture, 'mktemp() { return 1; }'), home);
      expect(stageMessages(output)).toEqual([{ kind: 'step', step: 'installing' }, { kind: 'fail', code: 'noexec', params: { folder: shellPath(path.join(home, 'install')), reason: 'notWritable' } }]);
      expect(readdirSync(path.join(home, 'install'))).toEqual([]);
    });
  });
});

describe('the noexec check in a Linux container', async () => {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  const linux = docker !== undefined && (await runProcess({ file: docker, args: ['info', '--format', '{{.OSType}}'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 })).stdout.toString('utf8').trim() === 'linux';

  it.skipIf(!linux)('stops with noexec on a folder mounted noexec (needs Docker with Linux containers)', async () => {
    // a home on the noexec mount, as the default <install> lives there
    const script = withPosixDefinitions("HOME=/work; prepare_install /work/.damocles/server ''; say '{\"kind\":\"settled\"}'");
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', '--tmpfs', '/work:rw,noexec,size=512m', ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 180_000 });
    expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'noexec', params: { folder: '/work/.damocles/server' } }]);
  }, 200_000);

  it.skipIf(!linux)('finds a live terminal host running from a version folder, and none once its process ended (needs Docker with Linux containers)', async () => {
    // a sleep copied into the version folder stands in for the terminal host's Node
    const script = withPosixDefinitions([
      'HOME=/root; hosts="$HOME/.damocles/server/run-0123456789abcdef/terminal-hosts"',
      'mkdir -p "$hosts" /opt/install/1.0.0-linux-x64/node/bin /opt/install/2.0.0-linux-x64',
      'cp /bin/busybox /opt/install/1.0.0-linux-x64/node/bin/sleep',
      '/opt/install/1.0.0-linux-x64/node/bin/sleep 300 &',
      'printf \'{"version":"1.0.0","pid":%s,"hostname":"%s"}\' "$!" "$(uname -n)" > "$hosts/$!.json"',
      'runs() { if daemon_runs_from "$(canonical "$1")"; then printf yes; else printf no; fi; }',
      'printf "%s %s " "$(runs /opt/install/1.0.0-linux-x64)" "$(runs /opt/install/2.0.0-linux-x64)"',
      'kill "$!"; wait "$!" 2>/dev/null',
      'printf "%s\\n" "$(runs /opt/install/1.0.0-linux-x64)"',
    ].join('\n'));
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 180_000 });
    expect(output.stdout.toString('utf8').trim()).toBe('yes no no');
  }, 200_000);

  it.skipIf(!linux)('keeps a version folder a live terminal host of this machine runs from though its record went stale, and prunes it once the host ended (needs Docker with Linux containers)', async () => {
    const script = withPosixDefinitions([
      'HOME=/root; hosts="$HOME/.damocles/server/run-0123456789abcdef/terminal-hosts"; install=/opt/install',
      'for version in 1.0.0 2.0.0 3.0.0 4.0.0; do mkdir -p "$install/$version-linux-x64"; : > "$install/$version-linux-x64/server-package.json"; done',
      'mkdir -p "$hosts" "$install/1.0.0-linux-x64/node/bin"',
      'cp /bin/busybox "$install/1.0.0-linux-x64/node/bin/sleep"',
      '"$install/1.0.0-linux-x64/node/bin/sleep" 300 &',
      'host=$!',
      'printf \'{"version":"1.0.0","pid":%s,"hostname":"%s"}\' "$host" "$(uname -n)" > "$hosts/$host.json"',
      // a record a suspend kept from its daily touch, and the versions oldest first
      'touch -t 200001010000 "$hosts/$host.json"',
      'touch -t 202001010000 "$install/1.0.0-linux-x64"; touch -t 202001020000 "$install/2.0.0-linux-x64"; touch -t 202001030000 "$install/3.0.0-linux-x64"',
      'prune "$install" "$install/4.0.0-linux-x64"; echo $(ls "$install")',
      'kill "$host"; wait "$host" 2>/dev/null',
      'prune "$install" "$install/4.0.0-linux-x64"; echo $(ls "$install")',
    ].join('\n'));
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 180_000 });
    expect(output.stdout.toString('utf8').trim().split('\n')).toEqual(['1.0.0-linux-x64 3.0.0-linux-x64 4.0.0-linux-x64', '3.0.0-linux-x64 4.0.0-linux-x64']);
  }, 200_000);
});

describe('the ACL readers in a real sh', { timeout: 120_000 }, () => {
  const findings = async (fn: string, sample: string, extra = ''): Promise<string[]> => {
    const output = await runSh(withPosixDefinitions(`${fn} dev '${extra}' <<'SAMPLE'\n${sample}\nSAMPLE`));
    return output.stdout.toString('utf8').split('\n').filter(Boolean);
  };

  it('reads getfacl\'s named entries through the mask, skipping the user, the default entries and the private group\'s write', async () => {
    const sample = [
      '# file: /home/dev/.damocles',
      '# owner: dev',
      '# group: dev',
      'user::rwx',
      'user:dev:rwx',
      'user:bob:r-x',
      'group::rwx\t\t\t#effective:r-x',
      'group:team:rwx\t\t\t#effective:r-x',
      'mask::r-x',
      'other::---',
      'default:user:bob:rwx',
      'default:mask::rwx',
      '',
      '# file: /home/dev/.damocles/hooks\\040file.json',
      '# owner: dev',
      '# group: dev',
      'user::rw-',
      'group::rw-',
      'group:team:r--',
      'user:bob:rw-',
      'mask::rw-',
      'other::---',
      '',
      '# file: /home/dev/.damocles/notes',
      '# owner: dev',
      '# group: dev',
      'user::rw-',
      'group::rw-',
      'mask::rw-',
      'other::---',
      '',
    ].join('\n');
    expect(await findings('linux_acl_findings', sample, 'dev')).toEqual([
      'R\tuser\t1\tbob\t/home/dev/.damocles',
      // the private group's own write is no other account's; bob's is
      'W\tuser\t1\tbob\t/home/dev/.damocles/hooks file.json',
      'R\tgroup\t0\tdev\t/home/dev/.damocles/notes',
    ]);
    // with the group shared, its write is another account's
    expect(await findings('linux_acl_findings', sample)).toContain('W\tgroup\t0\tdev\t/home/dev/.damocles/notes');
  });

  it('names another account before the private group, and marks an ACL that grants no one else (N), whatever its mask', async () => {
    const sample = [
      '# file: /home/dev/.damocles/a',
      '# owner: dev',
      '# group: dev',
      'user::rw-',
      'group::r--',
      'user:bob:r--',
      'mask::r--',
      'other::---',
      '',
      '# file: /home/dev/.damocles/b',
      '# owner: dev',
      '# group: team',
      'user::rw-',
      'user:dev:rw-',
      'user:bob:---',
      'group::---',
      'mask::rw-',
      'other::---',
      '',
    ].join('\n');
    expect(await findings('linux_acl_findings', sample, 'dev')).toEqual([
      'R\tuser\t1\tbob\t/home/dev/.damocles/a',
      'N\t\t0\t\t/home/dev/.damocles/b',
    ]);
  });

  // getfacl writes a backslash as two and any other odd character as its octal code; awk -v would read a backslash of its own
  it('reads the names getfacl escapes, a backslash before octal digits included, in the user, the groups and the path', async () => {
    const sample = [
      '# file: /home/dev/.damocles/a\\\\b',
      '# owner: CORP\\\\alice',
      '# group: CORP\\\\alice',
      'user::rw-',
      'user:CORP\\\\alice:rw-',
      'group::rw-',
      'group:CORP\\\\domain\\040users:r--',
      'mask::rw-',
      'other::---',
      '',
      '# file: /home/dev/.damocles/a\\\\101\\012b',
      '# group: CORP\\\\alice',
      'user::rw-',
      'user:CORP\\\\alice:rw-',
      'group::---',
      'mask::rw-',
      'other::---',
      '',
    ].join('\n');
    const output = await runSh(withPosixDefinitions(`linux_acl_findings 'CORP\\alice' 'CORP\\alice' <<'SAMPLE'\n${sample}\nSAMPLE`));
    // a line break in a name would end the finding's line, so it reads as DEL
    expect(output.stdout.toString('utf8')).toBe('R\tgroup\t1\tCORP\\domain users\t/home/dev/.damocles/a\\b\nN\t\t0\t\t/home/dev/.damocles/a\\101\x7fb\n');
    const mac = [
      '-rw-------+ 1 CORP\\alice  staff  10 Jan  2 10:11:12 2026 /Users/alice/.damocles/hooks.json',
      ' 0: user:CORP\\alice allow read,write',
    ].join('\n');
    expect((await runSh(withPosixDefinitions(`darwin_acl_findings 'CORP\\alice' <<'SAMPLE'\n${mac}\nSAMPLE`))).stdout.toString('utf8')).toBe('');
  });

  // ls -le without -n, as classify_damocles_home reads it: -n would print each entry's subject as a UUID
  it('reads macOS ls -le allow entries by name, everyone as every account, skipping deny entries and the user', async () => {
    const sample = [
      'drwx------+ 4 dev  staff  128 Jan  2 10:11:12 2026 /Users/dev/.damocles',
      ' 0: group:everyone deny delete',
      ' 1: user:bob allow list,search',
      '-rw-------+ 1 dev  CORP\\Domain Users  10 Jan  2 10:11:12 2026 /Users/dev/.damocles/hooks file.json',
      ' 0: user:dev allow read,write',
      ' 1: user:bob inherited allow read,append',
      'drwx------+ 2 dev  staff  64 Jan  2 10:11:12 2026 /Users/dev/.damocles/server',
      ' 0: group:everyone allow add_file',
      '-rw-------+ 1 dev  staff  64 Jan  2 10:11:12 2026 /Users/dev/.damocles/token 10:11:12 2026 x',
      ' 0: group:CORP\\Domain Users allow read',
      '-rw-------  1 dev  staff  64 Jan  2 10:11:12 2026 /Users/dev/.damocles/settings.json',
      // an account that is gone, whose name nothing knows
      '-rw-------+ 1 dev  staff  64 Jan  2 10:11:12 2026 /Users/dev/.damocles/old.json',
      ' 0: 0C2E6F9A-1B7D-4E55-9A6B-3D1F2C4B5A69 inherited allow read',
    ].join('\n');
    expect(await findings('darwin_acl_findings', sample)).toEqual([
      'R\tuser\t1\tbob\t/Users/dev/.damocles',
      'W\tuser\t1\tbob\t/Users/dev/.damocles/hooks file.json',
      'W\teveryone\t1\t\t/Users/dev/.damocles/server',
      'R\tgroup\t1\tCORP\\Domain Users\t/Users/dev/.damocles/token 10:11:12 2026 x',
      'R\tuser\t1\t0C2E6F9A-1B7D-4E55-9A6B-3D1F2C4B5A69\t/Users/dev/.damocles/old.json',
    ]);
  });
});

// Accounts, groups and ACLs need root, which a unit test never takes on the machine running it: the cases run in the pinned
// Alpine with acl (setfacl, getfacl), as dev beside the accounts bob and team. Each case is a home of its own.
describe('the private ~/.damocles in a Linux container', async () => {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  const linux = docker !== undefined && (await runProcess({ file: docker, args: ['info', '--format', '{{.OSType}}'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 })).stdout.toString('utf8').trim() === 'linux';
  const prepare = 'prepare_install "$HOME/.damocles/server" \'\'; say \'{"kind":"settled"}\'';
  // each file's mode and ACL entries on one line
  const acls = (...files: string[]): string => `for f in ${files.join(' ')}; do printf '%s %s\\n' "$(($(stat -c %a "$f") % 1000))" "$(/usr/bin/getfacl -cp "$f" 2>/dev/null | cut -f 1 | tr '\\n' ' ' | sed 's/ *$//')"; done`;
  const unlisted = 'mkdir -m 700 .damocles/server; mkdir .damocles/shut && : > .damocles/shut/hooks.json && chmod 666 .damocles/shut/hooks.json';
  // root's setup, then dev's body; both run in the case's home
  const cases: Record<string, { readonly root?: string; readonly dev: string }> = {
    defaultAcl: {
      root: 'setfacl -m u:bob:rwx,d:u:bob:rwx .',
      dev: `${prepare}; umask 022; : > .damocles/server/later; ${acls('.damocles', '.damocles/server', '.damocles/server/later')}`,
    },
    defaultAclWithoutSetfacl: {
      root: 'setfacl -m u:bob:rwx,d:u:bob:rwx .',
      dev: `PATH=/opt/nofacl; ${prepare}; ${acls('.damocles')}`,
    },
    // as setfacl answers on a file system that keeps no ACLs
    defaultAclRefused: {
      root: 'setfacl -m u:bob:rwx,d:u:bob:rwx .',
      dev: `setfacl() { echo 'Operation not supported' >&2; return 1; }; ${prepare}; ${acls('.damocles')}`,
    },
    readable: { dev: `umask 022; mkdir -m 755 .damocles; mkdir -m 700 .damocles/server .damocles/ssh; : > .damocles/ssh/id_ed25519; : > .damocles/ssh/id_ed25519.pub; : > .damocles/ssh/id_ed25519-0123; ${prepare}` },
    namedUser: { dev: `mkdir -m 700 .damocles .damocles/server; (umask 077; : > .damocles/hooks.json); setfacl -m u:bob:r-x .damocles; setfacl -m u:bob:rw- .damocles/hooks.json; ${prepare}` },
    privateGroup: { dev: `mkdir -m 770 .damocles; mkdir -m 700 .damocles/server; ${prepare}` },
    sharedGroup: { dev: `mkdir -m 770 .damocles; chgrp team .damocles; mkdir -m 700 .damocles/server; ${prepare}` },
    otherOwner: {
      root: 'mkdir -p .damocles/server; : > .damocles/hooks.json; chown -R dev:dev .damocles; chown bob .damocles/hooks.json; chmod 750 .damocles; chmod 700 .damocles/server',
      dev: prepare,
    },
    runFolder: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; mkdir -m 750 .damocles/server/run-0123456789abcdef; chgrp team .damocles/server/run-0123456789abcdef; ${prepare}` },
    // only the user's private group reaches the run folder, which is no other account
    privateRunFolder: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; mkdir -m 750 .damocles/server/run-0123456789abcdef; ${prepare}` },
    marker: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; : > .damocles/server/repair-pending; ${prepare}` },
    // the marker alone, beside an ACL granting only the user, which no rule finds: the evidence is the marker
    markerAlone: { dev: `mkdir -m 700 .damocles .damocles/server; (umask 077; : > .damocles/server/repair-pending); setfacl -m u:dev:rwx .damocles; ${prepare}` },
    // a link at the server folder leads where none of these rules reach
    serverLink: { dev: `mkdir -m 750 .damocles; mkdir -m 755 elsewhere; ln -s ../elsewhere .damocles/server; ${prepare}` },
    // the mask allows write, but only the user's own entry holds it
    maskOnly: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; (umask 077; : > .damocles/hooks.json); chgrp team .damocles/hooks.json; setfacl -m u:dev:rw-,g::---,u:bob:--- .damocles/hooks.json; ${prepare}` },
    // without getfacl, GNU ls's + shows the ACL whose mask the private group's write bits are
    aclWithoutGetfacl: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; (umask 007; : > .damocles/hooks.json); setfacl -m u:bob:rw- .damocles/hooks.json; PATH=/opt/nofacl; ${prepare}` },
    privateGroupWithoutGetfacl: { dev: `mkdir -m 770 .damocles; mkdir -m 700 .damocles/server; (umask 007; : > .damocles/hooks.json); PATH=/opt/nofacl; ${prepare}` },
    // BusyBox' ls and no getfacl: no tool shows the ACL, whose mask the group's bits may be
    aclWithoutAnyReader: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; (umask 007; : > .damocles/hooks.json); setfacl -m u:bob:rw- .damocles/hooks.json; PATH=/opt/noaclreader; ${prepare}` },
    privateWithoutAnyReader: { dev: `umask 077; mkdir .damocles .damocles/server; : > .damocles/hooks.json; PATH=/opt/noaclreader; ${prepare}` },
    readableWithoutAnyReader: { dev: `umask 022; mkdir .damocles; mkdir -m 700 .damocles/server; : > .damocles/hooks.json; PATH=/opt/noaclreader; ${prepare}` },
    // a folder this user cannot list, holding a file any account may change, by who may enter it
    unlistedOpen: { dev: `mkdir -m 755 .damocles; ${unlisted} && chmod 311 .damocles/shut; ${prepare}` },
    unlistedNoSearch: { dev: `mkdir -m 755 .damocles; ${unlisted} && chmod 411 .damocles/shut; ${prepare}` },
    unlistedGroup: { dev: `mkdir -m 755 .damocles; ${unlisted} && chgrp team .damocles/shut && chmod 310 .damocles/shut; ${prepare}` },
    unlistedAcl: { dev: `mkdir -m 755 .damocles; ${unlisted} && chmod 300 .damocles/shut && setfacl -m u:bob:--x .damocles/shut; ${prepare}` },
    unlistedClosed: { dev: `mkdir -m 755 .damocles; ${unlisted} && chmod 300 .damocles/shut; ${prepare}` },
    // install folders on a machine without find: open to all, the user's own, another account's, and one that is not there
    othersWithoutFind: {
      root: 'mkdir -m 777 open && mkdir -m 775 team && mkdir -m 755 own bobs && mkdir -m 755 roots && chown dev:dev open team own && chown bob bobs',
      dev: 'PATH=/opt/nofind; for f in open team own bobs roots gone; do if others_may_write "$HOME/$f"; then echo "$f others"; else echo "$f own"; fi; done',
    },
    // a quarantine is skipped only directly in ~/.damocles
    nestedQuarantine: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server .damocles/.damocles-quarantine-1 .damocles/projects; mkdir -m 777 .damocles/.damocles-quarantine-1/x .damocles/projects/.damocles-quarantine-2; ${prepare}` },
    // the link's target and the file grant only the private group, or an account through an ACL, which no rule on modes finds
    serverLinkPrivateGroup: { dev: `mkdir -m 700 .damocles; mkdir -m 770 elsewhere; ln -s ../elsewhere .damocles/server; ${prepare}` },
    serverLinkAcl: { dev: `mkdir -m 750 .damocles; mkdir -m 700 elsewhere; setfacl -m u:bob:r-x elsewhere; ln -s ../elsewhere .damocles/server; ${prepare}` },
    serverFile: { dev: `mkdir -m 700 .damocles; (umask 077; : > .damocles/server); ${prepare}` },
    // no temporary file can be made
    noMktemp: { dev: `mktemp() { return 1; }; mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; (umask 007; : > .damocles/hooks.json); setfacl -m u:bob:rw- .damocles/hooks.json; ${prepare}` },
    oddNames: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; (umask 077; : > '.damocles/a\\b'); setfacl -m 'u:CORP\\alice:rw-' '.damocles/a\\b'; ${prepare}` },
    // a new folder, then the same one again
    noFind: { dev: `PATH=/opt/nofind; ${prepare}; ${prepare}` },
    // another connect of this user's makes the folder first, or makes its server folder in it
    madeMeanwhile: { dev: `mkdir() { command mkdir "$@"; return 1; }; ${prepare}` },
    filledMeanwhile: { dev: `mkdir() { command mkdir "$@" && command mkdir -m 700 "$HOME/.damocles/server"; }; ${prepare}` },
    cannotMake: { dev: `mkdir() { return 1; }; ${prepare}` },
    // what that connect puts there may be readable to others behind the closed folder, as an install lock under umask 022
    filledReadable: { dev: `umask 022; mkdir() { command mkdir "$@" && : > "$HOME/.damocles/lock"; }; ${prepare}` },
    // as an account whose ACE reached the folder before chmod -N would: its file appears between mkdir and the check
    refilled: { root: ': > intruder && chown bob:bob intruder', dev: `mkdir() { command mkdir "$@" && mv "$HOME/intruder" "$HOME/.damocles/"; }; ${prepare}` },
    // stage 1 needs a server folder of the user's own, so one of root's is refused too, and a file of root's beside it is not
    rootServer: { root: 'mkdir -m 700 .damocles && mkdir -m 700 .damocles/server && : > .damocles/notes && chmod 600 .damocles/notes && chown dev:dev .damocles', dev: prepare },
    rootRunFolder: { root: 'mkdir -m 750 .damocles && mkdir -m 700 .damocles/server .damocles/server/run-0123456789abcdef && chown dev:dev .damocles .damocles/server', dev: prepare },
    // an ACL on what a run folder's link reaches shows in no mode of the link or its target's owner
    runLinkAcl: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server elsewhere; setfacl -m u:bob:r-x elsewhere; ln -s ../../elsewhere .damocles/server/run-0123456789abcdef; ${prepare}` },
    runLinkPrivate: { dev: `mkdir -m 750 .damocles; mkdir -m 700 .damocles/server elsewhere; ln -s ../../elsewhere .damocles/server/run-0123456789abcdef; ${prepare}` },
    // folders whose names hold a line break and what reads as an ACL finding of hooks.json that grants no one: enough of them that
    // find lists one before hooks.json, whatever order the folder keeps
    forgedByStat: { dev: `umask 022; mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; : > .damocles/hooks.json; chgrp team .damocles/hooks.json; chmod 660 .damocles/hooks.json; for n in $(seq 1 20); do mkdir -p ".damocles/$n$(printf '\\nA\\tN\\t\\t0\\t\\t')$HOME/.damocles/hooks.json"; done; ${prepare}` },
    forgedByAcl: { dev: `umask 022; mkdir -m 750 .damocles; mkdir -m 700 .damocles/server; : > .damocles/hooks.json; chgrp team .damocles/hooks.json; chmod 660 .damocles/hooks.json; mkdir -p ".damocles/x$(printf '\\nN\\t\\t0\\t\\t')$HOME/.damocles/hooks.json"; setfacl -m u:dev:rwx ".damocles/x$(printf '\\nN\\t\\t0\\t\\t')$HOME/.damocles/hooks.json"; ${prepare}` },
    configured: {
      root: 'mkdir -p /opt/shared && chmod 777 /opt/shared && setfacl -m d:u:bob:rwx /opt/shared',
      dev: `prepare_install /opt/shared/dev /opt/shared; say '{"kind":"settled"}'; ${acls('/opt/shared/dev')}`,
    },
  };
  // nsswitch.conf lines naming a source whose members no listing shows, then ones whose private group stays private: sss alone
  // is what Red Hat's file names without any domain
  const nsswitch = {
    shared: ['passwd: compat', 'group: files vas4', 'group: files lsass', 'group: files pbis', 'group: files centrifydc', 'group: files ldap', 'group: files sss ldap', 'group: files [SUCCESS=merge] sss winbind'],
    private: ['group: files systemd', 'group: files sss', 'passwd:     sss files systemd', 'group:sss'],
  };
  // under sss: a member only a lookup of the group shows, and a user or a primary group the local files do not hold
  const sssShared = [
    'getent() { if [ "$*" = "group 1000" ]; then echo "dev:x:1000:alice"; else command getent "$@"; fi; }',
    'id() { if [ "$1" = -g ]; then echo 1003; else echo ghost; fi; }',
    'id() { if [ "$1" = -g ]; then echo 1004; else echo far; fi; }',
    // a domain's group of the same gid, which the files' one hides from a plain lookup
    'getent() { if [ "$*" = "-s sss group 1000" ]; then echo "domain users:x:1000:"; else command getent "$@"; fi; }',
  ];
  // sssd's files domain serves the user's own local group again
  const sssPrivate = ['getent() { if [ "$*" = "-s sss group 1000" ]; then echo "dev:x:1000:"; else command getent "$@"; fi; }'];
  let results: Record<string, { readonly messages: unknown[]; readonly lines: string[] }> = {};

  beforeAll(async () => {
    if (!linux) return;
    const devScript = withPosixDefinitions([df(10_000_000), ...Object.entries(cases).map(([name, { dev }]) => `printf '== %s\\n' ${name}\n(HOME=/home/dev/${name}; cd "$HOME" && ${dev})`)].join('\n'));
    const script = [
      // coreutils: GNU ls, whose mode shows an ACL with +
      'apk add --no-cache acl coreutils >/dev/null 2>&1 || exit 90',
      'adduser -D dev && adduser -D bob && addgroup team && addgroup dev team && addgroup bob team',
      "echo 'CORP\\alice:x:2001:2001::/home:/bin/sh' >> /etc/passwd",
      // every tool but getfacl and setfacl, or but find, GNU's before BusyBox's
      'mkdir /opt/nofacl && for f in /usr/bin/* /bin/*; do case ${f##*/} in getfacl|setfacl) ;; *) ln -sf "$f" /opt/nofacl/ ;; esac; done',
      'mkdir /opt/nofind && for f in /usr/bin/* /bin/*; do case ${f##*/} in find) ;; *) ln -sf "$f" /opt/nofind/ ;; esac; done',
      'cp -a /opt/nofacl /opt/noaclreader && ln -sf /bin/busybox /opt/noaclreader/ls',
      ...Object.entries(cases).map(([name, { root }]) => `mkdir /home/dev/${name} && cd /home/dev/${name} && ${root ?? ':'} && chown dev:dev /home/dev/${name}`),
      "cat > /tmp/dev.sh <<'DEV_SCRIPT'",
      devScript,
      'DEV_SCRIPT',
      'su dev -s /bin/sh -c "sh /tmp/dev.sh"',
      "cat > /tmp/nss.sh <<'NSS_SCRIPT'",
      withPosixDefinitions('printf "%s\\n" "nss $(private_gid)"'),
      'NSS_SCRIPT',
      'printf "== nsswitch\\n"',
      ...[...nsswitch.shared, ...nsswitch.private].map((line) => `printf '%s\\n' '${line}' > /etc/nsswitch.conf && su dev -s /bin/sh -c "sh /tmp/nss.sh"`),
      // ghost's group is in /etc/group and ghost only in sss; far the other way round
      "addgroup -g 1003 ghost && echo 'far:x:1005:1004::/home:/bin/sh' >> /etc/passwd",
      "echo 'group: files sss' > /etc/nsswitch.conf",
      ...[...sssShared, ...sssPrivate].flatMap((body, index) => [`cat > /tmp/sss-${index}.sh <<'SSS_SCRIPT'`, withPosixDefinitions(`${body}\nprintf "%s\\n" "sss $(private_gid)"`), 'SSS_SCRIPT', `su dev -s /bin/sh -c "sh /tmp/sss-${index}.sh"`]),
    ].join('\n');
    const output = await runProcess({ file: docker!, args: ['run', '--rm', '-i', ALPINE, 'sh', '-s'], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { input: script, timeoutMs: 300_000 });
    expect(output.exit?.code, output.stderr.toString('utf8')).toBe(0);
    for (const part of output.stdout.toString('utf8').split(/^== /m).slice(1)) {
      const [name, ...rest] = part.split('\n');
      results = { ...results, [name!]: { messages: stageMessages({ ...output, stdout: Buffer.from(rest.join('\n')) }), lines: rest.filter((line) => line !== '' && !line.startsWith('@@DAMOCLES')) } };
    }
  }, 320_000);

  const notPrivate = (name: string, evidence: { exposure: string; entry: string; access: string; whoKind: string; whoName?: string; acl?: number; sshKeys?: number }) => ({
    kind: 'fail', code: 'folderNotPrivate',
    params: { folder: `/home/dev/${name}/.damocles`, whoName: '', acl: 0, sshKeys: 0, ...evidence, entry: `/home/dev/${name}/.damocles${evidence.entry}` },
  });
  const skip = !linux ? 'needs Docker with Linux containers' : false;

  it.skipIf(skip)('makes ~/.damocles and ~/.damocles/server without the home\'s default ACL, so a later file inherits none of it (needs Docker with Linux containers)', () => {
    expect(results['defaultAcl']).toEqual({ messages: [{ kind: 'settled' }], lines: ['700 user::rwx group::--- other::---', '700 user::rwx group::--- other::---', '644 user::rw- group::r-- other::r--'] });
  });

  it.skipIf(skip)('makes a 0700 ~/.damocles whose mask denies the ACL\'s users where setfacl is missing or refuses (needs Docker with Linux containers)', () => {
    for (const name of ['defaultAclWithoutSetfacl', 'defaultAclRefused']) {
      expect(results[name]!.messages, name).toEqual([{ kind: 'settled' }]);
      expect(results[name]!.lines, name).toEqual([expect.stringMatching(/^700 .*user:bob:rwx .*mask::--- /)]);
    }
  });

  it.skipIf(skip)('makes a configured folder\'s <folder>/<user> without the folder\'s default ACL (needs Docker with Linux containers)', () => {
    expect(results['configured']).toEqual({ messages: [{ kind: 'settled' }], lines: ['700 user::rwx group::--- other::---'] });
  });

  it.skipIf(skip)('classifies 0755 as read, naming every account and counting Damocles\' private keys (needs Docker with Linux containers)', () => {
    expect(results['readable']!.messages).toEqual([notPrivate('readable', { exposure: 'read', entry: '', access: 'read', whoKind: 'everyone', sshKeys: 2 })]);
  });

  it.skipIf(skip)('classifies an ACL named user with write as write, naming the entry and the user (needs Docker with Linux containers)', () => {
    expect(results['namedUser']!.messages).toEqual([notPrivate('namedUser', { exposure: 'write', entry: '/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 })]);
  });

  it.skipIf(skip)('classifies a private group\'s write as read, and a shared group\'s as write (needs Docker with Linux containers)', () => {
    expect(results['privateGroup']!.messages).toEqual([notPrivate('privateGroup', { exposure: 'read', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
    expect(results['sharedGroup']!.messages).toEqual([notPrivate('sharedGroup', { exposure: 'write', entry: '', access: 'change', whoKind: 'group', whoName: 'team' })]);
  });

  it.skipIf(skip)('classifies an entry another account owns as write (needs Docker with Linux containers)', () => {
    expect(results['otherOwner']!.messages).toEqual([notPrivate('otherOwner', { exposure: 'write', entry: '/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob' })]);
  });

  it.skipIf(skip)('classifies a run folder another account can read, and a repair marker, as write (needs Docker with Linux containers)', () => {
    expect(results['runFolder']!.messages).toEqual([notPrivate('runFolder', { exposure: 'write', entry: '/server/run-0123456789abcdef', access: 'read', whoKind: 'group', whoName: 'team' })]);
    expect(results['privateRunFolder']!.messages).toEqual([notPrivate('privateRunFolder', { exposure: 'read', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
    expect(results['marker']!.messages).toEqual([notPrivate('marker', { exposure: 'write', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
  });

  it.skipIf(skip)('gives the marker as the evidence when no entry is found (needs Docker with Linux containers)', () => {
    expect(results['markerAlone']!.messages).toEqual([notPrivate('markerAlone', { exposure: 'write', entry: '/server/repair-pending', access: 'change', whoKind: 'user', whoName: 'dev' })]);
  });

  it.skipIf(skip)('classifies a link at the server folder as write, with what it reaches as the evidence (needs Docker with Linux containers)', () => {
    expect(results['serverLink']!.messages).toEqual([notPrivate('serverLink', { exposure: 'write', entry: '/server', access: 'read', whoKind: 'everyone' })]);
  });

  it.skipIf(skip)('judges an ACL by what its entries grant through the mask, not by the mask alone (needs Docker with Linux containers)', () => {
    expect(results['maskOnly']!.messages).toEqual([notPrivate('maskOnly', { exposure: 'read', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
  });

  it.skipIf(skip)('without getfacl, takes a private group\'s write bits on an entry with an ACL as an unnamed account\'s write, and without an ACL as the group\'s (needs Docker with Linux containers)', () => {
    expect(results['aclWithoutGetfacl']!.messages).toEqual([notPrivate('aclWithoutGetfacl', { exposure: 'write', entry: '/hooks.json', access: 'change', whoKind: 'group', whoName: 'dev', acl: 1 })]);
    expect(results['privateGroupWithoutGetfacl']!.messages).toEqual([notPrivate('privateGroupWithoutGetfacl', { exposure: 'read', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
  });

  it.skipIf(skip)('where no tool shows an ACL, takes the write bits of the user\'s group as another account\'s, and a folder without group bits as private (needs Docker with Linux containers)', () => {
    expect(results['aclWithoutAnyReader']!.messages).toEqual([notPrivate('aclWithoutAnyReader', { exposure: 'write', entry: '/hooks.json', access: 'change', whoKind: 'group', whoName: 'dev' })]);
    expect(results['privateWithoutAnyReader']!.messages).toEqual([{ kind: 'settled' }]);
    expect(results['readableWithoutAnyReader']!.messages).toEqual([notPrivate('readableWithoutAnyReader', { exposure: 'read', entry: '', access: 'read', whoKind: 'everyone' })]);
  });

  it.skipIf(skip)('classifies a folder this user cannot list as write once another account may enter it (needs Docker with Linux containers)', () => {
    for (const name of ['unlistedOpen', 'unlistedNoSearch']) expect(results[name]!.messages, name).toEqual([notPrivate(name, { exposure: 'write', entry: '/shut', access: 'change', whoKind: 'everyone' })]);
    expect(results['unlistedGroup']!.messages).toEqual([notPrivate('unlistedGroup', { exposure: 'write', entry: '/shut', access: 'change', whoKind: 'group', whoName: 'team' })]);
    expect(results['unlistedAcl']!.messages).toEqual([notPrivate('unlistedAcl', { exposure: 'write', entry: '/shut', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 })]);
    expect(results['unlistedClosed']!.messages).toEqual([notPrivate('unlistedClosed', { exposure: 'read', entry: '', access: 'read', whoKind: 'everyone' })]);
  });

  it.skipIf(skip)('judges who may change an install folder on a machine without find, and takes one it cannot read as anyone\'s (needs Docker with Linux containers)', () => {
    expect(results['othersWithoutFind']!.lines).toEqual(['open others', 'team others', 'own own', 'bobs others', 'roots own', 'gone others']);
  });

  it.skipIf(skip)('skips only the quarantines directly in ~/.damocles (needs Docker with Linux containers)', () => {
    expect(results['nestedQuarantine']!.messages).toEqual([notPrivate('nestedQuarantine', { exposure: 'write', entry: '/projects/.damocles-quarantine-2', access: 'change', whoKind: 'everyone' })]);
  });

  it.skipIf(skip)('counts the user\'s group as shared when nsswitch.conf names a network source, but sss while the local files hold the user and the group (needs Docker with Linux containers)', () => {
    expect(results['nsswitch']!.lines).toEqual([...nsswitch.shared.map(() => 'nss '), ...nsswitch.private.map(() => 'nss 1000'), ...sssShared.map(() => 'sss '), ...sssPrivate.map(() => 'sss 1000')]);
  });

  it.skipIf(skip)('classifies a server folder that is a link or a plain file and is not private as write, whatever its modes show (needs Docker with Linux containers)', () => {
    for (const name of ['serverLinkPrivateGroup', 'serverLinkAcl', 'serverFile']) {
      expect(results[name]!.messages, name).toEqual([notPrivate(name, { exposure: 'write', entry: '/server', access: 'read', whoKind: 'group', whoName: 'dev' })]);
    }
  });

  it.skipIf(skip)('reads the ACLs with no temporary file, and an account and an entry whose names hold a backslash as they are (needs Docker with Linux containers)', () => {
    expect(results['noMktemp']!.messages).toEqual([notPrivate('noMktemp', { exposure: 'write', entry: '/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 })]);
    expect(results['oddNames']!.messages).toEqual([notPrivate('oddNames', { exposure: 'write', entry: '/a\\b', access: 'change', whoKind: 'user', whoName: 'CORP\\alice', acl: 1 })]);
  });

  it.skipIf(skip)('makes a new folder and takes a private one on a machine without find (needs Docker with Linux containers)', () => {
    expect(results['noFind']!.messages).toEqual([{ kind: 'settled' }, { kind: 'settled' }]);
  });

  it.skipIf(skip)('goes on with a folder another connect of the user\'s made or filled meanwhile, and says a home that cannot hold one is not writable (needs Docker with Linux containers)', () => {
    for (const name of ['madeMeanwhile', 'filledMeanwhile', 'filledReadable']) expect(results[name]!.messages, name).toEqual([{ kind: 'settled' }]);
    expect(results['cannotMake']!.messages).toEqual([{ kind: 'fail', code: 'noexec', params: { folder: '/home/dev/cannotMake/.damocles', reason: 'homeNotWritable' } }]);
  });

  it.skipIf(skip)('refuses a new ~/.damocles that holds an entry of another account right after it was made, as write (needs Docker with Linux containers)', () => {
    expect(results['refilled']!.messages).toEqual([notPrivate('refilled', { exposure: 'write', entry: '/intruder', access: 'change', whoKind: 'user', whoName: 'bob' })]);
  });

  it.skipIf(skip)('classifies a server folder of root\'s as write, and an entry of root\'s anywhere else as no other account\'s (needs Docker with Linux containers)', () => {
    expect(results['rootServer']!.messages).toEqual([notPrivate('rootServer', { exposure: 'write', entry: '/server', access: 'change', whoKind: 'user', whoName: 'root' })]);
    expect(results['rootRunFolder']!.messages).toEqual([notPrivate('rootRunFolder', { exposure: 'read', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
  });

  it.skipIf(skip)('classifies a run folder that is a link to a folder with an ACL as write, and one to a private folder as nothing (needs Docker with Linux containers)', () => {
    expect(results['runLinkAcl']!.messages).toEqual([notPrivate('runLinkAcl', { exposure: 'write', entry: '/server/run-0123456789abcdef', access: 'read', whoKind: 'group', whoName: 'dev' })]);
    expect(results['runLinkPrivate']!.messages).toEqual([notPrivate('runLinkPrivate', { exposure: 'read', entry: '', access: 'read', whoKind: 'group', whoName: 'dev' })]);
  });

  it.skipIf(skip)('takes no ACL finding from the name of an entry with a line break, so what another account can change still shows (needs Docker with Linux containers)', () => {
    for (const name of ['forgedByStat', 'forgedByAcl']) expect(results[name]!.messages, name).toEqual([notPrivate(name, { exposure: 'write', entry: '/hooks.json', access: 'change', whoKind: 'group', whoName: 'team' })]);
  });
});

describe.runIf(process.platform === 'darwin')('the private ~/.damocles on macOS', { timeout: 120_000 }, () => {
  const sh = async (body: string, home: string) => runSh(withPosixDefinitions(`HOME='${home}'\n${df(10_000_000)}\n${body}`));
  const prepare = 'prepare_install "$HOME/.damocles/server" \'\'; say \'{"kind":"settled"}\'';

  it('drops the entries a parent hands down, so a new ~/.damocles holds no allow entry', async () => {
    const home = scratchDir('home-');
    const output = await sh(`/bin/chmod +a 'group:everyone allow list,add_file,search,add_subdirectory,file_inherit,directory_inherit' "$HOME"; ${prepare}; /bin/ls -led "$HOME/.damocles" "$HOME/.damocles/server"`, home);
    expect(stageMessages(output)).toEqual([{ kind: 'settled' }]);
    expect(output.stdout.toString('utf8')).not.toMatch(/^ *\d+: .* allow /m);
  });

  it('refuses an allow entry on ~/.damocles as read, and one granting write inside as write', async () => {
    const home = scratchDir('home-');
    const data = path.join(home, '.damocles');
    const read = await sh(`${prepare}; /bin/chmod +a 'user:nobody allow list,search' "$HOME/.damocles"; ${prepare}`, home);
    expect(stageMessages(read)).toEqual([{ kind: 'settled' }, { kind: 'fail', code: 'folderNotPrivate', params: { folder: data, exposure: 'read', entry: data, access: 'read', whoKind: 'user', whoName: 'nobody', acl: 1, sshKeys: 0 } }]);
    const write = await sh(`(umask 077; : > "$HOME/.damocles/hooks.json"); /bin/chmod +a 'user:nobody allow write' "$HOME/.damocles/hooks.json"; ${prepare}`, home);
    expect(stageMessages(write)).toEqual([{ kind: 'fail', code: 'folderNotPrivate', params: { folder: data, exposure: 'write', entry: path.join(data, 'hooks.json'), access: 'change', whoKind: 'user', whoName: 'nobody', acl: 1, sshKeys: 0 } }]);
  });

  // mode bits show nothing of the entry on what the link reaches
  it('refuses a server folder that is a link to a folder with an allow entry as write', async () => {
    const home = scratchDir('home-');
    const data = path.join(home, '.damocles');
    const output = await sh(`mkdir -m 700 "$HOME/.damocles" "$HOME/elsewhere"; /bin/chmod +a 'user:nobody allow list,search' "$HOME/elsewhere"; ln -s ../elsewhere "$HOME/.damocles/server"; ${prepare}`, home);
    expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'folderNotPrivate', params: { folder: data, exposure: 'write', entry: path.join(data, 'server'), access: 'read', whoKind: 'group', whoName: expect.any(String), acl: 0, sshKeys: 0 } }]);
  });

  // GNU coreutils know no macOS ACL, no chmod -N and no stat -f format
  it('makes and checks the folders with the system\'s own tools though others come first on PATH, and refuses what those cannot read', async () => {
    const home = scratchDir('home-');
    const data = path.join(home, '.damocles');
    const gnu = scratchDir('gnubin-');
    for (const name of ['ls', 'chmod', 'stat']) writeFileSync(path.join(gnu, name), '#!/bin/sh\necho "$0: invalid option" >&2\nexit 2\n', { mode: 0o755 });
    const connect = (): ReturnType<typeof runSh> => sh(`PATH='${gnu}':$PATH\n${untilProbe(':')}`, home);
    expect(stageMessages(await connect())).toEqual([{ kind: 'step', step: 'checking' }, { kind: 'probe', target: expect.stringMatching(/^darwin-/), install: path.join(data, 'server') }]);
    expect(statSync(data).mode & 0o777).toBe(0o700);
    await sh(`/bin/chmod +a 'user:nobody allow list,search' "$HOME/.damocles"`, home);
    expect(stageMessages(await connect()).at(-1)).toMatchObject({ code: 'folderNotPrivate', params: { entry: data, whoName: 'nobody', acl: 1 } });
    // a check no tool answers never passes
    const unread = await sh(`mkdir -m 700 "$HOME/plain"; PATH='${gnu}':$PATH; if folder_private "$HOME/plain"; then echo private; fi; if others_may_write "$HOME/plain"; then echo writable; fi`, home);
    expect(unread.stdout.toString('utf8')).toBe('writable\n');
  });

  it('refuses a configured <install> whose allow entry grants write', async () => {
    const home = scratchDir('home-');
    const install = path.join(home, 'tools', 'dev');
    mkdirSync(install, { recursive: true, mode: 0o700 });
    const output = await sh(`/bin/chmod +a 'user:nobody allow add_file' '${install}'; prepare_install '${install}' '${path.dirname(install)}'`, home);
    expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'installFolderUnsafe', params: { folder: install } }]);
  });
});

describe('the install folder in a real PowerShell', { timeout: 120_000 }, async () => {
  const shell = await powerShell();
  const ps = async (body: string, home: string, input?: string, edition = shell!) => runPowerShell(edition, withWindowsDefinitions(`$env:USERPROFILE = '${home}'\n${body}`), input);
  // drive letters, icacls and GetFinalPathNameByHandle, which pwsh off Windows lacks
  const windowsOnly = shell === undefined || process.platform !== 'win32';
  // a host's default shell may be either
  const editions = windowsOnly ? [] : [shell, await findPwsh()].filter((each) => each !== undefined);

  it.skipIf(windowsOnly)('is <folder>\\<user> with ~ as the home, and ~\\.damocles\\server without a setting', async () => {
    const home = scratchDir('home-');
    const { stdout } = await ps("[Console]::Out.Write((@((Get-DamoclesInstallDir '~\\tools' 'dev'), (Get-DamoclesInstallDir 'D:\\it''s $x' 'dev'), (Get-DamoclesInstallDir '' 'dev')) -join '|'))", home);
    expect(stdout.toString('utf8').split('|')).toEqual([path.join(home, 'tools', 'dev'), "D:\\it's $x\\dev", path.join(home, '.damocles', 'server')]);
  });

  it.skipIf(windowsOnly)('is named on a drive that is not there too, where it cannot be made', async () => {
    const drive = absentDrive();
    const output = await ps(`[Console]::Out.WriteLine((Get-DamoclesInstallDir '${drive.replace('\\', '/')}tools/x/' 'dev'))\nInitialize-DamoclesInstall (Get-DamoclesInstallDir '${drive}' 'dev') $true`, scratchDir('home-'));
    expect(output.stdout.toString('utf8').split(/\r?\n/)[0], output.stderr.toString('utf8')).toBe(`${drive}tools\\x\\dev`);
    expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'noexec', params: { folder: `${drive}dev`, reason: 'notWritable' } }]);
  });

  it.skipIf(windowsOnly)('stops with lowSpace naming the folder', async () => {
    const home = scratchDir('home-');
    const messages = stageMessages(await ps(`$NEEDED_MB = 999999999; Initialize-DamoclesInstall '${path.join(home, 'install')}' $true`, home));
    expect(messages[0]).toMatchObject({ kind: 'fail', code: 'lowSpace', params: { folder: path.join(home, 'install'), neededMb: 999999999 } });
  });

  // What is made under a home that hands nothing down holds the creating token's default DACL as explicit entries (SYSTEM,
  // and Administrators under an elevated token), which /inheritance:r keeps.
  it.skipIf(windowsOnly)('creates a missing <install> granting only the user and SYSTEM, inheriting nothing', async () => {
    for (const handsDown of [true, false]) {
      const home = scratchDir('home-');
      const install = path.join(home, 'tools', 'dev');
      const script = [
        ...(handsDown ? [] : [`[void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\icacls.exe') @('${home}', '/inheritance:r', '/grant:r', "*$(Get-DamoclesUserSid):F"))`]),
        `Initialize-DamoclesInstall '${install}' $true`,
        `$acl = New-Object Security.AccessControl.DirectorySecurity('${install}', [Security.AccessControl.AccessControlSections]::Access)`,
        "$sids = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value + ':' + $_.IsInherited }) | Sort-Object -Unique",
        '[Console]::Out.Write("$($acl.AreAccessRulesProtected)|$($sids -join \',\')|$(Get-DamoclesUserSid)")',
      ].join('\n');
      const [isProtected, sids, user] = (await ps(script, home)).stdout.toString('utf8').split('|');
      expect(isProtected).toBe('True');
      expect(sids!.split(',').sort()).toEqual([`${user}:False`, 'S-1-5-18:False'].sort());
    }
  });

  it.skipIf(windowsOnly)('refuses an existing <install> another user may change, and takes a private one', async () => {
    const home = scratchDir('home-');
    const install = path.join(home, 'dev');
    mkdirSync(install);
    const icacls = (args: string): string => `[void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\icacls.exe') @('${install}', ${args}))`;
    const privateOne = [
      icacls("'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\", '*S-1-5-32-544:(OI)(CI)F'"),
      `Initialize-DamoclesInstall '${install}' $true; Send-DamoclesLine '{"kind":"settled"}'`,
    ].join('\n');
    expect(stageMessages(await ps(privateOne, home))).toEqual([{ kind: 'settled' }]);
    // Authenticated Users, as a drive root grants it to what is made inside
    const output = await ps([icacls("'/grant', '*S-1-5-11:(OI)(CI)(IO)M'"), `Initialize-DamoclesInstall '${install}' $true`].join('\n'), home);
    expect(stageMessages(output)).toEqual([{ kind: 'fail', code: 'installFolderUnsafe', params: { folder: install } }]);
    // the default folder lives in the user's profile, whose ACL is the user's
    expect(stageMessages(await ps(`Initialize-DamoclesInstall '${install}' $false; Send-DamoclesLine '{"kind":"settled"}'`, home))).toEqual([{ kind: 'settled' }]);
    // one reached through a junction, whose own permissions are private
    const linked = path.join(home, 'linked');
    symlinkSync(install, linked, 'junction');
    expect(stageMessages(await ps(`Initialize-DamoclesInstall '${linked}' $true`, home))).toEqual([{ kind: 'fail', code: 'installFolderUnsafe', params: { folder: linked } }]);
  });

  it.skipIf(windowsOnly)('refuses an existing <install> a deleted account\'s entry may change, which is no folder of ~\\.damocles', async () => {
    const { deleted } = await windowsAccounts(shell!);
    const home = scratchDir('home-');
    const install = path.join(home, 'dev');
    mkdirSync(install);
    const output = await ps(`[void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\icacls.exe') @('${install}', '/inheritance:r', '/grant:r', "*$(Get-DamoclesUserSid):(OI)(CI)F"))\n${grantSid(install, deleted, 'Modify', true)}\nInitialize-DamoclesInstall '${install}' $true`, home);
    expect(stageMessages(output), output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'installFolderUnsafe', params: { folder: install } }]);
  });

  // an account that may write in <folder> makes <install> between the look for it and its creation
  it.skipIf(windowsOnly)('refuses a missing <install> another account made right before the stage did', async () => {
    const home = scratchDir('home-');
    const install = path.join(home, 'tools', 'dev');
    const output = await ps([
      '$own = ${function:New-DamoclesPrivateFolder}',
      'function New-DamoclesPrivateFolder([string]$folder) {',
      '  [void][IO.Directory]::CreateDirectory($folder)',
      "  [void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\icacls.exe') @($folder, '/grant', '*S-1-5-11:(OI)(CI)M'))",
      '  & $own $folder',
      '}',
      `Initialize-DamoclesInstall '${install}' $true`,
      'Send-DamoclesLine \'{"kind":"settled"}\'',
    ].join('\n'), home);
    expect(stageMessages(output), output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'installFolderUnsafe', params: { folder: install } }]);
  });

  describe('~\\.damocles', () => {
    const icacls = (target: string, args: string): string => `[void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\icacls.exe') @('${target}', ${args}))`;
    const account = async (sid: string, home: string): Promise<string> => (await ps(`[Console]::Out.Write((New-Object Security.Principal.SecurityIdentifier '${sid}').Translate([Security.Principal.NTAccount]).Value)`, home)).stdout.toString('utf8');
    const notPrivate = (data: string, evidence: Record<string, string | number>) => ({ kind: 'fail', code: 'folderNotPrivate', params: { folder: data, acl: 0, sshKeys: 0, ...evidence } });

    it.skipIf(windowsOnly)('creates ~\\.damocles and its server folder granting only the user and SYSTEM, inheriting nothing', async () => {
      const home = scratchDir('home-');
      const script = [
        "Initialize-DamoclesDataFolder; Send-DamoclesLine '{\"kind\":\"settled\"}'",
        ...['.damocles', '.damocles\\server'].map((folder) => [
          `$acl = New-Object Security.AccessControl.DirectorySecurity((Join-Path $env:USERPROFILE '${folder}'), [Security.AccessControl.AccessControlSections]::Access)`,
          "$sids = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value + ':' + $_.IsInherited }) | Sort-Object -Unique",
          '[Console]::Out.Write("$($acl.AreAccessRulesProtected)|$($sids -join \',\')|$(Get-DamoclesUserSid)`n")',
        ].join('\n')),
      ].join('\n');
      const output = await ps(script, home);
      expect(stageMessages(output)).toEqual([{ kind: 'settled' }]);
      const lines = output.stdout.toString('utf8').split('\n').filter((line) => line.startsWith('True|') || line.startsWith('False|'));
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        const [isProtected, sids, user] = line.split('|');
        expect(isProtected).toBe('True');
        expect(sids!.split(',').sort()).toEqual([`${user}:False`, 'S-1-5-18:False'].sort());
      }
    });

    // each connect looks for the folder, then makes it: the other one's folder may be there by then
    it.skipIf(windowsOnly)('settles two connects that make ~\\.damocles at once', async () => {
      const homes = Array.from({ length: 10 }, () => scratchDir('home-'));
      // both runs start each home's turn on the same clock tick
      const turns = [
        `$turn = [DateTime]::new(${(BigInt(Date.now() + 15_000) * 10_000n + 621_355_968_000_000_000n).toString()}, 'Utc')`,
        `foreach ($each in @(${homes.map((each) => `'${each}'`).join(', ')})) {`,
        '  $env:USERPROFILE = $each',
        '  while ([DateTime]::UtcNow -lt $turn) { }',
        '  Initialize-DamoclesDataFolder',
        '  $turn = $turn.AddSeconds(1)',
        '}',
        'Send-DamoclesLine \'{"kind":"settled"}\'',
      ].join('\n');
      const both = await Promise.all([ps(turns, homes[0]!), ps(turns, homes[0]!)]);
      for (const output of both) expect(stageMessages(output), output.stderr.toString('utf8')).toEqual([{ kind: 'settled' }]);
      // the other connect is done with its part before this one's creation
      const output = await ps([
        '$own = ${function:New-DamoclesPrivateFolder}',
        'function New-DamoclesPrivateFolder([string]$folder) {',
        "  if ((Split-Path -Leaf $folder) -eq '.damocles') { [void](& $own $folder); [void](& $own (Join-Path $folder 'server')) }",
        '  & $own $folder',
        '}',
        'Initialize-DamoclesDataFolder',
        'Send-DamoclesLine \'{"kind":"settled"}\'',
      ].join('\n'), scratchDir('home-'));
      expect(stageMessages(output), output.stderr.toString('utf8')).toEqual([{ kind: 'settled' }]);
    });

    it.skipIf(windowsOnly)('says ~\\.damocles itself cannot be made, one that is a junction to nothing included, which no other install folder helps', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const file = path.join(home, 'file');
      writeFileSync(file, '');
      expect(stageMessages(await ps(`$env:USERPROFILE = '${file}'\nInitialize-DamoclesDataFolder`, home))).toEqual([{ kind: 'fail', code: 'noexec', params: { folder: path.join(file, '.damocles'), reason: 'homeNotWritable' } }]);
      symlinkSync(path.join(home, 'gone'), data, 'junction');
      expect(stageMessages(await ps('Initialize-DamoclesDataFolder', home))).toEqual([{ kind: 'fail', code: 'noexec', params: { folder: data, reason: 'homeNotWritable' } }]);
    });

    // the junction's own permissions are the profile's, whatever the folder it leads to grants
    it.skipIf(windowsOnly)('judges a ~\\.damocles, a server or a run folder that is a junction by the folder it leads to, naming the junction\'s path', async () => {
      const users = await account('S-1-5-32-545', scratchDir('home-'));
      const grant = (target: string, rights: string): string => icacls(target, `'/grant:r', '*S-1-5-32-545:(OI)(CI)${rights}'`);
      const linkedHome = async (at: string): Promise<{ readonly home: string; readonly data: string; readonly target: string }> => {
        const home = scratchDir('home-');
        const target = scratchDir('elsewhere-');
        const own = path.join(home, '.damocles', at);
        expect(stageMessages(await ps(`Initialize-DamoclesDataFolder\n${icacls(target, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\"")}`, home))).toEqual([]);
        rmSync(own, { recursive: true, force: true });
        symlinkSync(target, own, 'junction');
        return { home, data: path.join(home, '.damocles'), target };
      };
      const settled = "\nInitialize-DamoclesDataFolder\nSend-DamoclesLine '{\"kind\":\"settled\"}'";
      const top = await linkedHome('');
      expect(stageMessages(await ps(settled, top.home))).toEqual([{ kind: 'settled' }]);
      expect(readdirSync(top.target)).toEqual(['server']);
      writeFileSync(path.join(top.target, 'hooks.json'), '{}');
      expect(stageMessages(await ps(`${icacls(top.target, "'/grant', '*S-1-5-32-545:RX'")}${settled}`, top.home))).toEqual([notPrivate(top.data, { exposure: 'read', entry: top.data, access: 'read', whoKind: 'group', whoName: users })]);
      expect(stageMessages(await ps(`${icacls(path.join(top.target, 'hooks.json'), "'/grant', '*S-1-5-32-545:M'")}${settled}`, top.home))).toEqual([notPrivate(top.data, { exposure: 'write', entry: path.join(top.data, 'hooks.json'), access: 'change', whoKind: 'group', whoName: users })]);
      const server = await linkedHome('server');
      // what lies past the junction is not looked at
      writeFileSync(path.join(server.target, 'other.json'), '{}');
      expect(stageMessages(await ps(settled, server.home))).toEqual([{ kind: 'settled' }]);
      expect(stageMessages(await ps(`${grant(server.target, 'RX')}${settled}`, server.home))).toEqual([notPrivate(server.data, { exposure: 'write', entry: path.join(server.data, 'server'), access: 'read', whoKind: 'group', whoName: users })]);
      const run = await linkedHome('server\\run-0123456789abcdef');
      const exposure = `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${run.data}')))`;
      expect((await ps(`[Console]::Out.Write($null -eq (Get-DamoclesExposure '${run.data}'))`, run.home)).stdout.toString('utf8')).toBe('True');
      expect(JSON.parse((await ps(`${grant(run.target, 'M')}\n${exposure}`, run.home)).stdout.toString('utf8'))).toEqual({ folder: run.data, exposure: 'write', entry: path.join(run.data, 'server', 'run-0123456789abcdef'), access: 'change', whoKind: 'group', whoName: users, acl: 0, sshKeys: 0 });
    });

    it.skipIf(windowsOnly)('refuses ~\\.damocles that Users can read as read, and one with an entry Authenticated Users can change as write', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const users = await account('S-1-5-32-545', home);
      // on the folder alone: a grant its server folder inherits would let Users read the daemon's tokens, which is write
      expect(stageMessages(await ps(`Initialize-DamoclesDataFolder\n${icacls(data, "'/grant', '*S-1-5-32-545:R'")}\nInitialize-DamoclesDataFolder`, home)))
        .toEqual([notPrivate(data, { exposure: 'read', entry: data, access: 'read', whoKind: 'group', whoName: users })]);
      const hooks = path.join(data, 'hooks.json');
      writeFileSync(hooks, '{}');
      mkdirSync(path.join(data, 'ssh'));
      for (const key of ['id_ed25519', 'id_ed25519.pub', 'id_ed25519-0123']) writeFileSync(path.join(data, 'ssh', key), '');
      expect(stageMessages(await ps(`${icacls(hooks, "'/grant', '*S-1-5-11:M'")}\nInitialize-DamoclesDataFolder`, home)))
        .toEqual([notPrivate(data, { exposure: 'write', entry: hooks, access: 'change', whoKind: 'everyone', whoName: '', sshKeys: 2 })]);
      // the keys are only counted: a folder of them this user cannot list says nothing against what was found
      const unlisted = icacls(path.join(data, 'ssh'), "'/deny', \"*$(Get-DamoclesUserSid):(RD)\"");
      expect(stageMessages(await ps(`${unlisted}\nInitialize-DamoclesDataFolder`, home)))
        .toEqual([notPrivate(data, { exposure: 'write', entry: hooks, access: 'change', whoKind: 'everyone', whoName: '' })]);
      await ps(icacls(path.join(data, 'ssh'), "'/reset'"), home);
    });

    // the stage's own C#, changed before its first compile to answer as another machine's Windows would
    const replaced = (from: string, to: string): string => `$whole = $FINAL_PATH_SOURCE; $FINAL_PATH_SOURCE = $whole.Replace('${from}', '${to}'); if ($FINAL_PATH_SOURCE -ceq $whole) { throw 'nothing replaced' }`;
    const JOINED = replaced('role != 0 && role != 2', 'role < 99');

    it.skipIf(windowsOnly)('takes an allow entry for a deleted account of this machine as no other account\'s, read or write, handed down or not, and says so once', async () => {
      const { deleted } = await windowsAccounts(shell!);
      for (const edition of editions) {
        const home = scratchDir('home-');
        const data = path.join(home, '.damocles');
        const [hooks, settings, unlisted] = ['hooks.json', 'settings.json', 'unlisted'].map((name) => path.join(data, name)) as [string, string, string];
        const output = await ps([
          'Initialize-DamoclesDataFolder',
          ...[data, path.join(data, 'server')].map((folder) => grantSid(folder, deleted, 'Modify', true)),
          `foreach ($file in @('${hooks}', '${settings}')) { [IO.File]::WriteAllText($file, '{}') }`,
          grantSid(hooks, deleted, 'FullControl'),
          icacls(settings, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):F\""),
          grantSid(settings, deleted, 'Read'),
          // the connect check, then the classification, which a refusal and both repairs run
          'Initialize-DamoclesDataFolder',
          "Send-DamoclesLine '{\"kind\":\"settled\"}'",
          `[Console]::Error.WriteLine("private $($null -eq (Get-DamoclesExposure '${data}')).")`,
          // a folder this user cannot list that grants the deleted account alone something is one that could not be looked at
          `[void][IO.Directory]::CreateDirectory('${unlisted}')`,
          icacls(unlisted, "'/deny', \"*$(Get-DamoclesUserSid):(RD)\""),
          `try { [void](Get-DamoclesExposure '${data}') } catch { [Console]::Error.WriteLine("threw $($_.Exception.GetBaseException().GetType().Name).") }`,
          icacls(unlisted, "'/reset'"),
        ].join('\n'), home, undefined, edition);
        const stderr = output.stderr.toString('utf8');
        expect(stageMessages(output), `${edition}: ${stderr}`).toEqual([{ kind: 'settled' }]);
        expect(stderr, edition).toContain('private True.');
        expect(stderr, edition).toContain('threw UnauthorizedAccessException.');
        expect(stderr.split(/\r?\n/).filter((line) => line.includes(deleted)), edition).toEqual([expect.stringContaining(data)]);
      }
    });

    it.skipIf(windowsOnly)('still refuses a grant to an account of another machine or domain where a domain\'s accounts may sign in, to one this machine has and to Users, beside a deleted one\'s', async () => {
      const { deleted, guest, foreign } = await windowsAccounts(shell!);
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const hooks = path.join(data, 'hooks.json');
      const cases = [foreign, guest, 'S-1-5-32-545'].flatMap((sid) => [{ sid, target: data, rights: 'Read' }, { sid, target: hooks, rights: 'Modify' }]);
      const output = await ps([
        JOINED,
        'Initialize-DamoclesDataFolder',
        `[IO.File]::WriteAllText('${hooks}', '{}')`,
        ...[data, hooks].map((target) => grantSid(target, deleted, 'Modify')),
        ...cases.flatMap(({ sid, target, rights }) => [
          grantSid(target, sid, rights),
          `$found = Get-DamoclesExposure '${data}'`,
          `[Console]::Out.WriteLine("$(Test-DamoclesFolderPrivate '${data}' $true $true)|$($found.exposure)|$($found.entry)|$($found.access)|$($found.whoName -ceq (Get-DamoclesAccountName '${sid}'))")`,
          revokeSid(target, sid),
        ]),
      ].join('\n'), home);
      expect(output.stdout.toString('utf8').trim().split(/\r?\n/), output.stderr.toString('utf8')).toEqual(cases.map(({ target }) => (target === data ? `False|read|${data}|read|True` : `True|write|${hooks}|change|True`)));
    });

    // Codex's Windows sandbox leaves such entries on a whole user folder
    it.skipIf(windowsOnly)('takes an allow entry for a SID Windows knows no account for as nobody\'s where only this machine\'s own accounts can sign in, and as another account\'s where it cannot say so', async () => {
      const { foreign } = await windowsAccounts(shell!);
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const refused = [notPrivate(data, { exposure: 'write', entry: data, access: 'change', whoKind: 'user', whoName: foreign })];
      await ps(`Initialize-DamoclesDataFolder\n${grantSid(data, foreign, 'Modify', true)}`, home);
      const NOT_JOINED = 'info = IntPtr.Zero; int error = 0;';
      const cases = [
        ['in a workgroup and not joined', NOT_JOINED, 0, []],
        ['a server in a workgroup', NOT_JOINED, 2, []],
        ['only registered with Entra', 'info = Marshal.AllocHGlobal(4); Marshal.WriteInt32(info, 2); int error = 0;', 0, []],
        ['joined to Entra', 'info = Marshal.AllocHGlobal(4); Marshal.WriteInt32(info, 1); int error = 0;', 0, refused],
        ['joined in a way it does not know', 'info = Marshal.AllocHGlobal(4); Marshal.WriteInt32(info, 0); int error = 0;', 0, refused],
        ['no answer about Entra', 'info = IntPtr.Zero; int error = 5;', 0, refused],
        ['a workstation of a domain', NOT_JOINED, 1, refused],
        ['a server of a domain', NOT_JOINED, 3, refused],
        ['a domain controller', NOT_JOINED, 5, refused],
      ] as const;
      for (const [name, answer, role, expected] of cases) {
        const output = await ps([
          replaced('int error = NetGetAadJoinInformation(null, out info);', answer),
          replaced('NetFreeAadJoinInformation(info);', 'Marshal.FreeHGlobal(info);'),
          replaced('int role = Marshal.ReadInt32(info);', `int role = ${role};`),
          'Initialize-DamoclesDataFolder',
        ].join('\n'), home);
        expect(stageMessages(output), `${name}: ${output.stderr.toString('utf8')}`).toEqual(expected);
      }
    });

    it.skipIf(windowsOnly)('refuses a deleted account\'s entry too while Windows cannot say that the account is gone, or on a domain controller', async () => {
      const { deleted } = await windowsAccounts(shell!);
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      await ps(`Initialize-DamoclesDataFolder\n${grantSid(data, deleted, 'Read')}`, home);
      for (const [from, to] of [['? 0 : Marshal.GetLastWin32Error()', '? 0 : 1789'], ['NetUserModalsGet(null, 2,', 'NetUserModalsGet(null, 99,'], ['DsRoleGetPrimaryDomainInformation(null, 1,', 'DsRoleGetPrimaryDomainInformation(null, 99,'], ['role >= 4', 'role >= 0']] as const) {
        const output = await ps([replaced(from, to), 'Initialize-DamoclesDataFolder'].join('\n'), home);
        expect(stageMessages(output), `${to}: ${output.stderr.toString('utf8')}`).toEqual([notPrivate(data, { exposure: 'read', entry: data, access: 'read', whoKind: 'user', whoName: deleted })]);
      }
    });

    describe('beside the list of accounts Codex\'s sandbox made up, on a computer joined to a domain or to Entra', () => {
      const users = '*S-1-5-32-545';
      const closed = (folder: string): string => icacls(folder, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\", '*S-1-5-18:(OI)(CI)F'");
      const joined = (root: string): string => [...joinedAt(root).map(([from, to]) => replaced(from, to)), closed(root)].join('\n');
      // a home below root for each case, private but for what the case grants, with the list and an entry for a made-up account on ~\.damocles
      const homeFor = (root: string, name: string): { readonly home: string; readonly codex: string; readonly list: string; readonly data: string } => {
        const home = path.join(root, name, 'home');
        return { home, codex: path.join(home, '.codex'), list: path.join(home, '.codex', 'cap_sid'), data: path.join(home, '.damocles') };
      };
      const written = (list: string, text: string): string => `[IO.File]::WriteAllText('${list}', '${text}')`;
      const LISTED = `{"workspace":"${MADE_UP}","readonly":"${MADE_UP.replace(/\d+$/, '1')}"}`;
      const madeHome = ({ home, codex, list, data }: ReturnType<typeof homeFor>, sid = MADE_UP): string => [
        `foreach ($folder in @('${codex}', '${data}')) { [void][IO.Directory]::CreateDirectory($folder) }`,
        closed(home),
        written(list, LISTED),
        grantSid(data, sid, 'Modify', true),
      ].join('\n');
      // one line `<name> <whether ~\.damocles passes the connect check>`, as a new run of the stage answers
      const judged = (name: string, { home, data }: { readonly home: string; readonly data: string }): string =>
        `$env:USERPROFILE = '${home}'; $script:Nobodies = @{}; $script:MadeUp = $null; [Console]::Error.WriteLine('== ${name}'); [Console]::Out.WriteLine("${name} $(Test-DamoclesFolderPrivate '${data}' $true $true)")`;
      const answers = (output: Awaited<ReturnType<typeof ps>>): Record<string, string> =>
        Object.fromEntries(output.stdout.toString('utf8').split(/\r?\n/).filter((line) => / (?:True|False)$/.test(line)).map((line) => [line.slice(0, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1)]));
      const said = (output: Awaited<ReturnType<typeof ps>>, name: string): string => output.stderr.toString('utf8').split(/^== /m).find((part) => part.startsWith(`${name}\r\n`) || part.startsWith(`${name}\n`)) ?? 'nothing';

      it.skipIf(windowsOnly)('takes an entry for an account in any of the list\'s places as nobody\'s, and any other as another account\'s', async () => {
        const [other, third] = ['1', '2'].map((rid) => MADE_UP.replace(/\d+$/, rid)) as [string, string];
        const both = `"workspace":"${other}","readonly":"${third}"`;
        const cases: Readonly<Record<string, readonly [string, 'True' | 'False']>> = {
          workspace: [LISTED, 'True'],
          readonly: [`{"workspace":"${other}","readonly":"${MADE_UP}","workspace_by_cwd":{},"writable_root_by_path":{}}`, 'True'],
          byFolder: [`{${both},"workspace_by_cwd":{"c:/a":"${other}","c:/b":"${MADE_UP}"}}`, 'True'],
          byRoot: [`{${both},"workspace_by_cwd":{},"writable_root_by_path":{"c:/a b/\u00fc":"${MADE_UP}"}}`, 'True'],
          alone: [`${MADE_UP}\n`, 'True'],
          notListed: [`{${both}}`, 'False'],
          namesAFolder: [`{${both},"workspace_by_cwd":{"${MADE_UP}":"${other}"}}`, 'False'],
          partOfAnother: [`{"workspace":"${MADE_UP}1","readonly":"${other}"}`, 'False'],
        };
        for (const edition of editions) {
          const root = realpathSync.native(scratchDir('codex-'));
          const home = homeFor(root, 'home');
          const output = await ps([
            joined(root),
            madeHome(home),
            ...Object.entries(cases).flatMap(([name, [text]]) => [written(home.list, text), judged(name, home)]),
          ].join('\n'), root, undefined, edition);
          expect(answers(output), `${edition}: ${output.stderr.toString('utf8')}`).toEqual(Object.fromEntries(Object.entries(cases).map(([name, [, expected]]) => [name, expected])));
          expect(said(output, 'workspace')).toContain(`entries for ${MADE_UP}, an account nobody has`);
        }
      });

      it.skipIf(windowsOnly)('connects after Codex ran with the whole profile as its workspace, and still refuses an account its list does not have', async () => {
        const home = realpathSync.native(scratchDir('home-'));
        const data = path.join(home, '.damocles');
        mkdirSync(path.join(data, 'server'), { recursive: true });
        writeFileSync(path.join(data, 'hooks.json'), '{}');
        const output = await ps([joined(home), codexRanIn(home), 'Initialize-DamoclesDataFolder', `[Console]::Out.WriteLine("private $($null -eq (Get-DamoclesExposure '${data}'))")`].join('\n'), home);
        expect(stageMessages(output), output.stderr.toString('utf8')).toEqual([]);
        expect(output.stdout.toString('utf8')).toContain('private True');
        // once for the whole run
        expect(output.stderr.toString('utf8').split(MADE_UP)).toHaveLength(2);
        const other = MADE_UP.replace(/\d+$/, '3');
        const refused = await ps([joined(home), grantSid(data, other, 'Read'), 'Initialize-DamoclesDataFolder'].join('\n'), home);
        expect(stageMessages(refused), refused.stderr.toString('utf8')).toEqual([notPrivate(data, { exposure: 'read', entry: data, access: 'read', whoKind: 'user', whoName: other })]);
      });

      it.skipIf(windowsOnly)('counts a list only while no other account could have changed it or put it there, and says once why it does not', async () => {
        const root = realpathSync.native(scratchDir('codex-'));
        const raw = (target: string, dacl: string): string => protectedAcl(target, `(A;;FA;;;$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))${dacl}`);
        const change = /could change or replace /;
        const cases: Readonly<Record<string, readonly [(at: ReturnType<typeof homeFor>) => string, RegExp?]>> = {
          own: [() => ''],
          fileChangeable: [({ list }) => icacls(list, `'/grant', '${users}:(WD)'`), change],
          fileRepermitted: [({ list }) => icacls(list, `'/grant', '${users}:(WDAC)'`), change],
          folderChangeable: [({ codex }) => icacls(codex, `'/grant', '${users}:(WD)'`), change],
          readable: [({ codex }) => icacls(codex, `'/grant', '${users}:(OI)(CI)RX'`)],
          inheritOnly: [({ codex }) => icacls(codex, `'/grant', '${users}:(CI)(IO)M'`)],
          appContainer: [({ codex }) => icacls(codex, "'/grant', '*S-1-15-2-1:(OI)(CI)F'")],
          listedAccountItself: [({ home }) => grantSid(home, MADE_UP, 'ReadAndExecute, Write, Delete', true), change],
          denied: [({ home }) => codexRanIn(home)],
          allowedBeforeItsDeny: [({ home, list }) => `${codexRanIn(home)}\n${grantSid(list, MADE_UP, 'Modify')}`, change],
          anotherAccountsDeny: [({ codex }) => `${grantSid(codex, MADE_UP, 'Write', true, 'Deny')}\n${icacls(codex, `'/grant', '${users}:(OI)(CI)W'`)}`, change],
          conditionalAllow: [({ list }) => raw(list, '(XA;;FA;;;BU;(Member_of {SID(BA)}))'), change],
          conditionalDeny: [({ list }) => raw(list, '(XD;;FA;;;BU;(Member_of {SID(BA)}))(A;;FA;;;BU)'), change],
          profileSiblings: [({ home }) => icacls(home, `'/grant', '${users}:(WD,AD)'`)],
          profileDeleteChild: [({ home }) => icacls(home, `'/grant', '${users}:(DC)'`), change],
          profileRepermitted: [({ home }) => icacls(home, `'/grant', '${users}:(WO)'`), change],
          profileMoved: [({ home }) => icacls(home, `'/grant', '${users}:(DE)'`)],
          profileMovedAndReplaced: [({ home }) => `${icacls(home, `'/grant', '${users}:(DE)'`)}\n${icacls(path.dirname(home), `'/grant', '${users}:(AD)'`)}`, change],
          linkedFolder: [({ codex }) => `[IO.Directory]::Move('${codex}', '${codex}-elsewhere'); [void](New-Item -ItemType Junction -Path '${codex}' -Target '${codex}-elsewhere')`, /leads elsewhere/],
          linkedAbove: [({ home }) => `[IO.Directory]::Move('${home}', '${home}-elsewhere'); [void](New-Item -ItemType Junction -Path '${home}' -Target '${home}-elsewhere')`, /leads elsewhere/],
          cut: [({ list }) => written(list, LISTED.slice(0, -1)), /no list/],
          besideOthers: [({ list }) => written(list, LISTED.replace('}', ',"other":"x","more":{"c:/a":1}}'))],
          unknownPlace: [({ list }) => written(list, LISTED.replace(MADE_UP, MADE_UP.replace(/\d+$/, '2')).replace('}', `,"other":"${MADE_UP}"}`)), /^$/],
          noMap: [({ list }) => written(list, LISTED.replace('}', ',"workspace_by_cwd":"x"}')), /no list/],
          noText: [({ list }) => written(list, LISTED.replace('}', ',"workspace_by_cwd":{"c:/a":1}}')), /no list/],
          aList: [({ list }) => written(list, `[${LISTED}]`), /no list/],
          noAccount: [({ list }) => written(list, LISTED.replace('}', ',"workspace_by_cwd":{"c:/a":"S-1-5-32-545"}}')), /no list/],
          sameButForCase: [({ list }) => written(list, LISTED.replace('}', `,"workspace_by_cwd":{"c:/a":"${MADE_UP}","C:/A":"${MADE_UP}"}}`)), /no list/],
          empty: [({ list }) => written(list, ''), /no list/],
          tooLarge: [({ list }) => `[IO.File]::WriteAllText('${list}', '${LISTED}'.PadRight(1048577))`, /larger than/],
          aFolder: [({ list }) => `[IO.File]::Delete('${list}'); [void][IO.Directory]::CreateDirectory('${list}')`, /^$/],
        };
        const output = await ps([
          joined(root),
          ...Object.entries(cases).flatMap(([name, [arrange]]) => {
            const at = homeFor(root, name);
            return [madeHome(at), arrange(at), judged(name, at), `[void](Test-DamoclesFolderPrivate '${at.data}' $true $true)`];
          }),
        ].join('\n'), root);
        const stderr = output.stderr.toString('utf8');
        expect(answers(output), stderr).toEqual(Object.fromEntries(Object.entries(cases).map(([name, [, reason]]) => [name, reason === undefined ? 'True' : 'False'])));
        for (const [name, [, reason]] of Object.entries(cases)) {
          const refusals = said(output, name).split(/\r?\n/).filter((line) => line.includes('is not used: '));
          expect(refusals, name).toHaveLength(reason === undefined || reason.test('') ? 0 : 1);
          if (refusals[0] !== undefined) expect(refusals[0], name).toMatch(reason!);
          expect(refusals.join(), name).not.toContain('S-1-5-');
        }
      });

      it.skipIf(windowsOnly)('counts no list that is a link itself', async (context) => {
        const root = realpathSync.native(scratchDir('codex-'));
        const at = homeFor(root, 'home');
        mkdirSync(at.codex, { recursive: true });
        writeFileSync(path.join(at.codex, 'elsewhere'), LISTED);
        try {
          symlinkSync(path.join(at.codex, 'elsewhere'), at.list, 'file');
        } catch (err) {
          // without Developer Mode only an administrator makes one
          if ((err as NodeJS.ErrnoException).code === 'EPERM') return context.skip();
          throw err;
        }
        const output = await ps([joined(root), madeHome(at), judged('link', at)].join('\n'), root);
        expect(answers(output), output.stderr.toString('utf8')).toEqual({ link: 'False' });
        expect(said(output, 'link')).toContain('leads elsewhere');
      });

      // one account cannot give its files away, so this user's own list stands for another account's
      it.skipIf(windowsOnly)('counts no list another account owns', async () => {
        const root = realpathSync.native(scratchDir('codex-'));
        const at = homeFor(root, 'home');
        const read = (trusted: string): string => `try { [Console]::Out.WriteLine("read $([Damocles.TrustedFile]::Text('${at.list}', ${trusted}, $WRITE_RIGHTS, 1MB).Length)") } catch { [Console]::Out.WriteLine($_.Exception.GetBaseException().Message) }`;
        const output = await ps([joined(root), madeHome(at), 'Add-DamoclesType $FINAL_PATH_SOURCE', read("@('S-1-5-18')"), read('(Get-DamoclesTrustedSids)')].join('\n'), root);
        expect(output.stdout.toString('utf8').trim().split(/\r?\n/), output.stderr.toString('utf8')).toEqual([`another account owns ${root}`, `read ${LISTED.length}`]);
      });

      it.skipIf(windowsOnly)('still counts a listed account Windows knows, any on a domain controller, and one that owns something', async () => {
        const { guest } = await windowsAccounts(shell!);
        const root = realpathSync.native(scratchDir('codex-'));
        const [known, madeUp] = [homeFor(root, 'known'), homeFor(root, 'madeUp')];
        const output = await ps([
          joined(root),
          madeHome(known, guest),
          written(known.list, `{"workspace":"${guest}","readonly":"${MADE_UP}"}`),
          judged('known', known),
          madeHome(madeUp),
          judged('madeUp', madeUp),
          // an owner is never looked up in the list
          "function Get-DamoclesTrustedSids { return @('S-1-5-18') }",
          'function Test-DamoclesMadeUp([string]$sid) { return $true }',
          judged('owner', madeUp),
        ].join('\n'), root);
        expect(answers(output), output.stderr.toString('utf8')).toEqual({ known: 'False', madeUp: 'True', owner: 'False' });
        const controller = await ps([joined(root), replaced('role >= 4', 'role >= 0'), judged('controller', madeUp)].join('\n'), root);
        expect(answers(controller), controller.stderr.toString('utf8')).toEqual({ controller: 'False' });
      });

      // ERROR_TRUSTED_RELATIONSHIP_FAILURE, as a laptop away from its domain answers for every account it does not have
      it.skipIf(windowsOnly)('takes a listed account Windows cannot look up as nobody\'s, and one the list does not have as another account\'s', async () => {
        const root = realpathSync.native(scratchDir('codex-'));
        const [listed, unlisted] = [homeFor(root, 'listed'), homeFor(root, 'unlisted')];
        const judgements = [madeHome(listed), judged('listed', listed), madeHome(unlisted, MADE_UP.replace(/\d+$/, '3')), judged('unlisted', unlisted)];
        const AWAY = replaced('? 0 : Marshal.GetLastWin32Error()', '? 0 : 1789');
        for (const setup of [[joined(root)], [joined(root), replaced('role < 99', 'role > 99'), replaced('int error = NetGetAadJoinInformation(null, out info);', 'info = IntPtr.Zero; int error = 0;')]]) {
          const output = await ps([...setup, AWAY, ...judgements].join('\n'), root);
          expect(answers(output), output.stderr.toString('utf8')).toEqual({ listed: 'True', unlisted: 'False' });
        }
      });

      it.skipIf(windowsOnly)('reads the list of CODEX_HOME beside that of ~\\.codex, and none of a relative path or a network folder', async () => {
        const root = realpathSync.native(scratchDir('codex-'));
        const [home, elsewhere] = [homeFor(root, 'home'), homeFor(root, 'elsewhere')];
        const second = MADE_UP.replace(/\d+$/, '3');
        const at = (value: string): string => `$env:CODEX_HOME = '${value}'`;
        const output = await ps([
          joined(root),
          madeHome(home),
          madeHome(elsewhere),
          written(elsewhere.list, second),
          `[IO.Directory]::SetCurrentDirectory('${elsewhere.home}')`,
          judged('default', home),
          at(elsewhere.codex.split('\\').join('/')),
          judged('defaultBesideAnother', home),
          grantSid(home.data, second, 'Read'),
          judged('both', home),
          at('.codex'),
          judged('relative', home),
          at(`\\\\?\\${elsewhere.codex}`),
          judged('network', home),
          at(''),
          judged('none', home),
        ].join('\n'), root);
        expect(answers(output), output.stderr.toString('utf8')).toEqual({ default: 'True', defaultBesideAnother: 'True', both: 'True', relative: 'False', network: 'False', none: 'False' });
        expect(said(output, 'network')).toContain('CODEX_HOME');
      });
    });

    // one account cannot give its files away, so this user's own stand for a deleted account's: no owner is ever looked up
    it.skipIf(windowsOnly)('takes what a deleted account owns as another account\'s', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const output = await ps([
        'Initialize-DamoclesDataFolder',
        "function Get-DamoclesTrustedSids { return @('S-1-5-18') }",
        'function Test-DamoclesNobody([string]$sid, [string]$path) { return $true }',
        `[Console]::Out.Write("$(Test-DamoclesFolderPrivate '${data}' $true $true)|$((Get-DamoclesExposure '${data}').exposure)")`,
      ].join('\n'), home);
      expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe('False|write');
    });

    it.skipIf(windowsOnly)('refuses a server folder others can read as write, since its tokens control the daemon', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const server = path.join(data, 'server');
      const users = await account('S-1-5-32-545', home);
      expect(stageMessages(await ps(`Initialize-DamoclesDataFolder\n${icacls(server, "'/grant', '*S-1-5-32-545:R'")}\nInitialize-DamoclesDataFolder`, home)))
        .toEqual([notPrivate(data, { exposure: 'write', entry: server, access: 'read', whoKind: 'group', whoName: users })]);
    });

    it.skipIf(windowsOnly)('refuses while a repair is pending, naming the other hosts in its marker', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const marker = path.join(data, 'server', 'repair-pending');
      const write = (lines: string): string => `[IO.File]::WriteAllText('${marker}', "${lines}")`;
      expect(stageMessages(await ps(`Initialize-DamoclesDataFolder\n${write('build-02`r`n$([Environment]::MachineName)`r`nnot a host`r`nbuild-03`r`n')}\nInitialize-DamoclesDataFolder`, home)))
        .toEqual([{ kind: 'fail', code: 'repairPending', params: { folder: data, hosts: 'build-02 build-03' } }]);
      expect(stageMessages(await ps(`${write('$([Environment]::MachineName)`n')}\nInitialize-DamoclesDataFolder`, home)))
        .toEqual([{ kind: 'fail', code: 'repairPending', params: { folder: data, hosts: '' } }]);
    });

    // a move within a volume keeps an entry's ACL, its inherited entries included
    it.skipIf(windowsOnly)('finds a grant an entry inherited from where it was moved from, which ~\\.damocles never handed down', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const source = scratchDir('public-');
      mkdirSync(path.join(source, 'moved'));
      const users = await account('S-1-5-32-545', home);
      const script = [
        'Initialize-DamoclesDataFolder',
        icacls(source, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\", '*S-1-5-32-545:(OI)(CI)R'"),
        `Move-Item -LiteralPath '${path.join(source, 'moved')}' -Destination '${path.join(data, 'moved')}'`,
        `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${data}')))`,
      ].join('\n');
      const output = await ps(script, home);
      expect(JSON.parse(output.stdout.toString('utf8')), output.stderr.toString('utf8')).toEqual({ folder: data, exposure: 'read', entry: path.join(data, 'moved'), access: 'read', whoKind: 'group', whoName: users, acl: 0, sshKeys: 0 });
      // a protected entry inherits nothing, so an entry marked inherited there is its own
      const otherHome = scratchDir('home-');
      const otherData = path.join(otherHome, '.damocles');
      const stale = path.join(otherData, 'stale');
      const protectedOne = await ps([
        'Initialize-DamoclesDataFolder',
        `[void][IO.Directory]::CreateDirectory('${stale}')`,
        protectedStaleAce(stale),
        `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${otherData}')))`,
      ].join('\n'), otherHome);
      expect(JSON.parse(protectedOne.stdout.toString('utf8')), protectedOne.stderr.toString('utf8')).toEqual({ folder: otherData, exposure: 'read', entry: stale, access: 'read', whoKind: 'group', whoName: users, acl: 0, sshKeys: 0 });
    });

    it.skipIf(windowsOnly)('finds an inherited grant to change a moved entry though ~\\.damocles hands the same account down a right to read', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const source = scratchDir('public-');
      mkdirSync(path.join(source, 'moved'));
      const users = await account('S-1-5-32-545', home);
      const script = [
        'Initialize-DamoclesDataFolder',
        icacls(source, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\", '*S-1-5-32-545:(OI)(CI)M'"),
        // first, since a grant is passed on to what is in the folder by then
        icacls(data, "'/grant', '*S-1-5-32-545:(OI)(CI)RX'"),
        `[IO.Directory]::Move('${path.join(source, 'moved')}', '${path.join(data, 'moved')}')`,
        `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${data}')))`,
      ].join('\n');
      const output = await ps(script, home);
      expect(JSON.parse(output.stdout.toString('utf8')), output.stderr.toString('utf8')).toEqual({ folder: data, exposure: 'write', entry: path.join(data, 'moved'), access: 'change', whoKind: 'group', whoName: users, acl: 0, sshKeys: 0 });
    });

    it.skipIf(windowsOnly)('takes a repair\'s marker alone as write, with the marker and its owner as the evidence', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const marker = path.join(data, 'server', 'repair-pending');
      const script = [
        'Initialize-DamoclesDataFolder',
        `[IO.File]::WriteAllText('${marker}', 'build-02')`,
        `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${data}')) + '|' + (Get-DamoclesAccountName (Get-DamoclesUserSid)))`,
      ].join('\n');
      const [json, user] = (await ps(script, home)).stdout.toString('utf8').split('|');
      expect(JSON.parse(json!)).toEqual({ folder: data, exposure: 'write', entry: marker, access: 'change', whoKind: 'user', whoName: user, acl: 0, sshKeys: 0 });
    });

    it.skipIf(windowsOnly)('refuses a folder whose permissions cannot be read as open', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      // an OWNER RIGHTS entry takes the owner's own right to read the ACL; the delete right lets the test remove the folder
      const closed = [icacls(data, "'/reset'"), icacls(data, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(RD,RA,D,S)\", '*S-1-3-4:(RD,RA,D,S)'")];
      const output = await ps(['Initialize-DamoclesDataFolder', ...closed, 'Initialize-DamoclesDataFolder'].join('\n'), home);
      expect(stageMessages(output), output.stderr.toString('utf8')).toEqual([{ kind: 'fail', code: 'folderNotPrivate', params: { folder: data, exposure: 'read', entry: data, access: 'read', whoKind: 'user', whoName: '?', acl: 0, sshKeys: 0 } }]);
    });

    // one account cannot give its files away, so the entry is this user's own, refusing its permissions as another account's does
    it.skipIf(windowsOnly)('refuses an entry whose permissions this user may not read as write, changed by an account it cannot name', async () => {
      for (const edition of editions) {
        for (const entry of ['server', 'hooks.json']) {
          const home = scratchDir('home-');
          const data = path.join(home, '.damocles');
          const denied = path.join(data, entry);
          const make = entry === 'server' ? '' : `[IO.File]::WriteAllText('${denied}', '')\n${icacls(data, "'/grant', '*S-1-5-32-545:R'")}\n`;
          const output = await ps(`Initialize-DamoclesDataFolder\n${make}${permissionsDenied(denied)}\nInitialize-DamoclesDataFolder`, home, undefined, edition);
          expect(stageMessages(output), `${edition}: ${output.stderr.toString('utf8')}`).toEqual([notPrivate(data, { exposure: 'write', entry: denied, access: 'change', whoKind: 'user', whoName: '?' })]);
        }
      }
    });

    it.skipIf(windowsOnly)('finds what another account can change past 260 characters, and names it by its plain path', async () => {
      for (const edition of editions) {
        const home = scratchDir('home-');
        const data = path.join(home, '.damocles');
        const deep = path.join(data, 'projects', ...Array.from({ length: 5 }, () => 'd'.repeat(60)), 'notes');
        const script = [
          SHORT_PATHS,
          "[Console]::Error.WriteLine((@('C:', 'C:\\a', '\\\\nas\\home') | ForEach-Object { Get-DamoclesLongPath $_ }) -join '|')",
          'Initialize-DamoclesDataFolder',
          `[void][IO.Directory]::CreateDirectory('\\\\?\\${path.dirname(deep)}')`,
          `[IO.File]::WriteAllText('\\\\?\\${deep}', '')`,
          icacls(`\\\\?\\${deep}`, "'/grant', '*S-1-5-11:M'"),
          `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${data}')))`,
        ].join('\n');
        const output = await ps(script, home, undefined, edition);
        expect(output.stderr.toString('utf8').split(/\r?\n/)[0], edition).toBe('\\\\?\\C:\\|\\\\?\\C:\\a|\\\\nas\\home');
        expect(JSON.parse(output.stdout.toString('utf8')), `${edition}: ${output.stderr.toString('utf8')}`).toEqual({ folder: data, exposure: 'write', entry: deep, access: 'change', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 0 });
      }
    });

    it.skipIf(windowsOnly)('looks past no junction in it, and throws when it found nothing but could not list a folder in it', async () => {
      for (const edition of editions) {
        const home = scratchDir('home-');
        const data = path.join(home, '.damocles');
        const outside = scratchDir('outside-');
        writeFileSync(path.join(outside, 'open'), '');
        const unlisted = path.join(data, 'unlisted');
        const exposure = `try { "found nothing: $($null -eq (Get-DamoclesExposure '${data}'))" } catch { "threw $($_.Exception.GetBaseException().GetType().Name)" }`;
        const output = await ps([
          'Initialize-DamoclesDataFolder',
          icacls(path.join(outside, 'open'), "'/grant', '*S-1-5-11:M'"),
          `[void](New-Item -ItemType Junction -Path '${path.join(data, 'junction')}' -Target '${outside}')`,
          `$none = ${exposure}`,
          `[void][IO.Directory]::CreateDirectory('${unlisted}')`,
          icacls(unlisted, "'/deny', \"*$(Get-DamoclesUserSid):(RD)\""),
          `$unlisted = ${exposure}`,
          icacls(unlisted, "'/reset'"),
          '[Console]::Out.Write("$none|$unlisted")',
        ].join('\n'), home, undefined, edition);
        expect(output.stdout.toString('utf8'), `${edition}: ${output.stderr.toString('utf8')}`).toBe('found nothing: True|threw UnauthorizedAccessException');
      }
    });

    it.skipIf(windowsOnly)('refuses a folder in it this user cannot list as write once another account has a grant on it', async () => {
      for (const edition of editions) {
        const home = scratchDir('home-');
        const data = path.join(home, '.damocles');
        const unlisted = path.join(data, 'unlisted');
        const output = await ps([
          'Initialize-DamoclesDataFolder',
          `[void][IO.Directory]::CreateDirectory('${unlisted}')`,
          icacls(data, "'/grant', '*S-1-5-32-545:(OI)(CI)R'"),
          icacls(path.join(data, 'server'), "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\""),
          icacls(unlisted, "'/deny', \"*$(Get-DamoclesUserSid):(RD)\""),
          `$found = Get-DamoclesExposure '${data}'`,
          icacls(unlisted, "'/reset'"),
          '[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $found))',
        ].join('\n'), home, undefined, edition);
        expect(JSON.parse(output.stdout.toString('utf8')), `${edition}: ${output.stderr.toString('utf8')}`).toEqual({ folder: data, exposure: 'write', entry: unlisted, access: 'change', whoKind: 'group', whoName: expect.stringMatching(/\\Users$/), acl: 0, sshKeys: 0 });
      }
    });

    it.skipIf(windowsOnly)('refuses a plain file where the server folder belongs as write, its owner as who, and one at ~\\.damocles as a home that cannot hold it', async () => {
      for (const edition of editions) {
        const home = scratchDir('home-');
        const data = path.join(home, '.damocles');
        const server = path.join(data, 'server');
        const output = await ps(`Initialize-DamoclesDataFolder\n[IO.Directory]::Delete('${server}')\n[IO.File]::WriteAllText('${server}', '')\n[Console]::Error.WriteLine("owner $(Get-DamoclesAccountName (Get-DamoclesUserSid)).")\nInitialize-DamoclesDataFolder`, home, undefined, edition);
        const [, owner] = /owner (.+)\.\r?\n/.exec(output.stderr.toString('utf8')) ?? [];
        expect(stageMessages(output), edition).toEqual([notPrivate(data, { exposure: 'write', entry: server, access: 'change', whoKind: 'user', whoName: owner! })]);
        const plain = scratchDir('home-');
        const file = path.join(plain, '.damocles');
        const refused = await ps(`[IO.File]::WriteAllText('${file}', '')\n${icacls(file, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):F\"")}\nInitialize-DamoclesDataFolder`, plain, undefined, edition);
        expect(stageMessages(refused), edition).toEqual([{ kind: 'fail', code: 'noexec', params: { folder: file, reason: 'homeNotWritable' } }]);
      }
    });

    it.skipIf(windowsOnly)('skips only the quarantines directly in ~\\.damocles', async () => {
      const home = scratchDir('home-');
      const data = path.join(home, '.damocles');
      const script = [
        'Initialize-DamoclesDataFolder',
        `foreach ($folder in @('.damocles-quarantine-1', 'projects', 'projects\\.damocles-quarantine-2')) { [void][IO.Directory]::CreateDirectory((Join-Path '${data}' $folder)) }`,
        icacls(path.join(data, '.damocles-quarantine-1'), "'/grant', '*S-1-5-32-545:M'"),
        icacls(path.join(data, 'projects', '.damocles-quarantine-2'), "'/grant', '*S-1-1-0:M'"),
        `[Console]::Out.Write((ConvertTo-Json -Compress -InputObject (Get-DamoclesExposure '${data}')))`,
      ].join('\n');
      const output = await ps(script, home);
      expect(JSON.parse(output.stdout.toString('utf8')), output.stderr.toString('utf8')).toEqual({ folder: data, exposure: 'write', entry: path.join(data, 'projects', '.damocles-quarantine-2'), access: 'change', whoKind: 'everyone', whoName: '', acl: 0, sshKeys: 0 });
    });

    it.skipIf(windowsOnly)('labels a machine\'s own group of RID 1000 and above a group, and trusts OWNER RIGHTS as the owner', async () => {
      const home = scratchDir('home-');
      const script = [
        "$group = @(Get-CimInstance Win32_Group -Filter 'LocalAccount=TRUE' | Where-Object { [int]($_.SID -split '-')[-1] -ge 1000 } | Select-Object -First 1)",
        // LOCAL SERVICE and NETWORK SERVICE are accounts services run as; the last SID belongs to no account
        "$kinds = @('S-1-5-32-545', 'S-1-1-0', 'S-1-5-19', 'S-1-5-20', 'S-1-5-21-1-2-3-4567', (Get-DamoclesUserSid)) | ForEach-Object { Get-DamoclesAccountKind $_ }",
        "if ($group.Count -gt 0) { $kinds += Get-DamoclesAccountKind $group[0].SID } else { $kinds += 'group' }",
        "[Console]::Out.Write(\"$($kinds -join ',')|$((Get-DamoclesTrustedSids) -contains 'S-1-3-4')\")",
      ].join('\n');
      const output = await ps(script, home);
      expect(output.stdout.toString('utf8'), output.stderr.toString('utf8')).toBe('group,everyone,user,user,user,user,group|True');
    });

    // a compile takes a moment, and only an account of a machine's or a domain's own can turn out to be a deleted one
    it.skipIf(windowsOnly)('counts read grants only when asked, so a configured folder keeps its write rule, and compiles nothing for a well-known account', async () => {
      const home = scratchDir('home-');
      const folder = path.join(home, 'tools');
      mkdirSync(folder);
      const script = [
        icacls(folder, "'/inheritance:r', '/grant:r', \"*$(Get-DamoclesUserSid):(OI)(CI)F\", '*S-1-5-32-545:(OI)(CI)R'"),
        `[Console]::Out.Write("$(Test-DamoclesFolderPrivate '${folder}')|$(Test-DamoclesFolderPrivate '${folder}' $true)|$(Test-DamoclesFolderPrivate '${folder}' $true $true)|$($null -eq ('Damocles.FinalPath' -as [type]))")`,
      ].join('\n');
      expect((await ps(script, home)).stdout.toString('utf8')).toBe('True|False|False|True');
    });
  });

  it.skipIf(windowsOnly)('removes Damocles\' own entries from the previous <install> and never the folder itself', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('win32-x64');
    expect(stageMessages(await ps(`Clear-DamoclesPrevious '${previous}' '${path.join(home, 'current')}'`, home))).toEqual([{ kind: 'settled' }]);
    expect(readdirSync(previous).sort()).toEqual([...leftAlone('win32-x64'), '.exec-test-zzz'].sort());
  });

  it.skipIf(windowsOnly)('leaves a previous version folder and a staging folder whole while a file in each is open, defers settled and goes on', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('win32-x64');
    const heldVersion = path.join(previous, '3.6.0-win32-x64', 'dist', 'daemon.js');
    const heldStaging = path.join(previous, '.staging-abc123', 'package.zip');
    mkdirSync(path.dirname(heldVersion));
    writeFileSync(heldVersion, '');
    writeFileSync(heldStaging, '');
    const output = await ps([
      `$version = [IO.File]::Open('${heldVersion}', 'Open', 'Read', 'None')`,
      `$staging = [IO.File]::Open('${heldStaging}', 'Open', 'Read', 'None')`,
      `Clear-DamoclesPrevious '${previous}' '${path.join(home, 'current')}'`,
      '$version.Dispose(); $staging.Dispose()',
      'Send-DamoclesLine \'{"kind":"step","step":"starting"}\'',
    ].join('\n'), home);
    expect(stageMessages(output)).toEqual([{ kind: 'step', step: 'starting' }]);
    expect(output.stderr.toString('utf8')).toMatch(/\[stage1\] pruning \S+\\3\.6\.0-win32-x64 failed, so a later install tries again: /);
    expect(output.stderr.toString('utf8')).toMatch(/\[stage1\] removing \S+\\\.staging-abc123 failed, so a later install tries again: /);
    expect(readdirSync(previous).sort()).toEqual([...leftAlone('win32-x64'), '.exec-test-zzz', '.staging-abc123', '3.6.0-win32-x64'].sort());
    expect(readdirSync(path.join(previous, '3.6.0-win32-x64')).sort()).toEqual(['bin', 'dist', 'server-package.json']);
  });

  it.skipIf(windowsOnly)('skips an old staging folder while a file in it is open, saying so on stderr, and removes the others', async () => {
    const home = scratchDir('home-');
    const install = path.join(home, 'install');
    for (const name of ['.staging-held', '.staging-gone']) {
      mkdirSync(path.join(install, name), { recursive: true });
      writeFileSync(path.join(install, name, 'package.zip'), '');
      ago(path.join(install, name), 2 * 24 * 60);
    }
    const output = await ps([
      `$held = [IO.File]::Open('${path.join(install, '.staging-held', 'package.zip')}', 'Open', 'Read', 'None')`,
      `Remove-DamoclesOldStaging '${install}'`,
      '$held.Dispose()',
      'Send-DamoclesLine \'{"kind":"settled"}\'',
    ].join('\n'), home);
    expect(stageMessages(output)).toEqual([{ kind: 'settled' }]);
    expect(output.stderr.toString('utf8')).toMatch(/\[stage1\] removing \S+\\\.staging-held failed, so a later install tries again: /);
    expect(readdirSync(install)).toEqual(['.staging-held']);
  });

  it.skipIf(windowsOnly)('takes a previous folder spelled with forward slashes or a trailing separator as the current one', async () => {
    const home = scratchDir('home-');
    const current = path.join(home, 'current');
    versionFolder(current, '3.7.0-win32-x64');
    for (const spelled of [`${shellPath(current)}`, `${current}\\`]) {
      expect(stageMessages(await ps(`Clear-DamoclesPrevious '${spelled}' '${current}'`, home))).toEqual([{ kind: 'settled' }]);
      expect(readdirSync(current)).toEqual(['3.7.0-win32-x64']);
    }
  });

  it.skipIf(windowsOnly)('keeps a version another machine\'s live pid file names and defers settled, but not one this machine\'s names', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('win32-x64');
    const other = path.join(home, '.damocles', 'server', 'run-fedcba9876543210');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'daemon.pid'), JSON.stringify({ version: '3.6.0', pid: 1, hostname: 'nfs-peer' }));
    const output = await ps([
      '$own = Join-Path $env:USERPROFILE ".damocles\\server\\run-$(Get-DamoclesRunKey)"',
      '[void](New-Item -ItemType Directory -Path $own -Force)',
      "[IO.File]::WriteAllText((Join-Path $own 'daemon.pid'), '{\"version\":\"3.5.0\",\"pid\":1}')",
      `Clear-DamoclesPrevious '${previous}' '${path.join(home, 'current')}'`,
    ].join('\n'), home);
    expect(stageMessages(output)).toEqual([]);
    expect(readdirSync(previous).sort()).toEqual([...leftAlone('win32-x64'), '.exec-test-zzz', '3.6.0-win32-x64'].sort());
  });

  it.skipIf(windowsOnly)('leaves the previous <install> alone and defers settled while a live stage holds its lock', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('win32-x64');
    const output = await ps([
      `[IO.File]::WriteAllText('${path.join(previous, 'install.lock', 'owner')}', "$([Environment]::MachineName) $PID")`,
      `Clear-DamoclesPrevious '${previous}' '${path.join(home, 'current')}'`,
    ].join('\n'), home);
    expect(stageMessages(output)).toEqual([]);
    expect(readdirSync(previous)).toEqual(expect.arrayContaining(['3.5.0-win32-x64', '3.6.0-win32-x64', '.staging-abc123', 'install.lock']));
  });

  it.skipIf(windowsOnly)('replaces an incomplete folder of the version and gives tools no stdin', async () => {
    const home = scratchDir('home-');
    const pkg = path.join(home, 'pkg');
    mkdirSync(path.join(pkg, 'node'), { recursive: true });
    mkdirSync(path.join(pkg, 'dist'));
    writeFileSync(path.join(pkg, 'node', 'node.exe'), 'not run');
    writeFileSync(path.join(pkg, 'dist', 'daemon.js'), '');
    writeFileSync(path.join(pkg, 'server-package.json'), '{}');
    const install = path.join(home, 'install');
    const versionDir = path.join(install, '3.7.0-win32-x64');
    mkdirSync(path.join(versionDir, 'node'), { recursive: true });
    writeFileSync(path.join(versionDir, 'stray'), 'left by a failed removal');
    const archive = path.join(home, 'package.tar');
    const script = [
      `[void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\tar.exe') @('-cf', '${archive}', '-C', '${pkg}', 'node', 'dist', 'server-package.json'))`,
      // the self-test runs the package's node.exe, which this fixture only names
      '$realTool = ${function:Invoke-DamoclesTool}',
      "function Invoke-DamoclesTool([string]$file, [string[]]$arguments, [string]$cwd = '') { if ($file -like '*\\node\\node.exe') { return 0 }; return & $realTool $file $arguments $cwd }",
      `function Invoke-DamoclesDownload([string]$url, [string]$file, [int64]$size) { Copy-Item -LiteralPath '${archive}' -Destination $file; return $true }`,
      `$install = '${install}'; $versionDir = '${versionDir}'; $lock = Join-Path $install 'install.lock'`,
      `$packageFile = 'package.tar'; $packageSha = (Get-FileHash -LiteralPath '${archive}' -Algorithm SHA256).Hash.ToLowerInvariant(); $packageSize = (Get-Item -LiteralPath '${archive}').Length; $packageUrl = 'unused'`,
      'Install-DamoclesVersion',
      // sort reads its stdin to the end: given the protocol channel, it would take the bytes after the stage
      "[void](Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\\sort.exe') @())",
      'Send-DamoclesLine \'{"kind":"settled"}\'',
      '$rest = (New-Object IO.StreamReader $DamoclesIn).ReadToEnd()',
      '[Console]::Out.Write("rest=$rest")',
    ].join('\n');
    const output = await ps(script, home, 'PROTOCOL BYTES');
    expect(stageMessages(output)).toEqual([{ kind: 'step', step: 'installing' }, { kind: 'settled' }]);
    expect(readdirSync(versionDir).sort()).toEqual(['dist', 'node', 'server-package.json']);
    expect(readdirSync(install)).toEqual(['3.7.0-win32-x64']);
    expect(output.stdout.toString('utf8')).toContain('rest=PROTOCOL BYTES');
  });

  it.skipIf(windowsOnly)('runs stage 1\'s main into the folder its package line\'s server version names, with the line\'s URL', async () => {
    const home = scratchDir('home-');
    const pkg = { file: 'damocles-server-3.7.0-win32-x64.zip', sha256: 'a'.repeat(64), size: 10, serverVersion: '3.7.0+0123456789ab' };
    const stage = buildWindowsStage1({ manifest: { version: '3.7.0', protocolVersion: 1, published: false, packages: { 'win32-x64': pkg, 'win32-arm64': { ...pkg, file: 'damocles-server-3.7.0-win32-arm64.zip' } } } });
    const parameters = /# BEGIN PARAMETERS\n([\s\S]*?)\n# END PARAMETERS/.exec(stage)![1]!;
    const script = [
      // the probe's checks pass, and the install and the bridge report what main gave them
      'function Test-DamoclesWindowsBuild { }', 'function Test-DamoclesSpace { }', 'function Test-DamoclesGitBash { }', 'function Test-DamoclesWmi { }',
      'function Install-DamoclesVersion { [Console]::Out.Write("install=$(Split-Path -Leaf $versionDir) url=$packageUrl size=$packageSize|") }',
      'function Invoke-DamoclesAttach([string]$dir) { [Console]::Out.Write("bridge=$dir") }',
      parameters,
      WINDOWS_STAGE1.slice(WINDOWS_STAGE1.indexOf('# BEGIN MAIN')),
    ].join('\n');
    const stdout = (await ps(script, home)).stdout.toString('utf8');
    expect(stdout).toContain('install=3.7.0+0123456789ab-win32-');
    expect(stdout).toContain(' url=- size=10|');
    expect(stdout).toContain(`bridge=${path.join(home, '.damocles', 'server', '3.7.0+0123456789ab-win32-')}`);
  });

  it.skipIf(windowsOnly)('takes a previous folder reached through a junction as the current one, and leaves it alone', async () => {
    const home = scratchDir('home-');
    const current = path.join(home, 'current');
    versionFolder(current, '3.7.0-win32-x64');
    const junction = path.join(home, 'through-junction');
    symlinkSync(current, junction, 'junction');
    expect(stageMessages(await ps(`Clear-DamoclesPrevious '${junction}' '${current}'`, home))).toEqual([{ kind: 'settled' }]);
    expect(readdirSync(current)).toEqual(['3.7.0-win32-x64']);
  });

  it.skipIf(windowsOnly)('keeps a version folder while a terminal host\'s record names its version, and prunes it once the record is gone', async () => {
    const { home, install, record } = hostedVersions('win32-x64');
    const prune = (): Promise<unknown> => ps(`Invoke-DamoclesPrune '${install}' '${path.join(install, '4.0.0-win32-x64')}'`, home);
    await prune();
    expect(readdirSync(install).sort()).toEqual(['1.0.0-win32-x64', '3.0.0-win32-x64', '4.0.0-win32-x64']);
    rmSync(record);
    await prune();
    expect(readdirSync(install).sort()).toEqual(['3.0.0-win32-x64', '4.0.0-win32-x64']);
  });

  it.skipIf(windowsOnly)('keeps a version folder a live process of this machine runs from though its record went stale, and prunes it once that process ended', async () => {
    const { home, install, record } = hostedVersions('win32-x64');
    // cmd.exe copied into the oldest version stands in for its terminal host, waiting on its stdin
    const program = path.join(install, '1.0.0-win32-x64', 'node', 'cmd.exe');
    mkdirSync(path.dirname(program));
    copyFileSync(path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'), program);
    ago(path.join(install, '1.0.0-win32-x64'), 4 * 60);
    const host = processLauncher().launch({ file: program, args: ['/d', '/k'], windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      const pid = await host.pid;
      rmSync(record);
      // a record a suspend kept from its daily touch
      const own = path.join(path.dirname(record), `${pid}.json`);
      writeFileSync(own, JSON.stringify({ version: '1.0.0', pid }));
      ago(own, 26 * 60);
      const prune = (): Promise<unknown> => ps(`Invoke-DamoclesPrune '${install}' '${path.join(install, '4.0.0-win32-x64')}'`, home);
      await prune();
      expect(readdirSync(install).sort()).toEqual(['1.0.0-win32-x64', '3.0.0-win32-x64', '4.0.0-win32-x64']);
      host.kill();
      await host.exited;
      await prune();
      expect(readdirSync(install).sort()).toEqual(['3.0.0-win32-x64', '4.0.0-win32-x64']);
    } finally {
      host.kill();
    }
  });

  it.skipIf(windowsOnly)('leaves a version folder whole while a file in it is open, saying so on stderr, and goes on', async () => {
    const { home, install, record } = hostedVersions('win32-x64');
    rmSync(record);
    const held = path.join(install, '2.0.0-win32-x64', 'dist', 'daemon.js');
    mkdirSync(path.dirname(held));
    writeFileSync(held, '');
    ago(path.join(install, '2.0.0-win32-x64'), 3 * 60);
    const output = await ps([
      `$held = [IO.File]::Open('${held}', 'Open', 'Read', 'None')`,
      `Invoke-DamoclesPrune '${install}' '${path.join(install, '4.0.0-win32-x64')}'`,
      '$held.Dispose()',
      'Send-DamoclesLine \'{"kind":"settled"}\'',
    ].join('\n'), home);
    expect(stageMessages(output)).toEqual([{ kind: 'settled' }]);
    // the listing spells the temp folder's 8.3 parts out
    expect(output.stderr.toString('utf8')).toMatch(/\[stage1\] pruning \S+\\install\\2\.0\.0-win32-x64 failed, so a later install tries again: /);
    expect(readdirSync(install).sort()).toEqual(['2.0.0-win32-x64', '3.0.0-win32-x64', '4.0.0-win32-x64']);
    expect(readdirSync(path.join(install, '2.0.0-win32-x64')).sort()).toEqual(['bin', 'dist', 'server-package.json']);
  });

  it.skipIf(windowsOnly)('keeps a version another machine\'s terminal host names in the previous <install>, but not one this machine\'s names', async () => {
    const home = scratchDir('home-');
    const previous = previousInstall('win32-x64');
    const other = path.join(home, '.damocles', 'server', 'run-fedcba9876543210', 'terminal-hosts');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, '4242.json'), JSON.stringify({ version: '3.6.0', pid: 4242, hostname: 'nfs-peer' }));
    const output = await ps([
      '$own = Join-Path $env:USERPROFILE ".damocles\\server\\run-$(Get-DamoclesRunKey)\\terminal-hosts"',
      '[void](New-Item -ItemType Directory -Path $own -Force)',
      // no live process: this machine's own terminal hosts are judged by their process, never by the record's age
      "[IO.File]::WriteAllText((Join-Path $own '4243.json'), '{\"version\":\"3.5.0\",\"pid\":4243}')",
      `Clear-DamoclesPrevious '${previous}' '${path.join(home, 'current')}'`,
    ].join('\n'), home);
    expect(stageMessages(output)).toEqual([]);
    expect(readdirSync(previous).sort()).toEqual([...leftAlone('win32-x64'), '.exec-test-zzz', '3.6.0-win32-x64'].sort());
  });

  it.skipIf(windowsOnly)('finds a terminal host running from a folder, by its record in the run folder', async () => {
    const home = scratchDir('home-');
    // this PowerShell stands in for the terminal host: its record names it
    const script = [
      '$hosts = Join-Path $env:USERPROFILE ".damocles\\server\\run-0123456789abcdef\\terminal-hosts"',
      '[void](New-Item -ItemType Directory -Path $hosts -Force)',
      "[IO.File]::WriteAllText((Join-Path $hosts \"$PID.json\"), \"{`\"version`\":`\"3.7.0`\",`\"pid`\":$PID}\")",
      `[Console]::Out.Write("$(Test-DamoclesDaemonRunsFrom '${path.dirname(shell!)}')|$(Test-DamoclesDaemonRunsFrom '${home}')")`,
    ].join('\n');
    expect((await ps(script, home)).stdout.toString('utf8')).toBe('True|False');
  });

  it.skipIf(windowsOnly)('finds a daemon running from a folder named through a junction or an 8.3 name', async () => {
    const home = scratchDir('home-');
    // this PowerShell stands in for the daemon: its pid file names it, and it runs from the junction's target
    const junction = path.join(home, 'ps-home');
    symlinkSync(path.dirname(shell!), junction, 'junction');
    const script = [
      '$run = Join-Path $env:USERPROFILE ".damocles\\server\\run-0123456789abcdef"',
      '[void](New-Item -ItemType Directory -Path $run -Force)',
      "[IO.File]::WriteAllText((Join-Path $run 'daemon.pid'), \"{`\"pid`\":$PID}\")",
      `$short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder('${home}').ShortPath`,
      `$same = (Get-DamoclesFinalPath $short) -eq (Get-DamoclesFinalPath '${home}')`,
      `[Console]::Out.Write("$(Test-DamoclesDaemonRunsFrom '${junction}')|$(Test-DamoclesDaemonRunsFrom '${home}')|$same")`,
    ].join('\n');
    expect((await ps(script, home)).stdout.toString('utf8')).toBe('True|False|True');
  });

  it.skipIf(windowsOnly)('loads its own modules under a PSModulePath from the other edition, and starts the daemon with the inherited one', async () => {
    const home = scratchDir('home-');
    // modules PowerShell 7 ships, marked Core-only, ahead of 5.1's own: 5.1 finds them first and cannot load them
    const foreign = scratchDir('ps7-modules-');
    for (const [name, exports] of [['Microsoft.PowerShell.Utility', "'Get-FileHash', 'ConvertTo-Json'"], ['CimCmdlets', "'New-CimInstance', 'Invoke-CimMethod'"]] as const) {
      mkdirSync(path.join(foreign, name));
      writeFileSync(path.join(foreign, name, `${name}.psd1`), `@{ GUID = '1da87e53-152b-403e-98dc-74d7b4d63d59'; ModuleVersion = '7.0.0.0'; CompatiblePSEditions = @('Core'); PowerShellVersion = '3.0'; CmdletsToExport = @(${exports}); NestedModules = @('Microsoft.PowerShell.Commands.Utility.dll') }`);
    }
    const inherited = `${foreign};${path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')}`;
    const file = path.join(home, 'package.tar');
    writeFileSync(file, 'package bytes');
    const script = [
      `$hash = (Get-FileHash -LiteralPath '${file}' -Algorithm SHA256).Hash.ToLowerInvariant()`,
      "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
      'Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = \'settled\' })',
      '[Console]::Out.Write("hash=$hash|$($startup.ShowWindow)|$(Get-DamoclesInheritedEntries)")',
    ].join('\n');
    const output = await runPowerShell(shell!, withWindowsDefinitions(`$env:USERPROFILE = '${home}'\n${script}`), undefined, { psModulePath: inherited });
    expect(output.stderr.toString('utf8')).toBe('');
    expect(stageMessages(output)).toEqual([{ kind: 'settled' }]);
    // 5.1 adds its Program Files folder to the value it inherited before the stage reads it
    expect(output.stdout.toString('utf8')).toContain(`hash=${createHash('sha256').update('package bytes').digest('hex')}|0|PSModulePath=${foreign};`);
  });
});
