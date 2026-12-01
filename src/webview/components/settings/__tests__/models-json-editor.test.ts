// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, type Component } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import type { WebviewToExtensionMessage } from '@shared/types/messages';
import ModelsJsonPage from '../models/ModelsJsonPage.vue';
import { lazyModelsJsonEditor, provideModelsJsonEditor } from '../models/models-json-editor';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();
let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];

const Editor = defineComponent({
  props: { modelValue: { type: String, required: true }, label: { type: String, required: true } },
  setup: (props) => () => h('textarea', { 'aria-label': props.label, value: props.modelValue }),
});

/** The raw editor page with the desktop's editor loaded by `loader`, its text loaded. */
async function openWith(loader: () => Promise<Component>): Promise<HTMLElement> {
  const Host = defineComponent({
    setup() {
      provideModelsJsonEditor(lazyModelsJsonEditor(loader));
      return () => h(ModelsJsonPage, { draft: null, transferBusy: false });
    },
  });
  mounted.push(mount(Host, { attachTo: document.body, global: { plugins: [i18n] } }));
  await nextTick();
  const load = posted.find((message) => message.type === 'requestUserModelsText')!;
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'userModelsText', requestId: load.requestId, text: '{}\n', digest: 'd' } }));
  await flushPromises();
  return document.querySelector<HTMLElement>('[data-testid="models-json-editor"]')!;
}

beforeEach(() => {
  setActivePinia(createPinia());
  posted = [];
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as WebviewToExtensionMessage));
});

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the desktop editor of the raw models.json page', () => {
  it('keeps the loading bar while its code loads after the text did, then shows the editor', async () => {
    let loaded!: (editor: Component) => void;
    const box = await openWith(() => new Promise((resolve) => (loaded = resolve)));
    expect(box.querySelector('.d-sweep-bar')).not.toBeNull();
    expect(box.querySelector('textarea')).toBeNull();
    loaded(Editor);
    await flushPromises();
    expect(box.querySelector('.d-sweep-bar')).toBeNull();
    expect(box.querySelector('textarea')?.getAttribute('aria-label')).toBe('models.json contents');
  });

  it('says so when its code cannot load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const box = await openWith(() => Promise.reject(new Error('Failed to fetch dynamically imported module')));
    expect(box.querySelector('.d-sweep-bar')).toBeNull();
    const alert = box.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent?.trim()).toBe('The editor could not load. Restart Damocles to try again.');
    expect(box.getAttribute('aria-busy')).toBeNull();
  });
});
