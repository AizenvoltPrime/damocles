// Real shells for the stage tests: a POSIX sh (Git for Windows' sh on Windows) and PowerShell (Windows PowerShell 5.1 on
// Windows, pwsh elsewhere when installed). Scripts run from files, so no argument quoting sits between a test and the shell.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll } from 'vitest';
import { processLauncher, runProcess, type RunOutput, type SpawnSpec } from '../../../../../core/process-launcher';
import { findBash, findPwsh, windowsPowerShell } from '../../../../../core/system-tools';
import { parseStageLine, type StageMessage } from '../probe-parse';
import { WINDOWS_ADD_TYPE, WINDOWS_STDIO_SETUP } from '../stage0';
import POSIX_STAGE1 from '../stage1-posix.sh';
import WINDOWS_STAGE1 from '../stage1-windows.ps1';
import { stageDefinitions } from '../stage1';

/**
 * Runs a process with these exact stdin bytes, then closes stdin; runProcess writes a string input as UTF-8. With `paced`,
 * each later part goes in 64 KiB chunks a few ms apart, as a network delivers it, so the child's reads find an empty pipe.
 */
export async function runWithBytes(spec: SpawnSpec, input: Buffer, paced?: readonly Buffer[]): Promise<RunOutput> {
  const child = processLauncher().launch(spec);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.onData('stdout', (chunk) => stdout.push(chunk));
  child.onData('stderr', (chunk) => stderr.push(chunk));
  await child.write(input);
  for (const part of paced ?? []) {
    for (let at = 0; at < part.length; at += 64 * 1024) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      await child.write(part.subarray(at, at + 64 * 1024));
    }
  }
  child.end();
  const exit = await child.exited;
  await child.closed;
  return { exit, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

export async function posixShell(): Promise<string> {
  if (process.platform !== 'win32') return '/bin/sh';
  const bash = await findBash();
  if (bash === undefined) throw new Error('The stage tests need Git for Windows, whose sh runs the POSIX stage');
  return path.join(path.dirname(bash), 'sh.exe');
}

export async function powerShell(): Promise<string | undefined> {
  return process.platform === 'win32' ? windowsPowerShell() : findPwsh();
}

/** A path as both shells read it: forward slashes, which Git for Windows' sh and PowerShell accept. */
export const shellPath = (file: string): string => file.split(path.sep).join('/');

/** An install folder as the Windows stages spell it, with backslashes, also under pwsh off Windows, which reads both. */
export const windowsStagePath = (file: string): string => file.split(path.sep).join('\\');

// every folder a test file made, removed once its tests ran
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** The root of a drive this machine does not have, as an unplugged one leaves its paths. */
export function absentDrive(): string {
  const letter = [...'QXYJKVUWTR'].find((each) => !existsSync(`${each}:\\`));
  if (letter === undefined) throw new Error('every drive letter the tests may name is taken');
  return `${letter}:\\`;
}

function scriptFile(text: string, extension: string): string {
  const file = path.join(scratchDir('stage-script-'), `script${extension}`);
  writeFileSync(file, text);
  return file;
}

export async function runSh(script: string, input?: string): Promise<RunOutput> {
  const sh = await posixShell();
  return runProcess({ file: sh, args: [shellPath(scriptFile(script, '.sh'))], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, { timeoutMs: 60_000, ...(input !== undefined ? { input } : {}) });
}

// PowerShell 5.1 reads a script file without a BOM in the ANSI code page, so the file starts with one. It gets no PSModulePath
// and builds its default, unless psModulePath names one: the one PowerShell 7 sets, when the tests run under it, names modules
// 5.1 cannot load. This machine's own CODEX_HOME stays out too.
export async function runPowerShell(shell: string, script: string, input?: string, options: { readonly psModulePath?: string } = {}): Promise<RunOutput> {
  const env: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['PSMODULEPATH', 'CODEX_HOME'].includes(name.toUpperCase())));
  if (options.psModulePath !== undefined) env['PSModulePath'] = options.psModulePath;
  return runProcess(
    { file: shell, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile(`\uFEFF${script}`, '.ps1')], env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    { timeoutMs: 120_000, ...(input !== undefined ? { input } : {}) },
  );
}

/** The stage with line inserted right after the first line that is anchor, its indent aside; throws when no line is. */
export function insertAfter(stage: string, anchor: string, line: string): string {
  const lines = stage.split('\n');
  const at = lines.findIndex((each) => each.trim() === anchor.trim());
  if (at < 0) throw new Error(`the stage has no line ${anchor}`);
  return [...lines.slice(0, at + 1), line, ...lines.slice(at + 1)].join('\n');
}

/** POSIX stage 1's definitions, then `body`, which calls them. */
export function withPosixDefinitions(body: string): string {
  return `${stageDefinitions(POSIX_STAGE1)}\n${body}\n`;
}

// pwsh off Windows has no kernel32, so there stage 1 gets the console streams
const STDIO_SETUP = process.platform === 'win32' ? WINDOWS_STDIO_SETUP : [WINDOWS_ADD_TYPE, '$DamoclesIn = [Console]::OpenStandardInput()', '$DamoclesOut = [Console]::OpenStandardOutput()'];

/** Windows stage 1's definitions with the stdin and stdout streams stage 0 opens, then `body`. */
export function withWindowsDefinitions(body: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    ...STDIO_SETUP,
    stageDefinitions(WINDOWS_STAGE1),
    body,
    '',
  ].join('\n');
}

/** PowerShell giving `target` a protected DACL of the SDDL `aces`, in their order; SetFileSecurity writes them as given. */
export const protectedAcl = (target: string, aces: string): string => [
  "Add-Type -Namespace DamoclesTest -Name Sd -MemberDefinition '[DllImport(\"advapi32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetFileSecurity(string name, int info, byte[] sd);'",
  `$staleSd = New-Object Security.AccessControl.RawSecurityDescriptor "D:P${aces}"`,
  '$staleBytes = New-Object byte[] $staleSd.BinaryLength',
  '$staleSd.GetBinaryForm($staleBytes, 0)',
  `if (-not [DamoclesTest.Sd]::SetFileSecurity('${target}', 4, $staleBytes)) { throw 'SetFileSecurity failed' }`,
].join('\n');

/**
 * PowerShell giving folder `target` a protected DACL that holds an entry marked inherited (Users read) beside the user's own, as
 * a restored backup leaves one; the APIs that apply inheritance drop the mark.
 */
export const protectedStaleAce = (target: string): string =>
  protectedAcl(target, '(A;OICIID;0x1200a9;;;BU)(A;OICI;FA;;;$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))');

/**
 * PowerShell taking this user's right to read and change the permissions of the empty folder or the file `target`, as another
 * account's entry refuses them: an OWNER RIGHTS entry takes the owner's own. The rights `kept` let the test remove it.
 */
export const permissionsDenied = (target: string, kept = 'RD,RA,D,S'): string => [
  // /inheritance:r keeps every explicit entry and /grant:r one of other inheritance flags; one for Administrators, which an
  // elevated token gives what it makes where nothing is handed down, would let an elevated user in
  '/reset',
  `/inheritance:r /grant:r "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(${kept})" '*S-1-3-4:(${kept})'`,
].map((args) => `[void](& (Join-Path $env:SystemRoot 'System32\\icacls.exe') '${target}' ${args})`).join('\n');

/** PowerShell writing to stderr who owns the file `target`, for `ownerSaid`. */
export const sayOwner = (target: string): string => [
  `$ownerSid = (New-Object Security.AccessControl.FileSecurity('${target}', [Security.AccessControl.AccessControlSections]::Owner)).GetOwner([Security.Principal.SecurityIdentifier])`,
  "$ownerKind = @{ [Security.Principal.WindowsIdentity]::GetCurrent().User.Value = 'user'; 'S-1-5-32-544' = 'group' }[$ownerSid.Value]",
  '[Console]::Error.WriteLine("owner $ownerKind $($ownerSid.Translate([Security.Principal.NTAccount]).Value).")',
].join('\n');

/** The owner `sayOwner` wrote as a refusal's evidence names it: this user or, for a file an elevated token made, Administrators. */
export function ownerSaid(output: RunOutput): { readonly whoKind: string; readonly whoName: string } {
  const stderr = output.stderr.toString('utf8');
  const [, whoKind, whoName] = /^owner (user|group) (.+)\.\r?$/m.exec(stderr) ?? [];
  if (whoKind === undefined || whoName === undefined) throw new Error(`the file belongs to neither this user nor Administrators: ${stderr}`);
  return { whoKind, whoName };
}

/**
 * Accounts as Windows' permissions name them: `deleted` of this machine's own numbering and held by none, as a deleted account
 * leaves it, `guest` this machine's built-in one, which none can delete, and `foreign` another machine's or an unreachable domain's.
 */
export async function windowsAccounts(shell: string): Promise<{ readonly deleted: string; readonly guest: string; readonly foreign: string }> {
  // the built-in Administrator's SID shows the machine's, which the user's own may not: that may be a domain's
  const { stdout, stderr } = await runPowerShell(shell, "[Console]::Out.Write((Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=TRUE' | Where-Object { $_.SID -like '*-500' }).SID)");
  const machine = /^(S-1-5-21(?:-\d+){3})-500$/.exec(stdout.toString('utf8').trim())?.[1];
  if (machine === undefined) throw new Error(`this machine names no built-in Administrator: ${stderr.toString('utf8')}`);
  return { deleted: `${machine}-987654321`, guest: `${machine}-501`, foreign: 'S-1-5-21-1-2-3-4567' };
}

// the ACL of `target` alone, which Set-Acl would write with an audit list only an administrator may
const changedAcl = (target: string, change: string): string => [
  `$changedItem = Get-Item -LiteralPath '${target}' -Force`,
  `$changedAcl = New-Object Security.AccessControl.$(if ($changedItem.PSIsContainer) { 'Directory' } else { 'File' })Security('${target}', [Security.AccessControl.AccessControlSections]::Access)`,
  change,
  "if ($PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($changedItem, $changedAcl) } else { $changedItem.SetAccessControl($changedAcl) }",
].join('\n');

/** PowerShell granting account `sid` the .NET `rights` on `target`, or denying them, handed down or not; icacls refuses an account Windows does not know. */
export const grantSid = (target: string, sid: string, rights: string, handedDown = false, type: 'Allow' | 'Deny' = 'Allow'): string =>
  changedAcl(target, `$changedAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier '${sid}'), '${rights}', '${handedDown ? 'ContainerInherit, ObjectInherit' : 'None'}', 'None', '${type}')))`);

/** An account as Codex's Windows sandbox makes them up: four random numbers, which no machine or domain has. */
export const MADE_UP = 'S-1-5-21-1111111111-2222222222-3333333333-1234567890';

/**
 * A Windows stage's text as a computer joined to a domain or to Entra runs it, by `[from, to]` in its C#. The folders above `home` are
 * left out of who could change Codex's list, since a machine's %TEMP% may grant other accounts something; `home` has no short names.
 */
export const joinedAt = (home: string): readonly (readonly [string, string])[] => [
  ['role != 0 && role != 2', 'role < 99'],
  ['int others = Others(', `int others = at.Length < ${home.length} ? 0 : Others(`],
];

/**
 * PowerShell leaving what Codex leaves once it ran with the profile `home` as its workspace: its entry for the account it made up on
 * all of it, its list, and the deny entry that keeps its sandbox from changing the list.
 */
export const codexRanIn = (home: string, sid: string = MADE_UP): string => [
  `[void][IO.Directory]::CreateDirectory('${home}\\.codex')`,
  `[IO.File]::WriteAllText('${home}\\.codex\\cap_sid', '{"workspace":"${MADE_UP.replace(/\d+$/, '1')}","readonly":"${MADE_UP.replace(/\d+$/, '2')}","workspace_by_cwd":{"${home.toLowerCase().split('\\').join('/')}":"${sid}"}}')`,
  grantSid(home, sid, 'ReadAndExecute, Write, Delete', true),
  grantSid(`${home}\\.codex`, sid, 'Write, Delete, DeleteSubdirectoriesAndFiles', true, 'Deny'),
].join('\n');

/** PowerShell taking every explicit entry of account `sid` off `target`. */
export const revokeSid = (target: string, sid: string): string => changedAcl(target, `$changedAcl.PurgeAccessRules((New-Object Security.Principal.SecurityIdentifier '${sid}'))`);

/** Windows PowerShell as on a machine whose policy keeps paths past 260 characters off; PowerShell 7 reads them everywhere. */
export const SHORT_PATHS = "if ($PSEdition -ne 'Core') { [IO.File].Assembly.GetType('System.AppContextSwitches').GetField('_blockLongPaths', [Reflection.BindingFlags]'NonPublic, Static').SetValue($null, 1) }";

/** The stage messages on stdout, in order; lines without the marker are left out. */
export function stageMessages(output: RunOutput): StageMessage[] {
  return output.stdout.toString('utf8').split(/\r?\n/).flatMap((line) => {
    const message = parseStageLine(line);
    return message ? [message] : [];
  });
}
