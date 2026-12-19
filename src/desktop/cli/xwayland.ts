// docs/invariants.md "Desktop popups are the app's own window, not OS notifications".
// resources/linux/damocles-launcher repeats this switch and the DISPLAY test in sh.
export const XWAYLAND_SWITCH = '--ozone-platform=x11';

// Electron 45 reads no --ozone-platform-hint, so only --ozone-platform is a user's choice.
const OZONE_SWITCH = /^--ozone-platform(=|$)/;

/**
 * The switch a Linux launch adds before the user's own while DISPLAY is set. None without DISPLAY, since Electron exits at
 * startup with the switch and no X server, and none when the user named a platform.
 */
export function xwaylandSwitches(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, args: readonly string[]): string[] {
  return platform === 'linux' && (env['DISPLAY'] ?? '') !== '' && !args.some((arg) => OZONE_SWITCH.test(arg)) ? [XWAYLAND_SWITCH] : [];
}
