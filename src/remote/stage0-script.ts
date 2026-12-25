// The POSIX stage 0 every transport starts on its target: /bin/sh reads the length line, then exactly that many bytes, and
// evaluates them; it holds no single quote and carries no user data. dd comes from the system's folders, never the login PATH,
// which may name a folder another account could change.
export const POSIX_STAGE0_SCRIPT = 'IFS= read -r n; s=$(PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin dd bs=1 count="$n" 2>/dev/null); eval "$s"';
