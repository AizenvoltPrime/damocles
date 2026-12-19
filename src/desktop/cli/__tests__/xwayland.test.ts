import { describe, expect, it } from 'vitest';
import { xwaylandSwitches } from '../xwayland';

const X11 = '--ozone-platform=x11';
const DISPLAY = { DISPLAY: ':0' };

describe('xwaylandSwitches', () => {
  it('adds the X11 switch on Linux while DISPLAY is set and the user named no ozone platform', () => {
    expect(xwaylandSwitches('linux', DISPLAY, [])).toEqual([X11]);
    expect(xwaylandSwitches('linux', DISPLAY, ['--disable-gpu', 'a.txt'])).toEqual([X11]);
  });

  it('adds nothing when the user named a platform, bare or with a value', () => {
    expect(xwaylandSwitches('linux', DISPLAY, ['--ozone-platform=wayland'])).toEqual([]);
    expect(xwaylandSwitches('linux', DISPLAY, ['--ozone-platform'])).toEqual([]);
  });

  it('still adds it beside --ozone-platform-hint, which Electron 45 does not read, and beside switches that only start alike', () => {
    expect(xwaylandSwitches('linux', DISPLAY, ['--ozone-platform-hint=auto'])).toEqual([X11]);
    expect(xwaylandSwitches('linux', DISPLAY, ['--ozone-platform-hint=wayland'])).toEqual([X11]);
    expect(xwaylandSwitches('linux', DISPLAY, ['--ozone-platforms=x'])).toEqual([X11]);
    expect(xwaylandSwitches('linux', DISPLAY, ['--ozone-platform-hints=x'])).toEqual([X11]);
  });

  it('adds nothing with DISPLAY unset or empty, since Electron exits at startup with the switch and no X server', () => {
    expect(xwaylandSwitches('linux', {}, [])).toEqual([]);
    expect(xwaylandSwitches('linux', { DISPLAY: '' }, [])).toEqual([]);
  });

  it('adds nothing off Linux, including win32 under a WSL shell that has DISPLAY', () => {
    expect(xwaylandSwitches('darwin', DISPLAY, [])).toEqual([]);
    expect(xwaylandSwitches('win32', DISPLAY, [])).toEqual([]);
  });
});
