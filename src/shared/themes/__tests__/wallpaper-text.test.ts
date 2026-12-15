import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { avatarChroma, avatarColors, type AvatarLook } from '../avatar';
import { BUILTIN_EXAMPLE_IDS, BUILTIN_PALETTES, BUILTIN_THEME } from '../builtin';
import { colorMix, formatHex, fromOklab, fromOklch, over, parseHex, quantize, toOklch, withAlpha, type Rgba } from '../color';
import { AA, avatarReads, BACKGROUND_ANSI, checkPalette, contrast, contrastPairs, MAX_TINT, STATUS_STRIP_TINT, TINTED_ROWS, type ContrastPair } from '../contrast';
import { AVATAR_L_STEP, avatarGrounds, deriveLook, HUE_RANGES, L_STEP, MIX_STEP } from '../derive';
import { HEADER_PANELS, isHeaderPanel } from '../limits';
import { CSS_REGIONS, PANELS, type Look, type Panel } from '../schema';
import { AVATAR_TOKENS, fillToken, HEADER_TOKENS, hueTextToken, hueToken, HUES, PANE_TOKENS, SAFETY_HUES, safetyTextToken, TONES, toneTextToken, type LookKind, type ThemePalette, type TokenName } from '../tokens';
import {
  contrastOverHeader, contrastOverImage, contrastOverRange, dimmedBackdrop, headerBackdrop, headerColor, headerTexts, paneColor, paneTexts, readableDim, stripAlpha, type ImageStats,
  type WallpaperContrast,
} from '../wallpapers';
import {
  adaptLiteralColor, coloredText, CSS_REGION_PANELS, cssRegionGround, NEUTRAL_TEXT, textGround, wallpaperReading, wallpaperText, type TextGround, type TextRegion,
  type WallpaperText,
} from '../wallpaper-text';

// Faint and colored text over a wallpaper (docs/invariants.md D124): every text color a wallpapered panel draws reads at least as
// well as that panel's plain text over the image, at the dim plain text already set, through page-only colors per panel.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const BRIGHT: ImageStats = { p10: 0.35, p90: 0.85, mean: 0.6 };
const DARK_IMAGE: ImageStats = { p10: 0.01, p90: 0.08, mean: 0.04 };
const MIDDLE: ImageStats = { p10: 0.1, p90: 0.45, mean: 0.25 };
const IMAGES: readonly ImageStats[] = [BRIGHT, DARK_IMAGE, MIDDLE];
const MODES: readonly WallpaperContrast[] = ['raiseDim', 'warn'];
const GIVEN_DIM = 0.2;
// How far rounding to #rrggbb moves OKLab a or b at most, which turns a near-gray's hue by more than a degree.
const HEX_AB = 0.002;

interface NamedLook { readonly name: string; readonly kind: LookKind; readonly palette: ThemePalette }

/** The built-in looks and every look of the packed examples, as readability.test.ts loads them. */
function looks(): NamedLook[] {
  const out: NamedLook[] = (['dark', 'light'] as const).map((kind) => ({ name: `damocles ${kind}`, kind, palette: BUILTIN_PALETTES[kind] }));
  for (const id of BUILTIN_EXAMPLE_IDS) {
    const file = JSON.parse(fs.readFileSync(path.join(REPO, 'resources', 'themes', id, 'theme.json'), 'utf8')) as { looks: Partial<Record<LookKind, Look>> };
    for (const [kind, look] of Object.entries(file.looks) as Array<[LookKind, Look]>) out.push({ name: `${id} ${kind}`, kind, palette: deriveLook(look.colors, kind, look.tokens) });
  }
  return out;
}
const LOOKS = looks();

/** Every panel at the given dim, raised under raiseDim exactly as shownWallpapers raises it for plain text. */
function regionsOf(palette: ThemePalette, stats: ImageStats, mode: WallpaperContrast, dim = GIVEN_DIM): TextRegion[] {
  return PANELS.map((panel) => ({ panel, dim: mode === 'raiseDim' ? readableDim(paneTexts(palette, panel), paneColor(palette, panel), dim, stats) : dim, stats }));
}

/** Each header panel at dim 0 under a header dim of 0.85, at the dims shownWallpapers shows (wallpaperReading). */
function headerRegionsOf(palette: ThemePalette, stats: ImageStats, mode: WallpaperContrast): TextRegion[] {
  return HEADER_PANELS.map((panel) => {
    const { dim, headerDim } = wallpaperReading(palette, { panel, dim: 0, headerDim: 0.85 }, stats, mode);
    return { panel, dim, ...(headerDim === undefined ? {} : { headerDim }), stats };
  });
}

const adaptive = (kind: LookKind): ReadonlySet<TokenName> => new Set([...NEUTRAL_TEXT, ...coloredText(kind)]);
/** A panel's adapted text colors, without the project letters' lightness and chroma. */
const textColors = (tokens: ThemePalette | undefined): Array<[TokenName, string]> =>
  (Object.entries(tokens ?? {}) as Array<[TokenName, string]>).filter(([token]) => !(AVATAR_TOKENS as readonly string[]).includes(token));
const rgba = (hex: string): Rgba => parseHex(hex)!;
const hueDistance = (a: number, b: number): number => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

/** What `pair`'s backdrop lays over the panel's pane or header, when it is a translucent layer there. */
function layerOver(pair: ContrastPair, palette: ThemePalette, panel: Panel): { readonly layer: Rgba; readonly header: boolean } | undefined {
  if ('token' in pair.bg) return undefined;
  const header = isHeaderPanel(panel) && pair.bg.over === HEADER_TOKENS[panel];
  if (pair.bg.over !== PANE_TOKENS[panel] && !header) return undefined;
  const layer = rgba(palette[pair.bg.layer]!);
  return { layer: pair.bg.alpha === undefined ? layer : colorMix(layer, pair.bg.alpha, [0, 0, 0, 0]), header };
}

/** Whether `color` reads as `token` must over what the panel draws: its ground, its header's, and every layer its pairs put over them. */
function readsOver(color: string, token: TokenName, ground: TextGround, palette: ThemePalette, kind: LookKind, panel: Panel): boolean {
  const ranges: Array<readonly [readonly [Rgba, Rgba], number]> = [[ground.between, ground.target], ...(ground.header ? [[ground.header.between, ground.header.target] as const] : [])];
  if (ranges.some(([between, target]) => contrastOverRange(color, ...between) < target)) return false;
  return contrastPairs(kind).filter((pair) => pair.fg === token).every((pair) => {
    const layered = layerOver(pair, palette, panel);
    if (!layered) return true;
    const [between, target] = layered.header && ground.header ? [ground.header.between, ground.header.target] : [ground.between, ground.target];
    return contrastOverRange(color, over(layered.layer, between[0]), over(layered.layer, between[1])) >= Math.min(pair.min, target);
  });
}

const issueKeys = (palette: ThemePalette, kind: LookKind): Set<string> => new Set(checkPalette(palette, kind).map((issue) => `${issue.rule} ${issue.fg} on ${issue.bg}`));

describe('the tokens that adapt', () => {
  it('names faint text and its followers as neutral, and every colored text token but the background-polarity ANSI slot', () => {
    expect([...NEUTRAL_TEXT].sort()).toEqual(['--d-faint', '--d-faint-text', '--d-run-hint', '--d-run-time', '--d-thinking-time']);
    for (const kind of ['dark', 'light'] as const) {
      const colored = coloredText(kind);
      expect(colored).not.toContain(BACKGROUND_ANSI[kind]);
      expect(colored).toEqual(expect.arrayContaining([
        ...TONES.flatMap((tone) => [`--d-${tone}`, toneTextToken(tone)]), ...HUES.map(hueTextToken), ...SAFETY_HUES.map(safetyTextToken), '--d-status-cache', '--s-com', '--d-ansi-2',
      ]));
      // fills and plain text never adapt
      for (const token of ['--d-text', '--d-muted', '--d-faint-fill', fillToken('accent'), hueToken('blue'), '--d-safety-blue'] as const) expect([...NEUTRAL_TEXT, ...colored]).not.toContain(token);
    }
  });
});

describe('textGround', () => {
  const palette = BUILTIN_PALETTES.dark;

  it('is the panel\'s dimmed image between its percentiles, with the target plain text reaches there capped at AA', () => {
    const ground = textGround(palette, { panel: 'sidebar', dim: 0.2, stats: BRIGHT })!;
    const pane = paneColor(palette, 'sidebar');
    expect(ground.between).toEqual([dimmedBackdrop(pane, 0.2, BRIGHT.p10), dimmedBackdrop(pane, 0.2, BRIGHT.p90)]);
    expect(ground.target).toBe(contrastOverImage(paneTexts(palette, 'sidebar'), pane, 0.2, BRIGHT));
    expect(ground.target).toBeLessThan(AA);
    expect(ground.header).toBeUndefined();
    expect(textGround(palette, { panel: 'sidebar', dim: 0.9, stats: DARK_IMAGE })!.target).toBe(AA);
  });

  it('has no ground until the image is measured', () => {
    expect(textGround(palette, { panel: 'chat', dim: 0.2, stats: undefined })).toBeUndefined();
  });

  it('adds the header\'s range while the header lays a layer over the panel\'s dim', () => {
    const layer = { color: headerColor(palette, 'chat'), dimColor: paneColor(palette, 'chat'), dim: 0 };
    const ground = textGround(palette, { panel: 'chat', dim: 0, headerDim: 0.85, stats: BRIGHT })!;
    expect(ground.header).toEqual({
      between: [headerBackdrop(layer, 0.85, BRIGHT.p10), headerBackdrop(layer, 0.85, BRIGHT.p90)],
      target: Math.min(AA, contrastOverHeader(headerTexts(palette, 'chat'), layer, 0.85, BRIGHT)),
    });
    expect(textGround(palette, { panel: 'chat', dim: 0.5, headerDim: 0.4, stats: BRIGHT })!.header).toBeUndefined();
  });
});

describe('wallpaperText', () => {
  it('changes nothing over an image every text color already reads on', () => {
    const result = wallpaperText(BUILTIN_PALETTES.dark, 'dark', PANELS.map((panel) => ({ panel, dim: 0.9, stats: DARK_IMAGE })));
    expect(result.tokens).toEqual({});
    expect(result.short).toEqual([]);
    expect(Object.keys(result.grounds).sort()).toEqual([...PANELS].sort());
  });

  it('adapts nothing on a panel whose image is not measured yet', () => {
    const result = wallpaperText(BUILTIN_PALETTES.dark, 'dark', [{ panel: 'chat', dim: 0.2, stats: undefined }]);
    expect(result).toEqual({ tokens: {}, grounds: {}, short: [] });
  });

  it('brings every adapted token to AA under raiseDim, a neutral one by the least mix toward --d-text', () => {
    let neutral = 0;
    for (const { name, kind, palette } of LOOKS) {
      for (const stats of IMAGES) {
        const regions = regionsOf(palette, stats, 'raiseDim');
        const result = wallpaperText(palette, kind, regions);
        for (const panel of PANELS) {
          const ground = result.grounds[panel]!;
          expect(ground.target, `${name} ${panel}`).toBe(AA);
          for (const [token, value] of textColors(result.tokens[panel])) {
            const where = `${name} ${panel} ${token} ${value}`;
            expect(readsOver(value, token, ground, palette, kind, panel), where).toBe(true);
            if (!NEUTRAL_TEXT.includes(token)) continue;
            const text = rgba(palette['--d-text']!);
            const at = (step: number): string => formatHex(quantize(colorMix(text, Math.min(1, step * MIX_STEP), rgba(palette[token]!))));
            const step = Array.from({ length: Math.round(1 / MIX_STEP) + 1 }, (_, i) => i).find((i) => at(i) === value);
            expect(step, where).toBeGreaterThan(0);
            expect(readsOver(at(step! - 1), token, ground, palette, kind, panel), where).toBe(false);
            neutral++;
          }
        }
      }
    }
    expect(neutral).toBeGreaterThan(0);
  });

  it('moves colored text in OKLCH lightness only: its hue kept unless the gamut lowers its chroma, which never grows', () => {
    let colored = 0;
    for (const { name, kind, palette } of LOOKS) {
      for (const stats of IMAGES) {
        for (const mode of MODES) {
          const result = wallpaperText(palette, kind, regionsOf(palette, stats, mode));
          for (const [panel, tokens] of Object.entries(result.tokens)) {
            for (const [token, value] of textColors(tokens)) {
              if (NEUTRAL_TEXT.includes(token)) continue;
              const where = `${name} ${mode} ${panel} ${token} ${palette[token]} to ${value}`;
              const [from, to] = [toOklch(rgba(palette[token]!)), toOklch(rgba(value))];
              expect(to.c, where).toBeLessThanOrEqual(from.c + HEX_AB);
              expect(hueDistance(from.h, to.h), where).toBeLessThanOrEqual(Math.max(1, (Math.atan(HEX_AB / Math.min(from.c, to.c)) * 180) / Math.PI));
              // chroma falls only where the gamut forces it: the start's chroma at the new lightness lies outside sRGB
              if (to.c < from.c - HEX_AB) {
                const h = (from.h * Math.PI) / 180;
                const exact = fromOklab({ l: to.l, a: from.c * Math.cos(h), b: from.c * Math.sin(h) });
                expect(exact.slice(0, 3).some((v) => v < 0 || v > 1), where).toBe(true);
              }
              colored++;
            }
          }
        }
      }
    }
    expect(colored).toBeGreaterThan(0);
  });

  it('keeps hue and safety text inside its hue\'s range', () => {
    // a near-white image at a low dim in a dark look: indigo text lightens until the hex rounds its hue out of the range
    const NEAR_WHITE: ImageStats = { p10: 0.9, p90: 0.9, mean: 0.9 };
    const cases = [
      ...LOOKS.flatMap(({ name, kind, palette }) => IMAGES.flatMap((stats) => MODES.map((mode) => ({ name: `${name} ${mode}`, kind, palette, regions: regionsOf(palette, stats, mode) })))),
      { name: 'damocles dark near white', kind: 'dark' as const, palette: BUILTIN_PALETTES.dark, regions: [{ panel: 'chat' as const, dim: 0.2, stats: NEAR_WHITE }] },
    ];
    let checked = 0;
    for (const { name, kind, palette, regions } of cases) {
      const result = wallpaperText(palette, kind, regions);
      for (const [panel, tokens] of Object.entries(result.tokens)) {
        for (const hue of HUES) {
          if (hue === 'gray') continue;
          const [from, to] = HUE_RANGES[hue];
          for (const token of [hueTextToken(hue), ...((SAFETY_HUES as readonly string[]).includes(hue) ? [safetyTextToken(hue as (typeof SAFETY_HUES)[number])] : [])]) {
            const value = tokens[token];
            if (value === undefined) continue;
            const { h } = toOklch(rgba(value));
            expect(h >= from && h <= to, `${name} ${panel} ${token} ${value} at hue ${h.toFixed(1)}`).toBe(true);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('brings every adapted token to plain text\'s own ratio under warn, which is below AA over a dark image in a dark look', () => {
    const palette = BUILTIN_PALETTES.dark;
    const result = wallpaperText(palette, 'dark', regionsOf(palette, DARK_IMAGE, 'warn'));
    for (const panel of PANELS) {
      const ground = result.grounds[panel]!;
      expect(ground.target, panel).toBeLessThan(AA);
      expect(Object.keys(result.tokens[panel] ?? {}).length, panel).toBeGreaterThan(0);
      for (const [token, value] of textColors(result.tokens[panel])) {
        expect(readsOver(value, token, ground, palette, 'dark', panel), `${panel} ${token}`).toBe(true);
      }
    }
    expect(result.tokens.chat!['--d-faint']).toBeDefined();
  });

  it('falls short nowhere for a built-in or example look, in either mode, under a header layer too', () => {
    let headers = 0;
    for (const { name, kind, palette } of LOOKS) {
      for (const stats of IMAGES) {
        for (const mode of MODES) {
          for (const regions of [regionsOf(palette, stats, mode), headerRegionsOf(palette, stats, mode)]) {
            const result = wallpaperText(palette, kind, regions);
            expect(result.short, `${name} ${mode} ${JSON.stringify(stats)}`).toEqual([]);
            headers += Object.values(result.grounds).filter((ground) => ground.header !== undefined).length;
          }
        }
      }
    }
    expect(headers).toBeGreaterThan(0);
  });

  it('keeps every pair checkPalette passed inside each panel\'s palette', () => {
    for (const { name, kind, palette } of LOOKS) {
      const plain = issueKeys(palette, kind);
      for (const stats of IMAGES) {
        for (const mode of MODES) {
          const result = wallpaperText(palette, kind, regionsOf(palette, stats, mode));
          for (const [panel, tokens] of Object.entries(result.tokens)) {
            expect([...issueKeys({ ...palette, ...tokens }, kind)].filter((key) => !plain.has(key)), `${name} ${mode} ${panel}`).toEqual([]);
          }
        }
      }
    }
  });

  it('meets the header\'s range too while a header layer exists', () => {
    const palette = BUILTIN_PALETTES.light;
    const region: TextRegion = { panel: 'chat', dim: 0, headerDim: 0.5, stats: DARK_IMAGE };
    const result = wallpaperText(palette, 'light', [region]);
    const ground = result.grounds.chat!;
    expect(ground.header).toBeDefined();
    const plain = wallpaperText(palette, 'light', [{ ...region, headerDim: 0 }]);
    expect(plain.grounds.chat!.header).toBeUndefined();
    expect(result.tokens.chat).not.toEqual(plain.tokens.chat);
    for (const [token, value] of Object.entries(result.tokens.chat!) as Array<[TokenName, string]>) {
      expect(contrastOverRange(value, ...ground.header!.between), token).toBeGreaterThanOrEqual(ground.header!.target);
      expect(contrastOverRange(value, ...ground.between), token).toBeGreaterThanOrEqual(ground.target);
    }
  });

  it('never emits the background-polarity ANSI slot, and adapts a follower an override sets apart on its own', () => {
    for (const { kind, palette } of LOOKS) {
      for (const stats of IMAGES) {
        const result = wallpaperText(palette, kind, regionsOf(palette, stats, 'warn'));
        for (const tokens of Object.values(result.tokens)) expect(tokens).not.toHaveProperty(BACKGROUND_ANSI[kind]);
      }
    }
    const colors = BUILTIN_THEME.looks.dark!.colors;
    const own = '#8f99a6';
    const palette = deriveLook(colors, 'dark', { ...BUILTIN_THEME.looks.dark!.tokens, '--d-run-time': own });
    expect(palette['--d-run-time']).not.toBe(palette['--d-faint']);
    const chat = wallpaperText(palette, 'dark', regionsOf(palette, DARK_IMAGE, 'warn')).tokens.chat!;
    const ground = textGround(palette, regionsOf(palette, DARK_IMAGE, 'warn').find((region) => region.panel === 'chat')!)!;
    expect(chat['--d-run-time']).toBeDefined();
    expect(chat['--d-run-time']).not.toBe(chat['--d-faint']);
    expect(contrastOverRange(chat['--d-run-time']!, ...ground.between)).toBeGreaterThanOrEqual(ground.target);
    // a follower left to follow adapts as its source does
    expect(chat['--d-run-hint']).toBe(chat['--d-faint']);
  });

  it('names a token an override holds below the target, and still keeps every pair it passed', () => {
    // a light code block in a dark look: a dark comment color reads on it, and any lighter one reads less there
    const palette: ThemePalette = { ...BUILTIN_PALETTES.dark, '--d-code': '#ffffff', '--s-com': '#333333' };
    expect(contrast(palette['--s-com']!, palette['--d-code']!)).toBeGreaterThanOrEqual(AA);
    const regions = regionsOf(palette, BRIGHT, 'raiseDim');
    const result = wallpaperText(palette, 'dark', regions);
    const short = result.short.filter((entry) => entry.token === '--s-com');
    expect(short.map((entry) => entry.panel).sort()).toEqual([...PANELS].sort());
    for (const entry of short) {
      expect(entry.ratio).toBeLessThan(entry.target);
      expect(entry.target).toBe(AA);
    }
    expect(result.short.every((entry) => entry.token === '--s-com')).toBe(true);
    const plain = issueKeys(palette, 'dark');
    // the furthest lightness step that keeps the code block's pair: one step further breaks it
    const start = toOklch(rgba(palette['--s-com']!));
    const at = (step: number): string => formatHex(quantize(fromOklch({ ...start, l: Math.min(1, start.l + step * L_STEP) })));
    for (const [panel, tokens] of Object.entries(result.tokens)) {
      expect([...issueKeys({ ...palette, ...tokens }, 'dark')].filter((key) => !plain.has(key)), panel).toEqual([]);
      const kept = tokens['--s-com']!;
      expect(contrast(kept, palette['--d-code']!), panel).toBeGreaterThanOrEqual(AA);
      const step = Array.from({ length: Math.ceil((1 - start.l) / L_STEP) + 1 }, (_, i) => i).filter((i) => at(i) === kept).at(-1)!;
      expect(step, panel).toBeGreaterThan(0);
      expect(contrast(at(step + 1), palette['--d-code']!), panel).toBeLessThan(AA);
    }
    // the bench's residual case, a white image under raiseDim, takes this path
    expect(wallpaperText(palette, 'dark', regionsOf(palette, { p10: 1, p90: 1, mean: 1 }, 'raiseDim')).short.length).toBeGreaterThan(0);
  });

  it('recomputes only the panel whose inputs changed', () => {
    const palette = BUILTIN_PALETTES.dark;
    const regions = regionsOf(palette, DARK_IMAGE, 'warn');
    const first = wallpaperText(palette, 'dark', regions);
    const second = wallpaperText(palette, 'dark', regions.map((region) => (region.panel === 'chat' ? { ...region, dim: 0.3 } : region)));
    expect(second.tokens.sidebar).toBe(first.tokens.sidebar);
    expect(second.grounds.sidebar).toBe(first.grounds.sidebar);
    expect(second.grounds.chat).not.toBe(first.grounds.chat);
    expect(second.tokens.chat).not.toEqual(first.tokens.chat);
  });
});

describe('literal colors of a theme\'s custom CSS', () => {
  // the lowest contrast of a literal color over a range, on its blend over each end; 1 when the range lies on both sides of it
  const literalOver = (color: Rgba, [dark, light]: readonly [Rgba, Rgba]): number =>
    (contrastOverRange(withAlpha(color, 1), dark, light) === 1 ? 1 : Math.min(contrast(over(color, dark), dark), contrast(over(color, light), light)));
  const SAMPLES = ['#5a6a7a', '#808080', '#3d7536', '#a34a1b', '#ffcc00', '#2a241c', '#5a6a7aa6'];

  it('maps each region to the panel it draws in', () => {
    expect(CSS_REGION_PANELS).toEqual({ transcript: 'chat', composerStatus: 'chat', chatChrome: 'chat', sidebar: 'sidebar', titlebar: 'titlebar', editorChrome: 'editor', terminalChrome: 'terminal' });
  });

  it('reaches the panel\'s target by the least move in OKLCH lightness toward --d-text, keeping its hue and alpha, in every look', () => {
    for (const { name, palette } of LOOKS) {
      const toward = rgba(palette['--d-text']!);
      for (const stats of IMAGES) {
        for (const mode of MODES) {
          const ground = textGround(palette, regionsOf(palette, stats, mode).find((region) => region.panel === 'chat')!)!;
          for (const hex of SAMPLES) {
            const color = rgba(hex);
            const label = `${name} ${mode} ${stats.p10} ${hex}`;
            const adapted = adaptLiteralColor(color, ground, toward);
            expect(literalOver(adapted, ground.between), label).toBeGreaterThanOrEqual(ground.target);
            if (literalOver(color, ground.between) >= ground.target) {
              expect(adapted, label).toBe(color);
              continue;
            }
            expect(adapted[3], label).toBe(color[3]);
            const lch = toOklch(quantize(withAlpha(color, 1)));
            const up = toOklch(toward).l > lch.l;
            const at = (step: number): Rgba => withAlpha(quantize(fromOklch({ ...lch, l: Math.min(1, Math.max(0, lch.l + (up ? step : -step) * L_STEP)) })), color[3]);
            const step = Array.from({ length: Math.ceil(1 / L_STEP) + 1 }, (_, i) => i).find((i) => formatHex(at(i)) === formatHex(adapted))!;
            expect(step, label).toBeGreaterThan(0);
            expect(literalOver(at(step - 1), ground.between), label).toBeLessThan(ground.target);
            if (lch.c > 0.05 && toOklch(withAlpha(adapted, 1)).c > 0.02) expect(hueDistance(toOklch(withAlpha(adapted, 1)).h, lch.h), label).toBeLessThan(2);
          }
        }
      }
    }
  });

  it('measures a translucent color on its blend over each end of the ground, and keeps its alpha', () => {
    const ground: TextGround = { between: [rgba('#101010'), rgba('#303030')], target: AA };
    const color = rgba('#5a6a7acc');
    const adapted = adaptLiteralColor(color, ground, rgba('#ffffff'));
    expect(adapted[3]).toBe(color[3]);
    expect(literalOver(adapted, ground.between)).toBeGreaterThanOrEqual(AA);
    // read as opaque it would seem to reach the target with room to spare
    expect(contrastOverRange(withAlpha(adapted, 1), ...ground.between)).toBeGreaterThan(literalOver(adapted, ground.between) + 0.5);
    const white = rgba('#ffffff');
    expect(adaptLiteralColor(white, ground, white)).toBe(white);
  });

  it('reaches the header\'s target too in a region a header holds, while the header lays its layer', () => {
    const ground: TextGround = { between: [rgba('#202020'), rgba('#303030')], target: AA, header: { between: [rgba('#606060'), rgba('#686868')], target: 3 } };
    for (const region of CSS_REGIONS) {
      const shown = cssRegionGround(region, { [CSS_REGION_PANELS[region]]: ground });
      expect(shown, region).toEqual(['chatChrome', 'editorChrome', 'terminalChrome'].includes(region) ? ground : { between: ground.between, target: ground.target });
    }
    expect(cssRegionGround('editorChrome', { chat: ground })).toBeUndefined();
    const color = rgba('#5a6a7a');
    const toward = rgba('#e6edf3');
    const chrome = adaptLiteralColor(color, cssRegionGround('chatChrome', { chat: ground })!, toward);
    const body = adaptLiteralColor(color, cssRegionGround('transcript', { chat: ground })!, toward);
    expect(literalOver(chrome, ground.between)).toBeGreaterThanOrEqual(AA);
    expect(literalOver(chrome, ground.header!.between)).toBeGreaterThanOrEqual(3);
    expect(literalOver(body, ground.between)).toBeGreaterThanOrEqual(AA);
    expect(literalOver(body, ground.header!.between)).toBeLessThan(3);
  });

  // the contrast of a literal color on its blend over one backdrop
  const on = (color: Rgba, backdrop: Rgba): number => contrast(over(color, backdrop), backdrop);
  const DARK_GROUND: TextGround = { between: [rgba('#101010'), rgba('#202020')], target: AA };
  const LIGHT_TEXT = rgba('#e6edf3');
  /** The lightness steps of `color` toward LIGHT_TEXT, as adaptLiteralColor takes them, at the color's alpha. */
  const stepsOf = (color: Rgba): ((step: number) => Rgba) => {
    const lch = toOklch(quantize(withAlpha(color, 1)));
    return (step) => withAlpha(quantize(fromOklch({ ...lch, l: Math.min(1, lch.l + step * L_STEP) })), color[3]);
  };

  it('moves no further than keeps its start contrast, up to AA, with an opaque background its region paints', () => {
    const white = rgba('#ffffff');
    for (const hex of ['#333333', '#2a3a4acc']) {
      const color = rgba(hex);
      const adapted = adaptLiteralColor(color, DARK_GROUND, LIGHT_TEXT, [white]);
      expect(on(adapted, white), hex).toBeGreaterThanOrEqual(AA);
      expect(literalOver(adapted, DARK_GROUND.between), hex).toBeGreaterThan(literalOver(color, DARK_GROUND.between));
      // the furthest such move: the next step whose hex differs falls below AA on the background
      const at = stepsOf(color);
      const step = Array.from({ length: Math.ceil(1 / L_STEP) + 1 }, (_, i) => i).filter((i) => formatHex(at(i)) === formatHex(adapted)).pop()!;
      expect(on(at(step + 1), white), hex).toBeLessThan(AA);
      expect(literalOver(adapted, DARK_GROUND.between), hex).toBeLessThan(DARK_GROUND.target);
    }
    // a color that starts below AA on its background keeps the contrast it starts at, so it cannot move toward it
    const gray = rgba('#888888');
    expect(adaptLiteralColor(gray, DARK_GROUND, LIGHT_TEXT, [white])).toBe(gray);
  });

  it('moves as it would without them where its backgrounds lie on the far side, or paint nothing', () => {
    const color = rgba('#333333');
    const free = adaptLiteralColor(color, DARK_GROUND, LIGHT_TEXT);
    expect(literalOver(free, DARK_GROUND.between)).toBeGreaterThanOrEqual(AA);
    expect(adaptLiteralColor(color, DARK_GROUND, LIGHT_TEXT, [rgba('#000000'), rgba('#ffffff00')])).toEqual(free);
    // one it starts below AA on holds it at its start contrast, not at AA, which would take it past the ground's target
    const warned: TextGround = { ...DARK_GROUND, target: 3 };
    const gray = rgba('#555555');
    expect(contrast(gray, rgba('#000000'))).toBeLessThan(AA);
    expect(adaptLiteralColor(gray, warned, LIGHT_TEXT, [rgba('#000000')])).toEqual(adaptLiteralColor(gray, warned, LIGHT_TEXT));
  });

  it('holds a translucent background over each end of the pane range, and of the header range in a region on the header', () => {
    const veil = rgba('#ffffff99');
    const pane: TextGround = { between: [rgba('#050505'), rgba('#101010')], target: AA };
    // the header's darker end lays the veil darkest, so it holds the color most
    const header: TextGround = { ...pane, header: { between: [rgba('#000000'), rgba('#606060')], target: 3 } };
    for (const ground of [pane, header]) {
      const ends = [...ground.between, ...(ground.header?.between ?? [])].map((end) => over(veil, end));
      for (const hex of ['#222222', '#202020e6']) {
        const color = rgba(hex);
        const adapted = adaptLiteralColor(color, ground, LIGHT_TEXT, [veil]);
        if (ground === pane) expect(adapted, hex).not.toEqual(color);
        for (const end of ends) expect(on(adapted, end), `${hex} over ${formatHex(end)}`).toBeGreaterThanOrEqual(Math.min(AA, on(color, end)));
      }
    }
  });
});

describe('project letters over the sidebar\'s image', () => {
  const avatarOf = (palette: ThemePalette): AvatarLook => ({ l: Number(palette['--d-avatar-l']), c: Number(palette['--d-avatar-c']) });

  it('lighten in a dark look and darken in a light one over a bright sidebar image under raiseDim, at the chroma the gamut allows there', () => {
    for (const kind of ['dark', 'light'] as const) {
      const palette = BUILTIN_PALETTES[kind];
      const sidebar = wallpaperText(palette, kind, regionsOf(palette, BRIGHT, 'raiseDim')).tokens.sidebar ?? {};
      expect(sidebar['--d-avatar-l'], kind).toBeDefined();
      const [from, to] = [avatarOf(palette), avatarOf({ ...palette, ...sidebar })];
      expect(kind === 'dark' ? to.l > from.l : to.l < from.l, kind).toBe(true);
      expect(to.c, kind).toBe(avatarChroma(to.l, kind));
    }
  });

  it('move only toward --d-text\'s side, though a step the other way reads nearer', () => {
    // a near-white letter in a dark look over a white image at no dim: one step darker reads at plain text's low target
    const palette: ThemePalette = { ...BUILTIN_PALETTES.dark, '--d-avatar-l': '0.9' };
    const region: TextRegion = { panel: 'sidebar', dim: 0, stats: { p10: 0.95, p90: 1, mean: 1 } };
    const ground = textGround(palette, region)!;
    const darker = { l: 0.885, c: avatarChroma(0.885, 'dark') };
    expect(avatarReads(darker, 'dark', [ground.between, ...avatarGrounds(palette)], ground.target)).toBe(true);
    const shown = avatarOf({ ...palette, ...wallpaperText(palette, 'dark', [region]).tokens.sidebar });
    expect(shown.l).toBeGreaterThanOrEqual(0.9);
  });

  it('where no step reads over the image, take the furthest step toward --d-text that keeps every ground the theme\'s letter reads on', () => {
    // dark letters on a light input in a dark look: lighter letters read better over the dimmed image and worse on the input
    const palette: ThemePalette = { ...BUILTIN_PALETTES.dark, '--d-avatar-l': '0.3', '--d-input': '#f2f2f2' };
    const result = wallpaperText(palette, 'dark', regionsOf(palette, BRIGHT, 'raiseDim'));
    const start = avatarOf(palette);
    const held = avatarGrounds(palette).filter((ground) => avatarReads(start, 'dark', [ground], AA));
    expect(held.length).toBeGreaterThan(0);
    // a scan up the steps to the first that loses a held ground
    let expected = start;
    for (let step = 1; step * AVATAR_L_STEP <= 1 - start.l; step++) {
      const l = Math.round((start.l + step * AVATAR_L_STEP) * 1000) / 1000;
      const look = { l, c: avatarChroma(l, 'dark') };
      if (!avatarReads(look, 'dark', held, AA)) break;
      expected = look;
    }
    expect(expected.l).toBeGreaterThan(start.l);
    expect(avatarOf({ ...palette, ...result.tokens.sidebar })).toEqual(expected);
    expect(result.short).toContainEqual(expect.objectContaining({ panel: 'sidebar', token: '--d-avatar-l' }));
  });

  it('reach the sidebar\'s target at every hue on their tint over its image, and adapt on no other panel', () => {
    const failures: string[] = [];
    for (const { name, kind, palette } of LOOKS) {
      for (const stats of IMAGES) {
        for (const mode of MODES) {
          const result = wallpaperText(palette, kind, regionsOf(palette, stats, mode));
          for (const panel of PANELS.filter((other) => other !== 'sidebar')) {
            expect(Object.keys(result.tokens[panel] ?? {}).filter((token) => token.startsWith('--d-avatar-')), `${name} ${panel}`).toEqual([]);
          }
          const { between, target } = result.grounds.sidebar!;
          const look = avatarOf({ ...palette, ...result.tokens.sidebar });
          for (let hue = 0; hue < 360; hue++) {
            const { letter, tint } = avatarColors(look, kind, hue);
            const ratio = contrastOverRange(letter, over(tint, between[0]), over(tint, between[1]));
            if (ratio < target) failures.push(`${name} ${mode} ${JSON.stringify([stats.p10, stats.p90])} hue ${hue}: ${ratio.toFixed(3)} < ${target.toFixed(3)}`);
          }
        }
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });
});

/** Each translucent ground a panel draws text on over its image, on its pane or header token `base`, with the pairs whose text it carries. */
function groundsOf(palette: ThemePalette, kind: LookKind, base: TokenName, regions: readonly TextRegion[]): Array<{ readonly name: string; readonly top: Rgba; readonly pairs: readonly ContrastPair[] }> {
  const pairs = contrastPairs(kind);
  const onToken = (token: TokenName): ContrastPair[] => pairs.filter((pair) => 'token' in pair.bg && pair.bg.token === token);
  const layered = (layer: TokenName, alpha?: number): ContrastPair[] => pairs.filter((pair) => 'layer' in pair.bg && pair.bg.layer === layer && pair.bg.over === base && pair.bg.alpha === alpha);
  const surfaces = (['--d-card', '--d-code', '--d-input'] as const).flatMap((surface) => [0.6, 0.8, 1].map((alpha) => ({ name: `${surface} at ${alpha}`, top: withAlpha(rgba(palette[surface]!), alpha), pairs: onToken(surface) })));
  const rows = Object.keys(TINTED_ROWS).map((row) => ({ name: row, top: rgba(palette[row as TokenName]!), pairs: layered(row as TokenName) }));
  const tints = [...TONES.map(fillToken), ...HUES.map(hueToken)].map((fill) => ({ name: `${fill} tint`, top: withAlpha(rgba(palette[fill]!), MAX_TINT), pairs: layered(fill, MAX_TINT) }));
  const alpha = stripAlpha(palette, regions, 0.6);
  const bg = rgba(palette['--d-bg']!);
  const strips = (['warning', 'danger', 'success', 'info'] as const).map((tone) => ({
    name: `${tone} strip`,
    top: withAlpha(over(withAlpha(rgba(palette[fillToken(tone)]!), STATUS_STRIP_TINT), bg), alpha),
    pairs: [{ rule: 'text', fg: toneTextToken(tone), bg: { token: '--d-bg' }, min: AA } as const],
  }));
  return [{ name: base, top: [0, 0, 0, 0], pairs: onToken(base) }, ...surfaces, ...rows, ...tints, ...strips];
}

describe('the sweep over every translucent ground', () => {
  // An adapted color is checked against its ground's ends and its pairs' opaque grounds; between them a composite must read too.
  it('keeps each adapted pair at min(target, pair.min) on every composite over the image, and under warn at plain text\'s own there', () => {
    const failures: string[] = [];
    let headers = 0;
    for (const { name, kind, palette } of LOOKS) {
      const tokens = adaptive(kind);
      for (const stats of IMAGES) {
        for (const mode of MODES) {
          for (const regions of [regionsOf(palette, stats, mode), headerRegionsOf(palette, stats, mode)]) {
            const result: WallpaperText = wallpaperText(palette, kind, regions);
            for (const region of regions) {
              const { panel, dim, headerDim } = region;
              const shown = { ...palette, ...result.tokens[panel] };
              const ground = result.grounds[panel]!;
              const dimColor = paneColor(palette, panel);
              // what the panel draws text on: its pane, and its header while the header lays a layer
              const bases: Array<{ base: TokenName; target: number; plain: string[]; under: (y: number) => Rgba }> = [{ base: PANE_TOKENS[panel], target: ground.target, plain: paneTexts(palette, panel), under: (y: number) => dimmedBackdrop(dimColor, dim, y) }];
              if (ground.header && isHeaderPanel(panel) && headerDim !== undefined) {
                const layer = { color: headerColor(palette, panel), dimColor, dim };
                bases.push({ base: HEADER_TOKENS[panel], target: ground.header.target, plain: headerTexts(palette, panel), under: (y: number) => headerBackdrop(layer, headerDim, y) });
                headers++;
              }
              const ys = Array.from({ length: 11 }, (_, i) => stats.p10 + ((stats.p90 - stats.p10) * i) / 10);
              for (const { base, target, plain, under } of bases) {
                for (const top of groundsOf(palette, kind, base, regions)) {
                  for (const y of ys) {
                    const composite = over(top.top, under(y));
                    const plainWorst = Math.min(...plain.map((text) => contrast(text, composite)));
                    for (const pair of top.pairs) {
                      if (!tokens.has(pair.fg)) continue;
                      const need = Math.min(target, pair.min, ...(mode === 'warn' ? [plainWorst] : []));
                      const ratio = contrast(shown[pair.fg]!, composite);
                      if (ratio < need - 1e-9) failures.push(`${name} ${mode} ${JSON.stringify([stats.p10, stats.p90])} ${panel} ${top.name} y=${y.toFixed(3)} ${pair.fg}: ${ratio.toFixed(3)} < ${need.toFixed(3)}`);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
    expect(headers).toBeGreaterThan(0);
  });
});
