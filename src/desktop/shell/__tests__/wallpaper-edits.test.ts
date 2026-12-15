import { describe, expect, it } from 'vitest';
import { BUILTIN_THEME } from '@shared/themes/builtin';
import type { AssetMeta, ThemeFile, WallpaperSet } from '@shared/themes/schema';
import type { WallpaperImport } from '@shared/themes/wallpapers';
import { placeImage, withLookForAll, withOwnLook, withoutOwnImage, withSpanLook } from '../overlay/theme-editor/wallpaper-edits';

// The Wallpapers section's pure edits: each changes only the panels it names.

const SHA = (n: number): string => n.toString(16).padStart(64, '0');
const still: AssetMeta = { kind: 'image', mime: 'image/png', bytes: 1024, width: 1920, height: 1080, license: {} };
const animated: AssetMeta = { kind: 'animated', mime: 'image/gif', bytes: 1024, width: 640, height: 360, frames: 24, license: {} };
const imported = (sha: string, asset: AssetMeta): WallpaperImport => ({ sha256: sha, asset, stats: { p10: 0, p90: 1, mean: 0.5 }, palette: { dark: BUILTIN_THEME.looks.dark!.colors, light: BUILTIN_THEME.looks.dark!.colors } });
const withSets = (sets: WallpaperSet[]): ThemeFile => ({ ...BUILTIN_THEME, looks: { dark: { ...BUILTIN_THEME.looks.dark!, wallpapers: sets } }, assets: { [SHA(1)]: still } });

describe('placeImage', () => {
  it('keeps each staying panel\'s stored look when the spanning image is replaced, also under a moving image, and starts a joining panel at the defaults', () => {
    const spanned: WallpaperSet = { span: { asset: SHA(1), panels: ['sidebar', 'chat'], fit: 'fit' }, spanLook: { sidebar: { dim: 0.2, blur: 20 }, chat: { dim: 0.8, blur: 2 } } };
    const next = placeImage(withSets([spanned]), { kind: 'dark', index: 0, at: { span: ['sidebar', 'chat', 'titlebar'] }, fit: 'fit' }, imported(SHA(2), animated));
    expect(next?.looks.dark?.wallpapers).toEqual([{
      span: { asset: SHA(2), panels: ['sidebar', 'chat', 'titlebar'], fit: 'fit' },
      spanLook: { sidebar: { dim: 0.2, blur: 20 }, chat: { dim: 0.8, blur: 2 }, titlebar: { dim: 0.55, blur: 4 } },
    }]);
  });

  it('starts every panel at the defaults when a set of own images switches to one spanning image', () => {
    const own: WallpaperSet = { panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.1, blur: 0 } } };
    const next = placeImage(withSets([own]), { kind: 'dark', index: 0, at: { span: ['sidebar', 'chat'] }, fit: 'fill' }, imported(SHA(2), still));
    expect(next?.looks.dark?.wallpapers).toEqual([{ span: { asset: SHA(2), panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.55, blur: 4 }, chat: { dim: 0.55, blur: 4 } } }]);
  });

  it('gives a panel with no image of its own the default look', () => {
    const next = placeImage(withSets([{}]), { kind: 'dark', index: 0, at: { panel: 'editor' }, fit: 'tile' }, imported(SHA(2), animated));
    expect(next?.looks.dark?.wallpapers).toEqual([{ panels: { editor: { asset: SHA(2), fit: 'tile', dim: 0.55, blur: 4 } } }]);
  });

  it('keeps the look a panel\'s own image has when the image arrives, its stored blur and header dim included', () => {
    const own: WallpaperSet = { panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.3, blur: 20, headerDim: 0.85 } } };
    const next = placeImage(withSets([own]), { kind: 'dark', index: 0, at: { panel: 'chat' }, fit: 'fill' }, imported(SHA(2), animated));
    expect(next?.looks.dark?.wallpapers).toEqual([{ panels: { chat: { asset: SHA(2), fit: 'fill', dim: 0.3, blur: 20, headerDim: 0.85 } } }]);
  });
});

describe('panel looks', () => {
  const set: WallpaperSet = {
    span: { asset: SHA(1), panels: ['sidebar', 'chat', 'editor'], fit: 'fill' },
    spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 20 } },
    panels: { terminal: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 3 } },
  };

  it('withSpanLook changes only the named panel, starting a panel with no entry at the defaults', () => {
    expect(withSpanLook(set, 'chat', { dim: 0.3 }).spanLook).toEqual({ sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.3, blur: 20 } });
    expect(withSpanLook(set, 'editor', { blur: 6 }).spanLook).toEqual({ sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 20 }, editor: { dim: 0.55, blur: 6 } });
  });

  it('withOwnLook changes only the named panel\'s own image, and nothing for a panel without one', () => {
    expect(withOwnLook(set, 'terminal', { blur: 24 }).panels).toEqual({ terminal: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 24 } });
    expect(withOwnLook(set, 'terminal', { dim: 0.1 }).panels).toEqual({ terminal: { asset: SHA(2), fit: 'fit', dim: 0.1, blur: 3 } });
    expect(withOwnLook(set, 'chat', { dim: 0.1 })).toBe(set);
  });

  it('withLookForAll copies one panel\'s stored dim and blur to every spanned panel, and leaves own images alone', () => {
    expect(withLookForAll(set, 'chat')).toEqual({ ...set, spanLook: { sidebar: { dim: 0.6, blur: 20 }, chat: { dim: 0.6, blur: 20 }, editor: { dim: 0.6, blur: 20 } } });
    expect(withLookForAll(set, 'editor').spanLook).toEqual({ sidebar: { dim: 0.55, blur: 4 }, chat: { dim: 0.55, blur: 4 }, editor: { dim: 0.55, blur: 4 } });
  });

  it('withoutOwnImage removes one panel\'s own image and keeps the span and the other own images', () => {
    const both: WallpaperSet = { ...set, panels: { ...set.panels, chat: { asset: SHA(3), fit: 'fill', dim: 0.1, blur: 0 } } };
    expect(withoutOwnImage(both, 'chat')).toEqual(set);
    expect(withoutOwnImage(set, 'terminal')).toEqual({ span: set.span, spanLook: set.spanLook });
    expect(withoutOwnImage(set, 'chat')).toBe(set);
  });
});

describe('header dim', () => {
  const set: WallpaperSet = {
    span: { asset: SHA(1), panels: ['sidebar', 'chat', 'editor', 'terminal'], fit: 'fill' },
    spanLook: { sidebar: { dim: 0.85, blur: 4 }, chat: { dim: 0, blur: 4, headerDim: 0.85 }, editor: { dim: 0.4, blur: 4 }, terminal: { dim: 0.4, blur: 4, headerDim: 0.6 } },
    panels: { editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 3, headerDim: 0.7 } },
  };

  it('withSpanLook sets one panel\'s header dim, and 0 or undefined removes the key', () => {
    expect(withSpanLook(set, 'editor', { headerDim: 0.5 }).spanLook).toEqual({ ...set.spanLook, editor: { dim: 0.4, blur: 4, headerDim: 0.5 } });
    expect(withSpanLook(set, 'chat', { headerDim: 0 }).spanLook).toEqual({ ...set.spanLook, chat: { dim: 0, blur: 4 } });
    expect(withSpanLook(set, 'chat', { headerDim: undefined }).spanLook).toEqual({ ...set.spanLook, chat: { dim: 0, blur: 4 } });
    expect(withSpanLook(set, 'chat', { dim: 0.1 }).spanLook!.chat).toEqual({ dim: 0.1, blur: 4, headerDim: 0.85 });
  });

  it('writes no header dim for the sidebar or the title bar, which have no header', () => {
    expect(withSpanLook(set, 'sidebar', { headerDim: 0.5 }).spanLook!.sidebar).toEqual({ dim: 0.85, blur: 4 });
    expect(withSpanLook(set, 'titlebar', { dim: 0.3, headerDim: 0.5 }).spanLook!.titlebar).toEqual({ dim: 0.3, blur: 4 });
    const own: WallpaperSet = { panels: { sidebar: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 3 } } };
    expect(withOwnLook(own, 'sidebar', { headerDim: 0.5 }).panels!.sidebar).toEqual({ asset: SHA(2), fit: 'fit', dim: 0.4, blur: 3 });
  });

  it('withOwnLook sets one own image\'s header dim, and 0 removes the key', () => {
    expect(withOwnLook(set, 'editor', { headerDim: 0.8 }).panels).toEqual({ editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 3, headerDim: 0.8 } });
    expect(withOwnLook(set, 'editor', { headerDim: 0 }).panels).toEqual({ editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 3 } });
  });

  it('withLookForAll from a header panel sets or removes the other header panels\' header dim, never the sidebar\'s', () => {
    expect(withLookForAll(set, 'chat').spanLook).toEqual({
      sidebar: { dim: 0, blur: 4 }, chat: { dim: 0, blur: 4, headerDim: 0.85 }, editor: { dim: 0, blur: 4, headerDim: 0.85 }, terminal: { dim: 0, blur: 4, headerDim: 0.85 },
    });
    expect(withLookForAll(set, 'editor').spanLook).toEqual({
      sidebar: { dim: 0.4, blur: 4 }, chat: { dim: 0.4, blur: 4 }, editor: { dim: 0.4, blur: 4 }, terminal: { dim: 0.4, blur: 4 },
    });
  });

  it('withLookForAll from a panel with no header leaves every header dim as it was', () => {
    expect(withLookForAll(set, 'sidebar').spanLook).toEqual({
      sidebar: { dim: 0.85, blur: 4 }, chat: { dim: 0.85, blur: 4, headerDim: 0.85 }, editor: { dim: 0.85, blur: 4 }, terminal: { dim: 0.85, blur: 4, headerDim: 0.6 },
    });
  });
});
