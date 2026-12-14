// Chrome runs its window accelerators (DevTools, close tab, history, bookmark bar) only on a raw key-down, so every
// forwarded key-down is a plain keyDown except Chrome's page commands, which keep the page-first order of real Chrome.
// Keys are windowsVirtualKeyCode and CDP modifiers (Alt 1, Ctrl 2, Meta 4, Shift 8), as Chrome's accelerator table.
const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

const zoom = (primary: number): Array<[number, number]> => [
  [187, primary], [187, primary | SHIFT], [107, primary],
  [189, primary], [189, primary | SHIFT], [109, primary],
  [48, primary], [96, primary],
];

// Escape (stop, fullscreen exit) and the BrowserBack, BrowserForward, BrowserRefresh and BrowserStop keys.
const COMMON: Array<[number, number]> = [[27, 0], [166, 0], [167, 0], [168, 0], [168, CTRL], [168, SHIFT], [169, 0]];

const chordSet = (chords: Array<[number, number]>): Set<string> =>
  new Set([...COMMON, ...chords].map(([keyCode, modifiers]) => `${keyCode}:${modifiers}`));

const PAGE_COMMANDS_MAC = chordSet([
  [82, META], [82, META | SHIFT],
  [219, META], [221, META], [37, META], [39, META],
  ...zoom(META),
]);

const PAGE_COMMANDS = chordSet([
  [116, 0], [116, SHIFT], [116, CTRL], [82, CTRL], [82, CTRL | SHIFT],
  [37, ALT], [39, ALT],
  ...zoom(CTRL),
]);

/** The CDP type of a forwarded key-down; `platform` is the one Chrome runs on. */
export function keyDownType(keyCode: number, modifiers: number, platform: NodeJS.Platform): 'keyDown' | 'rawKeyDown' {
  const commands = platform === 'darwin' ? PAGE_COMMANDS_MAC : PAGE_COMMANDS;
  return commands.has(`${keyCode}:${modifiers}`) ? 'rawKeyDown' : 'keyDown';
}
