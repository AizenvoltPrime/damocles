// ssh.installAuthorizedKey: Damocles' public key appended to the daemon user's authorized keys, as ssh-copy-id installs a
// key (openssh-portable contrib/ssh-copy-id, installkeys_sh), when the user sets up passwordless login. ssh.removeAuthorizedKey
// takes Damocles' own lines of a key out again: in that setup, and with no user action when a host that still trusts a key
// Damocles gave up connects. Both are writes outside .damocles that docs/invariants.md "Desktop host" lists.
import { randomBytes } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executablePathForm } from '../../core/executable-path';
import { runProcess, type RunOutput, type SpawnSpec } from '../../core/process-launcher';
import { posixToolAsync, windowsSystemTool } from '../../core/system-tools';
import { MAX_REMOVE_REASON_CHARS, type InstallKeyFailure, type InstallKeyResult, type RemoveKeyFailure, type RemoveKeyResult, type UnsafePath } from './control-messages';

const TOOL_TIMEOUT_MS = 30_000;
// the Administrators group and LocalSystem, by SID because the group names are localized
export const ADMINISTRATORS_SID = 'S-1-5-32-544';
export const SYSTEM_SID = 'S-1-5-18';
// whoami /user names one SID, of whatever authority: a local or domain account's S-1-5-21-..., Microsoft Entra ID's S-1-12-1-...
const USER_SID = /^S-1-\d+(-\d+)+$/;
// authorized_keys options that keep the key from logging Damocles in: a forced command replaces its server, from= and
// expiry-time= may refuse the login, restrict drops agent forwarding, cert-authority makes the line a CA's (sshd(8))
const RESTRICTING_OPTIONS = new Set(['command', 'from', 'restrict', 'expiry-time', 'cert-authority']);

export interface AuthorizedKeysDeps {
  readonly platform: NodeJS.Platform;
  readonly homedir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  // POSIX: the daemon's uid, which owns ~/.ssh and the file
  readonly uid: number | undefined;
  readonly run: (spec: SpawnSpec, options: { readonly timeoutMs: number }) => Promise<RunOutput>;
  // POSIX: restorecon when SELinux tools are installed
  readonly restorecon: () => Promise<string | undefined>;
  // POSIX: getent, for Debian's group-write rule
  readonly getent: () => Promise<string | undefined>;
  // POSIX: strictModesProblem, after the install
  readonly strictModes: typeof strictModesProblem;
  readonly log: (line: string) => void;
}

export function systemAuthorizedKeysDeps(log: (line: string) => void): AuthorizedKeysDeps {
  return {
    platform: process.platform,
    homedir: os.homedir(),
    env: process.env,
    uid: process.getuid?.(),
    run: runProcess,
    restorecon: () => posixToolAsync('restorecon'),
    getent: () => posixToolAsync('getent'),
    strictModes: strictModesProblem,
    log,
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `getent <args>`'s lines; found false when getent exits 2 (no such entry); rejects when getent cannot answer. */
export type GetentLookup = (args: readonly string[]) => Promise<{ readonly found: true; readonly lines: readonly string[] } | { readonly found: false }>;

export interface StrictModesDeps {
  // the user sshd checks for: the daemon's uid
  readonly uid: number;
  readonly lookup: GetentLookup;
  readonly log: (line: string) => void;
}

async function getentLookup(deps: AuthorizedKeysDeps, args: readonly string[]): ReturnType<GetentLookup> {
  const getent = await deps.getent();
  if (getent === undefined) throw new Error('getent is not installed');
  const { exit, stdout, stderr } = await deps.run({ file: getent, args: [...args], stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: TOOL_TIMEOUT_MS });
  if (exit?.code === 0) return { found: true, lines: stdout.toString('utf8').split('\n').filter((line) => line !== '') };
  if (exit?.code === 2) return { found: false };
  throw new Error(`getent ${args.join(' ')} exited ${exit === null ? 'after the timeout' : String(exit.code ?? exit.signal)}: ${stderr.toString('utf8').trim().slice(0, 512)}`);
}

// Debian's openssh judges a group write bit by the group's members (docs/invariants.md, passwordless rule)
const DEBIAN_MARK = '/etc/debian_version';

async function debianFamily(log: (line: string) => void): Promise<'debian' | 'other' | 'unreadable'> {
  try {
    await fs.stat(DEBIAN_MARK);
    return 'debian';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'other';
    log(`[keys] stat ${DEBIAN_MARK} failed, so the StrictModes check names nothing: ${messageOf(err)}`);
    return 'unreadable';
  }
}

// passwd entries getent printed as name:password:uid:gid:gecos:home:shell; a malformed line is none
function passwdEntries(lines: readonly string[]): { readonly name: string; readonly uid: number; readonly gid: number }[] {
  return lines.flatMap((line) => {
    const [name, , uid, gid] = line.split(':');
    return name !== undefined && name !== '' && /^\d+$/.test(uid ?? '') && /^\d+$/.test(gid ?? '') ? [{ name, uid: Number(uid), gid: Number(gid) }] : [];
  });
}

// Debian's secure_permissions for a group-writable element; undefined, logged, when getent cannot answer
async function groupHoldsOnlyUser(stat: Stats, deps: StrictModesDeps): Promise<boolean | undefined> {
  try {
    const group = await deps.lookup(['group', String(stat.gid)]);
    const groupLine = group.found ? group.lines[0] : undefined;
    if (groupLine === undefined) return false;
    const passwd = await deps.lookup(['passwd']);
    const users = passwd.found ? passwdEntries(passwd.lines) : [];
    let members = 0;
    for (const user of users) {
      if (user.gid !== stat.gid) continue;
      members++;
      if (user.uid !== deps.uid) return false;
    }
    const ownerAnswer = await deps.lookup(['passwd', String(stat.uid)]);
    const owner = ownerAnswer.found ? passwdEntries(ownerAnswer.lines)[0] : undefined;
    if (owner === undefined) return false;
    const listed = (groupLine.split(':')[3] ?? '').split(',').filter((name) => name !== '');
    if (listed.length > 0) {
      members++;
      if (listed.length > 1 || listed[0] !== owner.name) return false;
    }
    return members > 0;
  } catch (err) {
    deps.log(`[keys] getent failed, so the StrictModes check names nothing: ${messageOf(err)}`);
    return undefined;
  }
}

/** The first element sshd's StrictModes would refuse (openssh misc.c safe_path; docs/invariants.md, passwordless rule). */
export async function strictModesProblem(file: string, home: string, deps: StrictModesDeps): Promise<UnsafePath | undefined> {
  let element: string;
  try {
    element = await fs.realpath(file);
  } catch (err) {
    deps.log(`[keys] realpath ${file} failed: ${messageOf(err)}`);
    return undefined;
  }
  let realHome: string | undefined;
  try {
    realHome = await fs.realpath(home);
  } catch (err) {
    deps.log(`[keys] realpath ${home} failed, so the StrictModes check runs to /: ${messageOf(err)}`);
  }
  let family: 'debian' | 'other' | 'unreadable' | undefined;
  for (let judged = 0; ; judged++) {
    let stat: Stats;
    try {
      stat = await fs.stat(element);
    } catch (err) {
      deps.log(`[keys] stat ${element} failed, so the StrictModes check names nothing: ${messageOf(err)}`);
      return undefined;
    }
    const mode = stat.mode & 0o7777;
    if (stat.uid !== deps.uid && stat.uid !== 0) return { path: element, problem: 'owner', mode };
    const writable: UnsafePath = { path: element, problem: 'writable', mode, ...(stat.uid !== deps.uid ? { rootOwned: true } : {}) };
    if ((stat.mode & 0o002) !== 0) return writable;
    if ((stat.mode & 0o020) !== 0) {
      family ??= await debianFamily(deps.log);
      if (family === 'unreadable') return undefined;
      const accepted = family === 'debian' ? await groupHoldsOnlyUser(stat, deps) : false;
      if (accepted === undefined) return undefined;
      if (!accepted) return writable;
    }
    // the home stop applies to folders only; dirname of `/` is `/`
    const parent = path.posix.dirname(element);
    if ((judged > 0 && element === realHome) || parent === element) return undefined;
    element = parent;
  }
}

// The options field ends at the first blank outside double quotes; a backslash skips only a double quote after it, inside quotes
// or out (sshkey_advance_past_options). Undefined when a quote never closes, which makes sshd reject the line.
function optionsEnd(line: string): number | undefined {
  let quoted = false;
  let i = 0;
  for (; i < line.length; i++) {
    const c = line[i]!;
    if (c === '\\' && line[i + 1] === '"') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ' ' || c === '\t')) return i;
  }
  return quoted ? undefined : i;
}

// The option names of an options field, split at commas outside double quotes, lowercased as sshd compares them.
function optionNames(field: string): string[] {
  const names: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= field.length; i++) {
    const c = field[i];
    if (c === '\\' && field[i + 1] === '"') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ',' || c === undefined)) {
      names.push(field.slice(start, i).split('=')[0]!.toLowerCase());
      start = i + 1;
    }
  }
  return names;
}

// the blanks the removal stages trim too (remove-posix.sh remove_key, remove-windows.ps1 $KEY_LINE_BLANKS)
const LINE_BLANKS = /^[ \t\v\f\r\n]+|[ \t\v\f\r\n]+$/g;

/**
 * An authorized_keys line as sshd reads it: the ssh-ed25519 key's type and blob, as "ssh-ed25519 <blob>", and its option
 * names, or undefined for a comment, a blank line or another key. A line not starting with a key type starts with options
 * (auth2-pubkeyfile.c). shortName: also the ED25519 short name in any case, which sshd 7.6 and older take as the type.
 */
function parseKeyLine(raw: string, shortName = false): { readonly identity: string; readonly options: readonly string[] } | undefined {
  const line = raw.replace(LINE_BLANKS, '');
  if (line === '' || line.startsWith('#')) return undefined;
  const keyAt = (text: string): string | undefined => {
    const match = /^(ssh-ed25519|ed25519)[ \t]+([A-Za-z0-9+/=]+)(?:[ \t]|$)/i.exec(text);
    if (match === null || (match[1] !== 'ssh-ed25519' && !(shortName && match[1]!.toLowerCase() === 'ed25519'))) return undefined;
    return `ssh-ed25519 ${match[2]}`;
  };
  const direct = keyAt(line);
  if (direct !== undefined) return { identity: direct, options: [] };
  if (/^(?:ssh|ecdsa|sk)-\S+[ \t]/.test(line)) return undefined;
  const end = optionsEnd(line);
  if (end === undefined) return undefined;
  const identity = keyAt(line.slice(end).replace(LINE_BLANKS, ''));
  return identity === undefined ? undefined : { identity, options: optionNames(line.slice(0, end)) };
}

/**
 * How text holds the key, by its type and blob whatever its comment: absent; present on its first such line; or restricted,
 * when that line, which sshd takes, carries an option RESTRICTING_OPTIONS names.
 */
export function keyEntry(text: string, publicKey: string): 'absent' | 'present' | 'restricted' {
  const wanted = parseKeyLine(publicKey)?.identity;
  if (wanted === undefined) return 'absent';
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseKeyLine(line);
    if (parsed?.identity === wanted) return parsed.options.some((name) => RESTRICTING_OPTIONS.has(name)) ? 'restricted' : 'present';
  }
  return 'absent';
}

type Appended = { readonly result: 'installed' | 'present' } | { readonly result: 'failed'; readonly code: InstallKeyFailure };

// Appends the key unless the file holds it, a newline first when the file lacks a final one; mode 0600 for a new file.
async function appendKey(file: string, publicKey: string, uid: number | undefined, log: (line: string) => void): Promise<Appended> {
  // opening a folder for append fails with EISDIR on POSIX and succeeds on Windows, so the kind is checked first
  let existing: Stats | undefined;
  try {
    existing = await fs.stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log(`[keys] reading ${file} failed: ${messageOf(err)}`);
      return { result: 'failed', code: 'writeFailed' };
    }
  }
  if (existing && !existing.isFile()) return { result: 'failed', code: 'notFile' };
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'a+', 0o600);
  } catch (err) {
    log(`[keys] opening ${file} failed: ${messageOf(err)}`);
    return { result: 'failed', code: 'writeFailed' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { result: 'failed', code: 'notFile' };
    if (uid !== undefined && stat.uid !== uid) return { result: 'failed', code: 'ownership' };
    const text = (await handle.readFile()).toString('utf8');
    const entry = keyEntry(text, publicKey);
    if (entry === 'present') return { result: 'present' };
    if (entry === 'restricted') {
      log(`[keys] ${file} holds Damocles' key with options that restrict it`);
      return { result: 'failed', code: 'restricted' };
    }
    const lead = text.length > 0 && !text.endsWith('\n') ? (text.endsWith('\r') ? '\n' : os.EOL) : '';
    await handle.appendFile(`${lead}${publicKey}${os.EOL}`);
    if (uid !== undefined) await handle.chmod(0o600);
    return { result: 'installed' };
  } catch (err) {
    log(`[keys] writing ${file} failed: ${messageOf(err)}`);
    return { result: 'failed', code: 'writeFailed' };
  } finally {
    await handle.close();
  }
}

// ~/.ssh made 0700 and owned by the user; created when missing.
async function sshFolder(folder: string, uid: number, log: (line: string) => void): Promise<'ok' | 'ownership' | 'notFile' | 'writeFailed'> {
  try {
    const found = await fs.stat(folder).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (found && !found.isDirectory()) return 'notFile';
    if (!found) await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const stat = found ?? (await fs.stat(folder));
    if (stat.uid !== uid) return 'ownership';
    await fs.chmod(folder, 0o700);
    return 'ok';
  } catch (err) {
    log(`[keys] preparing ${folder} failed: ${messageOf(err)}`);
    return 'writeFailed';
  }
}

// restorecon -F on targets when SELinux tools are present. ssh-copy-id leaves the write standing when restorecon fails; the
// client's verification then reports it.
async function restoreLabels(targets: readonly string[], deps: AuthorizedKeysDeps): Promise<void> {
  const restorecon = await deps.restorecon();
  if (restorecon === undefined) return;
  try {
    const { exit, stderr } = await deps.run({ file: restorecon, args: ['-F', ...targets], stdio: ['ignore', 'ignore', 'pipe'] }, { timeoutMs: TOOL_TIMEOUT_MS });
    if (exit?.code !== 0) deps.log(`[keys] restorecon -F exited ${exit === null ? 'after the timeout' : String(exit.code ?? exit.signal)}: ${stderr.toString('utf8').trim().slice(0, 512)}`);
  } catch (err) {
    deps.log(`[keys] restorecon -F did not start: ${messageOf(err)}`);
  }
}

async function installPosix(publicKey: string, deps: AuthorizedKeysDeps): Promise<InstallKeyResult> {
  const folder = path.join(deps.homedir, '.ssh');
  const file = path.join(folder, 'authorized_keys');
  const uid = deps.uid;
  if (uid === undefined) throw new Error('A POSIX daemon has a uid');
  const checked = await sshFolder(folder, uid, deps.log);
  if (checked !== 'ok') return { result: 'failed', code: checked, path: folder };
  const appended = await appendKey(file, publicKey, uid, deps.log);
  if (appended.result === 'failed') return { ...appended, path: file };
  await restoreLabels([folder, file], deps);
  deps.log(`[keys] ${appended.result === 'installed' ? 'appended Damocles\' key to' : 'Damocles\' key is already in'} ${file}`);
  const unsafePath = await deps.strictModes(file, deps.homedir, { uid, lookup: (args) => getentLookup(deps, args), log: deps.log });
  if (unsafePath === undefined) return { result: appended.result, path: file };
  deps.log(`[keys] sshd's StrictModes would refuse ${unsafePath.path}: ${unsafePath.problem} (mode ${unsafePath.mode.toString(8).padStart(4, '0')})`);
  return { result: appended.result, path: file, unsafePath };
}

/** The SID column of `whoami /groups /fo csv /nh` or `whoami /user /fo csv /nh` lines, whose values are quoted. */
export function csvSids(output: string): string[] {
  return output.split(/\r?\n/).flatMap((line) => [...line.matchAll(/"(S-1-[0-9-]+)"/g)].map((match) => match[1]!));
}

/** The user's administrators_authorized_keys or own authorized_keys, as Win32-OpenSSH's default sshd_config reads them. */
export function windowsKeysFile(admin: boolean, env: Readonly<Record<string, string | undefined>>, homedir: string): string {
  if (!admin) return path.win32.join(homedir, '.ssh', 'authorized_keys');
  const programData = env['ProgramData'];
  const root = programData !== undefined && executablePathForm(programData, 'win32').kind === 'absolute' ? programData : 'C:\\ProgramData';
  return path.win32.join(root, 'ssh', 'administrators_authorized_keys');
}

/**
 * icacls' runs: /reset drops every explicit entry an existing file had, then inheritance goes and the file grants full
 * control only to Administrators and SYSTEM (administrators_authorized_keys), or to the user and SYSTEM, the account sshd
 * reads it as. administrators_authorized_keys is owned by Administrators, since Win32-OpenSSH refuses a file another
 * administrator owns (check_secure_file_permission).
 */
export function icaclsRuns(file: string, account: { readonly admin: true } | { readonly admin: false; readonly userSid: string }): string[][] {
  if (account.admin) {
    return [[file, '/reset'], [file, '/setowner', `*${ADMINISTRATORS_SID}`], [file, '/inheritance:r', '/grant:r', `*${ADMINISTRATORS_SID}:F`, '/grant:r', `*${SYSTEM_SID}:F`]];
  }
  return [[file, '/reset'], [file, '/inheritance:r', '/grant:r', `*${account.userSid}:F`, '/grant:r', `*${SYSTEM_SID}:F`]];
}

// The SIDs whoami lists, or undefined when it did not run or failed.
async function whoami(deps: AuthorizedKeysDeps, args: readonly string[]): Promise<string[] | undefined> {
  try {
    const { exit, stdout, stderr } = await deps.run({ file: windowsSystemTool('whoami', deps.env), args: [...args, '/fo', 'csv', '/nh'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: TOOL_TIMEOUT_MS });
    if (exit?.code === 0) return csvSids(stdout.toString('utf8'));
    deps.log(`[keys] whoami ${args.join(' ')} exited ${exit === null ? 'after the timeout' : String(exit.code ?? exit.signal)}: ${stderr.toString('utf8').trim().slice(0, 512)}`);
  } catch (err) {
    deps.log(`[keys] whoami ${args.join(' ')} did not start: ${messageOf(err)}`);
  }
  return undefined;
}

type WindowsAccount = Parameters<typeof icaclsRuns>[1];

// The account sshd reads the keys as, from whoami; undefined, logged, when whoami cannot name it.
async function windowsAccount(deps: AuthorizedKeysDeps): Promise<WindowsAccount | undefined> {
  const groups = await whoami(deps, ['/groups']);
  if (groups === undefined) return undefined;
  if (groups.includes(ADMINISTRATORS_SID)) return { admin: true };
  const userSid = (await whoami(deps, ['/user']))?.find((sid) => USER_SID.test(sid));
  if (userSid === undefined) {
    deps.log('[keys] whoami /user named no user SID');
    return undefined;
  }
  return { admin: false, userSid };
}

// icaclsRuns on file; the first failure as one line, undefined when every run succeeded.
async function applyAcl(file: string, account: WindowsAccount, deps: AuthorizedKeysDeps): Promise<string | undefined> {
  for (const args of icaclsRuns(file, account)) {
    let output: RunOutput;
    try {
      output = await deps.run({ file: windowsSystemTool('icacls', deps.env), args, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }, { timeoutMs: TOOL_TIMEOUT_MS });
    } catch (err) {
      return `icacls ${args.slice(1).join(' ')} on ${file} did not start: ${messageOf(err)}`;
    }
    const { exit, stderr } = output;
    if (exit?.code !== 0) return `icacls ${args.slice(1).join(' ')} on ${file} exited ${exit === null ? 'after the timeout' : String(exit.code ?? exit.signal)}: ${stderr.toString('utf8').trim().slice(0, 512)}`;
  }
  return undefined;
}

async function installWindows(publicKey: string, deps: AuthorizedKeysDeps): Promise<InstallKeyResult> {
  const account = await windowsAccount(deps);
  if (account === undefined) return { result: 'failed', code: 'accountFailed', path: '' };
  const admin = account.admin;
  const file = windowsKeysFile(admin, deps.env, deps.homedir);
  const folder = path.win32.dirname(file);
  try {
    await fs.mkdir(folder, { recursive: true });
  } catch (err) {
    deps.log(`[keys] creating ${folder} failed: ${messageOf(err)}`);
    return { result: 'failed', code: 'writeFailed', path: folder };
  }
  const appended = await appendKey(file, publicKey, undefined, deps.log);
  if (appended.result === 'failed') return { ...appended, path: file };
  const aclFailure = await applyAcl(file, account, deps);
  if (aclFailure !== undefined) {
    deps.log(`[keys] ${aclFailure}`);
    return { result: 'failed', code: 'aclFailed', path: file };
  }
  deps.log(`[keys] ${appended.result === 'installed' ? 'appended Damocles\' key to' : 'Damocles\' key is already in'} ${file} (${admin ? 'administrator' : 'user'})`);
  return { result: appended.result, path: file };
}

// install and removal run one at a time, so a removal's rename never drops a line an install appended meanwhile
let keysTurn: Promise<unknown> = Promise.resolve();
function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const turn = keysTurn.then(task, task);
  // the caller gets turn's failure; the queue only waits for it to settle
  keysTurn = turn.then(() => undefined, () => undefined);
  return turn;
}

/** Installs Damocles' public key for the daemon's own user; the caller validated it (DAMOCLES_PUBLIC_KEY). */
export function installAuthorizedKey(publicKey: string, deps: AuthorizedKeysDeps): Promise<InstallKeyResult> {
  return inTurn(() => (deps.platform === 'win32' ? installWindows(publicKey, deps) : installPosix(publicKey, deps)));
}

// a rewrite starts over when another writer changed the file before the rename, at most this many times
const REWRITE_TRIES = 3;

// The names rewriteWithoutKey gives its temp files.
const TEMP_NAME = /^\.damocles-keys-[0-9a-f]{16}$/;
// Longer than a rewrite takes, three icacls runs of TOOL_TIMEOUT_MS each: other administrators' daemons share one keys file.
const STALE_TEMP_MS = 10 * 60_000;

// bytes' lines, each with its own line break, without those holding wanted; undefined when none does. latin1 keeps every byte.
function withoutKey(bytes: Buffer, wanted: string): Buffer | undefined {
  const lines = bytes.toString('latin1').split(/(?<=\n)/);
  const kept = lines.filter((line) => parseKeyLine(line, true)?.identity !== wanted);
  return kept.length === lines.length ? undefined : Buffer.from(kept.join(''), 'latin1');
}

// an error as a removal's reason: one line, no control characters, at most MAX_REMOVE_REASON_CHARS
const reasonOf = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim().slice(0, MAX_REMOVE_REASON_CHARS);

type Rewrite = { readonly result: 'removed' | 'absent' } | { readonly result: 'failed'; readonly code: RemoveKeyFailure; readonly reason?: string };

async function dropTemp(temp: string, log: (line: string) => void): Promise<void> {
  try {
    await fs.rm(temp, { force: true });
  } catch (err) {
    log(`[keys] deleting ${temp} failed: ${messageOf(err)}`);
  }
}

// Deletes the temp files a daemon that ended in the middle of a rewrite left in folder.
async function sweepTemps(folder: string, uid: number | undefined, log: (line: string) => void): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch (err) {
    log(`[keys] looking for old temp files in ${folder} failed: ${messageOf(err)}`);
    return;
  }
  for (const name of names) {
    if (!TEMP_NAME.test(name)) continue;
    const temp = path.join(folder, name);
    try {
      const stat = await fs.lstat(temp);
      if (!stat.isFile() || (uid !== undefined && stat.uid !== uid) || Date.now() - stat.mtimeMs <= STALE_TEMP_MS) continue;
    } catch (err) {
      log(`[keys] judging ${temp} failed: ${messageOf(err)}`);
      continue;
    }
    log(`[keys] deleting ${temp}, which a rewrite that never finished left`);
    await dropTemp(temp, log);
  }
}

/** Follows a link as install's append and sshd do; the original stays intact on every failure. */
async function rewriteWithoutKey(file: string, publicKey: string, uid: number | undefined, prepare: (temp: string) => Promise<string | undefined>, log: (line: string) => void): Promise<Rewrite & { readonly real?: string }> {
  const wanted = parseKeyLine(publicKey)?.identity;
  if (wanted === undefined) throw new Error('A Damocles public key parses');
  for (let tries = 0; tries < REWRITE_TRIES; tries++) {
    let real: string;
    let stat: Stats | undefined;
    let before: Buffer;
    try {
      real = await fs.realpath(file);
      stat = await fs.stat(real);
      if (!stat.isFile()) {
        log(`[keys] ${real} is no regular file, so it holds no key sshd reads`);
        return { result: 'absent' };
      }
      before = await fs.readFile(real);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { result: 'absent' };
      log(`[keys] reading ${file} failed: ${messageOf(err)}`);
      // a read another account's mode refuses fails before the owner check below
      if (uid !== undefined && stat !== undefined && stat.uid !== uid) return { result: 'failed', code: 'ownership' };
      return { result: 'failed', code: 'writeFailed', reason: reasonOf(messageOf(err)) };
    }
    const kept = withoutKey(before, wanted);
    if (kept === undefined) return { result: 'absent' };
    // the user owns ~/.ssh, so a rename would replace another account's file with one of the user's
    if (uid !== undefined && stat.uid !== uid) return { result: 'failed', code: 'ownership' };
    if (tries === 0) await sweepTemps(path.dirname(real), uid, log);
    const temp = path.join(path.dirname(real), `.damocles-keys-${randomBytes(8).toString('hex')}`);
    let created = false;
    try {
      const handle = await fs.open(temp, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(kept);
        if (uid !== undefined) {
          await handle.chmod(stat.mode & 0o7777);
          if ((await handle.stat()).gid !== stat.gid) {
            try {
              await handle.chown(stat.uid, stat.gid);
            } catch (err) {
              // a group the user is not in cannot be kept, which is harmless only when the group's bits grant nothing
              if ((err as NodeJS.ErrnoException).code !== 'EPERM' || (stat.mode & 0o070) !== 0) throw err;
              log(`[keys] ${real} loses group ${stat.gid}, which the user is not in and its mode gives nothing: ${messageOf(err)}`);
            }
          }
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const aclFailure = await prepare(temp);
      if (aclFailure !== undefined) {
        log(`[keys] ${aclFailure}`);
        await dropTemp(temp, log);
        return { result: 'failed', code: 'aclFailed', reason: reasonOf(aclFailure) };
      }
      if (!(await fs.readFile(real)).equals(before)) {
        log(`[keys] ${real} changed while it was rewritten, so the rewrite starts over`);
        await dropTemp(temp, log);
        continue;
      }
      await fs.rename(temp, real);
    } catch (err) {
      log(`[keys] rewriting ${real} through ${temp} failed: ${messageOf(err)}`);
      if (created) await dropTemp(temp, log);
      return { result: 'failed', code: 'writeFailed', reason: reasonOf(messageOf(err)) };
    }
    return { result: 'removed', real };
  }
  return { result: 'failed', code: 'writeFailed', reason: `it changed while it was rewritten, ${REWRITE_TRIES} times` };
}

function removedAnswer(rewrite: Rewrite, file: string): RemoveKeyResult {
  return rewrite.result === 'failed' ? { result: 'failed', code: rewrite.code, path: file, ...(rewrite.reason !== undefined ? { reason: rewrite.reason } : {}) } : { result: rewrite.result, path: file };
}

async function removePosix(publicKey: string, deps: AuthorizedKeysDeps): Promise<RemoveKeyResult> {
  const uid = deps.uid;
  if (uid === undefined) throw new Error('A POSIX daemon has a uid');
  const file = path.join(deps.homedir, '.ssh', 'authorized_keys');
  const rewrite = await rewriteWithoutKey(file, publicKey, uid, async () => undefined, deps.log);
  if (rewrite.real !== undefined) {
    await restoreLabels([rewrite.real], deps);
    deps.log(`[keys] took Damocles' key out of ${rewrite.real}`);
  }
  return removedAnswer(rewrite, file);
}

async function removeWindows(publicKey: string, deps: AuthorizedKeysDeps): Promise<RemoveKeyResult> {
  const account = await windowsAccount(deps);
  if (account === undefined) return { result: 'failed', code: 'accountFailed', path: '' };
  const file = windowsKeysFile(account.admin, deps.env, deps.homedir);
  // the ACL goes on the temp file, which keeps it through the rename, so sshd never meets the file without it
  const rewrite = await rewriteWithoutKey(file, publicKey, undefined, (temp) => applyAcl(temp, account, deps), deps.log);
  if (rewrite.real !== undefined) deps.log(`[keys] took Damocles' key out of ${rewrite.real} (${account.admin ? 'administrator' : 'user'})`);
  return removedAnswer(rewrite, file);
}

/** Takes every line holding the key's type and blob out of the file install uses; the caller validated it (DAMOCLES_PUBLIC_KEY). */
export function removeAuthorizedKey(publicKey: string, deps: AuthorizedKeysDeps): Promise<RemoveKeyResult> {
  return inTurn(() => (deps.platform === 'win32' ? removeWindows(publicKey, deps) : removePosix(publicKey, deps)));
}
