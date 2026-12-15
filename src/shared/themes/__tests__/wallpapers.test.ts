import { describe, expect, it } from 'vitest';
import { BUILTIN_PALETTES } from '../builtin';
import { colorMix, over, parseHex, TRANSPARENT, withAlpha } from '../color';
import { AA, contrast } from '../contrast';
import type { ThemePalette } from '../tokens';
import {
  canonicalWallpaperSet, contrastOverHeader, contrastOverImage, decodedDurationRefused, dimmedBackdrop, HEADER_TEXT, headerAlpha, headerBackdrop, headerColor, headerTexts, isFlashRecord, MAX_VIDEO_MS, paneColor,
  panelWallpapers, paneTexts, readableHeaderDim, VIDEO_DURATION_TOLERANCE_MS, wallpaperTokens, type ImageStats,
} from '../wallpapers';
import { shortTexts, wallpaperReading } from '../wallpaper-text';

describe('decodedDurationRefused', () => {
  it('refuses a video that decodes longer than the cap or than its header declared', () => {
    expect(decodedDurationRefused(MAX_VIDEO_MS + VIDEO_DURATION_TOLERANCE_MS + 1, undefined)).toBe(true);
    expect(decodedDurationRefused(30_000, 5_000)).toBe(true);
    expect(decodedDurationRefused(Number.POSITIVE_INFINITY, 5_000)).toBe(true);
  });

  it('takes a video as long as it declared, within what a container and a decoder round apart', () => {
    expect(decodedDurationRefused(5_000 + VIDEO_DURATION_TOLERANCE_MS, 5_000)).toBe(false);
    expect(decodedDurationRefused(4_000, 5_000)).toBe(false);
    expect(decodedDurationRefused(MAX_VIDEO_MS, undefined)).toBe(false);
  });
});

describe('isFlashRecord', () => {
  it('takes a flash at any whole millisecond: an animated image has no duration cap', () => {
    expect(isFlashRecord({ flagged: true, atMs: MAX_VIDEO_MS + 30_000, kind: 'general' })).toBe(true);
    expect(isFlashRecord({ flagged: true, atMs: 0, kind: 'red', allowed: true })).toBe(true);
    expect(isFlashRecord({ flagged: false })).toBe(true);
  });

  it.each([1.5, -1, 1e300, Number.NaN, Number.POSITIVE_INFINITY, '5', null])('refuses a time of %s', (atMs) => {
    expect(isFlashRecord({ flagged: true, atMs })).toBe(false);
  });

  it('refuses anything else that is no record', () => {
    expect(isFlashRecord(null)).toBe(false);
    expect(isFlashRecord({ flagged: 'yes' })).toBe(false);
    expect(isFlashRecord({ flagged: true, kind: 'blue' })).toBe(false);
    expect(isFlashRecord({ flagged: true, allowed: 1 })).toBe(false);
  });
});

describe('canonicalWallpaperSet', () => {
  const SHA = 'd'.repeat(64);

  it('lists each spanned panel once, in order, gives each a look and drops the looks of panels the span skips', () => {
    const set = { name: 'Dunes', span: { asset: SHA, panels: ['chat', 'sidebar', 'chat'] as const, fit: 'fill' as const }, spanLook: { chat: { dim: 0.2, blur: 1 }, terminal: { dim: 0.9, blur: 9 } } };
    expect(canonicalWallpaperSet(set)).toEqual({ name: 'Dunes', span: { asset: SHA, panels: ['chat', 'sidebar'], fit: 'fill' }, spanLook: { chat: { dim: 0.2, blur: 1 }, sidebar: { dim: 0.55, blur: 4 } } });
  });

  it('drops spanLook from a set without a span and keeps its own images', () => {
    const panels = { chat: { asset: SHA, fit: 'tile' as const, dim: 0.3, blur: 0 } };
    expect(canonicalWallpaperSet({ panels, spanLook: { chat: { dim: 0, blur: 0 } } })).toEqual({ panels });
  });

  it('keeps each panel\'s header dim, in its span look and on its own image', () => {
    const set = {
      span: { asset: SHA, panels: ['chat', 'sidebar'] as const, fit: 'fill' as const },
      spanLook: { chat: { dim: 0, blur: 4, headerDim: 0.85 } },
      panels: { editor: { asset: SHA, fit: 'fill' as const, dim: 0.2, blur: 0, headerDim: 0.5 } },
    };
    expect(canonicalWallpaperSet(set)).toEqual({ ...set, spanLook: { chat: { dim: 0, blur: 4, headerDim: 0.85 }, sidebar: { dim: 0.55, blur: 4 } } });
  });
});

// docs/themes.md "Header dim"
describe('headerAlpha', () => {
  it('lays no layer at or below the panel\'s dim, or over a dim that already covers the image', () => {
    expect(headerAlpha(0.4, 0.4)).toBe(0);
    expect(headerAlpha(0.3, 0.4)).toBe(0);
    expect(headerAlpha(0, 0)).toBe(0);
    expect(headerAlpha(0.9, 1)).toBe(0);
  });

  it('is (h - d) / (1 - d) rounded up to the next 1/255, so the drawn total is never below the header dim', () => {
    expect(headerAlpha(0.85, 0)).toBe(217 / 255);
    expect(headerAlpha(0.6, 0.2)).toBe(128 / 255);
    // a whole step stays that step, never the next
    expect(headerAlpha(0.2, 0)).toBe(51 / 255);
    for (const [h, d] of [[0.85, 0], [0.85, 0.4], [0.9, 0.55], [0.56, 0.55], [0.7, 0.33]] as const) {
      const alpha = headerAlpha(h, d);
      const total = (a: number): number => d + (1 - d) * a;
      expect(Math.abs(alpha * 255 - Math.round(alpha * 255)), `${h} over ${d}`).toBeLessThan(1e-9);
      expect(total(alpha), `${h} over ${d}`).toBeGreaterThanOrEqual(h - 1e-12);
      expect(total(alpha - 1 / 255), `${h} over ${d}`).toBeLessThan(h);
    }
  });
});

describe('a header over its panel\'s wallpaper', () => {
  const palette = BUILTIN_PALETTES.dark;
  const BRIGHT: ImageStats = { p10: 0.35, p90: 0.85, mean: 0.6 };
  const layer = { color: headerColor(palette, 'chat'), dimColor: paneColor(palette, 'chat'), dim: 0 };

  it('reads the header token\'s opaque color, an override included', () => {
    expect(headerColor(palette, 'chat')).toBe(palette['--d-pane-chat-header']!.slice(0, 7));
    expect(headerColor({ ...palette, '--d-pane-terminal-header': '#2a2232' }, 'terminal')).toBe('#2a2232');
  });

  it('draws the header\'s layer at headerAlpha over the panel\'s dimmed image', () => {
    for (const [headerDim, dim, y] of [[0.85, 0, 0.2], [0.85, 0.4, 0.9], [0.3, 0.4, 0.5]] as const) {
      const at = { ...layer, dim };
      const expected = over(colorMix(withAlpha(parseHex(at.color)!, 1), headerAlpha(headerDim, dim), TRANSPARENT), dimmedBackdrop(at.dimColor, dim, y));
      expect(headerBackdrop(at, headerDim, y)).toEqual(expected);
    }
    expect(headerBackdrop({ ...layer, dim: 0.4 }, 0.3, 0.5)).toEqual(dimmedBackdrop(layer.dimColor, 0.4, 0.5));
  });

  it('holds the header\'s plain text: the colors of HEADER_TEXT that read on the header\'s own color', () => {
    expect(HEADER_TEXT).toEqual(['--d-text', '--d-muted']);
    expect(headerTexts(palette, 'editor')).toEqual([palette['--d-text'], palette['--d-muted']]);
    const muddy = { ...palette, '--d-pane-editor-header': palette['--d-muted']! };
    expect(contrast(palette['--d-muted']!, headerColor(muddy, 'editor'))).toBeLessThan(AA);
    expect(headerTexts(muddy, 'editor')).not.toContain(palette['--d-muted']);
  });

  it('raises a header dim to the least value at which its text reads at AA over the image', () => {
    const texts = headerTexts(palette, 'chat');
    expect(contrastOverHeader(texts, layer, 0.3, BRIGHT)).toBeLessThan(AA);
    const raised = readableHeaderDim(texts, layer, 0.3, BRIGHT);
    expect(raised).toBeGreaterThan(0.3);
    expect(contrastOverHeader(texts, layer, raised, BRIGHT)).toBeGreaterThanOrEqual(AA);
    expect(contrastOverHeader(texts, layer, Math.round((raised - 0.01) * 100) / 100, BRIGHT)).toBeLessThan(AA);
    // a header dim that already reads stays as given
    expect(readableHeaderDim(texts, layer, raised + 0.005, BRIGHT)).toBe(raised + 0.005);
  });

  it('checks the header over the panel\'s shown dim, and gives a header dim only while it lays a layer', () => {
    const texts = headerTexts(palette, 'chat');
    const chat = { panel: 'chat' as const, dim: 0, headerDim: 0.3 };
    expect(wallpaperReading(palette, chat, BRIGHT, 'warn')).toMatchObject({ dim: 0, headerDim: 0.3, headerRatio: contrastOverHeader(texts, layer, 0.3, BRIGHT) });
    const high = wallpaperReading(palette, { ...chat, headerDim: 0.9 }, BRIGHT, 'raiseDim');
    expect(high.dim).toBeGreaterThan(0);
    expect(high.dim).toBeLessThan(0.9);
    expect(high.headerRatio).toBe(contrastOverHeader(texts, { ...layer, dim: high.dim }, 0.9, BRIGHT));
    expect(high.headerDim).toBe(readableHeaderDim(texts, { ...layer, dim: high.dim }, 0.9, BRIGHT));
    // a pane dim raised past the header dim covers more than the header asked for, so the header lays no layer
    const low = wallpaperReading(palette, { ...chat, headerDim: high.dim - 0.05 }, BRIGHT, 'raiseDim');
    expect(low).toEqual(wallpaperReading(palette, { panel: 'chat', dim: 0 }, BRIGHT, 'raiseDim'));
    expect(wallpaperReading(palette, { panel: 'chat', dim: 0.5, headerDim: 0.4 }, BRIGHT, 'warn')).toEqual(wallpaperReading(palette, { panel: 'chat', dim: 0.5 }, BRIGHT, 'warn'));
    // unknown stats keep the header dim as given
    expect(wallpaperReading(palette, chat, undefined, 'raiseDim')).toEqual({ dim: 0, headerDim: 0.3 });
    // a panel without a header has no header dim to read
    expect(wallpaperReading(palette, { panel: 'sidebar', dim: 0, headerDim: 0.9 }, BRIGHT, 'warn')).toEqual(wallpaperReading(palette, { panel: 'sidebar', dim: 0 }, BRIGHT, 'warn'));
  });

  it('raises a header dim the raised pane dim covers when the header holds plain text the pane does not', () => {
    // muted fails on this pane, so the pane's dim never raises for it, but reads on the header's own color
    const muddy: ThemePalette = { ...palette, '--d-pane-chat': '#4a4f55' };
    expect(paneTexts(muddy, 'chat')).not.toContain(muddy['--d-muted']);
    expect(headerTexts(muddy, 'chat')).toContain(muddy['--d-muted']);
    const texts = headerTexts(muddy, 'chat');
    const plain = wallpaperReading(muddy, { panel: 'chat', dim: 0 }, BRIGHT, 'raiseDim');
    expect(contrastOverImage(texts, paneColor(muddy, 'chat'), plain.dim, BRIGHT)).toBeLessThan(AA);
    const stored = { panel: 'chat' as const, dim: 0, headerDim: plain.dim - 0.05 };
    const raised = wallpaperReading(muddy, stored, BRIGHT, 'raiseDim');
    expect(raised.dim).toBe(plain.dim);
    const layer = { color: headerColor(muddy, 'chat'), dimColor: paneColor(muddy, 'chat'), dim: plain.dim };
    expect(raised.headerRatio).toBe(contrastOverImage(texts, layer.dimColor, plain.dim, BRIGHT));
    expect(raised.headerDim).toBe(readableHeaderDim(texts, layer, plain.dim, BRIGHT));
    expect(raised.headerDim).toBeGreaterThan(plain.dim);
    expect(contrastOverHeader(texts, layer, raised.headerDim!, BRIGHT)).toBeGreaterThanOrEqual(AA);
    // Warn only keeps the stored dims, and a header that lays no layer carries none
    expect(wallpaperReading(muddy, { panel: 'chat', dim: 0.6, headerDim: 0.5 }, BRIGHT, 'warn')).toEqual(wallpaperReading(muddy, { panel: 'chat', dim: 0.6 }, BRIGHT, 'warn'));
    // without a header dim nothing changes
    expect(plain).not.toHaveProperty('headerDim');
  });

  it('names the text colors an override holds below plain text over the image, and none otherwise', () => {
    const short = (shown: ThemePalette, panel: 'sidebar' | 'chat' | 'editor', stats: ImageStats | undefined, setting: 'raiseDim' | 'warn'): string[] =>
      shortTexts(shown, 'dark', panel, wallpaperReading(shown, { panel, dim: 0.2 }, stats, setting), stats);
    for (const setting of ['raiseDim', 'warn'] as const) {
      for (const panel of ['sidebar', 'chat'] as const) expect(short(palette, panel, BRIGHT, setting), `${setting} ${panel}`).toEqual([]);
    }
    // a light code block in a dark look: the comment color reads on it, so it cannot lighten to read over the image
    const residual = { ...palette, '--d-code': '#ffffff', '--s-com': '#333333' };
    expect(short(residual, 'editor', BRIGHT, 'raiseDim')).toEqual(['--s-com']);
    expect(short(residual, 'editor', undefined, 'raiseDim')).toEqual([]);
  });
});

describe('panelWallpapers and wallpaperTokens with a header dim', () => {
  const SHA = 'e'.repeat(64);
  const palette = BUILTIN_PALETTES.dark;

  it('carries a header panel\'s header dim, from its span look or its own image, and none for a panel without a header', () => {
    const set = {
      span: { asset: SHA, panels: ['sidebar', 'chat', 'terminal'] as const, fit: 'fill' as const },
      spanLook: { sidebar: { dim: 0.85, blur: 0, headerDim: 0.9 }, chat: { dim: 0, blur: 0, headerDim: 0.85 }, terminal: { dim: 0.4, blur: 0 } },
      panels: { editor: { asset: SHA, fit: 'fill' as const, dim: 0.2, blur: 0, headerDim: 0.6 } },
    };
    const drawn = Object.fromEntries(panelWallpapers(set).map((wallpaper) => [wallpaper.panel, wallpaper]));
    expect(drawn['chat']!.headerDim).toBe(0.85);
    expect(drawn['editor']!.headerDim).toBe(0.6);
    expect(drawn['terminal']).not.toHaveProperty('headerDim');
    expect(drawn['sidebar']).not.toHaveProperty('headerDim');
  });

  it('paints a header token in its rgb at the alpha byte of its layer, and 00 without one', () => {
    const header = palette['--d-pane-chat-header']!.slice(0, 7);
    const tokenOf = (dim: number, headerDim?: number): string | undefined => wallpaperTokens(palette, [{ panel: 'chat', dim, ...(headerDim === undefined ? {} : { headerDim }) }], 1, 1)['--d-pane-chat-header'];
    expect(tokenOf(0, 0.85)).toBe(`${header}d9`);
    // (0.85 - 0.4) / 0.6 * 255 is 191.25, up to 192
    expect(tokenOf(0.4, 0.85)).toBe(`${header}c0`);
    expect(tokenOf(0.5, 0.4)).toBe(`${header}00`);
    expect(tokenOf(0.5)).toBe(`${header}00`);
    expect(wallpaperTokens({ ...palette, '--d-pane-editor-header': '#2a2232' }, [{ panel: 'editor', dim: 0, headerDim: 0.2 }], 1, 1)['--d-pane-editor-header']).toBe('#2a223233');
  });

  it('paints the same tokens as without a header dim when none lays a layer', () => {
    const plain = wallpaperTokens(palette, [{ panel: 'chat', dim: 0.3 }, { panel: 'sidebar', dim: 0.3 }], 0.8, 0.9);
    expect(plain).toEqual({
      '--d-surface-alpha': '0.8',
      '--d-strip-alpha': '0.9',
      '--d-pane-chat': `${palette['--d-pane-chat']!.slice(0, 7)}00`,
      '--d-pane-chat-header': `${palette['--d-pane-chat-header']!.slice(0, 7)}00`,
      '--d-pane-sidebar': `${palette['--d-pane-sidebar']!.slice(0, 7)}00`,
    });
    expect(wallpaperTokens(palette, [{ panel: 'chat', dim: 0.3, headerDim: 0.3 }, { panel: 'sidebar', dim: 0.3, headerDim: 0.9 }], 0.8, 0.9)).toEqual(plain);
  });
});
