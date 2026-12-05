// Which Windows programs run on the msys2 runtime (msys-2.0.dll), the base of Git Bash's and MSYS2's programs.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const win32 = path.win32;
const RUNTIME = 'msys-2.0.dll';

/**
 * The folder holding the msys2 runtime `program` loads: its own, for Git's `bin\bash.exe` wrapper the `usr\bin` beside it, or
 * that of the program a Scoop shim's `.shim` file names; undefined when none is found.
 */
export async function msysRuntimeFolder(program: string): Promise<string | undefined> {
  const own = await runtimeBeside(program);
  if (own !== undefined) return own;
  const text = await fs.readFile(`${program.replace(/\.exe$/i, '')}.shim`, 'utf8').catch(() => undefined);
  const target = text === undefined ? undefined : shimTarget(text);
  return target === undefined ? undefined : runtimeBeside(target);
}

/** Whether a start of `program` here takes the launcher's `msysRuntime`: on Windows, a program on the msys2 runtime. */
export async function loadsMsysRuntime(program: string): Promise<boolean> {
  return process.platform === 'win32' && (await msysRuntimeFolder(program)) !== undefined;
}

async function runtimeBeside(program: string): Promise<string | undefined> {
  const folder = win32.dirname(program);
  for (const candidate of [folder, win32.join(win32.dirname(folder), 'usr', 'bin')]) {
    if (await fs.stat(win32.join(candidate, RUNTIME)).then((stat) => stat.isFile(), () => false)) return candidate;
  }
  return undefined;
}

/** The absolute `path` a Scoop shim's `.shim` text names, as the shim reads it. */
function shimTarget(text: string): string | undefined {
  const named = /^[ \t]*path[ \t]*=[ \t]*(.*?)[ \t]*\r?$/m.exec(text)?.[1]?.replace(/^"(.*)"$/, '$1');
  return named !== undefined && win32.isAbsolute(named) ? named : undefined;
}
