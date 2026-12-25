# shellcheck shell=sh
# Make private's stage on a POSIX target, run as stage 0 runs stage 1, for a ~/.damocles other accounts could only read
# (docs/invariants.md "Make private repairs"). Stdout carries only say()'s status lines. Everything above "BEGIN MAIN" only
# defines; the tests source that part and call the functions.
# BEGIN PARAMETERS
D_SECRETS=''
D_INSTALL_FOLDER=''
# END PARAMETERS

# privatize.ts MAX_NAMED_PER_ENTRY
MAX_NAMED_PER_ENTRY=60
# the log names at most this many entries the stage could not change
MAX_LOGGED_ERRORS=20
tilde='~'
# what reads the provider names of pi's auth.json: its top-level keys whose value is an oauth or api_key credential
AUTH_PROVIDERS_JS='const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const[k,v]of Object.entries(a))if(v&&typeof v==="object"&&(v.type==="oauth"||v.type==="api_key"))console.log(v.type+"\t"+k)'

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

# Whether another account may read a file at or below $1, judged without following a link: a read bit for other or for a
# group that is not the user's private group ($ex_gid), or an ACL entry granting read to an account but the user and that
# group. A link counts, since what it reaches is not made private. The folders above $1 are not considered.
readable_by_others() {
  if [ -L "$1" ]; then return 0; fi
  if [ -n "$ex_gid" ]; then
    ex_mode=$(find "$1" -xdev -type f \( -perm -004 -o \( -perm -040 ! -group "$ex_gid" \) \) -print 2>/dev/null | head -n 1)
  else
    ex_mode=$(find "$1" -xdev -type f \( -perm -004 -o -perm -040 \) -print 2>/dev/null | head -n 1)
  fi
  [ -z "$ex_mode" ] || return 0
  if [ "$(uname -s)" = Darwin ]; then
    # shellcheck disable=SC2012 # ls -le is the only reader of a macOS ACL
    [ -n "$(find "$1" -xdev -type f -exec ls -leT {} + 2>/dev/null | darwin_acl_findings "$(id -un)" | head -n 1)" ]
  elif command -v getfacl >/dev/null 2>&1; then
    getfacl -R -s -P -p "$1" 2>/dev/null | linux_acl_findings "$(id -un)" "$ex_group" | while IFS= read -r ex_line; do
      ex_verdict=${ex_line%%"$ex_tab"*}; ex_rest=${ex_line#*"$ex_tab"}
      ex_kind=${ex_rest%%"$ex_tab"*}; ex_rest=${ex_rest#*"$ex_tab"*"$ex_tab"}
      ex_name=${ex_rest%%"$ex_tab"*}
      ex_path=${ex_rest#*"$ex_tab"}
      if [ "$ex_verdict" = N ] || { [ "$ex_kind" = group ] && [ -n "$ex_group" ] && [ "$ex_name" = "$ex_group" ]; }; then continue; fi
      if [ -f "$ex_path" ] && [ ! -L "$ex_path" ]; then
        echo found
        break
      fi
    done | grep -q found
  else
    # GNU ls marks an ACL by a + after the mode, whose group bits are then its mask
    # shellcheck disable=SC2012
    find "$1" -xdev -type f -perm -040 -exec ls -ldn {} + 2>/dev/null | grep -q '^....r.....+'
  fi
}

# The secret-holding entries of D_SECRETS (`<kind>:<relative path>`, ;-separated) another account may read, as
# `<secret kind>\t<relative entry>` lines, judged before any change: each Damocles SSH private key, pi's sign-in file with the
# names starting with its own, each MCP authorization, browser profile and config file. A name that would split its line is left.
find_exposed() {
  printf '%s\n' "$D_SECRETS" | tr ';' '\n' | while IFS=: read -r fe_kind fe_path; do
    [ -n "$fe_kind" ] || continue
    fe_entry="$data/$fe_path"
    case "$fe_kind" in
      sshKeys)
        if [ -L "$fe_entry" ]; then printf 'sshKey%s%s\n' "$ex_tab" "$fe_path"; continue; fi
        for fe_key in "$fe_entry"/id_ed25519*; do
          case "$fe_key" in *.pub) continue ;; esac
          if { [ -f "$fe_key" ] || [ -L "$fe_key" ]; } && readable_by_others "$fe_key"; then exposed_line sshKey "$fe_path/${fe_key##*/}"; fi
        done
        ;;
      piAuth)
        for fe_file in "$fe_entry"*; do
          if { [ -e "$fe_file" ] || [ -L "$fe_file" ]; } && readable_by_others "$fe_file"; then
            printf 'piAuth%s%s\n' "$ex_tab" "$fe_path"
            break
          fi
        done
        ;;
      mcpOAuth | browserProfiles)
        fe_secret=mcp
        if [ "$fe_kind" = browserProfiles ]; then fe_secret=browserProfile; fi
        if [ -L "$fe_entry" ]; then printf '%s%s%s\n' "$fe_secret" "$ex_tab" "$fe_path"; continue; fi
        for fe_child in "$fe_entry"/* "$fe_entry"/.[!.]* "$fe_entry"/..?*; do
          if { [ -e "$fe_child" ] || [ -L "$fe_child" ]; } && readable_by_others "$fe_child"; then exposed_line "$fe_secret" "$fe_path/${fe_child##*/}"; fi
        done
        ;;
      browserProfile)
        if { [ -e "$fe_entry" ] || [ -L "$fe_entry" ]; } && readable_by_others "$fe_entry"; then printf 'browserProfile%s%s\n' "$ex_tab" "$fe_path"; fi
        ;;
      configFile)
        if { [ -e "$fe_entry" ] || [ -L "$fe_entry" ]; } && readable_by_others "$fe_entry"; then printf 'configTokens%s%s\n' "$ex_tab" "$fe_path"; fi
        ;;
    esac
  done
}

# find_exposed's line for secret kind $1 at relative entry $2, unless secret_entry_ok refuses the entry.
exposed_line() {
  if secret_entry_ok "$2"; then
    printf '%s%s%s\n' "$1" "$ex_tab" "$2"
  else
    echo "[privatize] leaving an entry of $1 whose name holds a line break or tab" >&2
  fi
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

# The text of the file $1.
auth_text() {
  cat "$1" 2>/dev/null
}

# The provider lines (`<oauth|api_key>\t<id>`) of pi's auth.json $1, read with an installed server's own Node from <install>
# $2, only one no other account could have changed or put in place: the program, no link, and every folder from it up to the root
# this user's or root's, with no group or other write but a sticky folder's and no ACL entry granting another account write; 1
# when no Node read it.
auth_providers() {
  for ap_node in "$2"/*/node/node; do
    ap_version=${ap_node%/node/node}
    if [ -L "$ap_node" ] || ! node_chain_closed "$ap_node"; then continue; fi
    if [ -x "$ap_node" ] && [ -f "$ap_version/server-package.json" ]; then
      if ap_out=$("$ap_node" -e "$AUTH_PROVIDERS_JS" "$1" </dev/null 2>/dev/null); then
        printf '%s\n' "$ap_out" | LC_ALL=C grep -E "^(oauth|api_key)${ex_tab}[a-z0-9][a-z0-9._-]{0,63}\$"
        return 0
      fi
    fi
  done
  return 1
}

# Whether no account but this one and root can change the file $1 or a folder above it, its folders' links followed, or put
# another in their place: owner, group or other write (a sticky folder's excepted above the file), and an ACL entry granting write.
node_chain_closed() {
  nc_dir=$(canonical "$(dirname "$1")")
  [ -n "$nc_dir" ] || return 1
  set -- "$nc_dir/$(basename "$1")"
  while :; do
    set -- "$@" "$nc_dir"
    [ "$nc_dir" != / ] || break
    nc_dir=$(dirname "$nc_dir")
  done
  [ -z "$(find "$@" -maxdepth 0 \( \( ! -user "$(id -u)" ! -user 0 \) -o \( \( -perm -002 -o -perm -020 \) ! \( -type d -perm -1000 \) \) \) 2>/dev/null)" ] || return 1
  if [ "$(uname -s)" = Darwin ]; then
    # shellcheck disable=SC2012 # ls -le is the only reader of a macOS ACL
    ! ls -ldeT "$@" 2>/dev/null | darwin_acl_findings "$(id -un)" | grep -q '^W'
  elif command -v getfacl >/dev/null 2>&1; then
    ! getfacl -s -P -p "$@" 2>/dev/null | linux_acl_findings "$(id -un)" '' | grep -q '^W'
  fi
}

# Deletes entry $1 itself: a link as a link, never what it reaches; 1 when something of it stays.
remove_secret() {
  if [ -L "$1" ]; then rm -f "$1" >&2; else rm -rf "$1" >&2; fi
  [ ! -e "$1" ] && [ ! -L "$1" ]
}

# Says that an item is gone, or a config file's tokens were readable ($1 exposed), or that it stayed ($1 kept): secret kind $2,
# relative entry $3, provider $4 when it has one.
say_item() {
  si_provider=''
  if [ -n "${4:-}" ]; then si_provider=",\"provider\":\"$(json_str "$4")\""; fi
  say "{\"kind\":\"$1\",\"secret\":\"$2\",\"entry\":\"$(json_str "$3")\"$si_provider}"
}

# say_item for an item that is gone or stayed: past MAX_NAMED_PER_ENTRY of either of one entry of D_SECRETS, that entry itself is named
# once for the rest.
say_secret() {
  case ";$D_SECRETS;" in *":$3;"*) ss_entry=$3 ;; *) ss_entry=${3%/*} ;; esac
  ss_named=$(printf '%s' "$named" | grep -Fxc -- "$1 $ss_entry")
  [ "$ss_named" -le "$MAX_NAMED_PER_ENTRY" ] || return 0
  named="$named$1 $ss_entry
"
  if [ "$ss_named" -lt "$MAX_NAMED_PER_ENTRY" ]; then
    say_item "$@"
  else
    case "$2" in signIn | apiKey) ss_secret=piAuth ;; *) ss_secret=$2 ;; esac
    say_item "$1" "$ss_secret" "$ss_entry"
  fi
}

# Deletes each entry $kept lists, what earlier runs could not, then each $exposed lists, and says of each whether it is gone; pi's
# sign-in file names its providers, read before it goes, and nothing when it holds no credential. A config file is only named. $stays
# then lists those that stayed.
delete_exposed() {
  stays=''
  # a full temporary folder takes the file and not its text, and not every shell's printf says so
  if ! de_items=$(printf '%s\n%s\n' "$kept" "$exposed" | LC_ALL=C awk '$0 != "" && !seen[$0]++') \
    || ! printf '%s\n' "$de_items" > "$items" || [ "$(cat "$items")" != "$de_items" ]; then
    echo "[privatize] writing the list of secrets to a temporary file failed" >&2
    fail notMadePrivate "$(folder_reason '' script)"
  fi
  [ -n "$de_items" ] || return 0
  while IFS="$ex_tab" read -r de_kind de_path; do
    de_entry="$data/$de_path"
    if [ "$de_kind" = configTokens ]; then
      echo "[privatize] $de_entry, which stays, could be read by other accounts" >&2
      say_secret exposed configTokens "$de_path"
      continue
    fi
    if ! secret_entry_ok "$de_path"; then
      echo "[privatize] not deleting '$de_path', which is no secret entry" >&2
      continue
    fi
    de_providers=''
    de_none=0
    set -- "$de_entry"
    case "$de_kind" in
      # the public half is no secret, so the key alone decides; beside a link at the folder of keys itself it is none of Damocles'
      sshKey) if secret_entry_ok "$de_path.pub"; then remove_secret "$de_entry.pub" || echo "[privatize] $de_entry.pub could not be deleted" >&2; fi ;;
      piAuth)
        # an earlier run listed the sign-in file only while it could hold a credential, whatever it holds now
        if ! printf '%s\n' "$kept" | grep -Fqx -- "$de_kind$ex_tab$de_path" && no_credentials "$de_entry"; then
          de_none=1
        elif [ -f "$de_entry" ] && [ ! -L "$de_entry" ]; then
          de_providers=$(auth_providers "$de_entry" "$install") || de_providers=''
        fi
        set -- "$de_entry"*
        ;;
    esac
    # an earlier run named the entry of a folder of secrets for the link or file that stood there; in a folder that is there by now each
    # secret is judged on its own (find_exposed)
    if [ -d "$de_entry" ] && [ ! -L "$de_entry" ]; then
      case ";$D_SECRETS;" in *";sshKeys:$de_path;"* | *";mcpOAuth:$de_path;"* | *";browserProfiles:$de_path;"*) set -- ;; esac
    fi
    echo "[privatize] deleting $de_entry, which other accounts could read" >&2
    de_state=exposed
    for de_file in "$@"; do
      if remove_secret "$de_file"; then continue; fi
      echo "[privatize] $de_file could not be deleted" >&2
      de_state=kept
    done
    # nothing to revoke, and one that stays is closed with the rest
    [ "$de_none" = 0 ] || continue
    if [ "$de_state" = kept ]; then
      stays="$stays$de_kind$ex_tab$de_path
"
    fi
    if [ -z "$de_providers" ]; then
      say_secret "$de_state" "$de_kind" "$de_path"
      continue
    fi
    # no pipe: what say_secret counts would end with its subshell
    while IFS="$ex_tab" read -r de_type de_provider; do
      if [ "$de_type" = oauth ]; then de_type=signIn; else de_type=apiKey; fi
      say_secret "$de_state" "$de_type" "$de_path" "$de_provider"
    done <<PROVIDERS
$de_providers
PROVIDERS
  done < "$items"
}

# Lists $stays in a new file of the server folder, made when missing, for every later run; 1 when it cannot, with the reason in $errors.
list_kept() {
  if [ ! -d "$top/server" ]; then mkdir -m 700 "$top/server" 2>"$errors" || return 1; fi
  listed=$(mktemp "$top/server/.kept-XXXXXX" 2>"$errors") || return 1
  # read back, since a full disk takes the file and not its text
  { printf '%s' "$stays" > "$listed" && [ "$(cat "$listed")" = "$(printf '%s' "$stays")" ] && mv -f "$listed" "$top/server/repair-kept-${listed##*-}"; } 2>"$errors"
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

# BEGIN MAIN
umask 077
# the system's own programs: PATH is the user's, and may name a folder another account could change; so may the temporary folder,
# cd's search path and grep's options; the rest changes what ls and getfacl print
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin
export PATH
unset TMPDIR CDPATH GREP_OPTIONS POSIXLY_CORRECT CLICOLOR CLICOLOR_FORCE COLORTERM QUOTING_STYLE
ex_tab=$(printf '\t')
data="$HOME/.damocles"
named=''
items=''
errors=''
listed=''
trap 'rm -f "$items" "$errors" "$listed"' EXIT
# dash and BusyBox ash run no EXIT trap for a signal that ends them; PIPE is a dropped connection's, which every later write
# would raise again
trap 'trap "" TERM HUP PIPE; exit 143' TERM HUP PIPE
command -v find >/dev/null 2>&1 || fail notMadePrivate "$(folder_reason find toolMissing)"
top=$(canonical "$data")
if [ -z "$top" ]; then
  # one this user cannot enter is not private to this user
  if [ -e "$data" ] || [ -L "$data" ]; then fail notMadePrivate "$(folder_reason "$(owner_behind "$data")" notEntered)"; fi
  say '{"kind":"privated"}'
  exit 0
fi
if ! classify_damocles_home "$data"; then
  echo "[privatize] classifying $top did not finish, so another account may have changed something in it" >&2
  fail notMadePrivate "$(folder_reason '' script)"
fi
if [ "$exposure" = write ]; then
  fail needsFullRepair "\"folder\":\"$(json_str "$data")\",\"exposure\":\"write\",\"entry\":\"$(json_str "$ev_entry")\",\"access\":\"$ev_access\",\"whoKind\":\"$ev_who_kind\",\"whoName\":\"$(json_str "$ev_who_name")\",\"acl\":$ev_acl,\"sshKeys\":$ssh_keys"
fi
if [ -n "$exposure" ]; then echo "[privatize] $ev_entry could be read by $ev_who_kind $ev_who_name (acl $ev_acl)" >&2; fi
user=$(id -un)
install=$(install_dir "$D_INSTALL_FOLDER" "$user")
ex_gid=$(private_gid)
ex_group=''
if [ -n "$ex_gid" ]; then ex_group=$user; fi
exposed=$(find_exposed)
# what earlier runs could not delete, which nothing shows exposed any more; read after that look, since a run beside this one lists its
# own before it closes them
set -- "$top"/server/repair-kept-*
kept=$(cat "$@" 2>/dev/null)
if ! items=$(mktemp) || ! errors=$(mktemp); then
  echo "[privatize] making a temporary file failed" >&2
  fail notMadePrivate "$(folder_reason '' script)"
fi
# exposed entries go before the chmod: a failure below still names them, and a later run would find them private
delete_exposed
if [ "$stays" != "${kept:+$kept
}" ]; then
  if [ -n "$stays" ] && ! list_kept; then
    echo "[privatize] listing what stays in $top/server failed, so nothing is closed and the next run finds it exposed again" >&2
    cat "$errors" >&2
    fail notMadePrivate "$(os_reason "$errors" script)"
  fi
  rm -f "$@"
fi

echo "[privatize] closing every folder and every file with one name in $top" >&2
# no link is followed and no file with a second name is changed: that name may lie outside, as a package store's does
find "$top" -xdev \( -type d -o \( -type f -links 1 \) \) -exec chmod go-rwx {} + 2>"$errors"
if [ "$(uname -s)" = Darwin ]; then
  find "$top" -xdev \( -type d -o \( -type f -links 1 \) \) -exec chmod -N {} + 2>>"$errors"
elif command -v setfacl >/dev/null 2>&1; then
  # the chmod already masked every ACL entry, so a failure here leaves the folder private
  find "$top" -xdev \( -type d -o \( -type f -links 1 \) \) -exec setfacl -b {} + 2>>"$errors" || echo "[privatize] removing ACL entries failed; the modes mask them" >&2
fi
# an entry inside that could not be changed, as one of root's, lies behind the closed top
head -n "$MAX_LOGGED_ERRORS" "$errors" >&2
# stage 1 takes neither the top nor its server folder unless it is private
for folder in "$top" "$top/server"; do
  if { [ ! -e "$folder" ] && [ ! -L "$folder" ]; } || folder_private "$folder"; then continue; fi
  # the folder's own reason, which those of the entries inside may hide; what a link reaches is never changed
  if [ -L "$folder" ]; then : > "$errors"; else { chmod go-rwx "$folder"; if [ "$(uname -s)" = Darwin ]; then chmod -N "$folder"; fi; } 2>"$errors"; fi
  fail notMadePrivate "$(os_reason "$errors" stillOpen)"
done
if [ -n "$stays" ]; then fail notDeleted; fi
say '{"kind":"privated"}'
