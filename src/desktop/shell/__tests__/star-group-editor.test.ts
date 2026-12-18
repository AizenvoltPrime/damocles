// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { TAG_TONES } from '@shared/tag-colors';
import type { OverlayRequest } from '../../preload/overlay-channels';
import { MAX_STAR_GROUP_NAME_CHARS } from '../../preload/shell-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi, type FakeOverlayApi } from './fakes';

// The group editor popover: the S2 names, live previews through main, and every close keeping the group.

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;

const EDITOR: OverlayRequest = { kind: 'starGroupEditor', anchor: { x: 40, y: 10, width: 60, height: 30 }, groupId: 'g1', name: 'Infra', color: 'danger' };

async function openEditor(request: OverlayRequest = EDITOR): Promise<VueWrapper> {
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
const dialog = (): HTMLElement | null => $('[role="dialog"][aria-label="Edit group"]');
const field = (): HTMLInputElement => $<HTMLInputElement>('input[aria-label="Group name"]')!;
const radio = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((each) => each.getAttribute('aria-label') === name)!;
const checked = (): string[] => [...document.querySelectorAll<HTMLElement>('[role="radio"][aria-checked="true"]')].map((each) => each.getAttribute('aria-label')!);
const keydown = (target: Element, key: string): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
};

async function type(text: string): Promise<void> {
  field().value = text;
  field().dispatchEvent(new Event('input', { bubbles: true }));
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

describe('the group editor', () => {
  it('is a dialog named Edit group with the Group name field focused and selected, and color radios named by hue', async () => {
    await openEditor();
    expect(dialog()).not.toBeNull();
    expect(field().value).toBe('Infra');
    expect(field().maxLength).toBe(MAX_STAR_GROUP_NAME_CHARS);
    await vi.waitFor(() => expect(document.activeElement).toBe(field()));
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 5]);
    const radios = [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')];
    expect(radios.map((each) => each.getAttribute('aria-label'))).toEqual(['Blue', 'Green', 'Amber', 'Red', 'Indigo', 'Purple', 'Gray', 'Custom color']);
    expect(document.getElementById($('[role="radiogroup"]')!.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Group color');
    expect(checked()).toEqual(['Red']);
    expect(document.getElementById(dialog()!.getAttribute('aria-describedby')!)!.textContent!.trim()).toBe('Esc or a click outside keeps the group.');
  });

  it('places itself at the anchor\'s start, under it', async () => {
    await openEditor();
    expect(dialog()!.style.left).toBe('40px');
    expect(dialog()!.style.top).toBe('40px');
  });

  it('previews each rename and recolor through main, and arrows move the check and the focus', async () => {
    await openEditor();
    await type('Release');
    expect(api.starGroupPreview).toHaveBeenLastCalledWith('Release', 'danger');
    radio('Green').click();
    await flushPromises();
    expect(checked()).toEqual(['Green']);
    expect(api.starGroupPreview).toHaveBeenLastCalledWith('Release', 'success');
    keydown(radio('Green'), 'ArrowRight');
    await flushPromises();
    expect(checked()).toEqual(['Amber']);
    expect(document.activeElement).toBe(radio('Amber'));
    expect(api.starGroupPreview).toHaveBeenLastCalledWith('Release', 'warning');
    keydown(radio('Amber'), 'ArrowLeft');
    await flushPromises();
    expect(checked()).toEqual(['Green']);
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('keeps the group with what it holds on Enter', async () => {
    await openEditor();
    await type('  Release ');
    keydown(field(), 'Enter');
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'starGroupEditor', name: 'Release', color: 'danger' }));
  });

  it('keeps the group on Escape, its edits included', async () => {
    await openEditor();
    radio('Blue').click();
    await flushPromises();
    keydown(field(), 'Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'starGroupEditor', name: 'Infra', color: TAG_TONES[0] }));
  });

  it('keeps the group on Done, unnamed when the name is empty', async () => {
    await openEditor();
    await type('');
    $<HTMLButtonElement>('button[aria-label="Done"]')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'starGroupEditor', name: '', color: 'danger' }));
  });

  it('keeps the group on a click outside it', async () => {
    await openEditor();
    await type('Ops');
    $('[data-testid="overlay-star-group-backdrop"]')!.click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'starGroupEditor', name: 'Ops', color: 'danger' }));
  });

  it('previews and keeps a custom color from the color picker as #rrggbbaa', async () => {
    await openEditor();
    radio('Custom color').click();
    await flushPromises();
    const hex = $('[data-testid="tag-color-picker"]')!.querySelector<HTMLInputElement>('input[aria-label="Hex color"]')!;
    hex.focus();
    hex.value = '#FF000080';
    hex.dispatchEvent(new Event('input', { bubbles: true }));
    keydown(hex, 'Enter');
    await flushPromises();
    radio('Custom color').click();
    await flushPromises();
    expect($('[data-testid="tag-color-picker"]')).toBeNull();
    expect(checked()).toEqual(['Custom color']);
    expect(api.starGroupPreview).toHaveBeenLastCalledWith('Infra', '#ff000080');
    keydown(field(), 'Enter');
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'starGroupEditor', name: 'Infra', color: '#ff000080' }));
  });

  it('closes only the custom color picker on Escape, then keeps the group on a second', async () => {
    await openEditor();
    radio('Custom color').click();
    await flushPromises();
    const hex = $('[data-testid="tag-color-picker"]')!.querySelector<HTMLInputElement>('input[aria-label="Hex color"]')!;
    keydown(hex, 'Escape');
    await flushPromises();
    expect($('[data-testid="tag-color-picker"]')).toBeNull();
    expect(dialog()).not.toBeNull();
    expect(api.answer).not.toHaveBeenCalled();
    keydown(field(), 'Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenLastCalledWith('r1', { kind: 'starGroupEditor', name: 'Infra', color: 'danger' }));
  });
});
