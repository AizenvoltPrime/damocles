// Brings the print host's dialog to the front on Windows, as it first appears and at a second Print. The dialog belongs to
// the print host's hidden window, and on Windows 11 another process (explorer.exe) shows it, so the host cannot raise it;
// main can, because Windows lets the foreground process, which main is from the user's click on Print, set the foreground
// window.

import { koffi } from '../platform/koffi';

/** The user32 calls the search and the raise need, by window handle. */
export interface User32 {
  // the top-level window after `after` in z-order, 0 for the first; 0 past the last
  nextTopLevel(after: number): number;
  isTopLevel(hwnd: number): boolean;
  owner(hwnd: number): number;
  processOf(hwnd: number): number;
  visible(hwnd: number): boolean;
  minimized(hwnd: number): boolean;
  restore(hwnd: number): void;
  toFront(hwnd: number): boolean;
}

/** An out-of-context EVENT_OBJECT_SHOW hook on main's thread, whose message loop delivers its events; main's own windows are skipped. */
export interface ShowEvents {
  // 0 when Windows refused the hook
  hook(listener: (hwnd: number, idObject: number, idChild: number) => void): number;
  // false when the hook was already removed
  unhook(hook: number): boolean;
}

export interface PrintDialogWatchDeps {
  readonly platform: NodeJS.Platform;
  readonly user32: () => User32 | undefined;
  readonly showEvents: () => ShowEvents | undefined;
}

// GetWindow's GW_OWNER, ShowWindow's SW_RESTORE and GetAncestor's GA_ROOT
const GW_OWNER = 4;
const SW_RESTORE = 9;
const GA_ROOT = 2;
// winuser.h: the event, the window itself as the event's object, and the flags of an out-of-context hook
const EVENT_OBJECT_SHOW = 0x8002;
const OBJID_WINDOW = 0;
const CHILDID_SELF = 0;
const WINEVENT_OUTOFCONTEXT = 0;
const WINEVENT_SKIPOWNPROCESS = 2;
// past every top-level window a desktop holds, so a list that changes while it is walked cannot loop forever
const MAX_TOP_LEVEL_WINDOWS = 65_536;

// A visible window that is the host's own or is owned by one of the host's windows; the caller knows it is top-level.
function isPrintDialog(user32: User32, hwnd: number, hostPid: number): boolean {
  if (!user32.visible(hwnd)) return false;
  const owner = user32.owner(hwnd);
  return user32.processOf(hwnd) === hostPid || (owner !== 0 && user32.processOf(owner) === hostPid);
}

/**
 * The visible top-level window that is the host's own or is owned by one of the host's windows. On Windows 11 it is the
 * dialog's ProxyModalWindow, whose activation Windows passes to the dialog's own frame.
 */
export function findPrintDialog(user32: User32, hostPid: number): number | undefined {
  let hwnd = 0;
  for (let seen = 0; seen < MAX_TOP_LEVEL_WINDOWS; seen++) {
    hwnd = user32.nextTopLevel(hwnd);
    if (hwnd === 0) return undefined;
    if (isPrintDialog(user32, hwnd, hostPid)) return hwnd;
  }
  return undefined;
}

// false when Windows refused the foreground
function bringToFront(user32: User32, dialog: number): boolean {
  // restoring Windows 11's dialog brings it forward, though SetForegroundWindow on its proxy window then reports a refusal
  const restored = user32.minimized(dialog);
  if (restored) user32.restore(dialog);
  return user32.toFront(dialog) || restored;
}

// null: user32 could not be bound, reported once
let bound: User32 | null | undefined;

function windowsUser32(log: (line: string) => void): User32 | undefined {
  if (bound === undefined) {
    try {
      const user32 = koffi().load('user32.dll');
      const findWindowEx = user32.func('__stdcall', 'FindWindowExW', 'intptr_t', ['intptr_t', 'intptr_t', 'str16', 'str16']) as (parent: number, after: number, className: null, title: null) => number;
      const getAncestor = user32.func('__stdcall', 'GetAncestor', 'intptr_t', ['intptr_t', 'uint32']) as (hwnd: number, flags: number) => number;
      const getWindow = user32.func('__stdcall', 'GetWindow', 'intptr_t', ['intptr_t', 'uint32']) as (hwnd: number, command: number) => number;
      const processId = user32.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['intptr_t', 'void *']) as (hwnd: number, pid: Buffer) => number;
      const isVisible = user32.func('__stdcall', 'IsWindowVisible', 'int', ['intptr_t']) as (hwnd: number) => number;
      const isIconic = user32.func('__stdcall', 'IsIconic', 'int', ['intptr_t']) as (hwnd: number) => number;
      const showWindow = user32.func('__stdcall', 'ShowWindow', 'int', ['intptr_t', 'int']) as (hwnd: number, command: number) => number;
      const setForeground = user32.func('__stdcall', 'SetForegroundWindow', 'int', ['intptr_t']) as (hwnd: number) => number;
      bound = {
        nextTopLevel: (after) => findWindowEx(0, after, null, null),
        isTopLevel: (hwnd) => getAncestor(hwnd, GA_ROOT) === hwnd,
        owner: (hwnd) => getWindow(hwnd, GW_OWNER),
        processOf: (hwnd) => {
          const pid = Buffer.alloc(4);
          processId(hwnd, pid);
          return pid.readUInt32LE(0);
        },
        visible: (hwnd) => isVisible(hwnd) !== 0,
        minimized: (hwnd) => isIconic(hwnd) !== 0,
        restore: (hwnd) => void showWindow(hwnd, SW_RESTORE),
        toFront: (hwnd) => setForeground(hwnd) !== 0,
      };
    } catch (err) {
      bound = null;
      log(`[print] user32 could not be bound, so Print cannot bring the print dialog forward in this run: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return bound ?? undefined;
}

// null: the hook calls could not be bound, reported once
let showEvents: ShowEvents | null | undefined;
const showListeners = new Map<number, (hwnd: number, idObject: number, idChild: number) => void>();

/** The real hooks; exported for the test that binds them against user32. */
export function windowsShowEvents(log: (line: string) => void): ShowEvents | undefined {
  if (showEvents === undefined) {
    try {
      const k = koffi();
      k.proto('__stdcall', 'DamoclesWinEventProc', 'void', ['intptr_t', 'uint32', 'intptr_t', 'int32', 'int32', 'uint32', 'uint32']);
      const user32 = k.load('user32.dll');
      const setHook = user32.func('__stdcall', 'SetWinEventHook', 'intptr_t', ['uint32', 'uint32', 'intptr_t', 'DamoclesWinEventProc *', 'uint32', 'uint32', 'uint32']) as (min: number, max: number, module: number, proc: unknown, pid: number, thread: number, flags: number) => number;
      const unhook = user32.func('__stdcall', 'UnhookWinEvent', 'int', ['intptr_t']) as (hook: number) => number;
      let failed = false;
      // One callback for the run, never unregistered: Windows queues out-of-context events, so one may arrive after its hook
      // is removed, and koffi throws outside any JS frame for a callback it released. A hook with no listener drops its event.
      const proc = k.register((hook: number, _event: number, hwnd: number, idObject: number, idChild: number) => {
        try {
          showListeners.get(hook)?.(hwnd, idObject, idChild);
        } catch (err) {
          if (!failed) log(`[print] the window hook failed: ${err instanceof Error ? err.message : String(err)}`);
          failed = true;
        }
      }, 'DamoclesWinEventProc *');
      showEvents = {
        hook: (listener) => {
          const hook = setHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_SHOW, 0, proc, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
          if (hook !== 0) showListeners.set(hook, listener);
          return hook;
        },
        unhook: (hook) => {
          showListeners.delete(hook);
          return unhook(hook) !== 0;
        },
      };
    } catch (err) {
      showEvents = null;
      log(`[print] the window hook could not be bound, so the print dialog is not brought to the front as it appears in this run: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return showEvents ?? undefined;
}

/**
 * Brings the print host's dialog to the front once, when it first shows (or at once if it already shows), then removes its
 * hook; the returned stop removes the hook first. Nothing outside Windows, where the host raises its own dialog.
 */
export function watchPrintDialog(hostPid: number, log: (line: string) => void, deps: PrintDialogWatchDeps = { platform: process.platform, user32: () => windowsUser32(log), showEvents: () => windowsShowEvents(log) }): () => void {
  const none = (): void => undefined;
  if (deps.platform !== 'win32') return none;
  const user32 = deps.user32();
  const events = user32 && deps.showEvents();
  if (!user32 || !events) return none;
  let hook = 0;
  const stop = (): void => {
    if (hook === 0) return;
    events.unhook(hook);
    hook = 0;
  };
  // the hook goes before the raise, whose calls may let Windows deliver the next event to this listener
  const raise = (dialog: number): void => {
    stop();
    if (bringToFront(user32, dialog)) log('[print] the print dialog appeared and was brought to the front');
    else log('[print] Windows refused to bring the print dialog to the front as it appeared, since Damocles was no longer the foreground app');
  };
  hook = events.hook((hwnd, idObject, idChild) => {
    // every window shown on the desktop reaches this while the hook lives: only the window itself goes on to a lookup
    if (idObject !== OBJID_WINDOW || idChild !== CHILDID_SELF || hook === 0) return;
    if (user32.isTopLevel(hwnd) && isPrintDialog(user32, hwnd, hostPid)) raise(hwnd);
  });
  if (hook === 0) {
    log('[print] Windows refused a window hook, so the print dialog is not brought to the front as it appears');
    return none;
  }
  const shown = findPrintDialog(user32, hostPid);
  if (shown !== undefined) raise(shown);
  return stop;
}

/** Restores and raises the print host's open dialog; `user32` is the real one unless a test passes its own. */
export function raisePrintDialog(hostPid: number, log: (line: string) => void, user32: User32 | undefined = windowsUser32(log)): void {
  if (!user32) return;
  const dialog = findPrintDialog(user32, hostPid);
  if (dialog === undefined) {
    log('[print] no open print dialog of the print host was found to bring forward');
    return;
  }
  if (!bringToFront(user32, dialog)) log('[print] Windows refused to bring the print dialog forward');
}
