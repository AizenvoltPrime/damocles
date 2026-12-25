// Set up passwordless login: the host record's own ed25519 key under ~/.damocles/ssh/ (never ~/.ssh), installed on the host by its
// daemon (ssh.installAuthorizedKey) and checked by a publickey-only ssh that offers that key first. A saved or configured
// IdentityFile is still offered after it, so the check proves the host takes a key without a password, not which key.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { sshKeyFolderIn } from '../../../../core/paths';
import type { RunOutput, SpawnSpec } from '../../../../core/process-launcher';
import type { AskpassRegistration, AskpassServer } from '../../../../core/scm/askpass/askpass-server';
import { DAMOCLES_PUBLIC_KEY, HOST_ID, type InstallKeyResult, type RemoveKeyResult, type UnsafePath } from '../../../daemon/control-messages';
import type { PasswordlessFailure, PasswordlessFailureCode, PasswordlessOldKey, PasswordlessRemoval, PasswordlessRemoveState, PasswordlessResult, PasswordlessRun, PasswordlessStep, PasswordlessStepState } from '../../../preload/overlay-channels';
import { shellQuote, StageParameterError } from '../bootstrap/quote';
import { KEY_ENTRY, keyCount, linesOf, MAX_RETIRED_KEYS, type InstalledKey, type SshHostRecord } from '../host-store';
import type { SshRun } from './control-master';
import { buildSshConfigQueryArgs, buildSshVerifyArgs } from './ssh-args';
import type { SshDestination } from './ssh-command-parse';
import { sshPercentLiteral } from './ssh-percent';
import { classifySshStderr } from './ssh-stderr';
import { MAX_STDERR_TAIL_CHARS, sshCallEnv } from './ssh-transport';

// matches the id_ed25519* glob the private-home scripts and stage 1 find Damocles' keys by
const KEY_FILE_PREFIX = 'id_ed25519-';
const KEYGEN_TIMEOUT_MS = 30_000;
const VERIFY_TIMEOUT_MS = 30_000;
const QUERY_TIMEOUT_MS = 10_000;
// ssh-keygen -l: "<bits> SHA256:<43 base64> <comment> (ED25519)"
const FINGERPRINT_LINE = /^\d+ (SHA256:[A-Za-z0-9+/]{43}) /;
// ssh-keygen -y's verdicts on what a private key file holds. "bad permissions" (a file others can read, on Windows too),
// "Permission denied" and a passphrase say nothing about the key
const INVALID_PRIVATE_KEY = /^Load key ".*": (?:invalid format|incomplete message|unexpected bytes remain after decoding|error in libcrypto(?:: .+)?)\s*$/m;
// ssh -v's lines that print an environment variable's value, unescaped through OpenSSH 9.9, so a value can span lines;
// unanchored, since a child's unterminated output can precede ssh's line
const ENVIRONMENT_LINE = /debug\d*: (?:channel \d+: setting env |Sending env )/;
// ssh's lines that print a command after % expansion, which can carry a token
const COMMAND_LINE = /debug\d*: (?:Executing proxy (?:dialer )?command:|Executing command:|Setting implicit ProxyCommand from ProxyJump:)/;
// the expanded Match exec command in the errors ssh prints with no debug prefix (readconf.c); greedy, since it may hold quotes
const FAILED_COMMAND = /(?<=(?:command|match exec|Unable to execute) )'.*'(?= exited abnormally| error|: )/;
// anchored: the line after an environment value that is ssh's own again
const SSH_DEBUG_LINE = /^debug\d*: /;
const MAX_LOG_CHARS = 2000;

export interface KeySetupDeps {
  // keyFolder(<Damocles' home>)
  readonly folder: string;
  // this computer's name, for the key comment
  readonly clientName: string;
  readonly resolveKeygen: () => Promise<string | undefined>;
  readonly resolveSsh: () => Promise<string | undefined>;
  // through main's process launcher
  readonly run: (spec: SpawnSpec, options: { readonly timeoutMs: number }) => Promise<RunOutput>;
  // `ssh -G`, which reads the PreferredAuthentications in effect
  readonly sshQuery: SshRun;
  // main's askpass server: the check registers in the background, so every question it raises is answered cancel
  readonly askpass: () => Promise<Pick<AskpassServer, 'register'>>;
  // `ssh -V`'s version, for the askpass variables
  readonly sshVersion: (ssh: string) => Promise<readonly [number, number] | undefined>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (line: string) => void;
}

export interface KeySetupTarget {
  // names the record's key file
  readonly hostId: string;
  readonly destination: SshDestination;
  // the e2e hook's -F file
  readonly configFile?: string;
  // whether the host's daemon serves ssh.installAuthorizedKey
  readonly canInstall: boolean;
  // whether the daemon lists ssh.installAuthorizedKey.unsafePath; the reply's unsafePath counts only then
  readonly namesUnsafePath: boolean;
  readonly install: (publicKey: string) => Promise<InstallKeyResult>;
  // the key held.installedKey names is given up: its lines wait for removal, recorded before its pair goes and a new one is made
  readonly retire: (line: InstalledKey) => Promise<void>;
  // the key's line: recorded without its file before the host is asked to add it, so a lost answer leaves no line unnamed, and
  // with the file once the host answered
  readonly recordInstalled: (installed: InstalledKey) => Promise<void>;
  // the check passed: the key ssh is given from now on, recorded before any old line goes
  readonly recordPasswordless: (identityFile: string) => Promise<void>;
  // step events for the host card's three inline steps
  readonly progress: (step: PasswordlessStep, state: 'running' | 'done' | 'failed', failure?: { readonly code: PasswordlessFailureCode; readonly params: Readonly<Record<string, string>> }) => void;
  // the key lines the record held when the run started
  readonly held: HeldKeys;
  // the shared key's line, from its public key, when the record signs in with the shared key yet holds no slot for it (its
  // install answered present); recorded with the file the new key's install names, then removed as a held one is
  readonly unrecordedShared?: Omit<InstalledKey, 'file'>;
  readonly recordShared?: (installed: InstalledKey) => Promise<void>;
  // whether the host's daemon serves ssh.removeAuthorizedKey
  readonly canRemove: boolean;
  readonly remove: (entry: string) => Promise<RemoveKeyResult>;
  // the old line is gone from the host: the record drops it, and a pair here still holding its key goes
  readonly lineRemoved: (line: OldLine) => Promise<void>;
  // the fourth step's events; undefined once the new key is known and no held line has another blob
  readonly removal: (step: { readonly key: PasswordlessOldKey; readonly state: PasswordlessRemoveState } | undefined) => void;
}

/** The key lines a host record names (host-store.ts SshHostRecord). */
export type HeldKeys = Pick<SshHostRecord, 'installedKey' | 'retiredKeys' | 'sharedInstalledKey'>;

/** A key line a removal takes out: an own key given up, or the shared key. */
export interface OldLine {
  readonly key: PasswordlessOldKey;
  readonly line: InstalledKey;
}

/** The old key lines a record names, the shared key's first, then the own keys' oldest first; never one of inUse, the key ssh is given. */
export function oldLinesOf(held: HeldKeys, inUse: string | undefined): OldLine[] {
  return [
    ...(held.sharedInstalledKey !== undefined ? [{ key: 'shared' as const, line: held.sharedInstalledKey }] : []),
    ...(held.retiredKeys ?? []).map((line) => ({ key: 'own' as const, line })),
  ].filter(({ line }) => line.entry !== inUse);
}

/** The install's reply once the key is in the file; unsafePath only from a daemon that lists the feature. */
export type InstalledReply = Extract<InstallKeyResult, { readonly result: 'installed' | 'present' }>;

/** How the check's ssh ended (its code, the signal, or null after the timeout) and its filtered, bounded `-v` output. */
export interface CheckOutput {
  readonly exit: number | NodeJS.Signals | null;
  readonly output: string;
}

/**
 * The result, and the key file the host store passes to ssh from now on, once the check passed; the install's reply and the
 * check's output once each ran, for Show log.
 */
export interface KeySetupOutcome {
  readonly result: PasswordlessResult;
  readonly identityFile?: string;
  readonly installed?: InstalledReply;
  readonly check?: CheckOutput;
}

/** A host's latest setup as Show log tells it: when it started, each step's state, the result, the reply and the check. */
export interface PasswordlessReport {
  readonly at: number;
  readonly steps: Readonly<Record<PasswordlessStep, PasswordlessStepState>>;
  readonly remove?: PasswordlessRun['remove'];
  readonly result: PasswordlessResult;
  readonly installed?: InstalledReply;
  readonly check?: CheckOutput;
}

/** The folder of Damocles' key pairs: under Damocles' home, never ~/.ssh. */
export function keyFolder(damoclesHome: string): string {
  return sshKeyFolderIn(damoclesHome);
}

/** A host record's own private key file in keyFolder; its public key is beside it with .pub. */
export function hostKeyFile(folder: string, hostId: string): string {
  if (!HOST_ID.test(hostId)) throw new Error('Not a host id');
  return path.join(folder, `${KEY_FILE_PREFIX}${hostId}`);
}

/** The key pair every record shared before each had its own (its public key beside it with .pub). */
export function sharedKeyFile(folder: string): string {
  return path.join(folder, 'id_ed25519');
}

/** Whether an identity file is the shared key: resolved, and without letter case on Windows, whose paths ignore it. */
export function isSharedKeyFile(folder: string, identityFile: string): boolean {
  const [shared, file] = [sharedKeyFile(folder), identityFile].map((name) => path.resolve(name));
  return process.platform === 'win32' ? shared!.toLowerCase() === file!.toLowerCase() : shared === file;
}

// A half already gone counts as deleted, and only a file it removed is logged.
async function deletePair(file: string, why: string, log: (line: string) => void): Promise<void> {
  for (const name of [file, `${file}.pub`]) {
    const removed = await fs.unlink(name).then(() => true, (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
    if (removed) log(`[ssh] deleted ${name}${why}`);
  }
}

/** Deletes the shared key pair. */
export async function deleteSharedKey(folder: string, log: (line: string) => void): Promise<void> {
  await deletePair(sharedKeyFile(folder), ' of the shared key, which no host record signs in with any more', log);
}

// One use of a key pair at a time, so a removed key's deletion never meets a setup making the pair that follows it.
const pairUses = new Map<string, Promise<unknown>>();

function withPair<T>(file: string, use: () => Promise<T>): Promise<T> {
  const run = (pairUses.get(file) ?? Promise.resolve()).then(use);
  const ended = run.then(() => undefined, () => undefined).then(() => {
    if (pairUses.get(file) === ended) pairUses.delete(file);
  });
  pairUses.set(file, ended);
  return run;
}

// The line of the .pub beside a private key file; undefined when there is none.
const publicLine = (file: string): Promise<string | undefined> => fs.readFile(`${file}.pub`, 'utf8').then((text) => text.trim(), (err: NodeJS.ErrnoException) => {
  if (err.code === 'ENOENT') return undefined;
  throw err;
});

// A public key line's type and blob.
const entryOf = (line: string): string => line.split(/\s+/).slice(0, 2).join(' ');

/** Deletes the host's own key pair once its line is off the host, only while its public key is one of entries: a pair made since stays. */
export async function deleteRemovedKey(deps: Pick<KeySetupDeps, 'folder' | 'log'>, hostId: string, entries: readonly string[]): Promise<void> {
  const file = hostKeyFile(deps.folder, hostId);
  try {
    await withPair(file, async () => {
      const line = await publicLine(file);
      if (line !== undefined && entries.includes(entryOf(line))) await deletePair(file, ', whose line was removed from the host', deps.log);
    });
  } catch (err) {
    deps.log(`[ssh] ${file}, whose line was removed from the host, could not be deleted: ${messageOf(err)}`);
  }
}

/** The key comment's client part: this computer's name in the characters the public key line allows. */
export function keyCommentName(hostname: string): string {
  const name = hostname.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 128);
  return name === '' ? 'client' : name;
}

/** ssh-keygen's arguments: an ed25519 key with no passphrase and Damocles' comment, written to file, quietly. */
export function keygenArgs(file: string, clientName: string): string[] {
  return ['-t', 'ed25519', '-N', '', '-C', `damocles@${keyCommentName(clientName)}`, '-f', file, '-q'];
}

/** The SHA256 fingerprint `ssh-keygen -l -E sha256 -f <file>` printed, or undefined. */
export function parseFingerprint(output: string): string | undefined {
  return FINGERPRINT_LINE.exec(output.trim())?.[1];
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, (err: NodeJS.ErrnoException) => {
  if (err.code === 'ENOENT') return false;
  throw err;
});

// The record names as many keys as it may hold the lines of for removal, so a new key would leave a line unnamed on the host.
class OldKeysFull extends Error {
  override readonly name = 'OldKeysFull';
}

const exitText = (exit: RunOutput['exit']): string => (exit === null ? 'after the timeout' : String(exit.code ?? exit.signal));

/**
 * The type and blob `ssh-keygen -y` derives from a private key; undefined, logged, when it says the file holds no valid key. One
 * that did not run, timed out or may not use the file throws, since the key may be good.
 */
export async function derivedPublicKey(deps: Pick<KeySetupDeps, 'run' | 'log'>, keygen: string, file: string): Promise<string | undefined> {
  // without -P '' ssh-keygen asks for the passphrase of a key that has one, or reads as one
  const { exit, stdout, stderr } = await deps.run({ file: keygen, args: ['-y', '-P', '', '-f', file], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: KEYGEN_TIMEOUT_MS });
  const [type, blob] = stdout.toString('utf8').trim().split(/\s+/);
  if (exit?.code === 0 && type !== undefined && blob !== undefined) return `${type} ${blob}`;
  const said = stderr.toString('utf8').trim();
  // the end, where the reason follows the permissions banner
  if (exit === null || !INVALID_PRIVATE_KEY.test(said)) throw new Error(`ssh-keygen -y on ${file} exited ${exitText(exit)}: ${said.slice(-512)}`);
  deps.log(`[ssh] ${file} holds no valid private key: ${said.slice(-512)}`);
  return undefined;
}

// Whether a private key file is there; a home that cannot be read throws, since the file is then not known to be gone.
async function keyFileHere(deps: Pick<KeySetupDeps, 'folder'>, file: string): Promise<boolean> {
  if (await exists(file)) return true;
  await fs.stat(path.dirname(deps.folder));
  return false;
}

/**
 * The type and blob of a host's own key from its private key, or, once that is gone or no valid key, from Damocles' .pub beside
 * it; undefined when neither names one. Throws when the private key cannot be judged.
 */
export async function ownKeyEntry(deps: Pick<KeySetupDeps, 'folder' | 'resolveKeygen' | 'run' | 'log'>, file: string): Promise<string | undefined> {
  if (await keyFileHere(deps, file)) {
    const keygen = await deps.resolveKeygen();
    if (keygen === undefined) throw new Error('no ssh-keygen on this computer');
    const derived = await derivedPublicKey(deps, keygen, file);
    if (derived !== undefined) return KEY_ENTRY.test(derived) ? derived : undefined;
  }
  const line = await publicLine(file);
  return line !== undefined && DAMOCLES_PUBLIC_KEY.test(line) ? entryOf(line) : undefined;
}

// Whether the private key at file is the key of entry, its .pub written anew unless it is that key's Damocles line. A file, a home
// or a key that cannot be read or judged throws, so no key is given up for it.
async function holdsKey(deps: KeySetupDeps, keygen: string, file: string, entry: string): Promise<boolean> {
  if (!(await keyFileHere(deps, file)) || (await derivedPublicKey(deps, keygen, file)) !== entry) return false;
  const line = await publicLine(file);
  if (line === undefined || !DAMOCLES_PUBLIC_KEY.test(line) || entryOf(line) !== entry) {
    await fs.writeFile(`${file}.pub`, `${entry} damocles@${keyCommentName(deps.clientName)}\n`);
    deps.log(`[ssh] wrote ${file}.pub anew from its private key`);
  }
  return true;
}

// The record's key pair: the one here only while the record names it as the key in use, else a new one in its place, the
// record's key given up first.
async function ensureKey(deps: KeySetupDeps, target: Pick<KeySetupTarget, 'held' | 'retire'>, keygen: string, file: string): Promise<void> {
  const { installedKey: own, retiredKeys = [] } = target.held;
  if (own !== undefined && (await holdsKey(deps, keygen, file, own.entry))) return;
  if (keyCount(retiredKeys) + (own !== undefined ? 1 : 0) >= MAX_RETIRED_KEYS) throw new OldKeysFull(`the host record names ${MAX_RETIRED_KEYS} own keys whose lines wait for removal, so no new key is made`);
  if (own !== undefined) await target.retire(own);
  await deletePair(file, ', which the host record does not name as the key in use', deps.log);
  await fs.mkdir(deps.folder, { recursive: true, mode: 0o700 });
  const { exit, stderr } = await deps.run({ file: keygen, args: keygenArgs(file, deps.clientName), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }, { timeoutMs: KEYGEN_TIMEOUT_MS });
  if (exit?.code !== 0) throw new Error(`ssh-keygen exited ${exitText(exit)}: ${stderr.toString('utf8').trim().slice(0, 512)}`);
  deps.log(`[ssh] generated ${file}`);
}

async function fingerprintOf(deps: KeySetupDeps, keygen: string, publicFile: string): Promise<string> {
  const { exit, stdout, stderr } = await deps.run({ file: keygen, args: ['-l', '-E', 'sha256', '-f', publicFile], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: KEYGEN_TIMEOUT_MS });
  const fingerprint = exit?.code === 0 ? parseFingerprint(stdout.toString('utf8')) : undefined;
  if (fingerprint === undefined) throw new Error(`ssh-keygen -l gave no fingerprint: ${stderr.toString('utf8').trim().slice(0, 512)}`);
  return fingerprint;
}

// ssh tries PreferredAuthentications in order, so a list asking for a password before publickey, or without it, would prompt
// on every connect while the verify call, which forces publickey, passed.
function promptsBeforeKey(preferred: string): boolean {
  const methods = preferred.split(',');
  const key = methods.indexOf('publickey');
  return key < 0 || methods.slice(0, key).some((method) => method === 'password' || method === 'keyboard-interactive');
}

// ssh's own order (sshconnect2.c) while PreferredAuthentications is unset, which `ssh -G` then leaves out of its output
const SSH_DEFAULT_PREFERRED_AUTHENTICATIONS = 'gssapi-with-mic,publickey,keyboard-interactive,password';

// What `ssh -G` prints, resolved from the saved options and the user's config; undefined, logged, when ssh cannot tell.
async function sshConfig(deps: KeySetupDeps, target: Pick<KeySetupTarget, 'destination' | 'configFile'>, resolveSsh: () => Promise<string | undefined>): Promise<string | undefined> {
  try {
    const ssh = await resolveSsh();
    if (ssh === undefined) return undefined;
    const { code, stdout, stderr } = await deps.sshQuery(ssh, buildSshConfigQueryArgs(target.destination, target.configFile), QUERY_TIMEOUT_MS);
    if (code === 0) return stdout;
    deps.log(`[ssh] ssh -G exited ${String(code)}: ${stderr.trim().slice(0, 2000)}`);
  } catch (err) {
    deps.log(`[ssh] ssh -G did not run: ${messageOf(err)}`);
  }
  return undefined;
}

// PreferredAuthentications as `ssh -G` resolves it; undefined when ssh cannot tell.
async function preferredAuthentications(deps: KeySetupDeps, target: Pick<KeySetupTarget, 'destination' | 'configFile'>, ssh: string): Promise<string | undefined> {
  const config = await sshConfig(deps, target, async () => ssh);
  if (config === undefined) return undefined;
  return /^preferredauthentications[ \t]+(\S+)\r?$/im.exec(config)?.[1] ?? SSH_DEFAULT_PREFERRED_AUTHENTICATIONS;
}

/** The user ssh signs in to the host as, as `ssh -G` resolves it; undefined when ssh cannot tell. */
export async function sshUser(deps: KeySetupDeps, target: Pick<KeySetupTarget, 'destination' | 'configFile'>): Promise<string | undefined> {
  const config = await sshConfig(deps, target, deps.resolveSsh);
  return config === undefined ? undefined : /^user[ \t]+(\S+)\r?$/im.exec(config)?.[1];
}

/** Thrown by KeySetupTarget.install when the host's connection closed before the daemon answered. */
export class HostNotConnectedError extends Error {
  override readonly name = 'HostNotConnectedError';
}

// ssh -v's stderr lines that may leave the check, for Show log and main's log alike: an environment line and every line up to
// ssh's next debug line dropped, a command's text hidden. Lines break at \r\n, \r and \n, as the editor breaks them.
function shownLines(stderr: string): string[] {
  const lines = stderr.split(/\r\n|\r|\n/);
  if (lines.at(-1) === '') lines.pop();
  const shown: string[] = [];
  let inValue = false;
  for (const line of lines) {
    if (inValue && !SSH_DEBUG_LINE.test(line)) continue;
    inValue = ENVIRONMENT_LINE.test(line);
    if (inValue) continue;
    const command = COMMAND_LINE.exec(line);
    shown.push(command ? `${command[0]} (hidden)` : line.replace(FAILED_COMMAND, '(hidden)'));
  }
  return shown;
}

// Show log's copy of the check: the last MAX_STDERR_TAIL_CHARS of its shown lines, starting at a whole line.
function checkOutputOf(stderr: string): string {
  const text = shownLines(stderr).map((line) => `${line}\n`).join('');
  if (text.length <= MAX_STDERR_TAIL_CHARS) return text;
  const start = text.length - MAX_STDERR_TAIL_CHARS;
  return text[start - 1] === '\n' ? text.slice(start) : text.slice(text.indexOf('\n', start) + 1);
}

// What main's on-disk log keeps of the check (OWASP Logging Cheat Sheet): the exit and the lines classifySshStderr reads as
// ssh's own failure, on one log line, never a banner, debug line or child's output.
function checkLogLine(exit: RunOutput['exit'], stderr: string): string {
  const said = shownLines(stderr).filter((line) => classifySshStderr(line) !== undefined).join(' | ').slice(-MAX_LOG_CHARS);
  return `[ssh] the passwordless check exited ${exitText(exit)}${said === '' ? '' : `: ${said}`}`;
}

const exitOf = (exit: RunOutput['exit']): CheckOutput['exit'] => (exit === null ? null : (exit.code ?? exit.signal));

// refused: the host's own sshd denied the key; unanswered: anything else that kept the check from its answer, the check not
// having run included, params as verifyUnanswered carries them
type Verified =
  | { readonly verdict: 'passed' | 'refused'; readonly check: CheckOutput }
  | { readonly verdict: 'unanswered'; readonly params: Readonly<Record<string, string>>; readonly check?: CheckOutput };

// What a check that did not pass says, read from the lines shownLines lets out, so no environment value forges a denial.
function failedCheck(check: CheckOutput, stderr: string): Verified {
  const said = classifySshStderr(shownLines(stderr).join('\n'));
  const hop = said?.params['hop'];
  if (said?.code === 'permissionDenied' && hop === undefined) return { verdict: 'refused', check };
  const cause = said?.code ?? (check.exit === null ? 'timedOut' : undefined);
  return { verdict: 'unanswered', params: hop !== undefined ? { hop } : cause !== undefined ? { cause } : {}, check };
}

// The check, under a background askpass registration: a jump host's question is answered cancel, never shown elsewhere.
async function verifies(deps: KeySetupDeps, target: KeySetupTarget, ssh: string, file: string): Promise<Verified> {
  let registration: AskpassRegistration | undefined;
  try {
    registration = await (await deps.askpass()).register('background', 'ssh passwordless check');
    const env = sshCallEnv(deps.env, registration.env, await deps.sshVersion(ssh));
    const args = buildSshVerifyArgs(target.destination, target.configFile, sshPercentLiteral(file));
    const { exit, stderr } = await deps.run({ file: ssh, args, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }, { timeoutMs: VERIFY_TIMEOUT_MS });
    const text = stderr.toString('utf8');
    const check: CheckOutput = { exit: exitOf(exit), output: checkOutputOf(text) };
    if (exit?.code === 0) return { verdict: 'passed', check };
    deps.log(checkLogLine(exit, text));
    return failedCheck(check, text);
  } catch (err) {
    deps.log(`[ssh] the passwordless check did not run: ${messageOf(err)}`);
    return { verdict: 'unanswered', params: {} };
  } finally {
    registration?.dispose();
  }
}

// The failure of a check the host's sshd refused: what StrictModes refuses when the daemon named it, else whether it looked.
function verifyFailure(unsafePath: UnsafePath | undefined, namesUnsafePath: boolean, log: (line: string) => void): PasswordlessFailure {
  if (unsafePath?.problem === 'owner') return { code: 'unsafeOwner', params: { path: unsafePath.path } };
  if (unsafePath?.problem === 'writable') {
    const rootOwned = unsafePath.rootOwned === true;
    const params = { path: unsafePath.path, ...(rootOwned ? { owner: 'root' } : {}) };
    try {
      return { code: 'unsafeWritable', params: { ...params, command: `${rootOwned ? 'sudo ' : ''}chmod go-w ${shellQuote(unsafePath.path)}` } };
    } catch (err) {
      if (!(err instanceof StageParameterError)) throw err;
      log(`[ssh] no chmod command for ${JSON.stringify(unsafePath.path)}: ${err.message}`);
      return { code: 'unsafeWritable', params };
    }
  }
  return { code: namesUnsafePath ? 'verifyRefused' : 'verifyFailed', params: {} };
}

// what a kept line's file is called while no install or removal named it
const UNNAMED_KEYS_FILE = 'authorized_keys';

/**
 * One old line through ssh.removeAuthorizedKey: the record drops it only when the daemon answered removed or absent for the
 * file the line went into, or for the one it edits when the record names none.
 */
export async function removeOldLine(deps: Pick<KeySetupDeps, 'clientName' | 'log'>, target: Pick<KeySetupTarget, 'canRemove' | 'remove' | 'lineRemoved'>, { key, line }: OldLine): Promise<PasswordlessRemoval> {
  const kept = (code: Extract<PasswordlessRemoval, { readonly outcome: 'kept' }>['code'], reason?: string, answered?: string): PasswordlessRemoval => ({ key, file: line.file ?? (answered || UNNAMED_KEYS_FILE), outcome: 'kept', code, ...(reason !== undefined ? { reason } : {}) });
  const named = line.file ?? UNNAMED_KEYS_FILE;
  if (!target.canRemove) {
    deps.log(`[ssh] the host's Damocles server does not serve ssh.removeAuthorizedKey, so the ${key} key line stays in ${named}`);
    return kept('unsupported');
  }
  let answer: RemoveKeyResult;
  try {
    answer = await target.remove(`${line.entry} damocles@${keyCommentName(deps.clientName)}`);
  } catch (err) {
    deps.log(`[ssh] removing the ${key} key line from ${named} failed: ${messageOf(err)}`);
    return kept(err instanceof HostNotConnectedError ? 'notConnected' : 'removeFailed');
  }
  if (answer.result === 'failed') {
    deps.log(`[ssh] the ${key} key line stays in ${named}: ${answer.code}${answer.reason !== undefined ? ` (${answer.reason})` : ''}`);
    return kept(answer.code, answer.reason, answer.path);
  }
  if (line.file !== undefined && answer.path !== line.file) {
    deps.log(`[ssh] the ${key} key line stays in ${line.file}: the Damocles server answered ${answer.result} for ${answer.path}`);
    return { key, file: line.file, outcome: 'kept', code: 'otherFile', other: answer.path };
  }
  deps.log(`[ssh] ${answer.result === 'removed' ? 'removed the' : 'found no'} ${key} key line in ${answer.path}`);
  try {
    await target.lineRemoved({ key, line });
  } catch (err) {
    deps.log(`[ssh] the host store kept the ${key} key line although it is gone: ${messageOf(err)}`);
  }
  return { key, file: answer.path, outcome: answer.result };
}

/** Generate, install, verify; each step reports running, then done or failed with a code. Then each older key line goes. */
export async function setUpPasswordless(deps: KeySetupDeps, target: KeySetupTarget): Promise<KeySetupOutcome> {
  const failed = (step: PasswordlessStep, code: PasswordlessFailureCode, params: Readonly<Record<string, string>> = {}): KeySetupOutcome => {
    target.progress(step, 'failed', { code, params });
    return { result: { ok: false, step, code, params } };
  };
  target.progress('generate', 'running');
  let ssh: string | undefined;
  try {
    ssh = await deps.resolveSsh();
  } catch (err) {
    deps.log(`[ssh] finding ssh for passwordless login failed: ${messageOf(err)}`);
    return failed('generate', 'configUnreadable');
  }
  if (ssh === undefined) {
    deps.log('[ssh] no ssh on this computer for passwordless login');
    return failed('generate', 'configUnreadable');
  }
  const preferred = await preferredAuthentications(deps, target, ssh);
  if (preferred === undefined) return failed('generate', 'configUnreadable');
  if (promptsBeforeKey(preferred)) return failed('generate', 'publickeyNotPreferred');
  let file: string;
  let publicKey: string;
  let fingerprint: string;
  try {
    const keygen = await deps.resolveKeygen();
    if (keygen === undefined) {
      deps.log('[ssh] no ssh-keygen on this computer');
      return failed('generate', 'keygenFailed');
    }
    file = hostKeyFile(deps.folder, target.hostId);
    await withPair(file, () => ensureKey(deps, target, keygen, file));
    publicKey = (await fs.readFile(`${file}.pub`, 'utf8')).trim();
    fingerprint = await fingerprintOf(deps, keygen, `${file}.pub`);
  } catch (err) {
    deps.log(`[ssh] the passwordless key: ${messageOf(err)}`);
    return failed('generate', err instanceof OldKeysFull ? 'oldKeysFull' : 'keygenFailed');
  }
  if (!DAMOCLES_PUBLIC_KEY.test(publicKey)) {
    deps.log(`[ssh] ${file}.pub is not a Damocles ed25519 key line`);
    return failed('generate', 'keygenFailed');
  }
  target.progress('generate', 'done');
  const entry = entryOf(publicKey);
  const { installedKey: own, retiredKeys = [], sharedInstalledKey: shared } = target.held;
  // an own key of another entry was retired before this one was made
  const old = oldLinesOf({ ...target.held, retiredKeys: own !== undefined && own.entry !== entry ? [...retiredKeys, ...linesOf(own)] : retiredKeys }, entry);
  const unrecorded = shared === undefined && target.unrecordedShared !== undefined && target.unrecordedShared.entry !== entry ? target.unrecordedShared : undefined;
  const removeKey = unrecorded !== undefined ? 'shared' : old[0]?.key;
  target.removal(removeKey !== undefined ? { key: removeKey, state: 'pending' } : undefined);

  target.progress('install', 'running');
  if (!target.canInstall) {
    deps.log('[ssh] the host\'s Damocles server does not serve ssh.installAuthorizedKey');
    return failed('install', 'unsupported');
  }
  await target.recordInstalled({ fingerprint, entry });
  let installed: InstallKeyResult;
  try {
    installed = await target.install(publicKey);
  } catch (err) {
    deps.log(`[ssh] installing the key failed: ${messageOf(err)}`);
    return failed('install', err instanceof HostNotConnectedError ? 'notConnected' : 'installFailed');
  }
  if (installed.result === 'failed') {
    // the line is in the file aclFailed names
    if (installed.code === 'aclFailed') await target.recordInstalled({ fingerprint, entry, file: installed.path });
    return failed('install', installed.code, { path: installed.path });
  }
  target.progress('install', 'done');
  await target.recordInstalled({ fingerprint, entry, file: installed.path });
  const unsafePath = target.namesUnsafePath ? installed.unsafePath : undefined;
  const reply: InstalledReply = { result: installed.result, path: installed.path, ...(unsafePath !== undefined ? { unsafePath } : {}) };
  // only the slot names the shared line once ssh is given the own key, so with none the run ends here: the record stays on the
  // shared key, by which the next setup finds the line again
  if (unrecorded !== undefined) {
    const line: InstalledKey = { ...unrecorded, file: installed.path };
    try {
      await target.recordShared?.(line);
    } catch (err) {
      deps.log(`[ssh] the shared key's line in ${installed.path} could not be recorded, so the setup stops: ${messageOf(err)}`);
      return { ...failed('install', 'recordFailed', { path: installed.path, reason: messageOf(err) }), installed: reply };
    }
    old.unshift({ key: 'shared', line });
  }

  target.progress('verify', 'running');
  const verified = await verifies(deps, target, ssh, file);
  const ran = { installed: reply, ...(verified.check !== undefined ? { check: verified.check } : {}) };
  if (verified.verdict === 'unanswered') return { ...failed('verify', 'verifyUnanswered', verified.params), ...ran };
  if (verified.verdict === 'refused') {
    const failure = verifyFailure(unsafePath, target.namesUnsafePath, deps.log);
    return { ...failed('verify', failure.code, failure.params), ...ran };
  }
  if (unsafePath !== undefined) {
    const { path: unsafe, problem, mode } = unsafePath;
    deps.log(`[ssh] the passwordless check passed although sshd's StrictModes would refuse ${unsafe}: ${problem} (mode ${mode.toString(8).padStart(4, '0')})`);
  }
  target.progress('verify', 'done');
  await target.recordPasswordless(file);
  if (removeKey === undefined) return { result: { ok: true }, identityFile: file, ...ran };
  if (target.canRemove) target.removal({ key: removeKey, state: 'running' });
  const removals: PasswordlessRemoval[] = [];
  for (const line of old) removals.push(await removeOldLine(deps, target, line));
  target.removal({ key: removeKey, state: removals.every((removal) => removal.outcome !== 'kept') ? 'done' : 'unfinished' });
  return { result: { ok: true, removals }, identityFile: file, ...ran };
}
