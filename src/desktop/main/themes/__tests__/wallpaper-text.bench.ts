import { bench, describe } from 'vitest';
import { BUILTIN_PALETTES, BUILTIN_THEME } from '../../../../shared/themes/builtin';
import { parseHex } from '../../../../shared/themes/color';
import { CSS_MAX_HELD_BACKGROUNDS, CSS_MAX_LITERAL_COLORS, CSS_REGION_LIMIT_BYTES, CSS_TOTAL_LIMIT_BYTES } from '../../../../shared/themes/css-sanitizer';
import { PANELS, type CssRegion, type Look } from '../../../../shared/themes/schema';
import type { ThemePalette } from '../../../../shared/themes/tokens';
import type { ImageStats } from '../../../../shared/themes/wallpapers';
import type { ShownTheme } from '../appearance';
import { scopedThemeCss } from '../theme-css';
import { shownWallpapers, type WallpaperFlags } from '../wallpapers';

// Main's work per theme editor preview (see D124: one 60 Hz frame, 16 ms, read at p99): shownWallpapers over five panels of a
// white image. Cold takes a new palette object, so no memo holds; warm repeats one.

const SHA = 'a'.repeat(64);
const WHITE: ImageStats = { p10: 1, p90: 1, mean: 1 };
const FLAGS: WallpaperFlags = { enabled: true, gpuCompositing: true, reducedTransparency: false, contrast: 'warn' };
const spanLook = (dim: number, headerDim: number): Look => ({
  ...BUILTIN_THEME.looks.dark!,
  wallpapers: [{ span: { asset: SHA, panels: PANELS, fit: 'fill' }, spanLook: Object.fromEntries(PANELS.map((panel) => [panel, { dim, blur: 0, ...(panel === 'chat' ? { headerDim } : {}) }])) }],
});
const look = spanLook(0.2, 0.6);
const shownOf = (shownLook: Look): Pick<ShownTheme, 'kind' | 'look' | 'assets' | 'decidedBy'> => ({
  kind: 'dark',
  look: shownLook,
  assets: { [SHA]: { kind: 'image', mime: 'image/png', bytes: 1000, width: 2400, height: 1600, license: {} } },
  decidedBy: 'mode',
});
const shown = shownOf(look);
const url = (sha: string): string => `app://damocles/theme-blob/${sha}`;
const show = (palette: ThemePalette, contrast: WallpaperFlags['contrast']): void => {
  shownWallpapers(shown, palette, { ...FLAGS, contrast }, () => WHITE, url);
};
// a light code block in a dark look: under raiseDim the comment color cannot reach AA over the image and keep its pair on the
// block, so its searches run both ways and it falls short (wallpaper-text.test.ts)
const residual: ThemePalette = { ...BUILTIN_PALETTES.dark, '--d-code': '#ffffff', '--s-com': '#333333' };
// dark letters on a light input in a dark look: no lightness toward --d-text reads over the image and keeps the input, so the
// letter search walks every step that way and then takes the furthest that keeps it (wallpaper-text.test.ts)
const shortLetters: ThemePalette = { ...BUILTIN_PALETTES.dark, '--d-avatar-l': '0.3', '--d-input': '#f2f2f2' };
const warm = BUILTIN_PALETTES.dark;

describe('shownWallpapers with adapted text, built-in dark over a white image on five panels', () => {
  bench('cold, warn', () => show({ ...BUILTIN_PALETTES.dark }, 'warn'));
  bench('cold, raiseDim', () => show({ ...BUILTIN_PALETTES.dark }, 'raiseDim'));
  bench('warm, warn', () => show(warm, 'warn'));
  bench('cold, residual override', () => show({ ...residual }, 'raiseDim'));
  bench('cold, project letters falling short', () => show({ ...shortLetters }, 'raiseDim'));
});

// A theme's CSS at CSS_TOTAL_LIMIT_BYTES. Each preview drags the dim between two values above the one plain text needs, so the
// grounds change and the CSS is written out again every time.
// At the limit: CSS_MAX_LITERAL_COLORS saturated translucent blues to purples, too dark to read over the dimmed white image, in
// chatChrome under the chat header's layer, so every search measures two ranges on the color's blends and its lighter candidates
// leave sRGB, which runs fromOklch's gamut search; the rest of the bytes are a token color, which no search reads.
// Past the limit: every color distinct, so none adapts.
const regionBytes = Math.min(CSS_REGION_LIMIT_BYTES, CSS_TOTAL_LIMIT_BYTES / 2) - 'p{}'.length;
const filled = (declaration: (i: number) => string, bytes: number): string => {
  let body = '';
  for (let i = 0; body.length + declaration(i).length <= bytes; i += 1) body += declaration(i);
  return `p{${body}}`;
};
const translucent = (i: number): string => `color:#${(i * 4).toString(16).padStart(2, '0')}00ffcc;`;
const dark = (i: number): string => `color:#${[i % 16, Math.floor(i / 16) % 16, Math.floor(i / 256) % 16].map((channel) => (channel * 4).toString(16).padStart(2, '0')).join('')};`;
const AT_LIMIT: Partial<Record<CssRegion, string>> = {
  chatChrome: filled((i) => translucent(i % CSS_MAX_LITERAL_COLORS), regionBytes),
  transcript: filled(() => 'color:var(--d-text);', regionBytes),
};
const PAST_LIMIT: Partial<Record<CssRegion, string>> = { chatChrome: filled(dark, regionBytes), transcript: filled((i) => dark(i + 4096), regionBytes) };
// The same colors over backgrounds the region paints, each held: a few as a theme sets them (opaque, translucent, a token, a
// gradient's stops); CSS_MAX_HELD_BACKGROUNDS distinct light translucent stops, on the side the colors move toward, so each is held
// over both ranges at every step of the furthest-move search; or as many as one gradient holds in half the region's bytes, past
// the limit, so none adapts.
const CARDS = '.a{background:#fff}.b{background:#ffffff99}.c{background:var(--d-card)}.d{background-image:linear-gradient(#000000aa,#ffffff66,var(--d-hover),#808080)}';
const stops = (count: number, stop: (i: number) => number): string => `.e{background-image:linear-gradient(${Array.from({ length: count }, (_, i) => `#${stop(i).toString(16).padStart(6, '0')}80`).join(',')})}`;
const LIGHT_STOPS = stops(CSS_MAX_HELD_BACKGROUNDS, (i) => 0xffffff - i * 0x010101);
const MANY_STOPS = stops(Math.floor(regionBytes / 2 / '#00000080,'.length), (i) => i);
const heldAtLimit = (backgrounds: string): Partial<Record<CssRegion, string>> => ({
  chatChrome: `${backgrounds}${filled((i) => translucent(i % CSS_MAX_LITERAL_COLORS), regionBytes - backgrounds.length - 2)}`,
});
// headerDim at DIM_RANGE's top, where the header still lays a layer over either dim
const dragged = [shownOf(spanLook(0.85, 0.9)), shownOf(spanLook(0.86, 0.9))] as const;
const toward = parseHex(BUILTIN_PALETTES.dark['--d-text']!)!;
const dragCss = (css: Partial<Record<CssRegion, string>>): (() => void) => {
  let drag = 0;
  return () => {
    drag = 1 - drag;
    const palette = { ...BUILTIN_PALETTES.dark };
    const wallpapers = shownWallpapers(dragged[drag]!, palette, { ...FLAGS, contrast: 'raiseDim' }, () => WHITE, url)!;
    scopedThemeCss({ css }, { grounds: wallpapers.textGrounds, toward, palette: { ...palette, ...wallpapers.tokens }, panelTokens: wallpapers.panelTokens });
  };
};

describe(`custom CSS at ${CSS_TOTAL_LIMIT_BYTES} bytes of literal colors, written out again over new grounds on a cold palette`, () => {
  bench(`${CSS_MAX_LITERAL_COLORS} translucent saturated colors on the header, raiseDim, dim drag`, dragCss(AT_LIMIT));
  bench('every color distinct, past the limit, raiseDim, dim drag', dragCss(PAST_LIMIT));
  bench(`${CSS_MAX_LITERAL_COLORS} translucent colors on the header over a few held backgrounds, raiseDim, dim drag`, dragCss(heldAtLimit(CARDS)));
  bench(`${CSS_MAX_LITERAL_COLORS} translucent colors on the header over ${CSS_MAX_HELD_BACKGROUNDS} light translucent backgrounds, raiseDim, dim drag`, dragCss(heldAtLimit(LIGHT_STOPS)));
  bench('a gradient of distinct translucent stops, past the limit, raiseDim, dim drag', dragCss(heldAtLimit(MANY_STOPS)));
});
