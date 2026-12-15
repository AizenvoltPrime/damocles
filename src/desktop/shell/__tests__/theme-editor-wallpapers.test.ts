// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref, shallowRef, type Component } from 'vue';
import SettingSelect from '@/components/settings/controls/SettingSelect.vue';
import { BUILTIN_THEME } from '@shared/themes/builtin';
import { lookPalette } from '@/components/theme/theme-view';
import { LOOK_SEEDS, type AssetMeta, type Look, type LookColors, type ThemeFile, type WallpaperSet } from '@shared/themes/schema';
import type { LookKind } from '@shared/themes/tokens';
import { contrastOverImage, MAX_WALLPAPER_SETS, paneColor, paneTexts, thumbUrl, type FlashRecord, type ImageStats, type WallpaperImport, type WallpaperPalette } from '@shared/themes/wallpapers';
import { shortTexts, wallpaperReading } from '@shared/themes/wallpaper-text';
import type { DamoclesOverlayApi, ThemeEditorImageResult } from '../../preload/overlay-channels';
import { createEditorImports, type EditorImports } from '../overlay/theme-editor/editor-imports';
import WallpaperLookRow from '../overlay/theme-editor/WallpaperLookRow.vue';
import WallpaperPanelMap from '../overlay/theme-editor/WallpaperPanelMap.vue';
import WallpapersSection, { type AppliedLooks } from '../overlay/theme-editor/WallpapersSection.vue';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi } from './fakes';

// The theme editor's Wallpapers section: one image per panel or one across chosen panels, with a fit and each panel's look; the look's
// wallpaper sets and how the window cycles them; a moving image's flash check; surface opacity; and Palette from wallpaper.

globalThis.ResizeObserver ??= FakeResizeObserver as unknown as typeof ResizeObserver;
const SHA = (n: number): string => n.toString(16).padStart(64, '0');
const still = (bytes = 2 * 1024 * 1024): AssetMeta => ({ kind: 'image', mime: 'image/png', bytes, width: 1920, height: 1080, license: {} });
const animated: AssetMeta = { kind: 'animated', mime: 'image/gif', bytes: 3 * 1024 * 1024, width: 640, height: 360, frames: 24, license: {} };
const STATS: ImageStats = { p10: 0.05, p90: 0.3, mean: 0.15 };
const PROPOSED: LookColors = { background: '#101418', panel: '#161b20', text: '#e1e6ec', accent: '#7cc4ff', success: '#5fbf7a', warning: '#d9b45a', danger: '#e0675c', info: '#6aa7e8' };
const PALETTE: WallpaperPalette = { dark: PROPOSED, light: { ...PROPOSED, background: '#f8fafc', panel: '#eef2f6', text: '#161b20' } };

const LOOK = BUILTIN_THEME.looks.dark!;
const theme = (look: Partial<Look> = {}, assets: ThemeFile['assets'] = {}): ThemeFile => {
  const draft: ThemeFile = { ...BUILTIN_THEME, id: '0b7c5a52-3a8e-4c56-9a43-2f1d8e6b9c10', name: 'Dusk', looks: { dark: { ...LOOK, ...look } } };
  return Object.keys(assets).length > 0 ? { ...draft, assets } : draft;
};
const ownImage = (n: number, extra: Partial<WallpaperSet> = {}): WallpaperSet => ({ panels: { chat: { asset: SHA(n), fit: 'fill', dim: 0.55, blur: 4 } }, ...extra });

interface Harness {
  readonly wrapper: VueWrapper;
  readonly imports: EditorImports;
  readonly kind: { value: LookKind };
  readonly look: () => Look;
  readonly draft: () => ThemeFile;
  readonly setIndex: () => number;
  readonly updates: ThemeFile[];
}

const mounted: VueWrapper[] = [];
// The section as the editor holds it: each update replaces the draft, and the set being edited and Apply to all panels' Undo
// follow update:setIndex and update:applied.
function section(start: ThemeFile, options: { known?: Record<string, { stats: ImageStats; palette?: WallpaperPalette; flash?: FlashRecord }>; readOnly?: boolean; api?: DamoclesOverlayApi; contrast?: 'raiseDim' | 'warn' } = {}): Harness {
  const api = options.api ?? fakeOverlayApi();
  const draft = ref(start);
  const setIndex = ref(0);
  const applied = shallowRef<AppliedLooks | null>(null);
  const kind = ref<LookKind>('dark');
  const updates: ThemeFile[] = [];
  const edit = (next: ThemeFile): void => {
    updates.push(next);
    draft.value = next;
  };
  // the editor owns the imports: an import's answer edits the draft as it is then, through the editor
  const imports = createEditorImports({ api, sessionId: () => 7, draft: () => draft.value, edit, t: shellI18n.global.t });
  const Host = defineComponent({
    setup: () => () => h(WallpapersSection, {
      imports, draft: draft.value, kind: kind.value, readOnly: options.readOnly ?? false, setIndex: setIndex.value, known: options.known ?? {}, contrast: options.contrast ?? 'raiseDim',
      nextShortcut: 'Ctrl+Alt+Shift+.', applied: applied.value,
      onUpdate: edit,
      'onUpdate:setIndex': (next: number) => {
        setIndex.value = next;
      },
      'onUpdate:applied': (next: AppliedLooks) => {
        applied.value = next;
      },
    }),
  });
  const wrapper = mount(Host, { global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return { wrapper, imports, kind, look: () => draft.value.looks.dark!, draft: () => draft.value, setIndex: () => setIndex.value, updates };
}

const button = (wrapper: VueWrapper, name: string) => wrapper.findAll('button').find((candidate) => (candidate.attributes('aria-label') ?? candidate.text()) === name)!;
const radio = (wrapper: VueWrapper, group: string, name: string) => wrapper.get(`[role="radiogroup"][aria-label="${group}"]`).findAll('[role="radio"]').find((candidate) => candidate.text() === name)!;
const slider = (wrapper: VueWrapper, label: string) => wrapper.get<HTMLInputElement>(`input[type="range"][aria-label="${label}"]`);
async function slide(wrapper: VueWrapper, label: string, value: number): Promise<void> {
  const input = slider(wrapper, label);
  input.element.value = String(value);
  await input.trigger('change');
}
const cell = (wrapper: VueWrapper, panel: string) => wrapper.get(`[data-testid="wallpaper-panel-map"] [data-panel="${panel}"]`);
const row = (wrapper: VueWrapper, panel: string) => wrapper.get(`[data-testid="wallpaper-look-row"][data-panel="${panel}"]`);
const rowPanels = (wrapper: VueWrapper): string[] => wrapper.findAll('[data-testid="wallpaper-look-row"]').map((candidate) => candidate.attributes('data-panel')!);
const imported = (sha: string, asset: AssetMeta = still(), flash?: FlashRecord): { ok: true; image: WallpaperImport; name: string } => ({ ok: true, image: { sha256: sha, asset, stats: STATS, palette: PALETTE, ...(flash ? { flash } : {}) }, name: 'dunes.png' });
// an import main answers when the test says so
function deferredImport(api: DamoclesOverlayApi): (result: ThemeEditorImageResult) => void {
  let answer!: (result: ThemeEditorImageResult) => void;
  vi.mocked(api.themeEditor.importImageFile).mockImplementation(() => new Promise((resolve) => {
    answer = resolve;
  }));
  return (result) => answer(result);
}

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the panel map', () => {
  it('draws the five panels, each named with whether it has an image and showing its thumbnail, and reports a toggle', async () => {
    const wrapper = mount(WallpaperPanelMap, { props: { pressed: ['chat'], images: { chat: SHA(1) }, disabled: false, describedBy: 'desc' }, global: { plugins: [shellI18n] } });
    mounted.push(wrapper);
    const map = wrapper.get('[data-testid="wallpaper-panel-map"]');
    expect(map.attributes()).toMatchObject({ role: 'group', 'aria-label': 'Panel', 'aria-describedby': 'desc' });
    expect(map.findAll('button').map((candidate) => candidate.attributes('aria-label'))).toEqual([
      'Title bar, no image', 'Sidebar, no image', 'Chat, has an image', 'Editor, no image', 'Terminal, no image',
    ]);
    expect(cell(wrapper, 'chat').attributes('aria-pressed')).toBe('true');
    expect(cell(wrapper, 'editor').attributes('aria-pressed')).toBe('false');
    expect((cell(wrapper, 'chat').element as HTMLElement).style.backgroundImage).toContain(thumbUrl(SHA(1)));
    expect((cell(wrapper, 'editor').element as HTMLElement).style.backgroundImage).toBe('');
    await cell(wrapper, 'terminal').trigger('click');
    expect(wrapper.emitted('toggle')).toEqual([['terminal']]);

    await wrapper.setProps({ disabled: true });
    expect(map.findAll('button').every((candidate) => candidate.attributes('disabled') !== undefined)).toBe(true);
  });
});

describe('one image per panel', () => {
  it('picks the panel to edit on the map and gives it the chosen image at the default fit, dim and blur', async () => {
    const api = fakeOverlayApi();
    vi.mocked(api.themeEditor.importImageFile).mockResolvedValue(imported(SHA(2)));
    const { wrapper, look, draft } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: still() }), { api });
    await flushPromises();
    expect(radio(wrapper, 'Wallpaper', 'One image per panel').attributes('aria-checked')).toBe('true');
    expect(wrapper.get('#theme-wallpaper-target').text()).toBe('Chat');

    await cell(wrapper, 'editor').trigger('click');
    expect(wrapper.get('#theme-wallpaper-target').text()).toBe('Editor');
    expect(cell(wrapper, 'editor').attributes('aria-pressed')).toBe('true');
    expect(wrapper.text()).toContain('No image');
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();

    expect(api.themeEditor.importImageFile).toHaveBeenCalledWith(7);
    expect(look().wallpapers).toEqual([{ panels: { chat: ownImage(1).panels!.chat, editor: { asset: SHA(2), fit: 'fill', dim: 0.55, blur: 4 } } }]);
    expect(draft().assets).toEqual({ [SHA(1)]: still(), [SHA(2)]: still() });
    expect(wrapper.text()).toContain('dunes.png');
    expect(wrapper.text()).toContain('1920 × 1080 · 2.0 MB · still');
  });

  it('sets fit, dim and blur of the edited panel alone, capping a moving image\'s blur at 8 px', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.55, blur: 20 }, editor: { asset: SHA(2), fit: 'fill', dim: 0.55, blur: 4 } } }] }, { [SHA(1)]: still(), [SHA(2)]: animated }));
    await flushPromises();

    await radio(wrapper, 'Fit', 'Tile').trigger('click');
    await slide(wrapper, 'Chat dim', 0.3);
    await slide(wrapper, 'Chat blur', 12);
    expect(look().wallpapers![0]!.panels!.chat).toEqual({ asset: SHA(1), fit: 'tile', dim: 0.3, blur: 12 });
    expect(slider(wrapper, 'Chat blur').attributes('max')).toBe('24');

    await cell(wrapper, 'editor').trigger('click');
    expect(slider(wrapper, 'Editor blur').attributes('max')).toBe('8');
    expect(wrapper.text()).toContain('Moving');
    await slide(wrapper, 'Editor dim', 0.7);
    expect(look().wallpapers![0]!.panels).toEqual({
      chat: { asset: SHA(1), fit: 'tile', dim: 0.3, blur: 12 },
      editor: { asset: SHA(2), fit: 'fill', dim: 0.7, blur: 4 },
    });
  });

  it('removes the edited panel\'s image, dropping a wallpaper asset no look names any more', async () => {
    const { wrapper, look, draft } = section(theme({ wallpapers: [{ panels: { chat: ownImage(1).panels!.chat!, editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } } }] }, { [SHA(1)]: still(), [SHA(2)]: still() }));
    await flushPromises();
    await button(wrapper, 'Remove image').trigger('click');
    expect(look().wallpapers).toEqual([{ panels: { editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } } }]);
    expect(draft().assets).toEqual({ [SHA(2)]: still() });
  });

  it('puts an image that arrives late on the panel it was chosen for, in the draft as it is then, and nowhere once its set is gone', async () => {
    const api = fakeOverlayApi();
    const answer = deferredImport(api);
    const { wrapper, look } = section(theme({ wallpapers: [ownImage(1, { name: 'A' }), ownImage(2, { name: 'B' })] }, { [SHA(1)]: still(), [SHA(2)]: still() }), { api });
    await flushPromises();
    await cell(wrapper, 'editor').trigger('click');
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    // while the file dialog is open the user picks another panel and changes the chat panel's dim
    await cell(wrapper, 'terminal').trigger('click');
    await cell(wrapper, 'chat').trigger('click');
    await slide(wrapper, 'Chat dim', 0.3);
    answer(imported(SHA(5)));
    await flushPromises();
    expect(look().wallpapers![0]!.panels).toEqual({ chat: { asset: SHA(1), fit: 'fill', dim: 0.3, blur: 4 }, editor: { asset: SHA(5), fit: 'fill', dim: 0.55, blur: 4 } });

    // chosen for the second set, which is removed before the image arrives
    await button(wrapper, 'Edit B').trigger('click');
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await button(wrapper, 'Remove B').trigger('click');
    const before = look().wallpapers;
    answer(imported(SHA(6)));
    await flushPromises();
    expect(look().wallpapers).toEqual(before);
  });

  it('keeps the look changes made to the panel while its file dialog is open', async () => {
    const api = fakeOverlayApi();
    const answer = deferredImport(api);
    const { wrapper, look } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: still() }), { api });
    await flushPromises();
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await slide(wrapper, 'Chat dim', 0.3);
    await slide(wrapper, 'Chat header dim', 0.9);
    answer(imported(SHA(5)));
    await flushPromises();
    expect(look().wallpapers![0]!.panels).toEqual({ chat: { asset: SHA(5), fit: 'fill', dim: 0.3, blur: 4, headerDim: 0.9 } });
  });

  it('says in its own words that an import or an allowance main rejected failed, and shows main\'s reason for one it refused', async () => {
    const api = fakeOverlayApi();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(api.themeEditor.importImageFile).mockRejectedValueOnce(new Error("Error invoking remote method 'damocles:theme-editor:import-image-file': Error: Rejected"));
    const flagged: FlashRecord = { flagged: true, atMs: 59_960, kind: 'general' };
    const { wrapper } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: animated }), { api, known: { [SHA(1)]: { stats: STATS, flash: flagged } } });
    await flushPromises();
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Damocles could not do that. Try again.');
    expect(wrapper.get('[data-testid="wallpaper-choose"]').attributes('disabled')).toBeUndefined();

    vi.mocked(api.themeEditor.importImageFile).mockResolvedValueOnce({ ok: false, error: 'This image is larger than 20 MB.' });
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('This image is larger than 20 MB.');

    vi.mocked(api.themeEditor.allowFlash).mockRejectedValueOnce(new Error('Rejected'));
    await wrapper.get('[data-testid="wallpaper-allow-flashing"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Damocles could not do that. Try again.');
    expect(wrapper.get('[data-testid="wallpaper-allow-flashing"]').attributes('disabled')).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('shows a moving image\'s flash check: how far it is while it runs, blocked with the time, allowed here, or not checked yet', async () => {
    const api = fakeOverlayApi();
    const answer = deferredImport(api);
    const flagged: FlashRecord = { flagged: true, atMs: 59_960, kind: 'general' };
    const { wrapper, imports } = section(theme({ wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.55, blur: 4 }, editor: { asset: SHA(2), fit: 'fill', dim: 0.55, blur: 4 } } }] }, { [SHA(1)]: animated, [SHA(2)]: animated }), { api });
    await flushPromises();
    // the saved theme's image has no check on this computer yet
    expect(wrapper.text()).toContain('Not checked for flashing yet, so it shows its still frame.');

    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    expect(wrapper.find('[data-testid="wallpaper-flash-progress"]').exists()).toBe(false);
    imports.progress(0.42);
    await flushPromises();
    expect(wrapper.get('[data-testid="wallpaper-flash-progress"]').text()).toBe('Checking every frame for flashing… 42%');
    answer(imported(SHA(7), animated, flagged));
    await flushPromises();
    expect(wrapper.find('[data-testid="wallpaper-flash-progress"]').exists()).toBe(false);
    const blocked = wrapper.get('[data-testid="wallpaper-flash-blocked"]');
    expect(blocked.text()).toContain('Blocked: flashes');
    // 59.96 s rounds to the next minute, never to 0:60.0
    expect(blocked.text()).toContain('from 1:00.0');

    vi.mocked(api.themeEditor.allowFlash).mockResolvedValue({ ok: true, flash: { ...flagged, allowed: true } });
    await wrapper.get('[data-testid="wallpaper-allow-flashing"]').trigger('click');
    await flushPromises();
    expect(api.themeEditor.allowFlash).toHaveBeenCalledWith(7, SHA(7));
    expect(wrapper.find('[data-testid="wallpaper-flash-blocked"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="wallpaper-flash-allowed"]').text()).toBe('Flashing is allowed for this file on this computer. Reduce motion still pauses it.');
  });

  it('names how plain text reads over the image, and the dim the window raises it to', async () => {
    const { wrapper } = section(theme({ wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0, blur: 0 } } }] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats: { p10: 0.2, p90: 0.95, mean: 0.6 } } } });
    await flushPromises();
    expect(wrapper.get('[data-testid="wallpaper-readability"]').text()).toMatch(/^Plain text would read at [\d.]+:1, so the window dims this image to \d+% to keep it at 4\.5:1\.$/);
  });
});

describe('how text reads over the image', () => {
  // stats under which the chat's plain text over its surface reads at a ratio just below 4.5:1 with no dim
  const justBelow = (): { stats: ImageStats; ratio: number } => {
    const palette = lookPalette(theme(), 'dark')!;
    const surface = paneColor(palette, 'chat');
    for (let p90 = 0; p90 <= 1; p90 += 0.0005) {
      const stats = { p10: 0, p90, mean: p90 / 2 };
      const ratio = contrastOverImage(paneTexts(palette, 'chat'), surface, 0, stats);
      if (ratio < 4.5 && ratio >= 4.45) return { stats, ratio };
    }
    throw new Error('no stats give a ratio between 4.45 and 4.5');
  };

  it('rounds a ratio down, so one just below 4.5:1 never reads as 4.5:1, and writes numbers as the language does', async () => {
    const { stats, ratio } = justBelow();
    expect(ratio.toFixed(1)).toBe('4.5');
    const { wrapper } = section(theme({ wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0, blur: 0 } } }] }, { [SHA(1)]: still(2.5 * 1024 * 1024) }), { known: { [SHA(1)]: { stats } }, contrast: 'warn' });
    await flushPromises();
    expect(wrapper.get('[data-testid="wallpaper-readability"]').text()).toBe('Plain text reads at 4.4:1 over this image, below 4.5:1. Raise the dim, or let Text over wallpapers raise it for you.');
    expect(slider(wrapper, 'Chat blur').attributes('aria-valuetext')).toBe('0 px');

    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(wrapper.get('[data-testid="wallpaper-readability"]').text()).toContain('με αντίθεση 4,4:1 πάνω στην εικόνα, κάτω από 4,5:1.');
    expect(wrapper.text()).toContain('1920 × 1080 · 2,5 MB · στατική');
  });

  it('reads the chat\'s status strip colors a look sets weaker than muted', async () => {
    const { stats } = justBelow();
    const ratioOf = async (look: Partial<Look>): Promise<number> => {
      const { wrapper } = section(theme({ ...look, wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0, blur: 0 } } }] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats } }, contrast: 'warn' });
      await flushPromises();
      return Number(/reads at ([\d.]+):1/.exec(wrapper.get('[data-testid="wallpaper-readability"]').text())![1]);
    };
    const faint = lookPalette(theme(), 'dark')!['--d-faint']!;
    expect(await ratioOf({ tokens: { ...LOOK.tokens, '--d-status-value': faint } })).toBeLessThan(await ratioOf({}));
  });

  it('says under the readability line how many text colors Advanced overrides hold below plain text, and nothing without such overrides', async () => {
    const stats: ImageStats = { p10: 0.35, p90: 0.85, mean: 0.6 };
    const noteOf = async (look: Partial<Look>) => {
      const { wrapper } = section(theme({ ...look, wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.2, blur: 0 } } }] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats } } });
      await flushPromises();
      return row(wrapper, 'chat');
    };
    expect((await noteOf({})).find('[data-testid="wallpaper-text-short"]').exists()).toBe(false);
    // a light code block in a dark look: the comment color reads on it, so it cannot lighten to read over the image
    const tokens = { ...LOOK.tokens, '--d-code': '#ffffff', '--s-com': '#333333' };
    const shown = lookPalette(theme({ tokens }), 'dark')!;
    const short = shortTexts(shown, 'dark', 'chat', wallpaperReading(shown, { panel: 'chat', dim: 0.2 }, stats, 'raiseDim'), stats);
    expect(short).toContain('--s-com');
    const chat = await noteOf({ tokens });
    const lines = chat.findAll('[data-testid="wallpaper-row-notes"] > p').map((line) => line.attributes('data-testid'));
    expect(lines.indexOf('wallpaper-text-short')).toBe(lines.indexOf('wallpaper-readability') + 1);
    expect(chat.get('[data-testid="wallpaper-text-short"]').text()).toBe(short.length === 1
      ? '1 text color reads below plain text over this image because Advanced overrides hold it. Raise the dim or change those overrides.'
      : `${short.length} text colors read below plain text over this image because Advanced overrides hold them. Raise the dim or change those overrides.`);
  });

  it('reads text over the dim in the chat pane\'s color a look sets', async () => {
    const stats: ImageStats = { p10: 0.35, p90: 0.85, mean: 0.6 };
    const ratioOf = async (look: Partial<Look>): Promise<string> => {
      const { wrapper } = section(theme({ ...look, wallpapers: [{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.5, blur: 0 } } }] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats } }, contrast: 'warn' });
      await flushPromises();
      return /reads at ([\d.]+):1/.exec(wrapper.get('[data-testid="wallpaper-readability"]').text())![1]!;
    };
    const pane = '#1e2630';
    const tokens = { ...LOOK.tokens, '--d-pane-chat': pane };
    const palette = lookPalette(theme({ tokens }), 'dark')!;
    const expected = Math.floor(contrastOverImage(paneTexts(palette, 'chat'), pane, 0.5, stats) * 10) / 10;
    expect(await ratioOf({ tokens })).toBe(expected.toFixed(1));
    expect(await ratioOf({})).not.toBe(expected.toFixed(1));
  });
});

describe('one image across panels', () => {
  it('moves one panel\'s dim and leaves every other panel\'s look as it was', async () => {
    const spanned: WallpaperSet = { span: { asset: SHA(1), panels: ['sidebar', 'chat', 'editor'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 10 }, editor: { dim: 0.85, blur: 0 } } };
    const { wrapper, look } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }));
    await flushPromises();
    await slide(wrapper, 'Sidebar dim', 0.3);
    expect(look().wallpapers![0]!.spanLook).toEqual({ sidebar: { dim: 0.3, blur: 2 }, chat: { dim: 0.6, blur: 10 }, editor: { dim: 0.85, blur: 0 } });
  });

  it('keeps the panels\' own images and each panel\'s own dim and blur in a set that has both, and removes only the spanning image', async () => {
    const mixed: WallpaperSet = {
      name: 'Mixed',
      span: { asset: SHA(1), panels: ['sidebar', 'chat'], fit: 'fill' },
      spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 10 } },
      panels: { editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } },
    };
    const { wrapper, look, draft } = section(theme({ wallpapers: [mixed] }, { [SHA(1)]: still(), [SHA(2)]: still() }));
    await flushPromises();
    expect(radio(wrapper, 'Wallpaper', 'One image across panels').attributes('aria-checked')).toBe('true');
    await slide(wrapper, 'Chat blur', 6);
    expect(look().wallpapers![0]).toEqual({ ...mixed, spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 6 } } });
    // a panel that joins the span starts at the defaults, and the others keep theirs
    await cell(wrapper, 'titlebar').trigger('click');
    expect(look().wallpapers![0]!.spanLook).toEqual({ sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 6 }, titlebar: { dim: 0.55, blur: 4 } });
    expect(rowPanels(wrapper)).toEqual(['sidebar', 'chat', 'titlebar']);
    expect(look().wallpapers![0]!.panels).toEqual(mixed.panels);

    await button(wrapper, 'Remove image').trigger('click');
    expect(look().wallpapers).toEqual([{ name: 'Mixed', panels: mixed.panels }]);
    expect(draft().assets).toEqual({ [SHA(2)]: still() });
    expect(radio(wrapper, 'Wallpaper', 'One image per panel').attributes('aria-checked')).toBe('true');
  });

  it('replaces the spanning image of a set that has both without touching the panels\' own images', async () => {
    const api = fakeOverlayApi();
    vi.mocked(api.themeEditor.importImageFile).mockResolvedValue(imported(SHA(3)));
    const mixed: WallpaperSet = { span: { asset: SHA(1), panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.2, blur: 2 } }, panels: { editor: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } } };
    const { wrapper, look } = section(theme({ wallpapers: [mixed] }, { [SHA(1)]: still(), [SHA(2)]: still() }), { api });
    await flushPromises();
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    expect(look().wallpapers![0]).toEqual({ ...mixed, span: { ...mixed.span!, asset: SHA(3) } });
  });

  it('forgets a span chosen before its image when the other look shows', async () => {
    const start = theme();
    const { wrapper, kind } = section({ ...start, looks: { dark: start.looks.dark!, light: BUILTIN_THEME.looks.light! } });
    await flushPromises();
    await radio(wrapper, 'Wallpaper', 'One image across panels').trigger('click');
    expect(radio(wrapper, 'Wallpaper', 'One image across panels').attributes('aria-checked')).toBe('true');
    kind.value = 'light';
    await flushPromises();
    expect(radio(wrapper, 'Wallpaper', 'None').attributes('aria-checked')).toBe('true');
    expect(wrapper.find('[data-testid="wallpaper-panel-map"]').exists()).toBe(false);
  });

  it('spans the chosen panels: the map picks them, then the image covers them all with one fit and each panel\'s own look', async () => {
    const api = fakeOverlayApi();
    vi.mocked(api.themeEditor.importImageFile).mockResolvedValue(imported(SHA(3)));
    const { wrapper, look, draft } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: still() }), { api });
    await flushPromises();

    await radio(wrapper, 'Wallpaper', 'One image across panels').trigger('click');
    expect(wrapper.text()).toContain('Choose the panels the image spans.');
    expect(['sidebar', 'chat'].map((panel) => cell(wrapper, panel).attributes('aria-pressed'))).toEqual(['true', 'true']);
    await cell(wrapper, 'titlebar').trigger('click');
    await cell(wrapper, 'sidebar').trigger('click');
    expect(wrapper.get('#theme-wallpaper-target').text()).toBe('Across Chat, Title bar');

    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    expect(look().wallpapers).toEqual([{ span: { asset: SHA(3), panels: ['chat', 'titlebar'], fit: 'fill' }, spanLook: { chat: { dim: 0.55, blur: 4 }, titlebar: { dim: 0.55, blur: 4 } } }]);
    expect(draft().assets).toEqual({ [SHA(3)]: still() });

    await radio(wrapper, 'Fit', 'Center').trigger('click');
    await slide(wrapper, 'Chat dim', 0.25);
    await cell(wrapper, 'editor').trigger('click');
    expect(look().wallpapers).toEqual([{ span: { asset: SHA(3), panels: ['chat', 'editor', 'titlebar'], fit: 'center' }, spanLook: { chat: { dim: 0.25, blur: 4 }, editor: { dim: 0.55, blur: 4 }, titlebar: { dim: 0.55, blur: 4 } } }]);
    expect(['chat', 'editor', 'titlebar'].map((panel) => cell(wrapper, panel).attributes('aria-label'))).toEqual(['Chat, has an image', 'Editor, has an image', 'Title bar, has an image']);

    // the last spanned panel stays: a span covers at least one
    await cell(wrapper, 'chat').trigger('click');
    await cell(wrapper, 'editor').trigger('click');
    await cell(wrapper, 'titlebar').trigger('click');
    expect(look().wallpapers![0]!.span!.panels).toEqual(['titlebar']);

    await radio(wrapper, 'Wallpaper', 'None').trigger('click');
    expect(look().wallpapers).toBeUndefined();
    expect(draft().assets).toBeUndefined();
  });
});

describe('panel look', () => {
  const spanned: WallpaperSet = {
    name: 'Spanned',
    span: { asset: SHA(1), panels: ['sidebar', 'chat', 'editor'], fit: 'fill' },
    spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 10 }, editor: { dim: 0.85, blur: 0 } },
    panels: { terminal: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } },
  };
  const stats: ImageStats = { p10: 0.2, p90: 0.95, mean: 0.6 };

  it('shows one row per spanned panel with that panel\'s own dim and blur, and how its own plain text reads', async () => {
    const { wrapper } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still(), [SHA(2)]: still() }), { known: { [SHA(1)]: { stats } }, contrast: 'warn' });
    await flushPromises();
    expect(wrapper.get('#theme-wallpaper-looks').text()).toBe('Panel look');
    expect(rowPanels(wrapper)).toEqual(['sidebar', 'chat', 'editor']);
    expect(document.getElementById(row(wrapper, 'chat').attributes('aria-labelledby')!)?.textContent).toBe('Chat');
    expect(['Sidebar', 'Chat', 'Editor'].map((name) => [slider(wrapper, `${name} dim`), slider(wrapper, `${name} blur`)].map((input) => input.attributes('aria-valuetext')))).toEqual([['20%', '2 px'], ['60%', '10 px'], ['85%', '0 px']]);
    const palette = lookPalette(theme(), 'dark')!;
    for (const [panel, dim] of [['sidebar', 0.2], ['chat', 0.6], ['editor', 0.85]] as const) {
      const ratio = wallpaperReading(palette, { panel, dim }, stats, 'warn').ratio!;
      expect(row(wrapper, panel).get('[data-testid="wallpaper-readability"]').text(), panel).toContain(`reads at ${(Math.floor(ratio * 10) / 10).toFixed(1)}:1`);
    }
  });

  it('copies one panel\'s dim and blur to every other spanned panel on Apply to all panels, and changes nothing else', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still(), [SHA(2)]: still() }));
    await flushPromises();
    const apply = row(wrapper, 'chat').get('[data-testid="wallpaper-apply-all"]');
    expect(apply.text()).toBe('Apply to all panels');
    expect(document.getElementById(apply.attributes('aria-describedby')!)?.textContent).toBe('Apply the Chat look to every spanned panel');
    await apply.trigger('click');
    expect(look().wallpapers![0]).toEqual({ ...spanned, spanLook: { sidebar: { dim: 0.6, blur: 10 }, chat: { dim: 0.6, blur: 10 }, editor: { dim: 0.6, blur: 10 } } });
  });

  it('shows no panel look before the span has an image, and no Apply to all panels on a span of one panel', async () => {
    const { wrapper } = section(theme());
    await flushPromises();
    await radio(wrapper, 'Wallpaper', 'One image across panels').trigger('click');
    expect(wrapper.find('[data-testid="wallpaper-looks"]').exists()).toBe(false);

    const one = section(theme({ wallpapers: [{ span: { asset: SHA(1), panels: ['chat'], fit: 'fill' }, spanLook: { chat: { dim: 0.3, blur: 0 } } }] }, { [SHA(1)]: still() }));
    await flushPromises();
    expect(rowPanels(one.wrapper)).toEqual(['chat']);
    expect(one.wrapper.find('[data-testid="wallpaper-apply-all"]').exists()).toBe(false);
  });

  it('names a spanned panel that shows its own image, and edits its look under the span, not its own image\'s', async () => {
    const mixed: WallpaperSet = { span: { asset: SHA(1), panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 10 } }, panels: { chat: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } } };
    const { wrapper, look } = section(theme({ wallpapers: [mixed] }, { [SHA(1)]: still(), [SHA(2)]: still() }), { known: { [SHA(1)]: { stats } } });
    await flushPromises();
    expect(row(wrapper, 'chat').text()).toContain('Chat shows its own image; this look applies once it is removed.');
    expect(row(wrapper, 'chat').find('[data-testid="wallpaper-readability"]').exists()).toBe(false);
    expect(row(wrapper, 'sidebar').find('[data-testid="wallpaper-readability"]').exists()).toBe(true);
    await slide(wrapper, 'Chat dim', 0.3);
    expect(look().wallpapers![0]).toEqual({ ...mixed, spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.3, blur: 10 } } });
  });

  it('removes a spanned panel\'s own image from its row and keeps the span, so the row\'s look applies at once', async () => {
    const mixed: WallpaperSet = { span: { asset: SHA(1), panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: { sidebar: { dim: 0.2, blur: 2 }, chat: { dim: 0.6, blur: 10 } }, panels: { chat: { asset: SHA(2), fit: 'fit', dim: 0.4, blur: 0 } } };
    const { wrapper, look, draft } = section(theme({ wallpapers: [mixed] }, { [SHA(1)]: still(), [SHA(2)]: still() }), { known: { [SHA(1)]: { stats } } });
    await flushPromises();
    const notes = row(wrapper, 'chat').get('[data-testid="wallpaper-row-notes"]');
    expect(notes.text()).toBe('');
    const remove = row(wrapper, 'chat').get('[data-testid="wallpaper-remove-own"]');
    expect(remove.text()).toBe('Remove its own image');
    expect(remove.attributes('aria-label')).toBe('Remove its own image from Chat');
    expect(row(wrapper, 'sidebar').find('[data-testid="wallpaper-remove-own"]').exists()).toBe(false);

    await remove.trigger('click');
    expect(look().wallpapers).toEqual([{ span: mixed.span, spanLook: mixed.spanLook }]);
    expect(draft().assets).toEqual({ [SHA(1)]: still() });
    expect(row(wrapper, 'chat').text()).not.toContain('shows its own image');
    // the same live region, mounted before the note it now holds
    expect(row(wrapper, 'chat').get('[data-testid="wallpaper-row-notes"]').element).toBe(notes.element);
    expect(notes.find('[data-testid="wallpaper-readability"]').exists()).toBe(true);
  });

  it('stores the blur chosen under a moving image, shows it at most 8 px, and shows it again over a still image', async () => {
    const api = fakeOverlayApi();
    vi.mocked(api.themeEditor.importImageFile).mockResolvedValueOnce(imported(SHA(3), animated)).mockResolvedValueOnce(imported(SHA(4)));
    const blurred: WallpaperSet = { ...spanned, spanLook: { ...spanned.spanLook, chat: { dim: 0.6, blur: 20 } } };
    const { wrapper, look } = section(theme({ wallpapers: [blurred] }, { [SHA(1)]: animated, [SHA(2)]: still() }), { api });
    await flushPromises();
    expect(slider(wrapper, 'Chat blur').attributes('aria-valuetext')).toBe('8 px');
    await slide(wrapper, 'Chat dim', 0.3);
    expect(look().wallpapers![0]!.spanLook!.chat).toEqual({ dim: 0.3, blur: 20 });
    await row(wrapper, 'chat').get('[data-testid="wallpaper-apply-all"]').trigger('click');
    expect(look().wallpapers![0]!.spanLook).toEqual({ sidebar: { dim: 0.3, blur: 20 }, chat: { dim: 0.3, blur: 20 }, editor: { dim: 0.3, blur: 20 } });

    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    expect(look().wallpapers![0]!.spanLook!.chat).toEqual({ dim: 0.3, blur: 20 });
    expect(slider(wrapper, 'Chat blur').attributes('aria-valuetext')).toBe('8 px');
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    expect(look().wallpapers![0]!.span!.asset).toBe(SHA(4));
    expect(slider(wrapper, 'Chat blur').attributes('aria-valuetext')).toBe('20 px');
  });

  it('undoes Apply to all panels until the next edit', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still(), [SHA(2)]: still() }));
    await flushPromises();
    const status = (): string => wrapper.get('[data-testid="wallpaper-apply-undo"]').text();
    expect(wrapper.get('[data-testid="wallpaper-apply-undo"]').attributes('role')).toBe('status');
    expect(status()).toBe('');

    await row(wrapper, 'chat').get('[data-testid="wallpaper-apply-all"]').trigger('click');
    expect(status()).toBe('Applied the Chat look to every spanned panel. Undo');
    await button(wrapper, 'Undo').trigger('click');
    expect(look().wallpapers![0]).toEqual(spanned);
    expect(status()).toBe('The spanned panels\' looks are back.');

    await row(wrapper, 'editor').get('[data-testid="wallpaper-apply-all"]').trigger('click');
    expect(status()).toBe('Applied the Editor look to every spanned panel. Undo');
    await slide(wrapper, 'Sidebar dim', 0.1);
    expect(status()).toBe('');
  });

  it('caps every row\'s blur at 8 px under a moving spanning image', async () => {
    const { wrapper } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: animated, [SHA(2)]: still() }));
    await flushPromises();
    expect(['Sidebar', 'Chat', 'Editor'].map((name) => slider(wrapper, `${name} blur`).attributes('max'))).toEqual(['8', '8', '8']);
  });

  it('emits nothing from a read-only row', async () => {
    const wrapper = mount(WallpaperLookRow, { props: { panel: 'chat', look: { dim: 0.5, blur: 4 }, maxBlur: 24, readOnly: true, applyAll: true, ownImage: true }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    expect(slider(wrapper, 'Chat dim').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="wallpaper-apply-all"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="wallpaper-remove-own"]').attributes('disabled')).toBeDefined();
    await slide(wrapper, 'Chat dim', 0.2);
    await slide(wrapper, 'Chat blur', 9);
    wrapper.get('[data-testid="wallpaper-apply-all"]').element.dispatchEvent(new MouseEvent('click'));
    wrapper.get('[data-testid="wallpaper-remove-own"]').element.dispatchEvent(new MouseEvent('click'));
    expect(wrapper.emitted()).not.toHaveProperty('change');
    expect(wrapper.emitted()).not.toHaveProperty('applyAll');
    expect(wrapper.emitted()).not.toHaveProperty('removeOwn');
  });
});

describe('header dim', () => {
  const spanned: WallpaperSet = {
    span: { asset: SHA(1), panels: ['sidebar', 'titlebar', 'chat', 'editor', 'terminal'], fit: 'fill' },
    spanLook: { sidebar: { dim: 0.85, blur: 4 }, titlebar: { dim: 0.85, blur: 4 }, chat: { dim: 0, blur: 4, headerDim: 0.85 }, editor: { dim: 0.4, blur: 4 }, terminal: { dim: 0.4, blur: 4, headerDim: 0.6 } },
  };
  const stats: ImageStats = { p10: 0.2, p90: 0.95, mean: 0.6 };

  it('shows Header dim on the chat, editor and terminal rows only, reading Off at 0', async () => {
    const { wrapper } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }));
    await flushPromises();
    expect(['Sidebar', 'Title bar'].map((name) => wrapper.find(`input[type="range"][aria-label="${name} header dim"]`).exists())).toEqual([false, false]);
    expect(['Chat', 'Editor', 'Terminal'].map((name) => slider(wrapper, `${name} header dim`).attributes('aria-valuetext'))).toEqual(['85%', 'Off', '60%']);
    expect(row(wrapper, 'chat').text()).toContain('Dims the Chat header and its toolbars over the image. At or below Dim they show the panel\'s dim.');
  });

  it('writes only the chat\'s header dim, and 0 removes the key', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }));
    await flushPromises();
    await slide(wrapper, 'Chat header dim', 0.6);
    expect(look().wallpapers![0]).toEqual({ ...spanned, spanLook: { ...spanned.spanLook, chat: { dim: 0, blur: 4, headerDim: 0.6 } } });
    await slide(wrapper, 'Chat header dim', 0);
    expect(look().wallpapers![0]).toEqual({ ...spanned, spanLook: { ...spanned.spanLook, chat: { dim: 0, blur: 4 } } });
  });

  it('sets an own image\'s header dim in one image per panel', async () => {
    const own: WallpaperSet = { panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.2, blur: 0, headerDim: 0.7 } } };
    const { wrapper, look } = section(theme({ wallpapers: [own] }, { [SHA(1)]: still() }));
    await flushPromises();
    expect(slider(wrapper, 'Chat header dim').attributes('aria-valuetext')).toBe('70%');
    await slide(wrapper, 'Chat header dim', 0.5);
    expect(look().wallpapers).toEqual([{ panels: { chat: { asset: SHA(1), fit: 'fill', dim: 0.2, blur: 0, headerDim: 0.5 } } }]);
  });

  it('copies the chat\'s header dim to the editor and terminal on Apply to all panels, never to the sidebar or title bar', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }));
    await flushPromises();
    await row(wrapper, 'chat').get('[data-testid="wallpaper-apply-all"]').trigger('click');
    const chat = { dim: 0, blur: 4 };
    expect(look().wallpapers![0]!.spanLook).toEqual({ sidebar: chat, titlebar: chat, chat: { ...chat, headerDim: 0.85 }, editor: { ...chat, headerDim: 0.85 }, terminal: { ...chat, headerDim: 0.85 } });
  });

  it('keeps every header dim on Apply to all panels from the sidebar', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }));
    await flushPromises();
    await row(wrapper, 'sidebar').get('[data-testid="wallpaper-apply-all"]').trigger('click');
    const sidebar = { dim: 0.85, blur: 4 };
    expect(look().wallpapers![0]!.spanLook).toEqual({ sidebar, titlebar: sidebar, chat: { ...sidebar, headerDim: 0.85 }, editor: sidebar, terminal: { ...sidebar, headerDim: 0.6 } });
  });

  it('says how header text reads while a header layer exists, and nothing once the dim covers it', async () => {
    const palette = lookPalette(theme(), 'dark')!;
    const warn = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats } }, contrast: 'warn' });
    await flushPromises();
    const ratio = wallpaperReading(palette, { panel: 'chat', dim: 0, headerDim: 0.85 }, stats, 'warn').headerRatio!;
    expect(row(warn.wrapper, 'chat').get('[data-testid="wallpaper-header-readability"]').text()).toContain(`Header text reads at ${(Math.floor(ratio * 10) / 10).toFixed(1)}:1`);
    expect(row(warn.wrapper, 'editor').find('[data-testid="wallpaper-header-readability"]').exists()).toBe(false);

    // Raise dim lifts the terminal's dim past its header dim, so no header layer is drawn
    expect(wallpaperReading(palette, { panel: 'terminal', dim: 0.4, headerDim: 0.6 }, stats, 'raiseDim').headerDim).toBeUndefined();
    const raise = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats } } });
    await flushPromises();
    expect(row(raise.wrapper, 'chat').find('[data-testid="wallpaper-header-readability"]').exists()).toBe(true);
    expect(row(raise.wrapper, 'terminal').find('[data-testid="wallpaper-header-readability"]').exists()).toBe(false);
  });

  it('keeps one polite live region per row that a note joins, its notes plain text describing the sliders they are about', async () => {
    const { wrapper } = section(theme({ wallpapers: [spanned] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats } }, contrast: 'warn' });
    await flushPromises();
    const notes = row(wrapper, 'editor').get('[data-testid="wallpaper-row-notes"]');
    expect(notes.attributes('aria-live')).toBe('polite');
    expect(wrapper.findAll('[data-testid="wallpaper-look-row"] [role="status"]')).toHaveLength(0);
    expect(notes.findAll('p').map((line) => line.attributes('data-testid'))).toEqual(['wallpaper-readability']);

    await slide(wrapper, 'Editor header dim', 0.9);
    expect(row(wrapper, 'editor').get('[data-testid="wallpaper-row-notes"]').element).toBe(notes.element);
    expect(notes.findAll('p').map((line) => line.attributes('data-testid'))).toEqual(['wallpaper-readability', 'wallpaper-header-readability']);
    const describedBy = (label: string): string[] => slider(wrapper, label).attributes('aria-describedby')!.split(' ');
    expect(describedBy('Editor dim')).toContain(notes.get('[data-testid="wallpaper-readability"]').attributes('id'));
    expect(describedBy('Editor header dim')).toContain(notes.get('[data-testid="wallpaper-header-readability"]').attributes('id'));
    expect(slider(wrapper, 'Editor blur').attributes('aria-describedby')).toBeUndefined();
  });
});

describe('wallpaper sets', () => {
  const setNames = (wrapper: VueWrapper): string[] => wrapper.get('[data-testid="wallpaper-sets"]').findAll('li input').map((input) => (input.element as HTMLInputElement).value);

  it('adds sets up to the cap, each picked for editing as it is added', async () => {
    const { wrapper, look, setIndex } = section(theme());
    await flushPromises();
    expect(wrapper.text()).toContain(`0 of ${MAX_WALLPAPER_SETS} sets.`);
    await wrapper.get('[data-testid="wallpaper-set-add"]').trigger('click');
    await wrapper.get('[data-testid="wallpaper-set-add"]').trigger('click');
    expect(look().wallpapers).toEqual([{ name: 'Set 1' }, { name: 'Set 2' }]);
    expect(setIndex()).toBe(1);
    expect(button(wrapper, 'Edit Set 2').attributes('aria-pressed')).toBe('true');
    for (let i = 2; i < MAX_WALLPAPER_SETS; i++) await wrapper.get('[data-testid="wallpaper-set-add"]').trigger('click');
    expect(look().wallpapers).toHaveLength(MAX_WALLPAPER_SETS);
    expect(wrapper.get('[data-testid="wallpaper-set-add"]').attributes('disabled')).toBeDefined();
  });

  it('renames a set, and an empty name falls back to its place', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [ownImage(1, { name: 'Morning' }), ownImage(2)] }, { [SHA(1)]: still(), [SHA(2)]: still() }));
    await flushPromises();
    const input = wrapper.get<HTMLInputElement>('input[aria-label="Name of set 2"]');
    input.element.value = 'Evening';
    await input.trigger('change');
    expect(look().wallpapers!.map((set) => set.name)).toEqual(['Morning', 'Evening']);
    const first = wrapper.get<HTMLInputElement>('input[aria-label="Name of set 1"]');
    first.element.value = '   ';
    await first.trigger('change');
    expect(look().wallpapers![0]).toEqual(ownImage(1));
    expect(first.attributes('placeholder')).toBe('Set 1');
  });

  it('reorders sets, the edited set following the one it was, and removes one', async () => {
    const { wrapper, look, draft, setIndex } = section(theme({ wallpapers: [ownImage(1, { name: 'A' }), ownImage(2, { name: 'B' }), ownImage(3, { name: 'C' })], cycle: { minutes: 5 } }, { [SHA(1)]: still(), [SHA(2)]: still(), [SHA(3)]: still() }));
    await flushPromises();
    expect(button(wrapper, 'Move A up').attributes('disabled')).toBeDefined();
    expect(button(wrapper, 'Move C down').attributes('disabled')).toBeDefined();

    await button(wrapper, 'Move A down').trigger('click');
    expect(setNames(wrapper)).toEqual(['B', 'A', 'C']);
    expect(setIndex()).toBe(1);
    await button(wrapper, 'Edit C').trigger('click');
    await button(wrapper, 'Move C up').trigger('click');
    expect(setNames(wrapper)).toEqual(['B', 'C', 'A']);
    expect(setIndex()).toBe(1);

    await button(wrapper, 'Remove B').trigger('click');
    expect(look().wallpapers!.map((set) => set.name)).toEqual(['C', 'A']);
    expect(setIndex()).toBe(0);
    expect(look().cycle).toEqual({ minutes: 5 });
    // one set left: nothing to cycle through, so the look's cycle goes too, and so does the removed set's image
    await button(wrapper, 'Remove A').trigger('click');
    expect(look().wallpapers).toEqual([ownImage(3, { name: 'C' })]);
    expect(look().cycle).toBeUndefined();
    expect(Object.keys(draft().assets!)).toEqual([SHA(3)]);
  });

  it('cycles on a timer of the minutes chosen, or only with Next Wallpaper, shown once the look has two sets', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: still() }));
    await flushPromises();
    expect(wrapper.find('[role="radiogroup"][aria-label="Cycle"]').exists()).toBe(false);
    await wrapper.get('[data-testid="wallpaper-set-add"]').trigger('click');

    expect(radio(wrapper, 'Cycle', 'Only with Next Wallpaper (Ctrl+Alt+Shift+.)').attributes('aria-checked')).toBe('true');
    await radio(wrapper, 'Cycle', 'On a timer').trigger('click');
    expect(look().cycle).toEqual({ minutes: 15 });
    const minutes = wrapper.findComponent(SettingSelect as Component);
    // SettingSelect is generic, so its props are typed by hand
    const props = minutes.props() as { label: string; options: ReadonlyArray<{ label: string }> };
    expect(props.label).toBe('Minutes between wallpaper sets');
    expect(props.options.map((option) => option.label)).toEqual(['Every 5 minutes', 'Every 15 minutes', 'Every 30 minutes', 'Every 60 minutes']);
    minutes.vm.$emit('update:modelValue', '30');
    await flushPromises();
    expect(look().cycle).toEqual({ minutes: 30 });

    await radio(wrapper, 'Cycle', 'Only with Next Wallpaper (Ctrl+Alt+Shift+.)').trigger('click');
    expect(look().cycle).toBeUndefined();
    expect(wrapper.findComponent(SettingSelect as Component).exists()).toBe(false);
  });
});

describe('surface opacity', () => {
  it('sets the look\'s surface opacity in steps of 0.02 from 60%, leaving the key out at 100%', async () => {
    const { wrapper, look } = section(theme());
    await flushPromises();
    const input = slider(wrapper, 'Surface opacity');
    expect(input.attributes()).toMatchObject({ min: '0.6', max: '1', step: '0.02', 'aria-valuetext': '100%' });
    await slide(wrapper, 'Surface opacity', 0.8);
    expect(look().surfaceOpacity).toBe(0.8);
    expect(slider(wrapper, 'Surface opacity').attributes('aria-valuetext')).toBe('80%');
    await slide(wrapper, 'Surface opacity', 1);
    expect('surfaceOpacity' in look()).toBe(false);
  });

  it('paints the window while a slider is dragged, before it is released', async () => {
    const { wrapper, look } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: still() }));
    await flushPromises();
    for (const [label, value, read] of [['Surface opacity', 0.7, () => look().surfaceOpacity], ['Chat dim', 0.2, () => look().wallpapers![0]!.panels!.chat!.dim], ['Chat blur', 9, () => look().wallpapers![0]!.panels!.chat!.blur]] as const) {
      const input = slider(wrapper, label);
      input.element.value = String(value);
      await input.trigger('input');
      expect(read(), label).toBe(value);
    }
  });
});

describe('palette from wallpaper', () => {
  it('shows the look\'s colors beside the 8 the image proposes, and Apply palette makes them the look\'s', async () => {
    const { wrapper, look, updates } = section(theme({ wallpapers: [ownImage(1)] }, { [SHA(1)]: still() }), { known: { [SHA(1)]: { stats: STATS, palette: PALETTE } } });
    await flushPromises();
    const toggle = button(wrapper, 'Palette from wallpaper');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    const strips = wrapper.get('#theme-wallpaper-palette').findAll('[role="img"]');
    const named = (colors: LookColors): string => LOOK_SEEDS.map((seed) => `${seed[0]!.toUpperCase()}${seed.slice(1)} ${colors[seed]}`).join(', ');
    expect(strips.map((strip) => strip.attributes('aria-label'))).toEqual([`Now: ${named(LOOK.colors)}`, `Proposed: ${named(PROPOSED)}`]);

    await button(wrapper, 'Keep mine').trigger('click');
    expect(wrapper.find('#theme-wallpaper-palette').exists()).toBe(false);
    expect(updates).toEqual([]);

    await toggle.trigger('click');
    await button(wrapper, 'Apply palette').trigger('click');
    expect(look().colors).toEqual(PROPOSED);
    expect(look().wallpapers).toEqual([ownImage(1)]);
    expect(wrapper.find('#theme-wallpaper-palette').exists()).toBe(false);
  });

  it('proposes the palette of an image chosen in this session, and none for a look without an image', async () => {
    const api = fakeOverlayApi();
    vi.mocked(api.themeEditor.importImageFile).mockResolvedValue(imported(SHA(4)));
    const { wrapper, look } = section(theme(), { api });
    await flushPromises();
    expect(wrapper.text()).not.toContain('Palette from wallpaper');
    await radio(wrapper, 'Wallpaper', 'One image per panel').trigger('click');
    await wrapper.get('[data-testid="wallpaper-choose"]').trigger('click');
    await flushPromises();
    await button(wrapper, 'Palette from wallpaper').trigger('click');
    await button(wrapper, 'Apply palette').trigger('click');
    expect(look().colors).toEqual(PROPOSED);
  });
});

describe('a built-in theme', () => {
  it('shows its wallpapers read-only and sends no edit', async () => {
    const { wrapper, updates } = section(theme({ wallpapers: [ownImage(1), ownImage(2)] }, { [SHA(1)]: still(), [SHA(2)]: still() }), { readOnly: true, known: { [SHA(1)]: { stats: STATS, palette: PALETTE } } });
    await flushPromises();
    expect(wrapper.get('[data-testid="wallpaper-choose"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="wallpaper-set-add"]').attributes('disabled')).toBeDefined();
    expect(button(wrapper, 'Palette from wallpaper').attributes('disabled')).toBeDefined();
    expect(slider(wrapper, 'Surface opacity').attributes('disabled')).toBeDefined();
    // every segmented control is disabled, not only deaf
    for (const group of ['Wallpaper', 'Fit', 'Cycle']) {
      const radios = wrapper.get(`[role="radiogroup"][aria-label="${group}"]`).findAll('[role="radio"]');
      expect(radios.every((candidate) => candidate.attributes('disabled') !== undefined), group).toBe(true);
    }
    await radio(wrapper, 'Wallpaper', 'None').trigger('click');
    await radio(wrapper, 'Cycle', 'On a timer').trigger('click');
    await slide(wrapper, 'Chat dim', 0.2);
    expect(updates).toEqual([]);
  });
});
