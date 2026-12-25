import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runProcess } from '../../../../../core/process-launcher';
import { findPwsh, windowsSystemTool } from '../../../../../core/system-tools';
import type { ServerManifest } from '../../server-manifest-format';
import { parseStageLine, StageProtocolError } from '../probe-parse';
import { POSIX_STAGE0, stage1Frame, WINDOWS_ADD_TYPE, WINDOWS_STAGE0_SCRIPT, WINDOWS_STDIO_SETUP, windowsStage0 } from '../stage0';
import POSIX_TEMPLATE from '../stage1-posix.sh';
import WINDOWS_TEMPLATE from '../stage1-windows.ps1';
import { buildPosixStage1, buildWindowsStage1, stageDefinitions, validateInstallFolder } from '../stage1';
import REMOVE_POSIX from '../remove-posix.sh';
import REMOVE_WINDOWS from '../remove-windows.ps1';
import PRIVATIZE_POSIX from '../../../../../core/private-home/privatize-posix.sh';
import PRIVATIZE_WINDOWS from '../../../../../core/private-home/privatize-windows.ps1';
import REPAIR_POSIX from '../../../../../core/private-home/repair-posix.sh';
import REPAIR_WINDOWS from '../../../../../core/private-home/repair-windows.ps1';
import { MAX_STATUS_LINE_CHARS, STAGE_MARKER } from '../../../../../core/private-home';
import { buildPosixClassify, MAX_NAMED_PER_ENTRY } from '../../../../../core/private-home/privatize';
import { MAX_STAGE_LINES } from '../../../../../core/private-home/stage-lines';
import { damoclesSecretEntries } from '../../../../../core/damocles-secrets';
import { MAX_NAMED_WORKTREES } from '../../../../../core/private-home/repair';
import { KILL_GRACE_MS, LOCK_STALE_MS, SHUTDOWN_MAX_MS, TAKEOVER_STALE_MS } from '../../../../daemon/lock-timing';
import { posixShell, powerShell, runPowerShell, runWithBytes, scratchDir } from './shells';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const manifest: ServerManifest = {
  version: '3.7.0',
  protocolVersion: 1,
  published: true,
  packages: {
    'linux-x64': { file: 'damocles-server-3.7.0-linux-x64.tar.gz', sha256: sha('linux'), size: 76_500_000, serverVersion: '3.7.0+0123456789ab' },
    'alpine-arm64': { file: 'damocles-server-3.7.0-alpine-arm64.tar.gz', sha256: sha('alpine'), size: 70_000_000, serverVersion: '3.7.0+aaaaaaaaaaaa' },
    'win32-x64': { file: 'damocles-server-3.7.0-win32-x64.zip', sha256: sha('win'), size: 73_875_504, serverVersion: '3.7.0+bbbbbbbbbbbb' },
  },
};
const RELEASES = 'https://github.com/AizenvoltPrime/damocles/releases';

describe('stage 0', () => {
  it('is the fixed POSIX line carrying no user data', () => {
    expect(POSIX_STAGE0).toBe(`/bin/sh -c 'IFS= read -r n; s=$(PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin dd bs=1 count="$n" 2>/dev/null); eval "$s"'`);
  });

  it('is under cmd and a POSIX shell Windows PowerShell by its absolute path with the script as UTF-16LE base64, and under PowerShell the script itself', () => {
    const encoded = Buffer.from(WINDOWS_STAGE0_SCRIPT, 'utf16le').toString('base64');
    expect(windowsStage0('cmd')).toBe(`%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`);
    expect(windowsStage0('posix')).toBe(`"$SYSTEMROOT/System32/WindowsPowerShell/v1.0/powershell.exe" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`);
    expect(windowsStage0('powershell')).toBe(WINDOWS_STAGE0_SCRIPT);
    // modules load through PSModulePath, so it holds PowerShell's own before anything else runs; -ExecutionPolicy would replace
    // the session's own policy before the script could keep it for the stage's children
    expect(WINDOWS_STAGE0_SCRIPT.startsWith("$DamoclesInheritedModulePath=$env:PSModulePath;$env:PSModulePath=$PSHOME+'\\Modules';")).toBe(true);
    expect(WINDOWS_STAGE0_SCRIPT).toContain(";$DamoclesInheritedExecutionPolicy=$env:PSExecutionPolicyPreference;$env:PSExecutionPolicyPreference='Bypass';");
    // Win32-OpenSSH hands a PowerShell default shell the command inside double quotes
    expect(WINDOWS_STAGE0_SCRIPT).not.toMatch(/["\r\n]/);
  });

  // cmd refuses a longer line, the start sshd gives it included
  it('stays below cmd\'s line limit', () => {
    expect('"C:\\Windows\\System32\\cmd.exe" /c ""'.length + windowsStage0('cmd').length).toBeLessThan(8191);
  });

  it('frames stage 1 as its UTF-8 byte length on a line, then the bytes', () => {
    expect(stage1Frame('h\u00e9').toString('latin1')).toBe('3\nh\u00c3\u00a9');
  });

  it('runs an exact-length stage 1 under a real sh and leaves every byte after it on stdin', async () => {
    const sh = await posixShell();
    const input = Buffer.concat([stage1Frame("printf 'stage1:'; cat"), Buffer.from('after the stage')]);
    const { exit, stdout } = await runWithBytes({ file: sh, args: ['-c', POSIX_STAGE0], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, input);
    expect(exit?.code).toBe(0);
    expect(stdout.toString('utf8')).toBe('stage1:after the stage');
  });

  it('reads stage 1 with the system\'s dd, never one a folder first on the login PATH holds', async () => {
    const sh = await posixShell();
    const planted = mkdtempSync(path.join(os.tmpdir(), 'damocles-stage0-'));
    try {
      writeFileSync(path.join(planted, 'dd'), '#!/bin/sh\nprintf \'printf planted\'\n', { mode: 0o755 });
      const input = Buffer.concat([stage1Frame("printf 'stage1:'; cat"), Buffer.from('after')]);
      const env = { ...process.env, PATH: `${planted}${path.delimiter}${process.env['PATH'] ?? ''}` };
      const { exit, stdout } = await runWithBytes({ file: sh, args: ['-c', POSIX_STAGE0], env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, input);
      expect(exit?.code).toBe(0);
      expect(stdout.toString('utf8')).toBe('stage1:after');
    } finally {
      rmSync(planted, { recursive: true, force: true });
    }
  });
});

describe('Windows stage 0 under a real PowerShell', async () => {
  const shell = process.platform === 'win32' ? await powerShell() : undefined;
  // every byte value, then random bytes, echoed through stage 0's streams after stage 1 is read
  const payloadOf = (randomLength: number): Buffer => Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, index) => index)), randomBytes(randomLength)]);
  const echo = (length: number): string => [
    `$left = ${length}`,
    '$buffer = New-Object byte[] 65536',
    'while ($left -gt 0) { $read = $DamoclesIn.Read($buffer, 0, [Math]::Min($buffer.Length, $left)); if ($read -le 0) { exit 4 }; $DamoclesOut.Write($buffer, 0, $read); $left -= $read }',
    '$DamoclesOut.Flush()',
  ].join('\n');
  const run = async (args: string[], payload: Buffer, mode: 'pipe' | 'overlapped'): Promise<Buffer> => {
    const spec = { file: shell!, args, windowsHide: true, stdio: [mode, mode, 'pipe'] } as const;
    const { exit, stdout } = mode === 'pipe'
      ? await runWithBytes(spec, Buffer.concat([stage1Frame(echo(payload.length)), payload]))
      : await runWithBytes(spec, Buffer.alloc(0), [stage1Frame(echo(payload.length)), payload]);
    expect(exit?.code).toBe(0);
    return stdout;
  };
  const CMD_ARGS = windowsStage0('cmd').split(' ').slice(1);
  const POWERSHELL_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsStage0('powershell')];

  it.skipIf(shell === undefined)('passes every byte value through unchanged as cmd launches it (-EncodedCommand)', async () => {
    const payload = payloadOf(64 * 1024);
    expect((await run(CMD_ARGS, payload, 'pipe')).equals(payload)).toBe(true);
  });

  it.skipIf(shell === undefined)('passes every byte value through unchanged as a PowerShell default shell runs it (-Command)', async () => {
    const payload = payloadOf(64 * 1024);
    expect((await run(POWERSHELL_ARGS, payload, 'pipe')).equals(payload)).toBe(true);
  });

  // stage 0 loads only PowerShell's own modules and hands stage 1 the session's module path
  it.skipIf(shell === undefined)('keeps the session\'s module path for stage 1 and runs with PowerShell\'s own', async () => {
    const report = "$DamoclesOut.Write([Text.Encoding]::UTF8.GetBytes(\"$DamoclesInheritedModulePath|$env:PSModulePath\"), 0, [Text.Encoding]::UTF8.GetByteCount(\"$DamoclesInheritedModulePath|$env:PSModulePath\")); $DamoclesOut.Flush()";
    // Windows names are case-insensitive, so the inherited spelling goes before the planted one is set
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')), PSModulePath: 'C:\\planted\\Modules' };
    const { exit, stdout } = await runWithBytes({ file: shell!, args: CMD_ARGS, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, stage1Frame(report));
    expect(exit?.code).toBe(0);
    const [inherited, own] = stdout.toString('utf8').split('|');
    expect(inherited).toBe('C:\\planted\\Modules');
    expect(own).toMatch(/\\Modules$/);
    expect(own).not.toContain('planted');
  });

  // what Win32-OpenSSH runs for each default shell, in a home holding a planted powershell.exe, which cmd would find first
  it.skipIf(shell === undefined)('starts Windows PowerShell itself from the line cmd, a POSIX shell and PowerShell each run, not one in the current folder', { timeout: 60_000 }, async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'damocles-stage0-'));
    try {
      copyFileSync(path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'whoami.exe'), path.join(home, 'powershell.exe'));
      const payload = payloadOf(1024);
      const input = Buffer.concat([stage1Frame(echo(payload.length)), payload]);
      const sh = await posixShell();
      const lines: readonly (readonly [string, readonly string[], boolean?])[] = [
        [process.env['ComSpec'] ?? 'C:\\Windows\\System32\\cmd.exe', ['/d', '/s', '/c', `"${windowsStage0('cmd')}"`], true],
        [sh, ['-c', windowsStage0('posix')]],
        [shell!, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsStage0('powershell')]],
      ];
      for (const [file, args, verbatim] of lines) {
        const { exit, stdout } = await runWithBytes({ file, args, cwd: home, windowsHide: true, windowsVerbatimArguments: verbatim === true, stdio: ['pipe', 'pipe', 'pipe'] }, input);
        expect(exit?.code, file).toBe(0);
        expect(stdout.equals(payload), file).toBe(true);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // Win32-OpenSSH's handles: the console streams' reads on an empty overlapped pipe lost bytes and stalled an upload
  it.skipIf(shell === undefined)('passes 2 MiB arriving in chunks through unchanged both ways on overlapped stdin and stdout, under both shells', { timeout: 60_000 }, async () => {
    const payload = payloadOf(2 * 1024 * 1024);
    expect((await run(CMD_ARGS, payload, 'overlapped')).equals(payload)).toBe(true);
    expect((await run(POWERSHELL_ARGS, payload, 'overlapped')).equals(payload)).toBe(true);
  });
});

// Windows PowerShell's Add-Type runs the compiler on files in TEMP and loads the assembly it wrote there
describe('the compile in a private temporary folder', { timeout: 60_000 }, async () => {
  const shell = process.platform === 'win32' ? await powerShell() : undefined;
  const pwsh = process.platform === 'win32' ? await findPwsh() : undefined;
  const PRIVATE_NAME = /^damocles-[a-z0-9]{8}\.[a-z0-9]{3}$/;
  // a temp folder every account may write to and delete from, as some machines have
  async function openTemp(): Promise<string> {
    const folder = realpathSync.native(scratchDir('open-temp-'));
    const { exit } = await runProcess({ file: windowsSystemTool('icacls'), args: [folder, '/grant', '*S-1-1-0:(OI)(CI)F'], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 30_000 });
    expect(exit?.code).toBe(0);
    return folder;
  }
  const inTemp = (folder: string): string => `$env:TMP = '${folder}'; $env:TEMP = '${folder}'`;
  // the script's $report, as JSON
  async function reported(...script: string[]): Promise<unknown> {
    const { exit, stdout, stderr } = await runPowerShell(shell!, ["$ErrorActionPreference = 'Stop'", ...script, '[Console]::Out.Write((ConvertTo-Json -Compress -Depth 4 -InputObject $report))'].join('\n'));
    expect(exit?.code, stderr.toString('utf8')).toBe(0);
    return JSON.parse(stdout.toString('utf8'));
  }

  // A function comes before a cmdlet of its name, so this one sees the folder each compile runs in, and tries both renames
  // Windows has on it: MoveFile's and FileRenameInfoEx with POSIX semantics, which answers a Win32 error.
  const RECORDING = `Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text; using Microsoft.Win32.SafeHandles;
public static class PosixRename {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, IntPtr info, uint length);
  public static int Try(string from, string to) {
    using (SafeFileHandle handle = CreateFileW(from, 0x110080, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (handle.IsInvalid) return Marshal.GetLastWin32Error();
      byte[] name = Encoding.Unicode.GetBytes(to);
      int size = IntPtr.Size * 2 + 4 + name.Length + 2;
      IntPtr info = Marshal.AllocHGlobal(size);
      for (int i = 0; i < size; i++) Marshal.WriteByte(info, i, 0);
      Marshal.WriteInt32(info, 2);
      Marshal.WriteInt32(info, IntPtr.Size * 2, name.Length);
      Marshal.Copy(name, 0, info + IntPtr.Size * 2 + 4, name.Length);
      return SetFileInformationByHandle(handle, 22, info, (uint)size) ? 0 : Marshal.GetLastWin32Error();
    }
  }
}
'@
$report = @()
function Add-Type([string]$TypeDefinition) {
  $folder = $env:TEMP
  $acl = [IO.Directory]::GetAccessControl($folder)
  $sid = [Security.Principal.SecurityIdentifier]
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $moved = 'renamed'
  try { [IO.Directory]::Move($folder, "$folder-aside") } catch { $moved = $_.Exception.InnerException.GetType().Name }
  $script:report += [ordered]@{
    TMP = $env:TMP; TEMP = $folder; used = [IO.Path]::GetTempPath(); owned = $acl.GetOwner($sid).Value -eq $user; protected = $acl.AreAccessRulesProtected
    grants = @($acl.GetAccessRules($true, $true, $sid) | Where-Object { $_.AccessControlType -eq 'Allow' } | ForEach-Object { "$($_.IdentityReference.Value.Replace($user, 'user')) $($_.FileSystemRights) $($_.InheritanceFlags) $($_.PropagationFlags)" } | Sort-Object)
    moved = $moved; posix = [PosixRename]::Try($folder, "$folder-aside")
  }
  Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition $TypeDefinition
}`;

  it.skipIf(shell === undefined)('is the user\'s alone, cannot be renamed and is gone afterwards, for each compile of stage 0 and stage 1', async () => {
    const temp = await openTemp();
    const compiles = await reported(RECORDING, inTemp(temp), ...WINDOWS_STDIO_SETUP, stageDefinitions(WINDOWS_TEMPLATE), '[void](Get-DamoclesFinalPath $env:SystemRoot)', '$report += [ordered]@{ TMP = $env:TMP; TEMP = $env:TEMP }') as Record<string, unknown>[];
    expect(compiles.pop()).toEqual({ TMP: temp, TEMP: temp });
    expect(compiles).toHaveLength(2);
    for (const compile of compiles) {
      const folder = String(compile['TEMP']);
      expect(path.dirname(folder)).toBe(temp);
      expect(path.basename(folder)).toMatch(PRIVATE_NAME);
      expect(compile).toEqual({
        TMP: folder, TEMP: folder, used: `${folder}\\`, owned: true, protected: true,
        grants: ['S-1-5-18 FullControl ContainerInherit, ObjectInherit None', 'user FullControl ContainerInherit, ObjectInherit None'],
        moved: 'IOException', posix: 5,
      });
    }
    expect(new Set(compiles.map((compile) => compile['TEMP'])).size).toBe(2);
    expect(readdirSync(temp)).toEqual([]);
  });

  it.skipIf(shell === undefined)('holds every file of a real compile, none of them directly in the shared temp folder', async () => {
    const temp = await openTemp();
    const seen = new Set<string>();
    const watcher = watch(temp, { recursive: true }, (_event, name) => { if (name !== null) seen.add(name); });
    try {
      const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !['TMP', 'TEMP', 'PSMODULEPATH'].includes(name.toUpperCase()))), TMP: temp, TEMP: temp };
      const { exit, stdout, stderr } = await runWithBytes({ file: shell!, args: windowsStage0('cmd').split(' ').slice(1), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, stage1Frame('$DamoclesOut.WriteByte(33); $DamoclesOut.Flush()'));
      expect(exit?.code, stderr.toString('utf8')).toBe(0);
      expect(stdout.toString('utf8')).toBe('!');
      await vi.waitFor(() => expect([...seen].map((name) => path.extname(name))).toEqual(expect.arrayContaining(['.cs', '.cmdline', '.dll'])), { timeout: 10_000 });
    } finally {
      watcher.close();
    }
    // PowerShell's own start probes the temp folder for a script policy, before stage 0 runs
    expect([...seen].filter((name) => !name.includes('\\') && !name.startsWith('__PSScriptPolicyTest_'))).toEqual([expect.stringMatching(PRIVATE_NAME)]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it.skipIf(shell === undefined)('leaves TMP and TEMP as they were and no folder, unset ones and a failed compile included', async () => {
    const temp = await openTemp();
    const profile = await openTemp();
    const settings: readonly (readonly [string | null, string | null])[] = [[temp, null], [null, temp], [null, null]];
    const literal = (value: string | null): string => (value === null ? '$null' : `'${value}'`);
    const report = await reported(
      WINDOWS_ADD_TYPE,
      '$report = @()',
      ...settings.flatMap(([tmp, temporary]) => ["public class Compiled$([Guid]::NewGuid().ToString('N')) { public int One() { return 1; } }", 'not C#'].map((source) => [
        // with neither set, Windows' temp folder is the profile
        `$env:USERPROFILE = '${profile}'; $env:TMP = ${literal(tmp)}; $env:TEMP = ${literal(temporary)}`,
        `$failed = $false; try { Add-DamoclesType "${source}" } catch { $failed = $_.FullyQualifiedErrorId -like '*,Microsoft.PowerShell.Commands.AddTypeCommand' }`,
        "$report += [ordered]@{ failed = $failed; set = @(Get-ChildItem Env: | Where-Object { 'TMP', 'TEMP' -contains $_.Name } | ForEach-Object { \"$($_.Name)=$($_.Value)\" }) }",
      ].join('\n'))),
    );
    expect(report).toEqual([[`TMP=${temp}`], [`TEMP=${temp}`], []].flatMap((set) => [{ failed: false, set }, { failed: true, set }]));
    expect([...readdirSync(temp), ...readdirSync(profile)]).toEqual([]);
  });

  // stands in for a compile; $report says whether it was reached, what was thrown, and TMP and TEMP afterwards
  const attempt = (body = '$script:compiled = $true'): string => [
    `$compiled = $false; function Add-Type { ${body} }`,
    "$message = ''; try { Add-DamoclesType '' } catch { $message = $_.Exception.Message }",
    '$report = [ordered]@{ compiled = $compiled; message = $message; TMP = $env:TMP; TEMP = $env:TEMP }',
  ].join('\n');

  it.skipIf(shell === undefined)('deletes what an ended compile left in its folder', async () => {
    const temp = await openTemp();
    const leaving = "foreach ($name in 'a', 'z', 'sub\\a') { [void](New-Item -ItemType File -Force -Path (Join-Path $env:TEMP $name)) }; throw 'the compiler was ended'";
    expect(await reported(WINDOWS_ADD_TYPE, inTemp(temp), attempt(leaving))).toEqual({ compiled: false, message: 'the compiler was ended', TMP: temp, TEMP: temp });
    expect(readdirSync(temp)).toEqual([]);
  });

  const refused = (temp: string): object => ({ compiled: false, message: `Damocles could not make a private folder in ${temp}\\ to compile in. Its owner or permissions are not the ones asked for. Set TEMP to a folder of your own on an NTFS drive.`, TMP: temp, TEMP: temp });
  // the function with one statement of it replaced
  const altered = (statement: string, replacement: string): string => {
    expect(WINDOWS_ADD_TYPE.split(statement)).toHaveLength(2);
    return WINDOWS_ADD_TYPE.replace(statement, () => replacement);
  };

  it.skipIf(shell === undefined)('refuses a folder that was there already with other permissions, and leaves its content', async () => {
    const temp = await openTemp();
    mkdirSync(path.join(temp, 'damocles-planted'));
    writeFileSync(path.join(temp, 'damocles-planted', 'theirs'), '');
    expect(await reported(altered('[IO.Path]::GetRandomFileName()', "'planted'"), inTemp(temp), attempt())).toEqual(refused(temp));
    expect(readdirSync(path.join(temp, 'damocles-planted'))).toEqual(['theirs']);
  });

  // An account that may delete in the temp folder can rename the folder until a file is open in it, and put a junction at its name
  // while the hold is taken: to another folder of the user's with the same grants, moving the first one back before the check, or
  // to the folder itself where it now is.
  it.skipIf(shell === undefined)('refuses a folder a junction stood in for while the hold was taken, one that is back when it is checked included', async () => {
    const statement = /\$hold=\[IO\.FileStream\][^;]+;/.exec(WINDOWS_ADD_TYPE)![0];
    const aside = (target: string, ...after: string[]): string => altered(statement, [
      '',
      '$grants = New-Object Security.AccessControl.DirectorySecurity',
      '$grants.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))(A;OICI;FA;;;SY)")',
      "[void][IO.Directory]::CreateDirectory((Join-Path $temp 'other'), $grants)",
      '[IO.Directory]::Move($dir, (Join-Path $temp \'aside\'))',
      `[void](New-Item -ItemType Junction -Path $dir -Target (Join-Path $temp '${target}'))`,
      statement,
      ...after,
      '',
    ].join('\n'));
    const back = await openTemp();
    expect(await reported(aside('other', '[IO.Directory]::Delete($dir)', "[IO.Directory]::Move((Join-Path $temp 'aside'), $dir)"), inTemp(back), attempt())).toEqual(refused(back));
    expect(readdirSync(back)).toEqual(['other']);
    const left = await openTemp();
    expect(await reported(aside('aside'), inTemp(left), attempt())).toEqual(refused(left));
    expect(readdirSync(left)).toEqual(['aside', 'other']);
  });

  it.skipIf(shell === undefined)('says why the folder could not be made and never compiles in the shared one', async () => {
    const file = path.join(await openTemp(), 'a-file');
    writeFileSync(file, '');
    expect(await reported(WINDOWS_ADD_TYPE, inTemp(file), attempt())).toEqual({
      compiled: false,
      message: expect.stringMatching(/^Damocles could not make a private folder in .+\\a-file\\ to compile in\. .+ Set TEMP to a folder of your own on an NTFS drive\.$/),
      TMP: file, TEMP: file,
    });
  });

  // PowerShell 7 compiles in memory and lacks .NET Framework's CreateDirectory with an ACL
  it.skipIf(pwsh === undefined)('compiles as it is under PowerShell 7, stage 0 included', async () => {
    const temp = await openTemp();
    const { exit, stdout, stderr } = await runWithBytes({ file: pwsh!, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${inTemp(temp)};${windowsStage0('powershell')}`], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, stage1Frame("Add-DamoclesType 'public static class Seven { public static byte Answer = 55; }'; $DamoclesOut.WriteByte([Seven]::Answer); $DamoclesOut.Flush()"));
    expect(exit?.code, stderr.toString('utf8')).toBe(0);
    expect(stdout.toString('utf8')).toBe('7');
    expect(readdirSync(temp)).toEqual([]);
  });

  it('is the only way a product script compiles C#', () => {
    const src = path.join(__dirname, '..', '..', '..', '..', '..');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).map((file) => file.split(path.sep).join('/')).filter((file) => /\.(?:ts|vue|js|mjs|ps1)$/.test(file) && !file.includes('__tests__/'));
    expect(files).toContain('core/private-home/repair-windows.ps1');
    expect(files.filter((file) => /Add-Type\s+-/i.test(readFileSync(path.join(src, file), 'utf8')))).toEqual(['core/private-home/windows-stage0.ts']);
    // under PowerShell 7 and in the private folder
    expect(WINDOWS_ADD_TYPE.split('Add-Type -')).toHaveLength(3);
  });
});

describe('stage 1 text', () => {
  it('replaces only the POSIX parameter block, with each value as a quoted literal', () => {
    const text = buildPosixStage1({ manifest, releasesUrl: RELEASES, installFolder: "/opt/my 'tools' $x", previousInstallFolder: null });
    const block = [
      "D_AUTOMATIC='1'",
      "D_INSTALL_FOLDER='/opt/my '\\''tools'\\'' $x'",
      "D_PREVIOUS_KIND='default'",
      "D_PREVIOUS_FOLDER=''",
      "D_WSL_CACHE=''",
      "D_CONTAINER_CACHE=''",
      "D_DATA_FOLDER=''",
      `D_LINUX_X64='damocles-server-3.7.0-linux-x64.tar.gz ${sha('linux')} 76500000 3.7.0+0123456789ab ${RELEASES}/download/v3.7.0/damocles-server-3.7.0-linux-x64.tar.gz'`,
      "D_LINUX_ARM64=''",
      "D_ALPINE_X64=''",
      `D_ALPINE_ARM64='damocles-server-3.7.0-alpine-arm64.tar.gz ${sha('alpine')} 70000000 3.7.0+aaaaaaaaaaaa ${RELEASES}/download/v3.7.0/damocles-server-3.7.0-alpine-arm64.tar.gz'`,
      "D_DARWIN_X64=''",
      "D_DARWIN_ARM64=''",
    ].join('\n');
    expect(text).toBe(POSIX_TEMPLATE.replace(/# BEGIN PARAMETERS\n[\s\S]*?# END PARAMETERS/, `# BEGIN PARAMETERS\n${block}\n# END PARAMETERS`));
    // the folder is named by the server version alone, so no app version parameter is left
    expect(POSIX_TEMPLATE).not.toContain('D_VERSION');
    expect(WINDOWS_TEMPLATE).not.toContain('D_VERSION');
  });

  it('tells both stages whether the user started the connect, an automatic one unless said', () => {
    expect(buildPosixStage1({ manifest, releasesUrl: RELEASES, userStarted: true })).toContain("\nD_AUTOMATIC='0'\n");
    expect(buildPosixStage1({ manifest, releasesUrl: RELEASES })).toContain("\nD_AUTOMATIC='1'\n");
    expect(buildWindowsStage1({ manifest, releasesUrl: RELEASES, userStarted: true })).toContain("\n$D_AUTOMATIC = '0'\n");
    expect(buildWindowsStage1({ manifest, releasesUrl: RELEASES })).toContain("\n$D_AUTOMATIC = '1'\n");
  });

  it('gives an unpublished build, which has no release URL, the URL - on every package line', () => {
    const unpublished = { manifest: { ...manifest, published: false } };
    expect(buildPosixStage1(unpublished)).toContain(`\nD_LINUX_X64='damocles-server-3.7.0-linux-x64.tar.gz ${sha('linux')} 76500000 3.7.0+0123456789ab -'\n`);
    expect(buildWindowsStage1(unpublished)).toContain(`\n$D_WIN32_X64 = 'damocles-server-3.7.0-win32-x64.zip ${sha('win')} 73875504 3.7.0+bbbbbbbbbbbb -'\n`);
  });

  it('refuses a server version outside the handshake\'s alphabet, which would split the package line or break its quoting', () => {
    for (const serverVersion of ['3.7.0+0123 456789a', "3.7.0+0123'456789a", '3.7.0+0123"456789a', '3.7.0+0123$456789a', '']) {
      const odd: ServerManifest = { ...manifest, packages: { 'linux-x64': { ...manifest.packages['linux-x64']!, serverVersion } } };
      expect(() => buildPosixStage1({ manifest: odd, releasesUrl: RELEASES }), serverVersion).toThrow(RangeError);
      const oddWindows: ServerManifest = { ...manifest, packages: { 'win32-x64': { ...manifest.packages['win32-x64']!, serverVersion } } };
      expect(() => buildWindowsStage1({ manifest: oddWindows, releasesUrl: RELEASES }), serverVersion).toThrow(RangeError);
    }
  });

  it('gives a WSL stage its cache folder as a quoted literal, and refuses a folder wslpath -u would not map', () => {
    const text = buildPosixStage1({ manifest, releasesUrl: RELEASES, wslCacheFolder: "C:\\Users\\o'neil\\AppData\\Roaming\\Damocles\\server-cache\\3.7.0" });
    expect(text).toContain("D_WSL_CACHE='C:\\Users\\o'\\''neil\\AppData\\Roaming\\Damocles\\server-cache\\3.7.0'\n");
    for (const folder of ['\\\\wsl.localhost\\Ubuntu\\cache', '-C:\\cache', 'relative\\cache', 'C:\\ca\nche']) {
      expect(() => buildPosixStage1({ manifest, releasesUrl: RELEASES, wslCacheFolder: folder })).toThrow(RangeError);
    }
  });

  it('gives a container stage its private cache folder, and refuses any other folder or a second cache', () => {
    const text = buildPosixStage1({ manifest, releasesUrl: RELEASES, containerCacheFolder: '/tmp/damocles-cache-0123456789abcdef01234567' });
    expect(text).toContain("D_CONTAINER_CACHE='/tmp/damocles-cache-0123456789abcdef01234567'\n");
    for (const folder of ['/tmp/other', '/tmp/damocles-cache-xyz', "/tmp/damocles-cache-0123456789abcdef'", '/home/me/damocles-cache-0123456789abcdef']) {
      expect(() => buildPosixStage1({ manifest, releasesUrl: RELEASES, containerCacheFolder: folder })).toThrow(RangeError);
    }
    expect(() => buildPosixStage1({ manifest, releasesUrl: RELEASES, containerCacheFolder: '/tmp/damocles-cache-0123456789abcdef', wslCacheFolder: 'C:\\cache' })).toThrow(RangeError);
  });

  it('replaces only the Windows parameter block, with each value as a PowerShell literal', () => {
    const text = buildWindowsStage1({ manifest, releasesUrl: RELEASES, previousInstallFolder: "C:\\it's" });
    const block = [
      "$D_AUTOMATIC = '1'",
      "$D_INSTALL_FOLDER = ''",
      "$D_PREVIOUS_KIND = 'folder'",
      "$D_PREVIOUS_FOLDER = 'C:\\it''s'",
      `$D_WIN32_X64 = 'damocles-server-3.7.0-win32-x64.zip ${sha('win')} 73875504 3.7.0+bbbbbbbbbbbb ${RELEASES}/download/v3.7.0/damocles-server-3.7.0-win32-x64.zip'`,
      "$D_WIN32_ARM64 = ''",
    ].join('\n');
    expect(text).toBe(WINDOWS_TEMPLATE.replace(/# BEGIN PARAMETERS\r?\n[\s\S]*?# END PARAMETERS/, `# BEGIN PARAMETERS\n${block}\n# END PARAMETERS`));
  });

  it('refuses an install folder holding a newline before any stage text is built', () => {
    expect(() => buildPosixStage1({ manifest, releasesUrl: RELEASES, installFolder: '/opt/a\nb' })).toThrow();
    expect(() => buildWindowsStage1({ manifest, releasesUrl: RELEASES, installFolder: 'C:\\a\rb' })).toThrow();
  });
});

describe('the stage scripts\' shared rules', () => {
  const body = (script: string, start: string, end: string): string => {
    const at = script.indexOf(start);
    expect(at).toBeGreaterThanOrEqual(0);
    // past the start, whose own line break is no end
    return script.slice(at, script.indexOf(end, at + start.length));
  };

  it('read a version folder with the same function in stage 1 and the removal, on each platform', () => {
    expect(body(POSIX_TEMPLATE, 'version_of_dir() {', '\n}\n')).toBe(body(REMOVE_POSIX, 'version_of_dir() {', '\n}\n'));
    expect(body(WINDOWS_TEMPLATE, 'function Get-DamoclesDirVersion', '\n}\n')).toBe(body(REMOVE_WINDOWS, 'function Get-DamoclesDirVersion', '\n}\n'));
  });

  // the read repair classifies ~/.damocles again itself, so a class stage 1 refused never meets another rule in the repair
  it('classify ~/.damocles and check a folder\'s privacy with the same functions in stage 1 and the read repair, on each platform', () => {
    for (const name of ['json_str', 'expand_home', 'install_dir', 'canonical', 'folder_private', 'acl_shown', 'private_gid', 'linux_acl_findings', 'darwin_acl_findings', 'entry_owner', 'classify_damocles_home']) {
      expect(body(PRIVATIZE_POSIX, `\n${name}() {`, '\n}\n'), name).toBe(body(POSIX_TEMPLATE, `\n${name}() {`, '\n}\n'));
    }
    for (const name of ['Send-DamoclesLine', 'Write-DamoclesLog', 'Send-DamoclesFail', 'Get-DamoclesUserSid', 'Get-DamoclesTrustedSids', 'Test-DamoclesLink', 'Get-DamoclesFinalPath', 'Get-DamoclesReached', 'Get-DamoclesMadeUpSids', 'Test-DamoclesMadeUp', 'Test-DamoclesNobody', 'Test-DamoclesFolderPrivate', 'Get-DamoclesAccountKind', 'Get-DamoclesAccountName', 'Get-DamoclesLongPath', 'Get-DamoclesEvidence', 'Get-DamoclesExposure']) {
      expect(body(PRIVATIZE_WINDOWS, `\nfunction ${name}`, '\n}\n'), name).toBe(body(WINDOWS_TEMPLATE, `\nfunction ${name}`, '\n}\n'));
    }
    expect(body(PRIVATIZE_WINDOWS, '\n$FINAL_PATH_SOURCE = ', "\n'@\n")).toBe(body(WINDOWS_TEMPLATE, '\n$FINAL_PATH_SOURCE = ', "\n'@\n"));
    for (const name of ['$WRITE_RIGHTS', '$READ_RIGHTS', '$APP_CONTAINER_SID']) expect(body(PRIVATIZE_WINDOWS, `\n${name} = `, '\n'), name).toBe(body(WINDOWS_TEMPLATE, `\n${name} = `, '\n'));
  });

  // the pass over each entry's handle is C#, which reads none of PowerShell's variables
  it('count the same rights as a change and the same accounts as an app container\'s in the Windows repairs\' handle pass as in the classification', () => {
    const numbers = (text: string): number[] => (text.match(/0x[0-9a-f]+/gi) ?? []).map(Number);
    for (const [name, script] of Object.entries({ 'privatize-windows.ps1': PRIVATIZE_WINDOWS, 'repair-windows.ps1': REPAIR_WINDOWS })) {
      const source = body(script, '\n$ENTRIES_SOURCE = ', "\n'@\n");
      const rights = numbers(body(script, '\n$WRITE_RIGHTS = ', '\n'));
      expect(rights, name).toHaveLength(10);
      expect(numbers(body(source, 'const int WRITE_RIGHTS = ', ';')), name).toEqual(rights);
      const [, before, either, after] = /= '\^([\w-]+)\[(\d+)\]([\w-]+)'/.exec(body(script, '\n$APP_CONTAINER_SID = ', '\n')) ?? [];
      const prefixes = [...body(source, 'static bool AppContainer(', '\n').matchAll(/StartsWith\("([^"]+)"\)/g)].map(([, prefix]) => prefix);
      expect(prefixes, name).toEqual([...either!].map((digit) => `${before}${digit}${after}`));
      // who could change Codex's list
      expect([...body(script, '\n$FINAL_PATH_SOURCE = ', "\n'@\n").matchAll(/StartsWith\("([^"]+)"\)/g)].map(([, prefix]) => prefix), name).toEqual(prefixes);
    }
  });

  it('put <folder>\\<user> together in the removal as Get-DamoclesInstallDir does', () => {
    const [, shared] = /\n {2}if \(\$folder -ne ''\) \{ return (.+) \}\n/.exec(body(WINDOWS_TEMPLATE, '\nfunction Get-DamoclesInstallDir', '\n}\n')) ?? [];
    const [, inline] = /\n +\$install = (.+)\n/.exec(body(REMOVE_WINDOWS, '\nforeach ($folder in @($D_INSTALL_FOLDER, $D_PREVIOUS_FOLDER)) {', '\n}\n')) ?? [];
    expect(shared).toContain('$user');
    expect(inline).toBe(shared!.replace('$user', '$env:USERNAME'));
    expect(body(REMOVE_WINDOWS, '\nfunction Expand-DamoclesHome', '\n}\n')).toBe(body(WINDOWS_TEMPLATE, '\nfunction Expand-DamoclesHome', '\n}\n'));
  });

  // a program or a variable the user's session names, which another account may have chosen, decides nothing in any of them
  it('run the system\'s own programs with the same PATH and the same variables unset in both repairs, stage 1\'s folder checks and the classification', () => {
    const settings = (script: string): string[] => (script.match(/^ *PATH=\S+\n *export PATH\n *unset [A-Z_ ]+$/gm) ?? []).map((lines) => lines.replace(/^ +/gm, ''));
    const expected = settings(PRIVATIZE_POSIX);
    expect(expected).toHaveLength(1);
    for (const [name, script] of Object.entries({ 'repair-posix.sh': REPAIR_POSIX, 'stage1-posix.sh': POSIX_TEMPLATE, buildPosixClassify: buildPosixClassify() })) expect(settings(script), name).toEqual(expected);
  });

  it('take a daemon lock or its takeover lock as stale only once the daemon would', () => {
    for (const script of [REMOVE_POSIX, REPAIR_POSIX]) {
      expect(script).toContain(`\nDAEMON_LOCK_STALE_S=${LOCK_STALE_MS / 1000}\n`);
      expect(script).toContain(`\nDAEMON_TAKEOVER_STALE_S=${TAKEOVER_STALE_MS / 1000}\n`);
    }
    for (const script of [REMOVE_WINDOWS, REPAIR_WINDOWS]) {
      expect(script).toContain(`\n$DAEMON_LOCK_STALE_S = ${LOCK_STALE_MS / 1000}\n`);
      expect(script).toContain(`\n$DAEMON_TAKEOVER_STALE_S = ${TAKEOVER_STALE_MS / 1000}\n`);
    }
  });

  // the write repair stops, locks, installs and keys a run folder as the stages and the daemon do, so it copies their functions
  it('stop, lock, classify and key a run folder in the write repair with the functions stage 1, the removal and the read repair use', () => {
    const posix: Record<string, readonly string[]> = {
      privatize: ['say', 'json_str', 'fail', 'expand_home', 'install_dir', 'canonical', 'folder_private', 'acl_shown', 'private_gid', 'linux_acl_findings', 'darwin_acl_findings', 'entry_owner', 'owner_behind', 'classify_damocles_home', 'secret_entry_ok', 'no_credentials', 'error_reason', 'folder_reason', 'os_reason'],
      stage1: ['make_private_dir', 'others_may_write', 'version_of_dir', 'is_pid_file', 'lock_is_stale', 'remove_stale_lock', 'try_lock'],
      remove: ['json_str', 'seconds_since_change', 'enter_daemon_takeover', 'daemon_lock_free', 'hold_daemon_lock', 'release_daemon_lock', 'refresh_daemon_lock'],
    };
    const posixSources: Record<string, string> = { privatize: PRIVATIZE_POSIX, stage1: POSIX_TEMPLATE, remove: REMOVE_POSIX };
    for (const [source, names] of Object.entries(posix)) {
      for (const name of names) expect(body(REPAIR_POSIX, `\n${name}() {`, '\n}\n'), `${source} ${name}`).toBe(body(posixSources[source]!, `\n${name}() {`, '\n}\n'));
    }
    const windows: Record<string, readonly string[]> = {
      privatize: ['Send-DamoclesLine', 'Write-DamoclesLog', 'Send-DamoclesFail', 'Get-DamoclesUserSid', 'Get-DamoclesTrustedSids', 'Get-DamoclesMadeUpSids', 'Test-DamoclesMadeUp', 'Test-DamoclesNobody', 'Test-DamoclesFolderPrivate', 'Get-DamoclesAccountKind', 'Get-DamoclesAccountName', 'Get-DamoclesLongPath', 'Get-DamoclesEvidence', 'Get-DamoclesExposure', 'Test-DamoclesLink', 'Get-DamoclesReached', 'Get-DamoclesTree', 'Test-DamoclesPresent', 'Get-DamoclesAuthFiles', 'Test-DamoclesNoCredentials', 'Test-DamoclesSecretPath', 'Get-DamoclesSecretPaths', 'Remove-DamoclesSecret', 'Get-DamoclesAuthProviders', 'Send-DamoclesItem', 'Send-DamoclesSecret', 'Get-DamoclesShownReason', 'Invoke-DamoclesRetried'],
      stage1: ['Expand-DamoclesHome', 'Get-DamoclesInstallDir', 'Get-DamoclesFinalPath', 'Get-DamoclesDirVersion', 'Get-DamoclesRunKey', 'New-DamoclesDirectory', 'Test-DamoclesPidAlive', 'Test-DamoclesLockStale', 'Remove-DamoclesStaleLock', 'Enter-DamoclesLockNow', 'Exit-DamoclesLock', 'Move-DamoclesFolder'],
      remove: ['Get-DamoclesPidFiles', 'Test-DamoclesOwnProcess', 'Enter-DamoclesDaemonTakeover', 'Test-DamoclesDaemonLockFree', 'Enter-DamoclesDaemonLock', 'Exit-DamoclesDaemonLock', 'Update-DamoclesDaemonLock'],
    };
    const windowsSources: Record<string, string> = { privatize: PRIVATIZE_WINDOWS, stage1: WINDOWS_TEMPLATE, remove: REMOVE_WINDOWS };
    for (const [source, names] of Object.entries(windows)) {
      for (const name of names) expect(body(REPAIR_WINDOWS, `\nfunction ${name}`, '\n}\n'), `${source} ${name}`).toBe(body(windowsSources[source]!, `\nfunction ${name}`, '\n}\n'));
    }
    for (const name of ['$WRITE_RIGHTS', '$READ_RIGHTS', '$APP_CONTAINER_SID', '$SECRET_OF']) expect(body(REPAIR_WINDOWS, `\n${name} = `, '\n'), name).toBe(body(PRIVATIZE_WINDOWS, `\n${name} = `, '\n'));
    for (const name of ['$RUN_FOLDER_LABEL', '$MOVE_RETRY_S', '$LOCK_STALE_OTHER_HOST_MIN', '$LIVE_PID_FILE_MIN']) expect(body(REPAIR_WINDOWS, `\n${name} = `, '\n'), name).toBe(body(WINDOWS_TEMPLATE, `\n${name} = `, '\n'));
    expect(body(PRIVATIZE_WINDOWS, '\n$MOVE_RETRY_S = ', '\n')).toBe(body(REPAIR_WINDOWS, '\n$MOVE_RETRY_S = ', '\n'));
    expect(body(REPAIR_WINDOWS, '\n$FINAL_PATH_SOURCE = ', "\n'@\n")).toBe(body(WINDOWS_TEMPLATE, '\n$FINAL_PATH_SOURCE = ', "\n'@\n"));
    // both repairs change permissions through the same handle pass
    expect(body(REPAIR_WINDOWS, '\n$ENTRIES_SOURCE = ', "\n'@\n")).toBe(body(PRIVATIZE_WINDOWS, '\n$ENTRIES_SOURCE = ', "\n'@\n"));
    for (const name of ['LOCK_STALE_OTHER_HOST_MIN', 'LIVE_PID_FILE_MIN']) expect(body(REPAIR_POSIX, `\n${name}=`, '\n'), name).toBe(body(POSIX_TEMPLATE, `\n${name}=`, '\n'));
    expect(REPAIR_POSIX).toContain(`\nRUN_FOLDER_LABEL='${WINDOWS_TEMPLATE.match(/\n\$RUN_FOLDER_LABEL = '([^']+)'\n/)![1]!}'\n`);
  });

  // the parser refuses more worktree lines, and the stage runner cuts a longer one, which then no longer parses
  it('name at most as many worktrees as the parser reads, in lines the stage runner keeps whole, and set the same lock on both platforms', () => {
    const value = (script: string, pattern: RegExp): string => pattern.exec(script)?.[1] ?? 'missing';
    const both = (name: string): string[] => [value(REPAIR_POSIX, new RegExp(`\\n${name}=(.+)\\n`)), value(REPAIR_WINDOWS, new RegExp(`\\n\\$${name} = (.+)\\n`))];
    expect(both('MAX_NAMED_WORKTREES')).toEqual([String(MAX_NAMED_WORKTREES), String(MAX_NAMED_WORKTREES)]);
    for (const chars of both('MAX_STATUS_CHARS')) expect(Number(chars) + STAGE_MARKER.length, chars).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARS);
    for (const name of ['MAX_STATUS_CHARS', 'CLOCK_SKEW_S']) expect(both(name)[0], name).toBe(both(name)[1]);
    expect(both('WORKTREE_LOCK')[0]).toBe(both('WORKTREE_LOCK')[1]);
  });

  it('name at most as many items of one secret entry as the builders say', () => {
    const stages = { 'privatize-posix.sh': PRIVATIZE_POSIX, 'repair-posix.sh': REPAIR_POSIX, 'privatize-windows.ps1': PRIVATIZE_WINDOWS, 'repair-windows.ps1': REPAIR_WINDOWS };
    for (const [name, script] of Object.entries(stages)) expect(/^\$?MAX_NAMED_PER_ENTRY ?= ?(\d+)\r?$/m.exec(script)?.[1], name).toBe(String(MAX_NAMED_PER_ENTRY));
  });

  // the stage runner keeps no line past its own limit, and the last one tells how the stage ended
  it('leave room for every line of a read repair', () => {
    // the items it deleted and those that stayed of each entry, each with the entry itself for the rest, and the stage's end
    expect(damoclesSecretEntries().length * 2 * (MAX_NAMED_PER_ENTRY + 1) + 1).toBeLessThanOrEqual(MAX_STAGE_LINES);
  });

  // a TERM starts the daemon's whole shutdown, and a KILL ends a process within the grace the daemon itself waits out
  it('wait for a stopped process as long as the daemon\'s shutdown and its kill grace take', () => {
    expect(REPAIR_POSIX).toContain(`\nREPAIR_STOP_WAIT_S=${SHUTDOWN_MAX_MS / 1000}\n`);
    expect(Number.isInteger(SHUTDOWN_MAX_MS / 1000)).toBe(true);
    expect(REPAIR_POSIX).toContain(`\nKILL_WAIT_S=${KILL_GRACE_MS / 1000}\n`);
    expect(REPAIR_WINDOWS).toContain(`\n$KILL_WAIT_S = ${KILL_GRACE_MS / 1000}\n`);
  });
});

describe('validateInstallFolder', () => {
  it('takes absolute POSIX and Windows paths and ~-prefixed ones', () => {
    for (const folder of ['/opt/damocles', '~', '~/tools', '~\\tools', 'C:\\tools', 'D:/tools', "/opt/my 'x' $y"]) expect(validateInstallFolder(folder)).toEqual({ ok: true, folder });
  });

  it('names why it refuses a folder', () => {
    expect(validateInstallFolder('')).toEqual({ ok: false, reason: 'empty' });
    expect(validateInstallFolder('tools')).toEqual({ ok: false, reason: 'relative' });
    expect(validateInstallFolder('/a\nb')).toEqual({ ok: false, reason: 'newline' });
    expect(validateInstallFolder('/a\0b')).toEqual({ ok: false, reason: 'nul' });
    expect(validateInstallFolder('/a\tb')).toEqual({ ok: false, reason: 'controlChars' });
    expect(validateInstallFolder('/a\u202eb')).toEqual({ ok: false, reason: 'controlChars' });
  });

  it('refuses every format character the probe parser refuses in the install folder', () => {
    for (const char of ['\u200b', '\u200e', '\u200f', '\u061c', '\ufeff']) {
      expect(validateInstallFolder(`/opt/a${char}b`)).toEqual({ ok: false, reason: 'controlChars' });
      expect(() => parseStageLine(`@@DAMOCLES ${JSON.stringify({ kind: 'probe', target: 'linux-x64', install: `/opt/a${char}b/dev` })}`)).toThrow(StageProtocolError);
    }
  });
});
