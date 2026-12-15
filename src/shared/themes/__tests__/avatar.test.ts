import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AVATAR_REFERENCE, AVATAR_TINT, avatarChroma, avatarColors, type AvatarLook } from '../avatar';
import { BUILTIN_EXAMPLE_IDS, BUILTIN_PALETTES } from '../builtin';
import { fromOklab, over, parseHex, toOklch, type Rgba } from '../color';
import { AA, AVATAR_GROUNDS, backdropColor, contrast, type ColorReader } from '../contrast';
import { deriveLook } from '../derive';
import type { Look } from '../schema';
import type { LookKind, ThemePalette } from '../tokens';

// A project's letter is a palette token pair (docs/invariants.md "Every desktop text color reaches WCAG 2.2 AA", D124): every hue's
// letter reads at AA on its tint over every ground it sits on, at a chroma every hue shows inside sRGB, so the drawn color is the
// checked one.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const HUES = Array.from({ length: 360 }, (_, hue) => hue);
const STEP = 0.005;

interface NamedLook { readonly name: string; readonly kind: LookKind; readonly palette: ThemePalette }

function looks(): NamedLook[] {
  const out: NamedLook[] = (['dark', 'light'] as const).map((kind) => ({ name: `damocles ${kind}`, kind, palette: BUILTIN_PALETTES[kind] }));
  for (const id of BUILTIN_EXAMPLE_IDS) {
    const file = JSON.parse(fs.readFileSync(path.join(REPO, 'resources', 'themes', id, 'theme.json'), 'utf8')) as { looks: Partial<Record<LookKind, Look>> };
    for (const [kind, look] of Object.entries(file.looks) as Array<[LookKind, Look]>) out.push({ name: `${id} ${kind}`, kind, palette: deriveLook(look.colors, kind, look.tokens) });
  }
  return out;
}

function grounds(palette: ThemePalette): Rgba[] {
  const read: ColorReader = (token, opaque) => {
    const c = parseHex(palette[token] ?? '');
    return c && (!opaque || c[3] === 1) ? c : undefined;
  };
  return AVATAR_GROUNDS.map((ground) => backdropColor(ground, read)!);
}

const lookOf = (palette: ThemePalette): AvatarLook => ({ l: Number(palette['--d-avatar-l']), c: Number(palette['--d-avatar-c']) });

/** Every hue's letter at AA on its tint over every ground, at `l` and the chroma the gamut allows there. */
function reads(l: number, kind: LookKind, under: readonly Rgba[]): boolean {
  const look = { l, c: avatarChroma(l, kind) };
  return HUES.every((hue) => {
    const { letter, tint } = avatarColors(look, kind, hue);
    return under.every((ground) => contrast(letter, over(tint, ground)) >= AA);
  });
}

const inGamut = (l: number, c: number, h: number): boolean => {
  const rad = (h * Math.PI) / 180;
  return fromOklab({ l, a: c * Math.cos(rad), b: c * Math.sin(rad) }).slice(0, 3).every((v) => v >= 0 && v <= 1);
};

describe('project avatar letters', () => {
  it.each(looks())('read at AA on their tint over every ground at every hue in $name', ({ kind, palette }) => {
    const look = lookOf(palette);
    const under = grounds(palette);
    const low = HUES.flatMap((hue) => {
      const { letter, tint } = avatarColors(look, kind, hue);
      return under.flatMap((ground, i) => {
        const ratio = contrast(letter, over(tint, ground));
        return ratio >= AA ? [] : [`hue ${hue} on ground ${i}: ${ratio.toFixed(2)}`];
      });
    });
    expect(low).toEqual([]);
  });

  it.each(looks())('take the largest chroma inside sRGB at the letter\'s and the tint\'s lightness for every hue in $name', ({ kind, palette }) => {
    const { l, c } = lookOf(palette);
    expect(c).toBe(avatarChroma(l, kind));
    expect(c).toBeLessThanOrEqual(AVATAR_REFERENCE[kind].c);
    expect(HUES.filter((h) => !inGamut(l, c, h) || !inGamut(AVATAR_TINT.l, c, h))).toEqual([]);
    if (c < AVATAR_REFERENCE[kind].c) expect(HUES.some((h) => !inGamut(l, c + 0.001, h) || !inGamut(AVATAR_TINT.l, c + 0.001, h))).toBe(true);
  });

  it.each(looks())('take the nearest passing lightness step from the reference in $name', ({ kind, palette }) => {
    const { l } = lookOf(palette);
    const from = AVATAR_REFERENCE[kind].l;
    const steps = Math.round(Math.abs(l - from) / STEP);
    expect(Math.abs(Math.abs(l - from) - steps * STEP)).toBeLessThan(1e-9);
    const under = grounds(palette);
    expect(reads(l, kind, under)).toBe(true);
    for (let step = 0; step < steps; step++) {
      for (const nearer of [from + step * STEP, from - step * STEP]) expect(reads(Math.round(nearer * 1000) / 1000, kind, under), `${nearer}`).toBe(false);
    }
    // the search looks up before down at each distance
    if (l < from) expect(reads(Math.round((from + steps * STEP) * 1000) / 1000, kind, under)).toBe(false);
  });

  it('fixes dark\'s reference letter, which read at 4.28:1 at hue 323', () => {
    const dark = BUILTIN_PALETTES.dark;
    const under = grounds(dark);
    const at323 = (look: AvatarLook, ground: Rgba): number => {
      const { letter, tint } = avatarColors(look, 'dark', 323);
      return contrast(letter, over(tint, ground));
    };
    // the old fixed letter on the title bar chip's --d-hover
    const old = at323({ l: 0.72, c: 0.14 }, parseHex(dark['--d-hover']!)!);
    expect(old).toBeLessThan(AA);
    expect(old).toBeCloseTo(4.28, 2);
    for (const ground of under) expect(at323(lookOf(dark), ground)).toBeGreaterThanOrEqual(AA);
    expect(reads(AVATAR_REFERENCE.dark.l, 'dark', under)).toBe(false);
    expect(lookOf(dark).l).toBeGreaterThan(AVATAR_REFERENCE.dark.l);
  });

  it('draws the tint at its reference lightness and alpha, with the letter\'s chroma and hue', () => {
    const look = { l: 0.8, c: 0.1 };
    for (const kind of ['dark', 'light'] as const) {
      const { letter, tint } = avatarColors(look, kind, 200);
      expect(letter[3]).toBe(1);
      expect(tint[3]).toBe(AVATAR_TINT.alpha[kind]);
      for (const [color, l] of [[letter, look.l], [tint, AVATAR_TINT.l]] as const) {
        const lch = toOklch(color);
        expect(lch.l).toBeCloseTo(l, 6);
        expect(lch.c).toBeCloseTo(look.c, 6);
        expect(lch.h).toBeCloseTo(200, 4);
      }
    }
  });
});
