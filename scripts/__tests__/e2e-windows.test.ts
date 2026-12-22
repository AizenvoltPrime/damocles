import { describe, expect, it, vi } from 'vitest';
import type { ElectronApplication } from '@playwright/test';
import { closeWindowAt, liveWindows, onPageView } from '../../e2e/desktop/support/windows';

// The helpers' functions run from their source, as Playwright sends them to main, beside a closing window whose page is destroyed.

const BOUNDS = { x: 10, y: 20, width: 300, height: 200 };
const SHELL = 'app://damocles/shell/index.html';
const RENDER = 'app://damocles/theme-render/index.html';
const OVERLAY = 'app://damocles/overlay/index.html';

const page = (id: number, url: string, offscreen = false) => ({ id, isDestroyed: () => false, getURL: () => url, isOffscreen: () => offscreen });
// throws on anything but isDestroyed(), as a destroyed webContents does
const destroyedPage = new Proxy({}, {
  get: (_target, key) => {
    if (key === 'isDestroyed') return () => true;
    throw new TypeError('Object has been destroyed');
  },
});

function fakeWindow(webContents: object, children: object[] = [], visible = true) {
  const closed: Array<() => void> = [];
  let open = true;
  return {
    isOpen: () => open,
    webContents,
    contentView: { children },
    isVisible: () => visible,
    getBounds: () => BOUNDS,
    once: (_event: 'closed', listener: () => void) => closed.push(listener),
    close: vi.fn(() => {
      setImmediate(() => {
        open = false;
        closed.forEach((listener) => listener());
      });
    }),
  };
}

/** An app whose main process lists `windows`; a function reaches it as source, so one that closes over anything throws. */
function appWith(windows: object[]) {
  const electron = { BrowserWindow: { getAllWindows: () => windows }, BaseWindow: { getAllWindows: () => windows } };
  const run = (fn: unknown, target: unknown, arg: unknown): unknown => (0, eval)(`(${String(fn)})`)(target, arg);
  const dispose = vi.fn();
  const app = {
    evaluate: async (fn: unknown, arg: unknown) => run(fn, electron, arg),
    evaluateHandle: async (fn: unknown, arg: unknown) => {
      const value = await run(fn, electron, arg);
      return { evaluate: async (inner: unknown, innerArg: unknown) => run(inner, value, innerArg), dispose };
    },
  } as unknown as ElectronApplication;
  return { app, dispose };
}

describe('liveWindows', () => {
  it('leaves out a listed window whose page is destroyed, and never reads that page', async () => {
    const { app } = appWith([fakeWindow(destroyedPage), fakeWindow(page(7, RENDER, true), [], false), fakeWindow(page(1, SHELL))]);
    expect(await liveWindows(app)).toEqual([
      { id: 7, url: RENDER, visible: false, offscreen: true, bounds: BOUNDS },
      { id: 1, url: SHELL, visible: true, offscreen: false, bounds: BOUNDS },
    ]);
  });
});

describe('closeWindowAt', () => {
  it('passes a listed window whose page is destroyed, closes the one at the URL and waits until it closed', async () => {
    const closing = fakeWindow(destroyedPage);
    const shell = fakeWindow(page(1, SHELL));
    const reference = fakeWindow(page(2, 'http://127.0.0.1:4000/index.html'));
    await closeWindowAt(appWith([closing, shell, reference]).app, 'http://127.0.0.1:4000/');
    expect(reference.isOpen()).toBe(false);
    expect(closing.close).not.toHaveBeenCalled();
    expect(shell.close).not.toHaveBeenCalled();
  });

  it('returns when only a window whose page is destroyed is left', async () => {
    const closing = fakeWindow(destroyedPage);
    await closeWindowAt(appWith([closing]).app, 'http://127.0.0.1:4000/');
    expect(closing.close).not.toHaveBeenCalled();
  });
});

describe('onPageView', () => {
  const overlay = { webContents: page(3, OVERLAY), getBounds: () => BOUNDS };

  it('finds the view past a destroyed page, a view without a page and a window whose own page is destroyed', async () => {
    const { app, dispose } = appWith([fakeWindow(destroyedPage, [{ webContents: destroyedPage }, { webContents: undefined }]), fakeWindow(page(1, SHELL), [overlay])]);
    expect(await onPageView(app, OVERLAY, ({ window, view }, extra) => ({ visible: window?.isVisible(), bounds: view?.getBounds(), extra }), 'argument')).toEqual({ visible: true, bounds: BOUNDS, extra: 'argument' });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('gives neither window nor view when no live view shows the page', async () => {
    const { app } = appWith([fakeWindow(page(1, SHELL), [{ webContents: destroyedPage }])]);
    expect(await onPageView(app, OVERLAY, ({ window, view }) => [window === undefined, view === undefined])).toEqual([true, true]);
  });

  it('disposes the handle when the function throws', async () => {
    const { app, dispose } = appWith([fakeWindow(page(1, SHELL), [overlay])]);
    await expect(onPageView(app, OVERLAY, () => { throw new Error('refused'); })).rejects.toThrow('refused');
    expect(dispose).toHaveBeenCalledOnce();
  });
});
