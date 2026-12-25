# shellcheck shell=sh
# Make private and start fresh's stage on a POSIX target, run as stage 0 runs stage 1, for a ~/.damocles another account could
# change (docs/invariants.md "Make private and start fresh"). Stdout carries only say()'s status lines. Everything above "BEGIN
# MAIN" only defines; the tests source that part and call the functions.
# BEGIN PARAMETERS
D_SECRETS=''
D_INSTALL_FOLDER=''
D_PREVIOUS_FOLDER=''
D_UNSHARED_FOLDER=''
# END PARAMETERS

# lock-timing.ts SHUTDOWN_MAX_MS: a daemon's whole shutdown, which a TERM starts
REPAIR_STOP_WAIT_S=12
# lock-timing.ts KILL_GRACE_MS: how long a killed process takes to go
KILL_WAIT_S=2
# a pid file the daemon touched within this long names a live daemon or terminal host (it touches it every 24 hours)
LIVE_PID_FILE_MIN=1500
# how far another machine's clock may run ahead; a record dated later is forged
CLOCK_SKEW_S=300
# lock-timing.ts LOCK_STALE_MS: the daemon refreshes its lock's mtime every 5 s, and a lock older than this has no holder
DAEMON_LOCK_STALE_S=20
# lock-timing.ts TAKEOVER_STALE_MS: a takeover lock older than this was left by a start that died inside it
DAEMON_TAKEOVER_STALE_S=10
LOCK_STALE_OTHER_HOST_MIN=30
# repair-windows.ps1 MOVE_RETRY_S
MOVE_RETRY_S=30
# machine-id.ts RUN_FOLDER_LABEL, the HMAC message of the run folder key
RUN_FOLDER_LABEL='damocles-server-run-folder'
# a status line names at most this many pids, as remove-server.ts names terminal hosts
MAX_NAMED_PIDS=40
# a refusal names at most this many other machines, as stage 1 reads them from the marker
MAX_NAMED_HOSTS=8
# repair.ts MAX_NAMED_WORKTREES
MAX_NAMED_WORKTREES=32
# privatize.ts MAX_NAMED_PER_ENTRY
MAX_NAMED_PER_ENTRY=60
# below stage-lines.ts MAX_STATUS_LINE_CHARS with the marker, past which a status line is cut
MAX_STATUS_CHARS=16000
# a read of a file another account may have replaced by a pipe ends after this long
READ_WAIT_S=5
# a mount point is listed at most this many times for entries left to move: a second repair puts its own back only once
MAX_LISTINGS=5
# how the reason of each lock this repair sets on a git worktree starts, by which a later run knows its own
WORKTREE_LOCK='Damocles repair:'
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

expand_home() {
  case "$1" in
    "$tilde") printf '%s' "$HOME" ;;
    "$tilde"/*) printf '%s/%s' "$HOME" "${1#"$tilde"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# <install>: <folder>/<user> for a configured folder, else ~/.damocles/server.
install_dir() {
  if [ -n "$1" ]; then
    printf '%s/%s' "$(expand_home "$1")" "$2"
  else
    printf '%s/.damocles/server' "$HOME"
  fi
}

# $1 as an absolute path with every symbolic link resolved; empty when it is no folder.
canonical() {
  (cd -P "$1" 2>/dev/null && pwd -P)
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

# The account that owns what $1 leads to, or the link $1 itself when that is nothing, as macOS stat -L answers.
owner_behind() {
  if [ "$(uname -s)" = Darwin ]; then stat -L -f '%Su' "$1"; else stat -L -c '%U' "$1" || stat -c '%U' "$1"; fi 2>/dev/null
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

# Whether relative entry $1 may be deleted: one of D_SECRETS' entries but a configFile, which holds the user's settings, or a
# name directly in a folder of them (sshKeys, mcpOAuth, browserProfiles); never empty, ~/.damocles itself, a . or .. part, or a
# name holding a line break or tab, which would split the line naming it.
secret_entry_ok() {
  se_nl='
'
  se_cr=$(printf '\r')
  case "$1" in '' | /* | */ | *//* | . | .. | ./* | ../* | */. | */.. | */./* | */../*) return 1 ;; esac
  case "$1" in *"$ex_tab"* | *"$se_nl"* | *"$se_cr"*) return 1 ;; esac
  se_rest="$D_SECRETS;"
  while [ -n "$se_rest" ]; do
    se_pair=${se_rest%%;*}
    se_rest=${se_rest#*;}
    se_path=${se_pair#*:}
    if [ -z "$se_path" ] || [ "${se_pair%%:*}" = configFile ]; then continue; fi
    if [ "$1" = "$se_path" ]; then return 0; fi
    case "${se_pair%%:*}" in
      sshKeys | mcpOAuth | browserProfiles)
        case "$1" in "$se_path"/*) case "${1#"$se_path"/}" in */*) ;; *) return 0 ;; esac ;; esac
        ;;
    esac
  done
  return 1
}

# The OS's reason in a tool's last error line ("chmod: changing permissions of 'x': Operation not permitted"), bounded.
error_reason() {
  tail -n 1 "$1" 2>/dev/null | sed 's/.*: //' | tr -d '\000-\037' | cut -c 1-200
}

# The params folder, reason $1 and cause $2 (privatize.ts FolderCause, '' beside the OS's own text) of a failure.
folder_reason() {
  printf '"folder":"%s","reason":"%s"' "$(json_str "$data")" "$(json_str "$1")"
  if [ -n "$2" ]; then printf ',"cause":"%s"' "$2"; fi
}

# folder_reason of the OS's reason in the file $1, or of the cause $2 when the OS gave none.
os_reason() {
  or_reason=$(error_reason "$1")
  if [ -n "$or_reason" ]; then folder_reason "$or_reason" ''; else folder_reason '' "$2"; fi
}

# Fails notMadePrivate for a reason of the stage's own, which the log line $1 tells.
fail_not_private() {
  echo "[repair] $1" >&2
  fail_released notMadePrivate "$(folder_reason '' script)"
}

# The version an installed version folder holds: a version-named <version>-<target> folder with the package's
# server-package.json; empty for anything else, which no stage or removal touches. stage1-posix.sh and
# remove-posix.sh have the same function.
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

# Whether $1 exists and is a daemon's pid file or a terminal host's record <pid>.json, the only names token.ts reads.
# stage1-posix.sh and remove-posix.sh have the same function.
is_pid_file() {
  [ -e "$1" ] || return 1
  record_name=$(basename "$1")
  [ "$record_name" = daemon.pid ] && return 0
  case "${record_name%.json}" in [1-9]*) ;; *) return 1 ;; esac
  case "${record_name%.json}" in *[!0-9]*) return 1 ;; esac
}

# Seconds since $1 last changed; empty when it cannot be read. GNU and busybox stat take -c, BSD's -f.
seconds_since_change() {
  changed=$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null)
  if [ -n "$changed" ]; then printf '%s' $(($(date +%s) - changed)); fi
}

# Takes the daemon lock's takeover lock $1 as singleton.ts does, waiting while a start holds it; 1 when it stays held.
enter_daemon_takeover() {
  waited=0
  while ! mkdir "$1" 2>/dev/null; do
    age=$(seconds_since_change "$1")
    if [ -n "$age" ] && [ "$age" -gt "$DAEMON_TAKEOVER_STALE_S" ]; then
      rm -rf "$1"
    elif [ "$waited" -ge "$DAEMON_TAKEOVER_STALE_S" ]; then
      return 1
    else
      sleep 1
      waited=$((waited + 1))
    fi
  done
}

# Whether the daemon lock $1 has no holder: unchanged for DAEMON_LOCK_STALE_S, or its owner file names a process of this host
# that has ended (token.ts goneFromThisHost).
daemon_lock_free() {
  age=$(seconds_since_change "$1")
  if [ -n "$age" ] && [ "$age" -gt "$DAEMON_LOCK_STALE_S" ]; then return 0; fi
  owner=$(cat "$1.owner" 2>/dev/null)
  owner_pid=${owner##* }
  case "$owner_pid" in '' | *[!0-9]*) return 1 ;; esac
  [ "${owner% *}" = "$(uname -n)" ] && ! kill -0 "$owner_pid" 2>/dev/null
}

# Takes the daemon's mkdir lock $1 as singleton.ts does, under its takeover lock and with this stage as its owner, so no
# daemon starts while its run folder goes; 1 while a daemon holds it.
hold_daemon_lock() {
  enter_daemon_takeover "$1.takeover" || return 1
  if mkdir "$1" 2>/dev/null || { daemon_lock_free "$1" && rm -rf "$1" && mkdir "$1" 2>/dev/null; }; then
    printf '%s %s\n' "$(uname -n)" "$$" > "$1.owner"
    rmdir "$1.takeover"
    return 0
  fi
  rmdir "$1.takeover"
  return 1
}

# Releases the daemon's lock $1 while it is this stage's: a repair of the folder moves the lock with it, or sets it aside and
# takes its own at that path.
release_daemon_lock() {
  [ "$(cat "$1.owner" 2>/dev/null)" = "$(uname -n) $$" ] || return 0
  rm -f "$1.owner"
  rmdir "$1"
}

# The daemon's lock $1 this stage holds, touched as the daemon touches its own, so a starting daemon never takes it as stale.
refresh_daemon_lock() {
  touch -c "$1"
}

# install.lock as stage 1 takes it: a mkdir lock whose owner file names `<host> <pid>`, stale when that pid is gone on this
# host or after LOCK_STALE_OTHER_HOST_MIN minutes when another host took it, removed only under the takeover lock.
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


# The SHA-256 of stdin as lowercase hex; 1 when no tool here computes it.
sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{ print $1 }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 | awk '{ print $NF }'
  else
    return 1
  fi
}

# The bytes the lowercase hex $1 spells, each XORed with the byte $2, as printf %b escapes.
xor_escapes() {
  awk -v hex="$1" -v with="$2" 'BEGIN {
    digits = "0123456789abcdef"
    for (i = 1; i < length(hex); i += 2) {
      a = (index(digits, substr(hex, i, 1)) - 1) * 16 + index(digits, substr(hex, i + 1, 1)) - 1
      b = with; r = 0; p = 1
      for (bit = 0; bit < 8; bit++) { if ((a % 2) != (b % 2)) r += p; a = int(a / 2); b = int(b / 2); p *= 2 }
      printf "\\0%o", r
    }
  }'
}

# HMAC-SHA256 (RFC 2104) of the text $2 keyed by the text $1, as lowercase hex; 1 when no tool here hashes.
hmac_sha256() {
  hm_key=$(printf '%s' "$1" | od -An -v -tx1 | tr -d ' \n')
  if [ "${#hm_key}" -gt 128 ]; then hm_key=$(printf '%s' "$1" | sha256_hex) || return 1; fi
  while [ "${#hm_key}" -lt 128 ]; do hm_key="${hm_key}00"; done
  hm_inner=$({ printf '%b' "$(xor_escapes "$hm_key" 54)"; printf '%s' "$2"; } | sha256_hex) || return 1
  { printf '%b' "$(xor_escapes "$hm_key" 92)"; printf '%b' "$(xor_escapes "$hm_inner" 0)"; } | sha256_hex
}

# This machine's id as machine-id.ts reads it: on macOS the platform UUID, lowercased; on Linux the first machine-id file
# holding 32 hex digits, else hostname:<name>. Empty when macOS names none.
machine_id() {
  if [ "$(uname -s)" = Darwin ]; then
    /usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | sed -n 's/.*"IOPlatformUUID" *= *"\([0-9A-Fa-f-]\{36\}\)".*/\1/p' | head -n 1 | tr 'A-F' 'a-f'
    return 0
  fi
  for mi_file in /etc/machine-id /var/lib/dbus/machine-id; do
    mi_id=$(tr -d ' \t\r\n' < "$mi_file" 2>/dev/null)
    if printf '%s\n' "$mi_id" | grep -Eqx '[0-9a-f]{32}'; then
      printf '%s' "$mi_id"
      return 0
    fi
  done
  printf 'hostname:%s' "$(uname -n)"
}

# This machine's run folder key, machine-id.ts runKeyOf: 16 hex digits of the HMAC keyed by its id; empty when it cannot be
# computed here.
run_key() {
  rk_id=$(machine_id)
  [ -n "$rk_id" ] || return 0
  rk_key=$(hmac_sha256 "$rk_id" "$RUN_FOLDER_LABEL") || return 0
  printf '%s\n' "$rk_key" | grep -Eqx '[0-9a-f]{64}' || return 0
  printf '%s' "$rk_key" | cut -c 1-16
}

# Whether the process $1 is this user's and runs the Node of an installed server version, <version folder>/node/node: on Linux
# by its exe link, on macOS by ps, whose argv[0] may name the version folder through a link (<run>/active). A program that
# cannot be read proves nothing.
runs_damocles_node() {
  if [ -d /proc/self ]; then
    [ -n "$(find "/proc/$1" -maxdepth 0 -user "$(id -u)" 2>/dev/null)" ] || return 1
    rn_exe=$(readlink "/proc/$1/exe" 2>/dev/null) || return 1
  else
    [ "$(ps -o uid= -p "$1" 2>/dev/null | tr -d ' ')" = "$(id -u)" ] || return 1
    # macOS ps escapes what is no character in its locale
    rn_exe=$(LC_ALL=en_US.UTF-8 ps -o comm= -p "$1" 2>/dev/null)
  fi
  case "$rn_exe" in /*/node/node) ;; *) return 1 ;; esac
  rn_version=$(canonical "${rn_exe%/node/node}")
  [ -n "$rn_version" ] && [ -n "$(version_of_dir "$rn_version")" ]
}

# The pids of this user's processes runs_damocles_node proves, space-separated.
damocles_pids() {
  if [ -d /proc/self ]; then
    dp_all=$(find /proc -mindepth 1 -maxdepth 1 -name '[1-9]*' -user "$(id -u)" 2>/dev/null | sed 's|^/proc/||')
  else
    # each proof starts several programs, so proving every process could outlast DAEMON_LOCK_STALE_S while this stage holds the lock
    dp_all=$(ps -ax -o pid= -o uid= -o comm= 2>/dev/null | LC_ALL=C awk -v u="$(id -u)" '$2 == u && /\/node\/node$/ { print $1 }')
  fi
  dp_found=''
  for dp_pid in $dp_all; do
    case "$dp_pid" in *[!0-9]*) continue ;; esac
    if runs_damocles_node "$dp_pid"; then dp_found="${dp_found:+$dp_found }$dp_pid"; fi
  done
  printf '%s' "$dp_found"
}

# Of the pids $@, those that still run and are still proved, space-separated.
still_damocles() {
  sd_found=''
  for sd_pid in "$@"; do
    if kill -0 "$sd_pid" 2>/dev/null && runs_damocles_node "$sd_pid"; then sd_found="${sd_found:+$sd_found }$sd_pid"; fi
  done
  printf '%s' "$sd_found"
}

# Waits up to $1 seconds while any of the pids after it still runs a Damocles Node.
wait_stopped() {
  ws_left=$1
  shift
  while [ "$ws_left" -gt 0 ] && [ -n "$(still_damocles "$@")" ]; do
    sleep 1
    ws_left=$((ws_left - 1))
  done
}

# The first MAX_NAMED_PIDS of the space-separated pids $1.
named_pids() {
  printf '%s\n' "$1" | tr ' ' '\n' | grep . | head -n "$MAX_NAMED_PIDS" | tr '\n' ' ' | sed 's/ $//'
}

# Stops every Damocles process of this user, each proved first and never asked to stop itself (D6): TERM, a daemon's whole
# shutdown to end, then KILL for each one still proved and its grace. 1, with stop_left naming them, when some outlive it.
stop_damocles() {
  stop_left=''
  st_pids=$(damocles_pids)
  [ -n "$st_pids" ] || return 0
  say "{\"kind\":\"stopping\",\"pids\":\"$(named_pids "$st_pids")\"}"
  # shellcheck disable=SC2086 # one word per pid
  kill -TERM $st_pids 2>/dev/null
  # shellcheck disable=SC2086
  wait_stopped "$REPAIR_STOP_WAIT_S" $st_pids
  # shellcheck disable=SC2086
  st_left=$(still_damocles $st_pids)
  [ -n "$st_left" ] || return 0
  say "{\"kind\":\"killed\",\"pids\":\"$(named_pids "$st_left")\"}"
  # shellcheck disable=SC2086
  kill -KILL $st_left 2>/dev/null
  # shellcheck disable=SC2086
  wait_stopped "$KILL_WAIT_S" $st_left
  # shellcheck disable=SC2086
  stop_left=$(still_damocles $st_left)
  [ -z "$stop_left" ]
}

# The host names of other machines' live records, one a line: a daemon's pid file or a terminal host's record in a run folder
# but this machine's $1, touched within LIVE_PID_FILE_MIN minutes and at most CLOCK_SKEW_S ahead, and naming a host but this
# one; ? for a record that names no host, which still counts. None in D_UNSHARED_FOLDER, which main found only this machine
# mounts: a rebuilt container has a new host name, and its predecessor's records name one that is gone.
other_live_hosts() {
  if [ -n "$D_UNSHARED_FOLDER" ] && [ "$top" = "$(canonical "$D_UNSHARED_FOLDER")" ]; then return 0; fi
  for ol_file in "$top"/server/run-*/daemon.pid "$top"/server/run-*/terminal-hosts/*.json; do
    if ! is_pid_file "$ol_file" || [ ! -f "$ol_file" ] || [ -L "$ol_file" ]; then continue; fi
    case "$ol_file" in "$1"/*) continue ;; esac
    ol_age=$(seconds_since_change "$ol_file")
    if [ -z "$ol_age" ] || [ "$ol_age" -lt "-$CLOCK_SKEW_S" ] || [ "$ol_age" -gt $((LIVE_PID_FILE_MIN * 60)) ]; then continue; fi
    ol_host=$(read_plain "$ol_file" 65536 | sed -n 's/.*"hostname":"\([^"]*\)".*/\1/p' | head -n 1)
    if [ "$ol_host" = "$(uname -n)" ]; then continue; fi
    if printf '%s\n' "$ol_host" | grep -Eqx '[A-Za-z0-9][A-Za-z0-9._-]{0,252}'; then printf '%s\n' "$ol_host"; else printf '?\n'; fi
  done | sort -u | head -n "$MAX_NAMED_HOSTS"
}

# The device and inode of $1, links followed; empty when it cannot be read.
node_id() {
  if [ "$(uname -s)" = Darwin ]; then stat -L -f '%d:%i' "$1"; else stat -L -c '%d:%i' "$1"; fi 2>/dev/null
}

random_hex() {
  od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

# Whether the kernel release $1 is WSL 1's, 4.4.0-<build>-Microsoft: it runs Linux programs on the Windows kernel.
is_wsl1() {
  case "$1" in *-Microsoft) return 0 ;; *) return 1 ;; esac
}

# Renames $1 to $2, never into a folder there: mv -T, which macOS' mv lacks; its -h still enters a real folder, so callers rule
# one out first. BusyBox' mv -T refuses a link to a folder at $2, so callers remove one first. WSL 1 refuses to rename a folder while
# Windows holds a file below it, of an ending process or for a virus scanner, so there one is tried again for up to MOVE_RETRY_S.
move_entry() {
  me_waited=0
  while if [ "$(uname -s)" = Darwin ]; then ! mv -fh "$1" "$2"; else ! mv -fT "$1" "$2"; fi; do
    if ! is_wsl1 "$(uname -r)" || [ ! -d "$1" ] || [ -L "$1" ] || [ "$me_waited" -ge "$MOVE_RETRY_S" ]; then return 1; fi
    if [ -n "$daemon_lock" ]; then refresh_daemon_lock "$daemon_lock"; fi
    sleep 1
    me_waited=$((me_waited + 1))
  done
}

# Enters the top folder ~/.damocles had when the stage started ($top_id), for a subshell; 1 once another repair has moved it.
in_top() {
  cd -P "$top" 2>/dev/null && [ "$(node_id .)" = "$top_id" ]
}

# Enters the folder $1 of the current folder when it is this user's own, no link, and confirms from inside that it is the one
# judged, by its device and inode and its owner. For a subshell.
enter_own() {
  eo_at="$(pwd -P)/$1"
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  eo_id=$(node_id "$1")
  [ -n "$eo_id" ] && cd -P "$1" 2>/dev/null && [ "$(pwd -P)" = "$eo_at" ] && [ "$(node_id .)" = "$eo_id" ] && [ -n "$(find . -maxdepth 0 -user "$(id -u)" 2>/dev/null)" ]
}

# Closes the current folder to every other account: its mode, then its own ACL entries. macOS' entries outlive the mode, so
# chmod -N must succeed; Linux' named entries are masked by it.
close_here() {
  chmod 700 . || return 1
  if [ "$(uname -s)" = Darwin ]; then
    chmod -N . || return 1
  elif command -v setfacl >/dev/null 2>&1; then
    setfacl -b . || echo "[repair] removing the ACL of $(pwd -P) failed; its mode masks the entries" >&2
  fi
}

# Writes the repair's marker, ~/.damocles/server/repair-pending, holding the lines $1 (the other machines' names, ? left out, as
# stage 1 leaves out a line that is no host name), from inside the top and its server folder, this user's own. 1 when the marker
# is not there afterwards.
write_marker() (
  in_top && enter_own server || exit 1
  write_hosts "$1" && [ -f repair-pending ] && [ ! -L repair-pending ]
)

# Takes every other account's write away from the current folder, and nothing else: a folder they may still search is not
# private, so every host keeps refusing it, and none of them can add, rename or delete an entry of it any more. On Linux the
# mode's group bits are the mask of every ACL entry; macOS gets a deny entry for everyone after an allow entry for the user.
deny_others_write() {
  chmod go-w . || return 1
  # macOS also lets an entry's own delete right move it out, so that goes too
  if [ "$(uname -s)" = Darwin ]; then
    chmod +a# 0 'everyone deny add_file,add_subdirectory,delete_child,delete' . && chmod +a# 0 "user:$(id -un) allow add_file,add_subdirectory,delete_child,delete" .
  fi
}

# Makes the server folder of the top, which no other account may write any more, a private folder of this user's holding the
# marker (lines $1), and prints its device and inode. Its own folder is closed in place, through what was entered; anything else
# (a link, a file, another account's folder) is set aside under a random name once a fresh one with the marker is ready, then the
# fresh one takes its name. 1 when it cannot be.
settle_server() (
  in_top || exit 1
  if [ -d server ] && [ ! -L server ] && [ -n "$(find server -maxdepth 0 -user "$(id -u)" 2>/dev/null)" ]; then
    enter_own server || exit 1
    # write stays off while the marker goes in, so no earlier handle deletes it before the folder is private
    deny_others_write || exit 1
    # a macOS entry that grants another account delete lets it move the folder out of the top
    if [ "$(uname -s)" = Darwin ]; then chmod -N . || exit 1; fi
    write_hosts "$1" || exit 1
    close_here || exit 1
    [ -f repair-pending ] && [ ! -L repair-pending ] || exit 1
    node_id .
    exit
  fi
  ss_new=".server-$(random_hex)"
  make_private_dir "$ss_new" >&2 || exit 1
  (enter_own "$ss_new" && write_hosts "$1") || exit 1
  if [ -e server ] || [ -L server ]; then
    ss_aside=".server-aside-$(random_hex)"
    if [ -e "$ss_aside" ] || [ -L "$ss_aside" ]; then exit 1; fi
    move_entry server "$ss_aside" >&2 || exit 1
    echo "[repair] moved $top/server, a link or not this user's own folder, aside to $top/$ss_aside" >&2
  fi
  move_entry "$ss_new" server >&2 || exit 1
  node_id server
)

# The marker with the lines $1 in the current folder; a folder another account put in its place is set aside under a random name.
write_hosts() {
  if [ -d repair-pending ] && [ ! -L repair-pending ]; then
    wh_aside=".repair-pending-aside-$(random_hex)"
    if [ -e "$wh_aside" ] || [ -L "$wh_aside" ]; then return 1; fi
    move_entry repair-pending "$wh_aside" >&2 || return 1
  fi
  wh_hosts=$(printf '%s\n' "$1" | grep -vx '?')
  put_file repair-pending "${wh_hosts:+$wh_hosts
}" >&2
}

# Sets this machine's run folder and the default install's locks in the closed server folder aside under random names and makes
# the run folder anew, so a handle another account opened on one of them reaches only what was set aside. 1 when it cannot be.
fresh_run_folder() (
  in_top && enter_own server || exit 1
  for fr_name in "run-$key" install.lock install.lock.takeover; do
    if [ ! -e "$fr_name" ] && [ ! -L "$fr_name" ]; then continue; fi
    fr_aside=".$fr_name-aside-$(random_hex)"
    if [ -e "$fr_aside" ] || [ -L "$fr_aside" ]; then exit 1; fi
    move_entry "$fr_name" "$fr_aside" >&2 || exit 1
  done
  mkdir -m 700 "run-$key" >&2
)

# Ends the stage once ~/.damocles is no longer the folder it started on: another repair moved it. It answers so before that one made
# the fresh folder too, since nothing is left to repair and the next connect makes a missing one. A mount point stays the same
# folder, so there a server folder that is gone or new tells it, in a top that is private and unmarked: another account can replace
# server too, but not close the top.
end_if_repaired() {
  [ -n "$top_id" ] || return 0
  # a repair of a mount point that sees entries back right after its server folder went puts that back at once, and fails
  if [ "$mount" = 1 ] && [ -n "$server_id" ] && [ ! -e "$top/server" ] && holds_more; then sleep 1; fi
  if [ "$(node_id "$top")" = "$top_id" ]; then
    if [ "$mount" = 0 ] || [ "$(node_id "$top/server")" = "$server_id" ] || [ -e "$top/server/repair-pending" ] || ! folder_private "$top"; then return 0; fi
  fi
  # the daemon lock and the default <install>'s lock went with the old folder, and the worktrees are that repair's to reconnect
  daemon_lock=''
  held_locks=$(printf '%s\n' "$held_locks" | grep -Fvx -- "$top/server/install.lock")
  release_install_locks
  settle_worktrees
  echo "[repair] $top is another folder now: another repair finished first" >&2
  say '{"kind":"already"}'
  exit 0
}

# Takes the install lock of the install folder $1, when it exists, at once as stage 1 takes it; held_locks lists the locks
# taken. 1 while a live stage holds it.
take_install_lock() {
  [ -d "$1" ] || return 0
  lock="$1/install.lock"
  takeover="$1/install.lock.takeover"
  try_lock || return 1
  held_locks="$held_locks$lock
"
}

# Releases the locks in held_locks that are still this stage's: another repair may have set the default <install>'s aside and taken
# its own at that path.
release_install_locks() {
  printf '%s\n' "$held_locks" | while IFS= read -r rl_lock; do
    if [ -n "$rl_lock" ] && [ "$(cat "$rl_lock/owner" 2>/dev/null)" = "$(uname -n) $$" ]; then rm -rf "$rl_lock"; fi
  done
  held_locks=''
}

# Ends the stage on a signal: PIPE is a dropped connection's, which every later write would raise again. The install locks in
# $top move or stay with it, and one there may be another stage's by now, so only those outside it go.
end_on_signal() {
  trap '' TERM HUP PIPE
  printf '%s\n' "$held_locks" | while IFS= read -r es_lock; do
    case "$es_lock" in '' | "${top:-.}"/*) ;; *) rm -rf "$es_lock" ;; esac
  done
  exit 143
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

# Whether no account but this one and root can change the canonical install folder $1 or put another in its place: stage 1's
# rule (others_may_write, and a Linux ACL entry granting write) on it and on each folder above it, one with the sticky bit
# excepted above it, since that keeps others from renaming what lies in it.
install_safe() {
  is_dir=$1
  while :; do
    if [ "$is_dir" = "$1" ] || [ -z "$(find "$is_dir" -maxdepth 0 -perm -1000 2>/dev/null)" ]; then
      if others_may_write "$is_dir"; then return 1; fi
      if command -v getfacl >/dev/null 2>&1 && getfacl -s -P -p "$is_dir" 2>/dev/null | linux_acl_findings "$(id -un)" '' | grep -q '^W'; then return 1; fi
    fi
    [ "$is_dir" != / ] || return 0
    is_dir=$(dirname "$is_dir")
  done
}

# Takes the install locks of the configured and the previous <folder>/<user>, which installs lists, one a line; the default
# <install> is the server folder in ~/.damocles. Both come from main's host record, never from ~/.damocles; one another account
# could change is left and named, so every path below it stays the user's alone and is safe to act on by path. 1 while a live
# stage holds one.
lock_installs() {
  installs=''
  for li_folder in "$D_INSTALL_FOLDER" "$D_PREVIOUS_FOLDER"; do
    [ -n "$li_folder" ] || continue
    li_install=$(canonical "$(install_dir "$li_folder" "$user")")
    if [ -z "$li_install" ] || [ "$li_install" = "$top/server" ]; then continue; fi
    if ! install_safe "$li_install"; then
      echo "[repair] leaving $li_install as it is: another account could change it or a folder above it" >&2
      continue
    fi
    if printf '%s\n' "$installs" | grep -Fqx -- "$li_install"; then continue; fi
    take_install_lock "$li_install" || return 1
    installs="$installs$li_install
"
  done
}

# Renames each version folder of the install folder $1 aside to a staging name in the same folder, which no stage runs, so no
# connect runs the old server however the repair ends. 1 at the first one that cannot be, its error in $2.
stage_versions() {
  for sv_dir in "$1"/*-*; do
    [ -n "$(version_of_dir "$sv_dir")" ] || continue
    sv_aside="$1/.staging-repair-${sv_dir##*/}"
    if [ -e "$sv_aside" ] || [ -L "$sv_aside" ]; then sv_aside="$sv_aside-$$"; fi
    move_entry "$sv_dir" "$sv_aside" 2>>"$2" || return 1
    echo "[repair] moved $sv_dir aside to $sv_aside" >&2
  done
}

# Deletes the server versions of the install folder $1, which install_safe passed, so no other account can swap a link into the
# walk: each version folder and each staging folder, naming each. 1 when something of one stays.
delete_versions() {
  dv_failed=0
  for dv_entry in "$1"/*-* "$1"/.staging-*; do
    if [ ! -e "$dv_entry" ] && [ ! -L "$dv_entry" ]; then continue; fi
    case "${dv_entry##*/}" in
      .staging-*) ;;
      *) [ -n "$(version_of_dir "$dv_entry")" ] || continue ;;
    esac
    rm -rf "$dv_entry" >&2
    if [ -e "$dv_entry" ] || [ -L "$dv_entry" ]; then
      dv_failed=1
      continue
    fi
    say "{\"kind\":\"deleted\",\"path\":\"$(json_str "$dv_entry")\"}"
  done
  return "$dv_failed"
}

# Whether pi's sign-in file $1 and the names starting with its own hold no credential for certain: the file, when there, is an empty
# JSON object, as pi leaves it once every provider is signed out, and beside it is at most pi's lock, an empty folder.
no_credentials() {
  for hc_file in "$1"*; do
    if [ ! -e "$hc_file" ] && [ ! -L "$hc_file" ]; then continue; fi
    if [ -L "$hc_file" ]; then return 1; fi
    if [ "$hc_file" = "$1.lock" ] && [ -d "$hc_file" ] && [ -z "$(ls -A "$hc_file" 2>&1)" ]; then continue; fi
    if [ "$hc_file" != "$1" ] || [ ! -f "$hc_file" ]; then return 1; fi
    # a NUL shown as another character, since the shell drops it
    if [ "$(auth_text "$hc_file" | LC_ALL=C tr -d ' \t\r\n' | LC_ALL=C tr '\000' '?')" != '{}' ]; then return 1; fi
  done
}

# The text of the file $1, which another account may have replaced by a pipe; only an empty object is looked for in it.
auth_text() {
  read_plain "$1" 4096
}

# Names a secret-holding entry left in the old folder: kind $1, relative entry $2, unless secret_entry_ok refuses it. Past
# MAX_NAMED_PER_ENTRY of the entry $ls_path of D_SECRETS, that entry itself is named once for the rest.
say_left() {
  if ! secret_entry_ok "$2"; then
    echo "[repair] not naming an entry of $1 whose name holds a line break or tab" >&2
    return 0
  fi
  ls_named=$((ls_named + 1))
  if [ "$ls_named" -le "$MAX_NAMED_PER_ENTRY" ]; then
    say "{\"kind\":\"left\",\"secret\":\"$1\",\"entry\":\"$(json_str "$2")\"}"
  elif [ "$ls_named" -eq $((MAX_NAMED_PER_ENTRY + 1)) ]; then
    say "{\"kind\":\"left\",\"secret\":\"$1\",\"entry\":\"$(json_str "$ls_path")\"}"
  fi
}

# Names every secret-holding entry of D_SECRETS (`<kind>:<relative path>`, ;-separated) in the folder $1, whoever could read
# it: each Damocles SSH private key, pi's sign-in file or a name starting with its own unless they hold no credential, each MCP
# authorization, browser profile and config file; a link as itself.
say_left_secrets() {
  printf '%s\n' "$D_SECRETS" | tr ';' '\n' | while IFS=: read -r ls_kind ls_path; do
    [ -n "$ls_kind" ] || continue
    ls_entry="$1/$ls_path"
    ls_named=0
    case "$ls_kind" in
      sshKeys)
        if [ -L "$ls_entry" ]; then say_left sshKey "$ls_path"; continue; fi
        for ls_key in "$ls_entry"/id_ed25519*; do
          case "$ls_key" in *.pub) continue ;; esac
          if [ -f "$ls_key" ] || [ -L "$ls_key" ]; then say_left sshKey "$ls_path/${ls_key##*/}"; fi
        done
        ;;
      piAuth)
        no_credentials "$ls_entry" || say_left piAuth "$ls_path"
        ;;
      mcpOAuth | browserProfiles)
        ls_secret=mcp
        if [ "$ls_kind" = browserProfiles ]; then ls_secret=browserProfile; fi
        if [ -L "$ls_entry" ]; then say_left "$ls_secret" "$ls_path"; continue; fi
        for ls_child in "$ls_entry"/* "$ls_entry"/.[!.]* "$ls_entry"/..?*; do
          if [ -e "$ls_child" ] || [ -L "$ls_child" ]; then say_left "$ls_secret" "$ls_path/${ls_child##*/}"; fi
        done
        ;;
      browserProfile)
        if [ -e "$ls_entry" ] || [ -L "$ls_entry" ]; then say_left browserProfile "$ls_path"; fi
        ;;
      configFile)
        if [ -e "$ls_entry" ] || [ -L "$ls_entry" ]; then say "{\"kind\":\"left\",\"secret\":\"configTokens\",\"entry\":\"$(json_str "$ls_path")\"}"; fi
        ;;
    esac
  done
}

# The device of the folder $1, as stat names it.
device_of() {
  if [ "$(uname -s)" = Darwin ]; then stat -f %d "$1"; else stat -c %d "$1"; fi 2>/dev/null
}

# Whether the canonical folder $1 is a mount point: on another device than its parent, or a mount point /proc lists, which a
# bind mount within one device is.
is_mount_point() {
  if [ "$(device_of "$1")" != "$(device_of "$1/..")" ]; then return 0; fi
  [ -r /proc/self/mountinfo ] || return 1
  # mountinfo spells a space, tab, line break and backslash as octal escapes, which awk -v would read back
  MOUNT_POINT=$(printf '%s' "$1" | sed 's/\\/\\134/g; s/ /\\040/g; s/\t/\\011/g') awk '$5 == ENVIRON["MOUNT_POINT"] { found = 1 } END { exit !found }' /proc/self/mountinfo
}

# Whether the quarantine name $1 is taken: something has it, or in a mount point starts with it, or another repair planned it, as two of
# one second do. Each run takes its own by a folder in the server folder they share, which moves with the quarantine, so what lies at a
# run's name was moved there by that run.
name_taken() {
  nt_name=${1##*/}
  # before the look, since the run that planned it may move away meanwhile
  if (in_top && ! mkdir "server/.planned$nt_name" 2>/dev/null && [ -e "server/.planned$nt_name" ]); then return 0; fi
  if [ "$mount" = 1 ]; then
    [ -n "$(find "$top" -mindepth 1 -maxdepth 1 -name "$nt_name-*" 2>/dev/null | head -n 1)" ]
  else
    [ -e "$1" ] || [ -L "$1" ]
  fi
}

# The quarantine's name, from $1 on: $1 itself, else $1-2, $1-3 and so on, the first that is not taken.
free_quarantine() {
  fq_name=$1
  fq_count=1
  while name_taken "$fq_name"; do
    fq_count=$((fq_count + 1))
    fq_name="$1-$fq_count"
  done
  printf '%s' "$fq_name"
}

# Whether $top holds an entry other than quarantines, server and $1.
holds_more() {
  for hm_entry in "$top"/* "$top"/.[!.]* "$top"/..?*; do
    if [ ! -e "$hm_entry" ] && [ ! -L "$hm_entry" ]; then continue; fi
    case "${hm_entry##*/}" in .damocles-quarantine-* | server | "${1:-server}") ;; *) return 0 ;; esac
  done
  return 1
}

# Renames each top-level entry of the mount point $top in place to <prefix $1>-<name>, the worktrees, which a run that fails
# before them leaves in place, and then the server folder, which holds the marker, last; the quarantines of earlier repairs stay
# as they are. A second repair that gives up puts its entries back meanwhile, so $top is listed until nothing else is left in it,
# and once more after the server folder went. Each rename is made only while $top holds the settled server folder: once a second
# repair took that, what lies there is its fresh folder's. 1 when it is gone, at the first rename that fails, its error in $2, or when
# entries keep coming, once every entry renamed before it is back.
quarantine_in_place() {
  qp_prefix=$1
  qp_errors=$2
  qp_listings=0
  # the names renamed so far
  set --
  while holds_more worktrees; do
    qp_listings=$((qp_listings + 1))
    if [ "$qp_listings" -gt "$MAX_LISTINGS" ]; then
      echo "[repair] entries keep coming into $top" >&2
      undo_in_place "$qp_prefix" "$@"
      return 1
    fi
    for qp_entry in "$top"/* "$top"/.[!.]* "$top"/..?*; do
      if [ ! -e "$qp_entry" ] && [ ! -L "$qp_entry" ]; then continue; fi
      qp_name=${qp_entry##*/}
      case "$qp_name" in .damocles-quarantine-* | worktrees | server) continue ;; esac
      # one made again would replace the one renamed before it
      if [ -e "$qp_prefix-$qp_name" ] || [ -L "$qp_prefix-$qp_name" ]; then
        echo "[repair] $qp_entry was made again after its move to $qp_prefix-$qp_name" >&2
        undo_in_place "$qp_prefix" "$@"
        return 1
      fi
      if [ "$(node_id "$top/server")" != "$server_id" ] || ! move_entry "$qp_entry" "$qp_prefix-$qp_name" 2>>"$qp_errors"; then undo_in_place "$qp_prefix" "$@"; return 1; fi
      set -- "$@" "$qp_name"
    done
  done
  for qp_name in worktrees server; do
    if [ "$qp_name" = worktrees ]; then
      # looked for while another repair had them, so none of them is locked for this move, or named at a place where that one now has them
      if [ "$(trees_there)" != "$trees_seen" ]; then
        echo "[repair] another repair took the worktrees of $top, or had them while this one looked for them" >&2
        undo_in_place "$qp_prefix" "$@"
        return 1
      fi
      if [ "$trees_seen" = 0 ]; then continue; fi
    fi
    if [ "$(node_id "$top/server")" != "$server_id" ] || ! move_entry "$top/$qp_name" "$qp_prefix-$qp_name" 2>>"$qp_errors"; then undo_in_place "$qp_prefix" "$@"; return 1; fi
    if [ "$qp_name" != server ]; then set -- "$@" "$qp_name"; fi
  done
  # a second repair may have taken the settled one, and a connect made another, between the check and the rename; one that mv copied
  # is another inode too, but holds this repair's marker
  if { [ "$(node_id "$qp_prefix-server")" != "$server_id" ] && { [ ! -f "$qp_prefix-server/repair-pending" ] || [ -L "$qp_prefix-server/repair-pending" ]; }; } || holds_more; then
    echo "[repair] another repair took the server folder of $top, or entries came back before it went" >&2
    # with the marker in it, first
    if [ ! -e "$top/server" ] && [ ! -L "$top/server" ]; then move_entry "$qp_prefix-server" "$top/server" >&2; fi
    undo_in_place "$qp_prefix" "$@"
    return 1
  fi
}

# Renames the entries of $top named after the prefix $1 back to those names while $top holds the settled server folder. Once
# another repair took that, $top is its fresh folder and nothing of the old one belongs there: each keeps its name.
undo_in_place() {
  up_prefix=$1
  shift
  for up_name in "$@"; do
    # before they are back, so a second repair that looked for them meanwhile knows that it missed them (trees_state)
    if [ "$up_name" = worktrees ]; then (in_top && enter_own server && : > ".worktrees-back-$(random_hex)"); fi
    if [ "$(node_id "$top/server")" = "$server_id" ] && move_entry "$up_prefix-$up_name" "$top/$up_name" >&2; then
      if [ "$(node_id "$top/server")" = "$server_id" ]; then continue; fi
      # it went between the check and the rename
      move_entry "$top/$up_name" "$up_prefix-$up_name" >&2
    fi
    echo "[repair] $up_prefix-$up_name keeps that name" >&2
  done
}

# Where the entry $1 below ~/.damocles, `worktrees/<project>/<id>`, goes with the move.
moved_place() {
  if [ "$mount" = 1 ]; then printf '%s-%s' "$prefix" "$1"; else printf '%s/%s' "$quarantine" "$1"; fi
}

# The absolute path $1 without its . and .. parts, as text: no link is followed.
lexical() {
  printf '%s\n' "$1" | LC_ALL=C awk -F/ '{
    n = 0
    for (i = 2; i <= NF; i++) { if ($i == "" || $i == ".") continue; if ($i == "..") { if (n > 0) n--; continue } part[++n] = $i }
    out = ""
    for (i = 1; i <= n; i++) out = out "/" part[i]
    print (out == "" ? "/" : out)
  }'
}

# The first $2 bytes of the plain file $1, no link; nothing for anything else. A background head read it and a watchdog ends that
# after READ_WAIT_S, so a pipe or a device another account put there after the check never holds the stage.
read_plain() {
  if [ ! -f "$1" ] || [ -L "$1" ]; then return 0; fi
  rp_out=$(mktemp) || return 0
  head -c "$2" "$1" > "$rp_out" 2>/dev/null &
  rp_reader=$!
  # its sleep outlives the kill below, so it holds no descriptor of the stage's output, which 3 is in lock_worktrees
  (sleep "$READ_WAIT_S"; kill -KILL "$rp_reader") >/dev/null 2>&1 3>&- &
  rp_dog=$!
  if wait "$rp_reader"; then
    cat "$rp_out"
  else
    echo "[repair] reading $1 failed or took longer than ${READ_WAIT_S}s; it counts as empty" >&2
  fi
  kill "$rp_dog" 2>/dev/null
  rm -f "$rp_out"
}

# canonical of a path another account may have named, within READ_WAIT_S: entering one below an automounter's folder (macOS
# /net) mounts from the host it names and waits on it.
bounded_canonical() {
  bc_out=$(mktemp) || return 0
  (cd -P "$1" 2>/dev/null && pwd -P) > "$bc_out" &
  bc_reader=$!
  (sleep "$READ_WAIT_S"; kill -KILL "$bc_reader") >/dev/null 2>&1 3>&- &
  bc_dog=$!
  wait "$bc_reader"
  case $? in
    0) cat "$bc_out" ;;
    137) echo "[repair] entering $1 took longer than ${READ_WAIT_S}s; it counts as no folder" >&2 ;;
  esac
  kill "$bc_dog" 2>/dev/null
  rm -f "$bc_out"
}

# Writes the text $2 to the file $1 of the current folder: a new file under a random name, made and written in one open, then
# renamed over $1, so a link, pipe or second name there is replaced, never written through. 1 when it cannot be.
put_file() {
  if [ -d "$1" ] && [ ! -L "$1" ]; then return 1; fi
  pf_new="./.damocles-$(random_hex)"
  if (set -C; printf '%s' "$2" > "$pf_new") 2>/dev/null; then
    if [ -L "$1" ]; then rm -f "$1"; fi
    if move_entry "$pf_new" "$1"; then return 0; fi
  fi
  rm -f "$pf_new"
  return 1
}

# $1 quoted for sh.
sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# The path the one-line git file $2 of the folder $1 holds after $3, from the folder $4 (by default $1) when relative; empty for
# anything but a plain file that holds one path on one line.
git_path_file() {
  gp_text=$(read_plain "$1/$2" 8192)
  gp_text=${gp_text%"$(printf '\r')"}
  case "$gp_text" in *[[:cntrl:]]*) return 0 ;; "$3"?*) gp_text=${gp_text#"$3"} ;; *) return 0 ;; esac
  case "$gp_text" in /*) printf '%s' "$gp_text" ;; *) printf '%s/%s' "${4:-$1}" "$gp_text" ;; esac
}

# The folder of the worktree git's record $1 (<common dir>/worktrees/<id>, which is $2 when $1 is the current folder) names in its
# gitdir file, as written.
record_worktree() {
  rw_file=$(git_path_file "$1" gitdir '' "${2:-$1}")
  case "$rw_file" in */.git) printf '%s' "${rw_file%/.git}" ;; esac
}

# Whether the .git entry of the worktree $1 is a plain file of this user's with one name.
git_file_plain() {
  [ -n "$(find "$1/.git" -maxdepth 0 -type f -links 1 -user "$(id -u)" 2>/dev/null)" ]
}

# Whether the .git file of the worktree $2 is git_file_plain and names the record $1.
link_names() {
  git_file_plain "$2" || return 1
  ln_dir=$(git_path_file "$2" .git 'gitdir: ')
  [ -n "$ln_dir" ] && [ "$(bounded_canonical "$ln_dir")" = "$1" ]
}

# Whether git may be handed the worktree $1 below the top: no link leads there, its .git is git_file_plain, and neither a folder up
# to the top nor an entry below it is one another account may change (others_change). A handle opened while one could be changed
# keeps changing it, so such a worktree is the user's to check.
worktree_clean() {
  [ "$(canonical "$1")" = "$1" ] && git_file_plain "$1" || return 1
  wc_dir=$(dirname "$1")
  while [ "$wc_dir" != "$top" ]; do
    others_change "$wc_dir" -maxdepth 0 && return 1
    wc_dir=$(dirname "$wc_dir")
  done
  ! others_change "$1"
}

# Whether an account but this one and root owns or may change an entry, no link, that find reaches from the folder $1 with the
# options after it, by its mode or an ACL entry, the user's private group (classify_damocles_home's cl_gid, cl_group) excepted. A
# folder this user cannot list counts, since it hides what lies in it.
others_change() {
  oc_from=$1
  shift
  [ -z "$(find "$oc_from" "$@" -xdev -type d -exec sh -c 'for oc_dir; do if [ ! -r "$oc_dir" ] || [ ! -x "$oc_dir" ]; then echo found; fi; done' sh {} + 2>/dev/null | head -n 1)" ] || return 0
  [ -z "$(find "$oc_from" "$@" -xdev ! -type l \( \( ! -user "$(id -u)" ! -user 0 \) -o -perm -002 -o \( -perm -020 ! -group "${cl_gid:-2147483646}" \) \) -print 2>/dev/null | head -n 1)" ] || return 0
  if [ "$(uname -s)" = Darwin ]; then
    # shellcheck disable=SC2012 # ls -le is the only reader of a macOS ACL
    find "$oc_from" "$@" -xdev -exec ls -ldeT {} + 2>/dev/null | darwin_acl_findings "$(id -un)" | grep -q '^W'
  elif command -v getfacl >/dev/null 2>&1; then
    find "$oc_from" "$@" -xdev ! -type l -exec getfacl -s -P -p {} + 2>/dev/null | linux_acl_findings "$(id -un)" "$cl_group" | grep -q '^W'
  else
    # GNU ls marks an ACL by a + after the mode, whose group bits are then its mask
    # shellcheck disable=SC2012
    find "$oc_from" "$@" -xdev ! -type l -perm -020 -exec ls -ldnq {} + 2>/dev/null | grep -q '^.....w....+'
  fi
}

# Runs $2 with the arguments after it inside git's record $1 when this user or root owns it. The record is entered before it is
# judged and every write there names only what is in it, so a record or a folder above it renamed meanwhile changes nothing
# elsewhere; whether other accounts may write it does not matter. 1 for any other record.
in_record() (
  if [ -L "$1" ]; then exit 1; fi
  { cd -P "$1" && [ "$(pwd -P)" = "$1" ]; } 2>/dev/null || exit 1
  [ -n "$(find . -maxdepth 0 \( -user "$(id -u)" -o -user 0 \) 2>/dev/null)" ] || exit 1
  shift
  "$@"
)

# Lists the common dir $1 in commons, one a line and each once, when it is a git dir with worktrees outside ~/.damocles.
add_common() {
  ac_dir=$(bounded_canonical "$1")
  if [ -z "$ac_dir" ] || [ ! -f "$ac_dir/HEAD" ] || [ ! -d "$ac_dir/worktrees" ] || [ -L "$ac_dir/worktrees" ]; then return 0; fi
  case "$ac_dir/" in "$top"/*) return 0 ;; esac
  case "$ac_dir" in *[[:cntrl:]]*) return 0 ;; esac
  if printf '%s\n' "$commons" | grep -Fqx -- "$ac_dir"; then return 0; fi
  commons="$commons$ac_dir
"
}

# The repository roots the worktree registry names, one a line. Another account may have changed them, so each is only a place
# to look for records of ~/.damocles' worktrees: a changed link hides the project of a worktree that is its only one.
registry_roots() {
  read_plain "$top/worktrees/registry.json" 4194304 | tr '\n' ' ' | grep -oE '"repositoryRoot" *: *"([^"\\]|\\.)*"' | sed 's/^"repositoryRoot" *: *"//; s/"$//; s/\\\(.\)/\1/g' | grep '^/' | sort -u | head -n 500
}

# Lists the common dirs whose worktrees may lie in ~/.damocles: those the .git files of its worktrees name and those of the
# registry's repositories. A read may wait READ_WAIT_S, so the daemon lock is touched for each.
find_commons() {
  commons=''
  for fc_dir in "$top"/worktrees/*/*; do
    refresh_daemon_lock "$daemon_lock"
    fc_link=$(git_path_file "$fc_dir" .git 'gitdir: ')
    case "$fc_link" in */worktrees/*) add_common "${fc_link%/*/*}" ;; esac
  done
  fc_roots=$(registry_roots)
  while IFS= read -r fc_root; do
    [ -n "$fc_root" ] || continue
    refresh_daemon_lock "$daemon_lock"
    fc_root=$(bounded_canonical "$fc_root")
    [ -n "$fc_root" ] || continue
    if [ -d "$fc_root/.git" ]; then
      add_common "$fc_root/.git"
      continue
    fi
    fc_link=$(git_path_file "$fc_root" .git 'gitdir: ')
    add_common "${fc_link:-"$fc_root"}"
  done <<ROOTS
$fc_roots
ROOTS
}

# The path below ~/.damocles of the worktree the record $1 (as record_worktree takes it) names, as written; empty for one outside.
named_below() {
  nb_path=$(record_worktree "$@")
  [ -n "$nb_path" ] || return 0
  nb_path=$(lexical "$nb_path")
  case "$nb_path" in
    "$top"/?*) nb_path=${nb_path#"$top"/} ;;
    "$data"/?*) nb_path=${nb_path#"$data"/} ;;
    *) return 0 ;;
  esac
  # a mount point's earlier quarantines keep their place
  if [ "$mount" = 1 ]; then case "$nb_path" in .damocles-quarantine-*) return 0 ;; esac; fi
  printf '%s' "$nb_path"
}

# named_below when that folder is there, so about to move.
moving_worktree() {
  mw_path=$(named_below "$@")
  if [ -n "$mw_path" ] && { [ -d "$top/$mw_path" ] || [ -L "$top/$mw_path" ]; }; then printf '%s' "$mw_path"; fi
}

# Whether the folder $1 is a record in one of commons that in_record refuses.
untrusted_record() {
  case "$1" in *[[:cntrl:]]*) return 1 ;; */worktrees/*) ;; *) return 1 ;; esac
  printf '%s\n' "$commons" | grep -Fqx -- "${1%/worktrees/*}" && ! in_record "$1" true
}

# The git worktrees about to move, one `<cause>\t<record, - for none>\t<path below ~/.damocles>` line each, those for review
# first, then an `also` line for each further record of one, which makes it ambiguous. failed is one the stage reconnects
# (repair.ts WorktreeReviewCause). A record another account owns is never read: a worktree only such a one has, by its link, is
# unlocked.
find_worktrees() {
  {
    while IFS= read -r fw_common; do
      [ -n "$fw_common" ] || continue
      for fw_record in "$fw_common"/worktrees/*; do
        refresh_daemon_lock "$daemon_lock"
        # it would split its line below
        case "$fw_record" in *[[:cntrl:]]*) echo "[repair] leaving out a record in $fw_common whose name holds a control character" >&2; continue ;; esac
        fw_path=$(in_record "$fw_record" moving_worktree . "$fw_record") || continue
        [ -n "$fw_path" ] || continue
        # the record the worktree's own link names comes first
        fw_order=2
        if link_names "$fw_record" "$top/$fw_path"; then fw_order=1; fi
        printf 'R\t%s\t%s\t%s\n' "$fw_order" "$fw_record" "$fw_path"
      done
    done <<COMMONS
$commons
COMMONS
    # a linked worktrees folder moves as the link, and its worktrees stay where they are
    if [ ! -L "$top/worktrees" ]; then
      for fw_dir in "$top"/worktrees/*/*; do
        if [ ! -e "$fw_dir/.git" ] && [ ! -L "$fw_dir/.git" ]; then continue; fi
        refresh_daemon_lock "$daemon_lock"
        case "$fw_dir" in *[[:cntrl:]]*) echo '[repair] not naming a worktree folder whose name holds a control character' >&2; continue ;; esac
        fw_link=$(bounded_canonical "$(git_path_file "$fw_dir" .git 'gitdir: ')")
        fw_other=-
        if untrusted_record "$fw_link"; then fw_other=$fw_link; fi
        printf 'F\t%s\t%s\n' "$fw_other" "${fw_dir#"$top"/}"
      done
    fi
  } | LC_ALL=C sort -u | LC_ALL=C awk -F '\t' '
    $1 == "R" { if (!($4 in first)) { first[$4] = $3; linked[$4] = ($2 == 1); order[++n] = $4 } else { count[$4]++; also[++m] = $3 "\t" $4 } }
    $1 == "F" { link[$3] = $2; if (!($3 in seen)) { seen[$3] = 1; folders[++f] = $3 } }
    END {
      for (i = 1; i <= n; i++) print "P\t" (count[order[i]] > 0 ? "ambiguous" : linked[order[i]] ? "failed" : "changed") "\t" first[order[i]] "\t" order[i]
      for (i = 1; i <= f; i++) if (!(folders[i] in first)) print "G\t" (link[folders[i]] == "-" ? "gone" : "unlocked") "\t" link[folders[i]] "\t" folders[i]
      for (i = 1; i <= m; i++) print "A\talso\t" also[i]
    }' | while IFS="$ex_tab" read -r fw_kind fw_cause fw_record fw_path; do
    refresh_daemon_lock "$daemon_lock"
    if [ "$fw_kind" = P ] && ! worktree_clean "$top/$fw_path"; then fw_cause=foreign; fi
    printf '%s\t%s\t%s\t%s\n' "$fw_kind" "$fw_cause" "$fw_record" "$fw_path"
  done | LC_ALL=C awk -F '\t' '
    $1 == "A" { also[++m] = $2 "\t" $3 "\t" $4; next }
    $2 == "failed" { failed[++f] = $2 "\t" $3 "\t" $4; next }
    { print $2 "\t" $3 "\t" $4 }
    END { for (i = 1; i <= f; i++) print failed[i]; for (i = 1; i <= m; i++) print also[i] }'
}

# The reason git shows for the lock of a worktree that goes to $1, with cause $2 and record $3: true before the move and after it,
# since a stage cut off in between leaves it.
lock_reason() {
  lr_place=$(sh_quote "$1")
  lr_next="Once it is there, check its files, then run in this project: git worktree repair $lr_place && git worktree unlock $lr_place"
  case "$2" in
    foreign) lr_next='Another account owns it or a part of it, or can change it, so run no git command in it: copy only what you checked.' ;;
    changed | ambiguous | also) lr_next="Its .git file names another record, or another record names it too. Once it is there, check its files and that it belongs to this project, then run in this project: rm -f $(sh_quote "$1/.git") && printf 'gitdir: %s\\n' $(sh_quote "$3") > $(sh_quote "$1/.git") && git worktree repair $lr_place && git worktree unlock $lr_place" ;;
  esac
  printf '%s this worktree moves to %s with ~/.damocles, which another account could change. %s' "$WORKTREE_LOCK" "$1" "$lr_next"
}

# Whether this repair, or an earlier run of it, locked the record that is the current folder.
own_lock() {
  case "$(read_plain ./locked 200)" in "$WORKTREE_LOCK "*) return 0 ;; *) return 1 ;; esac
}

# Locks the record that is the current folder with the reason $1. A lock of the user or another tool keeps its reason; one of a repair
# takes this one.
write_lock() {
  if [ ! -L locked ] && { [ -d locked ] || { [ -f locked ] && ! own_lock; }; }; then return 0; fi
  put_file locked "$1
"
}

# Claims the record $1, the current folder, while it names the worktree $2 below ~/.damocles, then locks it with the reason $3
# (docs/invariants.md "A repair's lock on a record belongs to every run that claims it"). The claim, then the gates, then the lock:
# release_record relies on that order. One another run has moved away keeps the reason that names its place.
claim_record() {
  [ "$(named_below . "$1")" = "$2" ] || return 1
  put_file "$claim" "$claim_host $$
" || return 1
  for cr_gate in .damocles-gate-*; do
    rmdir "./$cr_gate" 2>/dev/null || { empty_gate "$cr_gate"; rmdir "./$cr_gate" 2>/dev/null; }
  done
  if in_place "$2"; then write_lock "$3"; fi
}

# Whether $1 below ~/.damocles is there, as a worktree is until a run moves it, and again once a run of a mount point put it back.
in_place() {
  [ -e "$top/$1" ] || [ -L "$top/$1" ]
}

# Whether a run that still works claims the record that is the current folder, once this one's claim is gone. The claim of one that
# ended here goes; one of another host or pid namespace counts for as long as it is there, since nothing here tells whether that run
# ended.
claimed() {
  for cm_claim in ./.damocles-claim-*; do
    [ -e "$cm_claim" ] || continue
    cm_owner=$(read_plain "$cm_claim" 1024)
    cm_pid=${cm_owner##* }
    case "$cm_pid" in '' | *[!0-9]*) return 0 ;; esac
    # this stage's own pid is there from a run that had it before
    if [ "${cm_owner% *}" != "$claim_host" ] || { [ "$cm_pid" != "$$" ] && kill -0 "$cm_pid" 2>/dev/null; }; then return 0; fi
    rm -f "$cm_claim"
  done
  return 1
}

# Empties the gate $1 of the record that is the current folder: a repair's lock goes, one the user set right before it came here goes
# back.
empty_gate() (
  enter_own "$1" || exit 1
  if own_lock; then rm -f ./locked; elif [ -e locked ]; then move_entry ./locked ../locked; fi
) 2>/dev/null

# Gives up this run's claim on the record that is the current folder and takes a repair's lock off when no other run claims it and its
# worktree $1 is still in place. That is looked at after the claims are read, since a run that ended its claim may have moved the
# worktree first. The lock leaves through a gate, a folder made before the claims are read: a run that claims the record later deletes it
# first, so a removal decided before that claim fails, however late it comes.
release_record() {
  rr_gate=".damocles-gate-$(random_hex)"
  mkdir -m 700 "$rr_gate" >&2 || rr_gate=''
  rm -f "./$claim"
  [ -n "$rr_gate" ] || return 1
  if ! claimed && in_place "$1" && own_lock && (enter_own "$rr_gate" && move_entry ../locked ./locked) 2>/dev/null; then empty_gate "$rr_gate"; fi
  rmdir "$rr_gate" 2>/dev/null || :
}

# Gives up this run's claim on the record $1, the current folder, whose worktree $4 another run moved, which reconnects it. The reason
# $3 of this run, written after that one was done, gives way to what that run leaves for the cause $2: no lock, or the reason that names
# the worktree's place. In a mount point that run may have put it back since and left the lock to this claim.
leave_record() {
  rm -f "./$claim"
  if in_place "$4"; then
    release_record "$4"
    return
  fi
  [ "$(read_plain ./locked 65536)" = "$3" ] && [ -z "$(named_below . "$1")" ] || return 0
  lv_at=$(record_worktree . "$1")
  if [ ! -d "$lv_at" ]; then return 0; fi
  if [ "$2" = failed ]; then rm -f ./locked; else write_lock "$(lock_reason "$lv_at" "$2" "$1")"; fi
}

# Ends the claims on the record that is the current folder, whose worktree this run moved, so that no other can move it any more: with
# the reason $1 it stays locked for review, without one the lock goes.
settle_record() {
  rm -f ./.damocles-claim-* 2>/dev/null
  if [ -n "$1" ]; then write_lock "$1"; elif own_lock; then rm -f ./locked; fi
}

# Points the record $1, the current folder, at the worktree's new place $3 while it names the old one, $2 below ~/.damocles: the file
# `git worktree repair` writes, so this needs no git.
write_gitdir() {
  [ "$(named_below . "$1")" = "$2" ] || return 1
  put_file gitdir "$3/.git
"
}

# The branch a record, the current folder, has checked out.
record_branch() {
  read_plain ./HEAD 1024 | sed -n '1s|^ref: refs/heads/||p'
}

# 1 when the worktrees folder is there, else 0.
trees_there() {
  if in_place worktrees; then echo 1; else echo 0; fi
}

# What tells whether the worktrees folder was in place all through a look at it: its inode, and a mark for each time a second repair
# of a mount point put it back (undo_in_place).
trees_state() {
  # shellcheck disable=SC2012 # the inode of the entry itself, a link included
  ls -di "$top/worktrees" 2>/dev/null
  find "$top/server/" -maxdepth 1 -name '.worktrees-back-*' 2>/dev/null | sort
}

# Finds the worktrees about to move, claims and locks each of the user's records of one, then names them (MAX_NAMED_WORKTREES, and the
# count of the rest). $worktrees holds one `<named 0|1>\t<cause>\t<record>\t<path below ~/.damocles>` line each, an `also` line for each
# further record. $trees_seen is trees_there's answer when it held all through the look, else empty.
lock_worktrees() {
  kw_state=$(trees_state)
  find_commons
  refresh_daemon_lock "$daemon_lock"
  find_worktrees > "$found_worktrees"
  trees_seen=$(trees_there)
  if [ "$(trees_state)" != "$kw_state" ]; then trees_seen=''; fi
  kw_named=0
  kw_more=0
  while IFS="$ex_tab" read -r kw_cause kw_record kw_path; do
    refresh_daemon_lock "$daemon_lock"
    kw_flag=0
    if [ "$kw_record" != - ] && [ "$kw_cause" != unlocked ] && ! in_record "$kw_record" claim_record "$kw_record" "$kw_path" "$(lock_reason "$(moved_place "$kw_path")" "$kw_cause" "$kw_record")"; then
      echo "[repair] locking $kw_record failed" >&2
    fi
    if [ "$kw_cause" != also ]; then
      kw_project=''
      kw_branch=''
      if [ "$kw_record" != - ]; then
        kw_project=${kw_record%/worktrees/*}
        kw_project=${kw_project%/.git}
        # a repository at the root
        kw_project=${kw_project:-/}
        kw_branch=$(in_record "$kw_record" record_branch)
        # what HEAD holds when a reftable keeps the branch
        if [ "$kw_branch" = .invalid ]; then kw_branch=''; fi
      fi
      kw_line="{\"kind\":\"worktree\",\"from\":\"$(json_str "$top/$kw_path")\",\"to\":\"$(json_str "$(moved_place "$kw_path")")\",\"project\":\"$(json_str "$kw_project")\",\"record\":\"$(json_str "${kw_record#-}")\",\"branch\":\"$(json_str "$kw_branch")\",\"cause\":\"$kw_cause\"}"
      if [ "$kw_named" -lt "$MAX_NAMED_WORKTREES" ] && [ "${#kw_line}" -le "$MAX_STATUS_CHARS" ]; then
        kw_named=$((kw_named + 1))
        kw_flag=1
        say "$kw_line" >&3
      else
        kw_more=$((kw_more + 1))
        echo "[repair] not named: $kw_line" >&2
      fi
    fi
    printf '%s\t%s\t%s\t%s\n' "$kw_flag" "$kw_cause" "$kw_record" "$kw_path"
  done < "$found_worktrees" 3>&1 > "$worktrees"
  if [ "$kw_more" -gt 0 ]; then say "{\"kind\":\"moreWorktrees\",\"count\":$kw_more}"; fi
}

# Ends each claim of this run, after the move ($1 = 1) or once it gives up: a worktree still in place loses the lock no other run relies
# on; each of the user's records of one that is at this run's place is pointed there, and the lock goes only from the one it reconnects;
# every other stays locked for review. One another repair moved is that one's to reconnect: a record naming a folder that is not there
# is pruned once it is unlocked.
settle_worktrees() {
  sw_foreign=$(LC_ALL=C awk -F '\t' '$2 == "foreign" { print $4 }' "$worktrees")
  while IFS="$ex_tab" read -r sw_named sw_cause sw_record sw_path; do
    case "$sw_record" in /*) ;; *) continue ;; esac
    [ "$sw_cause" != unlocked ] || continue
    if [ -n "$daemon_lock" ]; then refresh_daemon_lock "$daemon_lock"; fi
    if in_place "$sw_path"; then
      in_record "$sw_record" release_record "$sw_path"
      continue
    fi
    sw_to=$(moved_place "$sw_path")
    sw_reason=$(lock_reason "$sw_to" "$sw_cause" "$sw_record")
    if [ ! -e "$sw_to" ] && [ ! -L "$sw_to" ]; then
      echo "[repair] $sw_path is not at $sw_to; $sw_record is left to the run that moved it" >&2
      in_record "$sw_record" leave_record "$sw_record" "$sw_cause" "$sw_reason" "$sw_path"
      continue
    fi
    # a record of a foreign worktree keeps naming the old place, so no git command run from the project reaches into it
    if printf '%s\n' "$sw_foreign" | grep -Fqx -- "$sw_path"; then
      in_record "$sw_record" settle_record "$sw_reason"
      echo "[repair] $sw_to stays locked for review in $sw_record (foreign)" >&2
      continue
    fi
    if ! git_file_plain "$sw_to"; then
      in_record "$sw_record" settle_record "$sw_reason"
      echo "[repair] $sw_to has no .git file of this user's; it stays locked for review in $sw_record" >&2
      continue
    fi
    # before the record names the new place, by which another run knows that this one is done with it (leave_record)
    if [ "$sw_cause" != failed ]; then in_record "$sw_record" settle_record "$sw_reason"; fi
    if ! in_record "$sw_record" write_gitdir "$sw_record" "$sw_path" "$sw_to"; then
      in_record "$sw_record" leave_record "$sw_record" "$sw_cause" "$sw_reason" "$sw_path"
      echo "[repair] $sw_record no longer names $sw_path or could not be written; it stays for review" >&2
      continue
    fi
    if [ "$sw_cause" != failed ]; then
      echo "[repair] $sw_to stays locked for review in $sw_record ($sw_cause)" >&2
      continue
    fi
    in_record "$sw_record" settle_record ''
    echo "[repair] reconnected $sw_to to $sw_record" >&2
    if [ "$1" = 1 ] && [ "$sw_named" = 1 ]; then say "{\"kind\":\"reconnected\",\"path\":\"$(json_str "$sw_to")\"}"; fi
  done < "$worktrees"
}

# How the stage fails from its start to the move, with code $1 and params $2: once every lock it holds is gone, and only when no other
# repair finished meanwhile, which any failure may come from.
fail_released() {
  end_if_repaired
  release_install_locks
  if [ -n "$daemon_lock" ]; then release_daemon_lock "$daemon_lock"; fi
  fail "$1" "${2:-}"
}

# BEGIN MAIN
umask 077
# the system's own programs: PATH is the user's, and may name a folder another account could change; so may the temporary folder,
# cd's search path and grep's options; the rest changes what ls and getfacl print
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin
export PATH
unset TMPDIR CDPATH GREP_OPTIONS POSIXLY_CORRECT CLICOLOR CLICOLOR_FORCE COLORTERM QUOTING_STYLE
data="$HOME/.damocles"
ex_tab=$(printf '\t')
errors=''
found_worktrees=''
worktrees=''
held_locks=''
daemon_lock=''
top_id=''
mount=0
# the name of this run's claim in each git record it relies on, and what the claim holds beside its pid: two containers may share a host
# name, but no pid namespace
claim=".damocles-claim-$(random_hex)"
claim_host="$(uname -n) $(readlink /proc/self/ns/pid 2>/dev/null)"
trap 'rm -f "$errors" "$found_worktrees" "$worktrees"' EXIT
# dash and BusyBox ash run no EXIT trap for a signal that ends them
trap end_on_signal TERM HUP PIPE
command -v find >/dev/null 2>&1 || fail notMadePrivate "$(folder_reason find toolMissing)"
top=$(canonical "$data")
# one this user cannot enter; a link that leads nowhere is what a repair cut off after the move leaves
if [ -z "$top" ] && [ -e "$data" ]; then fail notMadePrivate "$(folder_reason "$(owner_behind "$data")" notEntered)"; fi
user=$(id -un)
# an empty name would make <folder> itself the install folder
if [ -z "$user" ]; then fail stageFailed '"code":"userName"'; fi
key=$(run_key)
if [ -z "$key" ]; then fail stageFailed '"code":"runKey"'; fi
if ! errors=$(mktemp) || ! found_worktrees=$(mktemp) || ! worktrees=$(mktemp); then fail_not_private 'making a temporary file failed'; fi
if [ -z "$top" ]; then
  say '{"kind":"step","step":"stop"}'
  if ! stop_damocles; then fail stillRunning "\"pids\":\"$(named_pids "$stop_left")\""; fi
  # an earlier repair may have ended between the move and the fresh folder; the configured versions still go
  lock_installs || fail_released installInProgress
  while IFS= read -r install; do
    [ -n "$install" ] || continue
    if ! stage_versions "$install" "$errors"; then
      cat "$errors" >&2
      fail_released notMadePrivate "$(os_reason "$errors" script)"
    fi
    delete_versions "$install" || echo "[repair] a staging folder in $install stays; no stage runs it" >&2
  done <<INSTALLS
$installs
INSTALLS
  release_install_locks
  say '{"kind":"absent"}'
  exit 0
fi
# a ~/.damocles that leads to the root, the home or a folder above it would take the whole home with it
home_top=$(canonical "$HOME")
case "$home_top/" in "${top%/}"/*) fail notMadePrivate "$(folder_reason "$top" leadsToHome)" ;; esac
# what every write into the folder checks it is still in: another repair that finished first replaced it, or in a mount point,
# which stays, its server folder
top_id=$(node_id "$top")
server_id=$(node_id "$top/server")
if is_mount_point "$top"; then mount=1; fi
# the evidence as the folder was, before anything changes. A classification that finished without write behind a private top: the
# refusal this repair answers is out of date, since another device made the folder private or fresh. Behind a closed top, an entry
# others may only read, as every file of an installed version, is open to no one.
if classify_damocles_home "$data" && [ "$exposure" != write ] && folder_private "$data"; then
  say '{"kind":"step","step":"stop"}'
  say '{"kind":"already"}'
  exit 0
fi
evidence=''
if [ -n "$exposure" ]; then
  evidence="{\"entry\":\"$(json_str "$ev_entry")\",\"access\":\"$ev_access\",\"whoKind\":\"$ev_who_kind\",\"whoName\":\"$(json_str "$ev_who_name")\",\"acl\":$ev_acl}"
fi
run_dir="$top/server/run-$key"

say '{"kind":"step","step":"stop"}'
if ! stop_damocles; then fail_released stillRunning "\"pids\":\"$(named_pids "$stop_left")\""; fi

say '{"kind":"step","step":"private"}'
# the marker is in the server folder before the top is closed, so an interrupted repair leaves every host refusing the folder; the
# top is closed whether or not it could be written, since what another account put there never decides that
others=$(other_live_hosts "$run_dir")
end_if_repaired
write_marker "$others" || echo "[repair] writing repair-pending into $top/server failed; it is settled below" >&2
# others keep searching the top, so every host still refuses it, but none renames its entries any more
(in_top && deny_others_write) 2>"$errors" || echo "[repair] taking other accounts' write off $top failed" >&2
end_if_repaired
settled=$(settle_server "$others" 2>>"$errors") || settled=''
cat "$errors" >&2
if [ -z "$settled" ]; then fail_not_private "$top/server could not be made private with the marker in it"; fi
server_id=$settled
end_if_repaired
# the top closes only while its server folder is the one the marker went into, in one entered folder; errors then holds the top's own
(in_top || exit 3; if [ -L server ] || [ "$(node_id server)" != "$settled" ]; then exit 3; fi; close_here) 2>"$errors"
case $? in
  0) ;;
  3) fail_not_private "$top/server is no longer the folder the marker went into" ;;
  *) echo "[repair] closing $top failed" >&2 ;;
esac
if ! write_marker "$others"; then fail_not_private "repair-pending could not be written into $top/server"; fi
if ! folder_private "$data"; then
  cat "$errors" >&2
  fail_released notMadePrivate "$(os_reason "$errors" stillOpen)"
fi

say '{"kind":"step","step":"quarantine"}'
stamp=$(date -u '+%Y%m%d-%H%M%S')
if [ "$mount" = 1 ]; then
  prefix=$(free_quarantine "$top/.damocles-quarantine-$stamp")
  quarantine="$prefix-*"
else
  quarantine=$(free_quarantine "$(dirname "$top")/.damocles-quarantine-$stamp")
fi
say "{\"kind\":\"quarantine\",\"path\":\"$(json_str "$quarantine")\"}"
# another machine runs Damocles from the folder: it stays in use there, private and marked
if [ -n "$others" ]; then fail_released otherMachines "\"hosts\":\"$(json_str "$(printf '%s\n' "$others" | tr '\n' ' ' | sed 's/ $//')")\""; fi
if ! fresh_run_folder; then
  echo "[repair] $run_dir could not be made anew" >&2
  fail_released quarantineFailed "$(folder_reason '' script),\"quarantine\":\"$(json_str "$quarantine")\""
fi
# no daemon of this machine starts while the folder moves
if ! hold_daemon_lock "$run_dir/daemon.lock"; then fail_released daemonRunning; fi
daemon_lock="$run_dir/daemon.lock"
if ! stop_damocles; then fail_released stillRunning "\"pids\":\"$(named_pids "$stop_left")\""; fi
refresh_daemon_lock "$daemon_lock"
others=$(other_live_hosts "$run_dir")
if [ -n "$others" ]; then
  if ! write_marker "$others"; then echo "[repair] naming the other machines in repair-pending failed" >&2; fi
  fail_released otherMachines "\"hosts\":\"$(json_str "$(printf '%s\n' "$others" | tr '\n' ' ' | sed 's/ $//')")\""
fi
# the default <install> moves with the folder; a configured or previous <folder>/<user> keeps its folder and loses its versions
lock_installs || fail_released installInProgress
take_install_lock "$top/server" || fail_released installInProgress
# a connect after another repair installs into those folders too, and its versions are the fresh folder's
end_if_repaired
refresh_daemon_lock "$daemon_lock"
while IFS= read -r install; do
  [ -n "$install" ] || continue
  if ! stage_versions "$install" "$errors"; then
    cat "$errors" >&2
    fail_released quarantineFailed "$(os_reason "$errors" script),\"quarantine\":\"$(json_str "$quarantine")\""
  fi
done <<INSTALLS
$installs
INSTALLS
if [ -n "$evidence" ]; then say "{\"kind\":\"evidence\",\"evidence\":$evidence}"; fi
say_left_secrets "$top"
# locked before the move and until each is reconnected, so a stage cut off anywhere in between loses none to a prune
lock_worktrees
refresh_daemon_lock "$daemon_lock"

: > "$errors"
end_if_repaired
if [ "$mount" = 1 ]; then
  if ! quarantine_in_place "$prefix" "$errors"; then
    cat "$errors" >&2
    settle_worktrees 0
    fail_released quarantineFailed "$(os_reason "$errors" script),\"quarantine\":\"$(json_str "$quarantine")\""
  fi
elif move_entry "$top" "$quarantine" 2>"$errors"; then
  # another repair may have replaced the folder between the check and the move; one of a lower image layer, which mv copies, is
  # another inode too, but holds this repair's marker
  if [ "$(node_id "$quarantine")" != "$top_id" ] && { [ ! -f "$quarantine/server/repair-pending" ] || [ -L "$quarantine/server/repair-pending" ]; }; then
    move_entry "$quarantine" "$top" >&2 || echo "[repair] putting $quarantine back at $top failed" >&2
    daemon_lock=''
    end_if_repaired
  fi
  # the canonical path again, so a link the user made at ~/.damocles still reaches it; stage 1 refuses one not empty
  make_private_dir "$top" || echo "[repair] making $top again failed; the next connect makes it" >&2
else
  cat "$errors" >&2
  settle_worktrees 0
  fail_released quarantineFailed "$(os_reason "$errors" script),\"quarantine\":\"$(json_str "$quarantine")\""
fi
say '{"kind":"moved"}'
echo "[repair] moved $top to $quarantine" >&2
# the daemon lock and the default <install>'s lock moved with the folder, and a lock of that name in the fresh one is another
# stage's
daemon_lock=''
held_locks=$(printf '%s\n' "$held_locks" | grep -Fvx -- "$top/server/install.lock")
settle_worktrees 1
failed_install=''
while IFS= read -r install; do
  [ -n "$install" ] || continue
  if ! delete_versions "$install"; then failed_install=$install; fi
done <<INSTALLS
$installs
INSTALLS
release_install_locks
if [ -n "$failed_install" ]; then fail deleteFailed "\"quarantine\":\"$(json_str "$quarantine")\",\"installFolder\":\"$(json_str "$failed_install")\""; fi
say "{\"kind\":\"quarantined\",\"path\":\"$(json_str "$quarantine")\"}"
