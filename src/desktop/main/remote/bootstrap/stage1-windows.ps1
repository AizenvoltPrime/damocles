# Stage 1 on a Windows target: the prerequisite probe, the install, and then the package's bridge (daemon.js attach) on stage 0's
# own stdin and stdout. Stage 0 runs it dot-sourced with $DamoclesIn and $DamoclesOut, unbuffered streams on stdin and stdout,
# and Add-DamoclesType, which every compile goes through; nothing may reach PowerShell's own output, which would re-encode bytes
# as text, so tool output goes to stderr and only Send-DamoclesLine writes to stdout until the bridge takes stdout over.
# Everything above "BEGIN MAIN" only defines; the tests dot-source that part and call the functions.
# BEGIN PARAMETERS
$D_AUTOMATIC = '1'
$D_INSTALL_FOLDER = ''
$D_PREVIOUS_KIND = 'none'
$D_PREVIOUS_FOLDER = ''
$D_WIN32_X64 = ''
$D_WIN32_ARM64 = ''
# END PARAMETERS

$NEEDED_BUILD = 17763
$NEEDED_MB = 300
$LOCK_STALE_OTHER_HOST_MIN = 30
$STAGING_STALE_MIN = 1440
$LIVE_PID_FILE_MIN = 1500
$LOCK_WAIT_S = 600
# the count curl --retry gets in stage1-posix.sh
$DOWNLOAD_RETRIES = 3
$MOVE_RETRY_S = 30
$RUN_FOLDER_LABEL = 'damocles-server-run-folder'

# The stage loads only the running PowerShell's own modules: a PSModulePath inherited from the other edition (Windows
# PowerShell 5.1 under PowerShell 7's) names modules it cannot load, Get-FileHash's among them. The bridge, and so its daemon,
# gets the inherited one, which stage 0 keeps before it resets the path itself.
if ($null -eq $DamoclesInheritedModulePath) { $DamoclesInheritedModulePath = $env:PSModulePath }
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')

# GetFinalPathNameByHandle, which GetFullPath is not: it expands 8.3 names and follows junctions and links; and the kind of
# account a SID names, and whether nobody has that one; and a file nobody else could have changed. Its compile takes a moment, so a connect to a healthy default install never reaches it.
$FINAL_PATH_SOURCE = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;
namespace Damocles {
  public static class FinalPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    static Win32Exception Failed(int code, string path) { return new Win32Exception(code, new Win32Exception(code).Message + ": " + path); }
    // every share mode, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS (which opens a folder)
    internal static SafeFileHandle Open(string path, uint access) {
      SafeFileHandle handle = CreateFileW(path, access, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
      if (handle.IsInvalid) throw Failed(Marshal.GetLastWin32Error(), path);
      return handle;
    }
    public static string Of(string path) {
      using (SafeFileHandle handle = Open(path, 0)) return Of(handle, path);
    }
    internal static string Of(SafeFileHandle handle, string path) {
      StringBuilder buffer = new StringBuilder(1024);
      uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
      if (length >= buffer.Capacity) {
        buffer = new StringBuilder((int)length + 1);
        length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
      }
      if (length == 0) throw Failed(Marshal.GetLastWin32Error(), path);
      string final = buffer.ToString();
      if (final.StartsWith(@"\\?\UNC\")) return @"\\" + final.Substring(8);
      if (final.StartsWith(@"\\?\")) return final.Substring(4);
      return final;
    }
  }
  // A small file nobody but the trusted accounts could have changed or put where it is.
  public static class TrustedFile {
    const uint READ_CONTROL = 0x20000, GENERIC_READ = 0x80000000;
    // delete child, write DAC, write owner and generic all: what takes an entry out of a folder, or lets an account grant itself that
    const int REPLACE = 0x40 | 0x40000 | 0x80000 | 0x10000000;
    // append data, which makes a folder, and generic write
    const int MAKE_FOLDER = 0x4 | 0x40000000, DELETE = 0x10000;
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor, uint length, out uint needed);
    // The rights the entries of at give accounts outside trusted, as Windows reads them: in order, the first that names a right deciding
    // it for its account. Raw, since .NET's rules leave out conditional entries, whose deny counts for nothing here.
    static int Others(SafeFileHandle handle, string at, string[] trusted) {
      uint needed;
      // OWNER_SECURITY_INFORMATION and DACL_SECURITY_INFORMATION
      GetKernelObjectSecurity(handle, 5, null, 0, out needed);
      byte[] bytes = new byte[needed];
      if (needed == 0 || !GetKernelObjectSecurity(handle, 5, bytes, needed, out needed)) throw new Win32Exception(Marshal.GetLastWin32Error());
      RawSecurityDescriptor descriptor = new RawSecurityDescriptor(bytes, 0);
      if (descriptor.Owner == null || Array.IndexOf(trusted, descriptor.Owner.Value) < 0) throw new IOException("another account owns " + at);
      if (descriptor.DiscretionaryAcl == null) return -1;
      int others = 0;
      Dictionary<string, int> decided = new Dictionary<string, int>();
      foreach (GenericAce ace in descriptor.DiscretionaryAcl) {
        if ((ace.AceFlags & AceFlags.InheritOnly) != 0) continue;
        KnownAce known = ace as KnownAce;
        if (known == null) return -1;
        string sid = known.SecurityIdentifier.Value;
        // the stages' $APP_CONTAINER_SID
        if (Array.IndexOf(trusted, sid) >= 0 || sid.StartsWith("S-1-15-2-") || sid.StartsWith("S-1-15-3-")) continue;
        if (ace.AceType == AceType.AccessDeniedCallback || ace.AceType == AceType.AccessDeniedObject || ace.AceType == AceType.AccessDeniedCallbackObject) continue;
        int before;
        decided.TryGetValue(sid, out before);
        if (ace.AceType != AceType.AccessDenied) others |= known.AccessMask & ~before;
        decided[sid] = before | known.AccessMask;
      }
      return others;
    }
    // The text of the file at path, a drive path in full, of at most max bytes. From the drive down, so nothing another account may have
    // put there is opened: no link on the way, only trusted owners, and nobody else may take a folder's entries out, move a folder and
    // make another in its place, or do any of change, the stages' $WRITE_RIGHTS, to the file or its folder.
    public static string Text(string path, string[] trusted, int change, int max) {
      string[] names = path.Split('\\');
      int last = names.Length - 1;
      bool making = false;
      string at = names[0] + "\\";
      for (int i = 0; ; at = Path.Combine(at, names[++i])) {
        using (SafeFileHandle handle = FinalPath.Open(at, i == last ? GENERIC_READ : READ_CONTROL)) {
          string final = FinalPath.Of(handle, at);
          if (!string.Equals(final, at, StringComparison.OrdinalIgnoreCase)) throw new IOException(at + " leads elsewhere, to " + final);
          int others = Others(handle, at, trusted);
          if ((others & (i >= last - 1 ? change : REPLACE | (making ? DELETE : 0))) != 0) throw new IOException("another account could change or replace " + at);
          making = (others & MAKE_FOLDER) != 0;
          if (i < last) continue;
          byte[] bytes = new byte[max + 1];
          int length = 0, read;
          using (FileStream file = new FileStream(handle, FileAccess.Read)) while (length <= max && (read = file.Read(bytes, length, bytes.Length - length)) > 0) length += read;
          if (length > max) throw new IOException(at + " is larger than " + max + " bytes");
          return Encoding.UTF8.GetString(bytes, 0, length);
        }
      }
    }
  }
  public static class Accounts {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool LookupAccountSidW(string system, byte[] sid, StringBuilder name, ref uint nameLength, StringBuilder domain, ref uint domainLength, out int kind);
    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    static extern int DsRoleGetPrimaryDomainInformation(string server, int level, out IntPtr info);
    [DllImport("netapi32.dll")]
    static extern void DsRoleFreeMemory(IntPtr info);
    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    static extern int NetUserModalsGet(string server, int level, out IntPtr info);
    [DllImport("netapi32.dll")]
    static extern int NetApiBufferFree(IntPtr info);
    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    static extern int NetGetAadJoinInformation(string tenant, out IntPtr info);
    [DllImport("netapi32.dll")]
    static extern void NetFreeAadJoinInformation(IntPtr info);
    // The error of looking the SID up, 0 for none, and the kind of its account.
    static int LookUp(string sid, out int kind) {
      SecurityIdentifier account = new SecurityIdentifier(sid);
      byte[] bytes = new byte[account.BinaryLength];
      account.GetBinaryForm(bytes, 0);
      StringBuilder name = new StringBuilder(1024), domain = new StringBuilder(1024);
      uint nameLength = 1024, domainLength = 1024;
      return LookupAccountSidW(null, bytes, name, ref nameLength, domain, ref domainLength, out kind) ? 0 : Marshal.GetLastWin32Error();
    }
    // Whether the SID names a group of this machine or a domain; throws when Windows cannot say.
    public static bool IsGroup(string sid) {
      int kind;
      int error = LookUp(sid, out kind);
      if (error != 0) throw new Win32Exception(error);
      // SidTypeGroup, SidTypeAlias, SidTypeWellKnownGroup
      return kind == 2 || kind == 4 || kind == 5;
    }
    // This machine's DSROLE_MACHINE_ROLE; throws when Windows cannot say.
    static int Role() {
      IntPtr info;
      int error = DsRoleGetPrimaryDomainInformation(null, 1, out info);
      if (error != 0) throw new Win32Exception(error);
      int role = Marshal.ReadInt32(info);
      DsRoleFreeMemory(info);
      return role;
    }
    // DsRole_RoleBackupDomainController and up: its accounts are the domain's, and it may not know a new one yet
    static bool IsController(int role) { return role >= 4; }
    // Whether only this machine's own accounts can sign in to it: it is in a workgroup (DsRole_RoleStandaloneWorkstation or
    // DsRole_RoleStandaloneServer), and at most registered with Entra, not joined to it; throws when Windows cannot say.
    static bool OwnAccountsOnly(int role) {
      if (role != 0 && role != 2) return false;
      IntPtr info;
      int error = NetGetAadJoinInformation(null, out info);
      if (error != 0) throw new Win32Exception(error);
      if (info == IntPtr.Zero) return true;
      // DSREG_JOIN_INFO starts with its join type; DSREG_WORKPLACE_JOIN
      int kind = Marshal.ReadInt32(info);
      NetFreeAadJoinInformation(info);
      return kind == 2;
    }
    // Whether nobody can sign in as the SID, which Windows knows no account for: one deleted from this machine's own account database,
    // or, where only those accounts can sign in, any other, such as those a sandbox makes up. Throws when Windows cannot say.
    public static bool IsNobody(string sid) {
      int role = Role();
      if (IsController(role)) return false;
      IntPtr info;
      int error = NetUserModalsGet(null, 2, out info);
      if (error != 0) throw new Win32Exception(error);
      // USER_MODALS_INFO_2: the name of the account database, then its SID
      string machine = new SecurityIdentifier(Marshal.ReadIntPtr(info, IntPtr.Size)).Value + "-";
      NetApiBufferFree(info);
      bool own = sid.StartsWith(machine, StringComparison.Ordinal) && sid.IndexOf('-', machine.Length) < 0;
      // an account of a domain that is not reached looks the same as none
      if (!own && !OwnAccountsOnly(role)) return false;
      int kind;
      error = LookUp(sid, out kind);
      // ERROR_NONE_MAPPED
      if (error != 0 && error != 1332) throw new Win32Exception(error);
      return error == 1332;
    }
    // Whether nobody can sign in as the SID, which a sandbox lists as made up: Windows shows no account for it, whatever the error, since
    // one away from its domain gives another. Throws when Windows cannot say what this machine is.
    public static bool IsNobodyListed(string sid) {
      int kind;
      return !IsController(Role()) && LookUp(sid, out kind) != 0;
    }
  }
}
'@

# CreateProcess with STARTF_USESTDHANDLES and this process's own standard handles, Win32-OpenSSH's overlapped pipes: a .NET
# redirect would relay through new pipes, and a start without the flag passes no handles under CREATE_NO_WINDOW.
$ATTACH_SOURCE = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
namespace Damocles {
  public static class Attach {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo {
      public int cb; public string reserved; public string desktop; public string title;
      public int x; public int y; public int xSize; public int ySize; public int xCountChars; public int yCountChars; public int fillAttribute;
      public int flags; public short showWindow; public short reserved2; public IntPtr reserved3;
      public IntPtr stdInput; public IntPtr stdOutput; public IntPtr stdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation { public IntPtr process; public IntPtr thread; public int processId; public int threadId; }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, int flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInformation information);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    // STARTF_USESTDHANDLES hands the child only inheritable handles
    static IntPtr Inheritable(int which) {
      IntPtr handle = GetStdHandle(which);
      if (!SetHandleInformation(handle, 1, 1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "standard handle " + which);
      return handle;
    }
    public static int Run(string application, string commandLine, string[] environment) {
      StartupInfo startup = new StartupInfo();
      startup.cb = Marshal.SizeOf(typeof(StartupInfo));
      startup.flags = 0x100;
      startup.stdInput = Inheritable(-10);
      startup.stdOutput = Inheritable(-11);
      startup.stdError = Inheritable(-12);
      // CreateProcess wants the block sorted by name, case-insensitively
      string[] names = Array.ConvertAll(environment, entry => entry.Substring(0, entry.IndexOf('=')));
      string[] sorted = (string[])environment.Clone();
      Array.Sort(names, sorted, StringComparer.OrdinalIgnoreCase);
      // StringToHGlobalUni adds the block's second terminating NUL
      IntPtr block = Marshal.StringToHGlobalUni(string.Join("\0", sorted) + "\0");
      try {
        ProcessInformation information;
        // CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT
        if (!CreateProcessW(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, 0x08000400, block, null, ref startup, out information)) throw new Win32Exception(Marshal.GetLastWin32Error(), commandLine);
        CloseHandle(information.thread);
        try {
          if (WaitForSingleObject(information.process, 0xFFFFFFFF) != 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "waiting for " + commandLine);
          int code;
          if (!GetExitCodeProcess(information.process, out code)) throw new Win32Exception(Marshal.GetLastWin32Error(), "the exit code of " + commandLine);
          return code;
        } finally {
          CloseHandle(information.process);
        }
      } finally {
        Marshal.FreeHGlobal(block);
      }
    }
  }
}
'@

function Send-DamoclesLine([string]$json) {
  $bytes = [Text.Encoding]::UTF8.GetBytes("@@DAMOCLES $json`n")
  $DamoclesOut.Write($bytes, 0, $bytes.Length)
  $DamoclesOut.Flush()
}

function Write-DamoclesLog([string]$line) {
  [Console]::Error.WriteLine($line)
}

function Send-DamoclesFail([string]$code, [hashtable]$params = @{}) {
  Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'fail'; code = $code; params = $params })
  exit 1
}

function Send-DamoclesNotice([string]$code, [hashtable]$params = @{}) {
  Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'notice'; code = $code; params = $params })
}

function Send-DamoclesStep([string]$step) {
  Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'step'; step = $step })
}

# One argument as CommandLineToArgvW and the C runtime read it back.
function ConvertTo-DamoclesArgument([string]$arg) {
  if ($arg -ne '' -and $arg -notmatch '[\s"]') { return $arg }
  $escaped = [regex]::Replace($arg, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

# Runs a tool with both outputs copied to stderr, so neither reaches PowerShell's output; returns its exit code.
function Invoke-DamoclesTool([string]$file, [string[]]$arguments, [string]$cwd = '') {
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $file
  $info.Arguments = (($arguments | ForEach-Object { ConvertTo-DamoclesArgument $_ }) -join ' ')
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  # stdin is the app's protocol channel, never a tool's
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  if ($cwd -ne '') { $info.WorkingDirectory = $cwd }
  $process = [Diagnostics.Process]::Start($info)
  $process.StandardInput.Close()
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $process.WaitForExit()
  [Console]::Error.Write($stdout.Result)
  [Console]::Error.Write($stderr.Result)
  return $process.ExitCode
}

function Test-DamoclesWindowsBuild([int]$build) {
  if ($build -lt $NEEDED_BUILD) { Send-DamoclesFail 'windowsBuildTooOld' @{ found = [string]$build; needed = [string]$NEEDED_BUILD } }
}

function Get-DamoclesArch([string]$machine) {
  switch ($machine) {
    'AMD64' { return 'x64' }
    'ARM64' { return 'arm64' }
    default { Send-DamoclesFail 'unsupportedOs' @{ os = 'Windows'; arch = $machine } }
  }
}

function Get-DamoclesFreeMb([string]$folder) {
  $root = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($folder))
  return [int64][Math]::Floor((New-Object IO.DriveInfo $root).AvailableFreeSpace / 1MB)
}

function Test-DamoclesSpace([string]$folder) {
  $mb = Get-DamoclesFreeMb $folder
  if ($mb -lt $NEEDED_MB) { Send-DamoclesFail 'lowSpace' @{ folder = $folder; freeMb = $mb; neededMb = $NEEDED_MB } }
}

# The Git Bash the agent's Bash tool would run, where Git for Windows installs it or in an absolute PATH folder; WSL's
# System32\bash.exe is not Git Bash.
function Find-DamoclesGitBash([string[]]$programFolders, [string]$pathValue) {
  foreach ($root in $programFolders) {
    if ($root -and [IO.Path]::IsPathRooted($root)) {
      $candidate = Join-Path $root 'Git\bin\bash.exe'
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
  }
  foreach ($folder in ($pathValue -split ';')) {
    if ($folder -and [IO.Path]::IsPathRooted($folder) -and $folder -notmatch '\\System32\\?$') {
      $candidate = Join-Path $folder 'bash.exe'
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
  }
  return $null
}

function Test-DamoclesGitBash([string[]]$programFolders, [string]$pathValue) {
  if ($null -eq (Find-DamoclesGitBash $programFolders $pathValue)) { Send-DamoclesNotice 'noGitBash' }
}

# The PSModulePath the stage inherited and the execution policy stage 0 kept ($DamoclesInheritedExecutionPolicy) as NAME=value
# entries, none for one the stage did not inherit.
function Get-DamoclesInheritedEntries {
  $inherited = [ordered]@{ PSModulePath = $DamoclesInheritedModulePath; PSExecutionPolicyPreference = $DamoclesInheritedExecutionPolicy }
  return @($inherited.GetEnumerator() | Where-Object { $null -ne $_.Value } | ForEach-Object { "$($_.Key)=$($_.Value)" })
}

# The stage's environment as NAME=value entries for a process it starts, with the PSModulePath and execution policy it
# inherited in place of its own, so the stage's Bypass reaches no daemon, terminal host or shell.
function Get-DamoclesChildEnvironment {
  return [string[]](@(Get-ChildItem Env: | Where-Object { @('PSModulePath', 'PSExecutionPolicyPreference') -notcontains $_.Name } | ForEach-Object { "$($_.Name)=$($_.Value)" }) + @(Get-DamoclesInheritedEntries))
}

# Starts a command line outside the ssh session's job object; $null when WMI refuses it (policy or a blocked service).
function Start-DamoclesWmi([string]$commandLine, [string]$cwd) {
  try {
    $environment = [string[]](Get-DamoclesChildEnvironment)
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ EnvironmentVariables = $environment; ShowWindow = [uint16]0 }
    $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $commandLine; CurrentDirectory = $cwd; ProcessStartupInformation = $startup }
  } catch {
    Write-DamoclesLog "[stage1] WMI process creation failed: $($_.Exception.Message)"
    return $null
  }
  if ($result.ReturnValue -ne 0) {
    Write-DamoclesLog "[stage1] Win32_Process.Create answered $($result.ReturnValue)"
    return $null
  }
  return $result.ProcessId
}

function Test-DamoclesWmi {
  $cmd = Join-Path $env:SystemRoot 'System32\cmd.exe'
  if ($null -eq (Start-DamoclesWmi "$(ConvertTo-DamoclesArgument $cmd) /d /c exit 0" $env:SystemRoot)) { Send-DamoclesNotice 'wmiBlocked' }
}

function Expand-DamoclesHome([string]$folder) {
  if ($folder -eq '~') { return $env:USERPROFILE }
  if ($folder.StartsWith('~/') -or $folder.StartsWith('~\')) { return (Join-Path $env:USERPROFILE $folder.Substring(2)) }
  return $folder
}

# Put together as text: Join-Path throws for a drive that is not there.
function Get-DamoclesInstallDir([string]$folder, [string]$user) {
  if ($folder -ne '') { return (Expand-DamoclesHome $folder).Replace('/', '\').TrimEnd('\') + '\' + $user }
  return (Join-Path $env:USERPROFILE '.damocles\server')
}

function Test-DamoclesLink([string]$path) {
  return ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0
}

# A path as one spelling for comparisons: the final path of one that exists (8.3 names expanded, junctions and links
# followed), else the absolute path; backslashes, no trailing separator.
function Get-DamoclesFinalPath([string]$path) {
  $full = [IO.Path]::GetFullPath($path)
  if (-not (Test-Path -LiteralPath $full)) { return $full.TrimEnd('\', '/') }
  if (-not ('Damocles.FinalPath' -as [type])) { Add-DamoclesType $FINAL_PATH_SOURCE }
  return [Damocles.FinalPath]::Of($full).TrimEnd('\', '/')
}

# What a link or junction at $path leads to, else $path as it is, so that only a link costs a compile; throws when that is nothing.
function Get-DamoclesReached([string]$path) {
  if (Test-DamoclesLink $path) { return Get-DamoclesFinalPath $path }
  return $path
}

function Get-DamoclesUserSid {
  return [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}

# The accounts a folder of this user may grant: the user, SYSTEM, Administrators, CREATOR OWNER (whose grant goes to whoever
# could already create there), OWNER RIGHTS (the owner's own, and the owner is checked) and TrustedInstaller.
function Get-DamoclesTrustedSids {
  return @((Get-DamoclesUserSid), 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
}

# write data, append data, write extended attributes, delete child, write attributes, delete, write DAC, write owner, generic
# all and generic write
$WRITE_RIGHTS = 0x2 -bor 0x4 -bor 0x10 -bor 0x40 -bor 0x100 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000
# read data (list folder), read extended attributes, generic read and generic all
$READ_RIGHTS = 0x1 -bor 0x8 -bor 0x80000000 -bor 0x10000000
# an app container or capability, whose allow entry lets no other account in: a program in a container needs its user's grant too
$APP_CONTAINER_SID = '^S-1-15-[23]-'

# The accounts in the text of a cap_sid: one alone, or JSON of two and of two maps from a path to one (Codex's
# codex-rs/windows-sandbox-rs/src/cap.rs). Throws for any other text, and never says what it holds.
function Get-DamoclesMadeUpSids([string]$text) {
  $sids = @($text.Trim())
  if ($sids[0].StartsWith('{')) {
    try { $list = ConvertFrom-Json $sids[0] } catch { throw 'it is no list of accounts' }
    $sids = @($list.workspace, $list.readonly)
    foreach ($map in @($list.workspace_by_cwd, $list.writable_root_by_path)) {
      if ($null -eq $map) { continue }
      if ($map -isnot [Management.Automation.PSCustomObject]) { throw 'it is no list of accounts' }
      $sids += @($map.PSObject.Properties | ForEach-Object { , $_.Value })
    }
  }
  foreach ($sid in $sids) { if ($sid -isnot [string] -or $sid -cnotmatch '^S-1-5-21(?:-[0-9]{1,10}){4}\z') { throw 'it is no list of accounts' } }
  return $sids
}

$script:MadeUp = $null
# Whether Codex's Windows sandbox lists $sid as an account it made up, in the cap_sid of ~\.codex or of CODEX_HOME, since entries made
# under either stay. One that another account could have changed, the listed ones included, lists nothing (Damocles.TrustedFile).
function Test-DamoclesMadeUp([string]$sid) {
  if ($null -eq $script:MadeUp) {
    $script:MadeUp = @()
    $files = @()
    foreach ($folder in @("$env:USERPROFILE\.codex", $env:CODEX_HOME)) {
      if ([string]::IsNullOrEmpty($folder)) { continue }
      # a relative one is another for each working folder, and the accounts of a network folder's permissions are another machine's
      if ($folder -notmatch '^[A-Za-z]:[\\/]') {
        Write-DamoclesLog '[stage1] the list of accounts Codex made up is not read from CODEX_HOME, which is no full path on a drive'
        continue
      }
      $file = "$folder\cap_sid"
      try {
        $file = [IO.Path]::GetFullPath($file)
        if ($files -contains $file -or -not [IO.File]::Exists($file)) { continue }
        $files += $file
        $script:MadeUp += @(Get-DamoclesMadeUpSids ([Damocles.TrustedFile]::Text($file, (Get-DamoclesTrustedSids), $WRITE_RIGHTS, 1MB)))
      } catch {
        Write-DamoclesLog "[stage1] $file, the list of accounts Codex made up, is not used: $($_.Exception.GetBaseException().Message)"
      }
    }
  }
  return $script:MadeUp -ccontains $sid
}

$script:Nobodies = @{}
# Whether nobody can sign in as $sid, which an allow entry of $path names (Damocles.Accounts.IsNobody, and IsNobodyListed for one
# Codex's sandbox made up); $false for every account Windows does not say so of. An owner is never asked about: what such an account
# made or took is still another account's.
function Test-DamoclesNobody([string]$sid, [string]$path) {
  if ($sid -notmatch '^S-1-5-21-') { return $false }
  if (-not $script:Nobodies.ContainsKey($sid)) {
    $script:Nobodies[$sid] = $false
    try {
      if (-not ('Damocles.FinalPath' -as [type])) { Add-DamoclesType $FINAL_PATH_SOURCE }
      try {
        $script:Nobodies[$sid] = [Damocles.Accounts]::IsNobody($sid)
      } catch {
        if (-not (Test-DamoclesMadeUp $sid)) { throw }
      }
      if (-not $script:Nobodies[$sid] -and (Test-DamoclesMadeUp $sid)) { $script:Nobodies[$sid] = [Damocles.Accounts]::IsNobodyListed($sid) }
      if ($script:Nobodies[$sid]) { Write-DamoclesLog "[stage1] entries for $sid, an account nobody has, let nobody in; the first is on $($path.Replace('\\?\', ''))" }
    } catch {
      Write-DamoclesLog "[stage1] looking up whether anybody has the account $sid failed: $($_.Exception.GetBaseException().Message)"
    }
  }
  return $script:Nobodies[$sid]
}

# Whether only the trusted accounts may change the folder $folder, or what a link there leads to, or, through inheritance, what is
# made in it; with $countRead, read it too. With $leaveNobody, for a look at ~\.damocles before any change, an entry for nobody
# counts for nothing. $false when its permissions cannot be read, and for anything but a folder.
function Test-DamoclesFolderPrivate([string]$folder, [bool]$countRead = $false, [bool]$leaveNobody = $false) {
  $trusted = Get-DamoclesTrustedSids
  $mask = $WRITE_RIGHTS
  if ($countRead) { $mask = $mask -bor $READ_RIGHTS }
  try {
    $reached = Get-DamoclesReached $folder
    # DirectorySecurity reads a plain file's permissions too
    if (([IO.File]::GetAttributes($reached) -band [IO.FileAttributes]::Directory) -eq 0) { return $false }
    $acl = New-Object Security.AccessControl.DirectorySecurity($reached, [Security.AccessControl.AccessControlSections]'Access, Owner')
  } catch {
    Write-DamoclesLog "[stage1] reading the permissions of $folder failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
  if ($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { return $false }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    $sid = $rule.IdentityReference.Value
    if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $trusted -contains $sid -or $sid -match $APP_CONTAINER_SID) { continue }
    if (([int]$rule.FileSystemRights -band $mask) -ne 0 -and -not ($leaveNobody -and (Test-DamoclesNobody $sid $reached))) { return $false }
  }
  return $true
}

# Makes folder $folder, whose parent exists, owned by this user and with a protected ACL of full control for the user and SYSTEM
# alone from its creation on, which everything made in it inherits; $false when it cannot be. One that is there already stays as it
# is, whoever made it, so the caller checks what is there.
function New-DamoclesPrivateFolder([string]$folder) {
  $user = Get-DamoclesUserSid
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetSecurityDescriptorSddlForm("O:${user}D:P(A;OICI;FA;;;$user)(A;OICI;FA;;;SY)")
  try {
    # each edition's own call of CreateDirectoryW with a security descriptor, so nothing is compiled for it
    if ($PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::Create((New-Object IO.DirectoryInfo $folder), $acl) } else { [void][IO.Directory]::CreateDirectory($folder, $acl) }
    return $true
  } catch {
    Write-DamoclesLog "[stage1] making $folder failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
}

# How an account shows in a refusal's evidence: every account for Everyone and Authenticated Users, a user for the accounts
# services run as, LOCAL SERVICE and NETWORK SERVICE, which Windows calls groups, else a group or user as Windows says, and a user
# when it cannot, as for a domain it does not reach.
function Get-DamoclesAccountKind([string]$sid) {
  if (@('S-1-1-0', 'S-1-5-11') -contains $sid) { return 'everyone' }
  if (@('S-1-5-19', 'S-1-5-20') -contains $sid) { return 'user' }
  if ($sid -match '^S-1-5-32-' -or $sid -match '^S-1-5-\d+$' -or $sid -match '^S-1-5-21-.*-(51[2-9]|520|553|57[12])$') { return 'group' }
  try {
    if (-not ('Damocles.FinalPath' -as [type])) { Add-DamoclesType $FINAL_PATH_SOURCE }
    if ([Damocles.Accounts]::IsGroup($sid)) { return 'group' }
  } catch {
    Write-DamoclesLog "[stage1] looking up the account $sid failed: $($_.Exception.GetBaseException().Message)"
  }
  return 'user'
}

function Get-DamoclesAccountName([string]$sid) {
  try {
    return (New-Object Security.Principal.SecurityIdentifier $sid).Translate([Security.Principal.NTAccount]).Value
  } catch {
    return $sid
  }
}

# The full path $path in the form that Windows PowerShell reads past 260 characters too. A drive without its separator is its root,
# which that form would take for the volume.
function Get-DamoclesLongPath([string]$path) {
  if ($path.StartsWith('\\')) { return $path }
  if ($path.EndsWith(':')) { $path = "$path\" }
  return "\\?\$path"
}

# folderNotPrivate's parameters for the class $exposure of ~\.damocles $data, which $top is or leads to, with the evidence that the
# account $sid, ? for one this user may not see, may $access (read or change) $entry in $top.
function Get-DamoclesEvidence([string]$data, [string]$top, [string]$exposure, [string]$entry, [string]$access, [string]$sid) {
  $kind = 'user'
  if ($sid -ne '?') { $kind = Get-DamoclesAccountKind $sid }
  $name = ''
  if ($kind -ne 'everyone') { $name = Get-DamoclesAccountName $sid }
  $keys = 0
  $ssh = Join-Path $data 'ssh'
  if (Test-Path -LiteralPath $ssh -PathType Container) {
    try {
      $keys = @(Get-ChildItem -LiteralPath $ssh -File -Force -Filter 'id_ed25519*' | Where-Object { $_.Name -notlike '*.pub' }).Count
    } catch {
      Write-DamoclesLog "[stage1] counting the keys in $ssh failed: $($_.Exception.GetBaseException().Message)"
    }
  }
  # the entry as the user knows the folder, not where a link there leads
  return @{ folder = $data; exposure = $exposure; entry = "$data$($entry.Substring($top.Length))"; access = $access; whoKind = $kind; whoName = $name; acl = 0; sshKeys = $keys }
}

# The class and evidence of ~\.damocles $data as folderNotPrivate's parameters, the first entry another account may change or else
# read (docs/invariants.md "`~/.damocles` is the user's alone"); $null when there is none. Throws when $data itself cannot be read,
# or when nothing was found but something in it could not be looked at: that tells nothing about it.
function Get-DamoclesExposure([string]$data) {
  $trusted = Get-DamoclesTrustedSids
  $top = Get-DamoclesReached $data
  $server = Join-Path $top 'server'
  $read = $null
  $found = $null
  $unread = $null
  $stack = New-Object Collections.Generic.Stack[object]
  $stack.Push(@{ path = $top; handed = @() })
  while ($null -eq $found -and $stack.Count -gt 0) {
    $item = $stack.Pop()
    $path = $item.path
    $long = Get-DamoclesLongPath $path
    $runFolder = $path -eq $server
    $isLink = $false
    try {
      $attributes = [IO.File]::GetAttributes($long)
      $isFolder = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
      $isLink = ($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
      $runFolder = $runFolder -or ($isFolder -and (Split-Path -Parent $path) -eq $server -and (Split-Path -Leaf $path) -like 'run-*')
      $sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
      $judged = $long
      if ($runFolder -and $isLink) { $judged = Get-DamoclesLongPath (Get-DamoclesFinalPath $path) }
      if ($isFolder) { $acl = New-Object Security.AccessControl.DirectorySecurity($judged, $sections) } else { $acl = New-Object Security.AccessControl.FileSecurity($judged, $sections) }
    } catch {
      $failure = $_.Exception.GetBaseException()
      Write-DamoclesLog "[stage1] reading the permissions of $path failed: $($failure.Message)"
      if ($path -eq $top) { throw }
      # a link there that leads nowhere counts as anyone's to change, as on POSIX
      if ($runFolder -and $isLink) {
        $found = @{ entry = $path; access = 'change'; sid = 'S-1-1-0' }
      } elseif ([IO.File]::Exists($long) -or [IO.Directory]::Exists($long)) {
        # an entry that refuses this user its permissions counts as another account's, since nothing shows whose it is
        if ($failure -is [UnauthorizedAccessException]) { $found = @{ entry = $path; access = 'change'; sid = '?' } } else { $unread = $failure }
      }
      continue
    }
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    # stage 1 refuses a plain file in the server folder's place, whatever its permissions
    if ($trusted -notcontains $owner -or ($path -eq $server -and -not [IO.Directory]::Exists($judged))) {
      $found = @{ entry = $path; access = 'change'; sid = $owner }
      break
    }
    $ownInherited = $path -eq $top -or $runFolder -or $acl.AreAccessRulesProtected
    $handing = @()
    $granted = ''
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      $sid = $rule.IdentityReference.Value
      if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
      $rights = [int]$rule.FileSystemRights
      $changes = ($rights -band $WRITE_RIGHTS) -ne 0
      $reads = ($rights -band $READ_RIGHTS) -ne 0
      if ($reads -and $rule.InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]::None) { $handing += $sid }
      if ($trusted -contains $sid -or $sid -match $APP_CONTAINER_SID -or (Test-DamoclesNobody $sid $path)) { continue }
      if ($granted -eq '') { $granted = $sid }
      if ($changes) {
        $found = @{ entry = $path; access = 'change'; sid = $sid }
        break
      }
      # judged in the folder that hands it down
      if ($rule.IsInherited -and -not $ownInherited -and $item.handed -contains $sid) { continue }
      if ($reads) {
        if ($runFolder) {
          $found = @{ entry = $path; access = 'read'; sid = $sid }
          break
        }
        if ($null -eq $read) { $read = @{ entry = $path; access = 'read'; sid = $sid } }
      }
    }
    if ($null -ne $found -or -not $isFolder -or $isLink) { continue }
    try {
      $children = @([IO.Directory]::GetFileSystemEntries($long) | ForEach-Object { [IO.Path]::GetFileName($_) } | Where-Object { $path -ne $top -or $_ -notlike '.damocles-quarantine-*' })
    } catch {
      $failure = $_.Exception.GetBaseException()
      Write-DamoclesLog "[stage1] listing $path failed: $($failure.Message)"
      if ($path -eq $top) { throw }
      if ([IO.Directory]::Exists($long)) {
        # what lies in a folder this user may not list may be open to any account the folder grants something
        if ($granted -ne '' -and $failure -is [UnauthorizedAccessException]) { $found = @{ entry = $path; access = 'change'; sid = $granted } } else { $unread = $failure }
      }
      continue
    }
    [array]::Reverse($children)
    foreach ($child in $children) { $stack.Push(@{ path = "$path\$child"; handed = $handing }) }
  }
  $marker = Join-Path $server 'repair-pending'
  $exposure = 'write'
  if ($null -eq $found -and $null -ne $read) {
    $found = $read
    $exposure = 'read'
  } elseif ($null -eq $found) {
    if (-not (Test-Path -LiteralPath $marker)) {
      if ($null -ne $unread) { throw $unread }
      return $null
    }
    $markerOwner = Get-DamoclesUserSid
    try { $markerOwner = (New-Object Security.AccessControl.FileSecurity($marker, [Security.AccessControl.AccessControlSections]::Owner)).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { Write-DamoclesLog "[stage1] reading the owner of $marker failed: $($_.Exception.GetBaseException().Message)" }
    $found = @{ entry = $marker; access = 'change'; sid = $markerOwner }
  }
  if (Test-Path -LiteralPath $marker) { $exposure = 'write' }
  return Get-DamoclesEvidence $data $top $exposure $found.entry $found.access $found.sid
}

# Refuses ~\.damocles $data, which failed the privacy check, with its class and evidence. With nothing found, the folder itself is
# the evidence, as its owner's (? when that cannot be read either); a plain file, or a link there that leads nowhere or to one, is a
# home that cannot hold it.
function Send-DamoclesNotPrivate([string]$data) {
  $top = ''
  try { $top = Get-DamoclesReached $data } catch { Write-DamoclesLog "[stage1] $data leads nowhere: $($_.Exception.GetBaseException().Message)" }
  if (-not [IO.Directory]::Exists($top)) { Send-DamoclesFail 'noexec' @{ folder = $data; reason = 'homeNotWritable' } }
  $params = $null
  try { $params = Get-DamoclesExposure $data } catch { Write-DamoclesLog "[stage1] $data could not be classified: $($_.Exception.GetBaseException().Message)" }
  if ($null -eq $params) {
    $owner = ''
    try { $owner = (New-Object Security.AccessControl.DirectorySecurity($top, [Security.AccessControl.AccessControlSections]::Owner)).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { $owner = '?' }
    $params = @{ folder = $data; exposure = 'read'; entry = $data; access = 'read'; whoKind = 'user'; whoName = (Get-DamoclesAccountName $owner); acl = 0; sshKeys = 0 }
  }
  Send-DamoclesFail 'folderNotPrivate' $params
}

# Makes $folder, ~\.damocles or a folder in it, private when it is missing. The check after it judges what is there, which another
# connect of the user's, or another account, may have made meanwhile.
function Initialize-DamoclesPrivateFolder([string]$folder) {
  if (Test-Path -LiteralPath $folder) { return }
  if (-not (New-DamoclesPrivateFolder $folder)) { Send-DamoclesFail 'noexec' @{ folder = $folder; reason = 'homeNotWritable' } }
}

# ~\.damocles holds tokens, chats and settings, so every connect makes it private when missing and refuses it while another
# account may read or change it or a repair of it is pending; then the same for ~\.damocles\server, where the run folders live.
function Initialize-DamoclesDataFolder {
  $data = Join-Path $env:USERPROFILE '.damocles'
  Initialize-DamoclesPrivateFolder $data
  if (-not (Test-DamoclesFolderPrivate $data $true $true)) { Send-DamoclesNotPrivate $data }
  $server = Join-Path $data 'server'
  $marker = Join-Path $server 'repair-pending'
  if (Test-Path -LiteralPath $marker) {
    $hosts = @()
    try { $hosts = @([IO.File]::ReadAllLines($marker) | Where-Object { $_ -cmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$' -and $_ -ne [Environment]::MachineName } | Select-Object -First 8) } catch { $hosts = @() }
    Send-DamoclesFail 'repairPending' @{ folder = $data; hosts = ($hosts -join ' ') }
  }
  Initialize-DamoclesPrivateFolder $server
  if (-not (Test-DamoclesFolderPrivate $server $true $true)) { Send-DamoclesNotPrivate $data }
}

# Makes a missing <install> private, and a missing <folder> above it, which may be shared, with the rights its parent hands down;
# then refuses an <install> in a configured folder others may change, one another account made first included. The default is
# ~\.damocles\server, which Initialize-DamoclesDataFolder made and checked.
function Initialize-DamoclesInstall([string]$install, [bool]$configured) {
  if (-not (Test-Path -LiteralPath $install -PathType Container)) {
    try { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $install)) } catch { Write-DamoclesLog "[stage1] making the folder of $install failed: $($_.Exception.GetBaseException().Message)" }
    if (-not (New-DamoclesPrivateFolder $install)) { Send-DamoclesFail 'noexec' @{ folder = $install; reason = 'notWritable' } }
  }
  if ($configured -and -not (Test-DamoclesFolderPrivate $install)) { Send-DamoclesFail 'installFolderUnsafe' @{ folder = $install } }
  Test-DamoclesSpace $install
}

function Test-DamoclesPidAlive([int]$processId) {
  return $null -ne (Get-Process -Id $processId -ErrorAction SilentlyContinue)
}

# install.lock is a directory whose owner file names `<host> <pid>`: stale when that pid is gone on this host, or after
# LOCK_STALE_OTHER_HOST_MIN minutes when another host took it.
function Test-DamoclesLockStale([string]$lock) {
  $ownerFile = Join-Path $lock 'owner'
  $owner = ''
  # a stage releasing the lock may remove the file between any check and the read
  try { $owner = ([IO.File]::ReadAllText($ownerFile)).Trim() } catch { $owner = '' }
  $parts = $owner -split ' '
  if ($owner -ne '' -and $parts.Count -eq 2 -and $parts[0] -eq [Environment]::MachineName -and $parts[1] -match '^\d+$') {
    return -not (Test-DamoclesPidAlive ([int]$parts[1]))
  }
  $item = Get-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
  return ($null -ne $item) -and ($item.LastWriteTime -lt (Get-Date).AddMinutes(-$LOCK_STALE_OTHER_HOST_MIN))
}

function New-DamoclesDirectory([string]$path) {
  try {
    [void](New-Item -ItemType Directory -Path $path -ErrorAction Stop)
    return $true
  } catch {
    return $false
  }
}

# A stale lock is removed only under the takeover lock, as on POSIX targets.
function Remove-DamoclesStaleLock([string]$lock) {
  $takeover = "$lock.takeover"
  $item = Get-Item -LiteralPath $takeover -Force -ErrorAction SilentlyContinue
  if ($null -ne $item -and $item.LastWriteTime -lt (Get-Date).AddMinutes(-1)) { Remove-Item -LiteralPath $takeover -Force -ErrorAction SilentlyContinue }
  if (-not (New-DamoclesDirectory $takeover)) { return $false }
  if (Test-DamoclesLockStale $lock) { Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $takeover -Force
  return -not (Test-Path -LiteralPath $lock)
}

# Takes the lock at once, taking over a stale one; $false while a live stage holds it.
function Enter-DamoclesLockNow([string]$lock) {
  if (-not (New-DamoclesDirectory $lock)) {
    if (-not ((Test-DamoclesLockStale $lock) -and (Remove-DamoclesStaleLock $lock) -and (New-DamoclesDirectory $lock))) { return $false }
  }
  [IO.File]::WriteAllText((Join-Path $lock 'owner'), "$([Environment]::MachineName) $PID`n")
  return $true
}

function Enter-DamoclesLock([string]$lock) {
  $waited = 0
  while (-not (Enter-DamoclesLockNow $lock)) {
    $waited++
    if ($waited -gt $LOCK_WAIT_S) { Send-DamoclesFail 'unknown' @{ reason = 'installLocked' } }
    Start-Sleep -Seconds 1
  }
}

function Exit-DamoclesLock([string]$lock) {
  Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue
}

# Removes a staging folder; $false, with the failure on stderr, while a file in it is open, which a later install tries again.
function Remove-DamoclesStaging([string]$staging) {
  try {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction Stop
    return $true
  } catch {
    Write-DamoclesLog "[stage1] removing $staging failed, so a later install tries again: $($_.Exception.Message)"
    return $false
  }
}

function Remove-DamoclesOldStaging([string]$install) {
  $cutoff = (Get-Date).AddMinutes(-$STAGING_STALE_MIN)
  Get-ChildItem -LiteralPath $install -Directory -Force -Filter '.staging-*' | Where-Object { $_.LastWriteTime -lt $cutoff } | ForEach-Object { [void](Remove-DamoclesStaging $_.FullName) }
}

function New-DamoclesStaging([string]$install) {
  $bytes = New-Object byte[] 6
  (New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($bytes)
  $path = Join-Path $install ('.staging-' + (($bytes | ForEach-Object { $_.ToString('x2') }) -join ''))
  [void](New-Item -ItemType Directory -Path $path -ErrorAction Stop)
  return $path
}

function Send-DamoclesProgress([string]$file, [int64]$size) {
  $item = Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
  if ($null -ne $item) { Send-DamoclesLine ('{"progress":' + ([Math]::Min($item.Length, $size) / $size).ToString('0.000', [Globalization.CultureInfo]::InvariantCulture) + '}') }
}

# A failed try's code: http<status> for an HTTP answer, else the WebException status camel-cased, else other.
function Get-DamoclesDownloadFailure([Exception]$exception) {
  while ($null -ne $exception -and $exception -isnot [Net.WebException]) { $exception = $exception.InnerException }
  if ($null -eq $exception) { return 'other' }
  if ($null -ne $exception.Response -and $exception.Response -is [Net.HttpWebResponse]) { return 'http' + [int]$exception.Response.StatusCode }
  $status = [string]$exception.Status
  return $status.Substring(0, 1).ToLowerInvariant() + $status.Substring(1)
}

# One try; $null on success, else the failure's code. WebClient creates the file anew, so no partial bytes are resumed.
function Invoke-DamoclesDownloadTry([string]$url, [string]$file, [int64]$size) {
  $client = New-Object Net.WebClient
  try {
    $task = $client.DownloadFileTaskAsync($url, $file)
    while (-not $task.Wait(1000)) { Send-DamoclesProgress $file $size }
    return $null
  } catch {
    Write-DamoclesLog "[stage1] the download failed: $($_.Exception.Message)"
    return Get-DamoclesDownloadFailure $_.Exception
  } finally {
    $client.Dispose()
  }
}

# curl --retry's policy: up to DOWNLOAD_RETRIES more tries, waiting 1 s and doubling; an HTTP 4xx other than 408 and 429 is
# final. Progress is the staged file's size against the package's, as on POSIX targets. The URL - (an unpublished build)
# fails at once, so the upload follows.
function Invoke-DamoclesDownload([string]$url, [string]$file, [int64]$size) {
  if ($url -eq '-') { return $false }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $delay = 1
  for ($attempt = 1; ; $attempt++) {
    $failure = Invoke-DamoclesDownloadTry $url $file $size
    if ($null -eq $failure) { return $true }
    Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'downloadFailed'; attempt = $attempt; reason = $failure })
    if ($attempt -gt $DOWNLOAD_RETRIES -or ($failure -match '^http4\d\d$' -and $failure -ne 'http408' -and $failure -ne 'http429')) { return $false }
    Start-Sleep -Seconds $delay
    $delay *= 2
  }
}

# Reads one line of stdin byte by byte, so nothing past it is consumed.
function Read-DamoclesLine {
  $line = New-Object IO.MemoryStream
  while ($true) {
    $byte = $DamoclesIn.ReadByte()
    if ($byte -lt 0) { return $null }
    if ($byte -eq 10) { break }
    $line.WriteByte([byte]$byte)
  }
  return [Text.Encoding]::ASCII.GetString($line.ToArray())
}

# The app answers an upload request with `<length>\n<bytes>` from its artifact cache; exactly that many bytes are read.
function Receive-DamoclesUpload([string]$file, [int64]$size) {
  Send-DamoclesLine '{"kind":"upload"}'
  $length = Read-DamoclesLine
  if ($length -ne [string]$size) { return $false }
  $out = [IO.File]::Create($file)
  try {
    $buffer = New-Object byte[] 65536
    $left = $size
    while ($left -gt 0) {
      $read = $DamoclesIn.Read($buffer, 0, [int][Math]::Min($buffer.Length, $left))
      if ($read -le 0) { return $false }
      $out.Write($buffer, 0, $read)
      $left -= $read
    }
  } finally {
    $out.Dispose()
  }
  return $true
}

# The version an installed version folder holds: a version-named <version>-<target> folder with the package's
# server-package.json; '' for anything else, which no stage or removal touches. remove-windows.ps1 has the same function.
function Get-DamoclesDirVersion([string]$path) {
  $name = Split-Path -Leaf $path
  if (-not (Test-Path -LiteralPath (Join-Path $path 'server-package.json') -PathType Leaf)) { return '' }
  if ($name -match '^([0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]*)?)-win32-(x64|arm64)$') { return $Matches[1] }
  return ''
}

function Test-DamoclesVersionDir([string]$path) {
  return (Get-DamoclesDirVersion $path) -ne ''
}

# Whether version folder $path holds a complete install: the launcher and the package's manifest.
function Test-DamoclesInstalled([string]$path) {
  return (Test-Path -LiteralPath (Join-Path $path 'node\node.exe') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $path 'server-package.json') -PathType Leaf)
}

# Every run folder's daemon pid file and terminal host records <pid>.json, the only names token.ts reads.
function Get-DamoclesPidFiles {
  $server = Join-Path $env:USERPROFILE '.damocles\server'
  if (-not (Test-Path -LiteralPath $server)) { return @() }
  return @(Get-ChildItem -LiteralPath $server -Directory -Force -Filter 'run-*' | ForEach-Object {
      Join-Path $_.FullName 'daemon.pid'
      $hosts = Join-Path $_.FullName 'terminal-hosts'
      if (Test-Path -LiteralPath $hosts -PathType Container) { Get-ChildItem -LiteralPath $hosts -File -Force -Filter '*.json' | Where-Object { $_.Name -cmatch '^[1-9][0-9]{0,14}\.json$' } | ForEach-Object { $_.FullName } }
    } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
}

function Read-DamoclesPidRecord([string]$file) {
  try {
    return ([IO.File]::ReadAllText($file) | ConvertFrom-Json)
  } catch {
    return $null
  }
}

# The versions recently touched pid files name, a daemon's or a terminal host's; with $exceptRun (run-<key>), only other
# machines' (this machine's daemon and terminal hosts are Test-DamoclesDaemonRunsFrom's).
function Get-DamoclesLiveVersions([string]$exceptRun = '') {
  $cutoff = (Get-Date).AddMinutes(-$LIVE_PID_FILE_MIN)
  return @(Get-DamoclesPidFiles | Where-Object { ($exceptRun -eq '' -or -not $_.Contains("\$exceptRun\")) -and (Get-Item -LiteralPath $_ -Force).LastWriteTime -ge $cutoff } | ForEach-Object { (Read-DamoclesPidRecord $_).version } | Where-Object { $_ -is [string] })
}

# Removes version folder $dir by moving it out of place first, as a staging folder, which Windows refuses while a file in it is
# open: a refusal leaves the folder whole for a later install, and what a failed delete leaves goes with the old staging folders.
# $true once nothing of it is left.
function Remove-DamoclesVersionDir([string]$install, [string]$dir) {
  $staging = Join-Path $install ".staging-$(Split-Path -Leaf $dir)"
  try {
    [IO.Directory]::Move($dir, $staging)
  } catch {
    Write-DamoclesLog "[stage1] pruning $dir failed, so a later install tries again: $($_.Exception.Message)"
    return $false
  }
  return Remove-DamoclesStaging $staging
}

# Keeps the current version, every version a live daemon's or terminal host's pid file names, every folder a live one of this
# machine runs from (a record a suspend kept from its touch looks stale), and the newest previous one.
function Invoke-DamoclesPrune([string]$install, [string]$current) {
  $keep = Get-DamoclesLiveVersions
  # by name: a listing spells the folder in full, the setting may not (C:/tools, an 8.3 name)
  $others = @(Get-ChildItem -LiteralPath $install -Directory -Force | Where-Object { (Test-DamoclesVersionDir $_.FullName) -and $_.Name -ne (Split-Path -Leaf $current) } | Sort-Object LastWriteTime -Descending)
  foreach ($dir in ($others | Select-Object -Skip 1)) {
    if ($keep -notcontains (Get-DamoclesDirVersion $dir.FullName) -and -not (Test-DamoclesDaemonRunsFrom $dir.FullName)) { [void](Remove-DamoclesVersionDir $install $dir.FullName) }
  }
}

function Test-DamoclesDaemonRunsFrom([string]$folder) {
  $prefix = "$(Get-DamoclesFinalPath $folder)\"
  foreach ($file in Get-DamoclesPidFiles) {
    $record = Read-DamoclesPidRecord $file
    if ($null -eq $record -or -not ($record.pid -is [int] -or $record.pid -is [int64])) { continue }
    $process = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if ($null -ne $process -and $process.Path -and (Get-DamoclesFinalPath $process.Path).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

# Removes Damocles' own entries from the previous <install> under its install lock, never the folder itself, which may be
# shared. Reports settled once nothing of Damocles is left there; a daemon of this machine running from it, a live lock, a
# version another machine's live pid file names, or an entry with a file open in it defers that to a later connect.
function Clear-DamoclesPrevious([string]$previous, [string]$install) {
  if (-not (Test-Path -LiteralPath $previous -PathType Container) -or (Get-DamoclesFinalPath $previous) -eq (Get-DamoclesFinalPath $install)) {
    Send-DamoclesLine '{"kind":"settled"}'
    return
  }
  if (Test-DamoclesDaemonRunsFrom $previous) { return }
  $lock = Join-Path $previous 'install.lock'
  if (-not (Enter-DamoclesLockNow $lock)) { return }
  $keep = Get-DamoclesLiveVersions "run-$(Get-DamoclesRunKey)"
  $kept = $false
  foreach ($entry in @(Get-ChildItem -LiteralPath $previous -Force)) {
    $version = Get-DamoclesDirVersion $entry.FullName
    if ($version -ne '') {
      if ($keep -contains $version -or -not (Remove-DamoclesVersionDir $previous $entry.FullName)) { $kept = $true }
    } elseif ($entry.Name -like '.staging-*') {
      if (-not (Remove-DamoclesStaging $entry.FullName)) { $kept = $true }
    }
  }
  Exit-DamoclesLock $lock
  $takeover = Get-Item -LiteralPath "$lock.takeover" -Force -ErrorAction SilentlyContinue
  if ($null -ne $takeover -and $takeover.LastWriteTime -lt (Get-Date).AddMinutes(-1)) { Remove-Item -LiteralPath $takeover.FullName -Force }
  if (-not $kept) { Send-DamoclesLine '{"kind":"settled"}' }
}

# Renames a folder, retried for up to MOVE_RETRY_S while Windows refuses it as access denied or a sharing or lock violation:
# antivirus scanning the freshly unpacked files and the self-test's exiting processes hold them open for a moment. $waiting runs
# before each retry.
function Move-DamoclesFolder([string]$from, [string]$to, [scriptblock]$waiting = $null) {
  $deadline = (Get-Date).AddSeconds($MOVE_RETRY_S)
  $delayMs = 10
  while ($true) {
    try {
      [IO.Directory]::Move($from, $to)
      return
    } catch {
      $cause = $_.Exception.InnerException
      # Directory.Move reports ERROR_ACCESS_DENIED as an IOException; ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION too
      $held = $cause -is [UnauthorizedAccessException] -or ($cause -is [IO.IOException] -and @(5, 32, 33) -contains ($cause.HResult -band 0xFFFF))
      if (-not $held -or (Get-Date) -ge $deadline) { throw }
      if ($null -ne $waiting) { & $waiting }
      Start-Sleep -Milliseconds $delayMs
      $delayMs = [Math]::Min($delayMs * 2, 1000)
    }
  }
}

# Ends the install after a failure: the staging folder and the lock go, then the stage fails.
function Stop-DamoclesInstall([string]$staging, [string]$lock, [string]$code, [hashtable]$params = @{}) {
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  Exit-DamoclesLock $lock
  Send-DamoclesFail $code $params
}

# Installs the package into $versionDir under the install lock: downloaded or uploaded into a staging folder, its hash
# checked before it is unpacked, its self-test run, then renamed into place.
function Install-DamoclesVersion {
  Enter-DamoclesLock $lock
  # again under the lock: a removal may have written the marker since
  Clear-DamoclesRemoval
  if (Test-DamoclesInstalled $versionDir) {
    Exit-DamoclesLock $lock
    return
  }
  # Remove Damocles server's marker (remove-windows.ps1 Set-DamoclesRemovedMark): only a connect the user started installs again
  if ($D_AUTOMATIC -eq '1' -and (Test-Path -LiteralPath (Join-Path $install 'removed'))) {
    Exit-DamoclesLock $lock
    Send-DamoclesFail 'serverRemoved'
  }
  Send-DamoclesStep 'installing'
  Remove-DamoclesOldStaging $install
  $staging = New-DamoclesStaging $install
  $archive = Join-Path $staging $packageFile
  if (-not (Invoke-DamoclesDownload $packageUrl $archive $packageSize)) {
    Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
    if (-not (Receive-DamoclesUpload $archive $packageSize)) { Stop-DamoclesInstall $staging $lock 'downloadAndUploadFailed' }
  }
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $packageSha) { Stop-DamoclesInstall $staging $lock 'hashMismatch' }
  $unpacked = Join-Path $staging 'package'
  [void](New-Item -ItemType Directory -Path $unpacked)
  if ((Invoke-DamoclesTool (Join-Path $env:SystemRoot 'System32\tar.exe') @('-xf', $archive, '-C', $unpacked)) -ne 0) { Stop-DamoclesInstall $staging $lock 'unknown' @{ reason = 'unpackFailed' } }
  Remove-Item -LiteralPath $archive -Force
  if ((Invoke-DamoclesTool (Join-Path $unpacked 'node\node.exe') @((Join-Path $unpacked 'dist\daemon.js'), 'self-test') $unpacked) -ne 0) { Stop-DamoclesInstall $staging $lock 'selfTestFailed' }
  # an incomplete folder of this version, which a failed removal leaves, goes once nothing runs from it
  if (Test-Path -LiteralPath $versionDir) {
    if (Test-DamoclesDaemonRunsFrom $versionDir) { Stop-DamoclesInstall $staging $lock 'unknown' @{ reason = 'versionFolderBusy' } }
    try {
      Remove-Item -LiteralPath $versionDir -Recurse -Force
    } catch {
      Write-DamoclesLog "[stage1] removing the incomplete $versionDir failed: $($_.Exception.Message)"
      Stop-DamoclesInstall $staging $lock 'unknown' @{ reason = 'versionFolderBusy' }
    }
  }
  try {
    Move-DamoclesFolder $unpacked $versionDir
  } catch {
    Write-DamoclesLog "[stage1] moving the package into $versionDir failed: $($_.Exception.Message)"
    Stop-DamoclesInstall $staging $lock 'unknown' @{ reason = 'moveFailed' }
  }
  Remove-Item -LiteralPath $staging -Recurse -Force
  Invoke-DamoclesPrune $install $versionDir
  Exit-DamoclesLock $lock
}

# A connect the user started deletes Remove Damocles server's marker in $install, so later automatic connects install again.
function Clear-DamoclesRemoval {
  $marker = Join-Path $install 'removed'
  if ($D_AUTOMATIC -eq '1' -or -not (Test-Path -LiteralPath $marker)) { return }
  try {
    Remove-Item -LiteralPath $marker -Force
  } catch {
    Write-DamoclesLog "[stage1] deleting $marker failed: $($_.Exception.Message)"
  }
}

function Get-DamoclesRunKey {
  $key = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64).OpenSubKey('SOFTWARE\Microsoft\Cryptography')
  $machineId = ([string]$key.GetValue('MachineGuid')).ToLowerInvariant()
  $hmac = New-Object Security.Cryptography.HMACSHA256 (, [Text.Encoding]::UTF8.GetBytes($machineId))
  $digest = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($RUN_FOLDER_LABEL))
  return ((($digest | ForEach-Object { $_.ToString('x2') }) -join '').Substring(0, 16))
}

# The bridge line, then the package's bridge on stage 0's own stdin and stdout, as stage1-posix.sh execs it: PowerShell reads
# nothing past stage 1 and has no read pending, so every byte after the line is the bridge's. The stage exits with its code.
function Invoke-DamoclesAttach([string]$versionDir) {
  if (-not ('Damocles.Attach' -as [type])) { Add-DamoclesType $ATTACH_SOURCE }
  $node = Join-Path $versionDir 'node\node.exe'
  $commandLine = "$(ConvertTo-DamoclesArgument $node) $(ConvertTo-DamoclesArgument (Join-Path $versionDir 'dist\daemon.js')) attach"
  Send-DamoclesLine '{"kind":"bridge"}'
  exit ([Damocles.Attach]::Run($node, $commandLine, (Get-DamoclesChildEnvironment)))
}

# BEGIN MAIN
Send-DamoclesStep 'checking'
$build = [int](Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
Test-DamoclesWindowsBuild $build
$machine = $env:PROCESSOR_ARCHITEW6432
if (-not $machine) { $machine = $env:PROCESSOR_ARCHITECTURE }
$arch = Get-DamoclesArch $machine
Test-DamoclesSpace $env:USERPROFILE
Test-DamoclesGitBash @($env:ProgramFiles, ${env:ProgramFiles(x86)}) $env:Path
Test-DamoclesWmi

$target = "win32-$arch"
$package = $D_WIN32_X64
if ($arch -eq 'arm64') { $package = $D_WIN32_ARM64 }
if ($package -eq '') { Send-DamoclesFail 'unknown' @{ reason = 'noPackage'; target = $target } }
# <file> <sha256> <size> <server version> <url|->, none of which holds a space
$packageFile, $packageSha, $packageSize, $serverVersion, $packageUrl = $package -split ' '
$packageSize = [int64]$packageSize

$user = $env:USERNAME
# an empty name would make <folder> itself the install folder
if ([string]::IsNullOrEmpty($user)) { Send-DamoclesFail 'unknown' @{ reason = 'noUserName' } }
Initialize-DamoclesDataFolder
$install = Get-DamoclesInstallDir $D_INSTALL_FOLDER $user
Initialize-DamoclesInstall $install ($D_INSTALL_FOLDER -ne '')
Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'probe'; target = $target; install = $install })

$versionDir = Join-Path $install "$serverVersion-$target"
$lock = Join-Path $install 'install.lock'
Clear-DamoclesRemoval
if (-not (Test-DamoclesInstalled $versionDir)) { Install-DamoclesVersion }

if ($D_PREVIOUS_KIND -eq 'default') { Clear-DamoclesPrevious (Get-DamoclesInstallDir '' $user) $install }
if ($D_PREVIOUS_KIND -eq 'folder') { Clear-DamoclesPrevious (Get-DamoclesInstallDir $D_PREVIOUS_FOLDER $user) $install }

Send-DamoclesStep 'starting'
Invoke-DamoclesAttach $versionDir
