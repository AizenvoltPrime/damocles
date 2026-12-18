import { describe, expect, it } from 'vitest';
import { FLARE_REM, tabContour } from '../tab-contour';

// The raised tab's contour: rounded top, 0.5rem flares ending on the
// band's bottom edge, the stroke centred half its width inside the shape, the fill running 2px past the band.

describe('tabContour', () => {
  it('draws a 120 by 30 px tab at 16 px to the rem: 0.5rem flares, a 0.5rem top radius, a 2px edge centred on its line', () => {
    expect(FLARE_REM).toBe(0.5);
    const outline = 'M2 29 A7 7 0 0 0 9 22 V8 A7 7 0 0 1 16 1 H120 A7 7 0 0 1 127 8 V22 A7 7 0 0 0 134 29';
    expect(tabContour({ width: 120, height: 30, rem: 16, radius: 8, edge: 2 })).toEqual({
      width: 136,
      height: 30,
      fill: `${outline} V32 H2 Z`,
      edge: `M1 29 L2 29 A7 7 0 0 0 9 22 V8 A7 7 0 0 1 16 1 H120 A7 7 0 0 1 127 8 V22 A7 7 0 0 0 134 29 H135`,
    });
  });

  it('centres a 1px edge half a pixel inside the shape', () => {
    const { fill, edge } = tabContour({ width: 120, height: 30, rem: 16, radius: 8, edge: 1 });
    expect(fill).toBe('M1 29.5 A7.5 7.5 0 0 0 8.5 22 V8 A7.5 7.5 0 0 1 16 0.5 H120 A7.5 7.5 0 0 1 127.5 8 V22 A7.5 7.5 0 0 0 135 29.5 V32 H1 Z');
    expect(edge.startsWith('M0 29.5 L1 29.5 ')).toBe(true);
    expect(edge.endsWith(' 135 29.5 H136')).toBe(true);
  });

  it('takes the top radius it is given, never below a square corner, while the flares keep 0.5rem', () => {
    expect(tabContour({ width: 120, height: 30, rem: 16, radius: 16, edge: 2 }).fill).toBe('M2 29 A7 7 0 0 0 9 22 V16 A15 15 0 0 1 24 1 H112 A15 15 0 0 1 127 16 V22 A7 7 0 0 0 134 29 V32 H2 Z');
    expect(tabContour({ width: 120, height: 30, rem: 16, radius: 0, edge: 2 }).fill).toBe('M2 29 A7 7 0 0 0 9 22 V1 A0 0 0 0 1 9 1 H127 A0 0 0 0 1 127 1 V22 A7 7 0 0 0 134 29 V32 H2 Z');
  });

  it('follows the rem: at 20 px the flares are 10 px wide', () => {
    const { width, fill } = tabContour({ width: 100, height: 36, rem: 20, radius: 10, edge: 2 });
    expect(width).toBe(120);
    expect(fill).toBe('M2 35 A9 9 0 0 0 11 26 V10 A9 9 0 0 1 20 1 H100 A9 9 0 0 1 109 10 V26 A9 9 0 0 0 118 35 V38 H2 Z');
  });
});
