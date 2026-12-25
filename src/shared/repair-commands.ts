// The commands a ~/.damocles repair names for the user to run themselves, in the desktop app's pages and the VS Code extension.
// src/shared imports no core module, so these quote as core's quote.ts shellQuote and psQuote do.

// PowerShell also ends a single-quoted string at the typographic single quotes
const powerShellQuoted = (value: string): string => `'${value.replace(/['\u2018-\u201b]/g, (quote) => quote + quote)}'`;
const shQuoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Whether the path is a Windows one, whose command below is PowerShell's. */
export const isWindowsPath = (place: string): boolean => /^(?:[A-Za-z]:|\\)\\/.test(place);

/** A stage's or the OS's reason for the middle of a sentence, which ends with its own full stop; `none` when it gave none. */
export const reasonInSentence = (reason: string | number | undefined, none: string): string => String(reason ?? '').trim().replace(/\.+$/, '') || none;

/**
 * A command that ends the named processes on the host. PowerShell's kill takes comma-separated IDs, so a Windows host gets
 * taskkill, which runs the same in cmd and PowerShell; /F ends a process with no window. survivedKill: they outlived a SIGKILL,
 * which a plain kill would only weaken.
 */
export function endProcessesCommand(os: unknown, pids: readonly string[], survivedKill = false): string {
  return os === 'win32' ? `taskkill /F ${pids.map((pid) => `/PID ${pid}`).join(' ')}` : `kill ${survivedKill ? '-9 ' : ''}${pids.join(' ')}`;
}

/**
 * The command that reconnects the git worktree at place to its project and takes the repair's lock off, for the user to run once
 * its files are checked; PowerShell's form for a Windows path. With record, git's record of it in the project, its .git file is
 * first replaced by one that names that record, since one that names another record would send git's repair there; the stage
 * offers that only where no other account could have changed the worktree. Undefined when a path holds a character the stage
 * could not report.
 */
export function reconnectWorktreeCommand(project: string, place: string, record?: string): string | undefined {
  if ([project, place, record ?? ''].some((part) => part.includes('\uFFFD'))) return undefined;
  if (isWindowsPath(place)) {
    const [at, to, link] = [powerShellQuoted(project), powerShellQuoted(place), powerShellQuoted(`${place}\\.git`)];
    const reconnect = `git -C ${at} worktree repair ${to}; if ($?) { git -C ${at} worktree unlock ${to} }`;
    if (record === undefined) return reconnect;
    return `[IO.File]::Delete(${link}); if ($?) { [IO.File]::WriteAllText(${link}, ${powerShellQuoted(`gitdir: ${record.replaceAll('\\', '/')}`)} + [char]10) }; if ($?) { ${reconnect} }`;
  }
  const [at, to, link] = [shQuoted(project), shQuoted(place), shQuoted(`${place}/.git`)];
  const reconnect = `git -C ${at} worktree repair ${to} && git -C ${at} worktree unlock ${to}`;
  if (record === undefined) return reconnect;
  return `rm -f ${link} && printf 'gitdir: %s\\n' ${shQuoted(record)} > ${link} && ${reconnect}`;
}

/**
 * The command a worktree the repair left for review gets: the reconnect, after a .git file naming its own record for one whose
 * .git names another; none for one another account could change or whose record is another account's, nor without a project.
 */
export function reviewedWorktreeCommand(worktree: { readonly to: string; readonly project?: string; readonly record?: string } & ({ readonly state: 'reconnected' } | { readonly state: 'review'; readonly cause: string })): string | undefined {
  if (worktree.state !== 'review' || worktree.project === undefined) return undefined;
  if (worktree.cause === 'failed') return reconnectWorktreeCommand(worktree.project, worktree.to);
  if ((worktree.cause === 'changed' || worktree.cause === 'ambiguous') && worktree.record !== undefined) return reconnectWorktreeCommand(worktree.project, worktree.to, worktree.record);
  return undefined;
}

// The causes (core's FolderCause) that a change of the folder's own permissions does not lift; a view says what does.
const OTHER_FIX = ['leadsToHome', 'notEntered', 'toolMissing'] as const;

/** The cause when something else than the folder's permissions has to change first, else undefined. */
export const causeToFix = (cause: unknown): (typeof OTHER_FIX)[number] | undefined => OTHER_FIX.find((name) => name === cause);

/**
 * What closes this computer's folder to every other account by hand, one command a line: its top folder alone, whose mode or ACL
 * no path into it passes. None for a cause with another fix, nor on Windows: a grant there reaches an entry past the folder
 * (bypass traverse checking), and icacls passes a folder's change on to a file inside that has a second name elsewhere, so only
 * the repair's own pass, through each entry's handle, closes it. macOS' own chmod by its path: GNU's knows no -N.
 */
export function privateFolderCommands(folder: string, platform: string, cause?: unknown): string[] {
  if (platform === 'win32' || causeToFix(cause) !== undefined) return [];
  return [`chmod 700 ${shQuoted(folder)}`, ...(platform === 'darwin' ? [`/bin/chmod -N ${shQuoted(folder)}`] : [])];
}
