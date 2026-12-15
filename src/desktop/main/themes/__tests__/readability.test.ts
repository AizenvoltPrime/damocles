import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_EXAMPLE_IDS, BUILTIN_PALETTES } from '../../../../shared/themes/builtin';
import { colorMix, formatHex, over, parseHex, TRANSPARENT, withAlpha } from '../../../../shared/themes/color';
import { AA, contrast, NON_TEXT, STATUS_STRIP_TINT } from '../../../../shared/themes/contrast';
import { deriveLook } from '../../../../shared/themes/derive';
import { PANELS, type Look } from '../../../../shared/themes/schema';
import type { ThemePalette } from '../../../../shared/themes/tokens';
import {
  contrastOverHeader, contrastOverImage, dimmedBackdrop, headerAlpha, headerColor, headerTexts, paneColor, paneTexts, protectionAlpha, readableDim, readableHeaderDim, stripAlpha, TRUSTED_SURFACE_FLOOR,
  type FlashRecord, type ImageStats,
} from '../../../../shared/themes/wallpapers';
import { wallpaperText } from '../../../../shared/themes/wallpaper-text';
import { shownWallpapers, wallpapersOff, type WallpaperFlags } from '../wallpapers';
import type { ShownTheme } from '../appearance';

// Text over a wallpaper stays readable (docs/invariants.md "Desktop themes"): raiseDim dims the image until the pane's plain text
// reaches 4.5:1 over its 10th and 90th luminance percentiles; warn keeps the dim and says where it falls short.

const REPO = path.resolve(__dirname, '..', '..', '..', '..', '..');
const SHA = 'a'.repeat(64);
const BRIGHT: ImageStats = { p10: 0.35, p90: 0.85, mean: 0.6 };
const DARK_IMAGE: ImageStats = { p10: 0.01, p90: 0.08, mean: 0.04 };
const COLORS = { background: '#0b1020', panel: '#10172a', text: '#e4ecf5', accent: '#5ee6b0', success: '#4fd18b', warning: '#f2c14e', danger: '#ff6b7a', info: '#8ab4ff' };
const look: Look = { colors: COLORS, surfaceOpacity: 0.8, wallpapers: [{ span: { asset: SHA, panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.2, blur: 4 }, chat: { dim: 0.2, blur: 4 } } }] };
const shown: Pick<ShownTheme, 'kind' | 'look' | 'assets' | 'decidedBy'> = {
  kind: 'dark',
  look,
  assets: { [SHA]: { kind: 'image', mime: 'image/png', bytes: 1000, width: 2400, height: 1600, license: {} } },
  decidedBy: 'mode',
};
const palette = deriveLook(COLORS, 'dark');
const FLAGS: WallpaperFlags = { enabled: true, gpuCompositing: true, reducedTransparency: false, contrast: 'raiseDim' };
const url = (sha: string): string => `app://damocles/theme-blob/${sha}`;

describe('contrastOverImage', () => {
  it('reads 1:1 when a luminance between the percentiles matches the text, though each percentile alone reads', () => {
    const wide: ImageStats = { p10: 0, p90: 1, mean: 0.5 };
    expect(contrast('#767676', '#000000')).toBeGreaterThanOrEqual(AA);
    expect(contrast('#767676', '#ffffff')).toBeGreaterThanOrEqual(AA);
    expect(contrastOverImage(['#767676'], '#000000', 0, wide)).toBe(1);
    expect(readableDim(['#767676'], '#000000', 0, wide)).toBeGreaterThan(0);
  });

  it('reads the lowest of several colors', () => {
    const [muted, text, bg] = [BUILTIN_PALETTES.dark['--d-muted']!, BUILTIN_PALETTES.dark['--d-text']!, BUILTIN_PALETTES.dark['--d-bg']!];
    expect(contrastOverImage([text, muted], bg, 0.5, BRIGHT)).toBe(Math.min(contrastOverImage([text], bg, 0.5, BRIGHT), contrastOverImage([muted], bg, 0.5, BRIGHT)));
  });
});

describe('readableDim', () => {
  it('raises the dim to the least value that brings muted text to 4.5:1 over both percentiles', () => {
    const muted = BUILTIN_PALETTES.dark['--d-muted']!;
    const bg = BUILTIN_PALETTES.dark['--d-bg']!;
    expect(contrastOverImage([muted], bg, 0.2, BRIGHT)).toBeLessThan(AA);
    const dim = readableDim([muted], bg, 0.2, BRIGHT);
    expect(contrastOverImage([muted], bg, dim, BRIGHT)).toBeGreaterThanOrEqual(AA);
    expect(contrastOverImage([muted], bg, dim - 0.01, BRIGHT)).toBeLessThan(AA);
  });

  it('keeps a dim that already reads, and never lowers one', () => {
    const muted = BUILTIN_PALETTES.dark['--d-muted']!;
    const bg = BUILTIN_PALETTES.dark['--d-bg']!;
    const enough = readableDim([muted], bg, 0, DARK_IMAGE);
    expect(readableDim([muted], bg, enough, DARK_IMAGE)).toBe(enough);
    expect(readableDim([muted], bg, 0.8, DARK_IMAGE)).toBe(0.8);
    // a stored dim between two steps that reads is shown as stored, never at the step below it
    const between = readableDim([muted], bg, 0.2, BRIGHT) + 0.004;
    expect(readableDim([muted], bg, between, BRIGHT)).toBe(between);
    // one that does not read rises to the next step up
    const below = readableDim([muted], bg, 0.2, BRIGHT) - 0.004;
    expect(readableDim([muted], bg, below, BRIGHT)).toBe(readableDim([muted], bg, 0.2, BRIGHT));
  });

  // Muted is the weakest plain text of every built-in look, so --d-text and the strip's colors raise no built-in's dim.
  it('dims a built-in look, the examples\' included, exactly as far as its muted text needs, on every panel', () => {
    const looks: Array<[string, ThemePalette]> = (['dark', 'light'] as const).map((kind) => [`damocles ${kind}`, BUILTIN_PALETTES[kind]]);
    for (const id of BUILTIN_EXAMPLE_IDS) {
      const file = JSON.parse(fs.readFileSync(path.join(REPO, 'resources', 'themes', id, 'theme.json'), 'utf8')) as { looks: Partial<Record<'dark' | 'light', Look>> };
      for (const [kind, exampleLook] of Object.entries(file.looks) as Array<['dark' | 'light', Look]>) looks.push([`${id} ${kind}`, deriveLook(exampleLook.colors, kind, exampleLook.tokens)]);
    }
    expect(looks.length).toBeGreaterThan(BUILTIN_EXAMPLE_IDS.length + 2);
    for (const [name, shownPalette] of looks) {
      for (const stats of [BRIGHT, DARK_IMAGE, { p10: 0.1, p90: 0.45, mean: 0.25 }]) {
        for (const panel of PANELS) {
          const pane = paneColor(shownPalette, panel);
          expect(readableDim(paneTexts(shownPalette, panel), pane, 0, stats), `${name} ${panel}`).toBe(readableDim([shownPalette['--d-muted']!], pane, 0, stats));
        }
      }
    }
  });

  it('reaches 4.5:1 for light text over a bright image and dark text over a dark one, dimming up to the full pane color', () => {
    for (const kind of ['dark', 'light'] as const) {
      const { '--d-muted': muted, '--d-bg': bg } = BUILTIN_PALETTES[kind];
      for (const stats of [BRIGHT, DARK_IMAGE, { p10: 0, p90: 1, mean: 0.5 }]) {
        const dim = readableDim([muted!], bg!, 0, stats);
        expect(dim).toBeLessThanOrEqual(1);
        expect(contrastOverImage([muted!], bg!, dim, stats), `${kind} ${JSON.stringify(stats)}`).toBeGreaterThanOrEqual(AA);
      }
    }
  });
});

// The least contrast of `color` on `fill` at `alpha` over the dimmed image, swept over image luminances 0 to 1.
function worstOver(color: string, fill: string, alpha: number, dimColor: string, dim: number): number {
  const layer = colorMix(parseHex(fill)!, alpha, TRANSPARENT);
  return Math.min(...Array.from({ length: 101 }, (_, i) => contrast(color, over(layer, dimmedBackdrop(dimColor, dim, i / 100)))));
}

describe('protectionAlpha', () => {
  it('is the least alpha that keeps the color at the ratio over every image luminance, at any dim', () => {
    for (const kind of ['dark', 'light'] as const) {
      const { '--d-muted': muted, '--d-panel': panel } = BUILTIN_PALETTES[kind];
      for (const min of [NON_TEXT, AA]) {
        for (const dim of [0, 0.3, 0.55]) {
          const alpha = protectionAlpha([{ color: muted!, fill: panel!, dimColor: panel!, dim }], min);
          expect(worstOver(muted!, panel!, alpha, panel!, dim), `${kind} ${min} ${dim}`).toBeGreaterThanOrEqual(min);
          if (alpha > 0) expect(worstOver(muted!, panel!, alpha - 0.01, panel!, dim), `${kind} ${min} ${dim}`).toBeLessThan(min);
        }
      }
    }
  });

  it('refuses an alpha whose grounds lie on both sides of the color, though black and white each read', () => {
    expect(contrast('#777777', '#000000')).toBeGreaterThanOrEqual(NON_TEXT);
    expect(contrast('#777777', '#ffffff')).toBeGreaterThanOrEqual(NON_TEXT);
    expect(protectionAlpha([{ color: '#777777', fill: '#000000', dimColor: '#000000', dim: 0 }], NON_TEXT)).toBeGreaterThan(0);
  });

  it('needs less the more the dim covers, none at a full dim, and starts its search at `from`', () => {
    const { '--d-muted': muted, '--d-panel': panel } = BUILTIN_PALETTES.dark;
    const at = (dim: number, from?: number): number => protectionAlpha([{ color: muted!, fill: panel!, dimColor: panel!, dim }], NON_TEXT, from);
    expect(at(0.8)).toBeLessThanOrEqual(at(0.55));
    expect(at(0.55)).toBeLessThanOrEqual(at(0));
    expect(at(1)).toBe(0);
    expect(at(1, 0.85)).toBe(0.85);
  });
});

describe('shownWallpapers', () => {
  it('raises each region\'s dim until its plain text reads at 4.5:1 over its image', () => {
    const shownNow = shownWallpapers(shown, palette, FLAGS, () => BRIGHT, url)!;
    expect(shownNow.regions.map((region) => region.panel)).toEqual(['sidebar', 'chat']);
    for (const region of shownNow.regions) {
      const pane = region.panel === 'sidebar' ? palette['--d-panel']! : palette['--d-bg']!;
      expect(region.dim).toBeGreaterThan(0.2);
      expect(contrastOverImage(paneTexts(palette, region.panel), pane, region.dim, BRIGHT)).toBeGreaterThanOrEqual(AA);
    }
    expect(shownNow.lowContrast).toEqual([]);
  });

  it.each(['--d-status-value', '--d-run-label', '--d-thinking-label', '--d-thinking-text'] as const)('raises the chat\'s dim, and no other panel\'s, for a %s a theme sets weaker than muted', (token) => {
    const faint = palette['--d-faint']!;
    expect(contrast(faint, palette['--d-bg']!)).toBeGreaterThanOrEqual(AA);
    const strip = { ...palette, [token]: faint };
    const dims = (shownPalette: typeof palette, flags = FLAGS) => Object.fromEntries(shownWallpapers(shown, shownPalette, flags, () => BRIGHT, url)!.regions.map((region) => [region.panel, region.dim]));
    expect(dims(strip)['sidebar']).toBe(dims(palette)['sidebar']);
    expect(dims(strip)['chat']).toBeGreaterThan(dims(palette)['chat']!);
    expect(contrastOverImage([faint], palette['--d-bg']!, dims(strip)['chat']!, BRIGHT)).toBeGreaterThanOrEqual(AA);
    const warned = shownWallpapers(shown, strip, { ...FLAGS, contrast: 'warn' }, () => BRIGHT, url)!;
    expect(warned.lowContrast.find((low) => low.panel === 'chat')!.ratio).toBe(contrastOverImage([faint], palette['--d-bg']!, 0.2, BRIGHT));
  });

  it('lets no color below 4.5:1 on the plain pane raise a dim, which could only hide the wallpaper', () => {
    const failing = '#3a4152';
    expect(contrast(failing, palette['--d-bg']!)).toBeLessThan(AA);
    const strip = { ...palette, '--d-status-value': failing };
    expect(paneTexts(strip, 'chat')).not.toContain(failing);
    const chatDim = (shownPalette: typeof palette) => shownWallpapers(shown, shownPalette, FLAGS, () => BRIGHT, url)!.regions.find((region) => region.panel === 'chat')!.dim;
    expect(chatDim(strip)).toBe(chatDim(palette));
  });

  it('keeps the dim under warn and names each panel that reads below 4.5:1', () => {
    const warned = shownWallpapers(shown, palette, { ...FLAGS, contrast: 'warn' }, () => BRIGHT, url)!;
    expect(warned.regions.map((region) => region.dim)).toEqual([0.2, 0.2]);
    expect(warned.lowContrast.map((low) => low.panel)).toEqual(['sidebar', 'chat']);
  });

  it('keeps the set dim until the image\'s stats are known', () => {
    expect(shownWallpapers(shown, palette, FLAGS, () => undefined, url)!.regions.map((region) => region.dim)).toEqual([0.2, 0.2]);
  });

  // D124: faint and colored text adapt per panel; the dim follows plain text only, as before.
  it.each(['raiseDim', 'warn'] as const)('adapts text on the wallpapered panels alone under %s, at the dims and with the low contrast list plain text gives', (contrast) => {
    const shownNow = shownWallpapers(shown, palette, { ...FLAGS, contrast }, () => DARK_IMAGE, url)!;
    expect(Object.keys(shownNow.panelTokens).sort()).toEqual(['chat', 'sidebar']);
    expect(Object.keys(shownNow.textGrounds).sort()).toEqual(['chat', 'sidebar']);
    expect(shownNow.panelTokens.chat!['--d-faint']).toBeDefined();
    for (const region of shownNow.regions) {
      const pane = paneColor(palette, region.panel);
      expect(region.dim, region.panel).toBe(contrast === 'raiseDim' ? readableDim(paneTexts(palette, region.panel), pane, 0.2, DARK_IMAGE) : 0.2);
      const own = wallpaperText(palette, 'dark', [{ panel: region.panel, dim: region.dim, stats: DARK_IMAGE }]);
      expect(shownNow.panelTokens[region.panel], region.panel).toEqual(own.tokens[region.panel]);
      expect(shownNow.textGrounds[region.panel], region.panel).toEqual(own.grounds[region.panel]);
    }
    const low = shownNow.regions.map((region) => ({ panel: region.panel, ratio: contrastOverImage(paneTexts(palette, region.panel), paneColor(palette, region.panel), 0.2, DARK_IMAGE) }));
    expect(low.every((entry) => entry.ratio < AA)).toBe(true);
    expect(shownNow.lowContrast).toEqual(contrast === 'warn' ? low : []);
    // the palette tokens keep the theme's colors: adapted ones live only in the panel rules
    expect(shownNow.tokens).not.toHaveProperty('--d-faint');
  });

  it('adapts no text on a region whose image is not measured yet', () => {
    const shownNow = shownWallpapers(shown, palette, FLAGS, () => undefined, url)!;
    expect(shownNow.panelTokens).toEqual({});
    expect(shownNow.textGrounds).toEqual({});
  });

  it('makes only the wallpapered panes transparent, and sets the surface alpha with its floor on trusted cards', () => {
    const { tokens, trustedAlpha } = shownWallpapers(shown, palette, FLAGS, () => BRIGHT, url)!;
    expect(tokens['--d-pane-sidebar']).toBe(`${palette['--d-panel']}00`);
    expect(tokens['--d-pane-chat']).toBe(`${palette['--d-bg']}00`);
    expect(tokens['--d-pane-chat-header']).toBe(`${palette['--d-panel']}00`);
    expect(tokens['--d-pane-editor']).toBeUndefined();
    expect(tokens['--d-pane-editor-header']).toBeUndefined();
    expect(tokens['--d-bg']).toBeUndefined();
    expect(tokens['--d-surface-alpha']).toBe('0.8');
    expect(Number(trustedAlpha)).toBe(TRUSTED_SURFACE_FLOOR);
  });

  describe('a header dim', () => {
    // the issue's look: one image across every panel, the chat body clear and its header dimmed as far as the sidebar
    const headed: Pick<ShownTheme, 'kind' | 'look' | 'assets' | 'decidedBy'> = {
      ...shown,
      look: { ...look, wallpapers: [{ span: { asset: SHA, panels: PANELS, fit: 'fill' }, spanLook: { sidebar: { dim: 0.85, blur: 0 }, titlebar: { dim: 0.85, blur: 0 }, chat: { dim: 0, blur: 0, headerDim: 0.85 }, editor: { dim: 0.4, blur: 0 }, terminal: { dim: 0.4, blur: 0 } } }] },
    };
    const WARN = { ...FLAGS, contrast: 'warn' } as const;
    const chatOf = (shownNow: ReturnType<typeof shownWallpapers>) => shownNow!.regions.find((region) => region.panel === 'chat')!;

    it('lays the header\'s layer in its own color, an override included, at the total dim it asks for under warn', () => {
      const shownNow = shownWallpapers(headed, palette, WARN, () => BRIGHT, url)!;
      expect(chatOf(shownNow)).toMatchObject({ dim: 0, headerDim: 0.85 });
      expect(shownNow.tokens['--d-pane-chat-header']).toBe(`${palette['--d-panel']}d9`);
      expect(shownNow.tokens['--d-pane-editor-header']).toBe(`${palette['--d-panel']}00`);
      expect(shownNow.tokens['--d-pane-chat']).toBe(`${palette['--d-bg']}00`);
      const overridden = deriveLook(COLORS, 'dark', { '--d-pane-chat-header': '#2a2232' });
      expect(shownWallpapers(headed, overridden, WARN, () => BRIGHT, url)!.tokens['--d-pane-chat-header']).toBe('#2a2232d9');
      // the low contrast list stays about the pane's plain text
      const plain = { ...headed, look: { ...headed.look!, wallpapers: [{ ...headed.look!.wallpapers![0]!, spanLook: { ...headed.look!.wallpapers![0]!.spanLook, chat: { dim: 0, blur: 0 } } }] } };
      expect(shownNow.lowContrast).toEqual(shownWallpapers(plain, palette, WARN, () => BRIGHT, url)!.lowContrast);
    });

    it('raises the header dim under raiseDim until the header\'s plain text reads at 4.5:1 over the pane\'s shown dim', () => {
      // muted fails on this pane color, so the pane's dim rises for its other text only, and the header's muted needs more
      const pane = '#3a4152';
      const shownPalette = { ...palette, '--d-pane-chat': pane };
      expect(paneTexts(shownPalette, 'chat')).not.toContain(palette['--d-muted']);
      const shownNow = shownWallpapers({ ...headed, look: { ...headed.look!, wallpapers: [{ panels: { chat: { asset: SHA, fit: 'fill', dim: 0, blur: 0, headerDim: 0.85 } } }] } }, shownPalette, FLAGS, () => BRIGHT, url)!;
      const chat = chatOf(shownNow);
      const layer = { color: headerColor(shownPalette, 'chat'), dimColor: pane, dim: chat.dim };
      const texts = headerTexts(shownPalette, 'chat');
      expect(texts).toContain(palette['--d-muted']);
      expect(chat.dim).toBeGreaterThan(0);
      expect(chat.dim).toBeLessThan(0.85);
      expect(contrastOverHeader(texts, layer, 0.85, BRIGHT)).toBeLessThan(AA);
      expect(chat.headerDim).toBe(readableHeaderDim(texts, layer, 0.85, BRIGHT));
      expect(chat.headerDim).toBeGreaterThan(0.85);
      expect(contrastOverHeader(texts, layer, chat.headerDim!, BRIGHT)).toBeGreaterThanOrEqual(AA);
      expect(contrastOverHeader(texts, layer, Math.round((chat.headerDim! - 0.01) * 100) / 100, BRIGHT)).toBeLessThan(AA);
      expect(shownNow.tokens['--d-pane-chat-header']).toBe(`${palette['--d-panel']}${Math.round(headerAlpha(chat.headerDim!, chat.dim) * 255).toString(16).padStart(2, '0')}`);
      // warn keeps the header dim it was given
      expect(chatOf(shownWallpapers({ ...headed, look: { ...headed.look!, wallpapers: [{ panels: { chat: { asset: SHA, fit: 'fill', dim: 0, blur: 0, headerDim: 0.85 } } }] } }, shownPalette, WARN, () => BRIGHT, url))).toMatchObject({ dim: 0, headerDim: 0.85 });
    });

    it('gives a header dim at or below its panel\'s dim no layer: a 00 token and no header dim on the region', () => {
      const low = { ...headed, look: { ...headed.look!, wallpapers: [{ panels: { chat: { asset: SHA, fit: 'fill' as const, dim: 0.5, blur: 0, headerDim: 0.4 } } }] } };
      for (const flags of [WARN, FLAGS]) {
        const shownNow = shownWallpapers(low, palette, flags, () => BRIGHT, url)!;
        expect(chatOf(shownNow)).not.toHaveProperty('headerDim');
        expect(shownNow.tokens['--d-pane-chat-header']).toBe(`${palette['--d-panel']}00`);
      }
      // stats not read yet keep the header dim as set
      expect(chatOf(shownWallpapers(headed, palette, FLAGS, () => undefined, url))).toMatchObject({ dim: 0, headerDim: 0.85 });
    });

    it('measures the chat\'s text against the header dim the region shows, and against none once the dim covers it', () => {
      const shownNow = shownWallpapers(headed, palette, WARN, () => BRIGHT, url)!;
      const chat = chatOf(shownNow);
      expect(shownNow.textGrounds.chat).toEqual(wallpaperText(palette, 'dark', [{ panel: 'chat', dim: chat.dim, headerDim: chat.headerDim!, stats: BRIGHT }]).grounds.chat);
      expect(shownNow.textGrounds.chat!.header).toBeDefined();
      const low = { ...headed, look: { ...headed.look!, wallpapers: [{ panels: { chat: { asset: SHA, fit: 'fill' as const, dim: 0.5, blur: 0, headerDim: 0.4 } } }] } };
      expect(shownWallpapers(low, palette, WARN, () => BRIGHT, url)!.textGrounds.chat!.header).toBeUndefined();
    });

    it('carries no header dim on a region without one, so the regions and tokens are what they were', () => {
      const shownNow = shownWallpapers(shown, palette, FLAGS, () => BRIGHT, url)!;
      for (const region of shownNow.regions) expect(region).not.toHaveProperty('headerDim');
      expect(shownNow.tokens['--d-pane-chat-header']).toBe(`${palette['--d-panel']}00`);
    });
  });

  it('dims each region in its pane token\'s color, a look\'s own included, and keeps an overridden header see-through over its wallpaper', () => {
    const [sidebarPane, chatHeader] = ['#1e2836', '#2a2232'];
    const overridden = deriveLook(COLORS, 'dark', { '--d-pane-sidebar': sidebarPane, '--d-pane-chat-header': chatHeader, '--d-pane-editor-header': chatHeader });
    expect(paneColor(overridden, 'sidebar')).toBe(sidebarPane);
    expect(paneTexts(overridden, 'sidebar')).toContain(overridden['--d-muted']);
    const regionsOf = (shownPalette: ThemePalette) => shownWallpapers(shown, shownPalette, FLAGS, () => BRIGHT, url)!;
    const sidebarDim = (shownPalette: ThemePalette) => regionsOf(shownPalette).regions.find((region) => region.panel === 'sidebar')!.dim;
    expect(sidebarDim(overridden)).toBe(readableDim(paneTexts(overridden, 'sidebar'), sidebarPane, 0.2, BRIGHT));
    expect(sidebarDim(overridden)).not.toBe(sidebarDim(palette));
    const warned = shownWallpapers(shown, overridden, { ...FLAGS, contrast: 'warn' }, () => BRIGHT, url)!;
    expect(warned.lowContrast.find((low) => low.panel === 'sidebar')!.ratio).toBe(contrastOverImage(paneTexts(overridden, 'sidebar'), sidebarPane, 0.2, BRIGHT));
    const { regions, tokens } = regionsOf(overridden);
    expect(tokens['--d-pane-sidebar']).toBe(`${sidebarPane}00`);
    expect(tokens['--d-pane-chat-header']).toBe(`${chatHeader}00`);
    // no wallpaper in the editor: its header keeps its own color
    expect(tokens['--d-pane-editor-header']).toBeUndefined();
    const alpha = Number(tokens['--d-strip-alpha']);
    const fill = formatHex(over(withAlpha(parseHex(overridden['--d-danger-fill']!)!, STATUS_STRIP_TINT), parseHex(overridden['--d-bg']!)!));
    for (const region of regions) expect(worstOver(overridden['--d-danger-text']!, fill, alpha, paneColor(overridden, region.panel), region.dim), region.panel).toBeGreaterThanOrEqual(AA);
  });

  it('gives the title bar\'s window controls the least trusted backdrop that keeps their glyphs at 3:1 over any image', () => {
    const titled = { ...shown, look: { colors: COLORS, wallpapers: [{ panels: { titlebar: { asset: SHA, fit: 'fit', dim: 0.3, blur: 0 }, sidebar: { asset: SHA, fit: 'fill', dim: 0.3, blur: 0 } } }] } } as const;
    const trusted = BUILTIN_PALETTES.light;
    const backdrops = (theme: Pick<ShownTheme, 'kind' | 'look' | 'assets' | 'decidedBy'>, flags = FLAGS, stats: () => ImageStats | undefined = () => BRIGHT) =>
      Object.fromEntries(shownWallpapers(theme, palette, flags, stats, url, { trusted })!.regions.map((region) => [region.panel, [region.trustedBackdrop, region.dim]]));
    const [backdrop, dim] = backdrops(titled)['titlebar'] as [number, number];
    expect(backdrops(titled)['sidebar']).toEqual([undefined, dim]);
    // checked with the trusted palette's own muted and title bar color over the shown panel's dim, a trusted look of the other kind included
    expect(worstOver(trusted['--d-muted']!, trusted['--d-pane-titlebar']!, backdrop, palette['--d-panel']!, dim)).toBeGreaterThanOrEqual(NON_TEXT);
    expect(worstOver(trusted['--d-muted']!, trusted['--d-pane-titlebar']!, backdrop - 0.01, palette['--d-panel']!, dim)).toBeLessThan(NON_TEXT);
    // nothing about the image is read: an unmeasured or a moving one gets a backdrop at its dim too
    expect(backdrops(titled, FLAGS, () => undefined)['titlebar']![0]).toBe(protectionAlpha([{ color: trusted['--d-muted']!, fill: trusted['--d-pane-titlebar']!, dimColor: palette['--d-panel']!, dim: 0.3 }], NON_TEXT));
    const video = { ...titled, assets: { [SHA]: { kind: 'video', mime: 'video/mp4', bytes: 1000, width: 1920, height: 1080, durationMs: 4000, license: {} } } } as const;
    expect(backdrops(video)['titlebar']![0]).toBeTypeOf('number');
    expect(backdrops(titled, { ...FLAGS, reducedTransparency: true })['titlebar']![0]).toBe(1);
    expect(shownWallpapers(titled, palette, FLAGS, () => BRIGHT, url)!.regions.find((region) => region.panel === 'titlebar')!.trustedBackdrop).toBeUndefined();
    // the shown look's title bar color is the dim the backdrop is checked over; the backdrop is the trusted look's title bar color
    const titlebarPane = '#26303c';
    const trustedPane = '#ffffff';
    const own = shownWallpapers(titled, { ...palette, '--d-pane-titlebar': titlebarPane }, FLAGS, () => BRIGHT, url, { trusted: { ...trusted, '--d-pane-titlebar': trustedPane } })!
      .regions.find((region) => region.panel === 'titlebar')!;
    expect(own.trustedBackdrop).toBe(protectionAlpha([{ color: trusted['--d-muted']!, fill: trustedPane, dimColor: titlebarPane, dim: own.dim }], NON_TEXT));
    expect(own.trustedBackdrop).not.toBe(protectionAlpha([{ color: trusted['--d-muted']!, fill: trusted['--d-panel']!, dimColor: titlebarPane, dim: own.dim }], NON_TEXT));
  });

  it('raises the strip alpha from the surface alpha until every tone\'s text reads at 4.5:1 on its strip over any image', () => {
    const { regions, tokens } = shownWallpapers(shown, palette, { ...FLAGS, contrast: 'warn' }, () => BRIGHT, url)!;
    const alpha = Number(tokens['--d-strip-alpha']);
    expect(alpha).toBeGreaterThanOrEqual(0.8);
    const bg = parseHex(palette['--d-bg']!)!;
    for (const region of regions) {
      for (const tone of ['warning', 'danger', 'success', 'info'] as const) {
        const fill = formatHex(over(withAlpha(parseHex(palette[`--d-${tone}-fill`]!)!, STATUS_STRIP_TINT), bg));
        expect(worstOver(palette[`--d-${tone}-text`]!, fill, alpha, paneColor(palette, region.panel), region.dim), `${region.panel} ${tone}`).toBeGreaterThanOrEqual(AA);
      }
    }
    expect(stripAlpha(palette, regions, 1)).toBe(1);
    expect(shownWallpapers(shown, palette, { ...FLAGS, reducedTransparency: true }, () => BRIGHT, url)!.tokens['--d-strip-alpha']).toBe('1');
  });

  it('keeps surfaces opaque under reduced transparency, the wallpapers still showing', () => {
    const reduced = shownWallpapers(shown, palette, { ...FLAGS, reducedTransparency: true }, () => BRIGHT, url)!;
    expect(reduced.regions).toHaveLength(2);
    expect(reduced.tokens['--d-surface-alpha']).toBe('1');
    expect(reduced.trustedAlpha).toBe('1');
  });

  it.each([
    ['forced colors', { decidedBy: 'forcedColors' as const }, FLAGS, 'forcedColors'],
    ['safe start', { decidedBy: 'safeStart' as const }, FLAGS, 'safeStart'],
    ['the Show wallpapers setting off', {}, { ...FLAGS, enabled: false }, 'setting'],
    ['GPU compositing off', {}, { ...FLAGS, gpuCompositing: false }, 'gpu'],
  ])('shows none under %s', (_name, override, flags, reason) => {
    const under = { ...shown, ...override };
    expect(wallpapersOff(under, flags)).toBe(reason);
    expect(shownWallpapers(under, palette, flags, () => BRIGHT, url)).toBeUndefined();
  });
});

describe('moving wallpapers and wallpaper sets', () => {
  const VIDEO = 'b'.repeat(64);
  const GIF = 'c'.repeat(64);
  const movingLook: Look = {
    colors: COLORS,
    wallpapers: [
      { span: { asset: VIDEO, panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.2, blur: 20 }, chat: { dim: 0.2, blur: 6 } } },
      { panels: { editor: { asset: GIF, fit: 'tile', dim: 0.3, blur: 24 } } },
      { panels: { terminal: { asset: SHA, fit: 'fill', dim: 0.3, blur: 24 } } },
    ],
  };
  const moving: Pick<ShownTheme, 'kind' | 'look' | 'assets' | 'decidedBy'> = {
    kind: 'dark',
    look: movingLook,
    decidedBy: 'mode',
    assets: {
      [VIDEO]: { kind: 'video', mime: 'video/mp4', bytes: 1000, width: 1920, height: 1080, durationMs: 4000, license: {} },
      [GIF]: { kind: 'animated', mime: 'image/gif', bytes: 1000, width: 64, height: 64, frames: 8, license: {} },
      [SHA]: { kind: 'image', mime: 'image/png', bytes: 1000, width: 1600, height: 1000, license: {} },
    },
  };

  it('caps a moving wallpaper\'s blur at 8 px, and keeps a still one\'s up to 24 px', () => {
    const video = shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url)!;
    expect(video.regions.map((region) => [region.panel, region.blur])).toEqual([['sidebar', 8], ['chat', 6]]);
    expect(shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url, { setIndex: 1 })!.regions[0]).toMatchObject({ panel: 'editor', blur: 8 });
    expect(shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url, { setIndex: 2 })!.regions[0]).toMatchObject({ panel: 'terminal', blur: 24 });
  });

  it('shows the set the cycle names, wrapping past the last', () => {
    expect(shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url, { setIndex: 4 })!.regions.map((region) => region.panel)).toEqual(['editor']);
    expect(shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url, { setIndex: -1 })!.regions.map((region) => region.panel)).toEqual(['terminal']);
  });

  it('carries a moving wallpaper\'s still frame, and lets it play only once its flash check passed or the user allowed it', () => {
    const regionOf = (flash: FlashRecord | undefined) => shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url, { flash: () => flash })!.regions[0]!;
    expect(regionOf(undefined).moving).toEqual({ kind: 'video', still: `app://damocles/theme-cache/${VIDEO}/still.png`, playable: false });
    expect(regionOf({ flagged: false }).moving?.playable).toBe(true);
    expect(regionOf({ flagged: true, atMs: 250 }).moving?.playable).toBe(false);
    expect(regionOf({ flagged: true, atMs: 250, allowed: true }).moving?.playable).toBe(true);
    expect(shownWallpapers(moving, palette, FLAGS, () => BRIGHT, url, { setIndex: 2 })!.regions[0]!.moving).toBeUndefined();
  });
});
