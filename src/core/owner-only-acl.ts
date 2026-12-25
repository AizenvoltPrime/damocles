import { promises as fs } from 'node:fs';
import { runProcess } from './process-launcher';
import { windowsSystemTool } from './system-tools';

/** Runs an OS tool to its end: its exit code, null once it timed out or was killed, and what it printed. */
export type ToolRunner = (file: string, args: readonly string[]) => Promise<{ readonly code: number | null; readonly stdout: string }>;

/** A tool on the installed process launcher. */
export const launchedTool: ToolRunner = async (file, args) => {
  const { exit, stdout } = await runProcess({ file, args: [...args], windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }, { timeoutMs: 30_000 });
  return { code: exit?.code ?? null, stdout: stdout.toString('utf8') };
};

let sidRead: Promise<string> | undefined;

/** The user's SID, read once per process: a bare name resolves to a local account of the same name before the domain one. */
export function userSid(run: ToolRunner = launchedTool): Promise<string> {
  sidRead ??= (async () => {
    const { code, stdout } = await run(windowsSystemTool('whoami'), ['/user', '/fo', 'csv', '/nh']);
    const sid = /"(S-1-[0-9-]+)"\s*$/.exec(stdout.trim())?.[1];
    if (code !== 0 || sid === undefined) throw new Error(`whoami did not name the user's SID (exit ${String(code ?? 'none')})`);
    return sid;
  })();
  sidRead.catch(() => {
    sidRead = undefined;
  });
  return sidRead;
}

// SYSTEM's well-known SID
const SYSTEM_SID = 'S-1-5-18';

/** Replaces the ACL of `target` with the same grant for each SID and nobody else; /reset drops the explicit entries first. */
async function grantOnly(target: string, sids: readonly string[], grant: string, run: ToolRunner): Promise<void> {
  for (const args of [[target, '/reset'], [target, '/inheritance:r', '/grant:r', ...sids.map((sid) => `*${sid}:${grant}`)]]) {
    const { code } = await run(windowsSystemTool('icacls'), args);
    if (code !== 0) throw new Error(`icacls ${args.slice(1).join(' ')} could not restrict ${target} to ${sids.join(' and ')} (exit ${String(code ?? 'none')})`);
  }
}

/**
 * Replaces the folder's ACL with one entry granting the user, by SID, inherited by every file made inside it (Windows; a
 * no-op elsewhere). /reset drops the explicit entries first: a folder whose parent hands nothing down holds the creating
 * token's default DACL. Throws when either icacls run fails.
 */
export async function restrictToUser(folder: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await grantOnly(folder, [await userSid()], '(OI)(CI)F', launchedTool);
}

/**
 * Replaces the folder's ACL with the user's and SYSTEM's full control, by SID, inherited by everything made inside it, as the
 * Windows stages' New-DamoclesPrivateFolder gives a folder it makes (Windows; a no-op elsewhere). Throws when a tool fails.
 */
export async function restrictToUserAndSystem(folder: string, run: ToolRunner = launchedTool): Promise<void> {
  if (process.platform !== 'win32') return;
  await grantOnly(folder, [await userSid(run), SYSTEM_SID], '(OI)(CI)F', run);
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
  if (process.platform === 'win32') await grantOnly(file, [await userSid()], 'F', launchedTool);
  else if ((mode & 0o077) !== 0) await fs.chmod(file, 0o600);
}
