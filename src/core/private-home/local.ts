// This computer's own ~/.damocles (D10, D15 to D17, D21, D25): the launch check, and the same classify, privatize and repair
// stages a host runs, started here through the process launcher. Desktop main and the VS Code extension run them.
import { constants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { DAMOCLES_HOME_DIR } from '../paths';
import { damoclesSecretEntries } from '../damocles-secrets';
import { windowsSystemDirectory } from '../executable-path';
import { launchedTool, userSid, type ToolRunner } from '../owner-only-acl';
import { processLauncher } from '../process-launcher';
import { macosAclTool, POSIX_SHELL, windowsPowerShell, windowsSystemTool } from '../system-tools';
import { PROVIDER_ID, type ExposedSecret } from '../../shared/exposed-secrets';
import { forgetFilledHome, homeFilledAtCreation } from './create-home';
import { buildPosixClassify, buildPosixPrivatize, buildWindowsClassify, buildWindowsPrivatize, buildWindowsTopCheck, classifyOutcome, privatizeOutcome, type HomeEvidence, type PrivatizeOutcome } from './privatize';
import { buildPosixRepair, buildWindowsRepair, repairLine, repairOutcome, type RepairMove, type RepairOutcome } from './repair';
import { plannedMove } from './repair-history';
import { exposedLogLine, repairLogLine } from './repair-log';
import { stageLineReader, type FixedStageResult } from './stage-lines';
import { aclIsPrivate, mayBeNobody, savedDescriptor } from './windows-acl';
import { stageFrame, WINDOWS_STAGE0_SCRIPT } from './windows-stage0';

export interface HomeDeps {
  // the Damocles home, named .damocles; the stages find it in its parent, which they get as HOME and USERPROFILE
  readonly folder?: string;
  readonly log: (line: string) => void;
  readonly run?: ToolRunner;
  // runs a stage in place of this computer's shell (the desktop e2e hooks)
  readonly stage?: (script: string, onLine?: (line: string) => void) => Promise<FixedStageResult>;
}

// open: another account can read or change the folder; evidence is absent when no stage could look. pending: the marker of a
// repair that is still needed, with the other machines it names, which ran Damocles from a shared home then.
export type HomeFinding =
  | { readonly kind: 'open'; readonly folder: string; readonly exposure: 'read' | 'write'; readonly evidence?: HomeEvidence }
  | { readonly kind: 'pending'; readonly folder: string; readonly hosts: readonly string[] };

// Must match the repair stages' marker, and the lines of it stage 1's repair_hosts takes.
const MARKER = ['server', 'repair-pending'] as const;
const MARKER_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const MAX_MARKER_HOSTS = 8;
const MAX_MARKER_BYTES = 4096;
const MAX_AUTH_BYTES = 1024 * 1024;

const folderOf = (deps: HomeDeps): string => deps.folder ?? DAMOCLES_HOME_DIR;
const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const exists = (file: string): Promise<boolean> => fs.stat(file).then(() => true, (err: unknown) => !isMissing(err));

/**
 * Whether only this user can reach ~/.damocles, by its top folder alone, as the stages' folder_private and
 * Test-DamoclesFolderPrivate judge it: one stat, plus one `ls -led` on macOS, or one `icacls /save` on Windows, which saves no
 * owner. Only a folder that entries of accounts nobody may have keep from being private costs a stage there, which can tell.
 * False when it cannot tell, which leaves the answer to the classification.
 */
export async function homeIsPrivate(deps: HomeDeps): Promise<boolean> {
  const folder = folderOf(deps);
  const run = deps.run ?? launchedTool;
  try {
    if (process.platform === 'win32') {
      // icacls reads a junction's own ACL, which says nothing of the folder it leads to, and a plain file's, whose descriptor does
      // not say it is none
      const reached = await fs.realpath(folder);
      if (!(await fs.stat(reached)).isDirectory()) return false;
      const descriptor = await windowsDescriptor(reached, run);
      if (descriptor === undefined) {
        deps.log(`[home] icacls did not save the ACL of ${folder}`);
        return false;
      }
      const user = await userSid(run);
      if (aclIsPrivate(descriptor, user)) return true;
      if (!aclIsPrivate(descriptor, user, mayBeNobody)) return false;
      const { lines, code } = await runLocalStage(buildWindowsTopCheck(), deps);
      return classifyOutcome(lines, code) === 'private';
    }
    const stat = await fs.stat(folder);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return false;
    if (process.platform !== 'darwin') return true;
    const { code, stdout } = await run(macosAclTool('ls'), ['-led', await fs.realpath(folder)]);
    return code === 0 && !/^ *\d+: .* allow /m.test(stdout);
  } catch (err) {
    deps.log(`[home] checking ${folder} failed: ${errorText(err)}`);
    return false;
  }
}

async function windowsDescriptor(folder: string, run: ToolRunner): Promise<string | undefined> {
  const saved = path.join(os.tmpdir(), `damocles-acl-${randomUUID()}`);
  try {
    const { code } = await run(windowsSystemTool('icacls'), [folder, '/save', saved, '/q']);
    return code === 0 ? savedDescriptor(await fs.readFile(saved)) : undefined;
  } finally {
    await fs.rm(saved, { force: true });
  }
}

// The other machines a repair's marker names; undefined without a marker. Another machine on a shared home may have written it, so
// only the lines stage 1 would take are read.
async function pendingRepair(folder: string): Promise<readonly string[] | undefined> {
  const marker = path.join(folder, ...MARKER);
  try {
    await fs.lstat(marker);
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  const text = (await readBounded(marker, MAX_MARKER_BYTES).catch(() => undefined)) ?? '';
  const own = os.hostname();
  return text.split(/\r?\n/).filter((line) => MARKER_HOST.test(line) && line !== own).slice(0, MAX_MARKER_HOSTS);
}

// A regular file's text within max bytes, on POSIX never through a link; undefined for anything else.
async function readBounded(file: string, max: number): Promise<string | undefined> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    return stat.isFile() && stat.size <= max ? await handle.readFile('utf8') : undefined;
  } finally {
    await handle.close();
  }
}

/**
 * The launch check: undefined while ~/.damocles is missing or private. The classification runs only when homeIsPrivate says no;
 * an open folder no stage could classify counts as readable, since its repair classifies it again before it changes anything.
 */
export async function checkDamoclesHome(deps: HomeDeps): Promise<HomeFinding | undefined> {
  const folder = folderOf(deps);
  try {
    await fs.stat(folder);
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  if (!homeFilledAtCreation(folder) && (await homeIsPrivate(deps))) {
    const hosts = await pendingRepair(folder);
    return hosts === undefined ? undefined : { kind: 'pending', folder, hosts };
  }
  const found = await classifyHome(deps).catch((err: unknown) => {
    deps.log(`[home] classifying ${folder} failed: ${errorText(err)}`);
    return undefined;
  });
  if (found === 'private') return undefined;
  if (found === undefined) return { kind: 'open', folder, exposure: 'read' };
  deps.log(`[home] ${folder} is open to other accounts (${found.exposure}): ${found.entry}, ${found.access} by ${found.whoKind} ${found.whoName}${found.acl === 1 ? ' (ACL)' : ''}`);
  if (found.exposure === 'write' && homeFilledAtCreation(folder)) await markPending(folder, deps.log);
  return { kind: 'open', folder, exposure: found.exposure, evidence: found };
}

// Only the process that made a home knows that another account filled it meanwhile, so the repair's marker says so to the next one
// and to every stage 1. Whatever that account left at `server` (a link, a file, a folder of its own) is set aside first, as the
// write stage does, so it neither keeps the marker out nor decides where it goes.
async function markPending(folder: string, log: HomeDeps['log']): Promise<void> {
  const server = path.join(folder, MARKER[0]);
  const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? '';
  // false when the server folder there refuses it; one marked already stays as it is
  const mark = (): Promise<boolean> => fs.writeFile(path.join(folder, ...MARKER), '', { flag: 'wx', mode: 0o600 }).then(() => true, (err: unknown) => {
    if (['EACCES', 'EPERM'].includes(codeOf(err))) return false;
    if (codeOf(err) === 'EEXIST') return true;
    throw err;
  });
  try {
    const there = await fs.lstat(server).catch((err: unknown) => {
      if (isMissing(err)) return undefined;
      throw err;
    });
    // Windows shows no owner here, so there the refused write tells another account's folder
    const own = there?.isDirectory() === true && (process.getuid === undefined || there.uid === process.getuid());
    if (own && (await mark())) return;
    if (there !== undefined) await fs.rename(server, path.join(folder, `.server-aside-${randomUUID()}`));
    await fs.mkdir(server, { mode: 0o700 });
    if (!(await mark())) throw new Error(`${server} refused the marker`);
  } catch (err) {
    log(`[home] marking ${folder} for its repair failed: ${errorText(err)}`);
  }
}

/**
 * Whether ~/.damocles needs no repair any more, as the write stage's `already` judges it: private, unmarked, and nothing in it
 * another account may change or, on Windows, read. Another app's repair may have ended since this one's check, and starting that
 * fresh folder fresh would move it aside too. The classification runs only once the top and the marker pass.
 */
export async function homeIsRepaired(deps: HomeDeps): Promise<boolean> {
  const folder = folderOf(deps);
  if (homeFilledAtCreation(folder) || !(await homeIsPrivate(deps)) || (await pendingRepair(folder)) !== undefined) return false;
  const found = await classifyHome(deps);
  if (found === undefined || found === 'private') return found === 'private';
  // on Windows every account may pass the closed top to an entry inside that grants it something (bypass traverse checking)
  return process.platform !== 'win32' && found.exposure === 'read';
}

/** What another account could do in ~/.damocles and the first entry that shows it, or 'private'; undefined when the stage did not say. */
export async function classifyHome(deps: HomeDeps): Promise<HomeEvidence | 'private' | undefined> {
  const { lines, code } = await runLocalStage(process.platform === 'win32' ? buildWindowsClassify() : buildPosixClassify(), deps);
  return classifyOutcome(lines, code);
}

/** The names of Damocles' SSH private keys in ~/.damocles, as the stages take them. */
export async function damoclesSshKeyFiles(folder: string = DAMOCLES_HOME_DIR): Promise<string[]> {
  const names = await fs.readdir(path.join(folder, 'ssh')).catch(() => []);
  return names.filter((name) => name.startsWith('id_ed25519') && !name.endsWith('.pub')).sort();
}

/**
 * The read repair (D16): makes ~/.damocles private and deletes each secret another account could read. Nothing stops, so on
 * Windows a running program (the agent's browser) can keep one open; the next run deletes what an earlier one could not.
 */
export async function privatizeHome(deps: HomeDeps): Promise<PrivatizeOutcome> {
  const folder = folderOf(deps);
  const secrets = damoclesSecretEntries();
  const providers = await signInsOf(folder);
  deps.log(`[repair] making ${folder} private`);
  const { lines, code } = await runLocalStage(process.platform === 'win32' ? buildWindowsPrivatize({ secrets }) : buildPosixPrivatize({ secrets }), deps);
  const outcome = privatizeOutcome(lines, code, secrets);
  const exposed = withProviders(outcome.exposed ?? [], providers);
  for (const item of exposed) deps.log(`[repair] ${exposedLogLine(item)}`);
  if (outcome.ok) {
    // the stage's word is checked: a folder that is still open is no success, and one that is not there needs none
    if ((await homeIsPrivate(deps)) || !(await exists(folder))) return { ok: true, exposed };
    return { ok: false, code: 'notMadePrivate', params: { folder, reason: '', cause: 'stillOpen' }, exposed };
  }
  deps.log(`[repair] the stage failed: ${outcome.code} ${JSON.stringify(outcome.params)}`);
  const kept = withProviders(outcome.kept ?? [], providers);
  for (const item of kept) deps.log(`[repair] ${exposedLogLine(item, true)}`);
  return { ...outcome, ...(exposed.length > 0 ? { exposed } : {}), ...(kept.length > 0 ? { kept } : {}) };
}

// planned: the move a stage had named when its process was lost, not found done
export type LocalRepairOutcome = RepairOutcome & { readonly planned?: RepairMove };

/**
 * The write repair (D17, D25): ends this computer's Damocles servers, makes ~/.damocles private and moves it aside, leaving a
 * fresh private one. The caller first ends whatever it runs from the folder: on Windows an open file or a working folder in it
 * stops the move.
 */
export async function quarantineHome(deps: HomeDeps): Promise<LocalRepairOutcome> {
  const secrets = damoclesSecretEntries();
  const target = process.platform === 'win32' ? 'win32' : 'posix';
  const providers = await signInsOf(folderOf(deps));
  deps.log(`[repair] starting ${folderOf(deps)} fresh`);
  const { lines, code } = await runLocalStage(target === 'win32' ? buildWindowsRepair({ secrets }) : buildPosixRepair({ secrets }), deps, (raw) => {
    const line = repairLine(raw, secrets);
    const text = line === undefined ? undefined : line.kind === 'step' ? `step ${line.step}` : repairLogLine(line);
    if (text !== undefined) deps.log(`[repair] ${text}`);
  });
  const outcome = repairOutcome(lines, code, target, secrets);
  if (!outcome.ok) deps.log(`[repair] the stage failed: ${outcome.code} ${JSON.stringify(outcome.params)}`);
  const lost = !outcome.ok && outcome.code === 'stageFailed' && outcome.quarantine === undefined ? plannedMove(lines, target, secrets) : undefined;
  const planned = lost && { ...lost, left: withProviders(lost.left, providers) };
  // the server folder goes last where the entries move one by one (`<prefix>-*`), so its new name proves the whole move
  const moved = planned !== undefined && (await exists(planned.quarantine.replace(/\*$/, 'server')));
  // what another account put in the folder as it was made moved aside with it, or another app repaired the folder
  if (outcome.ok || outcome.quarantine !== undefined || moved) forgetFilledHome(folderOf(deps));
  return {
    ...outcome,
    ...(outcome.left !== undefined ? { left: withProviders(outcome.left, providers) } : {}),
    ...(moved ? planned : planned && { planned }),
  };
}

// The sign-ins and API keys pi's auth.json names, read before a stage deletes or moves it: with no installed server's Node here,
// the POSIX stages name the file alone.
async function signInsOf(folder: string): Promise<readonly ExposedSecret[]> {
  const entry = damoclesSecretEntries().find(({ kind }) => kind === 'piAuth')!.path;
  try {
    const auth: unknown = JSON.parse((await readBounded(path.join(folder, ...entry.split('/')), MAX_AUTH_BYTES)) ?? 'null');
    if (typeof auth !== 'object' || auth === null) return [];
    return Object.entries(auth).flatMap(([provider, value]: [string, unknown]): ExposedSecret[] => {
      const type = typeof value === 'object' && value !== null && 'type' in value ? value.type : undefined;
      if ((type !== 'oauth' && type !== 'api_key') || !PROVIDER_ID.test(provider)) return [];
      return [{ secret: type === 'oauth' ? 'signIn' : 'apiKey', entry, provider }];
    });
  } catch {
    return [];
  }
}

// Beside providers the stage named itself, the file stands for the rest of them, past its limit.
const withProviders = (items: readonly ExposedSecret[], providers: readonly ExposedSecret[]): readonly ExposedSecret[] =>
  providers.length === 0 || items.some(({ provider }) => provider !== undefined) ? items : items.flatMap((item) => (item.secret === 'piAuth' ? providers : [item]));

/**
 * Runs a stage on this computer, its working folder outside ~/.damocles, and settles once it ended, with a null code when its
 * process was lost; rejects when it did not start. POSIX: `sh -s` reads the script from stdin; it reads a brace group whole
 * before it runs it, and the group's own stdin is empty, so no tool in it reads the script.
 */
async function runLocalStage(script: string, deps: HomeDeps, onLine?: (line: string) => void): Promise<FixedStageResult> {
  if (deps.stage) return deps.stage(script, onLine);
  const windows = process.platform === 'win32';
  const child = processLauncher().launch({
    ...(windows
      ? { file: windowsPowerShell(), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_STAGE0_SCRIPT, 'utf16le').toString('base64')], cwd: windowsSystemDirectory() }
      : { file: POSIX_SHELL, args: ['-s'], cwd: '/' }),
    env: stageEnvironment(path.dirname(folderOf(deps))),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdout = stageLineReader({ log: (line) => deps.log(`[repair] ${line}`), onLine });
  // the stage's own log lines, which hold no status line
  const stderr = stageLineReader({ log: (line) => deps.log(line.replace(/^stage output: /, '')) });
  child.onData('stdout', (chunk) => stdout.push(chunk));
  child.onData('stderr', (chunk) => stderr.push(chunk));
  // a stage that ended early closes the pipe, and its exit says why
  child.write(windows ? stageFrame(script) : `{\n${script}\n} </dev/null\n`)
    .then(() => child.end(), (err: unknown) => deps.log(`[repair] writing the stage failed: ${errorText(err)}`));
  const started = child.pid.then(() => true, () => false);
  const code = await Promise.all([child.exited, child.closed]).then(([exit]) => exit.code, async (err: unknown) => {
    if (!(await started)) throw err;
    deps.log(`[repair] the stage's process was lost: ${errorText(err)}`);
    return null;
  });
  return { code, lines: stdout.lines };
}

function stageEnvironment(home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
  // the module path PowerShell 7 hands its children names modules Windows PowerShell cannot load
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'PSMODULEPATH') delete env[name];
  return env;
}
