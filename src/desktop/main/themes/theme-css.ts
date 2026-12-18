// The CSS main gives each renderer for the shown look (docs/invariants.md "Desktop themes"). Pure: no electron, no files.
import { BUILTIN_PALETTES } from '../../../shared/themes/builtin';
import { hasContrastError } from '../../../shared/themes/contrast';
import { deriveLook } from '../../../shared/themes/derive';
import { BUILTIN_MONO_STACK, BUILTIN_UI_STACK, fontFaceCss } from '../../../shared/themes/fonts';
import { parseHex, type Rgba } from '../../../shared/themes/color';
import { checkThemeCss, CSS_MAX_LITERAL_COLORS, scopeThemeCss, themeCssFamilies, type CheckedThemeCss, type CssBackground } from '../../../shared/themes/css-sanitizer';
import { adaptLiteralColor, CSS_REGION_PANELS, cssRegionGround, type TextGround } from '../../../shared/themes/wallpaper-text';
import type { CssRegion, Panel } from '../../../shared/themes/schema';
import { paletteCss, panelTokensCss } from '../../../shared/themes/palette-css';
import { styleTokens, TEXT_SIZE_RANGE, textSizeTokens, type ThemeStyle } from '../../../shared/themes/style';
import { APP_ORIGIN } from '../../app-urls';
import type { LookKind, ThemePalette, TokenName } from '../../../shared/themes/tokens';
import type { ShownTheme } from './appearance';

// Derived palettes by theme id, kind and what deriveLook reads of the look, so an edit of those derives again and any other edit
// (a wallpaper's dim) keeps the palette object, which wallpaperText memoizes on.
const derived = new Map<string, ThemePalette>();
const MAX_DERIVED = 64;
const trusted = new WeakMap<ThemePalette, ThemePalette>();

/** Every token of the shown look: the built-in palette as it is, any other look derived from its colors and overrides. */
export function shownPalette(shown: Pick<ShownTheme, 'kind' | 'themeId' | 'look' | 'builtin'>): ThemePalette {
  if (shown.builtin) return BUILTIN_PALETTES[shown.kind];
  const key = `${shown.themeId}\n${shown.kind}\n${JSON.stringify([shown.look.colors, shown.look.tokens])}`;
  const known = derived.get(key);
  if (known) return known;
  const palette = deriveLook(shown.look.colors, shown.kind, shown.look.tokens);
  if (derived.size >= MAX_DERIVED) derived.clear();
  derived.set(key, palette);
  return palette;
}

/**
 * The palette trusted UI takes: the shown one while it passes every text contrast rule, else the built-in palette of its kind.
 * Warnings (fills below 3:1, the switch knob) keep the shown palette.
 */
export function trustedPalette(palette: ThemePalette, kind: LookKind): ThemePalette {
  if (palette === BUILTIN_PALETTES[kind]) return palette;
  const known = trusted.get(palette);
  if (known) return known;
  const result = hasContrastError(palette, kind) ? BUILTIN_PALETTES[kind] : palette;
  trusted.set(palette, result);
  return result;
}

// region: shell and chat pages, where trusted UI carries data-trusted; root: the overlay and the notifier, which are trusted UI whole.
export type TrustedScope = 'region' | 'root';

/** Every token a page paints: the look's palette, the theme's style and the user's text size, which no theme sets. */
export function pagePalette(palette: ThemePalette, style: ThemeStyle | undefined, textSize: number, trusted = false): ThemePalette {
  return { ...palette, ...styleTokens(style, trusted), ...textSizeTokens(textSize) };
}

/**
 * A page's theme CSS: the theme's bundled font faces, then its palette, then the tokens a wallpapered panel adapts on its marker
 * (`panels`, ShownWallpapers.panelTokens); Damocles' own faces come before it (FONT_FACE_CSS).
 */
export function pageCss(shown: Pick<ShownTheme, 'kind' | 'style' | 'assets'>, palette: ThemePalette, textSize: number, panels: Readonly<Partial<Record<Panel, ThemePalette>>> = {}): string {
  const faces = fontFaceCss({ ...(shown.style ? { style: shown.style } : {}), ...(shown.assets ? { assets: shown.assets } : {}) }, APP_ORIGIN);
  const panelCss = panelTokensCss(panels);
  return `${faces ? `${faces}\n` : ''}${paletteCss(pagePalette(palette, shown.style, textSize), shown.kind)}${panelCss ? `\n${panelCss}` : ''}`;
}

/**
 * Trusted UI's CSS: the trusted palette with the theme's style, except its fonts: trusted UI always uses Damocles' own. `extra`
 * sets tokens the trusted palette never derives, the surface alpha trusted cards keep over a wallpaper.
 */
export function trustedCss(palette: ThemePalette, kind: LookKind, scope: TrustedScope, style?: ThemeStyle, textSize: number = TEXT_SIZE_RANGE.default, extra: ThemePalette = {}): string {
  const css = paletteCss({ ...pagePalette(trustedPalette(palette, kind), style, textSize, true), ...extra }, kind, scope === 'root' ? ':root' : '[data-trusted]');
  // safety marks inside content areas keep the content's palette and take only Damocles' fonts, which the protected layer applies
  return scope === 'root' ? css : `${css}\n[data-trusted-mark] { --d-font: ${BUILTIN_UI_STACK}; --d-mono: ${BUILTIN_MONO_STACK}; }`;
}

// The regions whose scope roots each page has; the overlay, the notifier and the editor dock have none.
export type CustomCssPage = 'chat' | 'shell';
const PAGE_REGIONS: Readonly<Record<CustomCssPage, readonly CssRegion[]>> = {
  chat: ['transcript', 'composerStatus', 'chatChrome'],
  // chatChrome: the starred strip above the chat
  shell: ['sidebar', 'editorChrome', 'terminalChrome', 'titlebar', 'chatChrome'],
};

/** What the shown look draws text on over its wallpapers: each measured panel's ground, and its --d-text, which adapted colors move toward. */
export interface TextGrounds {
  readonly grounds: Readonly<Partial<Record<Panel, TextGround>>>;
  readonly toward: Rgba;
  // the page's palette and each wallpapered panel's tokens on its marker (ShownWallpapers.panelTokens), which a var() background reads
  readonly palette: ThemePalette;
  readonly panelTokens: Readonly<Partial<Record<Panel, ThemePalette>>>;
}

type Scoped = Partial<Record<CssRegion, string>>;
// Checked once per theme's CSS and families; a ground change, a dim drag included, only writes the CSS out again.
interface CheckedTheme {
  readonly checked: CheckedThemeCss;
  plain?: Scoped;
  adapted?: { readonly key: string; readonly scoped: Scoped };
}
const checkedByTheme = new Map<string, CheckedTheme>();
const MAX_SCOPED = 16;
// Adapted literal colors per panel ground object, which wallpaperText memoizes per region, so a drag searches only the dragged panel's.
const adaptedByGround = new WeakMap<TextGround, Map<string, Rgba>>();

/**
 * The shown theme's custom CSS as the pages paint it: sanitized here again, whatever core stored, so only scopeThemeCss output
 * reaches a page. Over `text`'s grounds a literal text color adapts per region (D124), in the page only.
 */
export function scopedThemeCss(shown: Pick<ShownTheme, 'css' | 'style'>, text?: TextGrounds): Scoped {
  if (shown.css === undefined) return {};
  const families = themeCssFamilies(shown);
  const key = JSON.stringify([shown.css, families]);
  let theme = checkedByTheme.get(key);
  if (!theme) {
    if (checkedByTheme.size >= MAX_SCOPED) checkedByTheme.clear();
    checkedByTheme.set(key, (theme = { checked: checkThemeCss(shown.css, { families }) }));
  }
  const { literalColors } = theme.checked;
  if (text === undefined || Object.keys(text.grounds).length === 0 || literalColors === 0 || literalColors > CSS_MAX_LITERAL_COLORS) {
    return (theme.plain ??= scopeThemeCss(theme.checked));
  }
  const { grounds, palette, panelTokens } = text;
  const groundsKey = JSON.stringify([text.toward, grounds, palette, panelTokens]);
  if (theme.adapted?.key === groundsKey) return theme.adapted.scoped;
  // one search per ground, color and set of backgrounds: the regions of a panel share its ground, and those with its header range
  // share that one
  const toward = text.toward.join(' ');
  const held = new Map<CssRegion, HeldBackgrounds | undefined>();
  const scoped = scopeThemeCss(theme.checked, (region, color, backgrounds) => {
    const panel = CSS_REGION_PANELS[region];
    const panelGround = grounds[panel];
    const ground = cssRegionGround(region, grounds);
    if (panelGround === undefined || ground === undefined) return color;
    if (!held.has(region)) held.set(region, heldBackgrounds(backgrounds, (token) => panelTokens[panel]?.[token] ?? palette[token]));
    const regionHeld = held.get(region);
    if (regionHeld === undefined) return color;
    let adapted = adaptedByGround.get(panelGround);
    if (!adapted) adaptedByGround.set(panelGround, (adapted = new Map()));
    const colorKey = `${toward} ${ground.header === undefined ? 'pane' : 'header'} ${color.join(' ')} ${regionHeld.key}`;
    let moved = adapted.get(colorKey);
    if (moved === undefined) adapted.set(colorKey, (moved = adaptLiteralColor(color, ground, text.toward, regionHeld.colors)));
    return moved;
  });
  theme.adapted = { key: groundsKey, scoped };
  return scoped;
}

interface HeldBackgrounds {
  readonly colors: readonly Rgba[];
  readonly key: string;
}

/** The colors a region's backgrounds paint, given each token's value; undefined when a token among them does not parse, so nothing adapts. */
function heldBackgrounds(backgrounds: readonly CssBackground[], tokenValue: (token: TokenName) => string | undefined): HeldBackgrounds | undefined {
  const colors: Rgba[] = [];
  for (const background of backgrounds) {
    const color = 'token' in background ? parseHex(tokenValue(background.token) ?? '') : background.color;
    if (color === undefined) return undefined;
    colors.push(color);
  }
  return { colors, key: colors.map((color) => color.join(' ')).join(',') };
}

/** The custom CSS one page gets: its regions' scoped CSS, or undefined when the theme styles none of them. */
export function pageCustomCss(scoped: Partial<Record<CssRegion, string>>, page: CustomCssPage): string | undefined {
  return regionsCss(scoped, PAGE_REGIONS[page]);
}

/** The drawn preview's shell CSS: the shell's regions the chat page lacks, since the preview draws both in one page. */
export function previewShellCss(scoped: Partial<Record<CssRegion, string>>): string | undefined {
  return regionsCss(scoped, PAGE_REGIONS.shell.filter((region) => !PAGE_REGIONS.chat.includes(region)));
}

function regionsCss(scoped: Partial<Record<CssRegion, string>>, regions: readonly CssRegion[]): string | undefined {
  const parts = regions.flatMap((region) => (scoped[region] === undefined ? [] : [scoped[region]]));
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** What the window and every view paint before their page does: the look's --d-bg without any alpha an override gave it. */
export function opaqueBackground(palette: ThemePalette): string {
  return (palette['--d-bg'] ?? '#000000').slice(0, 7);
}
