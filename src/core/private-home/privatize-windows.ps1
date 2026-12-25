# Make private's stage on a Windows target, run as stage 0 runs stage 1, for a ~\.damocles other accounts could only read
# (docs/invariants.md "Make private repairs"). Only Send-DamoclesLine writes to stdout ($DamoclesOut). Everything above "BEGIN
# MAIN" only defines; the tests dot-source that part and call the functions.
# BEGIN PARAMETERS
$D_SECRETS = ''
# END PARAMETERS

# privatize.ts MAX_NAMED_PER_ENTRY
$MAX_NAMED_PER_ENTRY = 60
$MOVE_RETRY_S = 30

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

# Permissions read and set through each entry's own handle, never by path: icacls and .NET's SetAccessControl pass a folder's
# change on to a file inside that has a second name elsewhere. repair-windows.ps1 has the same source.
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

# Whether another account may read a file at or below $path: an allow entry, explicit or inherited, granting a read right to
# an account outside the trusted ones. A link or junction counts, since what it reaches is not made private. The folders above
# $path are not considered. Nothing is stopped for this repair, so a file gone since it was listed is no longer read by anyone.
function Test-DamoclesReadableByOthers([string]$path) {
  $trusted = Get-DamoclesTrustedSids
  foreach ($entry in (Get-DamoclesTree $path)) {
    try {
      if (Test-DamoclesLink $entry) { return $true }
      if (Test-Path -LiteralPath $entry -PathType Container) { continue }
      $acl = New-Object Security.AccessControl.FileSecurity($entry, [Security.AccessControl.AccessControlSections]::Access)
    } catch {
      if (-not (Test-DamoclesPresent $entry)) { continue }
      Write-DamoclesLog "[privatize] reading the permissions of $($entry.Replace('\\?\', '')) failed: $($_.Exception.GetBaseException().Message)"
      return $true
    }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      $sid = $rule.IdentityReference.Value
      if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $trusted -notcontains $sid -and $sid -notmatch $APP_CONTAINER_SID -and ([int]$rule.FileSystemRights -band $READ_RIGHTS) -ne 0 -and -not (Test-DamoclesNobody $sid $entry)) { return $true }
    }
  }
  return $false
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

# The secret-holding entries of $D_SECRETS (`<kind>:<relative path>`, ;-separated) another account may read, as
# @{ secret; entry; path } with entry relative to ~\.damocles and '/'-separated, judged before any change; pi's sign-in file
# stands for the names starting with its own too.
function Find-DamoclesExposed([string]$data) {
  foreach ($pair in ($D_SECRETS -split ';')) {
    if ($pair -eq '') { continue }
    $kind, $relative = $pair -split ':', 2
    $entry = Join-Path $data ($relative -replace '/', '\')
    if ($kind -eq 'piAuth') {
      if (@(Get-DamoclesAuthFiles $entry | Where-Object { Test-DamoclesReadableByOthers $_ }).Count -gt 0) { @{ secret = 'piAuth'; entry = $relative; path = $entry } }
      continue
    }
    foreach ($path in @(Get-DamoclesSecretPaths $kind $entry)) {
      # a folder of secrets that cannot be listed may hold any
      $unlisted = $path -eq $entry -and @('browserProfile', 'configFile') -notcontains $kind -and [IO.Directory]::Exists($path)
      if ($unlisted -or (Test-DamoclesReadableByOthers $path)) { @{ secret = $SECRET_OF[$kind]; entry = $path.Substring($data.Length + 1).Replace('\', '/'); path = $path } }
    }
  }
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

# Writes the new file $name with $text into the server folder of ~\.damocles $top, made when missing, for every later run; $false when it
# cannot. The folder is held as itself meanwhile, and the file gets its name by a rename, which follows no link there.
function Set-DamoclesServerFile([string]$top, [string]$user, [string]$name, [string]$text) {
  $server = Join-Path $top 'server'
  $new = Join-Path $server ".damocles-$([Guid]::NewGuid().ToString('N'))"
  try {
    [void][Damocles.Entries]::MakeFolder($server, $user)
    $held = [Damocles.Entries]::Open($server, 0x1)
    try {
      if ($held.Link -or -not $held.Folder) { throw "$server is a link or no folder" }
      try {
        $file = [IO.File]::Open($new, [IO.FileMode]::CreateNew)
        try {
          $bytes = [Text.Encoding]::UTF8.GetBytes($text)
          $file.Write($bytes, 0, $bytes.Length)
        } finally {
          $file.Dispose()
        }
        Invoke-DamoclesRetried { [IO.File]::Move($new, (Join-Path $server $name)) }
      } finally {
        [IO.File]::Delete($new)
      }
    } finally {
      $held.Dispose()
    }
    return $true
  } catch {
    Write-DamoclesLog "[privatize] writing $name into $server failed: $($_.Exception.GetBaseException().Message)"
    return $false
  }
}

# Whether the write repair's marker is in ~\.damocles $top, written when missing, by which every later look finds that it needs that repair.
function Set-DamoclesPending([string]$top, [string]$user) {
  return [IO.File]::Exists((Join-Path $top 'server\repair-pending')) -or (Set-DamoclesServerFile $top $user 'repair-pending' '')
}

# A reason shown in a refusal: control characters as spaces, a path in it without the long form's prefix, at most 200 characters.
function Get-DamoclesShownReason([string]$reason) {
  $reason = ($reason -replace '[\x00-\x1f]', ' ').Replace('\\?\', '')
  return $reason.Substring(0, [Math]::Min(200, $reason.Length))
}

# BEGIN MAIN
$ErrorActionPreference = 'Stop'
$data = Join-Path $env:USERPROFILE '.damocles'
if (-not [IO.Directory]::Exists($data)) {
  Send-DamoclesLine '{"kind":"privated"}'
  exit 0
}
try {
  $found = Get-DamoclesExposure $data
  if ($null -eq $found -or $found.exposure -ne 'write') {
    $top = Get-DamoclesFinalPath $data
    Add-DamoclesType $ENTRIES_SOURCE
    [Damocles.Entries]::Nobody = { param($sid, $path) Test-DamoclesNobody $sid $path }
    $user = Get-DamoclesUserSid
    $trusted = Get-DamoclesTrustedSids
    # before anything is deleted or closed, by the closing pass's own rules: closing such an entry would hide it from every later look
    $changeable = [Damocles.Entries]::FirstChangeable($top, $trusted)
    if ($null -ne $changeable) { $found = Get-DamoclesEvidence $data $top 'write' $changeable[0] 'change' $changeable[1] }
  }
} catch {
  Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = (Get-DamoclesShownReason $_.Exception.GetBaseException().Message) }
}
if ($null -ne $found -and $found.exposure -eq 'write') { Send-DamoclesFail 'needsFullRepair' $found }
if ($null -ne $found) { Write-DamoclesLog "[privatize] $($found.entry) could be read by $($found.whoKind) $($found.whoName)" }
$exposed = @(Find-DamoclesExposed $data)
# what earlier runs could not delete goes first, which nothing shows exposed any more; read after that look, since a run beside this one
# lists its own before it closes them
$server = Join-Path $top 'server'
$lists = @()
if ([IO.Directory]::Exists($server)) { $lists = @([IO.Directory]::GetFiles($server, 'repair-kept-*')) }
$kept = @(foreach ($list in $lists) { Invoke-DamoclesRetried { [IO.File]::ReadAllLines($list) } })
$items = @($kept | ForEach-Object {
    $secret, $entry = $_ -split "`t", 2
    @{ secret = $secret; entry = $entry; path = (Join-Path $data ($entry -replace '/', '\')) }
  }) + $exposed
# they go before the ACL changes: a failure below still names them, and a later run would find them private
$seen = @{}
$stays = @()
foreach ($item in $items) {
  if ($seen.ContainsKey($item.path)) { continue }
  $seen[$item.path] = $true
  if ($item.secret -eq 'configTokens') {
    Write-DamoclesLog "[privatize] $($item.path), which stays, could be read by other accounts"
    Send-DamoclesSecret 'exposed' $item.secret $item.entry
    continue
  }
  if (-not (Test-DamoclesSecretPath $data $item.path)) {
    Write-DamoclesLog "[privatize] not deleting $($item.path), which is no secret entry"
    continue
  }
  Write-DamoclesLog "[privatize] deleting $($item.path), which other accounts could read"
  $providers = @()
  $paths = @($item.path)
  # an earlier run listed the sign-in file only while it could hold a credential, whatever it holds now
  $none = $item.secret -eq 'piAuth' -and $kept -notcontains "$($item.secret)`t$($item.entry)" -and (Test-DamoclesNoCredentials $item.path)
  if ($item.secret -eq 'piAuth') {
    if ([IO.File]::Exists($item.path) -and -not (Test-DamoclesLink $item.path)) { $providers = Get-DamoclesAuthProviders $item.path }
    $paths = @(Get-DamoclesAuthFiles $item.path)
  }
  # an earlier run named the entry of a folder of secrets for what stood there, a link, a file or a folder it could not list; in one that
  # can be listed by now each secret is judged on its own (Find-DamoclesExposed)
  $kind = @('sshKeys', 'mcpOAuth', 'browserProfiles') | Where-Object { ";$D_SECRETS;".Contains(";${_}:$($item.entry);") }
  if ($null -ne $kind) { $paths = @(Get-DamoclesSecretPaths $kind $item.path | Where-Object { $_ -eq $item.path }) }
  $state = 'exposed'
  foreach ($path in $paths) {
    if (-not (Test-DamoclesSecretPath $data $path) -or -not (Remove-DamoclesSecret $path)) { $state = 'kept' }
  }
  # nothing to revoke, and one that stays is closed with the rest
  if ($none) { continue }
  if ($state -eq 'kept') { $stays += "$($item.secret)`t$($item.entry)" }
  # the public half is no secret, so the key alone decides
  if ($item.secret -eq 'sshKey') { foreach ($path in $paths) { if (Test-DamoclesSecretPath $data "$path.pub") { [void](Remove-DamoclesSecret "$path.pub") } } }
  if ($providers.Count -eq 0) { Send-DamoclesSecret $state $item.secret $item.entry }
  foreach ($provider in $providers) {
    $secret = 'apiKey'
    if ($provider.type -eq 'oauth') { $secret = 'signIn' }
    Send-DamoclesSecret $state $secret $item.entry $provider.provider
  }
}
if (($stays -join "`n") -ne ($kept -join "`n")) {
  if ($stays.Count -gt 0 -and -not (Set-DamoclesServerFile $top $user "repair-kept-$([Guid]::NewGuid().ToString('N'))" (($stays -join "`n") + "`n"))) {
    Write-DamoclesLog '[privatize] so nothing is closed, and the next run finds what stays exposed again'
    Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = ''; cause = 'script' }
  }
  foreach ($list in $lists) { Invoke-DamoclesRetried { [IO.File]::Delete($list) } }
}
Write-DamoclesLog "[privatize] making $data private"
$reason = ''
$private = $false
$changed = New-Object 'Collections.Generic.List[string]'
$notes = New-Object Damocles.Notes($top, $server, 'changed')
# For an entry another account could change only since FirstChangeable looked: once it is closed, only the write repair's marker and a note
# tell a later look of it.
$closing = {
  param($path)
  if ($path.StartsWith("$top\.damocles-quarantine-", [StringComparison]::OrdinalIgnoreCase)) { return }
  if (-not (Set-DamoclesPending $top $user)) { throw 'the marker is not there' }
  $notes.Add($path)
}
try {
  # another account with a grant inside reaches it past the top (bypass traverse checking), so each such entry is closed too
  foreach ($line in @([Damocles.Entries]::CloseBelow($top, $user, $trusted, $changed, $closing))) { Write-DamoclesLog "[privatize] left as it is: $line" }
  [Damocles.Entries]::Close($top, [Damocles.Entries]::IdOf($top), $user, $trusted)
  $open = [Damocles.Entries]::FirstOpen($top, $trusted, $true)
  if ($null -ne $open) { Write-DamoclesLog "[privatize] $open still grants another account access" }
  $private = $null -eq $open -and (Test-DamoclesFolderPrivate $data $true)
} catch {
  $reason = $_.Exception.GetBaseException().Message
  Write-DamoclesLog "[privatize] making $data private failed: $reason"
} finally {
  $notes.Dispose()
}
# FirstChangeable leaves out the same: a link, a quarantine and an entry that is gone; a file with a second name stays open, so only here is
# it marked
foreach ($path in $changed) {
  $isLink = $true
  try { $isLink = Test-DamoclesLink (Get-DamoclesLongPath $path) } catch { $isLink = $true }
  if ($isLink -or $path.StartsWith("$top\.damocles-quarantine-", [StringComparison]::OrdinalIgnoreCase)) { continue }
  Write-DamoclesLog "[privatize] another account could change $path"
  [void](Set-DamoclesPending $top $user)
  Send-DamoclesFail 'needsFullRepair' (Get-DamoclesEvidence $data $top 'write' $path 'change' '?')
}
if ($reason -ne '') { Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = (Get-DamoclesShownReason $reason) } }
if (-not $private) { Send-DamoclesFail 'notMadePrivate' @{ folder = $data; reason = ''; cause = 'stillOpen' } }
if ($stays.Count -gt 0) { Send-DamoclesFail 'notDeleted' }
Send-DamoclesLine '{"kind":"privated"}'
