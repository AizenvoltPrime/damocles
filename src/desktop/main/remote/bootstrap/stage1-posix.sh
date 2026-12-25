# shellcheck shell=sh
# Stage 1 on a POSIX target: the prerequisite probe, the install and the bridge. Stage 0 evals it from stdin; stdout is the
# app's channel, so every tool writes to stderr and only say() writes to stdout, until the bridge takes stdout over.
# Everything above "BEGIN MAIN" only defines; the tests source that part and call the functions.
# BEGIN PARAMETERS
D_AUTOMATIC='1'
D_INSTALL_FOLDER=''
D_PREVIOUS_KIND='none'
D_PREVIOUS_FOLDER=''
D_WSL_CACHE=''
D_CONTAINER_CACHE=''
D_DATA_FOLDER=''
D_LINUX_X64=''
D_LINUX_ARM64=''
D_ALPINE_X64=''
D_ALPINE_ARM64=''
D_DARWIN_X64=''
D_DARWIN_ARM64=''
# END PARAMETERS

NEEDED_GLIBC='2.28'
NEEDED_KERNEL='4.18'
NEEDED_MACOS='13.5'
NEEDED_MB=300
SUGGESTED_WATCHES=524288
LOCK_STALE_OTHER_HOST_MIN=30
STAGING_STALE_MIN=1440
# an exec test older than this belongs to a stage that died before deleting it
EXEC_TEST_STALE_MIN=1
# a pid file the daemon touched within this long names a live version (it touches it every 24 hours)
LIVE_PID_FILE_MIN=1500
LOCK_WAIT_S=600
# stage1-windows.ps1 MOVE_RETRY_S
MOVE_RETRY_S=30
UPLOAD_CHUNK=1048576
tilde='~'

say() {
  printf '@@DAMOCLES %s\n' "$1"
}

# A JSON string body: each control character as DEL, which the app shows as U+FFFD, so a name altered here is never taken for
# another entry's; backslash and quote escaped.
json_str() {
  printf '%s' "$1" | tr '\000-\037' '\177' | sed 's/\\/\\\\/g; s/"/\\"/g'
}

fail() {
  say "{\"kind\":\"fail\",\"code\":\"$1\",\"params\":{${2:-}}}"
  exit 1
}

notice() {
  say "{\"kind\":\"notice\",\"code\":\"$1\",\"params\":{${2:-}}}"
}

step() {
  say "{\"kind\":\"step\",\"step\":\"$1\"}"
}

# 0 when version $1 >= version $2, compared numerically field by field.
version_at_least() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    n = split(a, x, "."); m = split(b, y, ".");
    for (i = 1; i <= (n > m ? n : m); i++) { p = x[i] + 0; q = y[i] + 0; if (p > q) exit 0; if (p < q) exit 1 }
    exit 0 }'
}

free_mb() {
  df -Pk "$1" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }'
}

file_size() {
  # shellcheck disable=SC2012
  ls -ln "$1" 2>/dev/null | awk '{ print $5 }'
}

check_space() {
  mb=$(free_mb "$1")
  if [ -n "$mb" ] && [ "$mb" -lt "$NEEDED_MB" ]; then
    fail lowSpace "\"folder\":\"$(json_str "$1")\",\"freeMb\":$mb,\"neededMb\":$NEEDED_MB"
  fi
}

expand_home() {
  case "$1" in
    "$tilde") printf '%s' "$HOME" ;;
    "$tilde"/*) printf '%s/%s' "$HOME" "${1#"$tilde"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# $1 as an absolute path with every symbolic link resolved; empty when it is no folder.
canonical() {
  (cd -P "$1" 2>/dev/null && pwd -P)
}

# Sets arch to the machine's CPU as a package names it; fails for any other.
set_arch() {
  case "$2" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail unsupportedOs "\"os\":\"$(json_str "$1")\",\"arch\":\"$(json_str "$2")\"" ;;
  esac
}

# NixOS ($1 is its marker file) runs the package's Node and node-pty only through nix-ld, which sets NIX_LD.
check_nixos() {
  if [ -e "$1" ] && [ -z "${NIX_LD:-}" ]; then
    fail nixLdMissing
  fi
}

# glibc when getconf names it, musl when ldd says so or, without either, when the musl loader is in $1; else glibc. A glibc
# host may carry the musl loader too (Debian's musl package).
detect_libc() {
  if [ -n "$(getconf GNU_LIBC_VERSION 2>/dev/null)" ]; then
    printf glibc
  elif ldd --version 2>&1 | grep -qi musl; then
    printf musl
  else
    for loader in "$1"/ld-musl-*.so.1; do
      if [ -e "$loader" ]; then
        printf musl
        return 0
      fi
    done
    printf glibc
  fi
}

# glibc from getconf, else from ldd's first line; fails below NEEDED_GLIBC.
check_glibc() {
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{ print $2 }')
  if [ -z "$glibc" ]; then
    glibc=$(ldd --version 2>&1 | awk 'NR == 1 { print $NF }')
  fi
  if ! version_at_least "$glibc" "$NEEDED_GLIBC"; then
    fail glibcTooOld "\"found\":\"$(json_str "$glibc")\",\"needed\":\"$NEEDED_GLIBC\""
  fi
}

# The first libstdc++.so.6 among $@ must export GLIBCXX_3.4.25.
check_glibcxx() {
  for candidate in "$@"; do
    if [ -e "$candidate" ]; then
      if grep -q 'GLIBCXX_3\.4\.25' "$candidate"; then return 0; fi
      fail glibcxxMissing
    fi
  done
  fail glibcxxMissing
}

# Whether the kernel release $1 is WSL 1's, 4.4.0-<build>-Microsoft: it runs Linux programs on the Windows kernel.
is_wsl1() {
  case "$1" in *-Microsoft) return 0 ;; *) return 1 ;; esac
}

check_kernel() {
  # WSL 1's release names no Linux kernel
  if is_wsl1 "$1"; then return 0; fi
  kernel=$(printf '%s' "$1" | sed 's/[^0-9.].*//')
  if ! version_at_least "$kernel" "$NEEDED_KERNEL"; then
    fail kernelTooOld "\"found\":\"$(json_str "$kernel")\",\"needed\":\"$NEEDED_KERNEL\""
  fi
}

check_macos() {
  if ! version_at_least "$1" "$NEEDED_MACOS"; then
    fail macosTooOld "\"found\":\"$(json_str "$1")\",\"needed\":\"$NEEDED_MACOS\""
  fi
}

# logind's KillUserProcesses from the files $@, the last assignment winning, as logind reads its drop-ins.
logind_kill_user_processes() {
  cat "$@" 2>/dev/null | sed -n 's/^[[:space:]]*KillUserProcesses[[:space:]]*=[[:space:]]*\([A-Za-z0-9]*\).*/\1/p' | tail -n 1
}

# $1 user, $2 KillUserProcesses, $3 logind's linger folder: agents stop at logout when logind kills and the user has no linger.
check_linger() {
  case "$2" in
    true | yes | 1 | on)
      if [ ! -e "$3/$1" ]; then
        notice noLinger "\"user\":\"$(json_str "$1")\""
      fi
      ;;
  esac
}

check_inotify() {
  if [ -n "$1" ] && [ "$1" -lt "$SUGGESTED_WATCHES" ]; then
    notice lowInotify "\"limit\":$1,\"suggested\":$SUGGESTED_WATCHES"
  fi
}

# <install>: <folder>/<user> for a configured folder, else ~/.damocles/server.
install_dir() {
  if [ -n "$1" ]; then
    printf '%s/%s' "$(expand_home "$1")" "$2"
  else
    printf '%s/.damocles/server' "$HOME"
  fi
}

# Whether a user other than this one and root may change folder $1: group or other write, another owner, or on macOS an
# allow entry granting a write right, or an owner, mode or entries that cannot be read. It needs no find, as folder_private.
others_may_write() {
  if [ "$(uname -s)" = Darwin ]; then om_stat=$(stat -f '%u %Lp' "$1" 2>/dev/null); else om_stat=$(stat -c '%u %a' "$1" 2>/dev/null); fi
  case "${om_stat%% *}" in '') return 0 ;; 0 | "$(id -u)") ;; *) return 0 ;; esac
  [ "$((0${om_stat#* } & 022))" -eq 0 ] || return 0
  [ "$(uname -s)" = Darwin ] || return 1
  # shellcheck disable=SC2012 # ls -le is the only reader of a macOS ACL
  om_entries=$(ls -ldeT "$1" 2>/dev/null) || return 0
  printf '%s\n' "$om_entries" | darwin_acl_findings "$(id -un)" | grep -q '^W'
}

# Creates folder $1, whose parent exists, readable only by this user, without the ACL entries it inherits from the parent. On
# Linux mkdir -m masks them, so a missing or failing setfacl leaves it private; macOS mode bits mask none, so chmod -N must
# succeed. 1 when it cannot be made; 2 when it is not empty right after, so an account the parent let in had written there first.
make_private_dir() {
  mkdir -m 700 "$1" >&2 || return 1
  if [ "$(uname -s)" = Darwin ]; then
    chmod -N "$1" >&2 || return 1
  elif command -v setfacl >/dev/null 2>&1; then
    setfacl -b "$1" >&2 || :
  fi
  [ -z "$(ls -A "$1" 2>/dev/null)" ] || return 2
}

# Whether folder $1, its links followed, is this user's alone: owned by the user, no group or other bit, and on macOS no allow
# entry; one whose owner, mode or entries cannot be read is not. It needs no find, which some containers lack.
folder_private() {
  private_path=$(canonical "$1")
  [ -n "$private_path" ] || return 1
  if [ "$(uname -s)" = Darwin ]; then
    private_stat=$(stat -f '%u %Lp' "$private_path" 2>/dev/null)
  else
    private_stat=$(stat -c '%u %a' "$private_path" 2>/dev/null)
  fi
  [ "${private_stat%% *}" = "$(id -u)" ] && [ "$((0${private_stat#* } & 077))" -eq 0 ] || return 1
  [ "$(uname -s)" = Darwin ] || return 0
  # shellcheck disable=SC2012 # ls -le is the only reader of a macOS ACL
  private_entries=$(ls -led "$private_path" 2>/dev/null) || return 1
  ! printf '%s\n' "$private_entries" | grep -Eq '^ *[0-9]+: .* allow '
}

# Whether a tool here shows that an entry has an ACL: macOS' ls, getfacl, or GNU ls by a + after the mode, which BusyBox' lacks.
acl_shown() {
  [ "$(uname -s)" = Darwin ] || command -v getfacl >/dev/null 2>&1 || ls -ldn --time-style=+ / >/dev/null 2>&1
}

# The user's primary gid when that group is the user's alone: named like the user, no member but the user, and no other
# account's primary group; empty otherwise. A network source in nsswitch.conf may hold members no listing shows, so it makes the
# group shared, sss only when the local files lack the user or the group, or a domain has a group of that gid, which the files'
# own one hides from a plain lookup: Red Hat names sss without any domain. So does a machine where no tool shows an ACL, since the
# group bits of an entry may be the mask of one that lets another account in.
private_gid() {
  acl_shown || return 0
  if grep -Eq '^[[:space:]]*(group|passwd):(.*[[:space:]])?(ldap|winbind|nis[a-z]*|compat|vas4|lsass|pbis|centrifydc)([[:space:]]|$)' /etc/nsswitch.conf 2>/dev/null; then return 0; fi
  pg_gid=$(id -g)
  pg_user=$(id -un)
  if grep -Eq '^[[:space:]]*(group|passwd):(.*[[:space:]])?sss([[:space:]]|$)' /etc/nsswitch.conf 2>/dev/null; then
    awk -F: -v u="$pg_user" '$1 == u { found = 1 } END { exit !found }' /etc/passwd 2>/dev/null || return 0
    awk -F: -v g="$pg_gid" '$3 == g { found = 1 } END { exit !found }' /etc/group 2>/dev/null || return 0
    getent group "$pg_gid" 2>/dev/null | awk -F: -v u="$pg_user" '{ found = 1; if ($4 != "" && $4 != u) shared = 1 } END { exit !(found && !shared) }' || return 0
    # sssd may also serve the files' own group again
    if grep -Eq '^[[:space:]]*group:(.*[[:space:]])?sss([[:space:]]|$)' /etc/nsswitch.conf 2>/dev/null \
      && getent -s sss group "$pg_gid" 2>/dev/null | awk -F: -v u="$pg_user" '$1 != u || ($4 != "" && $4 != u) { shared = 1 } END { exit !shared }'; then return 0; fi
  fi
  pg_groups=$(getent group 2>/dev/null) || pg_groups=$(cat /etc/group 2>/dev/null)
  pg_users=$(getent passwd 2>/dev/null) || pg_users=$(cat /etc/passwd 2>/dev/null)
  printf '%s\n' "$pg_groups" | awk -F: -v g="$pg_gid" -v u="$pg_user" '$3 == g { found = 1; if ($1 != u || ($4 != "" && $4 != u)) shared = 1 } END { exit !(found && !shared) }' || return 0
  printf '%s\n' "$pg_users" | awk -F: -v g="$pg_gid" -v u="$pg_user" '$4 == g && $1 != u { shared = 1 } END { exit shared }' || return 0
  printf '%s' "$pg_gid"
}

# getfacl -p output on stdin as findings, one per entry: `<W|R>\t<user|group|everyone>\t<acl 0|1>\t<name>\t<path>` for a named
# entry, the owning group or other granting access through the mask, W when it grants write and another account before the
# private group; `N\t\t0\t\t<path>` when none does, whatever the mask. $1 is this user, skipped; $2 the user's private group,
# whose write is no other account's ('' when shared). Default entries grant nothing yet.
linux_acl_findings() {
  # the names go in through ENVIRON, which awk reads as is: -v would expand their backslashes
  ACL_USER=$1 ACL_GROUP=$2 LC_ALL=C awk '
    BEGIN { me = ENVIRON["ACL_USER"]; private_group = ENVIRON["ACL_GROUP"] }
    # getfacl writes a backslash as two, and a space or control character as its octal code; a line break reads as DEL, since it
    # would end the finding, whose rest could read as another one
    function unescape(s,   out, at, code, char) {
      out = ""
      while ((at = index(s, "\\")) > 0) {
        out = out substr(s, 1, at - 1)
        code = substr(s, at + 1, 3)
        if (code ~ /^\\/) {
          out = out "\\"
          s = substr(s, at + 2)
        } else if (code ~ /^[0-7][0-7][0-7]$/) {
          char = substr(code, 1, 1) * 64 + substr(code, 2, 1) * 8 + substr(code, 3, 1)
          out = out sprintf("%c", char == 10 ? 127 : char)
          s = substr(s, at + 4)
        } else {
          out = out "\\"
          s = substr(s, at + 1)
        }
      }
      return out s
    }
    function masked(perms, i, out) {
      out = ""
      for (i = 1; i <= 3; i++) out = out ((substr(perms, i, 1) != "-" && (mask == "" || substr(mask, i, 1) != "-")) ? substr(perms, i, 1) : "-")
      return out
    }
    function finish(   i, kind, name, acl, perms, write, mine, line, best, bestMine) {
      if (path == "") return
      best = ""
      for (i = 1; i <= n; i++) {
        split(entries[i], part, ":")
        kind = part[1]; name = unescape(part[2]); perms = substr(part[3], 1, 3); acl = 1
        if (kind == "user" && (name == "" || name == me)) continue
        if (kind == "other") { kind = "everyone"; acl = 0 } else { perms = masked(perms) }
        if (kind == "group" && name == "") { name = group; acl = 0 }
        if (perms == "---") continue
        mine = (kind == "group" && name == private_group)
        write = ((perms ~ /w/) && !mine)
        line = (write ? "W" : "R") "\t" kind "\t" acl "\t" (kind == "everyone" ? "" : name) "\t" path
        if (write) { best = line; break }
        if (best == "" || (bestMine && !mine)) { best = line; bestMine = mine }
      }
      print (best != "" ? best : "N\t\t0\t\t" path)
      path = ""
    }
    /^# file: / { finish(); path = unescape(substr($0, 9)); n = 0; mask = ""; group = ""; next }
    /^# group: / { group = unescape(substr($0, 10)); next }
    /^#/ || /^default:/ || /^$/ { next }
    { split($1, tag, ":"); if (tag[1] == "mask") mask = tag[3]; else entries[++n] = $1 }
    END { finish() }'
}

# macOS ls -leT output on stdin, without -n, which would print each entry's subject as a UUID, as linux_acl_findings prints
# them: the allow entries that grant a right, a write right making W. $1 is this user's name, skipped; group:everyone is every
# account. A name may hold spaces, so the path starts after the time and year -T prints, and the subject ends at the verdict.
darwin_acl_findings() {
  ACL_USER=$1 LC_ALL=C awk '
    BEGIN { me = ENVIRON["ACL_USER"] }
    function finish() { if (path != "" && best != "") print best; best = "" }
    /^[-bcdlps][-r][-w]/ {
      finish()
      path = ""
      if (match($0, / [0-9][0-9]:[0-9][0-9]:[0-9][0-9] [0-9][0-9]* /)) path = substr($0, RSTART + RLENGTH)
      next
    }
    /^ *[0-9]+: / {
      if (path == "" || (best ~ /^W/)) next
      ace = $0
      sub(/^ *[0-9]+: /, "", ace)
      if (!match(ace, / (inherited )?(allow|deny) /)) next
      who = substr(ace, 1, RSTART - 1)
      if (substr(ace, RSTART, RLENGTH) !~ / allow $/) next
      rights = substr(ace, RSTART + RLENGTH)
      sub(/ .*/, "", rights)
      kind = substr(who, 1, index(who, ":") - 1)
      name = substr(who, index(who, ":") + 1)
      # the entry of an account that is gone names it by its UUID alone
      if (kind == "") kind = "user"
      if (kind == "user" && name == me) next
      if (kind == "group" && name == "everyone") { kind = "everyone"; name = "" }
      if (rights ~ /(^|,)(write|append|add_file|add_subdirectory|delete|delete_child|writeattr|writeextattr|writesecurity|chown)(,|$)/) best = "W\t" kind "\t1\t" name "\t" path
      else if (best == "" && rights ~ /(^|,)(read|list|search|execute)(,|$)/) best = "R\t" kind "\t1\t" name "\t" path
    }
    END { finish() }'
}

# Entry $2's owner (u), group (g) or owner's uid (n), its link not followed; empty when it cannot be read.
entry_owner() {
  if [ "$(uname -s)" = Darwin ]; then
    case "$1" in u) stat -f '%Su' "$2" ;; g) stat -f '%Sg' "$2" ;; *) stat -f '%u' "$2" ;; esac
  else
    case "$1" in u) stat -c '%U' "$2" ;; g) stat -c '%G' "$2" ;; *) stat -c '%u' "$2" ;; esac
  fi 2>/dev/null
}

# Sets exposure (read, write, or empty for none) and its evidence (ev_entry, ev_access read or change, ev_who_kind user, group or
# everyone, ev_who_name, ev_acl) for ~/.damocles $1, and ssh_keys, the count of Damocles' SSH private keys in it. 1 when it could
# not finish: an exposure other than write then says nothing. The rules of both classes: docs/invariants.md "`~/.damocles` is the
# user's alone".
classify_damocles_home() {
  cl_top=$(canonical "$1")
  cl_tab=$(printf '\t')
  # the top as a find -path pattern
  cl_glob=$(printf '%s' "$cl_top" | sed 's/[][*?\\]/\\&/g')
  cl_gid=$(private_gid)
  # a private group is named like the user
  cl_group=''
  if [ -n "$cl_gid" ]; then cl_group=$(id -un); fi
  if [ "$(uname -s)" = Darwin ]; then
    cl_masked=0
    cl_option=-f
    cl_format="%Sp$cl_tab%u$cl_tab%g$cl_tab%Su$cl_tab%Sg$cl_tab%N"
  else
    cl_masked=1
    cl_option=-c
    cl_format="%A$cl_tab%u$cl_tab%g$cl_tab%U$cl_tab%G$cl_tab%n"
  fi
  # the ACL findings after an A, what each link reaches after a T, then each folder this user cannot list after a U, all before the
  # entries they belong to
  cl_found=$({
    if [ "$(uname -s)" = Darwin ]; then
      # shellcheck disable=SC2012 # ls -le is the only reader of a macOS ACL
      find "$cl_top" -xdev -path "$cl_glob/.damocles-quarantine-*" -prune -o -exec ls -ldeT {} + 2>/dev/null | darwin_acl_findings "$(id -un)"
    elif command -v getfacl >/dev/null 2>&1; then
      getfacl -R -s -P -p "$cl_top" 2>/dev/null | linux_acl_findings "$(id -un)" "$cl_group"
    elif [ -n "$cl_gid" ]; then
      # GNU ls marks an entry with an ACL by a + after its mode, without naming who the ACL lets in
      find "$cl_top" -xdev -path "$cl_glob/.damocles-quarantine-*" -prune -o -group "$cl_gid" \( -perm -010 -o -perm -020 -o -perm -040 \) -exec ls -ldn --time-style=+ {} + 2>/dev/null | LC_ALL=C awk 'substr($1, 11, 1) == "+" { print "+\t\t\t\t" substr($0, index($0, "/")) }'
    fi | LC_ALL=C sed "s/^/A$cl_tab/"
    for cl_link in "$cl_top/server" "$cl_top/server"/run-*; do
      if [ -L "$cl_link" ]; then
        # macOS stat -L shows a link that reaches nothing as the link itself
        cl_target=$([ -e "$cl_link" ] && stat -L "$cl_option" "$cl_format" "$cl_link" 2>/dev/null) || cl_target="?$cl_tab$cl_tab$cl_tab$cl_tab$cl_tab$cl_link"
        printf 'T\t%s\n' "$cl_target"
      fi
    done
    find "$cl_top" -xdev -path "$cl_glob/.damocles-quarantine-*" -prune -o -type d -exec sh -c 'for cl_dir; do if [ ! -r "$cl_dir" ] || [ ! -x "$cl_dir" ]; then printf "%s\n" "$cl_dir"; fi; done' sh {} + 2>/dev/null | LC_ALL=C sed "s/^/U$cl_tab/"
    find "$cl_top" -xdev -path "$cl_glob/.damocles-quarantine-*" -prune -o -exec stat "$cl_option" "$cl_format" {} + 2>/dev/null
  } | CL_GROUP=$cl_group CL_SERVER="$cl_top/server" LC_ALL=C awk -v me="$(id -u)" -v pgid="$cl_gid" -v masked="$cl_masked" '
    BEGIN { FS = "\t"; pname = ENVIRON["CL_GROUP"]; server = ENVIRON["CL_SERVER"] }
    function emit(exposure, access, kind, isAcl, name) { print exposure "\t" access "\t" kind "\t" isAcl "\t" name "\t" path; done = 1; exit }
    function note(kind, isAcl, name) { if (read == "") read = "read\tread\t" kind "\t" isAcl "\t" name "\t" path }
    # what a link at the server folder or a run folder reaches: nothing, an entry of another account, or one open to one
    function linked(   t, tg, to) {
      if (!(path in target)) emit("write", "change", "everyone", 0, "")
      split(target[path], t, "\t")
      if (t[1] == "?") emit("write", "change", "everyone", 0, "")
      if (t[2] != me) emit("write", "change", "user", 0, t[4])
      tg = substr(t[1], 5, 3); to = substr(t[1], 8, 3)
      if (to ~ /w/) emit("write", "change", "everyone", 0, "")
      if (tg ~ /w/ && t[3] != pgid) emit("write", "change", "group", 0, t[5])
      if (to ~ /[rxt]/) emit("write", "read", "everyone", 0, "")
      if (tg ~ /[rxs]/ && t[3] != pgid) emit("write", "read", "group", 0, t[5])
    }
    # the first stat record, the folder itself, comes after every A, T and U: a later one is a piece of a name with a line break
    !listed && $1 == "A" {
      p = $0
      for (i = 1; i <= 5; i++) sub(/^[^\t]*\t/, "", p)
      if (!(p in acl)) acl[p] = $2 "\t" $3 "\t" $4 "\t" $5
      next
    }
    !listed && $1 == "T" {
      p = $0
      for (i = 1; i <= 6; i++) sub(/^[^\t]*\t/, "", p)
      target[p] = $2 "\t" $3 "\t" $4 "\t" $5 "\t" $6
      next
    }
    !listed && $1 == "U" { unlisted[substr($0, 3)] = 1; next }
    # a name holding a line break splits its record, and a piece that reads as a stat record can add a finding but hide none
    $1 !~ /^[-a-zA-Z?][-a-zA-Z][-a-zA-Z][-a-zA-Z][-a-zA-Z][-a-zA-Z][-a-zA-Z][-a-zA-Z][-a-zA-Z][-a-zA-Z]/ || $2 !~ /^[0-9][0-9]*$/ || $3 !~ /^[0-9][0-9]*$/ { next }
    {
      listed = 1
      perm = $1; uid = $2; gid = $3; uname = $4; gname = $5
      path = $0
      for (i = 1; i <= 5; i++) sub(/^[^\t]*\t/, "", path)
      # root may own any entry but the server folder, which stage 1 takes from no one but the user; a link there is judged below
      if (uid != me && (uid != 0 || (path == server && substr(perm, 1, 1) != "l"))) emit("write", "change", "user", 0, uname)
      parent = path
      sub(/\/[^\/]*$/, "", parent)
      run = substr(path, length(parent) + 2)
      runFolder = (path == server || (parent == server && substr(run, 1, 4) == "run-"))
      if (substr(perm, 1, 1) == "l") {
        if (runFolder) linked()
        next
      }
      g = substr(perm, 5, 3); o = substr(perm, 8, 3)
      has = (path in acl)
      unnamed = 0
      split("", a, "\t")
      if (has) split(acl[path], a, "\t")
      # an ACL ls showed without its entries: its mask, the group bits, is all that is known of who it lets in
      if (a[1] == "+") { unnamed = 1; a[1] = (g ~ /w/) ? "W" : (g ~ /[rxs]/) ? "R" : "N"; a[2] = "group"; a[3] = 1; a[4] = gname }
      grant = (has && a[1] != "N")
      foreign = (grant && (unnamed || !(a[2] == "group" && pname != "" && a[4] == pname)))
      # on Linux the group bits of an entry with an ACL are its mask, which grants no one by itself
      bits = (!has || !masked)
      if (o ~ /w/) emit("write", "change", "everyone", 0, "")
      if (a[1] == "W") emit("write", "change", a[2], a[3], a[4])
      if (bits && g ~ /w/ && gid != pgid) emit("write", "change", "group", 0, gname)
      # what lies in a folder this user cannot list may be open to any account that may enter it
      if (path in unlisted) {
        if (o ~ /[xt]/) emit("write", "change", "everyone", 0, "")
        if (foreign) emit("write", "change", a[2], a[3], a[4])
        if (bits && g ~ /[xs]/ && gid != pgid) emit("write", "change", "group", 0, gname)
      }
      others = (o ~ /[rwxst]/)
      if (substr(perm, 1, 1) == "d" && runFolder && (others || foreign || (bits && g ~ /[rwxs]/ && gid != pgid))) {
        if (others) emit("write", "read", "everyone", 0, "")
        if (foreign) emit("write", "read", a[2], a[3], a[4])
        emit("write", "read", "group", 0, gname)
      }
      if (o ~ /[rxt]/) note("everyone", 0, "")
      if (grant) note(a[2], a[3], a[4])
      if (bits && g ~ /[rwxs]/) note("group", 0, gname)
    }
    END { if (!done && read != "") print read; if (listed) print "end" }')
  # without that last line the listing did not finish or listed nothing, and what it found proves nothing
  cl_nl='
'
  case "$cl_nl$cl_found" in
    *"${cl_nl}end") cl_ended=1; cl_found=${cl_found%end}; cl_found=${cl_found%"$cl_nl"} ;;
    *) cl_ended=0; cl_found='' ;;
  esac
  # exposure, access, kind, acl and name are tab-free; the entry is the rest
  exposure=${cl_found%%"$cl_tab"*}; cl_found=${cl_found#*"$cl_tab"}
  ev_access=${cl_found%%"$cl_tab"*}; cl_found=${cl_found#*"$cl_tab"}
  ev_who_kind=${cl_found%%"$cl_tab"*}; cl_found=${cl_found#*"$cl_tab"}
  ev_acl=${cl_found%%"$cl_tab"*}; cl_found=${cl_found#*"$cl_tab"}
  ev_who_name=${cl_found%%"$cl_tab"*}
  ev_entry=${cl_found#*"$cl_tab"}
  # shown as the user knows the folder, not its canonical path
  case "$ev_entry" in "$cl_top"*) ev_entry="$1${ev_entry#"$cl_top"}" ;; esac
  # a link's target open to the private group or through an ACL, and a plain file at server, show in none of the modes above
  for cl_link in "$cl_top/server" "$cl_top/server"/run-*; do
    [ "$exposure" != write ] || break
    if [ ! -L "$cl_link" ] && { [ "$cl_link" != "$cl_top/server" ] || [ ! -e "$cl_link" ] || [ -d "$cl_link" ]; }; then continue; fi
    if folder_private "$cl_link"; then continue; fi
    cl_reached=$(canonical "$cl_link")
    exposure='write'; ev_entry="$1${cl_link#"$cl_top"}"; ev_access='read'; ev_who_kind='group'; ev_acl=0
    ev_who_name=$(entry_owner g "${cl_reached:-"$cl_link"}")
  done
  if [ -e "$cl_top/server/repair-pending" ] || [ -L "$cl_top/server/repair-pending" ]; then exposure='write'; fi
  if [ -n "$exposure" ] && [ -z "$ev_access" ]; then
    ev_entry="$1/server/repair-pending"; ev_access='change'; ev_who_kind='user'; ev_acl=0
    ev_who_name=$(entry_owner u "$cl_top/server/repair-pending")
  fi
  ssh_keys=0
  for cl_key in "$cl_top"/ssh/id_ed25519*; do
    case "$cl_key" in *.pub) ;; *) if [ -f "$cl_key" ]; then ssh_keys=$((ssh_keys + 1)); fi ;; esac
  done
  [ "$cl_ended" = 1 ] || [ "$exposure" = write ]
}

# Refuses ~/.damocles $1 with its class and evidence. With no entry found, the folder is the evidence: its owner when another
# account owns it, else its group, whose bits an ACL's mask may be, since the user is never named as its reader.
refuse_not_private() {
  rn_top=$(canonical "$1")
  if [ -z "$rn_top" ]; then fail noexec "\"folder\":\"$(json_str "$1")\",\"reason\":\"homeNotWritable\""; fi
  classify_damocles_home "$1"
  if [ -z "$exposure" ]; then
    exposure='read'; ev_entry=$1; ev_acl=0
    if [ "$(entry_owner n "$rn_top")" != "$(id -u)" ]; then
      ev_access='change'; ev_who_kind='user'; ev_who_name=$(entry_owner u "$rn_top")
    else
      ev_access='read'; ev_who_kind='group'; ev_who_name=$(entry_owner g "$rn_top")
    fi
  fi
  fail folderNotPrivate "\"folder\":\"$(json_str "$1")\",\"exposure\":\"$exposure\",\"entry\":\"$(json_str "$ev_entry")\",\"access\":\"$ev_access\",\"whoKind\":\"$ev_who_kind\",\"whoName\":\"$(json_str "$ev_who_name")\",\"acl\":$ev_acl,\"sshKeys\":$ssh_keys"
}

# The host names a repair's marker $1 lists, one a line, other than this machine's, space-separated; a line that is no host name
# is left out.
repair_hosts() {
  grep -E '^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$' "$1" 2>/dev/null | grep -Fvx -- "$(uname -n)" | head -n 8 | tr '\n' ' ' | sed 's/ $//'
}

# Makes a missing private folder $1 under ~/.damocles $2. Another connect of this user's may make or fill it meanwhile, so the
# caller's folder_private judges one that is there, and one filled is refused only as write: another account's entry is that
# class, and what others may only read in it, as that connect's own files, lies behind a closed folder.
make_data_dir() {
  make_private_dir "$1"
  case $? in
    1) if [ ! -d "$1" ]; then fail noexec "\"folder\":\"$(json_str "$1")\",\"reason\":\"homeNotWritable\""; fi ;;
    2)
      classify_damocles_home "$2"
      if [ "$exposure" = write ]; then refuse_not_private "$2"; fi
      ;;
  esac
}

# ~/.damocles holds tokens, chats and settings, so every connect makes it private when missing and refuses it while another
# account may reach it or a repair of it is pending; then the same for ~/.damocles/server, where the run folders live.
prepare_data_folder() {
  data="$HOME/.damocles"
  if [ ! -e "$data" ] && [ ! -L "$data" ]; then make_data_dir "$data" "$data"; fi
  folder_private "$data" || refuse_not_private "$data"
  if [ -e "$data/server/repair-pending" ] || [ -L "$data/server/repair-pending" ]; then
    fail repairPending "\"folder\":\"$(json_str "$data")\",\"hosts\":\"$(repair_hosts "$data/server/repair-pending")\""
  fi
  if [ ! -e "$data/server" ] && [ ! -L "$data/server" ]; then make_data_dir "$data/server" "$data"; fi
  folder_private "$data/server" || refuse_not_private "$data"
}

# Makes ~/.damocles and its server folder private (prepare_data_folder); for a configured folder $2, creates it when missing
# with the user's umask, since it may be shared, and <install> $1 in it private, and refuses an existing <install> others may
# change. Then runs a two-line script from <install>: a noexec mount or an execution policy fails here.
prepare_install() {
  prepare_data_folder
  if [ -n "$2" ]; then
    if [ ! -d "$1" ]; then
      mkdir -p "$2" >&2 || fail noexec "\"folder\":\"$(json_str "$1")\",\"reason\":\"notWritable\""
      make_private_dir "$1"
      case $? in
        1) fail noexec "\"folder\":\"$(json_str "$1")\",\"reason\":\"notWritable\"" ;;
        2) fail installFolderUnsafe "\"folder\":\"$(json_str "$1")\"" ;;
      esac
    elif others_may_write "$1"; then
      fail installFolderUnsafe "\"folder\":\"$(json_str "$1")\""
    fi
  fi
  exec_test=$(mktemp "$1/.exec-test-XXXXXXXX" 2>/dev/null) || fail noexec "\"folder\":\"$(json_str "$1")\",\"reason\":\"notWritable\""
  printf '#!/bin/sh\nexit 0\n' > "$exec_test"
  chmod 700 "$exec_test"
  if ! "$exec_test" >/dev/null 2>&1 </dev/null; then
    rm -f "$exec_test"
    fail noexec "\"folder\":\"$(json_str "$1")\""
  fi
  rm -f "$exec_test"
  check_space "$1"
}

# install.lock is a mkdir lock whose owner file names `<host> <pid>`: stale when that pid is gone on this host, or after
# LOCK_STALE_OTHER_HOST_MIN minutes when another host (a home shared over NFS) took it.
lock_is_stale() {
  owner=$(cat "$lock/owner" 2>/dev/null)
  owner_host=${owner% *}
  owner_pid=${owner##* }
  if [ -n "$owner" ] && [ "$owner_host" = "$(uname -n)" ]; then
    ! kill -0 "$owner_pid" 2>/dev/null
  else
    [ -n "$(find "$lock" -maxdepth 0 -mmin +"$LOCK_STALE_OTHER_HOST_MIN" 2>/dev/null)" ]
  fi
}

# A stale lock is removed only under the takeover lock, so two stages that both judged it stale never remove a lock the other
# has just taken; a takeover lock older than a minute belongs to a stage that died holding it. 1 when the lock is still there.
remove_stale_lock() {
  if [ -n "$(find "$takeover" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
    rmdir "$takeover" 2>/dev/null
  fi
  if mkdir "$takeover" 2>/dev/null; then
    if lock_is_stale; then
      rm -rf "$lock"
    fi
    rmdir "$takeover"
    [ ! -e "$lock" ]
    return
  fi
  return 1
}

# Takes $lock at once, taking over a stale one; 1 while a live stage holds it.
try_lock() {
  if ! mkdir "$lock" 2>/dev/null; then
    if ! lock_is_stale || ! remove_stale_lock || ! mkdir "$lock" 2>/dev/null; then return 1; fi
  fi
  printf '%s %s\n' "$(uname -n)" "$$" > "$lock/owner"
}

take_lock() {
  waited=0
  until try_lock; do
    waited=$((waited + 1))
    if [ "$waited" -gt "$LOCK_WAIT_S" ]; then
      fail unknown '"reason":"installLocked"'
    fi
    sleep 1
  done
}

release_lock() {
  rm -rf "$lock"
}

remove_old_staging() {
  find "$1" -maxdepth 1 -type d -name '.staging-*' -mmin +"$STAGING_STALE_MIN" -exec rm -rf {} \; 2>/dev/null
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    openssl dgst -sha256 "$1" | awk '{ print $NF }'
  fi
}

report_progress() {
  have=$(file_size "$1")
  if [ -n "$have" ]; then
    say "{\"progress\":$(awk -v a="$have" -v b="$package_size" 'BEGIN { printf "%.3f", (a > b ? b : a) / b }')}"
  fi
}

# Progress is the staged file's size against the package's, the same for curl and wget. The URL - (an unpublished
# build) fails at once, so the upload follows.
download() {
  [ "$package_url" != - ] || return 1
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$1" "$package_url" >&2 </dev/null &
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$1" "$package_url" >&2 </dev/null &
  else
    return 1
  fi
  fetcher=$!
  while kill -0 "$fetcher" 2>/dev/null; do
    report_progress "$1"
    sleep 1
  done
  wait "$fetcher"
}

# WSL: once the app answers that its cache holds the package, copies it from the cache's Linux path. wslpath's answer is
# taken only as one absolute line; the copy is checked by its hash as a download is.
copy_from_cache() {
  say '{"kind":"cache"}'
  IFS= read -r answer || return 1
  [ "$answer" = ready ] || return 1
  cache=$(wslpath -u "$D_WSL_CACHE" 2>/dev/null) || cache=''
  case "$cache" in
    /*) ;;
    *)
      say '{"kind":"copyFailed","reason":"wslpath"}'
      return 1
      ;;
  esac
  if [ "$(printf '%s' "$cache" | wc -l)" -ne 0 ]; then
    say '{"kind":"copyFailed","reason":"wslpath"}'
    return 1
  fi
  if ! cp "$cache/$package_file" "$1" >&2; then
    say '{"kind":"copyFailed","reason":"copy"}'
    return 1
  fi
}

# A container: the stage makes a private folder, the app copies the package into it with the engine's cp, and the stage takes
# it from there; the copy is checked by its hash as a download is.
copy_from_container() {
  if ! mkdir -m 700 "$D_CONTAINER_CACHE" >&2; then
    say '{"kind":"copyFailed","reason":"cacheFolder"}'
    return 1
  fi
  say '{"kind":"cache"}'
  IFS= read -r answer || answer=''
  if [ "$answer" = ready ] && cp "$D_CONTAINER_CACHE/$package_file" "$1" >&2; then
    rm -rf "$D_CONTAINER_CACHE"
    return 0
  fi
  [ "$answer" = ready ] && say '{"kind":"copyFailed","reason":"copy"}'
  rm -rf "$D_CONTAINER_CACHE"
  return 1
}

# A devcontainer keeps Damocles' data in its data volume, so the install, sessions and settings outlive a rebuild: a home with
# no ~/.damocles gets a link to the volume's folder; a home that cannot hold it fails with homeNotWritable.
link_data_folder() {
  if [ -n "$D_DATA_FOLDER" ] && [ ! -e "$HOME/.damocles" ] && [ ! -L "$HOME/.damocles" ]; then
    ln -s "$D_DATA_FOLDER" "$HOME/.damocles" || fail noexec "\"folder\":\"$(json_str "$HOME/.damocles")\",\"reason\":\"homeNotWritable\""
  fi
}

# The package into $1: copied from the app's cache on WSL or in a container, downloaded elsewhere.
fetch_package() {
  if [ -n "$D_WSL_CACHE" ]; then
    copy_from_cache "$1"
  elif [ -n "$D_CONTAINER_CACHE" ]; then
    copy_from_container "$1"
  else
    download "$1"
  fi
}

# Reads exactly $1 bytes of stdin into $2. Each dd makes one read of at most its block, so nothing past the upload is consumed.
read_exact() {
  left=$1
  part="$2.part"
  : > "$2"
  while [ "$left" -gt 0 ]; do
    chunk=$left
    if [ "$chunk" -gt "$UPLOAD_CHUNK" ]; then chunk=$UPLOAD_CHUNK; fi
    dd bs="$chunk" count=1 of="$part" 2>/dev/null
    got=$(wc -c < "$part" | tr -d ' ')
    if [ "$got" -eq 0 ]; then
      rm -f "$part"
      return 1
    fi
    cat "$part" >> "$2"
    left=$((left - got))
  done
  rm -f "$part"
}

# The app answers an upload request with `<length>\n<bytes>` from its artifact cache.
upload() {
  say '{"kind":"upload"}'
  IFS= read -r length || return 1
  if [ "$length" != "$package_size" ]; then
    return 1
  fi
  read_exact "$length" "$1"
}

# The version an installed version folder holds: a version-named <version>-<target> folder with the package's
# server-package.json; empty for anything else, which no stage or removal touches. remove-posix.sh has the same function.
version_of_dir() {
  [ -d "$1" ] && [ -f "$1/server-package.json" ] || return 0
  name=$(basename "$1")
  for target in linux-x64 linux-arm64 alpine-x64 alpine-arm64 darwin-x64 darwin-arm64; do
    case "$name" in
      *-"$target")
        version=${name%-"$target"}
        if printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]*)?$'; then printf '%s' "$version"; fi
        return 0
        ;;
    esac
  done
}

is_version_dir() {
  [ -n "$(version_of_dir "$1")" ]
}

# Whether version folder $1 holds a complete install: the launcher and the package's manifest.
installed() {
  [ -x "$1/bin/damocles-server" ] && [ -f "$1/server-package.json" ]
}

# Whether $1 exists and is a daemon's pid file or a terminal host's record <pid>.json, the only names token.ts reads.
# remove-posix.sh has the same function.
is_pid_file() {
  [ -e "$1" ] || return 1
  record_name=$(basename "$1")
  [ "$record_name" = daemon.pid ] && return 0
  case "${record_name%.json}" in [1-9]*) ;; *) return 1 ;; esac
  case "${record_name%.json}" in *[!0-9]*) return 1 ;; esac
}

# The versions recently touched pid files name, a daemon's or a terminal host's, on this machine or another sharing the home;
# with $1, only those another host wrote, since daemon_runs_from reads this machine's own.
live_versions() {
  for pid_file in "$HOME"/.damocles/server/run-*/daemon.pid "$HOME"/.damocles/server/run-*/terminal-hosts/*.json; do
    is_pid_file "$pid_file" || continue
    if [ -n "$1" ] && [ "$(sed -n 's/.*"hostname":"\([^"]*\)".*/\1/p' "$pid_file")" = "$(uname -n)" ]; then continue; fi
    if [ -n "$(find "$pid_file" -mmin -"$LIVE_PID_FILE_MIN" 2>/dev/null)" ]; then
      sed -n 's/.*"version":"\([0-9A-Za-z.+-]*\)".*/\1/p' "$pid_file"
    fi
  done
}

# Whether version $1 is among the lines of $2.
listed() {
  printf '%s\n' "$2" | grep -Fqx -- "$1"
}

# Keeps $2 (the current version), every version a live daemon's or terminal host's pid file names, every folder a live one of
# this machine runs from (a record a suspend kept from its touch looks stale), and the newest previous one.
prune() {
  keep_versions=$(live_versions '')
  newest_previous=''
  for dir in "$1"/*-*; do
    if ! is_version_dir "$dir" || [ "$dir" = "$2" ]; then continue; fi
    if [ -z "$newest_previous" ] || [ "$dir" -nt "$newest_previous" ]; then newest_previous=$dir; fi
  done
  for dir in "$1"/*-*; do
    if [ "$dir" = "$2" ] || [ "$dir" = "$newest_previous" ]; then continue; fi
    version=$(version_of_dir "$dir")
    if [ -n "$version" ] && ! listed "$version" "$keep_versions" && ! daemon_runs_from "$(canonical "$dir")"; then rm -rf "$dir"; fi
  done
}

# Whether a live daemon or terminal host on this machine runs from a program under the canonical folder $1.
daemon_runs_from() {
  [ -n "$1" ] || return 1
  for pid_file in "$HOME"/.damocles/server/run-*/daemon.pid "$HOME"/.damocles/server/run-*/terminal-hosts/*.json; do
    is_pid_file "$pid_file" || continue
    pid=$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$pid_file")
    if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then continue; fi
    if [ -e "/proc/$pid/exe" ]; then
      exe=$(readlink "/proc/$pid/exe" 2>/dev/null)
    else
      # macOS ps escapes what is no character in its locale
      exe=$(LC_ALL=en_US.UTF-8 ps -o comm= -p "$pid" 2>/dev/null)
    fi
    case "$exe" in /*) ;; *) continue ;; esac
    case "$(canonical "$(dirname "$exe")")/" in "$1"/*) return 0 ;; esac
  done
  return 1
}

# Removes Damocles' own entries from the previous <install> $1 under its install lock, never the folder itself, which may be
# shared; $2 is the current <install>. Reports settled once nothing of Damocles is left there; a daemon of this machine
# running from it, a live lock, or a version another machine's live pid file names defers that to a later connect.
clean_previous() {
  previous=$(canonical "$1")
  if [ -z "$previous" ] || [ "$previous" = "$(canonical "$2")" ]; then
    say '{"kind":"settled"}'
    return 0
  fi
  if daemon_runs_from "$previous"; then
    return 0
  fi
  lock="$1/install.lock"
  takeover="$1/install.lock.takeover"
  try_lock || return 0
  keep_versions=$(live_versions other)
  kept=''
  for entry in "$1"/*-*; do
    version=$(version_of_dir "$entry")
    [ -n "$version" ] || continue
    if listed "$version" "$keep_versions"; then
      kept=1
    else
      rm -rf "$entry"
    fi
  done
  for entry in "$1"/.staging-*; do
    if [ -e "$entry" ]; then rm -rf "$entry"; fi
  done
  find "$1" -maxdepth 1 -name '.exec-test-*' -mmin +"$EXEC_TEST_STALE_MIN" -exec rm -f {} \; 2>/dev/null
  release_lock
  if [ -n "$(find "$takeover" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rmdir "$takeover" 2>/dev/null; fi
  if [ -z "$kept" ]; then say '{"kind":"settled"}'; fi
}

# The package line $1, `<file> <sha256> <size> <server version> <url|->`, none of which holds a space.
read_package() {
  package_file=${1%% *}
  rest=${1#* }
  package_sha=${rest%% *}
  rest=${rest#* }
  package_size=${rest%% *}
  rest=${rest#* }
  server_version=${rest%% *}
  package_url=${rest#* }
}

# Renames the folder $1 to $2, which names nothing. WSL 1 refuses that while Windows holds a file below $1, of the self-test's ending
# processes or for a virus scanner, so there it is tried again for up to MOVE_RETRY_S.
move_folder() {
  mf_waited=0
  while ! mv "$1" "$2"; do
    if ! is_wsl1 "$(uname -r)" || [ "$mf_waited" -ge "$MOVE_RETRY_S" ]; then return 1; fi
    sleep 1
    mf_waited=$((mf_waited + 1))
  done
}

# Installs the package into $version_dir under the install lock: downloaded (copied from the app's cache on WSL, or into a
# container by the app's engine cp) or uploaded into a staging folder, its hash checked before it is unpacked, its self-test
# run, then renamed into place.
install_version() {
  take_lock
  # again under the lock: a removal may have written the marker since
  forget_removal
  if installed "$version_dir"; then
    release_lock
    return 0
  fi
  # Remove Damocles server's marker (remove-posix.sh mark_removed): only a connect the user started installs again
  if [ "$D_AUTOMATIC" = 1 ] && { [ -e "$install/removed" ] || [ -L "$install/removed" ]; }; then
    release_lock
    fail serverRemoved
  fi
  step installing
  remove_old_staging "$install"
  staging=$(mktemp -d "$install/.staging-XXXXXXXX") || {
    release_lock
    fail noexec "\"folder\":\"$(json_str "$install")\",\"reason\":\"notWritable\""
  }
  archive="$staging/$package_file"
  if ! fetch_package "$archive"; then
    rm -f "$archive"
    if ! upload "$archive"; then
      rm -rf "$staging"
      release_lock
      fail downloadAndUploadFailed
    fi
  fi
  if [ "$(sha256_of "$archive")" != "$package_sha" ]; then
    rm -rf "$staging"
    release_lock
    fail hashMismatch
  fi
  # <install>'s default ACL still reaches what tar extracts, harmless only while the package's modes grant no group write
  mkdir -m 700 "$staging/package"
  if ! tar -xzf "$archive" -C "$staging/package" >&2 </dev/null; then
    rm -rf "$staging"
    release_lock
    fail unknown '"reason":"unpackFailed"'
  fi
  rm -f "$archive"
  if ! "$staging/package/bin/damocles-server" self-test >&2 </dev/null; then
    rm -rf "$staging"
    release_lock
    fail selfTestFailed
  fi
  # an incomplete folder of this version, which a failed removal leaves, goes once nothing runs from it
  if [ -e "$version_dir" ] || [ -L "$version_dir" ]; then
    if daemon_runs_from "$(canonical "$version_dir")" || ! rm -rf "$version_dir" || [ -e "$version_dir" ]; then
      rm -rf "$staging"
      release_lock
      fail unknown '"reason":"versionFolderBusy"'
    fi
  fi
  if ! move_folder "$staging/package" "$version_dir" || ! installed "$version_dir"; then
    rm -rf "$staging"
    release_lock
    fail unknown '"reason":"moveFailed"'
  fi
  rm -rf "$staging"
  prune "$install" "$version_dir"
  release_lock
}

# A connect the user started deletes Remove Damocles server's marker in $install, so later automatic connects install again.
forget_removal() {
  if [ "$D_AUTOMATIC" != 1 ]; then rm -f "$install/removed" >&2; fi
}

# BEGIN MAIN
step checking

link_data_folder

kernel_name=$(uname -s)
machine=$(uname -m)
set_arch "$kernel_name" "$machine"
libc=''
case "$kernel_name" in
  Linux)
    check_nixos /etc/NIXOS
    libc=$(detect_libc /lib)
    if [ "$libc" = musl ]; then
      # Alpine builds libstdc++ without symbol versions; the musl Node needs it installed at all
      if [ ! -e /usr/lib/libstdc++.so.6 ]; then fail glibcxxMissing; fi
    elif [ ! -e /etc/NIXOS ]; then
      check_glibc
      check_glibcxx /usr/lib/x86_64-linux-gnu/libstdc++.so.6 /usr/lib/aarch64-linux-gnu/libstdc++.so.6 /usr/lib64/libstdc++.so.6 /usr/lib/libstdc++.so.6 /lib64/libstdc++.so.6 /lib/libstdc++.so.6
    fi
    check_kernel "$(uname -r)"
    ;;
  Darwin)
    check_macos "$(sw_vers -productVersion 2>/dev/null)"
    ;;
  *) fail unsupportedOs "\"os\":\"$(json_str "$kernel_name")\",\"arch\":\"$(json_str "$machine")\"" ;;
esac

user=$(id -un)
# an empty name would make <folder> itself the install folder
if [ -z "$user" ]; then fail unknown '"reason":"noUserName"'; fi
check_space "$HOME"

if [ "$kernel_name" = Linux ]; then
  kill_user=''
  if command -v busctl >/dev/null 2>&1; then
    kill_user=$(busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses 2>/dev/null | awk '{ print $2 }')
  fi
  if [ -z "$kill_user" ]; then
    kill_user=$(logind_kill_user_processes /etc/systemd/logind.conf /etc/systemd/logind.conf.d/*.conf)
  fi
  check_linger "$user" "$kill_user" /var/lib/systemd/linger
  check_inotify "$(cat /proc/sys/fs/inotify/max_user_watches 2>/dev/null)"
fi

case "$kernel_name-$libc" in
  Linux-glibc) target="linux-$arch" ;;
  Linux-musl) target="alpine-$arch" ;;
  *) target="darwin-$arch" ;;
esac
case "$target" in
  linux-x64) package=$D_LINUX_X64 ;;
  linux-arm64) package=$D_LINUX_ARM64 ;;
  alpine-x64) package=$D_ALPINE_X64 ;;
  alpine-arm64) package=$D_ALPINE_ARM64 ;;
  darwin-x64) package=$D_DARWIN_X64 ;;
  *) package=$D_DARWIN_ARM64 ;;
esac
if [ -z "$package" ]; then
  fail unknown "\"reason\":\"noPackage\",\"target\":\"$target\""
fi
read_package "$package"

install=$(install_dir "$D_INSTALL_FOLDER" "$user")
folder=''
if [ -n "$D_INSTALL_FOLDER" ]; then folder=$(expand_home "$D_INSTALL_FOLDER"); fi
# the folder checks run the system's own programs with plain output, since GNU ls, chmod and stat know no macOS ACL; the daemon
# keeps the user's PATH
(
  PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin
  export PATH
  unset TMPDIR CDPATH GREP_OPTIONS POSIXLY_CORRECT CLICOLOR CLICOLOR_FORCE COLORTERM QUOTING_STYLE
  prepare_install "$install" "$folder"
) || exit 1
say "{\"kind\":\"probe\",\"target\":\"$target\",\"install\":\"$(json_str "$install")\"}"

version_dir="$install/$server_version-$target"
lock="$install/install.lock"
takeover="$install/install.lock.takeover"

forget_removal
if ! installed "$version_dir"; then
  install_version
fi

case "$D_PREVIOUS_KIND" in
  default) clean_previous "$(install_dir '' "$user")" "$install" ;;
  folder) clean_previous "$(install_dir "$D_PREVIOUS_FOLDER" "$user")" "$install" ;;
esac

step starting
say '{"kind":"bridge"}'
exec "$version_dir/bin/damocles-server" attach
