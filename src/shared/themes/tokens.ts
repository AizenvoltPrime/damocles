// Token names and value formats of a desktop palette. Pure: core, main and the renderers import it.
import type { HeaderPanel, Panel } from './limits.ts';

export type LookKind = 'dark' | 'light';
export const LOOK_KINDS: readonly LookKind[] = ['dark', 'light'];

export type TokenName = `--d-${string}` | `--s-${string}`;
// Every --d-* the renderers read plus the desktop-only --s-* (theme-parity.test.ts).
export type ThemePalette = Readonly<Record<TokenName, string>>;

// The seeds a look names besides its surfaces and text; HOST_TONES (src/shared/host-colors.ts) is the same list.
export const SEED_TONES = ['accent', 'success', 'warning', 'danger', 'info'] as const;
export type SeedTone = (typeof SEED_TONES)[number];
export type Tone = SeedTone | 'design';
export const TONES: readonly Tone[] = [...SEED_TONES, 'design'];

export const toneToken = (tone: Tone): TokenName => `--d-${tone}`;
export const fillToken = (tone: Tone): TokenName => `--d-${tone}-fill`;
export const onToken = (tone: Tone): TokenName => `--d-on-${tone}`;
export const toneTextToken = (tone: Tone): TokenName => `--d-${tone}-text`;

// The named hues tag and host colors paint with. A look may tune each one's lightness, never its hue (deriveHues in derive.ts).
export const HUES = ['blue', 'green', 'amber', 'red', 'indigo', 'purple', 'gray'] as const;
export type Hue = (typeof HUES)[number];
// The hues a host may take: TONE_HUES (src/shared/tone-hues.ts) of each HOST_TONES entry.
export const SAFETY_HUES = ['blue', 'green', 'amber', 'red', 'indigo'] as const;
export type SafetyHue = (typeof SAFETY_HUES)[number];
export const hueToken = (hue: Hue): TokenName => `--d-hue-${hue}`;
export const onHueToken = (hue: Hue): TokenName => `--d-on-hue-${hue}`;
export const hueTextToken = (hue: Hue): TokenName => `--d-hue-${hue}-text`;
export const safetyToken = (hue: SafetyHue): TokenName => `--d-safety-${hue}`;
export const safetyOnToken = (hue: SafetyHue): TokenName => `--d-safety-on-${hue}`;
export const safetyTextToken = (hue: SafetyHue): TokenName => `--d-safety-${hue}-text`;

export const SURFACE_TOKENS = ['--d-bg', '--d-panel', '--d-card', '--d-hover', '--d-border', '--d-border2', '--d-input', '--d-code'] as const;
export const SYNTAX_TOKENS = ['--s-kw', '--s-str', '--s-num', '--s-com', '--s-fn', '--s-type'] as const;
export const ANSI_TOKENS: readonly TokenName[] = Array.from({ length: 16 }, (_, i): TokenName => `--d-ansi-${i}`);
export const FONT_TOKENS = ['--d-font', '--d-mono', '--d-font-size', '--d-mono-size'] as const;
// A theme's style (style.ts): line spacing, corner radius and density multipliers, the chat column's maximum width, and the
// least size of a control, which a density below 1 raises to 1.5rem.
export const STYLE_TOKENS = ['--d-line-scale', '--d-radius-scale', '--d-density', '--d-chat-column', '--d-hit-min'] as const;
export const SHADOW_TOKEN = '--d-shadow';
export const OPACITY_TOKEN = '--d-opacity-disabled';
// A project letter's OKLCH lightness and chroma (avatar.ts), derived per look and never overridable.
export const AVATAR_TOKENS = ['--d-avatar-l', '--d-avatar-c'] as const;
// What each window panel paints its background with: its opaque color, or that color at alpha 00 while the panel shows a
// wallpaper (wallpapers.ts), so a contrast check that ignores alpha still reads the right color.
type PaneToken = `--d-pane-${Panel}`;
type HeaderToken = '--d-pane-chat-header' | '--d-pane-editor-header' | '--d-pane-terminal-header';
export const PANE_TOKENS: Readonly<Record<Panel, PaneToken>> = {
  sidebar: '--d-pane-sidebar',
  chat: '--d-pane-chat',
  editor: '--d-pane-editor',
  terminal: '--d-pane-terminal',
  titlebar: '--d-pane-titlebar',
};
// The surface each panel's pane token takes its color from until a look overrides it: the sidebar and title bar are panel,
// the rest background.
const PANE_SURFACES: Readonly<Record<Panel, '--d-panel' | '--d-bg'>> = {
  sidebar: '--d-panel',
  chat: '--d-bg',
  editor: '--d-bg',
  terminal: '--d-bg',
  titlebar: '--d-panel',
};
// What a pane's header and toolbars paint: --d-panel unless a look sets it. While their panel shows a wallpaper it takes the
// alpha of its header dim's layer, 00 without one (wallpapers.ts).
export const HEADER_TOKENS: Readonly<Record<HeaderPanel, HeaderToken>> = {
  chat: '--d-pane-chat-header',
  editor: '--d-pane-editor-header',
  terminal: '--d-pane-terminal-header',
};
// Each pane and header token's surface, which it shows opaque until a look overrides it (derive.ts).
export const PANE_SOURCES: Readonly<Record<PaneToken | HeaderToken, '--d-panel' | '--d-bg'>> = {
  ...(Object.fromEntries((Object.keys(PANE_TOKENS) as Panel[]).map((panel) => [PANE_TOKENS[panel], PANE_SURFACES[panel]])) as Record<PaneToken, '--d-panel' | '--d-bg'>),
  ...(Object.fromEntries(Object.values(HEADER_TOKENS).map((token) => [token, '--d-panel'])) as Record<HeaderToken, '--d-panel'>),
};
// The background alpha of bubbles, the composer, code blocks and cards over a wallpaper, 0.6 to 1; never an `opacity`.
export const SURFACE_ALPHA_TOKEN = '--d-surface-alpha';
// The background alpha of tinted status strips over a wallpaper: the surface alpha, raised until their text reads (stripAlpha).
export const STRIP_ALPHA_TOKEN = '--d-strip-alpha';
// The tints and the scrim, which a palette paints translucent.
const TINT_TOKENS: readonly TokenName[] = ['--d-accent-soft', '--d-add', '--d-del', '--d-scrim'];
// Color tokens that can be translucent: the tints and the scrim, a pane at alpha 00 under a wallpaper, and a header at its
// header dim's layer there.
export const TRANSLUCENT_TOKENS: ReadonlySet<string> = new Set([...TINT_TOKENS, ...Object.values(PANE_TOKENS), ...Object.values(HEADER_TOKENS)]);
// The text of the status strip above the composer (ComposerStatusStrip.vue). In this map and the two below, each token follows
// the token it names until overridden.
type StatusToken = '--d-status-text' | '--d-status-value' | '--d-status-cache';
export const STATUS_TOKENS: Readonly<Record<StatusToken, TokenName>> = {
  '--d-status-text': '--d-muted',
  '--d-status-value': '--d-text',
  '--d-status-cache': '--d-info',
};
// The text of the run status row above the status strip (StatusBar.vue) while the run works.
type RunToken = '--d-run-label' | '--d-run-hint' | '--d-run-time';
export const RUN_TOKENS: Readonly<Record<RunToken, TokenName>> = {
  '--d-run-label': '--d-muted',
  '--d-run-hint': '--d-faint',
  '--d-run-time': '--d-faint',
};
// The text of a thinking block in the transcript (ThinkingIndicator.vue).
type ThinkingToken = '--d-thinking-label' | '--d-thinking-time' | '--d-thinking-text';
export const THINKING_TOKENS: Readonly<Record<ThinkingToken, TokenName>> = {
  '--d-thinking-label': '--d-muted',
  '--d-thinking-time': '--d-faint',
  '--d-thinking-text': '--d-muted',
};
// Terminal green follows success, which tokens.css reads from terminal.ansiGreen, so the VS Code import stays its inverse.
type AnsiFollowingToken = '--d-ansi-2';
export const ANSI_SOURCES: Readonly<Record<AnsiFollowingToken, TokenName>> = { '--d-ansi-2': '--d-success' };
export type FollowingToken = StatusToken | RunToken | ThinkingToken | PaneToken | HeaderToken | AnsiFollowingToken;
// Every token that shows the token it names until a look overrides it; tokens.css aliases each the same way.
export const FOLLOWING_TOKENS: Readonly<Record<FollowingToken, TokenName>> = { ...STATUS_TOKENS, ...RUN_TOKENS, ...THINKING_TOKENS, ...PANE_SOURCES, ...ANSI_SOURCES };

// The tokens a look's Advanced table may override: every color plus the shadow; never fonts, sizes, safety tokens, a hue's text
// or label, --d-danger-press or --d-faint-fill. A hue token is a seed the derivation tunes, never a value it keeps as given (deriveHues).
export const OVERRIDABLE_TOKENS: readonly TokenName[] = [
  ...SURFACE_TOKENS,
  '--d-text', '--d-muted', '--d-faint', '--d-faint-text',
  ...TONES.flatMap((tone) => [toneToken(tone), fillToken(tone), onToken(tone), toneTextToken(tone)]),
  // --d-ansi-2 is listed once, in ANSI_TOKENS' place
  ...(Object.keys(FOLLOWING_TOKENS) as FollowingToken[]).filter((token) => !Object.hasOwn(ANSI_SOURCES, token)),
  ...TINT_TOKENS, SHADOW_TOKEN,
  ...SYNTAX_TOKENS,
  ...ANSI_TOKENS,
  ...HUES.map(hueToken),
];

// Each hue's label on its solid fill and its text on its tint, derived from the hue alone.
export const HUE_DERIVED_TOKENS: readonly TokenName[] = HUES.flatMap((hue) => [onHueToken(hue), hueTextToken(hue)]);

export const SAFETY_TOKENS: readonly TokenName[] = SAFETY_HUES.flatMap((hue) => [safetyToken(hue), safetyOnToken(hue), safetyTextToken(hue)]);

// The pressed window close button's opaque fill, derived from the final palette so --d-on-danger reads at AA on it; never overridable.
export const DANGER_PRESS_TOKEN = '--d-danger-press';
// --d-faint as a fill (toggle tracks, status dots): always the final --d-faint, never overridable, and never adapted over a
// wallpaper as faint text is (D124).
export const FAINT_FILL_TOKEN = '--d-faint-fill';

// Every token a palette carries, in no particular order.
export const PALETTE_TOKENS: readonly TokenName[] = [
  ...FONT_TOKENS, ...STYLE_TOKENS, OPACITY_TOKEN, ...OVERRIDABLE_TOKENS, ...HUE_DERIVED_TOKENS, ...SAFETY_TOKENS, DANGER_PRESS_TOKEN, FAINT_FILL_TOKEN, SURFACE_ALPHA_TOKEN, STRIP_ALPHA_TOKEN,
  ...AVATAR_TOKENS,
];

const COLOR_TOKENS: ReadonlySet<string> = new Set([...OVERRIDABLE_TOKENS.filter((token) => token !== SHADOW_TOKEN), ...HUE_DERIVED_TOKENS, ...SAFETY_TOKENS, DANGER_PRESS_TOKEN, FAINT_FILL_TOKEN]);
/** Whether a palette token's value is a color: never a font, a size, a style multiplier, the shadow or an alpha. */
export const isColorToken = (name: string): boolean => COLOR_TOKENS.has(name);

const TOKEN_NAME = /^--[ds]-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COLOR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;
const LENGTH = '(?:0|-?\\d{1,3}(?:\\.\\d{1,3})?px)';
const SHADOW = new RegExp(`^${LENGTH} ${LENGTH} ${LENGTH}(?: ${LENGTH})? #[0-9a-f]{6}(?:[0-9a-f]{2})?$`);
const OPACITY = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;
const FONT_SIZE = /^(?:[89]|[12]\d|3[0-2])(?:\.\d{1,2})?px$/;
// A font stack: quoted family names (an apostrophe escaped) and bare one-word names or generic keywords, comma separated.
const FONT_STACK = /^(?:'(?:[\p{L}\p{N} ._&-]|\\'){1,80}'|[A-Za-z][A-Za-z0-9-]{0,31})(?:, (?:'(?:[\p{L}\p{N} ._&-]|\\'){1,80}'|[A-Za-z][A-Za-z0-9-]{0,31})){0,9}$/u;
const SCALE = /^\d(?:\.\d{1,3})?$/;
const CHAT_COLUMN = /^(?:[3-8]\d(?:\.\d{1,3})?rem|100%)$/;

export const isTokenName = (name: string): name is TokenName => TOKEN_NAME.test(name);

/** The strict format of each token's value: lowercase hex for colors; these values reach CSS text. */
export function isValidTokenValue(name: TokenName, value: string): boolean {
  if (name === '--d-font' || name === '--d-mono') return FONT_STACK.test(value);
  if (name === '--d-font-size' || name === '--d-mono-size') return FONT_SIZE.test(value);
  if (name === '--d-chat-column') return CHAT_COLUMN.test(value);
  if (name === '--d-hit-min') return value === 'auto' || value === '1.5rem';
  if ((STYLE_TOKENS as readonly string[]).includes(name)) return SCALE.test(value);
  if (name === SHADOW_TOKEN) return SHADOW.test(value);
  if (name === OPACITY_TOKEN || name === SURFACE_ALPHA_TOKEN || name === STRIP_ALPHA_TOKEN || (AVATAR_TOKENS as readonly string[]).includes(name)) return OPACITY.test(value);
  return COLOR.test(value);
}
