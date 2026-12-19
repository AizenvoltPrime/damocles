import { statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isEntryPoint } from './entry-point.ts';

// `node scripts/electron-builder-linux.ts <electron-builder build arguments>` runs electron-builder's build command with the
// packager hook that points the deb's and rpm's .desktop Exec at resources/linux/damocles-launcher; no electron-builder option
// sets the Exec program. configureBuildCommand, createYargs, wrap and FpmTarget's hook payload are internal API of
// electron-builder 26.15.7, which package.json pins exactly; re-check them when bumping it.

// electron-builder installs the app at /opt/${sanitizedProductName}, the binary named linux.executableName.
export const LINUX_APP_DIR = '/opt/Damocles';
export const LINUX_INSTALL_BINARY = `${LINUX_APP_DIR}/damocles`;
// linux.extraResources ships it beside app.asar
export const LINUX_LAUNCHER = `${LINUX_APP_DIR}/resources/linux/damocles-launcher`;

/** The .desktop file with its Exec program, the binary, replaced by the launcher; throws unless exactly one Exec runs the binary. */
export function launcherDesktopEntry(entry: string): string {
  const lines = entry.split('\n');
  const execs = lines.flatMap((line, index) => (line.startsWith('Exec=') ? [index] : []));
  const line = execs.length === 1 ? lines[execs[0]!]! : '';
  if (line !== `Exec=${LINUX_INSTALL_BINARY}` && !line.startsWith(`Exec=${LINUX_INSTALL_BINARY} `)) {
    throw new Error(`expected one Exec running ${LINUX_INSTALL_BINARY} in electron-builder's .desktop file, found ${execs.map((index) => lines[index]).join(', ') || 'none'}`);
  }
  lines[execs[0]!] = `Exec=${LINUX_LAUNCHER}${line.slice(`Exec=${LINUX_INSTALL_BINARY}`.length)}`;
  return lines.join('\n');
}

/** Throws unless the unpacked app fpm packs at LINUX_APP_DIR holds the launcher as a regular file of mode 0755. */
function checkUnpackedLauncher(fpmArgs: unknown[]): void {
  const mapping = `/=${LINUX_APP_DIR}`;
  const appDir = fpmArgs.find((arg): arg is string => typeof arg === 'string' && arg.endsWith(mapping));
  if (appDir === undefined) throw new Error(`electron-builder's fpm arguments map no app directory onto ${LINUX_APP_DIR}`);
  const launcher = join(appDir.slice(0, -mapping.length), LINUX_LAUNCHER.slice(LINUX_APP_DIR.length + 1));
  const stat = statSync(launcher, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error(`${launcher} is missing; run npm run build:desktop`);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o755) throw new Error(`${launcher} is not a regular file of mode 0755`);
}

/**
 * The packager hook, which FpmTarget calls with its fpm arguments and the .desktop file it wrote, before fpm packs the deb or
 * rpm. False lets the build go on; any other payload throws, so a changed electron-builder fails the build.
 */
export async function pointDesktopEntryAtLauncher(options: unknown): Promise<boolean> {
  const [fpmArgs, desktopFile]: unknown[] = Array.isArray(options) ? options : [];
  if (!Array.isArray(fpmArgs) || typeof desktopFile !== 'string' || !desktopFile.endsWith('.desktop')) {
    throw new Error('electron-builder called effectiveOptionComputed without the deb or rpm .desktop file');
  }
  checkUnpackedLauncher(fpmArgs);
  await writeFile(desktopFile, launcherDesktopEntry(await readFile(desktopFile, 'utf8')));
  return false;
}

if (isEntryPoint(import.meta.url)) {
  const { build: electronBuilderBuild, configureBuildCommand, createYargs } = await import('electron-builder/out/builder.js');
  const { wrap } = await import('electron-builder/out/cli/cli-util.js');
  // wrap loads electron-builder.env, logs a failure and sets the exit code as the CLI does for its build command
  const options = await configureBuildCommand(createYargs()).strict().parseAsync(process.argv.slice(2));
  const build = (args: object): Promise<string[]> => electronBuilderBuild({ ...args, effectiveOptionComputed: pointDesktopEntryAtLauncher });
  await wrap(build)(options);
}
