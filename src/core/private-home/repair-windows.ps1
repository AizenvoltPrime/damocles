# Make private and start fresh's stage on a Windows target, run as stage 0 runs stage 1, for a ~\.damocles another account could
# change (docs/invariants.md "Make private and start fresh"). Only Send-DamoclesLine writes to stdout ($DamoclesOut). Everything
# above "BEGIN MAIN" only defines; the tests dot-source that part and call the functions.
# BEGIN PARAMETERS
$D_SECRETS = ''
$D_INSTALL_FOLDER = ''
$D_PREVIOUS_FOLDER = ''
# END PARAMETERS

# lock-timing.ts KILL_GRACE_MS: how long a killed process takes to go
$KILL_WAIT_S = 2
# a pid file the daemon touched within this long names a live daemon or terminal host
$LIVE_PID_FILE_MIN = 1500
# how far another machine's clock may run ahead; a record dated later is forged
$CLOCK_SKEW_S = 300
# lock-timing.ts LOCK_STALE_MS: the daemon refreshes its lock's mtime every 5 s, and a lock older than this has no holder
$DAEMON_LOCK_STALE_S = 20
# lock-timing.ts TAKEOVER_STALE_MS: a takeover lock older than this was left by a start that died inside it
$DAEMON_TAKEOVER_STALE_S = 10
$LOCK_STALE_OTHER_HOST_MIN = 30
$MOVE_RETRY_S = 30
$RUN_FOLDER_LABEL = 'damocles-server-run-folder'
# a status line names at most this many pids, as remove-server.ts names terminal hosts
$MAX_NAMED_PIDS = 40
# a refusal names at most this many other machines, as stage 1 reads them from the marker
$MAX_NAMED_HOSTS = 8
# repair.ts MAX_NAMED_WORKTREES
$MAX_NAMED_WORKTREES = 32
# privatize.ts MAX_NAMED_PER_ENTRY
$MAX_NAMED_PER_ENTRY = 60
# below stage-lines.ts MAX_STATUS_LINE_CHARS with the marker, past which a status line is cut
$MAX_STATUS_CHARS = 16000
# how the reason of each lock this repair sets on a git worktree starts, by which a later run knows its own
$WORKTREE_LOCK = 'Damocles repair:'
# Get-DamoclesNoted reads at most this many files of notes and bytes of one
$MAX_NOTES = 64
$MAX_NOTES_BYTES = 4194304

# GetFinalPathNameByHandle, which GetFullPath is not: it expands 8.3 names and follows junctions and links; and the kind of
# account a SID names, and whether nobody has that one; and a file nobody else could have changed.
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

# A file opened as what it is: a link opens itself and reads as empty, a folder or a device is refused, and an open that another
# account holds up with an oplock ends after OPEN_WAIT_MS.
$PLAIN_FILE_SOURCE = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
namespace Damocles {
  public static class PlainFile {
    const int OPEN_WAIT_MS = 5000;
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint GetFileType(SafeFileHandle handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool MoveFileExW(string from, string to, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, IntPtr info, uint length);
    // a drive path past MAX_PATH
    static string Long(string path) { return path.StartsWith(@"\\") ? path : @"\\?\" + path; }
    public static FileStream Open(string path, FileShare share) { return Open(path, share, 0); }
    static FileStream Open(string path, FileShare share, uint access) {
      SafeFileHandle handle = null;
      int error = 0;
      Thread opening = new Thread(delegate() {
        // GENERIC_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT
        SafeFileHandle opened = CreateFileW(Long(path), 0x80000000 | access, (uint)share, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        error = Marshal.GetLastWin32Error();
        handle = opened;
      });
      opening.IsBackground = true;
      opening.Start();
      if (!opening.Join(OPEN_WAIT_MS)) throw new TimeoutException(path + " did not open in time");
      if (handle.IsInvalid) throw new Win32Exception(error);
      // FILE_TYPE_DISK
      if (GetFileType(handle) != 1) { handle.Dispose(); throw new IOException(path + " is no plain file"); }
      return new FileStream(handle, FileAccess.Read);
    }
    // the text of the file at path, refused past max bytes
    public static string Text(string path, int max) {
      using (FileStream file = Open(path, FileShare.ReadWrite | FileShare.Delete)) return Text(file, max);
    }
    public static string Text(FileStream file, int max) {
      byte[] bytes = new byte[max + 1];
      int length = 0;
      int read;
      while (length <= max && (read = file.Read(bytes, length, bytes.Length - length)) > 0) length += read;
      if (length > max) throw new IOException("a file is larger than " + max + " bytes");
      using (StreamReader reader = new StreamReader(new MemoryStream(bytes, 0, length), Encoding.UTF8, true)) return reader.ReadToEnd();
    }
    // where an open file lies, whatever its path leads to by now
    public static string PathOf(FileStream file) {
      StringBuilder buffer = new StringBuilder(32768);
      if (GetFinalPathNameByHandleW(file.SafeFileHandle, buffer, (uint)buffer.Capacity, 0) == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
      string final = buffer.ToString();
      if (final.StartsWith(@"\\?\UNC\")) return @"\\" + final.Substring(8);
      return final.StartsWith(@"\\?\") ? final.Substring(4) : final;
    }
    // Renames the open file by its handle, whatever has its name by now; Windows' error, 0 once it is done. infoClass 3 is
    // FileRenameInfo, 22 FileRenameInfoEx.
    static int Rename(SafeFileHandle file, string to, int infoClass, int flags) {
      // the NT form of a drive path, which the rename takes
      byte[] name = Encoding.Unicode.GetBytes(to.StartsWith(@"\\") ? @"\??\UNC\" + to.Substring(2) : @"\??\" + to);
      byte[] info = new byte[IntPtr.Size * 2 + 4 + name.Length + 2];
      BitConverter.GetBytes(flags).CopyTo(info, 0);
      BitConverter.GetBytes(name.Length).CopyTo(info, IntPtr.Size * 2);
      name.CopyTo(info, IntPtr.Size * 2 + 4);
      GCHandle pinned = GCHandle.Alloc(info, GCHandleType.Pinned);
      try {
        return SetFileInformationByHandle(file, infoClass, pinned.AddrOfPinnedObject(), (uint)info.Length) ? 0 : Marshal.GetLastWin32Error();
      } finally {
        pinned.Free();
      }
    }
    // Replaces what is at to, a link itself and never what it reaches, in one step (REPLACE_IF_EXISTS, POSIX_SEMANTICS): a file that is
    // open too, once each handle on it shares its deletion, as Hold's does.
    public static void Replace(string from, string to) {
      int error;
      using (SafeFileHandle handle = CreateFileW(Long(from), DELETE, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        error = Rename(handle, to, 22, 3);
      }
      // a file system without that rename answers ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED or ERROR_INVALID_PARAMETER
      if (error == 1 || error == 50 || error == 87) error = MoveFileExW(Long(from), Long(to), 1) ? 0 : Marshal.GetLastWin32Error();
      if (error != 0) throw new Win32Exception(error);
    }
    const uint DELETE = 0x10000;
    // The file at path, open for TakeOff, which Replace may still replace meanwhile.
    public static FileStream Hold(string path) { return Open(path, FileShare.ReadWrite | FileShare.Delete, DELETE); }
    // Renames the held file to aside, which names nothing yet; false once another has taken its place, which stays.
    public static bool TakeOff(FileStream held, string aside) { return Rename(held.SafeFileHandle, aside, 3, 0) == 0; }
  }
}
'@

# Permissions read and set through each entry's own handle, never by path: icacls and .NET's SetAccessControl pass a folder's
# change on to a file inside that has a second name elsewhere. privatize-windows.ps1 has the same source.
$ENTRIES_SOURCE = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
namespace Damocles {
  // Entries opened as themselves and changed only through that handle, so no link, junction, second name or swap reaches past them.
  public static class Entries {
    public const uint READ_CONTROL = 0x20000, WRITE_DAC = 0x40000, WRITE_OWNER = 0x80000, DELETE = 0x10000, READ_ATTRIBUTES = 0x80, GENERIC_READ = 0x80000000;
    // write data, append data, write extended attributes, delete child, write attributes, delete, write DAC, write owner, generic all
    // and generic write: the stages' $WRITE_RIGHTS
    const int WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;
    const int OPEN_WAIT_MS = 5000;
    const uint OWNER_INFO = 1, DACL_INFO = 4;
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo { public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh, Volume, SizeHigh, SizeLow, Names, IndexHigh, IndexLow; }
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int Length; public IntPtr Descriptor; public bool Inherit; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor, uint length, out uint needed);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateDirectoryW(string name, ref SecurityAttributes security);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, IntPtr info, uint length);

    static Win32Exception Failed(int code, string path) { return new Win32Exception(code, new Win32Exception(code).Message + ": " + path); }
    static string Long(string path) { return path.StartsWith(@"\\") ? path : @"\\?\" + path; }
    static string Plain(string final) {
      if (final.StartsWith(@"\\?\UNC\")) return @"\\" + final.Substring(8);
      return final.StartsWith(@"\\?\") ? final.Substring(4) : final;
    }

    public sealed class Entry : IDisposable {
      public SafeFileHandle Handle;
      public string Path;
      public bool Folder;
      public bool Link;
      public uint Names;
      public string Id;
      public void Dispose() { Handle.Dispose(); }
    }

    // path opened as itself with access, within OPEN_WAIT_MS, since another account's oplock may hold the open up; throws when what
    // opened lies elsewhere than path. It shares no delete, but Windows checks that only for an access that reads, writes or deletes.
    public static Entry Open(string path, uint access) { return Open(path, access, 3); }

    // Whether no handle open anywhere may write the file at path: an open that shares only reading fails while one does.
    public static bool Unwritten(string path) {
      try {
        using (Open(path, GENERIC_READ, 1)) return true;
      } catch (Win32Exception error) {
        if (error.NativeErrorCode == 32) return false;
        throw;
      }
    }

    static Entry Open(string path, uint access, uint share) {
      SafeFileHandle handle = null;
      int error = 0;
      Thread opening = new Thread(delegate() {
        SafeFileHandle opened = CreateFileW(Long(path), access | READ_ATTRIBUTES, share, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
        error = Marshal.GetLastWin32Error();
        handle = opened;
      });
      opening.IsBackground = true;
      opening.Start();
      if (!opening.Join(OPEN_WAIT_MS)) throw new TimeoutException(path + " did not open in time");
      if (handle.IsInvalid) throw Failed(error, path);
      try {
        FileInfo info;
        if (!GetFileInformationByHandle(handle, out info)) throw Failed(Marshal.GetLastWin32Error(), path);
        StringBuilder buffer = new StringBuilder(32768);
        if (GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0) == 0) throw Failed(Marshal.GetLastWin32Error(), path);
        if (!string.Equals(Plain(buffer.ToString()), path, StringComparison.OrdinalIgnoreCase)) throw new IOException(path + " leads to " + Plain(buffer.ToString()));
        return new Entry { Handle = handle, Path = path, Folder = (info.Attributes & 0x10) != 0, Link = (info.Attributes & 0x400) != 0, Names = info.Names, Id = info.Volume.ToString("x8") + ":" + info.IndexHigh.ToString("x8") + info.IndexLow.ToString("x8") };
      } catch {
        handle.Dispose();
        throw;
      }
    }

    // The volume and file id of path as itself.
    public static string IdOf(string path) {
      using (Entry entry = Open(path, 0)) return entry.Id;
    }

    public static RawSecurityDescriptor Read(Entry entry) {
      uint needed;
      GetKernelObjectSecurity(entry.Handle, OWNER_INFO | DACL_INFO, null, 0, out needed);
      byte[] bytes = new byte[needed];
      if (needed == 0 || !GetKernelObjectSecurity(entry.Handle, OWNER_INFO | DACL_INFO, bytes, needed, out needed)) throw Failed(Marshal.GetLastWin32Error(), entry.Path);
      return new RawSecurityDescriptor(bytes, 0);
    }

    static void Write(Entry entry, RawSecurityDescriptor descriptor, uint information) {
      byte[] bytes = new byte[descriptor.BinaryLength];
      descriptor.GetBinaryForm(bytes, 0);
      if (!SetKernelObjectSecurity(entry.Handle, information, bytes)) throw Failed(Marshal.GetLastWin32Error(), entry.Path);
    }

    static bool Trusted(SecurityIdentifier sid, string[] trusted) { return Array.IndexOf(trusted, sid.Value) >= 0; }

    // The file rights generic read, write, execute and all stand for (FILE_GENERIC_READ and the rest).
    static int FileRights(int mask) {
      int rights = mask & 0x0FFFFFFF;
      if ((mask & unchecked((int)0x80000000)) != 0) rights |= 0x120089;
      if ((mask & 0x40000000) != 0) rights |= 0x120116;
      if ((mask & 0x20000000) != 0) rights |= 0x1200A0;
      if ((mask & 0x10000000) != 0) rights |= 0x1F01FF;
      return rights;
    }

    // The stages' $APP_CONTAINER_SID.
    static bool AppContainer(SecurityIdentifier sid) { return sid.Value.StartsWith("S-1-15-2-") || sid.Value.StartsWith("S-1-15-3-"); }

    // Test-DamoclesNobody, whether nobody can sign in as the account an allow entry at a path names; unset, somebody can.
    public static Func<string, string, bool> Nobody;

    // The descriptor's owner outside trusted (? when it names none), else the first account outside them an allow entry grants any of
    // mask, everyone for a missing DACL; null for none. With made, an entry that applies only to what is made in the folder counts too.
    // With judged, the path of an entry looked at for other accounts' access, an allow entry for nobody counts for nothing;
    // null for a look at what a repair takes off or left.
    static string Grantee(RawSecurityDescriptor descriptor, string[] trusted, int mask, bool made, string judged) {
      if (descriptor.Owner == null) return "?";
      if (!Trusted(descriptor.Owner, trusted)) return descriptor.Owner.Value;
      if (descriptor.DiscretionaryAcl == null) return "S-1-1-0";
      foreach (GenericAce ace in descriptor.DiscretionaryAcl) {
        KnownAce known = ace as KnownAce;
        if (known == null) continue;
        if (ace.AceType != AceType.AccessAllowed && ace.AceType != AceType.AccessAllowedCallback && ace.AceType != AceType.AccessAllowedObject) continue;
        if (!made && (ace.AceFlags & AceFlags.InheritOnly) != 0) continue;
        if (Trusted(known.SecurityIdentifier, trusted) || AppContainer(known.SecurityIdentifier) || (known.AccessMask & mask) == 0) continue;
        if (judged != null && Nobody != null && Nobody(known.SecurityIdentifier.Value, judged)) continue;
        return known.SecurityIdentifier.Value;
      }
      return null;
    }

    public static bool Grants(RawSecurityDescriptor descriptor, string[] trusted, int mask, bool made, string judged) { return Grantee(descriptor, trusted, mask, made, judged) != null; }

    // Takes every write right away from each account outside trusted in entry's DACL, through its handle; read and search stay. A
    // missing DACL, which grants everyone everything, is first written out as those grants beside the user's and SYSTEM's.
    public static void DenyOthersWrite(Entry entry, string user, string[] trusted) {
      RawSecurityDescriptor descriptor = Read(entry);
      RawAcl granted = descriptor.DiscretionaryAcl ?? new RawSecurityDescriptor("D:(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;WD)").DiscretionaryAcl;
      RawAcl kept = new RawAcl(granted.Revision, granted.Count);
      foreach (GenericAce ace in granted) {
        KnownAce known = ace as KnownAce;
        bool allows = ace.AceType == AceType.AccessAllowed || ace.AceType == AceType.AccessAllowedCallback || ace.AceType == AceType.AccessAllowedObject;
        if (known == null || !allows || Trusted(known.SecurityIdentifier, trusted)) {
          kept.InsertAce(kept.Count, ace);
          continue;
        }
        // generic rights as the file rights they stand for, so read and traverse stay; another form of allow entry becomes a plain one
        int mask = FileRights(known.AccessMask) & ~WRITE_RIGHTS;
        if (mask == 0) continue;
        kept.InsertAce(kept.Count, new CommonAce(ace.AceFlags, AceQualifier.AccessAllowed, mask, known.SecurityIdentifier, false, null));
      }
      descriptor.DiscretionaryAcl = kept;
      descriptor.SetFlags(descriptor.ControlFlags | ControlFlags.DiscretionaryAclPresent);
      Write(entry, descriptor, DACL_INFO);
    }

    static RawSecurityDescriptor PrivateDescriptor(string user, bool folder) {
      string flags = folder ? "OICI" : "";
      return new RawSecurityDescriptor("O:" + user + "D:P(A;" + flags + ";FA;;;" + user + ")(A;" + flags + ";FA;;;SY)");
    }

    // Gives entry the user as its owner when another account owns it, and a protected DACL of full control for the user and SYSTEM
    // alone, through its handle: nothing is passed on to what lies in a folder.
    public static void MakePrivate(Entry entry, string user, bool owner) {
      RawSecurityDescriptor descriptor = PrivateDescriptor(user, entry.Folder);
      Write(entry, descriptor, owner ? (OWNER_INFO | DACL_INFO) : DACL_INFO);
    }

    // Makes the folder path with MakePrivate's DACL from its creation on; false when something is already there.
    public static bool MakeFolder(string path, string user) {
      RawSecurityDescriptor descriptor = PrivateDescriptor(user, true);
      byte[] bytes = new byte[descriptor.BinaryLength];
      descriptor.GetBinaryForm(bytes, 0);
      GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
      try {
        SecurityAttributes security = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pinned.AddrOfPinnedObject(), Inherit = false };
        if (CreateDirectoryW(Long(path), ref security)) return true;
        int error = Marshal.GetLastWin32Error();
        if (error == 183) return false;
        throw Failed(error, path);
      } finally {
        pinned.Free();
      }
    }

    // Opens what is at path to change its permissions: with WRITE_OWNER too where that is granted.
    static Entry OpenToChange(string path) {
      try {
        return Open(path, READ_CONTROL | WRITE_DAC | WRITE_OWNER);
      } catch (Win32Exception error) {
        if (error.NativeErrorCode != 5) throw;
        return Open(path, READ_CONTROL | WRITE_DAC);
      }
    }

    // MakePrivate for the entry at path, which must still have the id; another account's entry gets the user as its owner too.
    public static void Close(string path, string id, string user, string[] trusted) {
      using (Entry entry = OpenToChange(path)) {
        if (entry.Id != id) throw new IOException(path + " is another entry now");
        RawSecurityDescriptor descriptor = Read(entry);
        MakePrivate(entry, user, descriptor.Owner == null || !Trusted(descriptor.Owner, trusted));
      }
    }

    // Gives every entry below the folder top that another account owns or has a grant on MakePrivate's owner and DACL
    // (docs/invariants.md "Windows changes permissions only through each entry's own handle"). Returns what was left or failed, one
    // `<path>: <reason>` each; changed gets each entry another account owned or could change (WRITE_RIGHTS) before, and closing runs for
    // one right before it is closed, after which no look finds it: what closing throws leaves the entry as it is.
    public static List<string> CloseBelow(string top, string user, string[] trusted, List<string> changed, Action<string> closing) {
      List<string> left = new List<string>();
      Walk(top, delegate(string path, Entry entry) {
        RawSecurityDescriptor descriptor = Read(entry);
        if (!Grants(descriptor, trusted, -1, true, null)) return true;
        bool changeable = Grants(descriptor, trusted, WRITE_RIGHTS, true, path);
        if (changeable) changed.Add(path);
        if (entry.Link) { left.Add(path + ": a link or junction"); return false; }
        if (!entry.Folder && entry.Names > 1) { left.Add(path + ": a file with " + entry.Names + " names"); return false; }
        if (changeable) closing(path);
        Close(path, entry.Id, user, trusted);
        return true;
      }, left, null);
      return left;
    }

    // Whether the descriptor of the entry at path, as itself, lets an account outside trusted hold a handle that changes its
    // permissions or owner: another owner, or WRITE_DAC, WRITE_OWNER or GENERIC_ALL granted. Such a handle outlives every DACL change.
    public static bool HoldsPermissions(string path, string[] trusted) {
      using (Entry entry = Open(path, READ_CONTROL)) return Grants(Read(entry), trusted, 0x40000 | 0x80000 | 0x10000000, false, path);
    }

    // The first entry below top that another account owns or can change (WRITE_RIGHTS), or with read reach at all; null when none
    // is. A link or junction is neither judged nor entered; with read, the check of what CloseBelow did, an entry for nobody
    // counts, a file with a second name is left too, as CloseBelow leaves it, and an entry gone since it was listed is none, since
    // nothing is stopped for that repair.
    public static string FirstOpen(string top, string[] trusted, bool read) {
      string found = null;
      int mask = read ? -1 : WRITE_RIGHTS;
      Walk(top, delegate(string path, Entry entry) {
        if (found != null || entry.Link || (read && !entry.Folder && entry.Names > 1)) return false;
        if (Grants(Read(entry), trusted, mask, true, read ? null : path)) found = path;
        return found == null;
      }, null, read ? new Pass(delegate(string path, Exception error) { return Gone(error); }) : null);
      return found;
    }

    // The first entry below top another account owns or can change (WRITE_RIGHTS), or a folder this user cannot list that one has a
    // grant on, whose entries nothing here judges and CloseBelow would close, and that account, as Grantee names it; null when none
    // is. For a repair that stops nothing, before it changes anything: an entry gone since it was listed is none, and as in the
    // classification the quarantines directly in top and any other folder this user cannot list are left out.
    public static string[] FirstChangeable(string top, string[] trusted) {
      string[] found = null;
      string quarantines = top + @"\.damocles-quarantine-";
      Dictionary<string, string> granted = new Dictionary<string, string>();
      Walk(top, delegate(string path, Entry entry) {
        if (found != null || entry.Link || path.StartsWith(quarantines, StringComparison.OrdinalIgnoreCase)) return false;
        RawSecurityDescriptor descriptor = Read(entry);
        string account = Grantee(descriptor, trusted, WRITE_RIGHTS, true, path);
        if (account != null) found = new string[] { path, account };
        else if (entry.Folder && (account = Grantee(descriptor, trusted, -1, true, path)) != null) granted[path] = account;
        return found == null;
      }, null, delegate(string path, Exception error) {
        if (!(error is UnauthorizedAccessException)) return Gone(error);
        string account;
        if (found == null && granted.TryGetValue(path, out account)) found = new string[] { path, account };
        return true;
      });
      return found;
    }

    public delegate bool Visit(string path, Entry entry);
    // Whether an error at path is none for the walk.
    delegate bool Pass(string path, Exception error);

    // Called from Walk at most every BEAT_MS: a walk may take minutes, longer than a daemon lock its caller holds stays fresh.
    public static Action Beat;
    const int BEAT_MS = 5000;
    static readonly System.Diagnostics.Stopwatch Clock = System.Diagnostics.Stopwatch.StartNew();
    static long beaten = -BEAT_MS;

    static bool Gone(Exception error) {
      Win32Exception failed = error as Win32Exception;
      return error is DirectoryNotFoundException || (failed != null && (failed.NativeErrorCode == 2 || failed.NativeErrorCode == 3));
    }

    // Visits each entry below the folder top, one that must still lie where it was listed, and enters each folder visit answers true
    // for. A failure goes to failed, or ends the walk when that is null; one below top that passed answers true for is none. A listing
    // refused is an UnauthorizedAccessException, an open refused a Win32Exception.
    static void Walk(string top, Visit visit, List<string> failed, Pass passed) {
      Stack<string> folders = new Stack<string>();
      folders.Push(top);
      while (folders.Count > 0) {
        string folder = folders.Pop();
        Entry held;
        try {
          held = Open(folder, 0);
        } catch (Exception error) {
          if (passed != null && folder != top && passed(folder, error)) continue;
          if (failed == null || folder == top) throw;
          failed.Add(folder + ": " + error.Message);
          continue;
        }
        using (held) {
          if (held.Link || !held.Folder) continue;
          string[] names;
          try {
            // the long form lists a path past 260 characters in Windows PowerShell too
            names = Array.ConvertAll<string, string>(Directory.GetFileSystemEntries(Long(folder)), Plain);
          } catch (Exception error) {
            if (passed != null && folder != top && passed(folder, error)) continue;
            if (failed == null) throw;
            failed.Add(folder + ": " + error.Message);
            continue;
          }
          foreach (string path in names) {
            if (Beat != null && Clock.ElapsedMilliseconds - beaten >= BEAT_MS) { beaten = Clock.ElapsedMilliseconds; Beat(); }
            try {
              using (Entry entry = Open(path, READ_CONTROL)) {
                if (visit(path, entry) && entry.Folder && !entry.Link) folders.Push(path);
              }
            } catch (Exception error) {
              if (passed != null && passed(path, error)) continue;
              if (failed == null) throw;
              failed.Add(path + ": " + error.Message);
            }
          }
        }
      }
    }

    // Renames the entry at from, which must still be the one with the id, to to, through its own handle; never over something there.
    public static void Rename(string from, string to, string id) {
      using (Entry entry = Open(from, DELETE)) {
        if (entry.Id != id) throw new InvalidOperationException(from + " is another entry now");
        // the NT form of a drive path, which the rename takes
        byte[] name = Encoding.Unicode.GetBytes(to.StartsWith(@"\\") ? @"\??\UNC\" + to.Substring(2) : @"\??\" + to);
        int size = 8 + IntPtr.Size + 4 + name.Length + 2;
        IntPtr info = Marshal.AllocHGlobal(size);
        try {
          for (int i = 0; i < size; i++) Marshal.WriteByte(info, i, 0);
          int at = IntPtr.Size;
          Marshal.WriteInt32(info, at + IntPtr.Size, name.Length);
          Marshal.Copy(name, 0, info + at + IntPtr.Size + 4, name.Length);
          // FileRenameInfo; ReplaceIfExists false, no root folder
          if (!SetFileInformationByHandle(entry.Handle, 3, info, (uint)size)) throw Failed(Marshal.GetLastWin32Error(), from);
        } finally {
          Marshal.FreeHGlobal(info);
        }
      }
    }
  }

  // What a run found another account could change in ~\.damocles top, kept in folder, its server folder, for every later run and any beside
  // it (docs/invariants.md "What a run found changeable stays known"): a path below top a line, . for top itself, in a file of this run's
  // own named after kind. Folder is held as itself while it writes. An entry below a noted one needs no line, and past MAX_NOTED top does.
  public sealed class Notes : IDisposable {
    const int MAX_NOTED = 5000;
    readonly string top, folder, kind;
    readonly Dictionary<string, bool> noted = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
    Entries.Entry held;
    FileStream file;
    public Notes(string top, string folder, string kind) { this.top = top; this.folder = folder; this.kind = kind; }
    public void Add(string path) {
      for (string above = path; above.Length >= top.Length; above = above.Substring(0, above.LastIndexOf('\\'))) if (noted.ContainsKey(above)) return;
      if (noted.Count >= MAX_NOTED) path = top;
      if (file == null) {
        if (held == null) held = Entries.Open(folder, 0x1);
        if (held.Link || !held.Folder) throw new IOException(folder + " is a link or no folder");
        file = new FileStream(folder + @"\repair-" + kind + "-" + Guid.NewGuid().ToString("N"), FileMode.CreateNew, FileAccess.Write, FileShare.Read);
      }
      byte[] line = Encoding.UTF8.GetBytes((path.Length == top.Length ? "." : path.Substring(top.Length + 1)) + "\n");
      file.Write(line, 0, line.Length);
      file.Flush();
      noted[path] = true;
    }
    public void Dispose() {
      if (file != null) file.Dispose();
      if (held != null) held.Dispose();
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

# Every entry at and below $path by its Get-DamoclesLongPath, parents first, in a walk that enters no link or junction; $path itself
# when it is one.
function Get-DamoclesTree([string]$path) {
  $stack = New-Object Collections.Generic.Stack[string]
  $stack.Push((Get-DamoclesLongPath $path))
  while ($stack.Count -gt 0) {
    $entry = $stack.Pop()
    $entry
    try {
      if ((Test-DamoclesLink $entry) -or -not (Test-Path -LiteralPath $entry -PathType Container)) { continue }
      $children = @([IO.Directory]::GetFileSystemEntries($entry))
    } catch {
      Write-DamoclesLog "[privatize] listing $($entry.Replace('\\?\', '')) failed: $($_.Exception.GetBaseException().Message)"
      continue
    }
    [array]::Reverse($children)
    foreach ($child in $children) { $stack.Push($child) }
  }
}

function Test-DamoclesPresent([string]$path) {
  $path = Get-DamoclesLongPath $path
  return (Test-Path -LiteralPath $path) -or ([IO.Directory]::Exists($path)) -or ([IO.File]::Exists($path))
}

# pi's sign-in file $file and every name in its folder starting with its own, as control-files.ts's siblings rule reads them,
# whether or not the file itself is there; $file alone when its folder cannot be listed. The wildcard also matches short names,
# which the name check leaves out.
function Get-DamoclesAuthFiles([string]$file) {
  $folder = Split-Path -Parent $file
  $name = Split-Path -Leaf $file
  if (-not [IO.Directory]::Exists($folder)) { return @() }
  try {
    return @([IO.Directory]::GetFileSystemEntries($folder, "$name*") | Where-Object { (Split-Path -Leaf $_).StartsWith($name, [StringComparison]::OrdinalIgnoreCase) })
  } catch {
    Write-DamoclesLog "[privatize] listing $folder failed: $($_.Exception.GetBaseException().Message)"
    return @($file)
  }
}

# Whether pi's sign-in file $file and the names starting with its own hold no credential for certain: the file, when there, is an empty
# JSON object, as pi leaves it once every provider is signed out, and beside it is at most pi's lock, an empty folder.
function Test-DamoclesNoCredentials([string]$file) {
  try {
    foreach ($path in [IO.Directory]::GetFileSystemEntries((Split-Path -Parent $file), "$(Split-Path -Leaf $file)*")) {
      if (Test-DamoclesLink $path) { return $false }
      if ($path -eq "$file.lock" -and [IO.Directory]::Exists($path) -and [IO.Directory]::GetFileSystemEntries($path).Count -eq 0) { continue }
      if ($path -ne $file -or [IO.File]::ReadAllText($path) -notmatch '^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$') { return $false }
    }
    return $true
  } catch {
    Write-DamoclesLog "[privatize] reading $file failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
}

# Whether $path may be deleted: one of $D_SECRETS' entries in ~\.damocles $data but a configFile, which holds the user's settings,
# a name directly in a folder of them (sshKeys, mcpOAuth, browserProfiles), or a name starting with pi's sign-in file's beside it;
# never $data itself, nor a path with an empty, . or .. part.
function Test-DamoclesSecretPath([string]$data, [string]$path) {
  if (-not $path.StartsWith("$data\", [StringComparison]::OrdinalIgnoreCase)) { return $false }
  $parts = @($path.Substring($data.Length + 1) -split '\\')
  if (@($parts | Where-Object { $_ -eq '' -or $_ -eq '.' -or $_ -eq '..' -or $_ -match '[\r\n\t/]' }).Count -gt 0) { return $false }
  $relative = $parts -join '/'
  foreach ($pair in ($D_SECRETS -split ';')) {
    $kind, $entry = $pair -split ':', 2
    if ([string]::IsNullOrEmpty($entry) -or $kind -eq 'configFile') { continue }
    if ($relative -eq $entry) { return $true }
    $inside = $relative.StartsWith("$entry/", [StringComparison]::OrdinalIgnoreCase) -and -not $relative.Substring($entry.Length + 1).Contains('/')
    if ($inside -and @('sshKeys', 'mcpOAuth', 'browserProfiles') -contains $kind) { return $true }
    $folder = $entry -replace '/?[^/]*$', ''
    $leaf = $entry.Substring($entry.LastIndexOf('/') + 1)
    $beside = $relative.Substring(0, [Math]::Max(0, $relative.LastIndexOf('/'))) -eq $folder -and $relative.Substring($relative.LastIndexOf('/') + 1).StartsWith($leaf, [StringComparison]::OrdinalIgnoreCase)
    if ($kind -eq 'piAuth' -and $beside) { return $true }
  }
  return $false
}

# the kind of secret in each kind of $D_SECRETS entry but piAuth, whose providers name it
$SECRET_OF = @{ sshKeys = 'sshKey'; mcpOAuth = 'mcp'; browserProfile = 'browserProfile'; browserProfiles = 'browserProfile'; configFile = 'configTokens' }

# The paths the $D_SECRETS entry $entry of kind $kind stands for: each private key, MCP authorization or profile in a folder of
# them, else $entry itself, as where a link, a plain file or a folder this user cannot list is in such a folder's place.
function Get-DamoclesSecretPaths([string]$kind, [string]$entry) {
  if (-not (Test-DamoclesPresent $entry)) { return @() }
  if (@('sshKeys', 'mcpOAuth', 'browserProfiles') -notcontains $kind -or -not [IO.Directory]::Exists($entry) -or (Test-DamoclesLink $entry)) { return @($entry) }
  # the listing alone: another failure caught here would make a caller delete the whole folder
  try {
    $children = @([IO.Directory]::GetFileSystemEntries($entry))
  } catch {
    Write-DamoclesLog "[privatize] listing $entry failed: $($_.Exception.GetBaseException().Message)"
    return @($entry)
  }
  if ($kind -ne 'sshKeys') { return $children }
  return @($children | Where-Object { $name = Split-Path -Leaf $_; $name -like 'id_ed25519*' -and $name -notlike '*.pub' -and (-not [IO.Directory]::Exists((Get-DamoclesLongPath $_)) -or (Test-DamoclesLink (Get-DamoclesLongPath $_))) })
}

# Deletes entry $path itself: a link or junction as the link, never what it reaches, which a recursive delete does not enter
# either; $false when something of it stays.
function Remove-DamoclesSecret([string]$path) {
  if (-not (Test-DamoclesPresent $path)) { return $true }
  $long = Get-DamoclesLongPath $path
  try {
    if (Test-DamoclesLink $long) {
      if ([IO.Directory]::Exists($long)) { [IO.Directory]::Delete($long) } else { [IO.File]::Delete($long) }
    } elseif ([IO.Directory]::Exists($long)) {
      foreach ($entry in (Get-DamoclesTree $path)) {
        $isFile = [IO.File]::Exists($entry)
        if (-not $isFile -and -not [IO.Directory]::Exists($entry)) { continue }
        # a link goes first, since the recursive delete fails on a junction it removes
        if (Test-DamoclesLink $entry) { [void](Remove-DamoclesSecret $entry) } elseif ($isFile) { [IO.File]::SetAttributes($entry, [IO.FileAttributes]::Normal) }
      }
      [IO.Directory]::Delete($long, $true)
    } else {
      [IO.File]::SetAttributes($long, [IO.FileAttributes]::Normal)
      [IO.File]::Delete($long)
    }
  } catch {
    Write-DamoclesLog "[privatize] deleting $path failed: $($_.Exception.GetBaseException().Message)"
  }
  return -not (Test-DamoclesPresent $path)
}

# The provider of each credential in pi's auth.json $file, as @{ type; provider }; $null when it cannot be read.
function Get-DamoclesAuthProviders([string]$file) {
  try {
    $auth = [IO.File]::ReadAllText($file) | ConvertFrom-Json
  } catch {
    return $null
  }
  $providers = @()
  foreach ($property in $auth.PSObject.Properties) {
    $type = $property.Value.type
    if (($type -eq 'oauth' -or $type -eq 'api_key') -and $property.Name -cmatch '^[a-z0-9][a-z0-9._-]{0,63}$') { $providers += @{ type = $type; provider = $property.Name } }
  }
  return ,$providers
}

# The ACL of entry $entry, its owner too with $owner.
function Get-DamoclesEntryAcl([string]$entry, [bool]$owner = $false) {
  $sections = [Security.AccessControl.AccessControlSections]::Access
  if ($owner) { $sections = [Security.AccessControl.AccessControlSections]'Access, Owner' }
  if ([IO.Directory]::Exists($entry)) { return New-Object Security.AccessControl.DirectorySecurity($entry, $sections) }
  return New-Object Security.AccessControl.FileSecurity($entry, $sections)
}

# The version an installed version folder holds: a version-named <version>-<target> folder with the package's
# server-package.json; '' for anything else, which no stage or removal touches. stage1-windows.ps1 and
# remove-windows.ps1 have the same function.
function Get-DamoclesDirVersion([string]$path) {
  $name = Split-Path -Leaf $path
  if (-not (Test-Path -LiteralPath (Join-Path $path 'server-package.json') -PathType Leaf)) { return '' }
  if ($name -match '^([0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]*)?)-win32-(x64|arm64)$') { return $Matches[1] }
  return ''
}

function Get-DamoclesRunKey {
  $key = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64).OpenSubKey('SOFTWARE\Microsoft\Cryptography')
  $machineId = ([string]$key.GetValue('MachineGuid')).ToLowerInvariant()
  $hmac = New-Object Security.Cryptography.HMACSHA256 (, [Text.Encoding]::UTF8.GetBytes($machineId))
  $digest = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($RUN_FOLDER_LABEL))
  return ((($digest | ForEach-Object { $_.ToString('x2') }) -join '').Substring(0, 16))
}

function New-DamoclesDirectory([string]$path) {
  try {
    [void](New-Item -ItemType Directory -Path $path -ErrorAction Stop)
    return $true
  } catch {
    return $false
  }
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

function Exit-DamoclesLock([string]$lock) {
  Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue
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

# A daemon's or terminal host's record in the file $file; $null for one that cannot be read.
function Read-DamoclesRecord([string]$file) {
  try {
    return ([Damocles.PlainFile]::Text($file, 65536) | ConvertFrom-Json)
  } catch {
    return $null
  }
}

# A run folder's daemon pid file and terminal host records <pid>.json, the only names token.ts reads.
function Get-DamoclesPidFiles([string]$runDir) {
  $hosts = Join-Path $runDir 'terminal-hosts'
  return @(@(Join-Path $runDir 'daemon.pid') + @(if (Test-Path -LiteralPath $hosts -PathType Container) { Get-ChildItem -LiteralPath $hosts -File -Force -Filter '*.json' | Where-Object { $_.Name -cmatch '^[1-9][0-9]{0,14}\.json$' } | ForEach-Object { $_.FullName } }) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
}

# Whether the process $id runs as this user, as kill -0 tells on POSIX; $false when WMI cannot say (another user's process
# hides its owner). [wmi] needs no module, so a PSModulePath from the other edition cannot hide it.
function Test-DamoclesOwnProcess([int64]$id) {
  try {
    return ([wmi]"Win32_Process.Handle='$id'").GetOwnerSid().Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  } catch {
    return $false
  }
}

# Takes the daemon lock's takeover lock $takeover as singleton.ts does, waiting while a start holds it; $false when it stays held.
function Enter-DamoclesDaemonTakeover([string]$takeover) {
  $waited = 0
  while (-not (New-DamoclesDirectory $takeover)) {
    $item = Get-Item -LiteralPath $takeover -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and $item.LastWriteTime -lt (Get-Date).AddSeconds(-$DAEMON_TAKEOVER_STALE_S)) {
      Remove-Item -LiteralPath $takeover -Recurse -Force -ErrorAction SilentlyContinue
    } elseif ($waited -ge $DAEMON_TAKEOVER_STALE_S) {
      return $false
    } else {
      Start-Sleep -Seconds 1
      $waited++
    }
  }
  return $true
}

# Whether the daemon lock $lock has no holder: unchanged for DAEMON_LOCK_STALE_S, or its owner file names a process of this
# host that has ended (token.ts goneFromThisHost).
function Test-DamoclesDaemonLockFree([string]$lock) {
  $item = Get-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
  if ($null -ne $item -and $item.LastWriteTime -lt (Get-Date).AddSeconds(-$DAEMON_LOCK_STALE_S)) { return $true }
  $owner = ''
  try { $owner = [IO.File]::ReadAllText("$lock.owner") } catch { $owner = '' }
  if ($owner -notmatch '^(\S+) (\d+)\n$') { return $false }
  return $Matches[1] -eq [Net.Dns]::GetHostName() -and $null -eq (Get-Process -Id ([int]$Matches[2]) -ErrorAction SilentlyContinue)
}

# Takes the daemon's mkdir lock $lock as singleton.ts does, under its takeover lock and with this stage as its owner, so no
# daemon starts while its run folder goes; $false while a daemon holds it.
function Enter-DamoclesDaemonLock([string]$lock) {
  if (-not (Enter-DamoclesDaemonTakeover "$lock.takeover")) { return $false }
  $taken = New-DamoclesDirectory $lock
  if (-not $taken -and (Test-DamoclesDaemonLockFree $lock)) {
    Remove-Item -LiteralPath $lock -Recurse -Force
    $taken = New-DamoclesDirectory $lock
  }
  if ($taken) { [IO.File]::WriteAllText("$lock.owner", "$([Net.Dns]::GetHostName()) $PID`n") }
  Remove-Item -LiteralPath "$lock.takeover" -Force
  return $taken
}

# Releases the daemon's lock $lock while it is this stage's: a repair of the folder moves the lock with it, or sets it aside and
# takes its own at that path.
function Exit-DamoclesDaemonLock([string]$lock) {
  $owner = ''
  try { $owner = [IO.File]::ReadAllText("$lock.owner") } catch { $owner = '' }
  if ($owner -ne "$([Net.Dns]::GetHostName()) $PID`n") { return }
  Remove-Item -LiteralPath "$lock.owner" -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
}

# The daemon's lock this stage holds, touched as the daemon touches its own, so a starting daemon never takes it as stale. One a
# repair of the folder moved away is touched no more.
function Update-DamoclesDaemonLock([string]$lock) {
  try { [IO.Directory]::SetLastWriteTime($lock, [DateTime]::Now) } catch { [Console]::Error.WriteLine("touching $lock failed: $($_.Exception.GetBaseException().Message)") }
}

# what each wait of this stage runs before it tries again
$STAY_FRESH = { if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock } }

# Whether the process is this user's and runs the Node of an installed server version, <version folder>\node\node.exe. Its
# handle is opened first, so the proof, the kill and the waits all act on that one process even once its pid is used again. A
# program that cannot be read, as another user's cannot, proves nothing.
function Test-DamoclesNodeProcess($process) {
  try {
    [void]$process.Handle
    $program = $process.Path
  } catch {
    return $false
  }
  if (-not $program -or (Split-Path -Leaf $program) -ne 'node.exe') { return $false }
  $nodeFolder = Split-Path -Parent $program
  if ((Split-Path -Leaf $nodeFolder) -ne 'node' -or (Get-DamoclesDirVersion (Split-Path -Parent $nodeFolder)) -eq '') { return $false }
  return Test-DamoclesOwnProcess $process.Id
}

# Ends every Damocles process of this user, each proved first and never asked to stop itself (D6), and waits out its grace;
# $false, with $script:StopLeft naming them, when some outlive it.
function Stop-DamoclesProcesses {
  $script:StopLeft = @()
  $found = @(Get-Process | Where-Object { $_.Id -ne $PID -and (Test-DamoclesNodeProcess $_) })
  if ($found.Count -eq 0) { return $true }
  Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'killed'; pids = (@($found | Select-Object -First $MAX_NAMED_PIDS | ForEach-Object { [string]$_.Id }) -join ' ') })
  foreach ($process in $found) {
    try {
      $process.Kill()
    } catch {
      Write-DamoclesLog "[repair] ending $($process.Id) failed: $($_.Exception.GetBaseException().Message)"
    }
  }
  $deadline = (Get-Date).AddSeconds($KILL_WAIT_S)
  foreach ($process in $found) {
    $wait = [int][Math]::Max(0, ($deadline - (Get-Date)).TotalMilliseconds)
    [void]$process.WaitForExit($wait)
  }
  $script:StopLeft = @($found | Where-Object { -not $_.HasExited } | Select-Object -First $MAX_NAMED_PIDS | ForEach-Object { [string]$_.Id })
  return $script:StopLeft.Count -eq 0
}

# The host names of other machines' live records: a daemon's pid file or a terminal host's record in a run folder but this
# machine's $runDir, touched within LIVE_PID_FILE_MIN minutes and at most CLOCK_SKEW_S ahead, and naming a host but this one; ? for
# a record that names no host, which still counts. A folder that cannot be listed, as another account may leave one, holds none.
function Get-DamoclesOtherHosts([string]$server, [string]$runDir) {
  if (-not [IO.Directory]::Exists($server)) { return @() }
  $now = Get-Date
  $cutoff = $now.AddMinutes(-$LIVE_PID_FILE_MIN)
  $latest = $now.AddSeconds($CLOCK_SKEW_S)
  $me = [Net.Dns]::GetHostName()
  $folders = @()
  try {
    # -Filter also matches short names, which one set aside may have
    $folders = @(Get-ChildItem -LiteralPath $server -Directory -Force -Filter 'run-*' | Where-Object { $_.Name -like 'run-*' -and $_.FullName -ne $runDir } | ForEach-Object { $_.FullName })
  } catch {
    Write-DamoclesLog "[repair] listing $server failed: $($_.Exception.GetBaseException().Message)"
  }
  $names = foreach ($folder in $folders) {
    try {
      foreach ($file in @(Get-DamoclesPidFiles $folder)) {
        $changed = (Get-Item -LiteralPath $file -Force).LastWriteTime
        if ($changed -lt $cutoff -or $changed -gt $latest) { continue }
        $record = Read-DamoclesRecord $file
        $name = $null
        if ($null -ne $record -and $record.hostname -is [string]) { $name = $record.hostname }
        if ($name -eq $me) { continue }
        if ($name -cmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$') { $name } else { '?' }
      }
    } catch {
      Write-DamoclesLog "[repair] reading the records in $folder failed: $($_.Exception.GetBaseException().Message)"
    }
  }
  return @($names | Sort-Object -Unique | Select-Object -First $MAX_NAMED_HOSTS)
}

# Runs $action, again for up to MOVE_RETRY_S while Windows refuses it as access denied or a sharing or lock violation: a virus scanner or
# an indexer holds a new file for a moment. $waiting runs before each retry.
function Invoke-DamoclesRetried([scriptblock]$action, [scriptblock]$waiting = $null) {
  $deadline = (Get-Date).AddSeconds($MOVE_RETRY_S)
  $delayMs = 10
  while ($true) {
    try {
      & $action
      return
    } catch {
      $cause = $_.Exception.GetBaseException()
      $code = $cause.HResult -band 0xFFFF
      if ($cause -is [ComponentModel.Win32Exception]) { $code = $cause.NativeErrorCode }
      if (@(5, 32, 33) -notcontains $code -or (Get-Date) -ge $deadline) { throw }
      if ($null -ne $waiting) { & $waiting }
      Start-Sleep -Milliseconds $delayMs
      $delayMs = [Math]::Min($delayMs * 2, 1000)
    }
  }
}

# Writes $text to the file $file: a new file under a random name beside it, made by this call alone and checked to lie there, then
# renamed over it, again while a program holds either open.
function Set-DamoclesFile([string]$file, [string]$text) {
  # which no wait lifts
  if ([IO.Directory]::Exists($file) -and -not (Test-DamoclesLink $file)) { throw "$file is a folder" }
  $new = Join-Path (Split-Path -Parent $file) ".damocles-$([Guid]::NewGuid().ToString('N'))"
  $stream = New-Object IO.FileStream($new, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try {
    try {
      if ([Damocles.PlainFile]::PathOf($stream) -ne $new) { throw "$new leads elsewhere" }
      $bytes = [Text.Encoding]::UTF8.GetBytes($text)
      $stream.Write($bytes, 0, $bytes.Length)
    } finally {
      $stream.Dispose()
    }
    Invoke-DamoclesRetried { [Damocles.PlainFile]::Replace($new, $file) } $STAY_FRESH
  } catch {
    $failure = $_
    try { [IO.File]::Delete($new) } catch { Write-DamoclesLog "[repair] deleting $new failed: $($_.Exception.GetBaseException().Message)" }
    throw $failure
  }
}

# Whether each of $paths belongs to this user or another trusted account.
function Test-DamoclesOwned([string[]]$paths) {
  $trusted = Get-DamoclesTrustedSids
  foreach ($path in $paths) {
    try {
      if ($trusted -notcontains (Get-DamoclesEntryAcl $path $true).GetOwner([Security.Principal.SecurityIdentifier]).Value) { return $false }
    } catch {
      Write-DamoclesLog "[repair] reading the owner of $path failed: $($_.Exception.GetBaseException().Message)"
      return $false
    }
  }
  return $true
}

# Whether no untrusted account can change the install folder $install or rename it or a folder above it: stage 1's rule on it,
# and on each folder above it a trusted owner and no untrusted grant of delete child, delete, write DAC, write owner or generic
# all or write (an inherit-only grant applies below it only).
function Test-DamoclesInstallSafe([string]$install) {
  if (-not (Test-DamoclesFolderPrivate $install)) { return $false }
  $trusted = Get-DamoclesTrustedSids
  $above = [IO.Path]::GetDirectoryName($install)
  while ($above) {
    try {
      $acl = New-Object Security.AccessControl.DirectorySecurity($above, [Security.AccessControl.AccessControlSections]'Access, Owner')
    } catch {
      Write-DamoclesLog "[repair] reading the permissions of $above failed: $($_.Exception.GetBaseException().Message)"
      return $false
    }
    if ($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { return $false }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      $sid = $rule.IdentityReference.Value
      if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $trusted -contains $sid -or $sid -match $APP_CONTAINER_SID) { continue }
      if (($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
      if (([int64]$rule.FileSystemRights -band (0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000)) -ne 0) { return $false }
    }
    $above = [IO.Path]::GetDirectoryName($above)
  }
  return $true
}

# Takes the install locks of the configured and the previous <folder>\<user>, listing them in $script:Installs and
# $script:Locks; the default <install> is the server folder in ~\.damocles. Both come from main's host record, never from
# ~\.damocles; one another account could change or rename is left and named, so every path below it stays the trusted
# accounts' alone and is safe to act on by path. $false while a live stage holds one.
function Enter-DamoclesInstallLocks([string]$server) {
  $script:Installs = @()
  $script:Locks = @()
  foreach ($folder in @($D_INSTALL_FOLDER, $D_PREVIOUS_FOLDER)) {
    if ($folder -eq '') { continue }
    $install = Get-DamoclesInstallDir $folder $env:USERNAME
    if (-not [IO.Directory]::Exists($install)) { continue }
    $install = Get-DamoclesFinalPath $install
    if ($install -eq $server -or $script:Installs -contains $install) { continue }
    if (-not (Test-DamoclesInstallSafe $install)) {
      Write-DamoclesLog "[repair] leaving $install as it is: another account could change it or a folder above it"
      continue
    }
    $lock = Join-Path $install 'install.lock'
    if (-not (Enter-DamoclesLockNow $lock)) { return $false }
    $script:Locks += $lock
    $script:Installs += $install
  }
  return $true
}

# Releases the locks in $script:Locks that are still this stage's: another repair may have set the default <install>'s aside and taken
# its own at that path.
function Exit-DamoclesRepairLocks {
  foreach ($lock in $script:Locks) {
    $owner = ''
    try { $owner = [IO.File]::ReadAllText((Join-Path $lock 'owner')) } catch { $owner = '' }
    if ($owner -eq "$([Environment]::MachineName) $PID`n") { Exit-DamoclesLock $lock }
  }
  $script:Locks = @()
}

# Forgets the install folders and locks in ~\.damocles $top, which left with it: a lock of that name in the fresh one is another
# stage's.
function Remove-DamoclesMovedInstalls([string]$top) {
  $script:Installs = @($script:Installs | Where-Object { -not $_.StartsWith("$top\", [StringComparison]::OrdinalIgnoreCase) })
  $script:Locks = @($script:Locks | Where-Object { -not $_.StartsWith("$top\", [StringComparison]::OrdinalIgnoreCase) })
}

# Renames each version folder of the install folder $install aside to a staging name in the same folder, which no stage runs,
# so no connect runs the old server however the repair ends; the reason of the first one that cannot be, '' when every one was.
function Move-DamoclesVersionsAside([string]$install) {
  foreach ($entry in @(Get-ChildItem -LiteralPath $install -Directory -Force)) {
    if ((Get-DamoclesDirVersion $entry.FullName) -eq '') { continue }
    $aside = Join-Path $install ".staging-repair-$($entry.Name)"
    if (Test-DamoclesPresent $aside) { $aside = "$aside-$PID" }
    try {
      Move-DamoclesFolder $entry.FullName $aside $STAY_FRESH
      Write-DamoclesLog "[repair] moved $($entry.FullName) aside to $aside"
    } catch {
      return "$($entry.FullName): $($_.Exception.GetBaseException().Message)"
    }
  }
  return ''
}

# Deletes the server versions of the install folder $install: each version folder and each staging folder, naming each; $false
# when something of one stays.
function Remove-DamoclesVersions([string]$install) {
  $deleted = $true
  foreach ($entry in @(Get-ChildItem -LiteralPath $install -Force)) {
    if ((Get-DamoclesDirVersion $entry.FullName) -eq '' -and $entry.Name -notlike '.staging-*') { continue }
    if (Remove-DamoclesSecret $entry.FullName) {
      Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'deleted'; path = $entry.FullName })
    } else {
      $deleted = $false
    }
  }
  return $deleted
}

# Names the item of kind $secret in the entry $entry, with its provider when it has one, in a line of kind $state.
function Send-DamoclesItem([string]$state, [string]$secret, [string]$entry, [string]$provider = '') {
  $line = [ordered]@{ kind = $state; secret = $secret; entry = $entry }
  if ($provider -ne '') { $line.provider = $provider }
  Send-DamoclesLine (ConvertTo-Json -Compress -InputObject $line)
}

$script:Named = @{}
# Send-DamoclesItem for an item the stage deleted or left: past MAX_NAMED_PER_ENTRY of one entry of $D_SECRETS that entry itself is named
# once for the rest.
function Send-DamoclesSecret([string]$state, [string]$secret, [string]$entry, [string]$provider = '') {
  $sent = $entry
  if (-not ";$D_SECRETS;".Contains(":$entry;")) { $sent = $entry.Substring(0, $entry.LastIndexOf('/')) }
  $count = [int]$script:Named["$state $sent"]
  $script:Named["$state $sent"] = $count + 1
  if ($count -gt $MAX_NAMED_PER_ENTRY) { return }
  if ($count -eq $MAX_NAMED_PER_ENTRY) {
    $entry = $sent
    if ($provider -ne '') { $secret = 'piAuth' }
    $provider = ''
  }
  Send-DamoclesItem $state $secret $entry $provider
}

# Names every secret-holding entry of $D_SECRETS (`<kind>:<relative path>`, ;-separated) in ~\.damocles $data, whoever could
# read it; pi's sign-in file with its providers when it reads, or for a name starting with its own, unless they hold no credential.
function Send-DamoclesLeftSecrets([string]$data) {
  foreach ($pair in ($D_SECRETS -split ';')) {
    if ($pair -eq '') { continue }
    $kind, $relative = $pair -split ':', 2
    $entry = Join-Path $data ($relative -replace '/', '\')
    if ($kind -eq 'piAuth') {
      if (@(Get-DamoclesAuthFiles $entry).Count -eq 0 -or (Test-DamoclesNoCredentials $entry)) { continue }
      $providers = $null
      if ([IO.File]::Exists($entry) -and -not (Test-DamoclesLink $entry)) { $providers = Get-DamoclesAuthProviders $entry }
      if ($null -eq $providers -or $providers.Count -eq 0) {
        Send-DamoclesSecret 'left' 'piAuth' $relative
        continue
      }
      foreach ($provider in $providers) {
        $secret = 'apiKey'
        if ($provider.type -eq 'oauth') { $secret = 'signIn' }
        Send-DamoclesSecret 'left' $secret $relative $provider.provider
      }
      continue
    }
    foreach ($path in @(Get-DamoclesSecretPaths $kind $entry)) {
      if ($kind -ne 'configFile' -and -not (Test-DamoclesSecretPath $data $path)) {
        Write-DamoclesLog "[repair] not naming $path, which is no secret entry"
        continue
      }
      Send-DamoclesSecret 'left' $SECRET_OF[$kind] $path.Substring($data.Length + 1).Replace('\', '/')
    }
  }
}

# The quarantine's name from $base on: $base itself, else $base-2, $base-3 and so on, the first that names nothing and that no other repair
# planned, as two of one second do. Each run takes its own by a folder in the server folder $server they share, which moves with the
# quarantine, so what lies at a run's name was moved there by that run.
function Get-DamoclesFreeQuarantine([string]$base, [string]$server) {
  $name = $base
  $count = 1
  while ($true) {
    $free = $true
    try {
      $free = [Damocles.Entries]::MakeFolder((Join-Path $server ".planned$(Split-Path -Leaf $name)"), (Get-DamoclesUserSid))
    } catch {
      Write-DamoclesLog "[repair] reserving $name failed: $($_.Exception.GetBaseException().Message)"
    }
    if ($free -and -not (Test-DamoclesPresent $name)) { return $name }
    $count++
    $name = "$base-$count"
  }
}

# A reason shown in a refusal: control characters as spaces, a path in it without the long form's prefix, at most 200 characters.
function Get-DamoclesShownReason([string]$reason) {
  $reason = ($reason -replace '[\x00-\x1f]', ' ').Replace('\\?\', '')
  return $reason.Substring(0, [Math]::Min(200, $reason.Length))
}

# The path the one-line git file $file holds after $prefix, absolute, from the folder $base when relative; '' for anything but a
# plain file holding one path on one line, and for a path on another host than $base's, which opening would sign in to.
function Get-DamoclesGitPath([string]$file, [string]$prefix, [string]$base) {
  try {
    if (-not [IO.File]::Exists($file)) { return '' }
    $text = [Damocles.PlainFile]::Text($file, 8192).TrimEnd("`r", "`n")
    if (-not $text.StartsWith($prefix, [StringComparison]::Ordinal) -or $text.Length -eq $prefix.Length -or $text -match '[\x00-\x1f]') { return '' }
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($base, $text.Substring($prefix.Length).Replace('/', '\')))
  } catch {
    return ''
  }
  if ($path.StartsWith('\\') -and [IO.Path]::GetPathRoot($path) -ne [IO.Path]::GetPathRoot($base)) { return '' }
  return $path.TrimEnd('\')
}

# The final path of the folder $path; '' when there is none or it cannot be read.
function Get-DamoclesFolderPlace([string]$path) {
  try {
    if ($path -ne '' -and [IO.Directory]::Exists($path)) { return Get-DamoclesFinalPath $path }
  } catch {
    Write-DamoclesLog "[repair] reading where $path leads failed: $($_.Exception.GetBaseException().Message)"
  }
  return ''
}

# The folder of the worktree git's record $record (<common dir>\worktrees\<id>) names in its gitdir file.
function Get-DamoclesRecordWorktree([string]$record) {
  $file = Get-DamoclesGitPath (Join-Path $record 'gitdir') '' $record
  if (-not $file.EndsWith('\.git', [StringComparison]::OrdinalIgnoreCase)) { return '' }
  return $file.Substring(0, $file.Length - 5)
}

# Whether the .git entry of the worktree $worktree is a plain file of the user's or another trusted account's, with one name.
function Test-DamoclesGitFilePlain([string]$worktree) {
  $git = Join-Path $worktree '.git'
  try {
    $entry = [Damocles.Entries]::Open($git, [Damocles.Entries]::READ_CONTROL)
    try {
      return -not $entry.Folder -and -not $entry.Link -and $entry.Names -eq 1 -and (Get-DamoclesTrustedSids) -contains [Damocles.Entries]::Read($entry).Owner.Value
    } finally {
      $entry.Dispose()
    }
  } catch {
    return $false
  }
}

# Whether the .git file of the worktree $worktree is Test-DamoclesGitFilePlain and names the record $record.
function Test-DamoclesLinkNames([string]$record, [string]$worktree) {
  if (-not (Test-DamoclesGitFilePlain $worktree)) { return $false }
  $place = Get-DamoclesFolderPlace (Get-DamoclesGitPath (Join-Path $worktree '.git') 'gitdir: ' $worktree)
  return $place -ne '' -and $place -eq $record
}

# Runs $action, which answers $true or $false, while git's record $record is this user's or another trusted account's, as git's
# own check asks. The record's commondir file is held open meanwhile, so nobody can rename the record or a folder above it, or make
# it a junction, and every write there stays in it; whether other accounts may write it does not matter. $false for any other.
function Use-DamoclesRecord([string]$record, [scriptblock]$action) {
  $commondir = Join-Path $record 'commondir'
  $held = $null
  try {
    $held = [Damocles.PlainFile]::Open($commondir, [IO.FileShare]::Read)
    if ([Damocles.PlainFile]::PathOf($held) -ne $commondir) { return $false }
    if (-not (Test-DamoclesOwned @($record))) { return $false }
    return [bool](& $action)
  } catch {
    Write-DamoclesLog "[repair] using the record $record failed: $($_.Exception.GetBaseException().Message)"
    return $false
  } finally {
    if ($null -ne $held) { $held.Dispose() }
  }
}

# Notes $paths in ~\.damocles $top as $kind (Damocles.Notes) in the folder $folder, made when missing; $false when it cannot.
function Add-DamoclesNotes([string]$top, [string]$folder, [string]$kind, [string[]]$paths) {
  $notes = New-Object Damocles.Notes($top, $folder, $kind)
  try {
    [void][Damocles.Entries]::MakeFolder($folder, (Get-DamoclesUserSid))
    foreach ($path in $paths) { $notes.Add($path) }
    return $true
  } catch {
    Write-DamoclesLog "[repair] writing notes into $folder failed: $($_.Exception.GetBaseException().Message)"
    return $false
  } finally {
    $notes.Dispose()
  }
}

# What the runs of the repairs noted as $kind (Damocles.Notes) in ~\.damocles $top, as full paths; $top itself for notes that cannot be
# read, so what lies there only ever makes a verdict stricter. A server folder set aside since, or not in its place yet, holds its notes
# still.
function Get-DamoclesNoted([string]$top, [string]$kind) {
  try {
    $folders = @([IO.Directory]::GetDirectories($top) | Where-Object { (Split-Path -Leaf $_) -eq 'server' -or (Split-Path -Leaf $_) -like '.server-*' })
  } catch {
    Write-DamoclesLog "[repair] listing $top failed: $($_.Exception.GetBaseException().Message)"
    return @($top)
  }
  $files = @()
  foreach ($folder in $folders) {
    try {
      if (-not (Test-DamoclesLink $folder)) { $files += [IO.Directory]::GetFiles($folder, "repair-$kind-*") }
    } catch {
      # one this user cannot list is another account's, which never held any
      Write-DamoclesLog "[repair] listing $folder failed: $($_.Exception.GetBaseException().Message)"
    }
  }
  if ($files.Count -gt $MAX_NOTES) { return @($top) }
  foreach ($file in $files) {
    & $STAY_FRESH
    try {
      foreach ($line in ([Damocles.PlainFile]::Text($file, $MAX_NOTES_BYTES) -split "`n")) { if ($line -eq '.') { $top } elseif ($line -ne '') { "$top\$line" } }
    } catch {
      Write-DamoclesLog "[repair] reading $file failed: $($_.Exception.GetBaseException().Message)"
      $top
    }
  }
}

# Whether git may be handed the worktree $worktree below ~\.damocles $top: no link or junction leads there, it and each folder up
# to $top are trusted accounts', its .git is Test-DamoclesGitFilePlain and no handle open anywhere may write that, and no entry
# below it is another account's or one another account may change. What a run closed is not shown any more (Get-DamoclesNoted).
function Test-DamoclesWorktreeClean([string]$top, [string]$worktree) {
  try {
    if ((Get-DamoclesFolderPlace $worktree) -ne $worktree -or -not $worktree.StartsWith("$top\", [StringComparison]::OrdinalIgnoreCase)) { return $false }
    $chain = @()
    $path = $worktree
    while ($path.Length -gt $top.Length) {
      $chain += $path
      $path = Split-Path -Parent $path
    }
    if (-not (Test-DamoclesOwned $chain) -or -not (Test-DamoclesGitFilePlain $worktree)) { return $false }
    if (-not [Damocles.Entries]::Unwritten((Join-Path $worktree '.git'))) { return $false }
    return $null -eq [Damocles.Entries]::FirstOpen($worktree, (Get-DamoclesTrustedSids), $false)
  } catch {
    Write-DamoclesLog "[repair] checking $worktree failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
}

# The repository roots the worktree registry names. Another account may have changed them, so each is only a place to look for
# records of ~\.damocles' worktrees: a changed link hides the project of a worktree that is its only one.
function Get-DamoclesRegistryRoots([string]$top) {
  $file = Join-Path $top 'worktrees\registry.json'
  try {
    if (-not [IO.File]::Exists($file)) { return @() }
    $roots = @([regex]::Matches([Damocles.PlainFile]::Text($file, 4194304), '"repositoryRoot"\s*:\s*("(?:[^"\\]|\\.)*")') | ForEach-Object { [string]@("[$($_.Groups[1].Value)]" | ConvertFrom-Json)[0] })
  } catch {
    Write-DamoclesLog "[repair] reading $file failed: $($_.Exception.GetBaseException().Message)"
    return @()
  }
  $topRoot = [IO.Path]::GetPathRoot($top)
  # GetPathRoot throws for a root that holds a character no path has
  $sameHost = { try { [IO.Path]::GetPathRoot($_.Replace('/', '\')) -eq $topRoot } catch { $false } }
  return @($roots | Where-Object { $_ -match '^[A-Za-z]:[\\/]' -or ($_ -match '^[\\/]{2}[^\\/]' -and (& $sameHost)) } | Sort-Object -Unique | Select-Object -First 500)
}

# The worktree folders ~\.damocles\worktrees\<project>\<id>; none when that folder is a junction or link, which moves as itself
# and leaves its worktrees where they are.
function Get-DamoclesWorktreeFolders([string]$top) {
  $trees = Join-Path $top 'worktrees'
  if (-not [IO.Directory]::Exists($trees) -or (Test-DamoclesLink $trees)) { return @() }
  return @(Get-ChildItem -LiteralPath $trees -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Directory -Force -ErrorAction SilentlyContinue } | ForEach-Object { $_.FullName })
}

# The common dirs outside ~\.damocles whose worktrees may lie in it: those the .git files of its worktrees name and those of
# the registry's repositories. Looking at one may wait for a drive or an oplock, so the daemon lock is touched for each.
function Get-DamoclesCommonDirs([string]$top) {
  $candidates = @()
  foreach ($folder in @(Get-DamoclesWorktreeFolders $top)) {
    if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
    $link = Get-DamoclesGitPath (Join-Path $folder '.git') 'gitdir: ' $folder
    if ($link -match '^(.+)\\worktrees\\[^\\]+$') { $candidates += $Matches[1] }
  }
  foreach ($root in @(Get-DamoclesRegistryRoots $top)) {
    if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
    # '' for one on a drive that is not there, which Join-Path would throw for
    $place = Get-DamoclesFolderPlace $root
    if ($place -eq '') { continue }
    try {
      $git = Join-Path $place '.git'
      $link = Get-DamoclesGitPath $git 'gitdir: ' $place
      if ([IO.Directory]::Exists($git)) { $candidates += $git } elseif ($link -ne '') { $candidates += $link } else { $candidates += $place }
    } catch {
      Write-DamoclesLog "[repair] looking for the repository of $root failed: $($_.Exception.GetBaseException().Message)"
    }
  }
  $commons = @()
  foreach ($candidate in $candidates) {
    if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
    $common = Get-DamoclesFolderPlace $candidate
    if ($common -eq '' -or $commons -contains $common -or "$common\".StartsWith("$top\", [StringComparison]::OrdinalIgnoreCase)) { continue }
    $records = Join-Path $common 'worktrees'
    if ([IO.File]::Exists((Join-Path $common 'HEAD')) -and [IO.Directory]::Exists($records) -and -not (Test-DamoclesLink $records)) { $commons += $common }
  }
  return $commons
}

# The path below ~\.damocles $top of the worktree the record $record names, as written; '' for one outside.
function Get-DamoclesNamedBelow([string]$top, [string]$record) {
  $worktree = Get-DamoclesRecordWorktree $record
  foreach ($start in @($top, (Join-Path $env:USERPROFILE '.damocles'))) {
    if ($worktree.StartsWith("$start\", [StringComparison]::OrdinalIgnoreCase)) { return $worktree.Substring($start.Length + 1) }
  }
  return ''
}

# Get-DamoclesNamedBelow when that folder is there, so about to move.
function Get-DamoclesMovingWorktree([string]$top, [string]$record) {
  $path = Get-DamoclesNamedBelow $top $record
  if ($path -ne '' -and (Test-DamoclesPresent (Join-Path $top $path))) { return $path }
  return ''
}

function New-DamoclesMovingWorktree([int]$order, [string]$path, [string]$common, [string]$record, [string]$cause) {
  return [pscustomobject]@{ order = $order; path = $path; common = $common; record = $record; cause = $cause; named = $false }
}

# The git worktrees about to move, those for review first and those the stage reconnects (failed until it has) last, then each
# further record of one, its cause `also`, which makes it ambiguous (repair.ts WorktreeReviewCause). A record another account owns
# is never written: a worktree only such a one has, by its link, is unlocked.
function Get-DamoclesMovingWorktrees([string]$top, [string[]]$commons) {
  $found = @()
  foreach ($common in $commons) {
    foreach ($entry in @(Get-ChildItem -LiteralPath (Join-Path $common 'worktrees') -Directory -Force -ErrorAction SilentlyContinue)) {
      if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
      $record = $entry.FullName
      if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not (Use-DamoclesRecord $record { $true })) { continue }
      $path = Get-DamoclesMovingWorktree $top $record
      if ($path -eq '') { continue }
      $order = 2
      if (Test-DamoclesLinkNames $record (Join-Path $top $path)) { $order = 1 }
      $found += New-DamoclesMovingWorktree $order $path $common $record ''
    }
  }
  foreach ($folder in @(Get-DamoclesWorktreeFolders $top)) {
    if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
    if (-not (Test-DamoclesPresent (Join-Path $folder '.git'))) { continue }
    $record = ''
    $common = ''
    $cause = 'gone'
    $link = Get-DamoclesFolderPlace (Get-DamoclesGitPath (Join-Path $folder '.git') 'gitdir: ' $folder)
    if ($link -match '^(.+)\\worktrees\\[^\\]+$' -and $commons -contains $Matches[1]) {
      $named = $Matches[1]
      if (-not (Use-DamoclesRecord $link { $true })) {
        $record = $link
        $common = $named
        $cause = 'unlocked'
      }
    }
    $found += New-DamoclesMovingWorktree 3 $folder.Substring($top.Length + 1) $common $record $cause
  }
  $kept = @{}
  $listed = @()
  $also = @()
  foreach ($item in @($found | Sort-Object order, common, path)) {
    if (-not $kept.ContainsKey($item.path)) {
      if ($item.order -eq 1) { $item.cause = 'failed' } elseif ($item.order -eq 2) { $item.cause = 'changed' }
      $kept[$item.path] = $item
      $listed += $item
    } elseif ($item.order -lt 3) {
      $kept[$item.path].cause = 'ambiguous'
      $item.cause = 'also'
      $also += $item
    }
  }
  foreach ($item in $listed) {
    if ($item.order -lt 3 -and -not (Test-DamoclesWorktreeClean $top (Join-Path $top $item.path))) { $item.cause = 'foreign' }
  }
  # an entry a pass closed is judged as it was, at, below or above the worktree; read after the walks above, since a run beside this one
  # notes an entry before it closes it
  $changed = @($script:Changed) + @(Get-DamoclesNoted $top 'changed')
  foreach ($item in $listed) {
    $worktree = Join-Path $top $item.path
    if ($item.order -eq 3 -or $item.cause -eq 'foreign') { continue }
    foreach ($entry in $changed) {
      if ($entry -eq $worktree -or $entry.StartsWith("$worktree\", [StringComparison]::OrdinalIgnoreCase) -or $worktree.StartsWith("$entry\", [StringComparison]::OrdinalIgnoreCase)) {
        $item.cause = 'foreign'
        break
      }
    }
  }
  return @(@($listed | Where-Object { $_.cause -ne 'failed' }) + @($listed | Where-Object { $_.cause -eq 'failed' }) + $also)
}

# $text as a PowerShell literal.
function ConvertTo-DamoclesLiteral([string]$text) {
  return "'" + ($text -replace "['\u2018-\u201b]", '$0$0') + "'"
}

# The reason git shows for the lock of a worktree that goes to $place, with cause $cause and record $record: true before the move
# and after it, since a stage cut off in between leaves it.
function Get-DamoclesLockReason([string]$place, [string]$cause, [string]$record) {
  $at = ConvertTo-DamoclesLiteral $place
  $next = "Once it is there, check its files, then run in this project: git worktree repair $at; if (`$?) { git worktree unlock $at }"
  if ($cause -eq 'foreign') { $next = 'Another account owns it or a part of it, or can change it, so run no git command in it: copy only what you checked.' }
  if (@('changed', 'ambiguous', 'also') -contains $cause) {
    $link = ConvertTo-DamoclesLiteral (Join-Path $place '.git')
    $text = ConvertTo-DamoclesLiteral "gitdir: $($record.Replace('\', '/'))"
    $next = "Its .git file names another record, or another record names it too. Once it is there, check its files and that it belongs to this project, then run in this project: [IO.File]::Delete($link); if (`$?) { [IO.File]::WriteAllText($link, $text + [char]10) }; if (`$?) { git worktree repair $at }; if (`$?) { git worktree unlock $at }"
  }
  return "$WORKTREE_LOCK this worktree moves to $place with ~\.damocles, which another account could change. $next"
}

# Whether a repair, this run or another one, locked the record $record; read again while a program holds the lock.
function Test-DamoclesOwnLock([string]$record) {
  $lock = Join-Path $record 'locked'
  # a folder there is refused as a held file is
  if (-not [IO.File]::Exists($lock)) { return $false }
  try {
    return (Invoke-DamoclesRetried { [Damocles.PlainFile]::Text($lock, 65536) } $STAY_FRESH).StartsWith("$WORKTREE_LOCK ", [StringComparison]::Ordinal)
  } catch {
    return $false
  }
}

# Locks the record $record with the reason $reason. The file is all git reads, so this needs no git. A lock of the user or another tool
# keeps its reason; one of a repair takes this one.
function Set-DamoclesRecordLock([string]$record, [string]$reason) {
  $lock = Join-Path $record 'locked'
  $foreignLock = $false
  try { $foreignLock = [IO.File]::Exists($lock) -and -not (Test-DamoclesLink $lock) -and -not (Test-DamoclesOwnLock $record) } catch { $foreignLock = $false }
  # one that went while it was read was a repair's, which another run took off
  if (-not $foreignLock -or -not [IO.File]::Exists($lock)) { Set-DamoclesFile $lock "$reason`n" }
}

# Claims the record $record, while it names the worktree $path below ~\.damocles $top, then locks it with the reason $reason, so no git
# prunes it while its folder is away (docs/invariants.md "A repair's lock on a record belongs to every run that claims it"). The claim is
# a file this run holds open until it gives it up or ends, however it ends. It comes before the lock, which always replaces a repair's:
# Exit-DamoclesRecord relies on both. $false when the record stays unlocked, as one Use-DamoclesRecord refuses does.
function Lock-DamoclesRecord([string]$top, [string]$record, [string]$path, [string]$reason) {
  return Use-DamoclesRecord $record {
    if ((Get-DamoclesMovingWorktree $top $record) -ne $path) { return $false }
    $script:Claims[$record] = New-Object IO.FileStream((Get-DamoclesLongPath (Join-Path $record ".damocles-claim-$([Guid]::NewGuid().ToString('N'))")), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read, 1, [IO.FileOptions]::DeleteOnClose)
    Set-DamoclesRecordLock $record $reason
    return $true
  }
}

function Remove-DamoclesClaim([string]$record) {
  if ($null -ne $script:Claims[$record]) { $script:Claims[$record].Dispose() }
  $script:Claims.Remove($record)
}

# Whether another run claims the record $record: Windows deletes no claim that a run still holds open, and one it does delete was left
# by a machine that went down.
function Test-DamoclesClaimed([string]$record) {
  foreach ($claim in @([IO.Directory]::GetFiles((Get-DamoclesLongPath $record), '.damocles-claim-*'))) {
    try { [IO.File]::Delete($claim) } catch { return $true }
  }
  return $false
}

# Gives up this run's claim on the record of $item and takes a repair's lock off when no other run claims it and its worktree is still in
# place in ~\.damocles $top. That is looked at after the claims are read, since a run that ended its claim may have moved the worktree
# first. The lock is opened before the claims are read and leaves by that handle, so the one a run puts there that claims the record later
# stays, however late this comes.
function Exit-DamoclesRecord([string]$top, $item) {
  $record = $item.record
  [void](Use-DamoclesRecord $record {
      $held = $null
      try {
        if (Test-DamoclesOwnLock $record) { $held = Invoke-DamoclesRetried { [Damocles.PlainFile]::Hold((Join-Path $record 'locked')) } $STAY_FRESH }
      } finally {
        Remove-DamoclesClaim $record
      }
      if ($null -eq $held) { return $true }
      try {
        if (-not [Damocles.PlainFile]::Text($held, 65536).StartsWith("$WORKTREE_LOCK ", [StringComparison]::Ordinal) -or (Test-DamoclesClaimed $record) -or -not (Test-DamoclesPresent (Join-Path $top $item.path))) { return $true }
        $aside = Join-Path $record ".damocles-$([Guid]::NewGuid().ToString('N'))"
        if ([Damocles.PlainFile]::TakeOff($held, $aside)) { [IO.File]::Delete((Get-DamoclesLongPath $aside)) }
      } finally {
        $held.Dispose()
      }
      return $true
    })
}

# Gives up this run's claim on the record of $item, whose worktree another run moved, which reconnects it. The reason $reason of this
# run, written after that one was done, gives way to what that run leaves for the cause: no lock, or the reason that names the
# worktree's place.
function Exit-DamoclesMovedRecord([string]$top, $item, [string]$reason) {
  $record = $item.record
  [void](Use-DamoclesRecord $record {
      Remove-DamoclesClaim $record
      $lock = Join-Path $record 'locked'
      if (-not (Test-DamoclesOwnLock $record) -or [Damocles.PlainFile]::Text($lock, 65536) -ne "$reason`n") { return $true }
      $place = Get-DamoclesRecordWorktree $record
      if ((Get-DamoclesNamedBelow $top $record) -ne '' -or $place -eq '' -or -not [IO.Directory]::Exists((Get-DamoclesLongPath $place))) { return $true }
      if ($item.cause -eq 'failed') { Invoke-DamoclesRetried { [IO.File]::Delete($lock) } $STAY_FRESH } else { Set-DamoclesRecordLock $record (Get-DamoclesLockReason $place $item.cause $record) }
      return $true
    })
}

# Ends this run's claim on the record $record, whose worktree it moved, so that no other run can move it any more: with the reason
# $reason it stays locked for review, without one the lock goes.
function Complete-DamoclesRecord([string]$record, [string]$reason) {
  [void](Use-DamoclesRecord $record {
      Remove-DamoclesClaim $record
      if ($reason -ne '') { Set-DamoclesRecordLock $record $reason } elseif (Test-DamoclesOwnLock $record) { Invoke-DamoclesRetried { [IO.File]::Delete((Join-Path $record 'locked')) } $STAY_FRESH }
      return $true
    })
}

# Points the record $record at the worktree's new place $place while it names the old one, $path below ~\.damocles $top: the file
# `git worktree repair` writes, with forward slashes as git writes it, so this needs no git.
function Set-DamoclesRecordPlace([string]$top, [string]$record, [string]$path, [string]$place) {
  return Use-DamoclesRecord $record {
    if ((Get-DamoclesNamedBelow $top $record) -ne $path) { return $false }
    Set-DamoclesFile (Join-Path $record 'gitdir') "$($place.Replace('\', '/'))/.git`n"
    return $true
  }
}

# The branch the record $record has checked out; '' when it has none.
function Get-DamoclesRecordBranch([string]$record) {
  $script:Branch = ''
  [void](Use-DamoclesRecord $record {
      # .invalid is what HEAD holds when a reftable keeps the branch
      if ([Damocles.PlainFile]::Text((Join-Path $record 'HEAD'), 8192) -match '^ref: refs/heads/([^\r\n]+)' -and $Matches[1] -ne '.invalid') { $script:Branch = $Matches[1] }
      return $true
    })
  return $script:Branch
}

# Finds the worktrees about to move from ~\.damocles $top to $quarantine, locks each of the user's records of one, then names them
# ($MAX_NAMED_WORKTREES, and the count of the rest); $script:Worktrees holds them.
function Lock-DamoclesWorktrees([string]$top, [string]$quarantine) {
  $script:Worktrees = @(Get-DamoclesMovingWorktrees $top @(Get-DamoclesCommonDirs $top))
  foreach ($item in $script:Worktrees) {
    if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
    if ($item.record -eq '' -or $item.cause -eq 'unlocked') { continue }
    if (-not (Lock-DamoclesRecord $top $item.record $item.path (Get-DamoclesLockReason (Join-Path $quarantine $item.path) $item.cause $item.record))) { Write-DamoclesLog "[repair] locking $($item.record) failed" }
  }
  $named = 0
  $more = 0
  foreach ($item in $script:Worktrees) {
    if ($item.cause -eq 'also') { continue }
    $project = $item.common
    if ($project.EndsWith('\.git', [StringComparison]::OrdinalIgnoreCase)) { $project = $project.Substring(0, $project.Length - 5) }
    # a repository at a drive's root, whose path without its separator is that drive's working folder
    if ($project -match '^[A-Za-z]:$') { $project = "$project\" }
    $branch = ''
    if ($item.record -ne '') { $branch = Get-DamoclesRecordBranch $item.record }
    $line = ConvertTo-Json -Compress -InputObject ([ordered]@{ kind = 'worktree'; from = (Join-Path $top $item.path); to = (Join-Path $quarantine $item.path); project = $project; record = $item.record; branch = $branch; cause = $item.cause })
    if ($named -lt $MAX_NAMED_WORKTREES -and $line.Length -le $MAX_STATUS_CHARS) {
      $named++
      $item.named = $true
      Send-DamoclesLine $line
    } else {
      $more++
      Write-DamoclesLog "[repair] not named: $line"
    }
  }
  if ($more -gt 0) { Send-DamoclesLine (ConvertTo-Json -Compress -InputObject ([ordered]@{ kind = 'moreWorktrees'; count = $more })) }
}

# Ends each claim of this run, after the move ($moved) or once it gives up: a worktree still in place loses the lock no other run relies
# on; each of the user's records of one that is at this run's place is pointed there, and the lock goes only from the one it reconnects;
# every other stays locked for review. A record of a foreign worktree keeps naming the old place, so no git command run from the project
# reaches into it. One another repair moved is that one's to reconnect: a record naming a folder that is not there is pruned once it is
# unlocked.
function Complete-DamoclesWorktrees([string]$top, [string]$quarantine, [bool]$moved) {
  $foreign = @($script:Worktrees | Where-Object { $_.cause -eq 'foreign' } | ForEach-Object { $_.path })
  foreach ($item in $script:Worktrees) {
    if ($item.record -eq '' -or $item.cause -eq 'unlocked') { continue }
    if ($script:DaemonLock -ne '') { Update-DamoclesDaemonLock $script:DaemonLock }
    if (Test-DamoclesPresent (Join-Path $top $item.path)) {
      Exit-DamoclesRecord $top $item
      continue
    }
    $place = Join-Path $quarantine $item.path
    $reason = Get-DamoclesLockReason $place $item.cause $item.record
    if (-not (Test-DamoclesPresent $place)) {
      Write-DamoclesLog "[repair] $($item.path) is not at $place; $($item.record) is left to the run that moved it"
      Exit-DamoclesMovedRecord $top $item $reason
      continue
    }
    if ($foreign -contains $item.path) {
      Complete-DamoclesRecord $item.record $reason
      Write-DamoclesLog "[repair] $place stays locked for review in $($item.record) (foreign)"
      continue
    }
    if (-not (Test-DamoclesGitFilePlain $place)) {
      Complete-DamoclesRecord $item.record $reason
      Write-DamoclesLog "[repair] $place has no .git file of this user's; it stays locked for review in $($item.record)"
      continue
    }
    # before the record names the new place, by which another run knows that this one is done with it (Exit-DamoclesMovedRecord)
    if ($item.cause -ne 'failed') { Complete-DamoclesRecord $item.record $reason }
    if (-not (Set-DamoclesRecordPlace $top $item.record $item.path $place)) {
      Exit-DamoclesMovedRecord $top $item $reason
      Write-DamoclesLog "[repair] $($item.record) no longer names $($item.path) or could not be written; it stays for review"
      continue
    }
    if ($item.cause -ne 'failed') {
      Write-DamoclesLog "[repair] $place stays locked for review in $($item.record) ($($item.cause))"
      continue
    }
    Complete-DamoclesRecord $item.record ''
    Write-DamoclesLog "[repair] reconnected $place to $($item.record)"
    if ($moved -and $item.named) { Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'reconnected'; path = $place }) }
  }
}

# How the stage fails from its start to the move, with $code and $params: once every lock it holds is gone, and only when no other
# repair finished meanwhile, which any failure may come from.
function Send-DamoclesFailReleased([string]$code, [hashtable]$params = @{}) {
  if ($script:TopId -ne '') { Exit-DamoclesIfRepaired $top $script:TopId }
  Exit-DamoclesRepairLocks
  if ($script:DaemonLock -ne '') { Exit-DamoclesDaemonLock $script:DaemonLock }
  Send-DamoclesFail $code $params
}

# Ends the stage once ~\.damocles $top is no longer the folder with the id $id it started on: another repair moved it. It answers so
# before that one made the fresh folder too, since nothing is left to repair and the next connect makes a missing one.
function Exit-DamoclesIfRepaired([string]$top, [string]$id) {
  $now = ''
  try {
    $now = [Damocles.Entries]::IdOf($top)
  } catch {
    $failure = $_.Exception.GetBaseException()
    # one that is there and cannot be read, as another account's oplock may hold it, tells nothing
    if (@(2, 3) -notcontains $failure.NativeErrorCode) {
      Write-DamoclesLog "[repair] reading which folder $top is failed: $($failure.Message)"
      return
    }
  }
  if ($now -eq $id) { return }
  # the daemon lock went with the old folder too, and the worktrees are that repair's to reconnect
  $script:DaemonLock = ''
  Remove-DamoclesMovedInstalls $top
  Exit-DamoclesRepairLocks
  Complete-DamoclesWorktrees $top $quarantine $false
  Write-DamoclesLog "[repair] $top is another folder now: another repair finished first"
  Send-DamoclesLine '{"kind":"already"}'
  exit 0
}

# Writes the repair's marker into the server folder $server, which the caller holds: the names $hosts one a line (? left out, as
# stage 1 leaves out a line that is no host name). $false when it is not there afterwards.
function Set-DamoclesRepairMarker([string]$server, [string[]]$hosts) {
  $marker = Join-Path $server 'repair-pending'
  try {
    Set-DamoclesFile $marker (@($hosts | Where-Object { $_ -ne '?' } | ForEach-Object { "$_`n" }) -join '')
    return [IO.File]::Exists($marker) -and -not (Test-DamoclesLink $marker)
  } catch {
    Write-DamoclesLog "[repair] writing $marker failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
}

# The folder $server held as itself, so that nobody can delete or rename it, when it is a folder of a trusted account's that nobody
# holds open to do so; $null for anything else, which then counts as another account's.
function Open-DamoclesOwnFolder([string]$server) {
  try {
    # the right to list it (0x1), without which Windows checks no other handle on it against this one
    $held = [Damocles.Entries]::Open($server, 0x1 -bor [Damocles.Entries]::READ_CONTROL -bor [Damocles.Entries]::WRITE_DAC)
  } catch {
    Write-DamoclesLog "[repair] opening $server failed: $($_.Exception.GetBaseException().Message)"
    return $null
  }
  if ($held.Folder -and -not $held.Link -and (Get-DamoclesTrustedSids) -contains [Damocles.Entries]::Read($held).Owner.Value) { return $held }
  $held.Dispose()
  return $null
}

# Makes ~\.damocles\server of the top $top, which no other account may write any more, a private folder of this user's holding the
# marker, and returns it held as Open-DamoclesOwnFolder holds it. Its own folder is closed in place through its handle, write taken
# off first so no earlier grant reaches the marker before it is private; anything else is set aside under a random name once a fresh
# one with the marker is ready, then the fresh one takes its name. $null when it cannot be.
function Set-DamoclesServer([string]$top, [string[]]$hosts) {
  $server = Join-Path $top 'server'
  $user = Get-DamoclesUserSid
  $held = Open-DamoclesOwnFolder $server
  if ($null -ne $held) {
    try {
      [Damocles.Entries]::DenyOthersWrite($held, $user, (Get-DamoclesTrustedSids))
      if (Set-DamoclesRepairMarker $server $hosts) {
        [Damocles.Entries]::MakePrivate($held, $user, $false)
        if (Set-DamoclesRepairMarker $server $hosts) { return $held }
      }
    } catch {
      Write-DamoclesLog "[repair] closing $server failed: $($_.Exception.GetBaseException().Message)"
    }
    $held.Dispose()
    return $null
  }
  $guid = [Guid]::NewGuid().ToString('N')
  $fresh = Join-Path $top ".server-$guid"
  try {
    if (-not [Damocles.Entries]::MakeFolder($fresh, $user)) { return $null }
    if (-not (Set-DamoclesRepairMarker $fresh $hosts)) { return $null }
    if (Test-DamoclesPresent $server) {
      $aside = Join-Path $top ".server-aside-$guid"
      if (Test-DamoclesPresent $aside) { return $null }
      if ([IO.Directory]::Exists($server) -or (Test-DamoclesLink $server)) { [IO.Directory]::Move($server, $aside) } else { [IO.File]::Move($server, $aside) }
      Write-DamoclesLog "[repair] moved $server, a junction or not this user's own folder, aside to $aside"
    }
    [IO.Directory]::Move($fresh, $server)
    return Open-DamoclesOwnFolder $server
  } catch {
    Write-DamoclesLog "[repair] replacing $server failed: $($_.Exception.GetBaseException().Message)"
    return $null
  }
}

# Sets this machine's run folder $runDir and the default install's locks in the closed server folder $server aside under random
# names and makes the run folder anew, so a handle another account opened on one of them reaches only what was set aside. $false
# when it cannot be.
function Reset-DamoclesRunFolder([string]$server, [string]$runDir) {
  try {
    foreach ($name in @((Split-Path -Leaf $runDir), 'install.lock', 'install.lock.takeover')) {
      $path = Join-Path $server $name
      if (-not (Test-DamoclesPresent $path)) { continue }
      $aside = Join-Path $server ".$name-aside-$([Guid]::NewGuid().ToString('N'))"
      if (Test-DamoclesPresent $aside) { return $false }
      if ([IO.Directory]::Exists($path) -or (Test-DamoclesLink $path)) { [IO.Directory]::Move($path, $aside) } else { [IO.File]::Move($path, $aside) }
    }
    return [Damocles.Entries]::MakeFolder($runDir, (Get-DamoclesUserSid))
  } catch {
    Write-DamoclesLog "[repair] making $runDir anew failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
}

# Renames ~\.damocles $top, while it is still the folder with the id $id, to $quarantine through its own handle, retried for up to
# MOVE_RETRY_S while Windows refuses it as access denied or a sharing violation: antivirus or an exiting process may hold a file in
# it for a moment. Ends the stage as Exit-DamoclesIfRepaired does once it is another folder.
function Move-DamoclesTop([string]$top, [string]$quarantine, [string]$id) {
  try {
    Invoke-DamoclesRetried { [Damocles.Entries]::Rename($top, $quarantine, $id) } $STAY_FRESH
  } catch {
    if ($_.Exception.GetBaseException() -is [InvalidOperationException]) { Exit-DamoclesIfRepaired $top $id }
    throw
  }
}

# BEGIN MAIN
$ErrorActionPreference = 'Stop'
$script:Installs = @()
$script:Locks = @()
$script:DaemonLock = ''
$script:TopId = ''
$script:Worktrees = @()
# this run's claim on each git record it relies on, by the record
$script:Claims = @{}
# where the folder goes, once that is planned
$quarantine = ''
# an empty name would make <folder> itself the install folder
if ([string]::IsNullOrEmpty($env:USERNAME)) { Send-DamoclesFail 'stageFailed' @{ code = 'userName' } }
try {
  $runKey = Get-DamoclesRunKey
} catch {
  Write-DamoclesLog "[repair] reading this machine's id failed: $($_.Exception.GetBaseException().Message)"
  Send-DamoclesFail 'stageFailed' @{ code = 'runKey' }
}
$data = Join-Path $env:USERPROFILE '.damocles'
$top = ''
if ([IO.Directory]::Exists($data)) {
  try {
    $top = Get-DamoclesFinalPath $data
  } catch {
    $failure = $_.Exception.GetBaseException()
    # a link there that leads nowhere is what a repair cut off after the move leaves
    if (@(2, 3) -notcontains $failure.NativeErrorCode) {
      Write-DamoclesLog "[repair] following $data failed: $($failure.Message)"
      # access denied: whose folder the link leads to is not shown either
      if ($failure.NativeErrorCode -eq 5) { Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = '?'; cause = 'notEntered' } }
      Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = (Get-DamoclesShownReason $failure.Message) }
    }
  }
}
if ($top -eq '') {
  Send-DamoclesLine '{"kind":"step","step":"stop"}'
  if (-not (Stop-DamoclesProcesses)) { Send-DamoclesFail 'stillRunning' @{ pids = ($script:StopLeft -join ' ') } }
  # an earlier repair may have ended between the move and the fresh folder; the configured versions still go
  if (-not (Enter-DamoclesInstallLocks '')) { Send-DamoclesFailReleased 'installInProgress' }
  foreach ($install in $script:Installs) {
    $reason = Move-DamoclesVersionsAside $install
    if ($reason -ne '') { Send-DamoclesFailReleased 'notMadePrivate' @{ folder = $data; reason = (Get-DamoclesShownReason $reason) } }
    if (-not (Remove-DamoclesVersions $install)) { Write-DamoclesLog "[repair] a staging folder in $install stays; no stage runs it" }
  }
  Exit-DamoclesRepairLocks
  Send-DamoclesLine '{"kind":"absent"}'
  exit 0
}
# a ~\.damocles that leads to a drive root, the profile or a folder above it would take the whole profile with it
$profileTop = Get-DamoclesFinalPath $env:USERPROFILE
if ([IO.Path]::GetPathRoot($top).TrimEnd('\') -eq $top -or $profileTop -eq $top -or $profileTop.StartsWith("$top\", [StringComparison]::OrdinalIgnoreCase)) {
  Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = $top; cause = 'leadsToHome' }
}
# the evidence as the folder was, before anything changes
$found = $null
$classified = $false
try {
  $found = Get-DamoclesExposure $data
  $classified = $true
} catch {
  Write-DamoclesLog "[repair] $data could not be classified: $($_.Exception.GetBaseException().Message)"
}
# nothing found, not even a repair's marker: the refusal this repair answers is out of date, since another device made the folder
# private or fresh. A read grant inside counts too, since every account may pass the closed top (bypass traverse checking).
if ($classified -and $null -eq $found -and (Test-DamoclesFolderPrivate $data $true $true)) {
  Send-DamoclesLine '{"kind":"step","step":"stop"}'
  Send-DamoclesLine '{"kind":"already"}'
  exit 0
}
Add-DamoclesType $PLAIN_FILE_SOURCE
Add-DamoclesType $ENTRIES_SOURCE
[Damocles.Entries]::Nobody = { param($sid, $path) Test-DamoclesNobody $sid $path }
$user = Get-DamoclesUserSid
$trusted = Get-DamoclesTrustedSids
# another account's folder that shows this user neither its entries nor lets it change the permissions is that account's to open
try {
  [void][IO.Directory]::GetFileSystemEntries($top)
} catch {
  Write-DamoclesLog "[repair] listing $top failed: $($_.Exception.GetBaseException().Message)"
  try {
    [Damocles.Entries]::Open($top, [Damocles.Entries]::READ_CONTROL -bor [Damocles.Entries]::WRITE_DAC).Dispose()
  } catch {
    $owner = '?'
    try { $owner = Get-DamoclesAccountName (New-Object Security.AccessControl.DirectorySecurity($top, [Security.AccessControl.AccessControlSections]::Owner)).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { $owner = '?' }
    Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = $owner; cause = 'notEntered' }
  }
}
# what every write into the folder checks it is still in: another repair that finished first replaced it
$topId = $script:TopId = [Damocles.Entries]::IdOf($top)
$server = Join-Path $top 'server'
$runDir = Join-Path $server "run-$runKey"

Send-DamoclesLine '{"kind":"step","step":"stop"}'
if (-not (Stop-DamoclesProcesses)) { Send-DamoclesFailReleased 'stillRunning' @{ pids = ($script:StopLeft -join ' ') } }

Send-DamoclesLine '{"kind":"step","step":"private"}'
# a handle another account opened on the top or server with a right to change their permissions outlives every change below, so
# until the move nothing says the folder is private (heldOpen)
$heldOpen = @()
foreach ($path in @($top, $server)) {
  if (-not (Test-DamoclesPresent $path)) { continue }
  try {
    if ([Damocles.Entries]::HoldsPermissions($path, $trusted)) { $heldOpen += $path }
  } catch {
    Write-DamoclesLog "[repair] reading the permissions of $path failed: $($_.Exception.GetBaseException().Message)"
    $heldOpen += $path
  }
}
# read after that look, since a run beside this one notes it before it takes the right away
$noted = @(Get-DamoclesNoted $top 'held')
$heldOpen = @($heldOpen) + @($noted | Where-Object { $heldOpen -notcontains $_ } | Select-Object -Unique)
if ($heldOpen.Count -gt 0) { Send-DamoclesLine '{"kind":"heldOpen"}' }
# the marker is in the server folder before the top is closed, so an interrupted repair leaves every host refusing the folder
# (D14); the top is closed whether or not it could be written, since what another account put there never decides that (D7)
$others = @(Get-DamoclesOtherHosts $server $runDir)
Exit-DamoclesIfRepaired $top $topId
$first = Open-DamoclesOwnFolder $server
if ($null -ne $first) {
  try { if (-not (Set-DamoclesRepairMarker $server $others)) { Write-DamoclesLog '[repair] writing repair-pending failed; it is settled below' } } finally { $first.Dispose() }
}
# before the top loses what shows it; without a server folder of this user's, in a folder of its own beside it
$heldNoted = $true
$new = @($heldOpen | Where-Object { $noted -notcontains $_ })
if ($new.Count -gt 0) {
  $folder = $server
  if ($null -eq $first) { $folder = Join-Path $top ".server-$([Guid]::NewGuid().ToString('N'))" }
  $heldNoted = Add-DamoclesNotes $top $folder 'held' $new
}
# others keep reading the top, so every host still refuses it, but none adds or renames an entry of it any more
try {
  $held = [Damocles.Entries]::Open($top, [Damocles.Entries]::READ_CONTROL -bor [Damocles.Entries]::WRITE_DAC)
  try { [Damocles.Entries]::DenyOthersWrite($held, $user, $trusted) } finally { $held.Dispose() }
} catch {
  Write-DamoclesLog "[repair] taking other accounts' write off $top failed: $($_.Exception.GetBaseException().Message)"
}
Exit-DamoclesIfRepaired $top $topId
# held until the top is closed, the marker written for the last time and the quarantine's name taken in it, so server cannot leave the
# folder before
$serverHeld = Set-DamoclesServer $top $others
if ($null -eq $serverHeld -or -not ($heldNoted -or (Add-DamoclesNotes $top $server 'held' $new))) {
  Write-DamoclesLog "[repair] $server could not be made private with the marker and the notes in it"
  Send-DamoclesFailReleased 'notMadePrivate' @{ folder = $data; reason = ''; cause = 'script' }
}
Write-DamoclesLog "[repair] making $top private"
# another account with a grant inside reaches it past the top (bypass traverse checking), so each such entry is closed too
$left = @()
# the entries another account could change before this pass, by which a worktree is judged, as on POSIX
$script:Changed = New-Object 'Collections.Generic.List[string]'
# a handle left open on the top reaches every worktree after the move too
if ($heldOpen -contains $top) { $script:Changed.Add($top) }
$notes = New-Object Damocles.Notes($top, $server, 'changed')
try {
  $left = @([Damocles.Entries]::CloseBelow($top, $user, $trusted, $script:Changed, { param($path) $notes.Add($path) }))
} catch {
  $left = @("${top}: $($_.Exception.GetBaseException().Message)")
  # unknown how far it got, so every worktree counts as one another account could change
  $script:Changed.Add($top)
} finally {
  $notes.Dispose()
}
foreach ($line in $left) { Write-DamoclesLog "[repair] left as it is: $line" }
$reason = ''
try {
  [Damocles.Entries]::Close($top, $topId, $user, $trusted)
} catch {
  $reason = $_.Exception.GetBaseException().Message
  Write-DamoclesLog "[repair] closing $top failed: $reason"
}
Exit-DamoclesIfRepaired $top $topId
$marked = Set-DamoclesRepairMarker $server $others
if (-not $marked) { Send-DamoclesFailReleased 'notMadePrivate' @{ folder = $data; reason = ''; cause = 'script' } }
if ($reason -ne '') { Send-DamoclesFailReleased 'notMadePrivate' @{ folder = $data; reason = (Get-DamoclesShownReason $reason) } }
if (-not (Test-DamoclesFolderPrivate $top $true)) { Send-DamoclesFailReleased 'notMadePrivate' @{ folder = $data; reason = ''; cause = 'stillOpen' } }

Send-DamoclesLine '{"kind":"step","step":"quarantine"}'
$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)
$quarantine = Get-DamoclesFreeQuarantine (Join-Path (Split-Path -Parent $top) ".damocles-quarantine-$stamp") $server
$serverHeld.Dispose()
Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'quarantine'; path = $quarantine })
# another machine runs Damocles from the folder: it stays in use there, private and marked
if ($others.Count -gt 0) { Send-DamoclesFailReleased 'otherMachines' @{ hosts = ($others -join ' ') } }
if (-not (Reset-DamoclesRunFolder $server $runDir)) {
  Write-DamoclesLog "[repair] $runDir could not be made anew"
  Send-DamoclesFailReleased 'quarantineFailed' @{ folder = $data; quarantine = $quarantine; reason = ''; cause = 'script' }
}
# no daemon of this machine starts while the folder moves
$daemonLock = Join-Path $runDir 'daemon.lock'
if (-not (Enter-DamoclesDaemonLock $daemonLock)) { Send-DamoclesFailReleased 'daemonRunning' }
$script:DaemonLock = $daemonLock
[Damocles.Entries]::Beat = { Update-DamoclesDaemonLock $script:DaemonLock }
if (-not (Stop-DamoclesProcesses)) { Send-DamoclesFailReleased 'stillRunning' @{ pids = ($script:StopLeft -join ' ') } }
Update-DamoclesDaemonLock $daemonLock
$others = @(Get-DamoclesOtherHosts $server $runDir)
if ($others.Count -gt 0) {
  $held = Open-DamoclesOwnFolder $server
  if ($null -ne $held) { try { [void](Set-DamoclesRepairMarker $server $others) } finally { $held.Dispose() } }
  Send-DamoclesFailReleased 'otherMachines' @{ hosts = ($others -join ' ') }
}
# the default <install> moves with the folder; a configured or previous <folder>\<user> keeps its folder and loses its versions
if (-not (Enter-DamoclesInstallLocks $server)) { Send-DamoclesFailReleased 'installInProgress' }
$defaultLock = Join-Path $server 'install.lock'
if (-not (Enter-DamoclesLockNow $defaultLock)) { Send-DamoclesFailReleased 'installInProgress' }
$script:Locks += $defaultLock
# a connect after another repair installs into those folders too, and its versions are the fresh folder's
Exit-DamoclesIfRepaired $top $topId
foreach ($install in $script:Installs) {
  Update-DamoclesDaemonLock $daemonLock
  $reason = Move-DamoclesVersionsAside $install
  if ($reason -ne '') { Send-DamoclesFailReleased 'quarantineFailed' @{ folder = $data; quarantine = $quarantine; reason = (Get-DamoclesShownReason $reason) } }
}
if ($null -ne $found) {
  Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'evidence'; evidence = [ordered]@{ entry = $found.entry; access = $found.access; whoKind = $found.whoKind; whoName = $found.whoName; acl = 0 } })
}
Send-DamoclesLeftSecrets $top
# locked before the move and until each is reconnected, so a stage cut off anywhere in between loses none to a prune
try { Lock-DamoclesWorktrees $top $quarantine } catch { Write-DamoclesLog "[repair] looking for git worktrees failed: $($_.Exception.GetBaseException().Message)" }
Update-DamoclesDaemonLock $daemonLock

try {
  Move-DamoclesTop $top $quarantine $topId
} catch {
  $reason = $_.Exception.GetBaseException().Message
  Write-DamoclesLog "[repair] moving $top to $quarantine failed: $reason"
  Complete-DamoclesWorktrees $top $quarantine $false
  Send-DamoclesFailReleased 'quarantineFailed' @{ folder = $data; quarantine = $quarantine; reason = (Get-DamoclesShownReason $reason) }
}
Send-DamoclesLine '{"kind":"moved"}'
Write-DamoclesLog "[repair] moved $top to $quarantine"
$script:DaemonLock = ''
Remove-DamoclesMovedInstalls $top
# the canonical path again, so a junction the user made at ~\.damocles still reaches it
try {
  if (-not [Damocles.Entries]::MakeFolder($top, $user)) { Write-DamoclesLog "[repair] $top is there again already; stage 1 refuses it unless it is private" }
} catch {
  Write-DamoclesLog "[repair] making $top again failed: $($_.Exception.GetBaseException().Message); the next connect makes it"
}
Complete-DamoclesWorktrees $top $quarantine $true
$failedInstall = ''
foreach ($install in $script:Installs) {
  if (-not (Remove-DamoclesVersions $install)) { $failedInstall = $install }
}
Exit-DamoclesRepairLocks
if ($failedInstall -ne '') { Send-DamoclesFail 'deleteFailed' @{ quarantine = $quarantine; installFolder = $failedInstall } }
Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'quarantined'; path = $quarantine })
