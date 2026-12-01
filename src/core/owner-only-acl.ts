import { promises as fs } from 'node:fs';
import { runProcess } from './process-launcher';
import { windowsSystemTool } from './system-tools';

let sidRead: Promise<string> | undefined;

// The user's SID: a bare name resolves to a local account of the same name before the domain one.
function userSid(): Promise<string> {
  sidRead ??= (async () => {
    const { exit, stdout } = await runProcess({ file: windowsSystemTool('whoami'), args: ['/user', '/fo', 'csv', '/nh'], windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }, { timeoutMs: 30_000 });
    const sid = /"(S-1-[0-9-]+)"\s*$/.exec(stdout.toString('utf8').trim())?.[1];
    if (exit?.code !== 0 || sid === undefined) throw new Error(`whoami did not name the user's SID (exit ${String(exit?.code ?? 'none')})`);
    return sid;
  })();
  sidRead.catch(() => {
    sidRead = undefined;
  });
  return sidRead;
}

/** Replaces the ACL of `target` with one entry granting the user, by SID; /reset drops the explicit entries first. */
async function grantUserOnly(target: string, grant: string): Promise<void> {
  const sid = await userSid();
  for (const args of [[target, '/reset'], [target, '/inheritance:r', '/grant:r', `*${sid}:${grant}`]]) {
    const { exit } = await runProcess({ file: windowsSystemTool('icacls'), args, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }, { timeoutMs: 30_000 });
    if (exit?.code !== 0) throw new Error(`icacls ${args.slice(1).join(' ')} could not restrict ${target} to ${sid} (exit ${String(exit?.code ?? 'none')})`);
  }
}

/**
 * Replaces the folder's ACL with one entry granting the user, by SID, inherited by every file made inside it (Windows; a
 * no-op elsewhere). /reset drops the explicit entries first: a folder whose parent hands nothing down holds the creating
 * token's default DACL. Throws when either icacls run fails.
 */
export async function restrictToUser(folder: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await grantUserOnly(folder, '(OI)(CI)F');
}

/**
 * Makes an existing file readable and writable by the user alone: mode 0600 once any group or other bit is set, else
 * untouched (POSIX), or an ACL granting only the user, inheriting nothing (Windows, where `(OI)(CI)` on a file grants no one).
 * A missing file is left alone. Throws when the change fails.
 */
export async function makeOwnerOnly(file: string): Promise<void> {
  let mode: number;
  try {
    mode = (await fs.stat(file)).mode;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (process.platform === 'win32') await grantUserOnly(file, 'F');
  else if ((mode & 0o077) !== 0) await fs.chmod(file, 0o600);
}
