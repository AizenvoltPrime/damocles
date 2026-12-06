// The app's own command line flags. A damocles:// link is untrusted text the OS appends to the registered command, so every
// flag is read only before the end-of-options marker that command puts ahead of the link (docs/invariants.md "Desktop
// packaging and updates").
import { fileURLToPath } from 'node:url';
import { COMMAND_LINE_SWITCH } from '../cli/cli-protocol';
import { bundleKindOfFile } from '../../shared/types/bundles';
import { SAFE_THEME_FLAG } from './themes/appearance';
import { isThemeLinkArg } from '../../shared/themes/theme-links';

// Must equal the argument registerThemeLinkScheme passes and the command build/win/installer.nsh compares.
export const END_OF_OPTIONS = '--';

/** The arguments a flag may be read from: those before the first `--`. */
export function optionArgs(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf(END_OF_OPTIONS);
  return end === -1 ? argv : argv.slice(0, end);
}

/** The arguments after the first `--`, where the registered command puts a link; undefined without the marker. */
export function operandArgs(argv: readonly string[]): readonly string[] | undefined {
  const end = argv.indexOf(END_OF_OPTIONS);
  return end === -1 ? undefined : argv.slice(end + 1);
}

/** `<flag> <value>` or `<flag>=<value>`. */
function flagValue(argv: readonly string[], flag: string): string | undefined {
  const options = optionArgs(argv);
  for (let index = 0; index < options.length; index++) {
    const arg = options[index]!;
    if (arg === flag) return options[index + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

const USER_DATA_DIR_FLAG = '--user-data-dir';
const CRASH_REPORTER_DIRECTORY_FLAG = '--crash-reporter-directory';
// the flags flagValue reads, whose value may be the next argument
const VALUE_FLAGS: readonly string[] = [USER_DATA_DIR_FLAG, CRASH_REPORTER_DIRECTORY_FLAG];

/** `--user-data-dir <path>` or `--user-data-dir=<path>`. */
export function parseUserDataDir(argv: readonly string[]): string | undefined {
  return flagValue(argv, USER_DATA_DIR_FLAG);
}

/** `--crash-reporter-directory <folder>`, VS Code's flag: the existing folder Electron writes every process's minidumps to, uploading none. */
export function parseCrashReporterDirectory(argv: readonly string[]): string | undefined {
  return flagValue(argv, CRASH_REPORTER_DIRECTORY_FLAG);
}

const CLI_PATH_FLAG = '--cli-path';

/** `--cli-path add|remove`, which the Windows installer and uninstaller run; invalid for any other value, undefined without one. */
export function parseCliPathAction(argv: readonly string[]): 'add' | 'remove' | 'invalid' | undefined {
  const options = optionArgs(argv);
  const at = options.indexOf(CLI_PATH_FLAG);
  if (at === -1) return undefined;
  const action = options[at + 1];
  return action === 'add' || action === 'remove' ? action : 'invalid';
}

/** Whether this run starts with the Damocles theme (`--damocles-safe-theme`). */
export function isSafeThemeLaunch(argv: readonly string[]): boolean {
  return optionArgs(argv).includes(SAFE_THEME_FLAG);
}

/**
 * The arguments a relaunch passes on: the launch's own, without those that act once. A link, a bundle file, a damocles
 * command's request and the safe start flag would each act again in the next process; any other flag, and the value after a
 * flag that takes one, stays whatever it ends in.
 */
export function relaunchArgs(argv: readonly string[]): string[] {
  const args = optionArgs(argv).slice(1);
  return args.filter((arg, at) => {
    if (arg === SAFE_THEME_FLAG || arg.startsWith(`${COMMAND_LINE_SWITCH}=`)) return false;
    if (arg.startsWith('-') || VALUE_FLAGS.includes(args[at - 1] ?? '')) return true;
    return !isThemeLinkArg(arg) && bundleKindOfFile(arg) === undefined && openedFileOf(arg) === undefined;
  });
}

/**
 * The file an argument names when its name has a bundle extension: the argument as written, or the path of a `file:` URL,
 * which a Linux desktop entry's %U may pass. Only a candidate: the bundle path rule checks it before any use.
 */
export function openedFileOf(arg: string): string | undefined {
  let candidate = arg;
  if (/^file:/i.test(arg)) {
    try {
      candidate = fileURLToPath(arg);
    } catch (err) {
      // a file: URL naming another host or holding an encoded separator names no local file
      if (err instanceof TypeError) return undefined;
      throw err;
    }
  }
  return bundleKindOfFile(candidate) === undefined ? undefined : candidate;
}

/** The files a first launch's or a second instance's command line asks to open: every argument after the executable, either side of `--`. */
export function openedFileArgs(argv: readonly string[]): string[] {
  return argv.slice(1).flatMap((arg) => {
    const file = openedFileOf(arg);
    return file === undefined ? [] : [file];
  });
}

export interface LinkSchemeRun {
  readonly platform: NodeJS.Platform;
  readonly packaged: boolean;
  readonly argv: readonly string[];
  // an uninstaller sits beside the executable, which only the installer puts there; read only for a packaged Windows run
  readonly installed: () => Promise<boolean>;
}

/**
 * Whether this run registers the damocles:// scheme for its own executable: only the installed Windows app on its own user
 * data folder. An unpacked build and a run with `--user-data-dir` never take the scheme from the installed app.
 */
export async function registersLinkScheme(run: LinkSchemeRun): Promise<boolean> {
  return run.platform === 'win32' && run.packaged && parseUserDataDir(run.argv) === undefined && (await run.installed());
}
