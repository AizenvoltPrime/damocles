// The operating system tools Damocles spawns, as absolute paths: docs/invariants.md "Source control", the git spawn bullet.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { executablePathForm, findOnAbsolutePath, isFile, searchPathEntries, windowsSystemDirectory } from './executable-path';
import { resolveGitExecutable } from './git-executable';
import { log } from './logger';
import { runProcess } from './process-launcher';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * findOnAbsolutePath without blocking the thread on a slow PATH folder, such as a disconnected network drive. With several
 * names, the first PATH folder holding any of them wins, as a PATHEXT lookup picks one.
 */
export function findOnAbsolutePathAsync(fileNames: string | readonly string[], platform: NodeJS.Platform, env: Env): Promise<string | undefined> {
  return findOnAbsolutePathWith(isFileAsync, fileNames, platform, env);
}

async function findOnAbsolutePathWith(
  isFileTest: (candidate: string) => Promise<boolean>,
  fileNames: string | readonly string[],
  platform: NodeJS.Platform,
  env: Env,
): Promise<string | undefined> {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  for (const dir of searchPathEntries(platform, env)) {
    for (const fileName of typeof fileNames === 'string' ? [fileNames] : fileNames) {
      const candidate = join(dir, fileName);
      if (await isFileTest(candidate)) return candidate;
    }
  }
  return undefined;
}

function isFileAsync(candidate: string): Promise<boolean> {
  return fs.promises.stat(candidate).then((stat) => stat.isFile(), () => false);
}

/** findBash's failure where the git.exe on PATH gave no answer about its Git Bash, so no shell is known until a later lookup asks again. */
export const GIT_BASH_UNKNOWN = 'Damocles could not locate Git Bash: the git on PATH did not say where it is installed. Try again.';

/** lookUpBash's bash; throws GIT_BASH_UNKNOWN where git gave it no answer. */
export async function findBash(env: Env = process.env): Promise<string | undefined> {
  const found = await lookUpBash(env);
  if (found === undefined) throw new Error(GIT_BASH_UNKNOWN);
  return found.bash;
}

/**
 * The bash pi's `getShellConfig` would pick, found without its synchronous `where`/`which` starts, which on Windows run
 * outside the spawn lock and can hold the thread for their 5 s timeout: Git Bash where Git for Windows installs, then the
 * Git Bash of the git.exe on PATH (`findGitBashOfGitOnPath`, utils/shell.js:103-115), then an absolute PATH folder's bash.
 * Windows' own System32\bash.exe on PATH is WSL's, which pi runs with the command on stdin. Undefined where that git gave
 * no answer, which leaves every later choice unknown.
 */
export async function lookUpBash(env: Env = process.env): Promise<{ readonly bash: string | undefined } | undefined> {
  if (process.platform !== 'win32') return { bash: (await isFileAsync('/bin/bash')) ? '/bin/bash' : await findOnAbsolutePathAsync('bash', process.platform, env) };
  const installed = [env['ProgramFiles'], env['ProgramFiles(x86)']]
    .filter((root): root is string => root !== undefined && executablePathForm(root, 'win32').kind === 'absolute')
    .map((root) => path.win32.join(root, 'Git', 'bin', 'bash.exe'));
  for (const candidate of installed) if (await isFileAsync(candidate)) return { bash: candidate };
  const gitBash = await gitBashOfGitOnPath(env);
  if (gitBash === undefined) return undefined;
  return { bash: gitBash.bash ?? (await findOnAbsolutePathAsync('bash.exe', 'win32', env)) };
}

// Git for Windows reports its POSIX shell as `<root>\usr\bin\sh.exe`; its `<root>\bin\bash.exe` sets up MSYSTEM and PATH.
const GIT_FOR_WINDOWS_SHELL_SUFFIX = path.win32.join('usr', 'bin', 'sh.exe');
// pi's spawnSync timeout for `git var`.
const GIT_VAR_TIMEOUT_MS = 5_000;
/** The least time between two starts of a git that gave no answer for the same PATH. */
export const GIT_VAR_RETRY_MS = 10_000;

/** git's answer about its Git Bash (`bash` undefined: none), undefined for no answer. */
type GitBashAnswer = { readonly bash: string | undefined } | undefined;

let gitBashMemo: { readonly key: string; readonly answer: Promise<GitBashAnswer>; failedAt?: number } | undefined;
// a run of lookups git gave no answer to logs once
let failureLogged = false;

/**
 * The Git Bash of the git.exe on PATH, from `git var GIT_SHELL_PATH` (Git 2.47+), once per PATH value: kept where git answered
 * (or none is on PATH), and where it gave no answer (no start, a timeout, a signal) kept as none for GIT_VAR_RETRY_MS.
 */
function gitBashOfGitOnPath(env: Env): Promise<GitBashAnswer> {
  const key = searchPathEntries('win32', env).join('\0');
  const memo = gitBashMemo;
  if (memo?.key === key && (memo.failedAt === undefined || Date.now() - memo.failedAt < GIT_VAR_RETRY_MS)) return memo.answer;
  const entry: NonNullable<typeof gitBashMemo> = {
    key,
    answer: askGitForBash(resolveGitExecutable('win32', env)).then((answer) => {
      if (answer === undefined) entry.failedAt = Date.now();
      return answer;
    }),
  };
  gitBashMemo = entry;
  return entry.answer;
}

async function askGitForBash(git: string | undefined): Promise<GitBashAnswer> {
  if (git === undefined) return { bash: undefined };
  let output: Awaited<ReturnType<typeof runProcess>>;
  try {
    output = await runProcess({ file: git, args: ['var', 'GIT_SHELL_PATH'], stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }, { timeoutMs: GIT_VAR_TIMEOUT_MS });
  } catch (err) {
    return noAnswer(git, err);
  }
  // a timeout leaves no exit, a signal no code
  if (output.exit?.code == null) return noAnswer(git, output.exit);
  failureLogged = false;
  if (output.exit.code !== 0) return { bash: undefined };
  const shell = path.win32.normalize(output.stdout.toString('utf8').trim());
  if (!shell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return { bash: undefined };
  const bash = path.win32.join(shell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), 'bin', 'bash.exe');
  return { bash: (await isFileAsync(bash)) ? bash : undefined };
}

function noAnswer(git: string, why: unknown): undefined {
  if (!failureLogged) log('[findBash] %s gave no answer about its Git Bash: %O', git, why);
  failureLogged = true;
  return undefined;
}

/**
 * PowerShell 7 as pi's getPowerShellConfig finds it, without its synchronous `where`: an absolute PATH folder's pwsh, a
 * Microsoft Store alias included, then on Windows `%ProgramFiles%\PowerShell\7\pwsh.exe`. Only pwsh accepts an alias:
 * WindowsApps also holds WSL's bash.exe alias, which findBash must never pick. The terminal's `detectTerminalPwsh` searches
 * the install folders VS Code lists instead, since it offers a shell rather than running the one pi would.
 */
export async function findPwsh(env: Env = process.env): Promise<string | undefined> {
  if (process.platform !== 'win32') return findOnAbsolutePathAsync('pwsh', process.platform, env);
  const isRunnable = (candidate: string): Promise<boolean> => isFileOrAppAlias(candidate).catch(() => false);
  const onPath = await findOnAbsolutePathWith(isRunnable, 'pwsh.exe', 'win32', env);
  if (onPath !== undefined) return onPath;
  const programFiles = env['ProgramFiles'];
  if (programFiles === undefined || executablePathForm(programFiles, 'win32').kind !== 'absolute') return undefined;
  const installed = path.win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
  return (await isRunnable(installed)) ? installed : undefined;
}

/**
 * Whether `file` is a file or, on Windows, an app execution alias (the Store's pwsh.exe), a link whose target stat cannot
 * open but which still runs (nodejs/node#36790). Rejects when lstat, or stat of a link's target, fails for a reason other
 * than a missing path.
 */
export async function isFileOrAppAlias(file: string): Promise<boolean> {
  let link: fs.Stats;
  try {
    link = await fs.promises.lstat(file);
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
  if (!link.isSymbolicLink()) return link.isFile();
  try {
    return (await fs.promises.stat(file)).isFile();
  } catch (err) {
    // libuv's stat of an app execution alias fails with EACCES.
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EACCES') return true;
    if (isMissing(err)) return false;
    throw err;
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// Where OpenSSH installs its client tools when no absolute PATH folder holds them.
const POSIX_OPENSSH_FOLDERS: readonly string[] = ['/usr/bin', '/bin'];
// `ssh -V` of the Win32-OpenSSH build, the only Windows client that reaches the Windows ssh-agent's named pipe.
const WIN32_OPENSSH_VERSION = /\bOpenSSH_for_Windows_/;
const SSH_VERSION_TIMEOUT_MS = 15_000;

type OpenSshTool = 'ssh-keygen' | 'ssh-add';

/** What `ssh -V` printed, stderr first; undefined when it gave no answer. */
export type SshVersionReader = (ssh: string) => Promise<string | undefined>;

/** How the OpenSSH client is chosen beyond the environment's PATH. */
export interface SshClientChoice {
  /** The SSH client path setting: an absolute path to a file, which wins on every OS. */
  readonly configured?: string | undefined;
  readonly readVersion?: SshVersionReader;
  readonly log?: (line: string) => void;
}

/** `ssh -V` on the launcher. */
export const readSshVersion: SshVersionReader = async (ssh) => {
  const { exit, stdout, stderr } = await runProcess({ file: ssh, args: ['-V'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: SSH_VERSION_TIMEOUT_MS });
  return exit === null ? undefined : `${stderr.toString('utf8')}${stdout.toString('utf8')}`;
};

interface VersionEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly text: Promise<string | undefined>;
}

const versionTexts = new WeakMap<SshVersionReader, Map<string, VersionEntry>>();
// each fallback client is logged once per process
const loggedFallbacks = new Set<string>();

// One `ssh -V` per binary while its modification time and size stay; a run that gave no answer is read again next time.
async function sshVersionText(file: string, read: SshVersionReader): Promise<string | undefined> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return undefined;
  }
  let cache = versionTexts.get(read);
  if (cache === undefined) versionTexts.set(read, (cache = new Map()));
  const known = cache.get(file);
  if (known !== undefined && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.text;
  const entry: VersionEntry = { mtimeMs: stat.mtimeMs, size: stat.size, text: read(file).catch(() => undefined) };
  cache.set(file, entry);
  const text = await entry.text;
  if (text === undefined && cache.get(file) === entry) cache.delete(file);
  return text;
}

/**
 * The first OpenSSH for Windows build among the absolute PATH folders' ssh.exe and `%SystemRoot%\System32\OpenSSH\ssh.exe`;
 * an MSYS or Cygwin build (Git for Windows' usr\bin, MSYS2) only when there is none, with a log line.
 */
async function windowsSshClient(env: Env, choice: SshClientChoice): Promise<string | undefined> {
  const onPath = await findAllOnAbsolutePath('ssh.exe', 'win32', env);
  const builtIn = path.win32.join(windowsSystemDirectory(env), 'OpenSSH', 'ssh.exe');
  const candidates = [...onPath, ...((await isFileAsync(builtIn)) ? [builtIn] : [])].filter((file, index, all) => all.findIndex((other) => other.toLowerCase() === file.toLowerCase()) === index);
  const read = choice.readVersion ?? readSshVersion;
  for (const candidate of candidates) if (WIN32_OPENSSH_VERSION.test((await sshVersionText(candidate, read)) ?? '')) return candidate;
  const fallback = candidates[0];
  if (fallback !== undefined && !loggedFallbacks.has(fallback)) {
    loggedFallbacks.add(fallback);
    (choice.log ?? log)(`[ssh] no OpenSSH for Windows client was found, so ${fallback} runs; an MSYS or Cygwin ssh cannot reach the Windows ssh-agent`);
  }
  return fallback;
}

async function findAllOnAbsolutePath(fileName: string, platform: NodeJS.Platform, env: Env): Promise<string[]> {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const found: string[] = [];
  for (const dir of searchPathEntries(platform, env)) {
    const candidate = join(dir, fileName);
    if (await isFileAsync(candidate)) found.push(candidate);
  }
  return found;
}

async function posixOpenSshTool(name: 'ssh' | OpenSshTool, env: Env, platform: NodeJS.Platform): Promise<string | undefined> {
  return (await findOnAbsolutePathAsync(name, platform, env)) ?? firstFile(POSIX_OPENSSH_FOLDERS.map((dir) => path.posix.join(dir, name)));
}

async function firstFile(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) if (await isFileAsync(candidate)) return candidate;
  return undefined;
}

/**
 * The OpenSSH client as an absolute path, undefined when none exists: the SSH client path setting when it names a file, else
 * on Windows windowsSshClient, elsewhere an absolute PATH folder's ssh, then `/usr/bin`'s or `/bin`'s. A setting that is not
 * an absolute path to a file is logged and the default runs.
 */
export async function resolveSshExecutable(env: Env = process.env, platform: NodeJS.Platform = process.platform, choice: SshClientChoice = {}): Promise<string | undefined> {
  const { configured } = choice;
  if (configured !== undefined) {
    const form = executablePathForm(configured, platform);
    if (form.kind === 'absolute' && (await isFileAsync(form.file))) return form.file;
    (choice.log ?? log)(`[ssh] the SSH client path setting names ${configured}, which is not ${form.kind === 'absolute' ? 'a file' : 'an absolute path'}; the default client runs`);
  }
  return platform === 'win32' ? windowsSshClient(env, choice) : posixOpenSshTool('ssh', env, platform);
}

/**
 * The OpenSSH tool in `ssh`'s own folder, as every OpenSSH build installs them, so a Win32-OpenSSH ssh never pairs with an MSYS
 * ssh-keygen or ssh-add. Only on macOS and Linux, whose builds share key files and the agent socket, does a folder without it
 * fall back to an absolute PATH folder's, then `/usr/bin`'s or `/bin`'s.
 */
export async function openSshToolBeside(ssh: string, name: OpenSshTool, env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const beside = paths.join(paths.dirname(ssh), platform === 'win32' ? `${name}.exe` : name);
  if (await isFileAsync(beside)) return beside;
  return platform === 'win32' ? undefined : posixOpenSshTool(name, env, platform);
}

/**
 * The shell git runs GIT_SSH_COMMAND and core.sshCommand through (its SHELL_PATH): /bin/sh, or on Windows Git for Windows'
 * own sh.exe under the install root above git.exe (`cmd\`, `bin\` or `mingw64\bin\`).
 */
export async function resolveGitShell(git: string | undefined, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (platform !== 'win32') return (await isFileAsync('/bin/sh')) ? '/bin/sh' : undefined;
  if (git === undefined) return undefined;
  let dir = path.win32.dirname(git);
  for (let up = 0; up < 3; up++) {
    const found = await firstFile([path.win32.join(dir, 'usr', 'bin', 'sh.exe'), path.win32.join(dir, 'bin', 'sh.exe')]);
    if (found !== undefined) return found;
    dir = path.win32.dirname(dir);
  }
  return undefined;
}

/** The chosen client's ssh-keygen as an absolute path (resolveSshExecutable, openSshToolBeside). */
export async function resolveSshKeygenExecutable(env: Env = process.env, platform: NodeJS.Platform = process.platform, choice: SshClientChoice = {}): Promise<string | undefined> {
  const ssh = await resolveSshExecutable(env, platform, choice);
  return ssh === undefined ? undefined : openSshToolBeside(ssh, 'ssh-keygen', env, platform);
}

/** `%SystemRoot%\System32\<name>.exe`, as VS Code's killTree names taskkill. */
export function windowsSystemTool(name: 'taskkill' | 'tasklist' | 'icacls' | 'whoami' | 'cmd' | 'tar' | 'reg' | 'wsl', env: Env = process.env): string {
  return path.win32.join(windowsSystemDirectory(env), `${name}.exe`);
}

/** The POSIX shell every POSIX system has. */
export const POSIX_SHELL = '/bin/sh';

/** macOS' own tools that read and change ACLs, never a PATH's: Homebrew's coreutils know no macOS ACL. */
export const macosAclTool = (name: 'chmod' | 'ls'): string => `/bin/${name}`;

/** `%SystemRoot%\explorer.exe`, File Explorer, which Windows keeps beside System32. */
export function windowsExplorer(env: Env = process.env): string {
  return path.win32.join(path.win32.dirname(windowsSystemDirectory(env)), 'explorer.exe');
}

/** Windows PowerShell 5.1, where every supported Windows installs it. */
export function windowsPowerShell(env: Env = process.env): string {
  return path.win32.join(windowsSystemDirectory(env), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Where the tool is installed when no absolute PATH folder holds it: a regular user's PATH often lacks /sbin.
const POSIX_TOOL_FOLDERS: Readonly<Record<PosixToolName, readonly string[]>> = { ldconfig: ['/sbin', '/usr/sbin'], bash: ['/bin', '/usr/bin'], ps: ['/bin', '/usr/bin'], tar: ['/bin', '/usr/bin'], loginctl: ['/bin', '/usr/bin'], restorecon: ['/sbin', '/usr/sbin'], getent: ['/usr/bin', '/bin'], setfacl: ['/usr/bin', '/bin'] };

type PosixToolName = 'ldconfig' | 'bash' | 'ps' | 'tar' | 'loginctl' | 'restorecon' | 'getent' | 'setfacl';

/** A POSIX tool from an absolute PATH folder, else from the folders it is installed in, or undefined when none holds it. */
export function posixTool(name: PosixToolName, env: Env = process.env, folders: readonly string[] = POSIX_TOOL_FOLDERS[name]): string | undefined {
  return findOnAbsolutePath(name, process.platform, env) ?? folders.map((dir) => path.posix.join(dir, name)).find(isFile);
}

/** posixTool without blocking the thread, for a process whose main thread serves others (the daemon). */
export async function posixToolAsync(name: PosixToolName, env: Env = process.env, folders: readonly string[] = POSIX_TOOL_FOLDERS[name]): Promise<string | undefined> {
  return (await findOnAbsolutePathAsync(name, process.platform, env)) ?? firstFile(folders.map((dir) => path.posix.join(dir, name)));
}
