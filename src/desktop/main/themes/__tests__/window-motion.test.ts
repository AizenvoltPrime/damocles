import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { followWindowMotion } from '../window-motion';

function fakeWindow(focused: boolean) {
  return Object.assign(new EventEmitter(), { isFocused: () => focused, isMinimized: () => false });
}

describe('a window\'s motion inputs', () => {
  it('reports focus, minimizing and the page\'s visibility as they change', () => {
    const window = fakeWindow(true);
    const reported: unknown[] = [];
    const motion = followWindowMotion(window, (next) => reported.push(next));
    window.emit('blur');
    window.emit('minimize');
    window.emit('restore');
    window.emit('focus');
    motion.page({ visible: false, osReducedMotion: true });
    expect(reported).toEqual([
      { focused: true, minimized: false },
      { focused: false },
      { minimized: true },
      { minimized: false },
      { focused: true },
      { visible: false, osReducedMotion: true },
    ]);
  });

  // a closing window blurs and its page hides as it goes; each report would repaint every view of the window
  it('reports nothing once the window closes', () => {
    const window = fakeWindow(true);
    const reported: unknown[] = [];
    const motion = followWindowMotion(window, (next) => reported.push(next));
    reported.length = 0;
    motion.dispose();
    window.emit('blur');
    window.emit('minimize');
    motion.page({ visible: false, osReducedMotion: false });
    expect(reported).toEqual([]);
  });
});
