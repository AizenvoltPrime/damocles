// Where a command another user runs finds its home (`sudo -u`, `su`, `runuser`): the system's user database, read as passwd(5) lays it out.

/** The user database the gate reads homes from; none on Windows, whose `sudo` runs the command as the same user. */
export function userDatabase(): string | undefined {
  return process.platform === 'win32' ? undefined : '/etc/passwd';
}

/** The uid and home of `user` (a name, or `#uid` as sudo takes it) in passwd(5) text; undefined when no line names it. */
export function userIn(database: string, user: string): { readonly uid: string; readonly home: string } | undefined {
  for (const line of database.split('\n')) {
    const [name, , uid, , , ...rest] = line.replace(/\r$/, '').split(':');
    // the shell is the last field, so a home spelled with a drive's colon stays whole
    const home = rest.slice(0, -1).join(':');
    if (uid === undefined || rest.length < 2 || home === '') continue;
    if (user.startsWith('#') ? uid === user.slice(1) : name === user) return { uid, home };
  }
  return undefined;
}
