// Creates ~/.damocles as the user's alone (D8, D10, D21), before anything makes it with the default mode or an inherited ACL.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { DAMOCLES_HOME_DIR } from '../paths';
import { launchedTool, restrictToUserAndSystem, type ToolRunner } from '../owner-only-acl';
import { macosAclTool, posixToolAsync } from '../system-tools';

export interface CreateHomeOptions {
  readonly folder?: string;
  // the process launcher's, unless the caller installs none (the `damocles` command)
  readonly run?: ToolRunner;
  readonly log?: (line: string) => void;
  readonly platform?: NodeJS.Platform;
}

// the homes this process made that held an entry at once: an account an inherited ACL let in put it there
const filled = new Set<string>();

/**
 * Whether this process found another account's entry in the ~/.damocles it had just made, which the folder's own permissions do
 * not show; the launch check then marks the folder for the processes that did not make it.
 */
export const homeFilledAtCreation = (folder: string): boolean => filled.has(folder);

export const forgetFilledHome = (folder: string): void => void filled.delete(folder);

/**
 * Makes a missing ~/.damocles for this user alone, and leaves an existing one, or a link there, as it is. The 0700 mode is
 * enough where nothing is inherited; an inherited ACL goes at once: `chmod -N` on macOS, where mode bits do not mask its allow
 * entries; `setfacl -b` where Linux has it, harmless to miss, since 0700 masks them; and on Windows the ACL of the user and
 * SYSTEM. Never throws: a failed step is logged, and the launch check reports the folder.
 */
export async function ensurePrivateDamoclesHome(options: CreateHomeOptions = {}): Promise<void> {
  const { folder = DAMOCLES_HOME_DIR, run = launchedTool, log = () => undefined, platform = process.platform } = options;
  try {
    await fs.mkdir(folder, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') log(`[home] making ${folder} failed: ${errorText(err)}`);
    return;
  }
  try {
    if (platform === 'win32') await restrictToUserAndSystem(folder, run);
    else if (platform === 'darwin') await runChecked(run, macosAclTool('chmod'), ['-N', folder]);
    else {
      const setfacl = await posixToolAsync('setfacl');
      if (setfacl !== undefined) await runChecked(run, setfacl, ['-b', folder]);
    }
  } catch (err) {
    log(`[home] removing the inherited ACL of ${folder} failed: ${errorText(err)}`);
  }
  const entries: string[] = [];
  for (const entry of await fs.readdir(folder).catch(() => [])) if (platform === 'win32' || (await isAnothers(path.join(folder, entry)))) entries.push(entry);
  if (entries.length === 0) return;
  filled.add(folder);
  log(`[home] ${folder} held ${entries.slice(0, 5).join(', ')} right after it was made`);
}

// On macOS and Linux an entry of this user's own is another Damocles process's that started with this one.
const isAnothers = (file: string): Promise<boolean> => fs.lstat(file).then(({ uid }) => uid !== process.getuid?.(), () => false);

async function runChecked(run: ToolRunner, file: string, args: readonly string[]): Promise<void> {
  const { code } = await run(file, args);
  if (code !== 0) throw new Error(`${file} ${args[0]} exited with ${String(code)}`);
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
