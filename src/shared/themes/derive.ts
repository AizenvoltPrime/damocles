import { AVATAR_REFERENCE, avatarChroma, type AvatarLook } from './avatar';
import { BUILTIN_PALETTES } from './builtin';
import { BLACK, colorMix, formatHex, fromOklch, parseHex, quantize, toOklch, WHITE, withAlpha, type Oklch, type Rgba } from './color';
import { AA, AVATAR_GROUNDS, avatarReads, BACKGROUND_ANSI, backdropColor, backdropTokens, contrast, contrastPairs, NON_TEXT, type ColorReader, type ContrastPair } from './contrast';
import type { LookColors } from './schema';
import {
  ANSI_TOKENS, DANGER_PRESS_TOKEN, FAINT_FILL_TOKEN, fillToken, FOLLOWING_TOKENS, FONT_TOKENS, HUE_DERIVED_TOKENS, HUES, hueTextToken, hueToken, isColorToken, isValidTokenValue, onHueToken, onToken, OPACITY_TOKEN, OVERRIDABLE_TOKENS,
  PANE_SOURCES, SAFETY_TOKENS, SEED_TONES, SHADOW_TOKEN, STRIP_ALPHA_TOKEN, STYLE_TOKENS, SURFACE_ALPHA_TOKEN, SYNTAX_TOKENS, TONES, toneTextToken, toneToken, type FollowingToken,
  type Hue, type LookKind, type SeedTone, type ThemePalette, type Tone, type TokenName,
} from './tokens';
import { paneColor } from './wallpapers';

// deriveLook: a look's 8 colors to every token of its kind (plan section 5.6). Offsets, mix ratios and alphas come
// from the built-in palette of the kind, so the built-in seeds derive close to it; its overrides make it exact.

const DERIVED_SURFACES = ['--d-card', '--d-hover', '--d-border', '--d-border2', '--d-input', '--d-code'] as const;
const SURFACE_CHROMA_CAP = 0.1;
// The danger fill's share in the close button's press shade over the title bar, before its lightness moves.
const DANGER_PRESS_SHARE = 0.8;
// The search steps: OKLCH lightness, and a share in a mix (wallpaper-text.ts searches in the same steps).
export const L_STEP = 0.001;
export const MIX_STEP = 0.005;

const builtinColor = (kind: LookKind, token: TokenName): Rgba => parseHex(BUILTIN_PALETTES[kind][token]!)!;
const alphaOf = (kind: LookKind, token: TokenName): number => builtinColor(kind, token)[3];

/** The share of `text` in a mix of `text` toward `panel` that best gives `target`, by least squares over the channels. */
function mixShare(text: Rgba, panel: Rgba, target: Rgba): number {
  const [num, den] = [0, 1, 2].reduce(([n, d], i) => [n + (target[i]! - panel[i]!) * (text[i]! - panel[i]!), d + (text[i]! - panel[i]!) ** 2], [0, 0]);
  return den === 0 ? 1 : Math.min(1, Math.max(0, num / den));
}

/** An OKLCH lightness and chroma offset from a base color. */
interface Step { readonly dl: number; readonly dc: number }

function stepOf(base: Rgba, target: Rgba): Step {
  const [from, to] = [toOklch(base), toOklch(target)];
  return { dl: to.l - from.l, dc: to.c - from.c };
}

/** `base` moved by `step`, its hue kept and its chroma capped. */
const stepped = (base: Oklch, { dl, dc }: Step): Rgba =>
  quantize(fromOklch({ l: base.l + dl, c: Math.min(SURFACE_CHROMA_CAP, Math.max(0, base.c + dc)), h: base.h }));

interface Reference {
  // from panel
  readonly surfaces: Readonly<Record<(typeof DERIVED_SURFACES)[number], Step>>;
  readonly muted: number;
  readonly faint: number;
  // from bg
  readonly scrim: Step;
  readonly shadow: Step;
  readonly shadowGeometry: string;
  readonly shadowAlpha: number;
}

function reference(kind: LookKind): Reference {
  const [bg, panel, text] = [builtinColor(kind, '--d-bg'), builtinColor(kind, '--d-panel'), builtinColor(kind, '--d-text')];
  const surfaces = Object.fromEntries(DERIVED_SURFACES.map((token) => [token, stepOf(panel, builtinColor(kind, token))])) as Reference['surfaces'];
  const shadow = /^(.*) (#[0-9a-f]{6,8})$/.exec(BUILTIN_PALETTES[kind][SHADOW_TOKEN]!)!;
  const shadowColor = parseHex(shadow[2]!)!;
  return {
    surfaces,
    muted: mixShare(text, panel, builtinColor(kind, '--d-muted')),
    faint: mixShare(text, panel, builtinColor(kind, '--d-faint')),
    scrim: stepOf(bg, builtinColor(kind, '--d-scrim')),
    shadow: stepOf(bg, shadowColor),
    shadowGeometry: shadow[1]!,
    shadowAlpha: shadowColor[3],
  };
}

const REFERENCES: Readonly<Record<LookKind, Reference>> = { dark: reference('dark'), light: reference('light') };

export interface Constraint { readonly against: Rgba; readonly min: number }

const passes = (c: Rgba, constraints: readonly Constraint[]): boolean => constraints.every(({ against, min }) => contrast(c, against) >= min);
const worst = (c: Rgba, constraints: readonly Constraint[]): number => Math.min(...constraints.map(({ against, min }) => contrast(c, against) / min));

/** `seed` with its OKLCH lightness moved to the nearest value `ok` accepts, hue and chroma kept; undefined when none does. */
function moveLightness(seed: Rgba, ok: (c: Rgba) => boolean): Rgba | undefined {
  const start = quantize(seed);
  if (ok(start)) return start;
  const lch = toOklch(seed);
  for (let step = 1; step * L_STEP <= 1; step++) {
    for (const l of [lch.l + step * L_STEP, lch.l - step * L_STEP]) {
      if (l < 0 || l > 1) continue;
      const candidate = quantize(fromOklch({ ...lch, l }));
      if (ok(candidate)) return candidate;
    }
  }
  return undefined;
}

/** `seed` with its lightness moved to the nearest value that meets every constraint; white or black when none does. */
function adjustLightness(seed: Rgba, constraints: readonly Constraint[]): Rgba {
  return moveLightness(seed, (c) => passes(c, constraints)) ?? (worst(WHITE, constraints) >= worst(BLACK, constraints) ? WHITE : BLACK);
}

/**
 * The nearest mix of `from` toward `to` to share `start` of `to` that meets every constraint, looking toward `to` first,
 * else the first from `start` toward `to` that meets the text ones (AA); `to` itself at worst.
 */
function mixUntil(from: Rgba, to: Rgba, start: number, constraints: readonly Constraint[]): Rgba {
  const mix = (share: number): Rgba => quantize(colorMix(to, share, from));
  const forward: Rgba[] = [];
  for (let share = start; share < 1; share += MIX_STEP) forward.push(mix(share));
  const backward: Rgba[] = [];
  for (let share = start - MIX_STEP; share >= 0; share -= MIX_STEP) backward.push(mix(share));
  const text = constraints.filter(({ min }) => min >= AA);
  return forward.find((c) => passes(c, constraints)) ?? backward.find((c) => passes(c, constraints)) ?? forward.find((c) => passes(c, text)) ?? quantize(to);
}

/**
 * `seed` as a solid fill and the label of `labels` that contrasts most with it; when no label reaches AA on the seed, or the
 * seed misses `constraints`, the fill's lightness moves to the nearest value where both hold, else where a label reaches AA.
 */
function labeledFill(seed: Rgba, labels: readonly Rgba[], constraints: readonly Constraint[]): { readonly fill: Rgba; readonly label: Rgba } {
  const best = (fill: Rgba): Rgba => labels.reduce((a, b) => (contrast(b, fill) > contrast(a, fill) ? b : a));
  const labeled = (c: Rgba): boolean => contrast(best(c), c) >= AA;
  // white reaches AA on any fill dark enough and a near-black on any light enough, so the last search always ends
  const fill = moveLightness(seed, (c) => labeled(c) && passes(c, constraints)) ?? moveLightness(seed, labeled)!;
  return { fill, label: best(fill) };
}

type Palette = Map<TokenName, Rgba>;

/** Every color token of `palette` whose value parses, as `Rgba`. */
export function rgbaPalette(palette: Readonly<Partial<Record<TokenName, string>>>): Palette {
  return new Map(Object.entries(palette).flatMap(([token, value]): Array<[TokenName, Rgba]> => {
    const c = isColorToken(token) && value !== undefined ? parseHex(value) : undefined;
    return c ? [[token as TokenName, c]] : [];
  }));
}

/** What `token` must contrast with, given the tokens derived so far: the pairs it is the text of, and the knob pair it is the track of. */
export function constraintsOf(token: TokenName, pairs: readonly ContrastPair[], palette: ReadonlyMap<TokenName, Rgba>): Constraint[] {
  const read: ColorReader = (name, opaque) => {
    const c = palette.get(name);
    return c && (!opaque || c[3] === 1) ? c : undefined;
  };
  return pairs.flatMap((pair): Constraint[] => {
    if (pair.rule === 'fill') return [];
    const against = pair.fg === token ? backdropColor(pair.bg, read) : 'token' in pair.bg && pair.bg.token === token ? read(pair.fg, true) : undefined;
    return against ? [{ against, min: pair.min }] : [];
  });
}

/** A near-black of the background's hue, for text on light fills. */
function nearBlack(bg: Rgba): Rgba {
  const lch = toOklch(bg);
  return quantize(fromOklch({ l: 0.16, c: Math.min(lch.c, 0.04), h: lch.h }));
}

function seedColor(hex: string): Rgba {
  const c = parseHex(hex);
  if (!c || c[3] !== 1) throw new Error(`${hex} is not an opaque #rrggbb color`);
  return c;
}

/** How the derivation treats a look's fills. */
export interface DeriveOptions {
  // every fill reaches NON_TEXT on bg and panel where some lightness also gives its label AA; else only the label rule holds
  readonly nonTextFills?: boolean;
}

/** Every color token of a `kind` palette from a look's 8 colors; `refused` names, per on-tone token, the hex of a label it may not take. */
function deriveColors(colors: LookColors, kind: LookKind, pairs: readonly ContrastPair[], refused: ReadonlyMap<TokenName, string>, options: DeriveOptions): Palette {
  const ref = REFERENCES[kind];
  const palette: Palette = new Map();
  const set = (token: TokenName, c: Rgba): Rgba => {
    palette.set(token, c);
    return c;
  };

  const bg = set('--d-bg', seedColor(colors.background));
  const panel = set('--d-panel', seedColor(colors.panel));
  const panelLch = toOklch(panel);
  for (const token of DERIVED_SURFACES) set(token, stepped(panelLch, ref.surfaces[token]));
  const bgLch = toOklch(bg);
  set('--d-scrim', withAlpha(stepped(bgLch, ref.scrim), alphaOf(kind, '--d-scrim')));

  // White or the near-black, whichever contrasts more with the fill; the fill moves only when neither reaches AA.
  const dark = nearBlack(bg);
  const fillSeeds = new Map<Tone, Rgba>(SEED_TONES.map((tone) => [tone, seedColor(colors[tone])]));
  const nonText = [bg, panel].map((against) => ({ against, min: NON_TEXT }));
  fillSeeds.set('design', adjustLightness(builtinColor(kind, '--d-design-fill'), nonText));
  for (const tone of TONES) {
    const labels = [WHITE, dark].filter((label) => formatHex(label) !== refused.get(onToken(tone)));
    const { fill, label } = labeledFill(fillSeeds.get(tone)!, labels, options.nonTextFills ? nonText : []);
    set(fillToken(tone), fill);
    set(onToken(tone), label);
  }

  set('--d-accent-soft', withAlpha(palette.get('--d-accent-fill')!, alphaOf(kind, '--d-accent-soft')));
  set('--d-add', withAlpha(palette.get('--d-success-fill')!, alphaOf(kind, '--d-add')));
  set('--d-del', withAlpha(palette.get('--d-danger-fill')!, alphaOf(kind, '--d-del')));

  // Every text token falls back to --d-text, so --d-text meets all their constraints.
  const textFamily: readonly TokenName[] = ['--d-text', '--d-muted', '--d-faint', '--d-faint-text', ...TONES.map(toneTextToken)];
  const text = set('--d-text', adjustLightness(seedColor(colors.text), textFamily.flatMap((token) => constraintsOf(token, pairs, palette))));

  for (const tone of TONES) set(toneToken(tone), adjustLightness(palette.get(fillToken(tone))!, constraintsOf(toneToken(tone), pairs, palette)));
  set('--d-muted', mixUntil(panel, text, ref.muted, constraintsOf('--d-muted', pairs, palette)));
  // faint is the switch track's color too, so it meets its fill's knob pair as well
  const faint = set('--d-faint', mixUntil(panel, text, ref.faint, [...constraintsOf('--d-faint', pairs, palette), ...constraintsOf(FAINT_FILL_TOKEN, pairs, palette)]));
  set(FAINT_FILL_TOKEN, faint);
  for (const tone of SEED_TONES) set(toneTextToken(tone), mixUntil(palette.get(toneToken(tone))!, text, 0, constraintsOf(toneTextToken(tone), pairs, palette)));
  // No seed names the design tone, so its text shade, like its fill, is the built-in one moved in lightness.
  set(toneTextToken('design'), adjustLightness(builtinColor(kind, toneTextToken('design')), constraintsOf(toneTextToken('design'), pairs, palette)));
  set('--d-faint-text', mixUntil(faint, text, 0, constraintsOf('--d-faint-text', pairs, palette)));

  for (const token of [...SYNTAX_TOKENS, ...ANSI_TOKENS]) {
    if (Object.hasOwn(FOLLOWING_TOKENS, token)) continue;
    const builtin = builtinColor(kind, token);
    set(token, token === BACKGROUND_ANSI[kind] ? builtin : adjustLightness(builtin, constraintsOf(token, pairs, palette)));
  }
  return palette;
}

// Each named hue's OKLCH hue range in degrees, which a look's hue seed is turned into; gray takes any hue below its chroma.
export const HUE_RANGES: Readonly<Record<Exclude<Hue, 'gray'>, readonly [number, number]>> = {
  red: [10, 40],
  amber: [55, 95],
  green: [130, 175],
  blue: [220, 258],
  indigo: [260, 290],
  purple: [292, 325],
};
export const GRAY_MAX_CHROMA = 0.04;
// So a named hue other than gray never reads as gray.
export const HUE_MIN_CHROMA = 0.06;
// How far inside its bounds a moved seed is aimed, so rounding to a hex rarely takes it out; the search checks the hex anyway.
const HUE_MARGIN = 2;
const CHROMA_MARGIN = 0.01;
// Below this OKLCH chroma a seed's hue is noise, so a named hue aims at the middle of its range instead.
const ACHROMATIC = 0.02;
// Coarser than L_STEP: each candidate may take a gamut search, and a hue that already passes is kept exact before any step.
const HUE_L_STEP = 0.004;

const HUE_SEEDS: ReadonlySet<TokenName> = new Set(HUES.map(hueToken));

/** `hue` itself when within `[from, to]`, else the nearer bound around the circle. */
function clampHue(hue: number, from: number, to: number): number {
  if (hue >= from && hue <= to) return hue;
  const around = (bound: number): number => Math.min(Math.abs(hue - bound), 360 - Math.abs(hue - bound));
  return around(from) <= around(to) ? from : to;
}

/** Whether `c` reads as `hue`: in its range at its least chroma, or for gray at most its chroma. */
function readsAs(hue: Hue, c: Rgba): boolean {
  const lch = toOklch(c);
  if (hue === 'gray') return lch.c <= GRAY_MAX_CHROMA;
  const [from, to] = HUE_RANGES[hue];
  return lch.c >= HUE_MIN_CHROMA && lch.h >= from && lch.h <= to;
}

/** `seed`'s OKLCH with its hue and chroma moved just inside `hue`'s bounds. */
function hueTarget(hue: Hue, seed: Rgba): Oklch {
  const lch = toOklch(seed);
  if (hue === 'gray') return { ...lch, c: Math.min(lch.c, GRAY_MAX_CHROMA - CHROMA_MARGIN) };
  const [from, to] = HUE_RANGES[hue];
  const h = lch.c < ACHROMATIC ? (from + to) / 2 : clampHue(lch.h, from + HUE_MARGIN, to - HUE_MARGIN);
  return { l: lch.l, c: Math.max(lch.c, HUE_MIN_CHROMA + CHROMA_MARGIN), h };
}

/**
 * `start` as it is when it reads as `hue` and `ok` accepts it, else the color at `target`'s hue and chroma (as far as the gamut
 * allows) of the nearest lightness to `target`'s that reads as `hue` and that `ok` accepts; undefined when none does.
 */
function hueLightness(hue: Hue, start: Rgba, target: Oklch, ok: (c: Rgba) => boolean): Rgba | undefined {
  const accept = (c: Rgba): boolean => readsAs(hue, c) && ok(c);
  if (accept(quantize(start))) return quantize(start);
  for (let step = 0; step * HUE_L_STEP <= 1; step++) {
    for (const l of step === 0 ? [target.l] : [target.l + step * HUE_L_STEP, target.l - step * HUE_L_STEP]) {
      if (l < 0 || l > 1) continue;
      const candidate = quantize(fromOklch({ ...target, l }));
      if (accept(candidate)) return candidate;
    }
  }
  return undefined;
}

/** The tokens deriveHues reads besides the hues themselves: --d-bg for the label and every backdrop a hue pair names. */
function hueReads(pairs: readonly ContrastPair[]): TokenName[] {
  const hues = new Set<TokenName>([...HUE_SEEDS, ...HUE_DERIVED_TOKENS]);
  return [...new Set<TokenName>(['--d-bg', ...pairs.filter((pair) => hues.has(pair.fg)).flatMap((pair) => backdropTokens(pair.bg))])].filter((token) => !hues.has(token));
}

const distinct = (constraints: readonly Constraint[]): Constraint[] =>
  [...new Map(constraints.map((constraint) => [`${formatHex(constraint.against)} ${constraint.min}`, constraint])).values()];

/**
 * Each hue's mark, its label and its text shade, from the look's seed for it or the built-in hue, against `out`'s final surfaces:
 * the mark at 3:1 on them with a label at AA, and the text at AA on its tints, each moved in lightness only, its hue kept in range.
 */
function deriveHues(out: Record<TokenName, string>, kind: LookKind, seeds: ReadonlyMap<TokenName, Rgba>, pairs: readonly ContrastPair[]): void {
  const palette = rgbaPalette(out);
  const read: ColorReader = (name, opaque) => {
    const c = palette.get(name);
    return c && (!opaque || c[3] === 1) ? c : undefined;
  };
  const labels = [WHITE, nearBlack(palette.get('--d-bg')!)];
  const best = (fill: Rgba): Rgba => labels.reduce((a, b) => (contrast(b, fill) > contrast(a, fill) ? b : a));
  const labeled = (c: Rgba): boolean => contrast(best(c), c) >= AA;
  for (const hue of HUES) {
    const token = hueToken(hue);
    const seed = seeds.get(token) ?? builtinColor(kind, token);
    const target = hueTarget(hue, seed);
    const marks = distinct(pairs.flatMap((pair): Constraint[] => {
      const against = pair.rule === 'fill' && pair.fg === token ? backdropColor(pair.bg, read) : undefined;
      return against ? [{ against, min: pair.min }] : [];
    }));
    // a label at AA and the hue's chroma meet somewhere in the middle lightnesses, so the second search ends
    const fill = hueLightness(hue, seed, target, (c) => labeled(c) && passes(c, marks)) ?? hueLightness(hue, seed, target, labeled) ?? labeledFill(seed, labels, marks).fill;
    palette.set(token, fill);
    out[token] = formatHex(fill);
    out[onHueToken(hue)] = formatHex(best(fill));
    const text = distinct(constraintsOf(hueTextToken(hue), pairs, palette));
    const shade = hueLightness(hue, fill, { ...target, l: toOklch(fill).l }, (c) => passes(c, text)) ?? adjustLightness(fill, text);
    out[hueTextToken(hue)] = formatHex(shade);
  }
}

/** The hex of each on-tone label whose switch-knob pair `palette` fails, which that token must not take. */
function failedKnobs(palette: Palette, pairs: readonly ContrastPair[]): Map<TokenName, string> {
  return new Map(pairs.flatMap((pair): Array<[TokenName, string]> => {
    if (pair.rule !== 'switch-knob' || !('token' in pair.bg)) return [];
    const [knob, track] = [palette.get(pair.fg)!, palette.get(pair.bg.token)!];
    return contrast(knob, track) >= pair.min ? [] : [[pair.fg, formatHex(knob)]];
  }));
}

/** A seed tone whose fill or text color the derivation moved off the seed to keep 4.5:1, and the color it shows as. */
export interface SeedMove {
  readonly tone: SeedTone;
  readonly role: 'fill' | 'text';
  readonly token: TokenName;
  readonly shown: string;
}

export interface LookDerivation {
  /** Every token from the look's 8 colors alone. */
  readonly derived: ThemePalette;
  /** `derived` with the look's Advanced overrides applied. */
  readonly palette: ThemePalette;
  /** The seed colors the derivation moved, except where an override replaces the moved token. */
  readonly moved: readonly SeedMove[];
}

/**
 * What a following token shows in `palette` while no override sets it: its source's value, opaque for a pane or header, which
 * wallpaperTokens makes see-through only while its panel shows a wallpaper, a header down to its header dim's layer.
 */
export function followedValue(palette: Readonly<Partial<Record<TokenName, string>>>, token: FollowingToken): string | undefined {
  const source = palette[FOLLOWING_TOKENS[token]];
  return Object.hasOwn(PANE_SOURCES, token) ? source?.slice(0, 7) : source;
}

/** The close button's press: the danger fill's press shade over the opaque title bar, its lightness moved until `--d-on-danger` reads at AA. */
function dangerPress(palette: Readonly<Record<TokenName, string>>): string {
  const [fill, titlebar] = [parseHex(palette[fillToken('danger')]!.slice(0, 7))!, parseHex(paneColor(palette, 'titlebar'))!];
  return formatHex(adjustLightness(colorMix(fill, DANGER_PRESS_SHARE, titlebar), [{ against: parseHex(palette[onToken('danger')]!)!, min: AA }]));
}

// The search step of a project letter's lightness.
export const AVATAR_L_STEP = 0.005;

const thousandths = (v: number): number => Math.round(v * 1000) / 1000;

/** The AVATAR_GROUNDS grounds of `palette` that resolve to a color. */
export function avatarGrounds(palette: Readonly<Partial<Record<TokenName, string>>>): Rgba[] {
  const colors = rgbaPalette(palette);
  const read: ColorReader = (name, opaque) => {
    const c = colors.get(name);
    return c && (!opaque || c[3] === 1) ? c : undefined;
  };
  return AVATAR_GROUNDS.flatMap((ground) => {
    const c = backdropColor(ground, read);
    return c ? [c] : [];
  });
}

const avatarAt = (l: number, kind: LookKind): AvatarLook => ({ l, c: avatarChroma(l, kind) });

export interface AvatarSearch {
  // the kind's reference lightness by default
  readonly from?: number;
  // only steps that way from `from`; both ways, up first at each distance, by default
  readonly direction?: 1 | -1;
  readonly ok?: (look: AvatarLook) => boolean;
}

/**
 * A project letter's lightness and chroma: the nearest lightness step from `from` at which every hue's letter reads at AA on its
 * tint over every AVATAR_GROUNDS ground of `palette` and `ok` accepts, at the chroma the gamut allows there; undefined when none does.
 */
export function avatarLook(palette: Readonly<Partial<Record<TokenName, string>>>, kind: LookKind, options: AvatarSearch = {}): AvatarLook | undefined {
  const grounds = avatarGrounds(palette);
  const from = thousandths(options.from ?? AVATAR_REFERENCE[kind].l);
  const directions = options.direction === undefined ? [1, -1] : [options.direction];
  for (let step = 0; step * AVATAR_L_STEP <= 1; step++) {
    for (const l of step === 0 ? [from] : directions.map((direction) => thousandths(from + direction * step * AVATAR_L_STEP))) {
      if (l < 0 || l > 1) continue;
      const look = avatarAt(l, kind);
      if ((options.ok?.(look) ?? true) && avatarReads(look, kind, grounds, AA)) return look;
    }
  }
  return undefined;
}

/**
 * The furthest lightness step from `start` in `direction`, at the chroma the gamut allows there, that keeps every AVATAR_GROUNDS
 * ground of `palette` on which `start` reads at AA at every hue; `start` when the first step loses one. Binary, as the text
 * searches of D124 are.
 */
export function furthestAvatarLook(palette: Readonly<Partial<Record<TokenName, string>>>, kind: LookKind, start: AvatarLook, direction: 1 | -1): AvatarLook {
  const held = avatarGrounds(palette).filter((ground) => avatarReads(start, kind, [ground], AA));
  const steps = Math.floor((direction === 1 ? 1 - start.l : start.l) / AVATAR_L_STEP + 1e-9);
  const at = (step: number): AvatarLook => (step === 0 ? start : avatarAt(thousandths(start.l + direction * step * AVATAR_L_STEP), kind));
  const keeps = (step: number): boolean => avatarReads(at(step), kind, held, AA);
  if (keeps(steps)) return at(steps);
  let [lo, hi] = [0, steps];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keeps(mid)) lo = mid;
    else hi = mid;
  }
  return at(lo);
}

/** deriveLook's palette with the palette before overrides and the seed colors it moved. */
export function deriveLookDetails(colors: LookColors, kind: LookKind, tokens?: Readonly<Partial<Record<TokenName, string>>>, options: DeriveOptions = {}): LookDerivation {
  const pairs = contrastPairs(kind);
  const first = deriveColors(colors, kind, pairs, new Map(), options);
  // A knob that fails on its faint track takes the other label, which sits across the surfaces from faint and so passes.
  const refused = failedKnobs(first, pairs);
  const colorsOut = refused.size === 0 ? first : deriveColors(colors, kind, pairs, refused, options);

  const derived: Record<TokenName, string> = Object.fromEntries([...colorsOut].map(([token, c]) => [token, formatHex(c)]));
  derived[SHADOW_TOKEN] = `${REFERENCES[kind].shadowGeometry} ${formatHex(withAlpha(stepped(toOklch(colorsOut.get('--d-bg')!), REFERENCES[kind].shadow), REFERENCES[kind].shadowAlpha))}`;
  const fixed: readonly TokenName[] = [...FONT_TOKENS, ...STYLE_TOKENS, OPACITY_TOKEN, ...SAFETY_TOKENS];
  for (const token of fixed) derived[token] = BUILTIN_PALETTES[kind][token]!;
  const following = Object.keys(FOLLOWING_TOKENS) as FollowingToken[];
  for (const token of following) derived[token] = followedValue(derived, token)!;

  const palette: Record<TokenName, string> = { ...derived };
  const overridable = new Set<TokenName>(OVERRIDABLE_TOKENS);
  const overridden = new Set<TokenName>();
  // A hue override is a seed, read opaque; deriveHues tunes it like the built-in one.
  const hueSeeds = new Map<TokenName, Rgba>();
  for (const [token, value] of Object.entries(tokens ?? {}) as [TokenName, string | undefined][]) {
    const lower = value?.toLowerCase();
    if (lower === undefined || !overridable.has(token) || !isValidTokenValue(token, lower)) continue;
    if (HUE_SEEDS.has(token)) hueSeeds.set(token, withAlpha(parseHex(lower)!, 1));
    else palette[token] = lower;
    overridden.add(token);
  }
  for (const token of following) if (!overridden.has(token)) palette[token] = followedValue(palette, token)!;
  deriveHues(derived, kind, new Map(), pairs);
  if (hueSeeds.size === 0 && hueReads(pairs).every((token) => palette[token] === derived[token])) {
    for (const token of [...HUE_SEEDS, ...HUE_DERIVED_TOKENS]) palette[token] = derived[token]!;
  } else deriveHues(palette, kind, hueSeeds, pairs);
  for (const out of [derived, palette]) {
    out[SURFACE_ALPHA_TOKEN] = '1';
    out[STRIP_ALPHA_TOKEN] = '1';
    out[DANGER_PRESS_TOKEN] = dangerPress(out);
    out[FAINT_FILL_TOKEN] = out['--d-faint']!;
    const avatar = avatarLook(out, kind) ?? avatarAt(AVATAR_REFERENCE[kind].l, kind);
    out['--d-avatar-l'] = String(avatar.l);
    out['--d-avatar-c'] = String(avatar.c);
  }

  const moved = SEED_TONES.flatMap((tone) => {
    const seed = formatHex(seedColor(colors[tone]));
    return ([['fill', fillToken(tone)], ['text', toneToken(tone)]] as const).flatMap(([role, token]): SeedMove[] =>
      derived[token] === seed || overridden.has(token) ? [] : [{ tone, role, token, shown: derived[token]! }]);
  });
  return { derived, palette, moved };
}

/** Every token of a `kind` palette from a look's 8 colors, then its Advanced overrides, which are format-checked but not enforced. */
export function deriveLook(colors: LookColors, kind: LookKind, tokens?: Readonly<Partial<Record<TokenName, string>>>): ThemePalette {
  return deriveLookDetails(colors, kind, tokens).palette;
}
