// Faint and colored text and the sidebar's project letters over a wallpaper (docs/invariants.md D124): page-only values per
// wallpapered panel that read at least as well as that panel's plain text over its image, at the dim plain text sets, and keep
// every pair checkPalette passed. Pure: main and the theme editor import it.
import type { AvatarLook } from './avatar';
import { colorMix, formatHex, fromOklch, over, quantize, toLinear, toOklch, TRANSPARENT, withAlpha, type Rgba } from './color';
import { AA, avatarContrast, avatarReads, BACKGROUND_ANSI, contrastPairs, luminance, type ContrastPair } from './contrast';
import { avatarLook, constraintsOf, furthestAvatarLook, HUE_RANGES, L_STEP, MIX_STEP, rgbaPalette, type Constraint } from './derive';
import { isHeaderPanel, type Panel } from './limits';
import type { CssRegion } from './schema';
import {
  ANSI_TOKENS, AVATAR_TOKENS, FOLLOWING_TOKENS, isValidTokenValue, HEADER_TOKENS, HUES, hueTextToken, PANE_TOKENS, SAFETY_HUES, safetyTextToken, SYNTAX_TOKENS, TONES, toneTextToken, toneToken, type FollowingToken, type Hue,
  type LookKind, type ThemePalette, type TokenName,
} from './tokens';
import {
  contrastOverHeader, contrastOverImage, dimmedBackdrop, headerAlpha, headerBackdrop, headerColor, headerTexts, paneColor, paneTexts, readableDim, readableHeaderDim, type ImageStats, type PanelWallpaper,
  type WallpaperContrast,
} from './wallpapers';

// Region inputs remembered per palette and kind; a slider drag adds one per value it passes.
const MAX_REGIONS = 256;

/** Faint text and the tokens that follow --d-faint: each moves by a mix toward --d-text, as the D48 text-on-tint shades do. */
export const NEUTRAL_TEXT: readonly TokenName[] = [
  '--d-faint', '--d-faint-text', ...(Object.keys(FOLLOWING_TOKENS) as FollowingToken[]).filter((token) => FOLLOWING_TOKENS[token] === '--d-faint'),
];

const COLORED_TEXT: readonly TokenName[] = [
  ...TONES.flatMap((tone) => [toneToken(tone), toneTextToken(tone)]), ...HUES.map(hueTextToken), ...SAFETY_HUES.map(safetyTextToken), '--d-status-cache', ...SYNTAX_TOKENS, ...ANSI_TOKENS,
];
type RangedHue = Exclude<Hue, 'gray'>;
// Hue and safety text, whose every move stays inside its hue's range as its hex shows it, as deriveHues keeps it.
const HUE_TEXT: ReadonlyMap<TokenName, RangedHue> = new Map([
  ...HUES.filter((hue): hue is RangedHue => hue !== 'gray').map((hue): [TokenName, RangedHue] => [hueTextToken(hue), hue]),
  ...SAFETY_HUES.map((hue): [TokenName, RangedHue] => [safetyTextToken(hue), hue]),
]);
const COLORED: Readonly<Record<LookKind, readonly TokenName[]>> = {
  dark: COLORED_TEXT.filter((token) => token !== BACKGROUND_ANSI.dark),
  light: COLORED_TEXT.filter((token) => token !== BACKGROUND_ANSI.light),
};

/** Colored text of a `kind` look, which moves in OKLCH lightness only: every one but the ANSI slot of the background's polarity, a fill. */
export const coloredText = (kind: LookKind): readonly TokenName[] => COLORED[kind];

/** A wallpapered panel as the window shows it: the dim and the header dim it shows at, and its image's luminance once measured. */
export interface TextRegion extends Pick<PanelWallpaper, 'panel' | 'dim' | 'headerDim'> {
  readonly stats: ImageStats | undefined;
}

/**
 * What a panel draws text on over its image: the dimmed image between its darker and lighter percentile, and the ratio its
 * plain text reaches there capped at AA; the same for its header while the header lays a layer over the dim.
 */
export interface TextGround {
  readonly between: readonly [Rgba, Rgba];
  readonly target: number;
  readonly header?: { readonly between: readonly [Rgba, Rgba]; readonly target: number };
}

/** `region`'s ground; undefined until its image is measured. */
export function textGround(palette: ThemePalette, region: TextRegion): TextGround | undefined {
  const { panel, dim, headerDim, stats } = region;
  if (!stats) return undefined;
  const dimColor = paneColor(palette, panel);
  const ground: TextGround = {
    between: [dimmedBackdrop(dimColor, dim, stats.p10), dimmedBackdrop(dimColor, dim, stats.p90)],
    target: Math.min(AA, contrastOverImage(paneTexts(palette, panel), dimColor, dim, stats)),
  };
  if (headerDim === undefined || !isHeaderPanel(panel) || headerAlpha(headerDim, dim) === 0) return ground;
  const layer = { color: headerColor(palette, panel), dimColor, dim };
  return {
    ...ground,
    header: {
      between: [headerBackdrop(layer, headerDim, stats.p10), headerBackdrop(layer, headerDim, stats.p90)],
      target: Math.min(AA, contrastOverHeader(headerTexts(palette, panel), layer, headerDim, stats)),
    },
  };
}

/** Every color between two ends that text must contrast with at `min`, read as contrastOverRange reads them. */
interface Range {
  readonly between: readonly [Rgba, Rgba];
  readonly min: number;
}

const groundRanges = (ground: TextGround): Range[] => [
  { between: ground.between, min: ground.target },
  ...(ground.header ? [{ between: ground.header.between, min: ground.header.target }] : []),
];

interface Move {
  readonly steps: number;
  readonly at: (step: number) => Rgba;
  // the luminance of at(step), which every constraint reads
  readonly y: (step: number) => number;
}

/** `color` moved toward `toward`'s side: by a mix toward it, or in OKLCH lightness alone through fromOklch, which keeps the hue. */
function moveOf(color: Rgba, how: 'mix' | 'lightness', toward: Rgba): Move {
  const start = quantize(color);
  const lch = toOklch(start);
  const up = toOklch(toward).l > lch.l;
  const candidate = how === 'mix'
    ? (step: number): Rgba => quantize(colorMix(toward, Math.min(1, step * MIX_STEP), start))
    : (step: number): Rgba => quantize(fromOklch({ ...lch, l: up ? Math.min(1, lch.l + step * L_STEP) : Math.max(0, lch.l - step * L_STEP) }));
  const shown = new Map<number, { readonly c: Rgba; readonly y: number }>();
  const of = (step: number): { readonly c: Rgba; readonly y: number } => {
    let known = shown.get(step);
    if (!known) {
      const c = step === 0 ? start : candidate(step);
      shown.set(step, (known = { c, y: luminance(c) }));
    }
    return known;
  };
  return { steps: how === 'mix' ? Math.round(1 / MIX_STEP) : Math.ceil((up ? 1 - lch.l : lch.l) / L_STEP), at: (step) => of(step).c, y: (step) => of(step).y };
}

// Both searches are binary: along a move toward --d-text's side, contrast with a ground on the other side only rises (see D124).
/**
 * The least step after 0 that `ok` accepts, given it refuses step 0; undefined when none does. The last step, the
 * dearest candidate (fromOklch's gamut search), is read only when no earlier one passes.
 */
function leastStep(steps: number, ok: (step: number) => boolean): number | undefined {
  let [lo, hi] = [0, steps];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  return hi < steps || ok(steps) ? hi : undefined;
}

/** The furthest step up to `steps` that `ok` accepts, given it accepts step 0. */
function lastStep(steps: number, ok: (step: number) => boolean): number {
  if (ok(steps)) return steps;
  let [lo, hi] = [0, steps];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** A constraint by the luminances of its backdrops, so a candidate costs one luminance. */
interface Bound {
  readonly dark: number;
  readonly light: number;
  readonly min: number;
}

function boundOf(constraint: Constraint | Range): Bound {
  if (!('against' in constraint)) return { dark: luminance(constraint.between[0]), light: luminance(constraint.between[1]), min: constraint.min };
  const y = luminance(constraint.against);
  return { dark: y, light: y, min: constraint.min };
}

const ratio = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
// ratioUnder from luminances: 1 when the backdrops lie on both sides of the text, as contrastOverRange reads them
const ratioOf = (y: number, bound: Bound): number => ((bound.dark < y) !== (bound.light < y) ? 1 : Math.min(ratio(y, bound.dark), ratio(y, bound.light)));
const meets = (y: number, bound: Bound): boolean => ratioOf(y, bound) >= bound.min;
const meetsAll = (bounds: readonly Bound[]) => (y: number): boolean => bounds.every((bound) => meets(y, bound));

/**
 * The least step of `move` that `allowed` takes and that meets every one of `reach` and `held`; a held bound the start misses is
 * reached as `reach` is, and the rest are kept. When no step does both, the furthest allowed step that keeps them, `short`, or
 * the start.
 */
function adapt(move: Move, reach: readonly Bound[], held: readonly Bound[], allowed: (step: number) => boolean = () => true): { readonly step: number; readonly short: boolean } {
  const y = move.y(0);
  const kept = meetsAll(held.filter((bound) => meets(y, bound)));
  const reached = meetsAll([...reach, ...held.filter((bound) => !meets(y, bound))]);
  if (reached(y)) return { step: 0, short: false };
  const least = leastStep(move.steps, (at) => reached(move.y(at)));
  // every step from `least` on reaches, so a short answer lies below it
  let furthest: number;
  if (least === undefined) furthest = lastStep(move.steps, (at) => kept(move.y(at)));
  else {
    let at = least;
    for (; at <= move.steps && kept(move.y(at)); at++) if (allowed(at)) return { step: at, short: false };
    furthest = at > least ? least - 1 : lastStep(least, (step) => kept(move.y(step)));
  }
  while (furthest > 0 && !allowed(furthest)) furthest--;
  return { step: furthest, short: true };
}

/** The panel each region of a theme's custom CSS draws in. */
export const CSS_REGION_PANELS: Readonly<Record<CssRegion, Panel>> = {
  transcript: 'chat', composerStatus: 'chat', chatChrome: 'chat', sidebar: 'sidebar', titlebar: 'titlebar', editorChrome: 'editor', terminalChrome: 'terminal',
};
// The regions with a root on a pane's header: their text reads over the header's layer as well as the pane's ground. chatChrome's
// mention and attach button roots sit on the composer, and the starred strip's flat tabs on the chat pane above the header, not
// on the header, and are held to the header's range too.
const HEADER_CSS_REGIONS: ReadonlySet<CssRegion> = new Set(['chatChrome', 'editorChrome', 'terminalChrome']);

/** What `region`'s text is drawn on: its panel's ground, with the header's range only for a region on the header. */
export function cssRegionGround(region: CssRegion, grounds: Readonly<Partial<Record<Panel, TextGround>>>): TextGround | undefined {
  const ground = grounds[CSS_REGION_PANELS[region]];
  if (ground?.header === undefined || HEADER_CSS_REGIONS.has(region)) return ground;
  return { between: ground.between, target: ground.target };
}

/**
 * A literal color of a theme's custom CSS moved in OKLCH lightness toward `toward` (--d-text) until its blend reads over `ground`,
 * keeping the lesser of its start contrast and AA with each of `held`, its region's backgrounds (docs/invariants.md D124). Where
 * no move does both, the start or the furthest move that keeps them, whichever reads better.
 */
export function adaptLiteralColor(color: Rgba, ground: TextGround, toward: Rgba, held: readonly Rgba[] = []): Rgba {
  // the alpha the color is painted at, as hex writes it
  const alpha = Math.round(color[3] * 255) / 255;
  const move = moveOf(withAlpha(color, 1), 'lightness', toward);
  const ranges = groundRanges(ground);
  const backdrops = (ends: readonly Rgba[]): readonly Backdrop[] => ends.map((end) => ({ end, y: luminance(end) }));
  // the color's lowest contrast at `step` over `ends`, on its blend; ends on both sides of it read at 1:1
  const contrastAt = (step: number, ends: readonly Backdrop[]): number => {
    const y = move.y(step);
    if (ends.some((end) => end.y < y) && ends.some((end) => end.y >= y)) return 1;
    const shown = move.at(step);
    let lowest = Number.POSITIVE_INFINITY;
    for (const { end, y: under } of ends) lowest = Math.min(lowest, ratio(alpha === 1 ? y : blendLuminance(shown, alpha, end), under));
    return lowest;
  };
  const reaching = ranges.map(({ between, min }) => ({ ends: backdrops(between), min }));
  const holding = held.filter((background) => background[3] > 0)
    .flatMap((background) => (background[3] === 1 ? [[background]] : ranges.map(({ between }) => between.map((end) => over(background, end)))))
    .map((ends) => {
      const at = backdrops(ends);
      return { ends: at, min: Math.min(AA, contrastAt(0, at)) };
    });
  // the lowest share of its target the color at `step` reaches over any range
  const reach = (step: number): number => Math.min(...reaching.map(({ ends, min }) => contrastAt(step, ends) / min));
  const keeps = (step: number): boolean => holding.every(({ ends, min }) => contrastAt(step, ends) >= min);
  if (reach(0) >= 1) return color;
  const reached = leastStep(move.steps, (at) => reach(at) >= 1);
  if (reached !== undefined && keeps(reached)) return withAlpha(move.at(reached), color[3]);
  const furthest = lastStep(move.steps, keeps);
  return reach(furthest) > reach(0) ? withAlpha(move.at(furthest), color[3]) : color;
}

interface Backdrop {
  readonly end: Rgba;
  readonly y: number;
}

/** luminance(over(withAlpha(color, alpha), end)) for an opaque `end`, without the arrays, for the search's inner loop. */
function blendLuminance(color: Rgba, alpha: number, end: Rgba): number {
  const rest = 1 - alpha;
  return 0.2126 * toLinear(alpha * color[0] + rest * end[0]) + 0.7152 * toLinear(alpha * color[1] + rest * end[1]) + 0.0722 * toLinear(alpha * color[2] + rest * end[2]);
}

/** A text token that falls short of its panel's target, with its lowest ratio over what the panel draws and the target there. */
export interface ShortText {
  readonly panel: Panel;
  readonly token: TokenName;
  readonly ratio: number;
  readonly target: number;
}

export interface WallpaperText {
  // only the tokens that change, per panel that changes any
  readonly tokens: Readonly<Partial<Record<Panel, ThemePalette>>>;
  // every measured region's ground
  readonly grounds: Readonly<Partial<Record<Panel, TextGround>>>;
  readonly short: readonly ShortText[];
}

/** A pair whose backdrop is a translucent layer over a pane or header token: the layer as it paints, over that token. */
interface LayerPair {
  // the layer token and its alpha, which every pair on the same layer shares
  readonly key: string;
  readonly layer: Rgba;
  readonly over: TokenName;
  readonly min: number;
}

interface TextToken {
  readonly token: TokenName;
  readonly hex: string;
  readonly how: 'mix' | 'lightness';
  // its candidates, which every region shares
  readonly move: Move;
  // the pairs checkPalette passes for the token, inside the palette
  readonly held: readonly Bound[];
  readonly layers: readonly LayerPair[];
  // the steps it may take: for hue and safety text, those inside its hue's range
  readonly allowed?: (step: number) => boolean;
}

interface PanelText {
  readonly tokens: ThemePalette;
  readonly ground: TextGround;
  readonly short: readonly ShortText[];
}

interface LookText {
  readonly kind: LookKind;
  readonly toward: Rgba;
  readonly texts: readonly TextToken[];
  readonly regions: Map<string, PanelText | undefined>;
}

const PAIRS_BY_TEXT = new Map<LookKind, ReadonlyMap<TokenName, readonly ContrastPair[]>>();
function pairsByText(kind: LookKind): ReadonlyMap<TokenName, readonly ContrastPair[]> {
  let byText = PAIRS_BY_TEXT.get(kind);
  if (!byText) {
    const grouped = new Map<TokenName, ContrastPair[]>();
    for (const pair of contrastPairs(kind)) grouped.set(pair.fg, [...(grouped.get(pair.fg) ?? []), pair]);
    PAIRS_BY_TEXT.set(kind, (byText = grouped));
  }
  return byText;
}

const PANE_OR_HEADER: ReadonlySet<TokenName> = new Set([...Object.values(PANE_TOKENS), ...Object.values(HEADER_TOKENS)]);

/** The tokens a `kind` palette adapts, each with its held pairs; none when --d-text does not parse, since every move heads for it. */
function lookText(palette: ThemePalette, kind: LookKind): LookText | undefined {
  const colors = rgbaPalette(palette);
  const toward = colors.get('--d-text');
  if (!toward) return undefined;
  const byText = pairsByText(kind);
  const layers = new Map<string, Rgba>();
  const texts = [...NEUTRAL_TEXT.map((token) => [token, 'mix'] as const), ...coloredText(kind).map((token) => [token, 'lightness'] as const)].flatMap(([token, how]): TextToken[] => {
    const color = colors.get(token);
    if (color?.[3] !== 1) return [];
    const pairs = byText.get(token) ?? [];
    const y = luminance(color);
    const held = constraintsOf(token, pairs, colors).map(boundOf).filter((bound) => meets(y, bound));
    const layered = pairs.flatMap((pair): LayerPair[] => {
      if ('token' in pair.bg || pair.rule === 'fill' || !PANE_OR_HEADER.has(pair.bg.over)) return [];
      const { layer: name, alpha } = pair.bg;
      const key = `${name} ${alpha ?? ''}`;
      let layer = layers.get(key);
      const base = colors.get(name);
      if (!layer && base) layers.set(key, (layer = alpha === undefined ? base : colorMix(base, alpha, TRANSPARENT)));
      return layer ? [{ key, layer, over: pair.bg.over, min: pair.min }] : [];
    });
    const move = moveOf(color, how, toward);
    const hue = HUE_TEXT.get(token);
    if (hue === undefined) return [{ token, hex: formatHex(color), how, move, held, layers: layered }];
    const [from, to] = HUE_RANGES[hue];
    const allowed = (step: number): boolean => {
      const { h } = toOklch(move.at(step));
      return h >= from && h <= to;
    };
    return [{ token, hex: formatHex(color), how, move, held, layers: layered, allowed }];
  });
  return { kind, toward, texts, regions: new Map() };
}

/**
 * The sidebar's project letters over its ground: avatarLook's nearest lightness toward --d-text's side at which every hue reads
 * there on its tint; the title bar's letter sits on its opaque chip, and the overlay's are trusted UI. When none does, the
 * furthest step that keeps every ground the theme's letter reads on, short.
 */
function avatarText(palette: ThemePalette, look: LookText, ground: TextGround): { readonly tokens: ThemePalette; readonly short?: ShortText } {
  const [l, c] = AVATAR_TOKENS.map((token) => palette[token]);
  if (l === undefined || c === undefined || !isValidTokenValue('--d-avatar-l', l) || !isValidTokenValue('--d-avatar-c', c)) return { tokens: {} };
  const from = Number(l);
  const direction = toOklch(look.toward).l > from ? 1 : -1;
  const reads = (avatar: AvatarLook): boolean => avatarReads(avatar, look.kind, [ground.between], ground.target);
  const shown = avatarLook(palette, look.kind, { from, direction, ok: reads }) ?? furthestAvatarLook(palette, look.kind, { l: from, c: Number(c) }, direction);
  const tokens: Record<TokenName, string> = {};
  if (String(shown.l) !== l) tokens['--d-avatar-l'] = String(shown.l);
  if (String(shown.c) !== c) tokens['--d-avatar-c'] = String(shown.c);
  if (reads(shown)) return { tokens };
  const [worst] = avatarContrast(shown, look.kind, [ground.between]);
  return { tokens, short: { panel: 'sidebar', token: '--d-avatar-l', ratio: worst!.ratio, target: ground.target } };
}

function panelText(palette: ThemePalette, look: LookText, region: TextRegion): PanelText | undefined {
  const ground = textGround(palette, region);
  if (!ground) return undefined;
  const { panel } = region;
  const reach = groundRanges(ground).map(boundOf);
  // A pair on a translucent layer over the pane or header is held over the image too, which no plain pair covers (see D124);
  // every token on the same layer shares the bound.
  const composites = new Map<string, Bound>();
  const layerBounds = (text: TextToken): Bound[] => text.layers.flatMap(({ key, layer, over: under, min }): Bound[] => {
    const header = isHeaderPanel(panel) && under === HEADER_TOKENS[panel];
    if (under !== PANE_TOKENS[panel] && !header) return [];
    const shown = header ? (ground.header ?? ground) : ground;
    const id = `${key} ${shown === ground ? 'pane' : 'header'} ${min}`;
    let bound = composites.get(id);
    if (!bound) composites.set(id, (bound = boundOf({ between: [over(layer, shown.between[0]), over(layer, shown.between[1])], min: Math.min(min, shown.target) })));
    return [bound];
  });
  const tokens: Record<TokenName, string> = {};
  const short: ShortText[] = [];
  for (const text of look.texts) {
    const layered = layerBounds(text);
    const adapted = adapt(text.move, reach, [...text.held, ...layered], text.allowed);
    const hex = formatHex(text.move.at(adapted.step));
    if (hex !== text.hex) tokens[text.token] = hex;
    if (!adapted.short) continue;
    const y = text.move.y(adapted.step);
    const worst = [...reach, ...layered].reduce((a, b) => (ratioOf(y, b) / b.min < ratioOf(y, a) / a.min ? b : a));
    short.push({ panel, token: text.token, ratio: ratioOf(y, worst), target: worst.min });
  }
  if (panel === 'sidebar') {
    const avatar = avatarText(palette, look, ground);
    Object.assign(tokens, avatar.tokens);
    if (avatar.short) short.push(avatar.short);
  }
  return { tokens, ground, short };
}

const LOOKS = new WeakMap<ThemePalette, Partial<Record<LookKind, LookText | undefined>>>();

/**
 * Each region's faint and colored text, moved toward --d-text's side until it reads over its ground, from `palette`, the shown
 * look's (opaque panes). Memoized per palette object and per region inputs, so a change to one panel recomputes that panel alone.
 */
export function wallpaperText(palette: ThemePalette, kind: LookKind, regions: readonly TextRegion[]): WallpaperText {
  let byKind = LOOKS.get(palette);
  if (!byKind) LOOKS.set(palette, (byKind = {}));
  if (!Object.hasOwn(byKind, kind)) byKind[kind] = lookText(palette, kind);
  const look = byKind[kind];
  const tokens: Partial<Record<Panel, ThemePalette>> = {};
  const grounds: Partial<Record<Panel, TextGround>> = {};
  const short: ShortText[] = [];
  if (!look) return { tokens, grounds, short };
  for (const region of regions) {
    const key = region.stats ? `${region.panel} ${region.dim} ${region.headerDim ?? ''} ${region.stats.p10} ${region.stats.p90}` : undefined;
    if (key === undefined) continue;
    if (!look.regions.has(key)) {
      if (look.regions.size >= MAX_REGIONS) look.regions.clear();
      look.regions.set(key, panelText(palette, look, region));
    }
    const shown = look.regions.get(key);
    if (!shown) continue;
    grounds[region.panel] = shown.ground;
    if (Object.keys(shown.tokens).length > 0) tokens[region.panel] = shown.tokens;
    short.push(...shown.short);
  }
  return { tokens, grounds, short };
}

/** The dim a panel shows at, and its plain text's lowest contrast over the image at the dim it was given; the same for its header. */
export interface WallpaperReading {
  readonly dim: number;
  // undefined when the image's luminance is unknown or the pane has no plain text that reads on it
  readonly ratio?: number;
  // only while the header lays a layer over the shown dim (headerAlpha)
  readonly headerDim?: number;
  // over the shown dim, at the header dim it was given; undefined as ratio is, for the header's text
  readonly headerRatio?: number;
}

/**
 * How `wallpaper`'s panel reads over its image: under raiseDim its dim is raised until paneTexts reach AA, then its header dim,
 * over that dim, until headerTexts do. A header dim the shown dim covers lays no layer, so the header's text reads over the
 * pane's dimmed image: under raiseDim, header text the pane's plain text does not hold raises the header dim above that dim.
 */
export function wallpaperReading(palette: ThemePalette, wallpaper: Pick<PanelWallpaper, 'panel' | 'dim' | 'headerDim'>, stats: ImageStats | undefined, setting: WallpaperContrast): WallpaperReading {
  const { panel, headerDim } = wallpaper;
  const pane = paneReading(palette, wallpaper, stats, setting);
  if (headerDim === undefined || !isHeaderPanel(panel)) return pane;
  const texts = headerTexts(palette, panel);
  const layer = { color: headerColor(palette, panel), dimColor: paneColor(palette, panel), dim: pane.dim };
  if (headerAlpha(headerDim, pane.dim) === 0) {
    const plain = paneTexts(palette, panel);
    if (!stats || setting !== 'raiseDim' || texts.every((text) => plain.includes(text))) return pane;
    const raised = readableHeaderDim(texts, layer, pane.dim, stats);
    return headerAlpha(raised, pane.dim) === 0 ? pane : { ...pane, headerDim: raised, headerRatio: contrastOverHeader(texts, layer, headerDim, stats) };
  }
  if (!stats || texts.length === 0) return { ...pane, headerDim };
  const headerRatio = contrastOverHeader(texts, layer, headerDim, stats);
  return { ...pane, headerDim: setting === 'raiseDim' ? readableHeaderDim(texts, layer, headerDim, stats) : headerDim, headerRatio };
}

/** The faint and colored text colors that Advanced overrides hold below their target over `panel`'s image at the dims `reading` shows. */
export function shortTexts(palette: ThemePalette, kind: LookKind, panel: Panel, reading: WallpaperReading, stats: ImageStats | undefined): TokenName[] {
  if (!stats) return [];
  const region: TextRegion = { panel, dim: reading.dim, ...(reading.headerDim === undefined ? {} : { headerDim: reading.headerDim }), stats };
  return wallpaperText(palette, kind, [region]).short.map((entry) => entry.token);
}

function paneReading(palette: ThemePalette, wallpaper: Pick<PanelWallpaper, 'panel' | 'dim'>, stats: ImageStats | undefined, setting: WallpaperContrast): WallpaperReading {
  const texts = paneTexts(palette, wallpaper.panel);
  if (!stats || texts.length === 0) return { dim: wallpaper.dim };
  const dimColor = paneColor(palette, wallpaper.panel);
  const ratio = contrastOverImage(texts, dimColor, wallpaper.dim, stats);
  return { dim: setting === 'raiseDim' ? readableDim(texts, dimColor, wallpaper.dim, stats) : wallpaper.dim, ratio };
}
