import { AVATAR_HUES, avatarColors, type AvatarLook } from './avatar';
import { colorMix, over, parseHex, toLinear, TRANSPARENT, type Rgba } from './color';
import {
  AVATAR_TOKENS, DANGER_PRESS_TOKEN, FAINT_FILL_TOKEN, fillToken, HUES, hueTextToken, hueToken, isValidTokenValue, onHueToken, onToken, PANE_SOURCES, RUN_TOKENS, SAFETY_HUES, safetyOnToken, safetyToken,
  STATUS_TOKENS, SYNTAX_TOKENS, THINKING_TOKENS, TONES, toneTextToken, toneToken, type LookKind, type ThemePalette, type TokenName,
} from './tokens';

export { colorMix, over, TRANSPARENT, type Rgba } from './color';

// WCAG 2.2 AA for normal-size text and 1.4.11 non-text contrast. docs/invariants.md "Design tokens" lists every built-in value adjusted to reach them.
export const AA = 4.5;
export const NON_TEXT = 3;

/** A `#rrggbb` or `#rrggbbaa` color; throws on anything else. */
export function parse(hex: string): Rgba {
  const color = parseHex(hex);
  if (!color) throw new Error(`${hex} is not a #rrggbb or #rrggbbaa color`);
  return color;
}

export function luminance(c: Rgba): number {
  const [r, g, b] = [c[0], c[1], c[2]].map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The kind of look a background makes, as `Rgba`, `#rrggbb` or `#rrggbbaa` with its alpha ignored: light above luminance 0.4. */
export function kindOfBackground(color: Rgba | string): LookKind {
  return luminance(typeof color === 'string' ? parse(color) : color) > 0.4 ? 'light' : 'dark';
}

export function contrast(a: Rgba | string, b: Rgba | string): number {
  const [hi, lo] = [a, b].map((c) => luminance(typeof c === 'string' ? parse(c) : c)).sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export const TEXT_TOKENS: readonly TokenName[] = ['--d-text', '--d-muted', '--d-faint', ...TONES.map(toneToken)];
export const SURFACES: readonly TokenName[] = ['--d-bg', '--d-panel', '--d-card', '--d-code'];
export const TINTED_SURFACES: readonly TokenName[] = ['--d-bg', '--d-panel', '--d-card', '--d-hover', '--d-code'];
// The strongest tint of its own tone that a tone's text sits on; docs/invariants.md "Design tokens" states it.
export const MAX_TINT = 0.22;
// DESIGN_STRIP (design-strip.ts): the design hue at 5% over the chat background, under the design header's labels.
export const DESIGN_STRIP_TINT = 0.05;
// A status strip's tone fill over the background, under its tone text (--strip-* in webview/style.css).
export const STATUS_STRIP_TINT = 0.11;
// The translucent rows (selected, added, deleted) and the text drawn on each; a hovered row is the opaque --d-hover.
export const ROW_TEXT: readonly TokenName[] = ['--d-text', '--d-muted', '--d-faint-text'];
export const TINTED_ROWS: Readonly<Record<string, readonly TokenName[]>> = {
  '--d-accent-soft': [...ROW_TEXT, '--d-accent-text'],
  '--d-add': [...ROW_TEXT, '--d-success-text'],
  '--d-del': [...ROW_TEXT, '--d-danger-text'],
};
// Any row may take --d-hover under the pointer, so plain faint text must pass there too.
export const HOVER_TEXT: readonly TokenName[] = [...ROW_TEXT, '--d-faint', ...TONES.map(toneTextToken)];
// The ANSI slot of the background's own polarity (black on dark, bright white on light) is a fill, not text.
export const BACKGROUND_ANSI: Readonly<Record<LookKind, TokenName>> = { dark: '--d-ansi-0', light: '--d-ansi-15' };

export type ContrastRule =
  | 'text' | 'on-fill' | 'tint-text' | 'row-text' | 'hover-text' | 'menu-hint' | 'design-strip' | 'ansi' | 'safety'
  // a project letter on its tint at every hue (avatarContrast), which no token pair can state
  | 'avatar'
  // Non-text contrast (WCAG 1.4.11), warnings: a tone's fill below 3:1 on bg or panel, which the editor warns about and an
  // unfixed seed is saved with, a hue below 3:1 on a surface or pane, which derivation meets wherever some lightness does, and
  // the switch knob, which derivation always meets and only an override can fail.
  | 'fill' | 'switch-knob';

const WARNING_RULES: ReadonlySet<ContrastRule> = new Set(['fill', 'switch-knob']);

/** What a pair's background is: an opaque token, or a translucent layer (a token at its own alpha, or at `alpha`) over one. */
export type Backdrop = { readonly token: TokenName } | { readonly layer: TokenName; readonly alpha?: number; readonly over: TokenName };

export interface ContrastPair {
  readonly rule: ContrastRule;
  readonly fg: TokenName;
  readonly bg: Backdrop;
  readonly min: number;
}

export interface ContrastIssue {
  readonly rule: ContrastRule | 'format';
  readonly severity: 'error' | 'warning';
  readonly fg: TokenName;
  readonly bg: string;
  readonly ratio: number;
  readonly min: number;
}

const opaque = (token: TokenName): Backdrop => ({ token });
const layered = (layer: TokenName, over: TokenName, alpha?: number): Backdrop => (alpha === undefined ? { layer, over } : { layer, alpha, over });
const each = (rule: ContrastRule, fgs: readonly TokenName[], bgs: readonly Backdrop[], min = AA): ContrastPair[] =>
  fgs.flatMap((fg) => bgs.map((bg) => ({ rule, fg, bg, min })));

const ansiOf = (kind: LookKind): TokenName[] => Array.from({ length: 16 }, (_, i): TokenName => `--d-ansi-${i}`).filter((token) => token !== BACKGROUND_ANSI[kind]);

const PAIRS = new Map<LookKind, readonly ContrastPair[]>();

/** Every contrast requirement of a palette of `kind`, the rules palette-contrast.test.ts holds the built-in looks to. */
export function contrastPairs(kind: LookKind): readonly ContrastPair[] {
  let pairs = PAIRS.get(kind);
  if (!pairs) PAIRS.set(kind, (pairs = Object.freeze([...surfacePairs(kind), ...panePairs(ansiOf(kind))])));
  return pairs;
}

const HUE_MARK_SURFACES: readonly TokenName[] = ['--d-bg', '--d-panel', '--d-card'];

// Every pair but the panes' and headers'.
function surfacePairs(kind: LookKind): ContrastPair[] {
  const ansi = ansiOf(kind);
  return [
    ...each('text', [...TEXT_TOKENS, ...SYNTAX_TOKENS], SURFACES.map(opaque)),
    // The composer's status strip has no surface of its own: it sits on the chat pane's background, and its label color is
    // also the text of the Compass and background-task pills, which paint --d-hover.
    ...each('text', Object.keys(STATUS_TOKENS) as TokenName[], [opaque('--d-bg')]),
    ...each('hover-text', ['--d-status-text'], [opaque('--d-hover')]),
    // The run status row and thinking blocks sit on the chat pane's background too; a thinking block's button paints --d-hover
    // under its label and time.
    ...each('text', [...Object.keys(RUN_TOKENS), ...Object.keys(THINKING_TOKENS)] as TokenName[], [opaque('--d-bg')]),
    ...each('hover-text', ['--d-thinking-label', '--d-thinking-time'], [opaque('--d-hover')]),
    ...TONES.flatMap((tone) => each('on-fill', [onToken(tone)], [opaque(fillToken(tone))])),
    // the trusted window close button's label, pressed
    ...each('on-fill', [onToken('danger')], [opaque(DANGER_PRESS_TOKEN)]),
    ...TONES.flatMap((tone) => each('tint-text', [toneTextToken(tone)], TINTED_SURFACES.map((surface) => layered(fillToken(tone), surface, MAX_TINT)))),
    ...Object.entries(TINTED_ROWS).flatMap(([row, texts]) => each('row-text', texts, TINTED_SURFACES.map((surface) => layered(row as TokenName, surface)))),
    ...each('hover-text', HOVER_TEXT, [opaque('--d-hover')]),
    // A menu row's hint (ContextMenu.vue) is faint-text on the card at rest; it alone tells same-named projects apart.
    ...each('menu-hint', ['--d-faint-text'], [opaque('--d-card')]),
    ...each('design-strip', ROW_TEXT, [layered(fillToken('design'), '--d-bg', DESIGN_STRIP_TINT)]),
    // ToggleSwitch's knob on its off track (WCAG 1.4.11 non-text contrast).
    ...each('switch-knob', ['--d-on-accent'], [opaque(FAINT_FILL_TOKEN)], NON_TEXT),
    ...each('ansi', ansi, ['--d-bg', '--d-panel', '--d-card'].map((token) => opaque(token as TokenName))),
    ...SAFETY_HUES.flatMap((hue) => each('safety', [safetyOnToken(hue)], [opaque(safetyToken(hue))])),
    ...TONES.flatMap((tone) => each('fill', [fillToken(tone)], [opaque('--d-bg'), opaque('--d-panel')], NON_TEXT)),
    // A hue paints a tag's dot and swatch on these surfaces (TagDot.vue, TagPicker.vue) and labels a badge on its tint.
    ...HUES.flatMap((hue) => [
      ...each('on-fill', [onHueToken(hue)], [opaque(hueToken(hue))]),
      ...each('tint-text', [hueTextToken(hue)], TINTED_SURFACES.map((surface) => layered(hueToken(hue), surface, MAX_TINT))),
      ...each('fill', [hueToken(hue)], HUE_MARK_SURFACES.map(opaque), NON_TEXT),
    ]),
  ];
}

// What each pane and header draws on its own color. ANSI shows in an editor tab too, and the title bar's color is the trusted
// host chip's and window controls' backdrop.
function panePairs(ansi: readonly TokenName[]): ContrastPair[] {
  const text: readonly TokenName[] = [...TEXT_TOKENS, '--d-faint-text'];
  const own: Readonly<Partial<Record<TokenName, readonly TokenName[]>>> = {
    '--d-pane-chat': [...Object.keys(STATUS_TOKENS), ...Object.keys(RUN_TOKENS), ...Object.keys(THINKING_TOKENS)] as TokenName[],
    '--d-pane-editor': SYNTAX_TOKENS,
    '--d-pane-titlebar': [toneTextToken('warning')],
  };
  const terminal: ReadonlySet<TokenName> = new Set(['--d-pane-terminal', '--d-pane-editor']);
  return (Object.keys(PANE_SOURCES) as TokenName[]).flatMap((pane) => [
    ...each('text', [...text, ...(own[pane] ?? [])], [opaque(pane)]),
    ...(terminal.has(pane) ? each('ansi', ansi, [opaque(pane)]) : []),
    ...TONES.flatMap((tone) => each('tint-text', [toneTextToken(tone)], [layered(fillToken(tone), pane, MAX_TINT)])),
    ...HUES.flatMap((hue) => [...each('tint-text', [hueTextToken(hue)], [layered(hueToken(hue), pane, MAX_TINT)]), ...each('fill', [hueToken(hue)], [opaque(pane)], NON_TEXT)]),
    ...Object.entries(TINTED_ROWS).flatMap(([row, texts]) => each('row-text', texts, [layered(row as TokenName, pane)])),
    ...(pane === '--d-pane-chat' ? each('design-strip', ROW_TEXT, [layered(fillToken('design'), pane, DESIGN_STRIP_TINT)]) : []),
    // the trusted window controls' minimize and maximize, pressed under the pointer, paint --d-border2 over the title bar
    ...(pane === '--d-pane-titlebar' ? each('hover-text', ['--d-text'], [layered('--d-border2', pane)]) : []),
  ]);
}

// What a pair checks, whatever rule names it.
const pairKey = (pair: ContrastPair): string => `${pair.fg} on ${backdropLabel(pair.bg)} at ${pair.min}`;

/** The tokens a backdrop reads, the layer before what it lies over. */
export const backdropTokens = (bg: Backdrop): readonly TokenName[] => ('token' in bg ? [bg.token] : [bg.layer, bg.over]);

export const backdropLabel = (bg: Backdrop): string =>
  'token' in bg ? bg.token : `${bg.layer}${bg.alpha === undefined ? '' : ` ${Math.round(bg.alpha * 100)}%`} over ${bg.over}`;

/** Reads a token's color; `opaque` asks for an opaque one. Undefined when the token is missing, malformed or translucent where it must not be. */
export type ColorReader = (token: TokenName, opaque: boolean) => Rgba | undefined;

/** The opaque color a backdrop paints, composited as CSS does. */
export function backdropColor(bg: Backdrop, color: ColorReader): Rgba | undefined {
  if ('token' in bg) return color(bg.token, true);
  const [layer, base] = [color(bg.layer, false), color(bg.over, true)];
  if (!layer || !base) return undefined;
  return over(bg.alpha === undefined ? layer : colorMix(layer, bg.alpha, TRANSPARENT), base);
}

// What a project letter's tint lies over: the rail and the title bar's chip, Quick Open and notification rows, at rest and selected.
export const AVATAR_GROUNDS: readonly Backdrop[] = [
  ...(['--d-pane-sidebar', '--d-pane-titlebar', '--d-bg', '--d-card', '--d-hover', '--d-input'] as const).map(opaque),
  layered('--d-accent-soft', '--d-card'),
  layered('--d-accent-soft', '--d-input'),
];

/** A ground under a letter's tint: one opaque color, or every color between two, read as contrastOverRange reads them. */
export type AvatarGround = Rgba | readonly [Rgba, Rgba];

const ratioOfLuminances = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** luminance(over(tint, ground)) without the arrays, for the sweeps' inner loop. */
function tintedLuminance(tint: Rgba, ground: Rgba): number {
  const a = tint[3];
  const b = 1 - a;
  return 0.2126 * toLinear(a * tint[0] + b * ground[0]) + 0.7152 * toLinear(a * tint[1] + b * ground[1]) + 0.0722 * toLinear(a * tint[2] + b * ground[2]);
}

/** The contrast of a letter of luminance `y` on `tint` over `ground`. */
function onTint(y: number, tint: Rgba, ground: AvatarGround): number {
  if (ground.length === 4) return ratioOfLuminances(y, tintedLuminance(tint, ground));
  const [dark, light] = [tintedLuminance(tint, ground[0]), tintedLuminance(tint, ground[1])];
  return (dark < y) !== (light < y) ? 1 : Math.min(ratioOfLuminances(y, dark), ratioOfLuminances(y, light));
}

interface ShownHue { readonly y: number; readonly tint: Rgba }
// Each look's letters and tints by hue, filled as the sweeps read them; a search revisits a look for each set of grounds.
const SHOWN = new Map<string, Array<ShownHue | undefined>>();
const MAX_SHOWN = 512;

function shownHues(look: AvatarLook, kind: LookKind): (hue: number) => ShownHue {
  const key = `${kind} ${look.l} ${look.c}`;
  let hues = SHOWN.get(key);
  if (!hues) {
    if (SHOWN.size >= MAX_SHOWN) SHOWN.clear();
    SHOWN.set(key, (hues = new Array<ShownHue | undefined>(AVATAR_HUES.length)));
  }
  const known = hues;
  return (hue) => {
    let shown = known[hue];
    if (!shown) {
      const { letter, tint } = avatarColors(look, kind, hue);
      known[hue] = shown = { y: luminance(letter), tint };
    }
    return shown;
  };
}

/** Each ground's lowest contrast of a letter on its tint, at every hue, and the hue where it falls. */
export function avatarContrast(look: AvatarLook, kind: LookKind, grounds: readonly AvatarGround[]): Array<{ readonly ratio: number; readonly hue: number }> {
  const at = shownHues(look, kind);
  const worst = grounds.map(() => ({ ratio: Infinity, hue: 0 }));
  for (const hue of AVATAR_HUES) {
    const { y, tint } = at(hue);
    grounds.forEach((ground, i) => {
      const ratio = onTint(y, tint, ground);
      if (ratio < worst[i]!.ratio) worst[i] = { ratio, hue };
    });
  }
  return worst;
}

// The hue that last fell short, tried first: a search's failing candidates then mostly cost one hue.
let hardHue = 0;

/** Whether every hue's letter reaches `min` on its tint over every one of `grounds`. */
export function avatarReads(look: AvatarLook, kind: LookKind, grounds: readonly AvatarGround[], min: number): boolean {
  const at = shownHues(look, kind);
  for (let i = 0; i < AVATAR_HUES.length; i++) {
    const hue = AVATAR_HUES[(hardHue + i) % AVATAR_HUES.length]!;
    const { y, tint } = at(hue);
    for (const ground of grounds) {
      if (onTint(y, tint, ground) >= min) continue;
      hardHue = hue;
      return false;
    }
  }
  return true;
}

/** Every contrast rule a palette fails, plus a `format` error per unreadable token; only the non-text rules are warnings. */
export function checkPalette(palette: ThemePalette, kind: LookKind): ContrastIssue[] {
  const unreadable = new Set<TokenName>();
  const color: ColorReader = (token, opaque) => {
    const value = palette[token];
    const parsed = value === undefined ? undefined : parseHex(value);
    if (parsed && (!opaque || parsed[3] === 1)) return parsed;
    unreadable.add(token);
    return undefined;
  };
  // A pane or header showing its surface's color is checked as that surface, so one failure is reported once, on the surface:
  // a pair a surface already holds is skipped, and each other pair is checked there once for all the panes that share it.
  const all = contrastPairs(kind);
  const ground = (pair: ContrastPair): TokenName => ('token' in pair.bg ? pair.bg.token : pair.bg.over);
  const sourceOf = (token: TokenName): TokenName | undefined => (Object.hasOwn(PANE_SOURCES, token) ? PANE_SOURCES[token as keyof typeof PANE_SOURCES] : undefined);
  const seen = new Set(all.filter((pair) => sourceOf(ground(pair)) === undefined).map(pairKey));
  const pairs = all.flatMap((pair): ContrastPair[] => {
    const pane = ground(pair);
    const source = sourceOf(pane);
    if (source === undefined || palette[pane] === undefined || palette[pane] !== palette[source]?.slice(0, 7)) return [pair];
    const shown: ContrastPair = { ...pair, bg: 'token' in pair.bg ? { token: source } : { ...pair.bg, over: source } };
    if (seen.has(pairKey(shown))) return [];
    seen.add(pairKey(shown));
    return [shown];
  });
  const issues = pairs.flatMap((pair): ContrastIssue[] => {
    const fg = color(pair.fg, true);
    const bg = backdropColor(pair.bg, color);
    if (!fg || !bg) return [];
    const ratio = contrast(fg, bg);
    return ratio >= pair.min ? [] : [{ rule: pair.rule, severity: WARNING_RULES.has(pair.rule) ? 'warning' : 'error', fg: pair.fg, bg: backdropLabel(pair.bg), ratio, min: pair.min }];
  });
  const avatar = avatarIssues(palette, kind, color);
  const format = [...unreadable].map((fg): ContrastIssue => ({ rule: 'format', severity: 'error', fg, bg: 'missing, or not the #rrggbb color it must be', ratio: 0, min: 0 }));
  return [...format, ...avatar, ...issues];
}

const paneSource = (bg: Backdrop): TokenName | undefined => ('token' in bg && Object.hasOwn(PANE_SOURCES, bg.token) ? PANE_SOURCES[bg.token as keyof typeof PANE_SOURCES] : undefined);
// Each ground an avatar issue can name, a pane's surface included, by its label.
const AVATAR_BACKDROPS: ReadonlyMap<string, readonly TokenName[]> = new Map(AVATAR_GROUNDS.flatMap((bg): Backdrop[] => {
  const source = paneSource(bg);
  return source === undefined ? [bg] : [bg, { token: source }];
}).map((bg) => [backdropLabel(bg), backdropTokens(bg)]));

/**
 * A format error per unreadable avatar token, else the avatar rule over each ground at its worst hue, its `bg` the ground's label.
 * A pane showing its surface's color is named as that surface, as checkPalette names a pane's pair, and a ground showing an
 * earlier ground's color is reported once, on the earlier one.
 */
function avatarIssues(palette: ThemePalette, kind: LookKind, color: ColorReader): ContrastIssue[] {
  const malformed = AVATAR_TOKENS.filter((token) => !isValidTokenValue(token, palette[token] ?? ''));
  if (malformed.length > 0) return malformed.map((fg): ContrastIssue => ({ rule: 'format', severity: 'error', fg, bg: 'missing, or not the number from 0 to 1 it must be', ratio: 0, min: 0 }));
  const look = { l: Number(palette['--d-avatar-l']), c: Number(palette['--d-avatar-c']) };
  const byColor = new Map<string, { readonly bg: Backdrop; readonly ground: Rgba }>();
  for (const given of AVATAR_GROUNDS) {
    const ground = backdropColor(given, color);
    const key = ground?.join(' ');
    if (!ground || key === undefined || byColor.has(key)) continue;
    const source = paneSource(given);
    const shown = source !== undefined && 'token' in given && palette[given.token] === palette[source]?.slice(0, 7);
    byColor.set(key, { bg: shown ? { token: source } : given, ground });
  }
  const grounds = [...byColor.values()];
  return avatarContrast(look, kind, grounds.map(({ ground }) => ground)).flatMap(({ ratio }, i): ContrastIssue[] =>
    ratio >= AA ? [] : [{ rule: 'avatar', severity: 'error', fg: '--d-avatar-l', bg: backdropLabel(grounds[i]!.bg), ratio, min: AA }]);
}

const PAIR_BACKDROPS = new Map<LookKind, ReadonlyMap<string, readonly TokenName[]>>();
const issueKey = (rule: ContrastRule | 'format', fg: TokenName, bg: string): string => `${rule}\n${fg}\n${bg}`;

/** The tokens behind the text of a failing pair or project letter, which an override of any of them can cause; none for a format error. */
export function issueBackdrop(issue: ContrastIssue, kind: LookKind): readonly TokenName[] {
  if (issue.rule === 'avatar') return AVATAR_BACKDROPS.get(issue.bg) ?? [];
  let pairs = PAIR_BACKDROPS.get(kind);
  if (!pairs) PAIR_BACKDROPS.set(kind, (pairs = new Map(contrastPairs(kind).map((pair) => [issueKey(pair.rule, pair.fg, backdropLabel(pair.bg)), backdropTokens(pair.bg)]))));
  return pairs.get(issueKey(issue.rule, issue.fg, issue.bg)) ?? [];
}

/** Whether `palette` fails a text rule, which makes trusted UI take the built-in palette instead (trustedPalette). */
export const hasContrastError = (palette: ThemePalette, kind: LookKind): boolean => checkPalette(palette, kind).some((issue) => issue.severity === 'error');

export const describeIssue = (issue: ContrastIssue): string =>
  issue.rule === 'format' ? `${issue.fg}: ${issue.bg}` : `${issue.fg} on ${issue.bg}: ${issue.ratio.toFixed(2)} (needs ${issue.min})`;
