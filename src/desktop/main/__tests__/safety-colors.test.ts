import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalHexColor, hexColorParts, type HexColor } from '../../../shared/hex-color';
import { HOST_TINT, HOST_TONES, hostColorLook } from '../../../shared/host-colors';
import { HUES, SAFETY_HUES } from '../../../shared/themes/tokens';
import { TONE_HUES } from '../../../shared/tone-hues';
import { DARK_THEME, LIGHT_THEME, type ThemePalette } from '../../theme-palettes';
import { RAIL_GROUND } from '../../shell/components/sidebar-section';

// WCAG 2.2 AA for normal-size text: a host's badge label and its title bar stripe label in every palette tone.
const AA = 4.5;
const ROOT = path.resolve(__dirname, '../../../..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

// The surfaces a host badge sits on: the Projects list (plain, hovered, selected), the chat page, cards and dialogs.
const BADGE_SURFACES = ['--d-bg', '--d-panel', '--d-card', '--d-hover', '--d-input'] as const;

type Rgba = readonly [number, number, number, number];

function parse(hex: string): Rgba {
  if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) throw new Error(`${hex} is not a #rrggbb or #rrggbbaa color`);
  const channel = (i: number): number => (i < hex.length ? Number.parseInt(hex.slice(i, i + 2), 16) / 255 : 1);
  return [channel(1), channel(3), channel(5), channel(7)];
}

function token(palette: ThemePalette, name: string): Rgba {
  const value = palette[name as `--d-${string}`];
  if (value === undefined) throw new Error(`${name} is not in the palette`);
  return parse(value);
}

/** color at alpha painted over an opaque surface, as color-mix toward transparent and then compositing does. */
function over(color: Rgba, alpha: number, surface: Rgba): Rgba {
  const a = color[3] * alpha;
  return [0, 1, 2].map((i) => color[i]! * a + surface[i]! * (1 - a)).concat(1) as unknown as Rgba;
}

function luminance(c: Rgba): number {
  const [r, g, b] = [c[0], c[1], c[2]].map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

// HOST_TINT is the tint HostBadge and a rail cap paint, so the proofs follow its percent.
function badgeTint(): number {
  const match = /^bg-\(--tone\)\/(\d+)$/.exec(HOST_TINT);
  if (!match) throw new Error(`HOST_TINT ${HOST_TINT} is not bg-(--tone)/<percent>`);
  return Number(match[1]) / 100;
}

// The ground a rail cap's mark paints: --d-bg at the rail's percent over --d-pane-sidebar's color at full opacity, made opaque
// itself, so a wallpaper's clear pane leaves it the same color.
const MARK_GROUND = /\[--rail-mark-ground:rgb\(from_color-mix\(in_srgb,var\(--d-bg\)_(\d+)%,rgb\(from_var\(--d-pane-sidebar\)_r_g_b\/1\)\)_r_g_b\/1\)\]/;

function railGround(palette: ThemePalette): Rgba {
  const match = MARK_GROUND.exec(RAIL_GROUND);
  if (!match) throw new Error(`RAIL_GROUND ${RAIL_GROUND} paints no opaque --rail-mark-ground`);
  const [r, g, b] = token(palette, '--d-pane-sidebar');
  return over(token(palette, '--d-bg'), Number(match[1]) / 100, [r, g, b, 1]);
}

describe('the rail ground', () => {
  it('mixes the rail, its pips\' rings and a cap\'s mark at one percent', () => {
    const percents = [/^bg-\(--d-bg\)\/(\d+) /, /\[--rail-ground:color-mix\(in_srgb,var\(--d-bg\)_(\d+)%,var\(--d-pane-sidebar\)\)\]/, MARK_GROUND].map((pattern) => pattern.exec(RAIL_GROUND)?.[1]);
    expect(percents.every((percent) => percent !== undefined && percent === percents[0])).toBe(true);
  });
});

// A rule of the shared stylesheet: .d-tone-<tone>, .d-hue-<hue>, which every tag and host swatch, badge and stripe of that hue
// takes, or .d-safety.d-hue-<hue>.
function toneRule(tone: string, selector = `\\.d-tone-${tone}`): string {
  const match = new RegExp(`(?:^|\\s)${selector}\\s*\\{([^}]*)\\}`).exec(read('src/webview/style.css'));
  if (!match) throw new Error(`style.css has no ${selector} rule`);
  return match[1]!;
}

// Custom colors sampled over the corners and middle of the RGB cube, opaque, half and a tenth opaque.
const CUSTOM_SAMPLES: readonly HexColor[] = ['00', '80', 'ff'].flatMap((r) =>
  ['00', '80', 'ff'].flatMap((g) => ['00', '80', 'ff'].flatMap((b) => ['ff', '80', '1a'].map((a) => canonicalHexColor(`#${r}${g}${b}${a}`)!))),
);

function customColor(color: HexColor): { rgb: Rgba; alpha: number } {
  const { r, g, b, alpha } = hexColorParts(color);
  return { rgb: [r / 255, g / 255, b / 255, 1], alpha };
}

const BLACK: Rgba = [0, 0, 0, 1];
const WHITE: Rgba = [1, 1, 1, 1];

/** The label .d-tone-custom's --tone-on picks on a fill: white below WCAG luminance 0.179, black from it. */
const pickedLabel = (fill: Rgba): Rgba => (luminance(fill) < 0.179 ? WHITE : BLACK);

describe('host safety colors', () => {
  it.each(['src/webview/components/HostBadge.vue', 'src/desktop/shell/components/RailCap.vue'])('%s paints the proven HOST_TINT and no tint percent of its own', (file) => {
    const source = read(file);
    expect(source).toMatch(/import \{[^}]*\bHOST_TINT\b[^}]*\} from '@shared\/host-colors'/);
    expect(source.match(/\bHOST_TINT\b/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(source).not.toMatch(/bg-\(--tone\)\/\d/);
  });

  it.each(HOST_TONES)('.d-tone-%s gives a badge its text shade and a stripe label its solid-fill text', (tone) => {
    const rule = toneRule(tone);
    expect(rule).toContain(`--tone: var(--d-${tone}-fill);`);
    expect(rule).toContain(`color: var(--d-${tone}-text);`);
    expect(rule).toContain(`--tone-on: var(--d-on-${tone});`);
  });

  it.each(HUES)('.d-hue-%s gives a mark its hue, a tint label its text shade and a solid fill its label', (hue) => {
    const rule = toneRule(hue, `\\.d-hue-${hue}`);
    expect(rule).toContain(`--tone: var(--d-hue-${hue});`);
    expect(rule).toContain(`--tone-on: var(--d-on-hue-${hue});`);
    expect(rule).toContain(`color: var(--d-hue-${hue}-text);`);
  });

  it.each(HOST_TONES)('a host tone %s takes the built-in safety tokens of the hue its swatch names', (tone) => {
    const hue = TONE_HUES[tone];
    expect(hostColorLook(tone).class.split(' ')).toEqual([`d-hue-${hue}`, 'd-safety']);
    const rule = toneRule(hue, `\\.d-safety\\.d-hue-${hue}`);
    expect(rule).toContain(`--tone: var(--d-safety-${hue});`);
    expect(rule).toContain(`--tone-on: var(--d-safety-on-${hue});`);
    expect(rule).toContain(`color: var(--d-safety-${hue}-text);`);
  });

  it('.d-tone-custom carries the opacity into --tone, labels a tint with --d-text and picks --tone-on over the composite', () => {
    const rule = toneRule('custom').replace(/\s+/g, ' ');
    expect(rule).toContain('--tone: rgb(var(--host-rgb) / var(--host-alpha));');
    expect(rule).toContain('color: var(--d-text);');
    const composite = 'color-mix(in srgb, rgb(var(--host-rgb)) calc(var(--host-alpha) * 100%), var(--tone-surface, var(--d-panel)))';
    const channel = 'clamp(0, (0.179 - (0.2126 * r + 0.7152 * g + 0.0722 * b)) * 1000000, 1)';
    expect(rule).toContain(`--tone-solid: ${composite};`);
    expect(rule).toContain(`--tone-on: color(from var(--tone-solid) srgb-linear ${channel} ${channel} ${channel} / 1);`);
  });

  describe.each([
    ['dark', DARK_THEME],
    ['light', LIGHT_THEME],
  ] as const)('%s', (_kind, palette) => {
    // a badge's surfaces, and the rail ground under a rail cap's glyph
    const surfaces: ReadonlyArray<readonly [string, Rgba]> = [...BADGE_SURFACES.map((surface) => [surface, token(palette, surface)] as const), ['rail ground', railGround(palette)]];

    it.each(SAFETY_HUES)('the %s badge label and a folded cap\'s glyph reach AA on the tint over every surface they sit on', (hue) => {
      const tint = badgeTint();
      const text = token(palette, `--d-safety-${hue}-text`);
      const failures = surfaces.flatMap(([surface, color]) => {
        const ratio = contrast(text, over(token(palette, `--d-safety-${hue}`), tint, color));
        return ratio >= AA ? [] : [`${surface}: ${ratio.toFixed(2)}`];
      });
      expect(failures).toEqual([]);
    });

    it.each(SAFETY_HUES)('the %s badge label reaches AA on a selected Projects row', (hue) => {
      const selected = over(token(palette, '--d-accent-soft'), 1, token(palette, '--d-panel'));
      const ratio = contrast(token(palette, `--d-safety-${hue}-text`), over(token(palette, `--d-safety-${hue}`), badgeTint(), selected));
      expect(ratio).toBeGreaterThanOrEqual(AA);
    });

    it.each(SAFETY_HUES)('the %s hue is a #rrggbb color, which the custom color picker starts from', (hue) => {
      expect(canonicalHexColor(palette[`--d-safety-${hue}`] ?? '')).toMatch(/^#[0-9a-f]{6}ff$/);
    });

    // WCAG 1.4.11: an uncolored cap's glyph is .d-tone-muted's --d-muted, open on the rail ground, folded on its tint of
    // --d-muted there, and hovered.
    it('an uncolored rail cap\'s glyph reaches 3:1 non-text contrast open, folded and hovered', () => {
      const muted = token(palette, '--d-muted');
      expect(contrast(muted, railGround(palette))).toBeGreaterThanOrEqual(3);
      expect(contrast(muted, over(muted, badgeTint(), railGround(palette)))).toBeGreaterThanOrEqual(3);
      expect(contrast(muted, token(palette, '--d-hover'))).toBeGreaterThanOrEqual(3);
    });

    it.each(SAFETY_HUES)('the %s stripe label reaches AA on the solid fill', (hue) => {
      expect(contrast(token(palette, `--d-safety-on-${hue}`), token(palette, `--d-safety-${hue}`))).toBeGreaterThanOrEqual(AA);
    });

    it('--d-text reaches AA on the tint of every sampled custom color over every surface a badge or cap sits on', () => {
      const text = token(palette, '--d-text');
      const failures = CUSTOM_SAMPLES.flatMap((color) => {
        const { rgb, alpha } = customColor(color);
        return surfaces.flatMap(([surface, ground]) => {
          const ratio = contrast(text, over(rgb, alpha * badgeTint(), ground));
          return ratio >= AA ? [] : [`${color} on ${surface}: ${ratio.toFixed(2)}`];
        });
      });
      expect(failures).toEqual([]);
    });

    it('the luminance-picked label reaches AA on every sampled custom color composited over --d-panel', () => {
      const failures = CUSTOM_SAMPLES.flatMap((color) => {
        const { rgb, alpha } = customColor(color);
        const fill = over(rgb, alpha, token(palette, '--d-panel'));
        const ratio = contrast(pickedLabel(fill), fill);
        return ratio >= AA ? [] : [`${color}: ${ratio.toFixed(2)}`];
      });
      expect(failures).toEqual([]);
    });
  });
});
