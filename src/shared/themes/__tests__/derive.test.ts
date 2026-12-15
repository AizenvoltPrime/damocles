import { describe, expect, it } from 'vitest';

import { avatarChroma } from '../avatar';
import { BUILTIN_PALETTES, BUILTIN_THEME } from '../builtin';
import { colorMix, deltaE, formatHex, fromOklch, over, parseHex, toOklch } from '../color';
import { AA, BACKGROUND_ANSI, checkPalette, contrast, describeIssue, NON_TEXT, TINTED_SURFACES } from '../contrast';
import { AVATAR_L_STEP, deriveLook, deriveLookDetails, GRAY_MAX_CHROMA, HUE_MIN_CHROMA, HUE_RANGES } from '../derive';
import { paletteCss } from '../palette-css';
import type { LookColors } from '../schema';
import {
  FOLLOWING_TOKENS, FONT_TOKENS, HUES, hueTextToken, hueToken, LOOK_KINDS, OPACITY_TOKEN, PALETTE_TOKENS, PANE_SOURCES, SAFETY_TOKENS, SEED_TONES, SHADOW_TOKEN, STRIP_ALPHA_TOKEN,
  STYLE_TOKENS, SURFACE_ALPHA_TOKEN, type LookKind, type ThemePalette, type TokenName,
} from '../tokens';

// The random-look tests derive 60 to 150 looks each, about 4 s alone, which the default 5 s does not cover under a full parallel run.
const RANDOM_LOOKS_TIMEOUT_MS = 30_000;

// The tokens no seed reaches, which every look of a kind takes from the built-in palette as they are.
const fixedTokens = (kind: LookKind): readonly TokenName[] => [...FONT_TOKENS, ...STYLE_TOKENS, OPACITY_TOKEN, SURFACE_ALPHA_TOKEN, STRIP_ALPHA_TOKEN, ...SAFETY_TOKENS, BACKGROUND_ANSI[kind]];

const shadowParts = (value: string): readonly [string, string] => {
  const match = /^(.*) (#[0-9a-f]{6,8})$/.exec(value)!;
  return [match[1]!, match[2]!];
};

/**
 * DeltaE OK between two colors as they paint: a translucent pair needs the same alpha and is compared over every surface a
 * tint sits on, since the built-in tints keep the reference hue while a derived tint is its fill.
 */
function paintedDistance(kind: LookKind, derived: string, builtin: string): number {
  const [a, b] = [parseHex(derived), parseHex(builtin)];
  if (!a || !b || a[3] !== b[3]) return Infinity;
  if (b[3] === 1) return deltaE(a, b);
  return Math.max(...TINTED_SURFACES.map((surface) => {
    const under = parseHex(BUILTIN_PALETTES[kind][surface]!)!;
    return deltaE(over(a, under), over(b, under));
  }));
}

// mulberry32: a seeded generator, so a failing sample reproduces.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeds a user could pick for `kind`: a background and panel of that kind's lightness, any text and any tones. */
function randomSeeds(next: () => number, kind: LookKind): LookColors {
  const surface = (l: number): string => formatHex(fromOklch({ l, c: next() * 0.04, h: next() * 360 }));
  const any = (): string => formatHex([next(), next(), next(), 1]);
  const l = kind === 'dark' ? 0.12 + next() * 0.16 : 0.93 + next() * 0.07;
  return {
    background: surface(l),
    panel: surface(Math.min(1, l + (next() - 0.5) * 0.06)),
    text: any(),
    ...(Object.fromEntries(SEED_TONES.map((tone) => [tone, any()])) as Pick<LookColors, (typeof SEED_TONES)[number]>),
  };
}

/** Each hue token and hue text token outside its hue's OKLCH range, or for gray above its chroma. */
function hueIssues(palette: ThemePalette): string[] {
  return HUES.flatMap((hue) => [hueToken(hue), hueTextToken(hue)].flatMap((token) => {
    const value = palette[token]!;
    const { c, h } = toOklch(parseHex(value)!);
    if (hue === 'gray') return c <= GRAY_MAX_CHROMA ? [] : [`${token} ${value}: chroma ${c.toFixed(3)}`];
    const [from, to] = HUE_RANGES[hue];
    return h >= from && h <= to && c >= HUE_MIN_CHROMA ? [] : [`${token} ${value}: hue ${h.toFixed(1)}, chroma ${c.toFixed(3)}`];
  }));
}

describe('deriveLook', () => {
  it.each(LOOK_KINDS)('gives the built-in %s palette exactly from the built-in seeds and overrides', (kind) => {
    const look = BUILTIN_THEME.looks[kind]!;
    expect(deriveLook(look.colors, kind, look.tokens)).toEqual(BUILTIN_PALETTES[kind]);
  });

  it.each(LOOK_KINDS)('derives every %s token within deltaE 3 of the built-in palette from its seeds alone, and the fixed ones exactly', (kind) => {
    const derived = deriveLook(BUILTIN_THEME.looks[kind]!.colors, kind);
    const builtin = BUILTIN_PALETTES[kind];
    expect(Object.keys(derived).sort()).toEqual([...PALETTE_TOKENS].sort());
    const fixed = new Set(fixedTokens(kind));
    const far = PALETTE_TOKENS.flatMap((token) => {
      const [value, expected] = [derived[token]!, builtin[token]!];
      if (fixed.has(token)) return value === expected ? [] : [`${token}: ${value}, not the built-in ${expected}`];
      // the avatar's lightness within one step of avatarLook's search, and its chroma the gamut's at that lightness
      if (token === '--d-avatar-l') return Math.abs(Number(value) - Number(expected)) <= AVATAR_L_STEP + 1e-9 ? [] : [`${token}: ${value} vs ${expected}`];
      if (token === '--d-avatar-c') return Number(value) === avatarChroma(Number(derived['--d-avatar-l']), kind) ? [] : [`${token}: ${value}, not avatarChroma(${derived['--d-avatar-l']})`];
      const [[geometry, color], [builtinGeometry, builtinColor]] = token === SHADOW_TOKEN ? [shadowParts(value), shadowParts(expected)] : [['', value], ['', expected]];
      const distance = geometry === builtinGeometry ? paintedDistance(kind, color, builtinColor) : Infinity;
      return distance <= 3 ? [] : [`${token}: ${value} vs ${expected} (${distance.toFixed(2)})`];
    });
    expect(far).toEqual([]);
  });

  it.each(LOOK_KINDS)('keeps a %s seed fill exact, moves only its text to AA and reports the text move', (kind) => {
    const colors = { ...BUILTIN_THEME.looks[kind]!.colors, accent: kind === 'dark' ? '#1d3b8a' : '#ffd84a' };
    const { palette, moved } = deriveLookDetails(colors, kind);
    expect(palette['--d-accent-fill']).toBe(colors.accent);
    expect(palette['--d-accent']).not.toBe(colors.accent);
    expect(moved).toEqual([{ tone: 'accent', role: 'text', token: '--d-accent', shown: palette['--d-accent'] }]);
    expect(checkPalette(palette, kind).map((issue) => issue.rule)).toEqual(['fill', 'fill']);
  });

  it('reports no move of a token an Advanced override replaces', () => {
    const colors = { ...BUILTIN_THEME.looks.dark!.colors, accent: '#1d3b8a' };
    expect(deriveLookDetails(colors, 'dark', { '--d-accent': '#8ab4ff' }).moved).toEqual([]);
  });

  // White reaches 4.43:1 on #d728aa and the near-black about 4.35:1; a light success fill takes the near-black.
  it.each(LOOK_KINDS)('moves a %s fill neither label reaches AA on to the nearest lightness where one does, hue and chroma kept', (kind) => {
    const seed = '#d728aa';
    const { palette, moved } = deriveLookDetails({ ...BUILTIN_THEME.looks[kind]!.colors, accent: seed, success: '#ffd84a' }, kind);
    const nearBlack = palette['--d-on-success']!;
    expect(nearBlack).not.toBe('#ffffff');
    expect(Math.max(contrast('#ffffff', seed), contrast(nearBlack, seed))).toBeLessThan(AA);
    const fill = palette['--d-accent-fill']!;
    expect([nearBlack, '#ffffff']).toContain(palette['--d-on-accent']);
    expect(contrast(palette['--d-on-accent']!, fill)).toBeGreaterThanOrEqual(AA);
    const [before, after] = [toOklch(parseHex(seed)!), toOklch(parseHex(fill)!)];
    expect(Math.abs(after.l - before.l)).toBeLessThan(0.01);
    expect(Math.abs(after.h - before.h)).toBeLessThan(1);
    expect(Math.abs(after.c - before.c)).toBeLessThan(0.01);
    expect(moved).toContainEqual({ tone: 'accent', role: 'fill', token: '--d-accent-fill', shown: fill });
  });

  // On these surfaces no faint reaching 4.5:1 is within 3:1 of a white knob (white on hover is below 13.5:1).
  it('gives a dark accent fill on lighter dark surfaces the near-black knob, lightening the fill until it reaches AA', () => {
    const colors = { ...BUILTIN_THEME.looks.dark!.colors, background: '#241c2b', panel: '#182c23', accent: '#5e0764' };
    const { palette, moved } = deriveLookDetails(colors, 'dark');
    expect(contrast('#ffffff', palette['--d-hover']!)).toBeLessThan(AA * NON_TEXT);
    expect(palette['--d-on-accent']).not.toBe('#ffffff');
    expect(contrast(palette['--d-on-accent']!, palette['--d-faint']!)).toBeGreaterThanOrEqual(NON_TEXT);
    expect(contrast(palette['--d-on-accent']!, palette['--d-accent-fill']!)).toBeGreaterThanOrEqual(AA);
    expect(moved).toContainEqual({ tone: 'accent', role: 'fill', token: '--d-accent-fill', shown: palette['--d-accent-fill'] });
    expect(checkPalette(palette, 'dark').filter((issue) => issue.rule !== 'fill').map(describeIssue)).toEqual([]);
  });

  it('applies overrides last, lowercased, and ignores a malformed or non-overridable one', () => {
    const derived = deriveLook(BUILTIN_THEME.looks.dark!.colors, 'dark', {
      '--d-muted': '#ABCDEF', '--d-text': 'red', '--d-safety-red': '#000000', '--d-font': "'Comic Sans'", '--d-hue-blue-text': '#000000', '--d-on-hue-blue': '#000000',
    });
    expect(derived['--d-muted']).toBe('#abcdef');
    expect(derived['--d-text']).toBe(BUILTIN_PALETTES.dark['--d-text']);
    expect(derived['--d-safety-red']).toBe(BUILTIN_PALETTES.dark['--d-safety-red']);
    expect(derived['--d-font']).toBe(BUILTIN_PALETTES.dark['--d-font']);
    expect(derived['--d-hue-blue-text']).toBe(BUILTIN_PALETTES.dark['--d-hue-blue-text']);
    expect(derived['--d-on-hue-blue']).toBe(BUILTIN_PALETTES.dark['--d-on-hue-blue']);
  });

  it('keeps a hue seed that is in its range and passes as it is, and derives its text and label from it', () => {
    const palette = deriveLook(BUILTIN_THEME.looks.dark!.colors, 'dark', { '--d-hue-green': '#2ECC71' });
    expect(palette['--d-hue-green']).toBe('#2ecc71');
    expect(hueIssues(palette)).toEqual([]);
    expect(contrast(palette['--d-on-hue-green']!, '#2ecc71')).toBeGreaterThanOrEqual(AA);
  });

  // A theme tunes a hue, never renames it: a red seed for blue gives a blue, and a seed too dark to see on dark surfaces is lightened.
  it.each(LOOK_KINDS)('turns a %s hue seed into its range and moves its lightness to 3:1 on the surfaces, its text to AA on its tints', (kind) => {
    const seeds = { '--d-hue-blue': '#ff0000', '--d-hue-red': kind === 'dark' ? '#200508' : '#ffd0d4', '--d-hue-gray': '#00ff00', '--d-hue-amber': '#ffffff' };
    const palette = deriveLook(BUILTIN_THEME.looks[kind]!.colors, kind, seeds);
    expect(hueIssues(palette)).toEqual([]);
    expect(checkPalette(palette, kind).filter((issue) => /--d-(?:on-)?hue-/.test(issue.fg)).map(describeIssue)).toEqual([]);
    for (const surface of ['--d-bg', '--d-panel', '--d-card'] as const) expect(contrast(palette['--d-hue-red']!, palette[surface]!)).toBeGreaterThanOrEqual(NON_TEXT);
  });

  it.each(LOOK_KINDS)('keeps every %s hue in its range, 3:1 as a mark and at AA on its tints, for random seeds and random hue seeds', (kind) => {
    const next = random(kind === 'dark' ? 0x4e7 : 0x1e7);
    const any = (): string => formatHex([next(), next(), next(), 1]);
    const failures = Array.from({ length: 60 }, () => {
      const colors = randomSeeds(next, kind);
      const tokens = Object.fromEntries(HUES.filter(() => next() < 0.7).map((hue) => [hueToken(hue), any()]));
      return { colors, tokens, palette: deriveLook(colors, kind, tokens) };
    }).flatMap(({ colors, tokens, palette }) => {
      const issues = [...hueIssues(palette), ...checkPalette(palette, kind).filter((issue) => /--d-(?:on-)?hue-/.test(issue.fg)).map(describeIssue)];
      return issues.length === 0 ? [] : [`${JSON.stringify({ colors, tokens })}: ${issues.join('; ')}`];
    });
    expect(failures).toEqual([]);
  }, RANDOM_LOOKS_TIMEOUT_MS);

  it('keeps each following token on the token it follows, overridden or not, until the theme sets the following token itself', () => {
    const colors = BUILTIN_THEME.looks.dark!.colors;
    const plain = deriveLookDetails(colors, 'dark');
    for (const [token, source] of Object.entries(FOLLOWING_TOKENS)) expect(plain.palette[token as TokenName], token).toBe(plain.palette[source]);
    const { derived, palette } = deriveLookDetails(colors, 'dark', {
      '--d-muted': '#abcdef', '--d-text': '#fafafa', '--d-faint': '#909090', '--d-status-cache': '#00ccff', '--d-run-time': '#a0a0a0', '--d-thinking-text': '#c0c0c0',
    });
    expect(palette['--d-status-text']).toBe('#abcdef');
    expect(palette['--d-status-value']).toBe('#fafafa');
    expect(palette['--d-status-cache']).toBe('#00ccff');
    expect(palette['--d-run-label']).toBe('#abcdef');
    expect(palette['--d-run-hint']).toBe('#909090');
    expect(palette['--d-run-time']).toBe('#a0a0a0');
    expect(palette['--d-thinking-label']).toBe('#abcdef');
    expect(palette['--d-thinking-time']).toBe('#909090');
    expect(palette['--d-thinking-text']).toBe('#c0c0c0');
    // what the theme's 8 colors give before any override
    expect(derived['--d-status-text']).toBe(plain.palette['--d-muted']);
    expect(derived['--d-status-cache']).toBe(plain.palette['--d-info']);
    expect(derived['--d-run-hint']).toBe(plain.palette['--d-faint']);
    expect(derived['--d-thinking-text']).toBe(plain.palette['--d-muted']);
  });

  it('shows each pane and header token as its surface without alpha until the look sets it, and keeps what the look sets', () => {
    const colors = BUILTIN_THEME.looks.dark!.colors;
    const plain = deriveLookDetails(colors, 'dark');
    for (const [token, source] of Object.entries(PANE_SOURCES)) expect(plain.palette[token as TokenName], token).toBe(plain.palette[source]);
    const { derived, palette } = deriveLookDetails(colors, 'dark', { '--d-bg': '#10161e80', '--d-panel': '#141c26', '--d-pane-editor': '#1A1024', '--d-pane-chat-header': '#20283080' });
    expect(palette['--d-pane-chat']).toBe('#10161e');
    expect(palette['--d-pane-terminal']).toBe('#10161e');
    expect(palette['--d-pane-sidebar']).toBe('#141c26');
    expect(palette['--d-pane-terminal-header']).toBe('#141c26');
    expect(palette['--d-pane-editor']).toBe('#1a1024');
    // kept as set, for checkPalette to report
    expect(palette['--d-pane-chat-header']).toBe('#20283080');
    // what the theme's 8 colors give before any override
    expect(derived['--d-pane-editor']).toBe(plain.palette['--d-bg']);
    expect(derived['--d-pane-chat-header']).toBe(plain.palette['--d-panel']);
  });

  it.each(LOOK_KINDS)('writes the built-in and derived %s palettes as CSS, and refuses a value that could break out of it', (kind) => {
    expect(paletteCss(BUILTIN_PALETTES[kind], kind)).toMatch(new RegExp(`^:root \\{ color-scheme: ${kind}; .*--d-bg: ${BUILTIN_PALETTES[kind]['--d-bg']}; .* \\}$`));
    expect(() => paletteCss(deriveLook(BUILTIN_THEME.looks[kind]!.colors, kind), kind)).not.toThrow();
    expect(() => paletteCss({ ...BUILTIN_PALETTES[kind], '--d-bg': 'red; } body { display: none' }, kind)).toThrow(/--d-bg/);
    expect(() => paletteCss({ ...BUILTIN_PALETTES[kind], '--d-font': "'Geist'; } x {" }, kind)).toThrow(/--d-font/);
    expect(() => paletteCss({ ...BUILTIN_PALETTES[kind], '--d-x;}': '#000000' } as ThemePalette, kind)).toThrow();
  });

  // A fill seed below 3:1 on bg or panel is saved with its warning, the one rule derivation leaves to the user.
  it.each(LOOK_KINDS)('derives %s palettes from random seeds that pass every rule but the fill warnings', (kind) => {
    const next = random(kind === 'dark' ? 0x5eed : 0x11647);
    const failures = Array.from({ length: 150 }, () => randomSeeds(next, kind)).flatMap((colors) => {
      const derived = deriveLook(colors, kind);
      const issues = checkPalette(derived, kind).filter((issue) => issue.rule !== 'fill');
      return issues.length === 0 ? [] : [`${JSON.stringify(colors)}: ${issues.map(describeIssue).join('; ')}`];
    });
    expect(failures).toEqual([]);
  }, RANDOM_LOOKS_TIMEOUT_MS);

  // The close button's plain press, the danger fill at 80% over the title bar, gives its label 3.97:1 in the built-in dark look.
  it.each(LOOK_KINDS)('derives an opaque %s --d-danger-press that --d-on-danger reads at AA on, for the built-in look and random seeds', (kind) => {
    const next = random(kind === 'dark' ? 0x5eed : 0x11647);
    const builtin = BUILTIN_THEME.looks[kind]!;
    const looks = [deriveLook(builtin.colors, kind, builtin.tokens), ...Array.from({ length: 150 }, () => deriveLook(randomSeeds(next, kind), kind))];
    const failures = looks.flatMap((palette) => {
      const [press, label] = [palette['--d-danger-press'], palette['--d-on-danger']!];
      const ratio = press === undefined ? 0 : contrast(label, press);
      return press !== undefined && parseHex(press)?.[3] === 1 && ratio >= AA ? [] : [`${label} on ${press}: ${ratio.toFixed(2)}`];
    });
    expect(failures).toEqual([]);
  }, RANDOM_LOOKS_TIMEOUT_MS);

  it('starts --d-danger-press from the danger fill at 80% over the opaque title bar, follows overrides and takes none itself', () => {
    const colors = BUILTIN_THEME.looks.dark!.colors;
    const tokens = { '--d-danger-fill': '#8b0000', '--d-on-danger': '#ffffff', '--d-pane-titlebar': '#202830' };
    const palette = deriveLook(colors, 'dark', { ...tokens, '--d-danger-press': '#000000' });
    expect(palette['--d-danger-press']).toBe(formatHex(colorMix(parseHex('#8b0000')!, 0.8, parseHex('#202830')!)));
    // the press reads the title bar's rgb only, as paneColor does, so it stays opaque whatever the pane's alpha
    expect(deriveLook(colors, 'dark', { ...tokens, '--d-pane-titlebar': '#20283000' })['--d-danger-press']).toBe(palette['--d-danger-press']);
  });
});
