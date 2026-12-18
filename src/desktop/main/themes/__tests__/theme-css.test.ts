import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DESKTOP_FONT_FILES } from '../../desktop-fonts';
import { BUILTIN_PALETTES } from '../../../../shared/themes/builtin';
import { BUILTIN_FONT_FAMILIES, BUILTIN_MONO_STACK, BUILTIN_UI_STACK, fontFaceCss, fontStack } from '../../../../shared/themes/fonts';
import { CSS_REGIONS, themeErrorEnglish, validateTheme, type Panel, type ThemeFile } from '../../../../shared/themes/schema';
import { systemTheme } from '../../../../shared/themes/system-theme';
import { isValidTokenValue, LOOK_KINDS, type ThemePalette } from '../../../../shared/themes/tokens';
import { wallpaperTokens } from '../../../../shared/themes/wallpapers';
import { CSS_MAX_LITERAL_COLORS } from '../../../../shared/themes/css-sanitizer';
import { formatHex, parseHex, type Rgba } from '../../../../shared/themes/color';
import { AA, contrast } from '../../../../shared/themes/contrast';
import { png } from '../../../../shared/themes/testing/image-fixtures';
import { adaptLiteralColor, cssRegionGround, type TextGround } from '../../../../shared/themes/wallpaper-text';
import { pageCss, pagePalette, shownPalette, trustedCss, trustedPalette, type TextGrounds } from '../theme-css';

// both run as they are; the tests count the calls
vi.mock('../../../../shared/themes/css-sanitizer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/themes/css-sanitizer')>();
  return { ...actual, checkThemeCss: vi.fn(actual.checkThemeCss), scopeThemeCss: vi.fn(actual.scopeThemeCss) };
});
vi.mock('../../../../shared/themes/wallpaper-text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/themes/wallpaper-text')>();
  return { ...actual, adaptLiteralColor: vi.fn(actual.adaptLiteralColor) };
});

const ID = '3f1c2a4e-9b7d-4c1e-8a2f-5d6e7f809a1b';
const SHA = '0123456789abcdef'.repeat(4);
const COLORS = { background: '#f6f1e7', panel: '#ede5d6', text: '#2a241c', accent: '#a34a1b', success: '#3d7536', warning: '#99600a', danger: '#b23a2e', info: '#3b5c93' };
const FONT_ASSET = { kind: 'font', mime: 'font/woff2', bytes: 1000, family: 'Fixture', license: { spdx: 'OFL-1.1' } } as const;

function theme(style: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: 1, id: ID, name: 'Type', looks: { light: { colors: COLORS } }, style, ...extra };
}

const errorsOf = (json: unknown): readonly string[] => {
  const result = validateTheme(json, { folder: ID });
  return result.ok ? [] : result.errors.map(themeErrorEnglish);
};

describe('theme fonts in CSS', () => {
  it('quotes an installed family, escapes its apostrophe and keeps Damocles\' stack behind it', () => {
    const stack = fontStack({ installed: "Bob's & Co. Sans" }, 'ui');
    expect(stack).toBe(`'Bob\\'s & Co. Sans', ${BUILTIN_UI_STACK}`);
    expect(isValidTokenValue('--d-font', stack)).toBe(true);
    expect(fontStack(undefined, 'mono')).toBe(BUILTIN_MONO_STACK);
  });

  it('renames a bundled family dt-<sha8>-<name>, so it never shadows a built-in family', () => {
    const shadowing = { asset: SHA, family: 'Geist Variable' };
    expect(fontStack(shadowing, 'ui')).toBe(`'dt-01234567-Geist Variable', ${BUILTIN_UI_STACK}`);
    const css = fontFaceCss({ style: { fonts: { ui: shadowing } }, assets: { [SHA]: { ...FONT_ASSET, family: 'Geist Variable' } } }, 'app://damocles');
    expect(css).toBe(`@font-face { font-family: 'dt-01234567-Geist Variable'; font-style: normal; font-display: swap; src: url(app://damocles/theme-blob/${SHA}) format('woff2'); }`);
    for (const family of BUILTIN_FONT_FAMILIES) expect(css).not.toContain(`font-family: '${family}'`);
  });

  it('declares each bundled font once, and none whose asset is missing or not a font type', () => {
    const fonts = { ui: { asset: SHA, family: 'Fixture' }, mono: { asset: SHA, family: 'Fixture' } };
    expect(fontFaceCss({ style: { fonts }, assets: { [SHA]: FONT_ASSET } }, 'app://damocles').match(/@font-face/g)).toHaveLength(1);
    expect(fontFaceCss({ style: { fonts } }, 'app://damocles')).toBe('');
    expect(fontFaceCss({ style: { fonts }, assets: { [SHA]: { ...FONT_ASSET, mime: 'image/svg+xml' } } }, 'app://damocles')).toBe('');
  });

  it('refuses a theme naming a built-in family or a renamed family as an installed font', () => {
    for (const name of ['Geist Variable', 'geist mono variable', ' Inter Variable', 'dt-01234567-Fixture', 'DT-x']) {
      expect(errorsOf(theme({ fonts: { ui: { installed: name } } })).join('\n')).toMatch(/keeps for its own fonts|is not a font name/);
    }
    expect(errorsOf(theme({ fonts: { ui: { installed: 'Georgia' } } }))).toEqual([]);
  });

  it('refuses font names that could break out of a CSS string', () => {
    for (const name of ["x'; } body { display: none", 'a</style>', 'a\\27', 'a;b', 'a"b', 'a\nb']) {
      expect(errorsOf(theme({ fonts: { mono: { installed: name } } })).length).toBeGreaterThan(0);
    }
  });

  it('refuses a theme with any size field, which only the user sets', () => {
    expect(errorsOf(theme({ fontSize: 14 })).length).toBeGreaterThan(0);
    expect(errorsOf(theme({ fonts: { textSize: 2 } })).length).toBeGreaterThan(0);
    expect(errorsOf(theme({}, { size: 3 })).length).toBeGreaterThan(0);
  });

  it('caps a theme at 8 bundled fonts of at most 10 MB each', () => {
    const assets = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i).repeat(64).slice(0, 64), FONT_ASSET]));
    expect(errorsOf(theme({}, { assets })).join('\n')).toMatch(/9 fonts, more than 8/);
    expect(errorsOf(theme({}, { assets: { [SHA]: { ...FONT_ASSET, bytes: 10 * 1024 * 1024 + 1 } } })).join('\n')).toMatch(/larger than 10 MB/);
  });
});

describe('a page\'s theme CSS', () => {
  const look = BUILTIN_PALETTES.light;
  const style = { fonts: { ui: { asset: SHA, family: 'Fixture' } }, lineHeight: 1.2, radius: 0, density: 0.85, chatColumn: 'full' } as const satisfies ThemeFile['style'];

  it('carries the theme\'s style, the bundled font faces and the user\'s text size', () => {
    const css = pageCss({ kind: 'light', style, assets: { [SHA]: FONT_ASSET } }, look, 20);
    expect(css.startsWith("@font-face { font-family: 'dt-01234567-Fixture'")).toBe(true);
    for (const declaration of [
      `--d-font: 'dt-01234567-Fixture', ${BUILTIN_UI_STACK};`, '--d-line-scale: 1.2;', '--d-radius-scale: 0;', '--d-density: 0.85;',
      '--d-chat-column: 100%;', '--d-hit-min: 1.5rem;', '--d-font-size: 20px;', '--d-mono-size: 20px;',
    ]) expect(css).toContain(declaration);
  });

  it('keeps Damocles\' values with no style, and a chat column in rem', () => {
    const palette = pagePalette(look, undefined, 13);
    expect(palette).toMatchObject({ '--d-line-scale': '1', '--d-radius-scale': '1', '--d-density': '1', '--d-chat-column': '50rem', '--d-hit-min': 'auto', '--d-font-size': '13px' });
    expect(pagePalette(look, { chatColumn: 40, density: 1.15 }, 13)).toMatchObject({ '--d-chat-column': '40rem', '--d-hit-min': 'auto' });
  });

  it('gives trusted UI the theme\'s corners, density and line spacing but always Damocles\' fonts', () => {
    const css = trustedCss(look, 'light', 'root', style, 16);
    expect(css).toContain(`--d-font: ${BUILTIN_UI_STACK};`);
    expect(css).toContain(`--d-mono: ${BUILTIN_MONO_STACK};`);
    expect(css).not.toContain('dt-');
    for (const declaration of ['--d-radius-scale: 0;', '--d-density: 0.85;', '--d-line-scale: 1.2;', '--d-font-size: 16px;']) expect(css).toContain(declaration);
    expect(css.startsWith(':root {')).toBe(true);
  });

  it('gives trusted UI an opaque palette\'s --d-pane-titlebar, and the built-in palette\'s for a palette with a see-through pane token', () => {
    const pane = look['--d-bg']!.slice(0, 7);
    const own = { ...look, '--d-pane-titlebar': pane };
    expect(trustedCss(own, 'light', 'region')).toContain(`--d-pane-titlebar: ${pane};`);
    const seeThrough = { ...own, ...wallpaperTokens(own, [{ panel: 'titlebar', dim: 0 }], 1, 1) };
    expect(pageCss({ kind: 'light' }, seeThrough, 13)).toContain(`--d-pane-titlebar: ${pane}00;`);
    // a palette carrying a see-through pane fails checkPalette, so trusted UI takes the built-in one
    expect(trustedCss(seeThrough, 'light', 'region')).toContain(`--d-pane-titlebar: ${BUILTIN_PALETTES.light['--d-pane-titlebar']};`);
  });

  it('appends each wallpapered panel\'s adapted text after :root, in panel order, and nothing without any', () => {
    const plain = pageCss({ kind: 'light' }, look, 13);
    expect(pageCss({ kind: 'light' }, look, 13, {})).toBe(plain);
    const css = pageCss({ kind: 'light' }, look, 13, { chat: { '--d-faint': '#4a5560', '--s-com': '#3b4650' }, sidebar: { '--d-faint': '#505a66' } });
    expect(css.startsWith(plain)).toBe(true);
    expect(css.slice(plain.length)).toBe('\n[data-wallpaper-panel="sidebar"] { --d-faint: #505a66; }\n[data-wallpaper-panel="chat"] { --d-faint: #4a5560; --s-com: #3b4650; }');
  });

  it('refuses a panel token outside its strict format, since it reaches CSS text', () => {
    expect(() => pageCss({ kind: 'light' }, look, 13, { chat: { '--d-faint': 'red; } :root { --d-bg: #000' } })).toThrow('--d-faint');
    expect(() => pageCss({ kind: 'light' }, look, 13, { chat: { '--d-faint;x': '#000000' } as never })).toThrow();
  });

  it('names the built-in families the desktop fonts declare', () => {
    expect([...BUILTIN_FONT_FAMILIES].sort()).toEqual([...new Set(DESKTOP_FONT_FILES.map((font) => font.family))].sort());
  });
});

describe('the System colors palette', () => {
  const shown = (accent: string, kind: 'dark' | 'light') => ({ kind, themeId: 'damocles-system', look: systemTheme({ accent }).looks[kind]!, builtin: false });

  // the theme id stays the same across every OS change, so only the look tells two palettes apart
  it('is derived again when the OS accent changes', () => {
    const blue = shownPalette(shown('#0078d4', 'dark'));
    const red = shownPalette(shown('#e81123', 'dark'));
    expect(red).not.toBe(blue);
    expect(red['--d-accent-fill']).not.toBe(blue['--d-accent-fill']);
    expect(shownPalette(shown('#0078d4', 'dark'))).toBe(blue);
    expect(blue).not.toBe(BUILTIN_PALETTES.dark);
  });

  // wallpaperText memoizes per palette object, so a dim drag must not derive a new one
  it('is the same palette object while only the look\'s wallpapers change', () => {
    const plain = shown('#0078d4', 'dark');
    const walled = { ...plain, look: { ...plain.look, wallpapers: [{ panels: { chat: { asset: SHA, fit: 'fill' as const, dim: 0.3, blur: 0 } } }] } };
    expect(shownPalette(walled)).toBe(shownPalette(plain));
    expect(shownPalette({ ...walled, look: { ...walled.look, tokens: { '--d-faint': '#808080' } } })).not.toBe(shownPalette(plain));
  });

  it.each(['#ffe100', '#fdfdfd', '#020202', '#0078d4'])('is the trusted palette too for the accent %s, so trusted UI never falls back', (accent) => {
    for (const kind of LOOK_KINDS) {
      const palette = shownPalette(shown(accent, kind));
      expect(trustedPalette(palette, kind), kind).toBe(palette);
      expect(trustedCss(palette, kind, 'root')).toContain(`--d-accent-fill: ${palette['--d-accent-fill']};`);
    }
  });
});

describe('the custom CSS main paints', () => {
  const WRAP = '@layer damocles-user { @scope ([data-theme-scope~="transcript"]) to ([data-trusted], [data-trusted-mark], [data-theme-stop], .monaco-editor, .xterm) { ';
  // a fresh theme-css per test, so no check or search another test cached answers this one; the mocked modules stay, with their
  // calls cleared
  let main: typeof import('../theme-css');
  let sanitizer: typeof import('../../../../shared/themes/css-sanitizer');
  let text: typeof import('../../../../shared/themes/wallpaper-text');
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    main = await import('../theme-css');
    sanitizer = await import('../../../../shared/themes/css-sanitizer');
    text = await import('../../../../shared/themes/wallpaper-text');
  });

  const rgba = (hex: string): Rgba => parseHex(hex)!;
  const DARK = BUILTIN_PALETTES.dark;
  const TOWARD = rgba(DARK['--d-text']!);
  const CHAT: TextGround = { between: [rgba('#202020'), rgba('#303030')], target: AA, header: { between: [rgba('#606060'), rgba('#686868')], target: 3 } };
  const DIMMER: TextGround = { between: [rgba('#101010'), rgba('#181818')], target: AA };
  const over = (grounds: Partial<Record<Panel, TextGround>>, palette: ThemePalette = DARK, panelTokens: Partial<Record<Panel, ThemePalette>> = {}): TextGrounds => ({
    grounds, toward: TOWARD, palette, panelTokens,
  });
  const adapted = (hex: string, ground: TextGround, held: readonly string[] = []): string => formatHex(adaptLiteralColor(rgba(hex), ground, TOWARD, held.map(rgba)));

  it('sanitizes again whatever core stored: only the regenerated allowlisted rules reach a page', () => {
    const scoped = main.scopedThemeCss({ css: { transcript: '[data-trusted], p { display: none; color: red } :root { color: blue } @import url(https://evil.example/x.css);', sidebar: 'body { color: red }' } });
    expect(scoped).toEqual({ transcript: `${WRAP}:where(:scope) p{color:red} } }` });
    expect(main.pageCustomCss(scoped, 'chat')).toBe(scoped.transcript);
    expect(main.pageCustomCss(scoped, 'shell')).toBeUndefined();
  });

  it('sanitizes for the families the shown theme declares, not the ones a cached result was made for', () => {
    const css = { transcript: "p { font-family: 'Fixture Sans' }" };
    const declared = main.scopedThemeCss({ css, style: { fonts: { ui: { installed: 'Fixture Sans' } } } });
    expect(declared.transcript).toBe(`${WRAP}:where(:scope) p{font-family:"Fixture Sans"} } }`);
    expect(main.scopedThemeCss({ css }).transcript).toBe(`${WRAP}:where(:scope) p{} } }`);
    expect(main.scopedThemeCss({ css, style: { fonts: { ui: { installed: 'Fixture Sans' } } } })).toBe(declared);
  });

  it('gives the chat page the transcript, composerStatus and chatChrome regions and the shell the other four with chatChrome, which the drawn preview\'s shell leaves to its chat', () => {
    const scoped = main.scopedThemeCss({ css: Object.fromEntries(CSS_REGIONS.map((region) => [region, 'p { color: red }'])) });
    const regionsIn = (css: string | undefined): string[] => [...(css ?? '').matchAll(/data-theme-scope~="(\w+)"/g)].map((match) => match[1]!);
    expect(regionsIn(main.pageCustomCss(scoped, 'chat'))).toEqual(['transcript', 'composerStatus', 'chatChrome']);
    // the sidebar paints its paint-only roots apart; the starred strip above the chat is the shell's chatChrome root
    expect(regionsIn(main.pageCustomCss(scoped, 'shell'))).toEqual(['sidebar', 'sidebar', 'editorChrome', 'terminalChrome', 'titlebar', 'chatChrome']);
    expect(regionsIn(main.previewShellCss(scoped))).toEqual(['sidebar', 'sidebar', 'editorChrome', 'terminalChrome', 'titlebar']);
    expect(main.previewShellCss(main.scopedThemeCss({ css: { chatChrome: 'p { color: red }' } }))).toBeUndefined();
  });

  it('adapts a literal color only in the regions of wallpapered panels, with the header\'s range only in a region on the header', () => {
    const css = { transcript: '.markdown h2 { color: #5a6a7a }', chatChrome: 'h2 { color: #5a6a7a }', sidebar: 'h2 { color: #5a6a7a }', editorChrome: 'h2 { color: #5a6a7a }' };
    const plain = main.scopedThemeCss({ css });
    const grounds = { chat: CHAT };
    const body = adapted('#5a6a7a', cssRegionGround('transcript', grounds)!);
    const chrome = adapted('#5a6a7a', cssRegionGround('chatChrome', grounds)!);
    expect(body).not.toBe(chrome);
    expect(main.scopedThemeCss({ css }, over(grounds))).toEqual({
      ...plain,
      transcript: plain.transcript!.replace('#5a6a7a', body),
      chatChrome: plain.chatChrome!.replace('#5a6a7a', chrome),
    });
    expect(main.scopedThemeCss({ css }, over({}))).toEqual(plain);
  });

  it('keeps a color readable on a background its region paints, in a dark look over a dark wallpaper', () => {
    const css = { transcript: '.card { background: #fff } .card h2 { color: #333 }' };
    const shown = main.scopedThemeCss({ css }, over({ chat: DIMMER })).transcript!;
    const hex = /h2\{color:(#[0-9a-f]{6})\}/.exec(shown)![1]!;
    expect(hex).toBe(adapted('#333333', DIMMER, ['#ffffff']));
    expect(contrast(rgba(hex), rgba('#ffffff'))).toBeGreaterThanOrEqual(AA);
    // without the card it moves until it reads over the wallpaper, and no longer on white
    expect(contrast(rgba(adapted('#333333', DIMMER)), rgba('#ffffff'))).toBeLessThan(AA);
  });

  it('keeps a color readable on an inset shadow its region paints, which an outer shadow does not hold', () => {
    const shown = main.scopedThemeCss({ css: { transcript: '.card { box-shadow: inset 0 0 0 24px #fff, 0 0 8px #000 } .card h2 { color: #333 }' } }, over({ chat: DIMMER })).transcript!;
    const hex = /h2\{color:(#[0-9a-f]{6})\}/.exec(shown)![1]!;
    expect(hex).toBe(adapted('#333333', DIMMER, ['#ffffff']));
    expect(contrast(rgba(hex), rgba('#ffffff'))).toBeGreaterThanOrEqual(AA);
  });

  it('keeps the color of a rule whose own background paints, and adapts one whose background paints nothing', () => {
    const css = { transcript: 'h5 { background-image: linear-gradient(#fff, #fff); color: #333 } p { background: none; color: #5a6a7a } q { background-color: transparent; color: #5a6a7a }' };
    const shown = main.scopedThemeCss({ css }, over({ chat: DIMMER })).transcript!;
    expect(shown).toContain('h5{background-image:linear-gradient(#fff,#fff);color:#333}');
    // the gradient's stops are a background of the region the other colors keep
    const moved = adapted('#5a6a7a', DIMMER, ['#ffffff']);
    expect(moved).not.toBe('#5a6a7a');
    expect(shown).toContain(`p{background:none;color:${moved}}`);
    expect(shown).toContain(`q{background-color:transparent;color:${moved}}`);
  });

  it.each([['a data: image', `url(data:image/png;base64,${Buffer.from(png(1, 1)).toString('base64')})`], ['currentColor', 'currentColor']])(
    'adapts no color of a region with a background of %s, and writes its plain CSS once whatever the grounds',
    (_name, background) => {
      const css = { transcript: `.card { background: ${background} } p { color: #5a6a7a }` };
      const plain = main.scopedThemeCss({ css });
      expect(main.scopedThemeCss({ css }, over({ chat: CHAT }))).toBe(plain);
      expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }))).toBe(plain);
      expect(sanitizer.scopeThemeCss).toHaveBeenCalledTimes(1);
      expect(text.adaptLiteralColor).not.toHaveBeenCalled();
    },
  );

  it('writes the plain CSS once for a theme with no literal color or past the limit, whatever the grounds', () => {
    const hex = (i: number): string => `#${i.toString(16).padStart(6, '0')}`;
    const pastLimit = Array.from({ length: CSS_MAX_LITERAL_COLORS + 1 }, (_, i) => `p${i} { color: ${hex(i)} }`).join(' ');
    for (const css of [{ transcript: 'p { color: var(--d-text) }' }, { transcript: pastLimit }]) {
      vi.mocked(sanitizer.scopeThemeCss).mockClear();
      const plain = main.scopedThemeCss({ css });
      expect(main.scopedThemeCss({ css }, over({ chat: CHAT }))).toBe(plain);
      expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }))).toBe(plain);
      expect(sanitizer.scopeThemeCss).toHaveBeenCalledTimes(1);
    }
  });

  it('reads a token background from the page palette, a wallpapered panel\'s own tokens first, and adapts nothing for one that does not parse', () => {
    const css = { transcript: '.card { background: var(--d-card) } p { color: #333 }' };
    const white = { ...DARK, '--d-card': '#ffffff' };
    expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }, white)).transcript).toContain(`p{color:${adapted('#333333', DIMMER, ['#ffffff'])}}`);
    expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }, DARK, { chat: { '--d-card': '#ffffff' } })).transcript).toContain(`p{color:${adapted('#333333', DIMMER, ['#ffffff'])}}`);
    // a pane token a wallpaper makes see-through paints nothing
    expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }, { ...DARK, '--d-card': '#0d111700' })).transcript).toContain(`p{color:${adapted('#333333', DIMMER)}}`);
    const { '--d-card': _card, ...without } = DARK;
    expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }, without)).transcript).toBe(main.scopedThemeCss({ css }).transcript);
  });

  it('holds a translucent background over the ends of each range its region reads', () => {
    const css = { transcript: '.card { background: #ffffff99 } p { color: #222 }', chatChrome: '.card { background: #ffffff99 } p { color: #222 }' };
    const scoped = main.scopedThemeCss({ css }, over({ chat: CHAT }));
    for (const region of ['transcript', 'chatChrome'] as const) {
      expect(scoped[region], region).toContain(`p{color:${adapted('#222222', cssRegionGround(region, { chat: CHAT })!, ['#ffffff99'])}}`);
    }
  });

  it('searches again over the same grounds when the color of a token background changes', () => {
    const css = { transcript: '.card { background: var(--d-card) } p { color: #333 }' };
    const grounds = { chat: DIMMER };
    const first = main.scopedThemeCss({ css }, over(grounds, { ...DARK, '--d-card': '#ffffff' }));
    const second = main.scopedThemeCss({ css }, over(grounds, { ...DARK, '--d-card': '#000000' }));
    expect(second.transcript).toContain(`p{color:${adapted('#333333', DIMMER, ['#000000'])}}`);
    expect(second.transcript).not.toBe(first.transcript);
  });

  it('searches once per ground and color: the regions of a panel share it, and those on its header share their own', () => {
    const css = { transcript: 'p { color: #5a6a7a }', composerStatus: 'p { color: #5a6a7a }', chatChrome: 'p { color: #5a6a7a }' };
    const { header: _header, ...pane } = CHAT;
    main.scopedThemeCss({ css }, over({ chat: CHAT }));
    expect(vi.mocked(text.adaptLiteralColor).mock.calls.map(([, ground]) => ground.header === undefined)).toEqual([true, false]);
    vi.mocked(text.adaptLiteralColor).mockClear();
    main.scopedThemeCss({ css }, over({ chat: pane }));
    expect(text.adaptLiteralColor).toHaveBeenCalledTimes(1);
  });

  it('searches again only the colors of a panel whose ground changed, as a dim drag on another panel leaves the chat\'s', () => {
    const css = { transcript: 'p { color: #5a6a7a }', sidebar: 'p { color: #5a6a7a }' };
    const sidebar = (y: string): TextGround => ({ between: [rgba(y), rgba(y)], target: AA });
    main.scopedThemeCss({ css }, over({ chat: CHAT, sidebar: sidebar('#404040') }));
    vi.mocked(text.adaptLiteralColor).mockClear();
    const dragged = sidebar('#383838');
    main.scopedThemeCss({ css }, over({ chat: CHAT, sidebar: dragged }));
    expect(vi.mocked(text.adaptLiteralColor).mock.calls.map(([, ground]) => ground)).toEqual([dragged]);
  });

  it('parses a theme\'s CSS once and writes it out again only when the grounds change', () => {
    const css = { transcript: 'p { color: #5a6a7a }' };
    const first = main.scopedThemeCss({ css }, over({ chat: CHAT }));
    const second = main.scopedThemeCss({ css }, over({ chat: DIMMER }));
    expect(main.scopedThemeCss({ css }, over({ chat: DIMMER }))).toBe(second);
    expect(second.transcript).not.toBe(first.transcript);
    expect(main.scopedThemeCss({ css }).transcript).toContain('#5a6a7a');
    expect(main.scopedThemeCss({ css }, over({ chat: CHAT }))).toEqual(first);
    expect(sanitizer.checkThemeCss).toHaveBeenCalledTimes(1);
    expect(sanitizer.scopeThemeCss).toHaveBeenCalledTimes(4);
    main.scopedThemeCss({ css: { transcript: 'q { color: #5a6a7a }' } }, over({ chat: CHAT }));
    expect(sanitizer.checkThemeCss).toHaveBeenCalledTimes(2);
  });

  it('paints a color whose hue overflows as written over a wallpaper, never reading it as a literal color', () => {
    const css = { transcript: 'a { color: hsl(1e999 50% 50%) } b { color: hsl(1e308turn 50% 50%) } i { color: hsla(-1e999, 50%, 50%, 1) }' };
    const plain = main.scopedThemeCss({ css });
    expect(plain.transcript).toContain('a{color:hsl(1e999 50% 50%)}');
    expect(main.scopedThemeCss({ css }, over({ chat: CHAT }))).toBe(plain);
  });

  it('paints nothing for a theme with no CSS', () => {
    expect(main.scopedThemeCss({})).toEqual({});
    expect(main.pageCustomCss({}, 'chat')).toBeUndefined();
  });
});
