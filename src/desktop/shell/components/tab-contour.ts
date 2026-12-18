// A raised starred tab's contour: a rounded top and flares that end on the strip's bottom edge, one path for the fill and one
// for the edge. Pure: sizes in px in, SVG path data out.

// The flares' width, which TabContour.vue offsets its SVG by before the tab.
export const FLARE_REM = 0.5;
// How far the fill runs past the band's bottom edge, where the strip clips it, so nothing under the tab shows below it.
const FILL_OVERHANG_PX = 2;

export interface TabContourBox {
  // the tab's border box, its height reaching the band's bottom edge
  readonly width: number;
  readonly height: number;
  // px per rem
  readonly rem: number;
  // the top corners' radius in px
  readonly radius: number;
  // the edge's stroke width in px; the fill keeps inside its centre line
  readonly edge: number;
}

export interface TabContourPaths {
  // the SVG's size: the tab's width plus a flare on each side
  readonly width: number;
  readonly height: number;
  readonly fill: string;
  readonly edge: string;
}

const px = (value: number): number => Math.round(value * 1000) / 1000;

/** The contour of a tab of `box`'s size, in the coordinates of an SVG that starts one flare before the tab. */
export function tabContour(box: TabContourBox): TabContourPaths {
  const flare = FLARE_REM * box.rem;
  const half = box.edge / 2;
  const left = flare + half;
  const right = flare + box.width - half;
  const base = box.height - half;
  const f = flare - half;
  const r = Math.max(0, box.radius - half);
  const outline = [
    `${px(left - f)} ${px(base)}`,
    `A${px(f)} ${px(f)} 0 0 0 ${px(left)} ${px(base - f)}`,
    `V${px(half + r)}`,
    `A${px(r)} ${px(r)} 0 0 1 ${px(left + r)} ${px(half)}`,
    `H${px(right - r)}`,
    `A${px(r)} ${px(r)} 0 0 1 ${px(right)} ${px(half + r)}`,
    `V${px(base - f)}`,
    `A${px(f)} ${px(f)} 0 0 0 ${px(right + f)} ${px(base)}`,
  ].join(' ');
  return {
    width: px(box.width + 2 * flare),
    height: px(box.height),
    fill: `M${outline} V${px(box.height + FILL_OVERHANG_PX)} H${px(left - f)} Z`,
    // a pixel on past each flare's end, so two flares that meet overlap instead of leaving a seam
    edge: `M${px(left - f - 1)} ${px(base)} L${outline} H${px(right + f + 1)}`,
  };
}
