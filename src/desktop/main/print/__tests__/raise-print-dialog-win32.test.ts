import { describe, expect, it } from 'vitest';
import { findPrintDialog, raisePrintDialog, watchPrintDialog, windowsShowEvents, type ShowEvents, type User32 } from '../raise-print-dialog-win32';

interface FakeWindow {
  readonly hwnd: number;
  readonly pid: number;
  readonly owner?: number;
  // a child window's parent; a top-level window has none
  readonly parent?: number;
  readonly visible?: boolean;
  minimized?: boolean;
}

const HOST = 4242;

// `windows` may grow after the fake is made, as a dialog appears
function fakeUser32(windows: FakeWindow[], foregroundOk = true): User32 & { raised: number[]; restored: number[]; calls: number } {
  const byHwnd = { get: (hwnd: number) => windows.find((window) => window.hwnd === hwnd) };
  const raised: number[] = [];
  const restored: number[] = [];
  const fake = {
    raised,
    restored,
    // the calls that read a window: the top-level test, its owner, process and visibility
    calls: 0,
    nextTopLevel: (after: number) => {
      const topLevel = windows.filter((window) => window.parent === undefined);
      const at = after === 0 ? 0 : topLevel.findIndex((window) => window.hwnd === after) + 1;
      return topLevel[at]?.hwnd ?? 0;
    },
    isTopLevel: (hwnd: number) => {
      fake.calls++;
      return byHwnd.get(hwnd)?.parent === undefined;
    },
    owner: (hwnd: number) => {
      fake.calls++;
      return byHwnd.get(hwnd)?.owner ?? 0;
    },
    processOf: (hwnd: number) => {
      fake.calls++;
      return byHwnd.get(hwnd)?.pid ?? 0;
    },
    visible: (hwnd: number) => {
      fake.calls++;
      return byHwnd.get(hwnd)?.visible ?? true;
    },
    minimized: (hwnd: number) => byHwnd.get(hwnd)?.minimized ?? false,
    restore: (hwnd: number) => {
      restored.push(hwnd);
      byHwnd.get(hwnd)!.minimized = false;
    },
    toFront: (hwnd: number) => {
      raised.push(hwnd);
      return foregroundOk;
    },
  };
  return fake;
}

// Out-of-context show hooks whose events the test fires, as Windows delivers them on main's message loop.
function fakeShowEvents(refuse = false): ShowEvents & { live: () => number[]; fire: (hwnd: number, idObject?: number, idChild?: number) => void; installed: number } {
  const listeners = new Map<number, (hwnd: number, idObject: number, idChild: number) => void>();
  let next = 100;
  const fake = {
    installed: 0,
    hook: (listener: (hwnd: number, idObject: number, idChild: number) => void) => {
      if (refuse) return 0;
      fake.installed++;
      listeners.set(++next, listener);
      return next;
    },
    unhook: (hook: number) => listeners.delete(hook),
    live: () => [...listeners.keys()],
    fire: (hwnd: number, idObject = 0, idChild = 0) => {
      for (const listener of [...listeners.values()]) listener(hwnd, idObject, idChild);
    },
  };
  return fake;
}

describe('the print dialog on Windows', () => {
  it('is the visible window another process shows for the host\'s hidden window, as Windows 11\'s dialog is', () => {
    const user32 = fakeUser32([
      { hwnd: 10, pid: 1 },
      { hwnd: 20, pid: HOST, visible: false },
      { hwnd: 30, pid: 77, owner: 20 },
      { hwnd: 40, pid: 77 },
    ]);
    expect(findPrintDialog(user32, HOST)).toBe(30);
  });

  it('is the host\'s own visible window when the host shows the dialog itself', () => {
    const user32 = fakeUser32([{ hwnd: 10, pid: 1 }, { hwnd: 20, pid: HOST, visible: false }, { hwnd: 25, pid: HOST, owner: 20 }]);
    expect(findPrintDialog(user32, HOST)).toBe(25);
  });

  it('is none while nothing visible belongs to the host', () => {
    const user32 = fakeUser32([{ hwnd: 10, pid: 1 }, { hwnd: 20, pid: HOST, visible: false }, { hwnd: 30, pid: 77, owner: 10 }, { hwnd: 35, pid: 77, owner: 20, visible: false }]);
    expect(findPrintDialog(user32, HOST)).toBeUndefined();
  });

  it('stops walking a window list that never ends', () => {
    const user32 = { ...fakeUser32([]), nextTopLevel: () => 5, processOf: () => 1 };
    expect(findPrintDialog(user32, HOST)).toBeUndefined();
  });

  it('is restored when minimized and brought to the front, a restore being itself what brings Windows 11\'s dialog back', () => {
    const user32 = fakeUser32([{ hwnd: 20, pid: HOST, visible: false }, { hwnd: 30, pid: 77, owner: 20, minimized: true }], false);
    const logged: string[] = [];
    raisePrintDialog(HOST, (line) => logged.push(line), user32);
    expect(user32.restored).toEqual([30]);
    expect(user32.raised).toEqual([30]);
    expect(logged).toEqual([]);
  });

  it('logs, and raises nothing, when the dialog is not found or Windows refuses the foreground', () => {
    const missing = fakeUser32([{ hwnd: 20, pid: HOST, visible: false }]);
    const logged: string[] = [];
    raisePrintDialog(HOST, (line) => logged.push(line), missing);
    expect(missing.raised).toEqual([]);
    const refused = fakeUser32([{ hwnd: 20, pid: HOST, visible: false }, { hwnd: 30, pid: 77, owner: 20 }], false);
    raisePrintDialog(HOST, (line) => logged.push(line), refused);
    expect(refused.raised).toEqual([30]);
    expect(logged).toHaveLength(2);
  });
});

describe('the print dialog\'s first appearance on Windows', () => {
  const watch = (user32: User32 | undefined, events: ShowEvents | undefined, logged: string[], platform: NodeJS.Platform = 'win32') =>
    watchPrintDialog(HOST, (line) => logged.push(line), { platform, user32: () => user32, showEvents: () => events });
  // the host's hidden window, which owns the dialog
  const hidden: FakeWindow = { hwnd: 20, pid: HOST, visible: false };

  it('is brought to the front when the first window matching the dialog shows, and the hook goes', () => {
    const windows: FakeWindow[] = [{ hwnd: 10, pid: 1 }, hidden];
    const user32 = fakeUser32(windows);
    const events = fakeShowEvents();
    const logged: string[] = [];
    watch(user32, events, logged);
    expect(events.live()).toHaveLength(1);
    expect(user32.raised).toEqual([]);
    // Windows 11: explorer.exe's frame, which no host window owns, then its ProxyModalWindow, which the host's window owns
    windows.push({ hwnd: 30, pid: 77 }, { hwnd: 31, pid: 77, owner: 20 });
    events.fire(30);
    expect(user32.raised).toEqual([]);
    events.fire(31);
    expect(user32.raised).toEqual([31]);
    expect(events.live()).toEqual([]);
    events.fire(31);
    expect(user32.raised).toEqual([31]);
    expect(logged).toEqual(['[print] the print dialog appeared and was brought to the front']);
  });

  it('ignores another app\'s window, a hidden one, a child window and an object other than the window itself, reading no window for the last', () => {
    const windows: FakeWindow[] = [hidden];
    const user32 = fakeUser32(windows);
    const events = fakeShowEvents();
    watch(user32, events, []);
    windows.push({ hwnd: 40, pid: 77 }, { hwnd: 41, pid: 77, owner: 20, visible: false }, { hwnd: 42, pid: HOST, parent: 20 }, { hwnd: 43, pid: 77, owner: 20 });
    user32.calls = 0;
    // OBJID_CLIENT, and a child element of the window
    events.fire(43, -4, 0);
    events.fire(43, 0, 1);
    expect(user32.calls).toBe(0);
    for (const hwnd of [40, 41, 42]) events.fire(hwnd);
    expect(user32.raised).toEqual([]);
    expect(events.live()).toHaveLength(1);
    events.fire(43);
    expect(user32.raised).toEqual([43]);
  });

  it('brings forward a dialog that showed before the hook was in place, once, and leaves no hook', () => {
    const user32 = fakeUser32([hidden, { hwnd: 31, pid: 77, owner: 20 }]);
    const events = fakeShowEvents();
    const logged: string[] = [];
    watch(user32, events, logged);
    expect(user32.raised).toEqual([31]);
    expect(events.installed).toBe(1);
    expect(events.live()).toEqual([]);
  });

  it('logs one refusal when Windows refuses the foreground, and tries no more', () => {
    const windows: FakeWindow[] = [hidden];
    const user32 = fakeUser32(windows, false);
    const events = fakeShowEvents();
    const logged: string[] = [];
    watch(user32, events, logged);
    windows.push({ hwnd: 31, pid: 77, owner: 20 });
    events.fire(31);
    events.fire(31);
    expect(user32.raised).toEqual([31]);
    expect(events.live()).toEqual([]);
    expect(logged).toEqual(['[print] Windows refused to bring the print dialog to the front as it appeared, since Damocles was no longer the foreground app']);
  });

  it('removes its hook when stopped, once, raising nothing after', () => {
    const windows: FakeWindow[] = [hidden];
    const user32 = fakeUser32(windows);
    const events = fakeShowEvents();
    const stop = watch(user32, events, []);
    stop();
    stop();
    expect(events.live()).toEqual([]);
    windows.push({ hwnd: 31, pid: 77, owner: 20 });
    events.fire(31);
    expect(user32.raised).toEqual([]);
  });

  it('says once when Windows refuses the hook, and watches nothing', () => {
    const logged: string[] = [];
    const stop = watch(fakeUser32([hidden]), fakeShowEvents(true), logged);
    stop();
    expect(logged).toEqual(['[print] Windows refused a window hook, so the print dialog is not brought to the front as it appears']);
  });

  it('binds nothing and watches nothing off Windows', () => {
    let bound = false;
    const logged: string[] = [];
    for (const platform of ['darwin', 'linux'] as const) {
      watchPrintDialog(HOST, (line) => logged.push(line), {
        platform,
        user32: () => {
          bound = true;
          return undefined;
        },
        showEvents: () => {
          bound = true;
          return undefined;
        },
      })();
    }
    expect(bound).toBe(false);
    expect(logged).toEqual([]);
  });
});

// the hook's binding against the real user32, which no fake checks; Node runs no message loop, so no event arrives here
describe.runIf(process.platform === 'win32')('the window-show hook on Windows', () => {
  it('binds SetWinEventHook and UnhookWinEvent through koffi, and installs and removes a hook', () => {
    const logged: string[] = [];
    const events = windowsShowEvents((line) => logged.push(line));
    expect(events).toBeDefined();
    const hook = events!.hook(() => undefined);
    expect(hook).not.toBe(0);
    expect(events!.unhook(hook)).toBe(true);
    expect(events!.unhook(hook)).toBe(false);
    expect(logged).toEqual([]);
  });

  it('watches a pid no process has and leaves no hook when stopped', () => {
    const logged: string[] = [];
    // process ids are multiples of 4
    const stop = watchPrintDialog(1, (line) => logged.push(line));
    stop();
    expect(logged).toEqual([]);
  });
});
