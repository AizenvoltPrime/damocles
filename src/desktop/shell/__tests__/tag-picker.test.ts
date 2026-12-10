// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { canonicalHexColor } from '@shared/hex-color';
import { defaultTagColor, TAG_TONES, type TagColor } from '@shared/tag-colors';
import { HUES } from '@shared/themes/tokens';
import type { OverlayRequest } from '../../preload/overlay-channels';
import { THEME_PALETTES } from '../../theme-palettes';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi, type FakeOverlayApi } from './fakes';

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;

const ANCHOR = { x: 40, y: 50, width: 0, height: 0 };
const REQUEST: OverlayRequest = {
  kind: 'tagPicker',
  anchor: ANCHOR,
  current: 'auth',
  tags: ['auth', 'api', 'docs'],
  placeholder: 'Enter tag…',
  colors: { auth: 'info', docs: '#00809a99' as TagColor },
};

async function openPicker(request: OverlayRequest = REQUEST): Promise<VueWrapper> {
  const wrapper = mount(OverlayApp, {
    props: { api, settingsBridge: createOverlaySettingsBridge(api) },
    global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  api.request('r1', request);
  await flushPromises();
  return wrapper;
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const swatch = (tone: string): HTMLElement => $(`[data-testid="overlay-tag-color"][data-tone="${tone}"]`)!;
const checked = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-testid="overlay-tag-color"][aria-checked="true"]')].map((radio) => radio.dataset.tone!);
const groupLabel = (): string => document.getElementById($('[role="radiogroup"]')!.getAttribute('aria-labelledby')!)!.textContent!.trim();
const input = (): HTMLInputElement => $<HTMLInputElement>('[data-testid="overlay-tag-input"]')!;
const keydown = (target: Element, key: string): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
};

async function type(text: string): Promise<void> {
  input().value = text;
  input().dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
}

async function save(): Promise<void> {
  $('[data-testid="overlay-tag-save"]')!.click();
  await flushPromises();
}

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  api = fakeOverlayApi();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

describe('the tag picker color', () => {
  it('shows the typed tag color among the palette and Custom, and answers without a color until the user picks one', async () => {
    await openPicker();
    const radios = [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')];
    expect(radios.map((radio) => radio.dataset.tone)).toEqual([...TAG_TONES, 'custom']);
    expect(radios.map((radio) => radio.getAttribute('aria-label'))).toEqual(['Blue', 'Green', 'Amber', 'Red', 'Indigo', 'Purple', 'Gray', 'Custom color']);
    // each named swatch paints the hue it is named after, never a theme role
    expect(radios.slice(0, -1).map((radio) => [...radio.classList].filter((name) => /^d-(?:hue|tone)-/.test(name)))).toEqual(HUES.map((hue) => [`d-hue-${hue}`]));
    expect(groupLabel()).toBe('Color for every chat tagged “auth”');
    expect(checked()).toEqual(['info']);
    expect(radios.filter((radio) => radio.tabIndex === 0).map((radio) => radio.dataset.tone)).toEqual(['info']);

    await type('zeta');
    expect(groupLabel()).toBe('Color for every chat tagged “zeta”');
    expect(checked()).toEqual([defaultTagColor('zeta')]);

    await save();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'zeta' }));
  });

  it('answers a picked tone with the tag, and arrows move the pick and the focus', async () => {
    await openPicker();
    swatch('design').click();
    await flushPromises();
    expect(checked()).toEqual(['design']);
    keydown(swatch('design'), 'ArrowRight');
    await flushPromises();
    expect(checked()).toEqual(['muted']);
    expect(document.activeElement).toBe(swatch('muted'));
    keydown(swatch('muted'), 'ArrowLeft');
    await flushPromises();

    await type('release');
    expect(checked()).toEqual(['design']);
    await save();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'release', color: 'design' }));
  });

  // WAI-ARIA APG radio group: the checked radio is the group's one tab stop, and an arrow moves the focus and the check together.
  it('checks Custom when arrowed onto, with the color its picker starts from, and keeps the one tab stop on the focused radio', async () => {
    await openPicker();
    const tabStops = (): string[] => [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')].filter((radio) => radio.tabIndex === 0).map((radio) => radio.dataset.tone!);
    swatch('muted').click();
    keydown(swatch('muted'), 'ArrowRight');
    await flushPromises();
    expect(document.activeElement).toBe(swatch('custom'));
    expect(checked()).toEqual(['custom']);
    expect(tabStops()).toEqual(['custom']);
    expect(swatch('custom').title).toContain(`Custom color: ${canonicalHexColor(THEME_PALETTES.dark['--d-hue-gray']!)!.slice(0, 7)} at `);

    keydown(swatch('custom'), 'ArrowRight');
    await flushPromises();
    expect(document.activeElement).toBe(swatch(TAG_TONES[0]));
    expect(checked()).toEqual([TAG_TONES[0]]);
    expect(tabStops()).toEqual([TAG_TONES[0]]);
    await save();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'auth', color: TAG_TONES[0] }));
  });

  it('checks the tag\'s own custom color again when arrowed back onto Custom', async () => {
    await openPicker();
    await type('docs');
    keydown(swatch('custom'), 'ArrowLeft');
    await flushPromises();
    expect(checked()).toEqual(['muted']);
    keydown(swatch('muted'), 'ArrowRight');
    await flushPromises();
    expect(checked()).toEqual(['custom']);
    expect(swatch('custom').title).toBe('Custom color: #00809a at 60% opacity');
  });

  it('marks each suggestion with its color dot', async () => {
    await openPicker();
    await type('');
    const dots = [...document.querySelectorAll<HTMLElement>('[role="option"] [data-testid="tag-dot"]')];
    expect(dots.map((dot) => dot.dataset.tagColor)).toEqual([defaultTagColor('api'), '#00809a99']);
    expect(dots[1]!.classList.contains('d-tone-custom')).toBe(true);
    expect(dots[1]!.style.getPropertyValue('--host-rgb')).toBe('0 128 154');
  });

  it('shows a saved custom color on Custom, and a custom pick from the color picker answers as #rrggbbaa', async () => {
    await openPicker();
    await type('docs');
    expect(checked()).toEqual(['custom']);
    expect(swatch('custom').title).toBe('Custom color: #00809a at 60% opacity');

    await type('auth');
    swatch('custom').click();
    await flushPromises();
    const picker = $('[data-testid="tag-color-picker"]')!;
    const hex = picker.querySelector<HTMLInputElement>('input[aria-label="Hex color"]')!;
    // a tone starts from its hue's built-in value
    expect(hex.value).toBe(THEME_PALETTES.dark['--d-hue-indigo']);
    hex.focus();
    hex.value = '#FF000080';
    hex.dispatchEvent(new Event('input', { bubbles: true }));
    keydown(hex, 'Enter');
    await flushPromises();
    swatch('custom').click();
    await flushPromises();
    expect($('[data-testid="tag-color-picker"]')).toBeNull();
    expect(checked()).toEqual(['custom']);

    await save();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'auth', color: '#ff000080' }));
  });

  it('names the active suggestion in the color group\'s label, as the color goes to it', async () => {
    await openPicker();
    await type('a');
    keydown(input(), 'ArrowDown');
    await flushPromises();
    expect(groupLabel()).toBe('Color for every chat tagged “api”');
    expect(checked()).toEqual([defaultTagColor('api')]);
    swatch('design').click();
    keydown(input(), 'Enter');
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'api', color: 'design' }));
  });

  it('sets a colored tag back to its default with Default color, which frees its saved color', async () => {
    await openPicker();
    $('[data-testid="overlay-tag-color-default"]')!.click();
    await flushPromises();
    expect(checked()).toEqual([defaultTagColor('auth')]);
    await save();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'auth', color: defaultTagColor('auth') }));
  });

  // Nielsen's error prevention: main refuses the color too, but the picker says so before the click.
  it('while every tag color is in use, disables the swatches of a tag with no color and says how to free one', async () => {
    await openPicker({ ...REQUEST, colorsFull: true });
    const note = (): HTMLElement | null => $('[data-testid="overlay-tag-colors-full"]');
    const disabled = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-testid="overlay-tag-color"][aria-disabled="true"]')].map((radio) => radio.dataset.tone!);
    expect(disabled()).toEqual([]);
    expect(note()).toBeNull();

    await type('zeta');
    expect(disabled()).toEqual([...TAG_TONES, 'custom']);
    expect(note()!.textContent).toContain('choose Default color for another tag');
    expect($('[role="radiogroup"]')!.getAttribute('aria-describedby')).toBe(note()!.id);
    swatch('danger').click();
    swatch('custom').click();
    keydown(swatch(defaultTagColor('zeta')), 'ArrowRight');
    await flushPromises();
    expect(checked()).toEqual([defaultTagColor('zeta')]);
    expect($('[data-testid="tag-color-picker"]')).toBeNull();
    await save();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'tagPicker', tag: 'zeta' }));
  });

  it('closes only the color picker on Escape, keeping the pick it opened on, then dismisses on a second Escape', async () => {
    await openPicker();
    swatch('success').click();
    swatch('custom').click();
    await flushPromises();
    const hex = $('[data-testid="tag-color-picker"]')!.querySelector<HTMLInputElement>('input[aria-label="Hex color"]')!;
    keydown(hex, 'Escape');
    await flushPromises();
    expect($('[data-testid="tag-color-picker"]')).toBeNull();
    expect($('[data-testid="overlay-tag-picker"]')).not.toBeNull();
    expect(checked()).toEqual(['success']);
    expect(api.answer).not.toHaveBeenCalled();

    keydown(input(), 'Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'dismissed' }));
  });
});
