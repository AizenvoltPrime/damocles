// The desktop app's names and the userData folder Electron gives each by default (electron/shell/common/electron_paths.cc).
// scripts/migrate-design-folders.mjs runs on Node 18 without TypeScript and mirrors electronUserData; change both together.
import * as path from 'node:path';

/** The packaged app's name (`app.setName`), which names its default userData folder. */
export const DESKTOP_APP_NAME = 'damocles';
/** The unpackaged app's name: it never shares userData, the safeStorage key or the single-instance lock with an installed copy. */
export const DESKTOP_DEV_APP_NAME = 'damocles-dev';

/** The process whose environment Electron's folder is computed for. */
export interface UserDataPlace {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** Electron's own `app.getPath('appData')`, where an Electron process gave it; the platform rule otherwise. */
  readonly appData?: string;
}

/**
 * Electron's default userData for the app `name`: its appData folder joined with the name. Without `appData` it is the platform
 * rule: the roaming AppData folder on Windows (`APPDATA`, else that known folder's default `<home>\AppData\Roaming`),
 * `<home>/Library/Application Support` on macOS, and elsewhere an absolute `XDG_CONFIG_HOME`, else `<home>/.config`, since the
 * XDG spec ignores a relative one.
 */
export function electronUserData(name: string, { platform, env, home, appData }: UserDataPlace): string {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  return join(appData ?? platformAppData(platform, env, home), name);
}

function platformAppData(platform: NodeJS.Platform, env: UserDataPlace['env'], home: string): string {
  if (platform === 'win32') return env['APPDATA'] || path.win32.join(home, 'AppData', 'Roaming');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support');
  const xdg = env['XDG_CONFIG_HOME'];
  return xdg !== undefined && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.config');
}

/** The folder the desktop app writes its logs to in its userData. */
export function desktopLogsIn(userData: string): string {
  return path.join(userData, 'logs');
}
