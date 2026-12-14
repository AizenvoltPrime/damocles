import { describe, it, expect } from 'vitest';
import { keyDownType } from '../key-dispatch';

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

describe('keyDownType', () => {
  it("keeps Chrome's page commands on Windows and Linux raw, so Chrome runs them after the page", () => {
    const commands: Array<[string, number, number]> = [
      ['F5', 116, 0], ['Shift+F5', 116, SHIFT], ['Ctrl+F5', 116, CTRL], ['Ctrl+R', 82, CTRL], ['Ctrl+Shift+R', 82, CTRL | SHIFT],
      ['Alt+Left', 37, ALT], ['Alt+Right', 39, ALT], ['Escape', 27, 0],
      ['Ctrl+=', 187, CTRL], ['Ctrl+Shift+=', 187, CTRL | SHIFT], ['Ctrl+NumpadAdd', 107, CTRL],
      ['Ctrl+-', 189, CTRL], ['Ctrl+Shift+-', 189, CTRL | SHIFT], ['Ctrl+NumpadSubtract', 109, CTRL],
      ['Ctrl+0', 48, CTRL], ['Ctrl+Numpad0', 96, CTRL],
      ['BrowserBack', 166, 0], ['BrowserForward', 167, 0], ['BrowserRefresh', 168, 0], ['Ctrl+BrowserRefresh', 168, CTRL],
      ['Shift+BrowserRefresh', 168, SHIFT], ['BrowserStop', 169, 0],
    ];
    for (const platform of ['win32', 'linux'] as const) {
      for (const [name, keyCode, modifiers] of commands) expect(`${name} ${keyDownType(keyCode, modifiers, platform)}`).toBe(`${name} rawKeyDown`);
    }
  });

  it("keeps Chrome's page commands on macOS raw", () => {
    const commands: Array<[string, number, number]> = [
      ['Cmd+R', 82, META], ['Cmd+Shift+R', 82, META | SHIFT], ['Cmd+[', 219, META], ['Cmd+]', 221, META],
      ['Cmd+Left', 37, META], ['Cmd+Right', 39, META], ['Escape', 27, 0],
      ['Cmd+=', 187, META], ['Cmd+Shift+=', 187, META | SHIFT], ['Cmd+-', 189, META], ['Cmd+0', 48, META], ['Cmd+Numpad0', 96, META],
      ['BrowserBack', 166, 0],
    ];
    for (const [name, keyCode, modifiers] of commands) expect(`${name} ${keyDownType(keyCode, modifiers, 'darwin')}`).toBe(`${name} rawKeyDown`);
  });

  it("sends Chrome's window commands and every other key as a plain keyDown", () => {
    const others: Array<[string, number, number]> = [
      ['F12', 123, 0], ['Ctrl+Shift+I', 73, CTRL | SHIFT], ['Ctrl+Shift+J', 74, CTRL | SHIFT], ['Ctrl+Shift+C', 67, CTRL | SHIFT],
      ['Ctrl+W', 87, CTRL], ['Ctrl+F4', 115, CTRL], ['Ctrl+T', 84, CTRL], ['Ctrl+N', 78, CTRL], ['Ctrl+H', 72, CTRL],
      ['Ctrl+U', 85, CTRL], ['Ctrl+Shift+B', 66, CTRL | SHIFT], ['F11', 122, 0], ['Alt+Home', 36, ALT], ['Shift+Escape', 27, SHIFT],
      ['Ctrl+Alt+R', 82, CTRL | ALT], ['ArrowLeft', 37, 0], ['Backspace', 8, 0], ['Ctrl+A', 65, CTRL],
      ['Cmd+R', 82, META], ['Cmd+Left', 37, META],
    ];
    for (const [name, keyCode, modifiers] of others) expect(`${name} ${keyDownType(keyCode, modifiers, 'win32')}`).toBe(`${name} keyDown`);
    for (const [name, keyCode, modifiers] of [['Ctrl+R', 82, CTRL], ['F5', 116, 0], ['Alt+Left', 37, ALT], ['Cmd+Option+I', 73, META | ALT]] as const) {
      expect(`${name} ${keyDownType(keyCode, modifiers, 'darwin')}`).toBe(`${name} keyDown`);
    }
  });
});
