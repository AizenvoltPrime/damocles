import type { Disposable } from '../../../platform/disposable';

export interface MotionWindow {
  isFocused(): boolean;
  isMinimized(): boolean;
  on(event: 'focus' | 'blur' | 'minimize' | 'restore', listener: () => void): unknown;
}

export interface MotionReport {
  readonly focused?: boolean;
  readonly minimized?: boolean;
  readonly visible?: boolean;
  readonly osReducedMotion?: boolean;
}

export interface WindowMotion extends Disposable {
  // the shell page's visibility and the OS's reduced motion, as the page reports them
  page(next: { readonly visible: boolean; readonly osReducedMotion: boolean }): void;
}

/**
 * What of one window pauses moving wallpapers: its focus, its minimized state and its page's visibility. Disposed once the
 * window closes, after which it reports nothing: every report is a theme change, which repaints every view of the window.
 */
export function followWindowMotion(window: MotionWindow, report: (next: MotionReport) => void): WindowMotion {
  let closed = false;
  const send = (next: MotionReport): void => {
    if (!closed) report(next);
  };
  window.on('focus', () => send({ focused: true }));
  window.on('blur', () => send({ focused: false }));
  window.on('minimize', () => send({ minimized: true }));
  window.on('restore', () => send({ minimized: false }));
  send({ focused: window.isFocused(), minimized: window.isMinimized() });
  return {
    page: (next) => send(next),
    dispose: () => {
      closed = true;
    },
  };
}
