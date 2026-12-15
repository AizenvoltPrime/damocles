// A look's wallpapers (docs/themes.md "Wallpapers"): which panel shows which image, the pane tokens that let it through, and
// the readability of text over a dimmed image. Pure: core, main and the renderers import it.
import { colorMix, formatHex, fromLinear, over, parseHex, TRANSPARENT, withAlpha, type Rgba } from './color';
import { AA, contrast, luminance, STATUS_STRIP_TINT } from './contrast';
import { LOOK_SEEDS, PANELS, type AssetKind, type AssetMeta, type Fit, type Look, type LookColors, type Panel, type PanelLook, type WallpaperSet } from './schema';
import { DEFAULT_PANEL_LOOK, isHeaderPanel, MAX_BLUR_PX, MAX_MOVING_BLUR_PX, MAX_VIDEO_MS, SURFACE_OPACITY_RANGE, type HeaderPanel } from './limits';
import { fillToken, HEADER_TOKENS, PANE_TOKENS, STRIP_ALPHA_TOKEN, SURFACE_ALPHA_TOKEN, toneTextToken, type TokenName } from './tokens';

export { DEFAULT_PANEL_LOOK, DIM_RANGE, MAX_ANIMATION_FRAMES, MAX_BLUR_PX, MAX_MOVING_BLUR_PX, MAX_MOVING_BYTES, MAX_VIDEO_MS, MAX_WALLPAPER_SETS, SURFACE_OPACITY_RANGE } from './limits';

// A still wallpaper's caps, checked from its header before anything decodes it.
export const MAX_WALLPAPER_BYTES: number = 20 * 1024 * 1024;
export const MAX_WALLPAPER_SIDE = 8192;
export const MAX_WALLPAPER_PIXELS = 40_000_000;
// Trusted cards keep at least this background alpha over a wallpaper.
export const TRUSTED_SURFACE_FLOOR = 0.92;
// The side of the thumbnail the theme renderer writes, in px.
export const THUMB_SIDE = 480;
// The WebP quality of that thumbnail, and of the store validator's smaller one.
export const THUMB_QUALITY = 0.86;

// A video wallpaper's size cap, checked with the moving caps of limits.ts from its header before anything decodes it.
export const MAX_VIDEO_SIZE = { width: 3840, height: 2160 } as const;
// The codecs a video wallpaper may use, as MP4's sample entry or WebM's codec ID names them.
export const VIDEO_CODECS = ['avc1', 'av01', 'vp08', 'vp09'] as const;
export type VideoCodec = (typeof VIDEO_CODECS)[number];
// A container and a decoder round a duration differently, by less than this.
export const VIDEO_DURATION_TOLERANCE_MS = 500;

/**
 * Whether a video's decoded duration is refused: the header's caps bound what a file declares, so the decode holds the real
 * length to the cap and to the declared one again.
 */
export function decodedDurationRefused(decodedMs: number, declaredMs: number | undefined): boolean {
  return decodedMs > MAX_VIDEO_MS + VIDEO_DURATION_TOLERANCE_MS || (declaredMs !== undefined && decodedMs > declaredMs + VIDEO_DURATION_TOLERANCE_MS);
}

export type WallpaperFormat = 'png' | 'jpeg' | 'webp' | 'avif';
export const WALLPAPER_MIME: Readonly<Record<WallpaperFormat, string>> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif' };
export const isWallpaperMime = (mime: string): boolean => Object.values(WALLPAPER_MIME).includes(mime);
// An animated image keeps its format's type (an APNG is image/png); a video is its container's.
export const ANIMATED_MIME = ['image/gif', 'image/png', 'image/webp'] as const;
export const VIDEO_MIME = ['video/mp4', 'video/webm'] as const;

export type WallpaperKind = Extract<AssetKind, 'image' | 'animated' | 'video'>;
export const isMoving = (kind: AssetKind | undefined): kind is 'animated' | 'video' => kind === 'animated' || kind === 'video';

/** Whether `asset` is a wallpaper of a type this version draws. */
export function isWallpaperAsset(asset: Pick<AssetMeta, 'kind' | 'mime'> | undefined): boolean {
  if (asset?.kind === 'image') return isWallpaperMime(asset.mime);
  if (asset?.kind === 'animated') return (ANIMATED_MIME as readonly string[]).includes(asset.mime);
  if (asset?.kind === 'video') return (VIDEO_MIME as readonly string[]).includes(asset.mime);
  return false;
}

/** The blur a wallpaper of `kind` draws at: a moving one's is capped at MAX_MOVING_BLUR_PX. */
export const blurFor = (kind: AssetKind | undefined, blur: number): number => Math.min(blur, isMoving(kind) ? MAX_MOVING_BLUR_PX : MAX_BLUR_PX);

/** One panel's wallpaper as the window draws it; `span` lists every panel one spanning image covers, this one included. */
export interface PanelWallpaper {
  readonly panel: Panel;
  readonly asset: string;
  readonly fit: Fit;
  readonly dim: number;
  readonly blur: number;
  readonly headerDim?: number;
  readonly span?: readonly Panel[];
}

/**
 * A panel's wallpaper as the shell draws it: the image's URL and natural size, and the dim it shows at (raised for readability).
 * `headerDim` is the header's shown total dim, present only while its layer shows over that dim (headerAlpha).
 * A moving one carries its still frame, shown while it may not play, and whether its flash check lets it play at all.
 * `trustedBackdrop`, on the title bar's region only: the alpha of the trusted --d-pane-titlebar under the window controls
 * (protectionAlpha); without it they paint it opaque.
 */
export interface ShellWallpaper extends PanelWallpaper {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly moving?: { readonly kind: 'animated' | 'video'; readonly still: string; readonly playable: boolean };
  readonly trustedBackdrop?: number;
}

/** The set the window shows: the cycle's `index`, wrapped to the sets the look has. */
export const shownSet = (look: Pick<Look, 'wallpapers'> | undefined, index = 0): WallpaperSet | undefined => {
  const sets = look?.wallpapers ?? [];
  return sets.length === 0 ? undefined : sets[((index % sets.length) + sets.length) % sets.length];
};

// A panel without a header draws no header dim, whatever its look holds.
const headerOf = (panel: Panel, look: PanelLook): Pick<PanelWallpaper, 'headerDim'> => (isHeaderPanel(panel) && look.headerDim !== undefined ? { headerDim: look.headerDim } : {});

/** Each panel's wallpaper in a set: a panel's own image wins over the spanning one. */
export function panelWallpapers(set: WallpaperSet | undefined): PanelWallpaper[] {
  if (!set) return [];
  return PANELS.flatMap((panel): PanelWallpaper[] => {
    const own = set.panels?.[panel];
    if (own) return [{ panel, asset: own.asset, fit: own.fit, dim: own.dim, blur: own.blur, ...headerOf(panel, own) }];
    const span = set.span;
    if (!span?.panels.includes(panel)) return [];
    const look = set.spanLook?.[panel] ?? DEFAULT_PANEL_LOOK;
    const panels = span.panels.filter((candidate) => !set.panels?.[candidate]);
    return [{ panel, asset: span.asset, fit: span.fit, dim: look.dim, blur: look.blur, ...headerOf(panel, look), span: panels }];
  });
}

/**
 * `set` in the one form ThemeRead returns and ThemeSet writes: each spanned panel listed once, in order, with its look
 * (DEFAULT_PANEL_LOOK when it has none), and no look for a panel the span skips or for a set without a span.
 */
export function canonicalWallpaperSet(set: WallpaperSet): WallpaperSet {
  const { span, spanLook, ...rest } = set;
  if (!span) return rest;
  const panels = [...new Set(span.panels)];
  return { ...rest, span: { ...span, panels }, spanLook: Object.fromEntries(panels.map((panel) => [panel, spanLook?.[panel] ?? { ...DEFAULT_PANEL_LOOK }])) };
}

/** Every image a look's sets name, each once. */
export function wallpaperAssets(look: Pick<Look, 'wallpapers'> | undefined): string[] {
  return [...new Set((look?.wallpapers ?? []).flatMap((set) => [...(set.span ? [set.span.asset] : []), ...Object.values(set.panels ?? {}).map((p) => p!.asset)]))];
}

/** `assets` without the wallpaper images that no set of `looks` names; every other asset stays. */
export function withoutUnusedWallpapers<A extends Pick<AssetMeta, 'kind' | 'mime'>>(assets: Readonly<Record<string, A>>, looks: Readonly<Record<string, Pick<Look, 'wallpapers'> | undefined>>): Record<string, A> {
  const named = new Set(Object.values(looks).flatMap((look) => wallpaperAssets(look)));
  return Object.fromEntries(Object.entries(assets).filter(([sha, asset]) => !isWallpaperAsset(asset) || named.has(sha)));
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const decimal = (value: number): string => String(Math.round(value * 1000) / 1000);

/** The look's surface opacity in range; 1 when it sets none. */
export const surfaceOpacityOf = (look: Pick<Look, 'surfaceOpacity'> | undefined): number => clamp(look?.surfaceOpacity ?? 1, SURFACE_OPACITY_RANGE.min, SURFACE_OPACITY_RANGE.max);

/**
 * The alpha of a header's layer in its own color over its panel's `dim`, which together cover the image by `headerDim` (docs/themes.md
 * "Header dim"): 0 at or below the dim. Rounded up to the next 1/255, the step of a #rrggbbaa token, so the drawn total is never less.
 */
export function headerAlpha(headerDim: number, dim: number): number {
  if (dim >= 1 || headerDim <= dim) return 0;
  // an exact step (0.2 * 255) must not round up a byte through float noise
  return Math.min(255, Math.ceil(((headerDim - dim) / (1 - dim)) * 255 - 1e-9)) / 255;
}

const alphaByte = (alpha: number): string => Math.round(alpha * 255).toString(16).padStart(2, '0');

/**
 * The tokens a page paints while wallpapers show: each region's pane token at alpha 00 of its own color, its header token in its
 * own color at its header dim's layer (headerAlpha), the surface alpha and the strip alpha (stripAlpha). `palette` holds the
 * opaque pane tokens deriveLook gives.
 */
export function wallpaperTokens(palette: Readonly<Record<TokenName, string>>, regions: Iterable<Pick<PanelWallpaper, 'panel' | 'dim' | 'headerDim'>>, surfaceAlpha: number, stripAlpha: number): Record<TokenName, string> {
  const out: Record<TokenName, string> = {
    [SURFACE_ALPHA_TOKEN]: decimal(clamp(surfaceAlpha, SURFACE_OPACITY_RANGE.min, 1)),
    [STRIP_ALPHA_TOKEN]: decimal(clamp(stripAlpha, SURFACE_OPACITY_RANGE.min, 1)),
  };
  for (const { panel, dim, headerDim } of regions) {
    const pane = palette[PANE_TOKENS[panel]];
    if (pane !== undefined) out[PANE_TOKENS[panel]] = `${pane.slice(0, 7)}00`;
    if (!isHeaderPanel(panel)) continue;
    const header = palette[HEADER_TOKENS[panel]];
    if (header !== undefined) out[HEADER_TOKENS[panel]] = `${header.slice(0, 7)}${alphaByte(headerDim === undefined ? 0 : headerAlpha(headerDim, dim))}`;
  }
  return out;
}

/** Trusted cards' surface alpha: the look's, never below TRUSTED_SURFACE_FLOOR. */
export const trustedSurfaceAlpha = (surfaceAlpha: number): string => decimal(Math.max(TRUSTED_SURFACE_FLOOR, Math.min(1, surfaceAlpha)));

// What the theme renderer derives from a wallpaper, under ~/.damocles/themes/cache/<sha256>/: core writes these files and main
// reads them; app://damocles/theme-cache/<sha256>/<THUMB_FILE> serves the thumbnail.
export const CACHE_FOLDER = 'cache';
export const THUMB_FILE = 'thumb-480.webp';
export const STATS_FILE = 'stats.json';
export const PALETTE_FILE = 'palette.json';
// A moving wallpaper's first frame, shown while it is paused or blocked, and its flash check with this computer's allowance.
export const STILL_FILE = 'still.png';
export const FLASH_FILE = 'flash.json';
// A thumbnail past this is refused: 480 px WebP stays far below it.
export const MAX_THUMB_BYTES: number = 1024 * 1024;
// The still frame's longest side and its size cap: the window scales it to the moving image's placement.
export const STILL_SIDE = 1920;
export const MAX_STILL_BYTES: number = 16 * 1024 * 1024;
// Must match APP_ORIGIN in src/desktop/app-urls.ts.
const APP_ORIGIN = 'app://damocles';
/** Where a desktop page loads a wallpaper's 480 px thumbnail. */
export const thumbUrl = (sha256: string): string => `${APP_ORIGIN}/theme-cache/${sha256}/${THUMB_FILE}`;
/** Where a desktop page loads a moving wallpaper's or a character sprite's still frame. */
export const stillUrl = (sha256: string): string => `${APP_ORIGIN}/theme-cache/${sha256}/${STILL_FILE}`;
/** Where a desktop page loads a theme blob main serves. */
export const themeBlobUrl = (sha256: string): string => `${APP_ORIGIN}/theme-blob/${sha256}`;
// A screenshot main holds for ThemeRead's card is served at THEME_SHOT_URL_PREFIX plus its id.
export const THEME_SHOT_PATH = '/theme-shot/';
export const THEME_SHOT_URL_PREFIX: string = `${APP_ORIGIN}${THEME_SHOT_PATH}`;
export const THEME_SHOT_ID: RegExp = /^[0-9a-f]{32}$/;
/** Whether `url` is where a desktop page loads a screenshot main holds, and nothing else. */
export const isThemeShotUrl = (url: string): boolean => url.startsWith(THEME_SHOT_URL_PREFIX) && THEME_SHOT_ID.test(url.slice(THEME_SHOT_URL_PREFIX.length));

/**
 * A moving wallpaper's flash check, as cache/<sha256>/flash.json holds it. `allowed` is this computer's user's "Allow flashing
 * for this file", which only core writes, on the theme editor's request; no theme file or archive carries it.
 */
export interface FlashRecord {
  readonly flagged: boolean;
  readonly atMs?: number;
  readonly kind?: 'general' | 'red';
  readonly allowed?: boolean;
}

export const isFlashRecord = (value: unknown): value is FlashRecord => {
  if (typeof value !== 'object' || value === null) return false;
  const { flagged, atMs, kind, allowed } = value as Record<string, unknown>;
  return typeof flagged === 'boolean'
    // an animated image has a frame cap and no duration cap, so no length bounds the time
    && (atMs === undefined || (typeof atMs === 'number' && Number.isSafeInteger(atMs) && atMs >= 0))
    && (kind === undefined || kind === 'general' || kind === 'red')
    && (allowed === undefined || typeof allowed === 'boolean');
};

// The flash rule a stored check ran under. A flash.json of another version is read as no check: its image stays still and is
// analysed again, and the allowance it holds is kept.
export const FLASH_CHECK_VERSION = 2;

/** A flash check as cache/<sha256>/flash.json holds it under today's rule. */
export const isStoredFlashRecord = (value: unknown): value is FlashRecord => isFlashRecord(value) && (value as { version?: unknown }).version === FLASH_CHECK_VERSION;

/** Whether a moving wallpaper may play: checked, and either not flagged or allowed on this computer. */
export const flashPlayable = (record: FlashRecord | undefined): boolean => record !== undefined && (!record.flagged || record.allowed === true);

/** The 8 colors of each look the theme renderer proposes from a wallpaper. */
export interface WallpaperPalette {
  readonly dark: LookColors;
  readonly light: LookColors;
}

const HEX6 = /^#[0-9a-f]{6}$/;
export const isWallpaperPalette = (value: unknown): value is WallpaperPalette =>
  typeof value === 'object' && value !== null
  && (['dark', 'light'] as const).every((kind) => {
    const colors = (value as Record<string, unknown>)[kind];
    return typeof colors === 'object' && colors !== null && LOOK_SEEDS.every((seed) => typeof (colors as Record<string, unknown>)[seed] === 'string' && HEX6.test((colors as Record<string, string>)[seed]!));
  });

/** A wallpaper core stored for a theme to name: its blob, its asset entry and what the renderer derived from it. */
export interface WallpaperImport {
  readonly sha256: string;
  readonly asset: AssetMeta;
  readonly stats: ImageStats;
  readonly palette: WallpaperPalette;
  // a moving wallpaper's flash check, with this computer's allowance
  readonly flash?: FlashRecord;
}

// Readability

/** An image's relative luminance (WCAG) at its 10th and 90th percentiles and its mean, from a 64x64 sample. */
export interface ImageStats {
  readonly p10: number;
  readonly p90: number;
  readonly mean: number;
}

export const isImageStats = (value: unknown): value is ImageStats =>
  typeof value === 'object' && value !== null
  && (['p10', 'p90', 'mean'] as const).every((key) => {
    const n = (value as Record<string, unknown>)[key];
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
  });

// A pixel of relative luminance `y` as the gray sRGB color of that luminance.
const grayOf = (y: number): Rgba => {
  const v = fromLinear(clamp(y, 0, 1));
  return [v, v, v, 1];
};

/** The color text sits on: the dim overlay in `dimColor` at `dim` over an image pixel of luminance `y`, composited as CSS does. */
export function dimmedBackdrop(dimColor: string, dim: number, y: number): Rgba {
  const base = parseHex(dimColor) ?? [0, 0, 0, 1];
  return over(colorMix(withAlpha(base, 1), clamp(dim, 0, 1), [0, 0, 0, 0]), grayOf(y));
}

/**
 * The lowest contrast of `color` over every ground between `dark` and `light`: 1 when they lie on both sides of its luminance,
 * since a ground between them matches it.
 */
export function contrastOverRange(color: Rgba | string, dark: Rgba, light: Rgba): number {
  const y = luminance(typeof color === 'string' ? parseHex(color) ?? [0, 0, 0, 1] : color);
  if ((luminance(dark) < y) !== (luminance(light) < y)) return 1;
  return Math.min(contrast(color, dark), contrast(color, light));
}

/** The lowest contrast of any of `texts` over the dimmed image, between its darker and its lighter percentile. */
export function contrastOverImage(texts: readonly string[], dimColor: string, dim: number, stats: ImageStats): number {
  const [dark, light] = [dimmedBackdrop(dimColor, dim, stats.p10), dimmedBackdrop(dimColor, dim, stats.p90)];
  return Math.min(...texts.map((text) => contrastOverRange(text, dark, light)));
}

// The step the raised dim searches in.
const DIM_STEP = 0.01;

/**
 * The least dim from `dim` up that keeps every one of `texts` at `min` over the image; at 1 the overlay is the pane's own
 * color, which paneTexts' colors reach, so the search always ends.
 */
export function readableDim(texts: readonly string[], dimColor: string, dim: number, stats: ImageStats, min: number = AA): number {
  if (contrastOverImage(texts, dimColor, dim, stats) >= min) return dim;
  for (let step = Math.ceil(clamp(dim, 0, 1) / DIM_STEP - 1e-9); step * DIM_STEP <= 1 + 1e-9; step++) {
    const candidate = Math.round(step * DIM_STEP * 100) / 100;
    if (contrastOverImage(texts, dimColor, candidate, stats) >= min) return candidate;
  }
  return 1;
}

// The plain text each panel draws straight on its pane, which its wallpaper's dim keeps at AA. Faint and colored text adapt in
// color instead (wallpaper-text.ts, D124).
const PLAIN_TEXT: readonly TokenName[] = ['--d-text', '--d-muted'];
export const PANE_TEXT: Readonly<Record<Panel, readonly TokenName[]>> = {
  titlebar: PLAIN_TEXT,
  sidebar: PLAIN_TEXT,
  chat: [...PLAIN_TEXT, '--d-status-text', '--d-status-value', '--d-run-label', '--d-thinking-label', '--d-thinking-text'],
  editor: PLAIN_TEXT,
  terminal: PLAIN_TEXT,
};

/** The opaque color of `panel`'s pane in a palette deriveLook gives: its dim overlay's color and the ground of its plain text. */
export const paneColor = (palette: Readonly<Record<TokenName, string>>, panel: Panel): string => palette[PANE_TOKENS[panel]]!.slice(0, 7);

/**
 * The colors of `panel`'s PANE_TEXT that read at AA on its plain pane. One below AA there is the palette's contrast error
 * (checkPalette), which no dim fixes, so it raises none.
 */
export function paneTexts(palette: Readonly<Record<TokenName, string>>, panel: Panel): string[] {
  const pane = paneColor(palette, panel);
  return PANE_TEXT[panel].map((token) => palette[token]!).filter((color) => contrast(color, pane) >= AA);
}

/** A header's layer in its opaque `color`, over its panel's dim overlay in `dimColor` at the `dim` the panel shows. */
export interface HeaderLayer {
  readonly color: string;
  readonly dimColor: string;
  readonly dim: number;
}

/** The color a header's text sits on over an image pixel of luminance `y`: its layer at headerAlpha over the panel's dimmed image. */
export function headerBackdrop(layer: HeaderLayer, headerDim: number, y: number): Rgba {
  const top = withAlpha(parseHex(layer.color) ?? [0, 0, 0, 1], 1);
  return over(colorMix(top, headerAlpha(headerDim, layer.dim), TRANSPARENT), dimmedBackdrop(layer.dimColor, layer.dim, y));
}

/** The lowest contrast of any of `texts` over a header at `headerDim`, between the image's darker and its lighter percentile. */
export function contrastOverHeader(texts: readonly string[], layer: HeaderLayer, headerDim: number, stats: ImageStats): number {
  const [dark, light] = [headerBackdrop(layer, headerDim, stats.p10), headerBackdrop(layer, headerDim, stats.p90)];
  return Math.min(...texts.map((text) => contrastOverRange(text, dark, light)));
}

/**
 * The least header dim from `headerDim` up that keeps every one of `texts` at `min` over the image; at 1 the header is its own
 * color, which headerTexts' colors reach, so the search always ends.
 */
export function readableHeaderDim(texts: readonly string[], layer: HeaderLayer, headerDim: number, stats: ImageStats, min: number = AA): number {
  if (contrastOverHeader(texts, layer, headerDim, stats) >= min) return headerDim;
  for (let step = Math.ceil(clamp(headerDim, 0, 1) / DIM_STEP - 1e-9); step * DIM_STEP <= 1 + 1e-9; step++) {
    const candidate = Math.round(step * DIM_STEP * 100) / 100;
    if (contrastOverHeader(texts, layer, candidate, stats) >= min) return candidate;
  }
  return 1;
}

// The plain text a pane's header draws on its header token.
export const HEADER_TEXT: readonly TokenName[] = PLAIN_TEXT;

/** The opaque color of `panel`'s header in a palette deriveLook gives: its layer's color and the ground of its plain text. */
export const headerColor = (palette: Readonly<Record<TokenName, string>>, panel: HeaderPanel): string => palette[HEADER_TOKENS[panel]]!.slice(0, 7);

/** The colors of HEADER_TEXT that read at AA on `panel`'s plain header; one below is the palette's contrast error, as in paneTexts. */
export function headerTexts(palette: Readonly<Record<TokenName, string>>, panel: HeaderPanel): string[] {
  const header = headerColor(palette, panel);
  return HEADER_TEXT.map((token) => palette[token]!).filter((color) => contrast(color, header) >= AA);
}

// damocles.desktop.themes.wallpaperContrast: raise the dim until the pane's plain text reads at AA and then the header dim until
// the header's does, or keep both and say so
export type WallpaperContrast = 'raiseDim' | 'warn';

/** A color drawn on `fill`, which lies over the `dimColor` overlay at `dim` on a wallpaper. */
export interface ProtectedColor {
  readonly color: string;
  readonly fill: string;
  readonly dimColor: string;
  readonly dim: number;
}

/**
 * The least alpha from `from` up at which every fill keeps its color at `min` over any image: a pixel composites between the
 * black and the white one, so no sampling of the image is needed. 1 when no lesser alpha does.
 */
export function protectionAlpha(colors: readonly ProtectedColor[], min: number, from = 0): number {
  const checks = colors.map(({ color, fill, dimColor, dim }) => ({
    color, top: withAlpha(parseHex(fill) ?? [0, 0, 0, 1], 1), black: dimmedBackdrop(dimColor, dim, 0), white: dimmedBackdrop(dimColor, dim, 1),
  }));
  for (let step = Math.max(0, Math.ceil(clamp(from, 0, 1) / DIM_STEP - 1e-9)); step * DIM_STEP < 1; step++) {
    const alpha = Math.round(step * DIM_STEP * 100) / 100;
    const reads = checks.every(({ color, top, black, white }) => {
      const layer = colorMix(top, alpha, TRANSPARENT);
      return contrastOverRange(color, over(layer, black), over(layer, white)) >= min;
    });
    if (reads) return alpha;
  }
  return 1;
}

// The tones a status strip paints (BANNER_TONE, the editor's strips).
const STRIP_TONES = ['warning', 'danger', 'success', 'info'] as const;

/**
 * The status strips' background alpha while `regions` show: the least from the surface alpha up at which each tone's text
 * keeps AA on its strip, the tone's fill at STATUS_STRIP_TINT over --d-bg, over any image of any region.
 */
export function stripAlpha(palette: Readonly<Record<TokenName, string>>, regions: readonly Pick<PanelWallpaper, 'panel' | 'dim'>[], surfaceAlpha: number): number {
  const bg = parseHex(palette['--d-bg']!) ?? [0, 0, 0, 1];
  const strips = STRIP_TONES.map((tone) => ({
    color: palette[toneTextToken(tone)]!,
    fill: formatHex(over(withAlpha(parseHex(palette[fillToken(tone)]!) ?? bg, STATUS_STRIP_TINT), withAlpha(bg, 1))),
  }));
  return protectionAlpha(regions.flatMap((region) => strips.map((strip) => ({ ...strip, dimColor: paneColor(palette, region.panel), dim: region.dim }))), AA, surfaceAlpha);
}
