// A project's letter and its tint (docs/invariants.md "Every desktop text color reaches WCAG 2.2 AA", D124): OKLCH at the palette's
// --d-avatar-l and --d-avatar-c and the project's hue. Pure: imports only color math.
import { fromOklch, linearOfOklab, withAlpha, type Rgba } from './color';
import type { LookKind } from './tokens';

// The tint's lightness and alpha, which desktop/shell/style.css draws as literals (avatar-letter.test.ts).
export const AVATAR_TINT = { l: 0.72, alpha: { dark: 0.2, light: 0.25 } } as const;
// Where avatarLook starts, and the most chroma a letter takes.
export const AVATAR_REFERENCE: Readonly<Record<LookKind, { readonly l: number; readonly c: number }>> = {
  dark: { l: 0.72, c: 0.14 },
  light: { l: 0.46, c: 0.14 },
};
// avatarHue (desktop/shell/project-avatar.ts) gives whole degrees.
export const AVATAR_HUES: readonly number[] = Array.from({ length: 360 }, (_, hue) => hue);

export interface AvatarLook {
  readonly l: number;
  readonly c: number;
}

const COS = AVATAR_HUES.map((h) => Math.cos((h * Math.PI) / 180));
const SIN = AVATAR_HUES.map((h) => Math.sin((h * Math.PI) / 180));

// Linear channels, since sRGB's transfer maps 0..1 onto itself.
const inGamut = (l: number, c: number, h: number): boolean => linearOfOklab({ l, a: c * COS[h]!, b: c * SIN[h]! }).every((v) => v >= 0 && v <= 1);

/** The most chroma inside sRGB at `l` for every hue, to 0.001 below. */
function gamutChroma(l: number): number {
  let least = Infinity;
  for (const h of AVATAR_HUES) {
    if (least !== Infinity && inGamut(l, least, h)) continue;
    // 0.4 lies past sRGB's most chromatic color (about 0.32)
    let [lo, hi] = [0, Math.min(least, 0.4)];
    for (let i = 0; i < 20; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(l, mid, h)) lo = mid;
      else hi = mid;
    }
    least = lo;
  }
  return Math.floor(least * 1000) / 1000;
}

const GAMUT = new Map<number, number>();
const gamutAt = (l: number): number => {
  let c = GAMUT.get(l);
  if (c === undefined) GAMUT.set(l, (c = gamutChroma(l)));
  return c;
};

/**
 * The letter's chroma at `l`: the largest up to the reference's that every hue shows inside sRGB at `l` and at the tint's
 * lightness, so the browser draws the checked color, whatever its gamut mapping.
 */
export function avatarChroma(l: number, kind: LookKind): number {
  return Math.min(AVATAR_REFERENCE[kind].c, gamutAt(l), gamutAt(AVATAR_TINT.l));
}

/** The letter and its tint at `hue`, as CSS draws them. */
export function avatarColors(look: AvatarLook, kind: LookKind, hue: number): { readonly letter: Rgba; readonly tint: Rgba } {
  return {
    letter: fromOklch({ l: look.l, c: look.c, h: hue }),
    tint: withAlpha(fromOklch({ l: AVATAR_TINT.l, c: look.c, h: hue }), AVATAR_TINT.alpha[kind]),
  };
}
