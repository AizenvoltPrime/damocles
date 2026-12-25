// The PowerShell stage 0 a Windows target's ssh session and this computer's own repairs start: it reads an exact-length stage from
// stdin without reading ahead and runs it dot-sourced.

// Win32-OpenSSH gives a session's command overlapped pipes, on which [Console]::OpenStandardInput()'s synchronous ReadFile
// loses bytes, so stdin and stdout open as unbuffered FileStreams in the handle's own mode (FileModeInformation, as .NET 6+
// reads SafeFileHandle.IsAsync). ~ stands for the double quote the C# needs.
const STDIO_SOURCE = [
  'using System;using System.IO;using System.Runtime.InteropServices;using Microsoft.Win32.SafeHandles;',
  'public static class DamoclesStdio{',
  '[DllImport(~kernel32.dll~)]static extern IntPtr GetStdHandle(int which);',
  '[DllImport(~ntdll.dll~)]static extern int NtQueryInformationFile(IntPtr handle,IntPtr[] status,out int mode,int length,int infoClass);',
  'public static Stream Open(int which,FileAccess access){',
  'IntPtr handle=GetStdHandle(which);int mode;',
  'int status=NtQueryInformationFile(handle,new IntPtr[2],out mode,4,16);',
  'if(status!=0)throw new IOException(~reading the mode of standard handle ~+which+~ failed: NTSTATUS ~+status);',
  // FILE_SYNCHRONOUS_IO_ALERT or _NONALERT: a synchronous handle
  'return new FileStream(new SafeFileHandle(handle,false),access,1,(mode&0x30)==0);}}',
].join('');

/**
 * The PowerShell function Add-DamoclesType, the only way a product script compiles C# (docs/invariants.md, "Stage 0 carries no
 * user data"). One line with no double quote, since stage 0 holds it; every character adds 8/3 to the line cmd limits.
 */
export const WINDOWS_ADD_TYPE: string = [
  'function Add-DamoclesType([string]$Source){',
  // PowerShell 7 compiles in memory and has no CreateDirectory with an ACL
  "if($PSEdition -eq 'Core'){Add-Type -TypeDefinition $Source;return};",
  '$set=$env:TMP,$env:TEMP;$temp=[IO.Path]::GetTempPath();$hold=$null;$private=$false;',
  "$dir=$temp+'damocles-'+[IO.Path]::GetRandomFileName();",
  'try{',
  // a deny entry for a random SID no account has, which only this folder and what is made in it carry
  "$mark='S-1-0-'+([Guid]::NewGuid().ToByteArray()[0..13]-join'-');",
  '$acl=New-Object Security.AccessControl.DirectorySecurity;',
  "$acl.SetSecurityDescriptorSddlForm(('O:{0}D:P(D;OICI;FA;;;{1})(A;OICI;FA;;;{0})(A;OICI;FA;;;SY)'-f[Security.Principal.WindowsIdentity]::GetCurrent().User,$mark));",
  '[void][IO.Directory]::CreateDirectory($dir,$acl);',
  // CreateNew, so a link in the folder's place never has it empty a file there; typed enums, since a string fits two overloads
  "$hold=[IO.FileStream]::new($dir+'\\hold','CreateNew',[IO.FileAccess]::Write,'None',1,[IO.FileOptions]::DeleteOnClose);",
  // only once the hold is taken; a pipeline, since calling the method on the array itself costs Windows PowerShell 170 ms
  "$got,$asked,$held=[IO.Directory]::GetAccessControl($dir),$acl,$hold.GetAccessControl()|ForEach-Object{$_.GetSecurityDescriptorSddlForm('Owner,Access')};",
  // the mark proves the hold lies in the folder made above, and the folder's ACL, which Windows reads without following a link,
  // that this folder is the one at $dir, so nothing renames it from here on
  '$private=$got -eq $asked -and $held.Contains($mark);',
  "if(-not $private){throw 'Its owner or permissions are not the ones asked for.'};",
  '$env:TMP=$env:TEMP=$dir;',
  'Add-Type -TypeDefinition $Source',
  "}catch{if($private){throw};throw 'Damocles could not make a private folder in '+$temp+' to compile in. '+$_.Exception.GetBaseException().Message+' Set TEMP to a folder of your own on an NTFS drive.'",
  '}finally{',
  '$env:TMP,$env:TEMP=$set;',
  // its content goes while the hold keeps the folder in place, then the folder itself, empty, which follows no link
  'if($private){try{[IO.Directory]::Delete($dir,$true)}catch{}};',
  'if($hold){$hold.Dispose()};',
  'try{[IO.Directory]::Delete($dir)}catch{}',
  '}}',
].join('');

/** The PowerShell statements that define Add-DamoclesType and open $DamoclesIn and $DamoclesOut, which the stages use. */
export const WINDOWS_STDIO_SETUP: readonly string[] = [
  WINDOWS_ADD_TYPE,
  `Add-DamoclesType ('${STDIO_SOURCE}'.Replace('~',[string][char]34))`,
  '$DamoclesIn=[DamoclesStdio]::Open(-10,[IO.FileAccess]::Read)',
  '$DamoclesOut=[DamoclesStdio]::Open(-11,[IO.FileAccess]::Write)',
];

// One line with no double quote, since Win32-OpenSSH hands a PowerShell default shell the command inside double quotes.
// Stage 1 runs dot-sourced, so it reads and writes through $DamoclesIn and $DamoclesOut, which never re-encode. The stage runs
// under Bypass, set only once the session's own policy is kept for stage 1 to hand back to the processes it starts. Add-Type and
// New-Object load their modules through PSModulePath, which may name a folder another account could change, so it holds only
// PowerShell's own before anything runs, the session's own kept for stage 1 to hand back too.
export const WINDOWS_STAGE0_SCRIPT: string = [
  '$DamoclesInheritedModulePath=$env:PSModulePath',
  '$env:PSModulePath=$PSHOME+\'\\Modules\'',
  '$DamoclesInheritedExecutionPolicy=$env:PSExecutionPolicyPreference',
  '$env:PSExecutionPolicyPreference=\'Bypass\'',
  '$ErrorActionPreference=\'Stop\'',
  '$ProgressPreference=\'SilentlyContinue\'',
  ...WINDOWS_STDIO_SETUP,
  '$l=New-Object System.IO.MemoryStream',
  'while($true){$c=$DamoclesIn.ReadByte();if($c -lt 0){exit 3};if($c -eq 10){break};$l.WriteByte([byte]$c)}',
  '$n=[int][Text.Encoding]::ASCII.GetString($l.ToArray())',
  '$s=New-Object byte[] $n',
  '$r=0',
  'while($r -lt $n){$k=$DamoclesIn.Read($s,$r,$n-$r);if($k -le 0){exit 3};$r+=$k}',
  '. ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($s)))',
].join(';');

/** What stage 0 reads from stdin first: the stage's byte length on a line, then its UTF-8 bytes. */
export function stageFrame(stage: string): Buffer {
  const body = Buffer.from(stage, 'utf8');
  return Buffer.concat([Buffer.from(`${body.length}\n`, 'ascii'), body]);
}
