// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '@shared/types/messages';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import type { ArtifactToolMeta } from '@shared/types/artifacts';
import type { ToolCall } from '@shared/types/session';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { createArtifactHandlers } from '@/composables/message-handler/handlers/artifact-handlers';
import { cacheResultImages, dropResultImages } from '@/utils/result-image-cache';
import ToolCallRouter from '../../ToolCallRouter.vue';

const posted: WebviewToExtensionMessage[] = [];
vi.mock('@/composables/usePlatformBridge', () => ({
  usePlatformBridge: () => ({ postMessage: (message: WebviewToExtensionMessage) => posted.push(message), onMessage: () => () => {}, getState: () => undefined, setState: () => {} }),
}));

let urls = 0;
const mounted: VueWrapper[] = [];
beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  posted.length = 0;
  URL.createObjectURL = vi.fn(() => `blob:thumb-${++urls}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
});

let calls = 0;
function writeCall(meta: Partial<ArtifactToolMeta> | null, name = 'Write'): ToolCall {
  calls += 1;
  const artifact: ArtifactToolMeta = { artifactId: `chat-1.page-${calls}`, title: 'Release dashboard', relPath: 'index.html', bytes: 18 * 1024, created: true, ...meta };
  return { id: `call-${calls}`, name, input: {}, status: 'completed', ...(meta === null ? {} : { metadata: { artifact } }) };
}

function route(toolCall: ToolCall, artifacts = true): VueWrapper {
  useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, artifacts });
  const wrapper = mount(ToolCallRouter, {
    props: { toolCall, toolUseId: toolCall.id, toolName: toolCall.name, message: { id: 'a1', role: 'assistant', content: '', timestamp: 1 } },
    global: { plugins: [i18n], stubs: { ToolCallCard: { template: '<div data-testid="plain-card" />' } } },
  });
  mounted.push(wrapper);
  return wrapper;
}

function receive(message: Extract<ExtensionToWebviewMessage, { type: 'artifactThumbnail' }>): void {
  createArtifactHandlers().artifactThumbnail!(message, {} as never);
}

describe('the rich card', () => {
  it('shows the write that created the page with its kicker, title, file facts, thumbnail box and Open', () => {
    const wrapper = route(writeCall({}));
    const card = wrapper.get('[data-testid="artifact-card"]');
    expect(card.attributes('data-variant')).toBe('rich');
    expect(card.element.tagName).toBe('ARTICLE');
    expect(card.classes()).toContain('d-rise');
    expect(card.text()).toContain('Created artifact');
    expect(wrapper.get('[data-testid="artifact-card-title"]').text()).toBe('Release dashboard');
    // The transcript has no heading outline a card title could take a level in; the article's name carries the title.
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6, [role="heading"]')).toEqual([]);
    expect(wrapper.get('[data-testid="artifact-card-facts"]').text()).toBe('index.html · 18 kB');
    expect(wrapper.get('[data-testid="artifact-card-open"]').attributes('aria-label')).toBe('Open Release dashboard');
    const labelledBy = card.attributes('aria-labelledby')!.split(' ').map((id) => document.getElementById(id)?.textContent ?? wrapper.find(`[id="${id}"]`).text());
    expect(labelledBy.map((text) => text.trim())).toEqual(['Created artifact', 'Release dashboard']);
  });

  it('opens the artifact\'s tab from Open', async () => {
    const call = writeCall({});
    const wrapper = route(call);
    await wrapper.get('[data-testid="artifact-card-open"]').trigger('click');
    expect(posted).toContainEqual({ type: 'openArtifactTab', artifactId: (call.metadata!['artifact'] as ArtifactToolMeta).artifactId });
  });

  it('asks core for a thumbnail it does not hold and shows the one core sends, from the page\'s image cache', async () => {
    const call = writeCall({});
    const { artifactId } = call.metadata!['artifact'] as ArtifactToolMeta;
    const wrapper = route(call);
    expect(posted).toContainEqual({ type: 'requestArtifactThumbnail', artifactId });
    expect(wrapper.find('[data-testid="artifact-card-thumbnail"] img').exists()).toBe(false);
    receive({ type: 'artifactThumbnail', artifactId });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-card-thumbnail"] img').exists()).toBe(false);
    receive({ type: 'artifactThumbnail', artifactId, dataUrl: 'data:image/jpeg;base64,/9j/AAAA' });
    await flushPromises();
    const shown = wrapper.get('[data-testid="artifact-card-thumbnail"] img').attributes('src');
    expect(shown).toMatch(/^blob:thumb-/);

    posted.length = 0;
    const again = route({ ...call, id: `${call.id}-again` });
    expect(again.get('[data-testid="artifact-card-thumbnail"] img').attributes('src')).toBe(shown);
    expect(posted).toEqual([]);
  });

  it('follows a newer thumbnail core sends unasked after the tab loaded', async () => {
    const call = writeCall({});
    const { artifactId } = call.metadata!['artifact'] as ArtifactToolMeta;
    receive({ type: 'artifactThumbnail', artifactId, dataUrl: 'data:image/jpeg;base64,/9j/AAAA' });
    const wrapper = route(call);
    const first = wrapper.get('[data-testid="artifact-card-thumbnail"] img').attributes('src');
    receive({ type: 'artifactThumbnail', artifactId, dataUrl: 'data:image/jpeg;base64,/9j/BBBB' });
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-card-thumbnail"] img').attributes('src')).not.toBe(first);
  });

  it('names the thumbnail box as an image only while it shows one, the placeholder icon being decoration', async () => {
    const call = writeCall({});
    const { artifactId } = call.metadata!['artifact'] as ArtifactToolMeta;
    const wrapper = route(call);
    const box = () => wrapper.get('[data-testid="artifact-card-thumbnail"]');
    expect([box().attributes('role'), box().attributes('aria-label'), box().attributes('aria-hidden')]).toEqual([undefined, undefined, 'true']);
    receive({ type: 'artifactThumbnail', artifactId, dataUrl: 'data:image/jpeg;base64,/9j/AAAA' });
    await flushPromises();
    expect([box().attributes('role'), box().attributes('aria-label'), box().attributes('aria-hidden')]).toEqual(['img', 'Thumbnail of Release dashboard', undefined]);
  });

  it('ignores a thumbnail that is no JPEG data URL', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const call = writeCall({});
    const { artifactId } = call.metadata!['artifact'] as ArtifactToolMeta;
    const wrapper = route(call);
    receive({ type: 'artifactThumbnail', artifactId, dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-card-thumbnail"] img').exists()).toBe(false);
    expect(error).toHaveBeenCalledOnce();
  });
});

describe('the thumbnail requests', () => {
  const JPEG = 'data:image/jpeg;base64,/9j/AAAA';
  const asks = (artifactId: string) => posted.filter((message) => message.type === 'requestArtifactThumbnail' && message.artifactId === artifactId).length;
  const page = () => {
    const call = writeCall({});
    return { call, artifactId: (call.metadata!['artifact'] as ArtifactToolMeta).artifactId };
  };

  it('asks once per mount while every cached image is held, so an arrival the cache cannot keep is not asked for again', async () => {
    const held = Array.from({ length: 36 }, (_, index) => `held-${index}`);
    for (const key of held) cacheResultImages(key, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/AAAA' } }]);
    try {
      const { call, artifactId } = page();
      const first = route(call);
      route({ ...call, id: `${call.id}-twin` });
      expect(asks(artifactId)).toBe(1);
      receive({ type: 'artifactThumbnail', artifactId, dataUrl: JPEG });
      await flushPromises();
      receive({ type: 'artifactThumbnail', artifactId, dataUrl: JPEG });
      await flushPromises();
      expect(asks(artifactId)).toBe(1);
      expect(first.find('[data-testid="artifact-card-thumbnail"] img').exists()).toBe(false);

      first.unmount();
      route({ ...call, id: `${call.id}-again` });
      expect(asks(artifactId)).toBe(2);
    } finally {
      for (const key of held) dropResultImages(key);
    }
  });

  it('asks at most once per mount, even when a later arrival evicts the one it got before the card took it', async () => {
    const held = Array.from({ length: 35 }, (_, index) => `held-${index}`);
    for (const key of held) cacheResultImages(key, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/AAAA' } }]);
    try {
      const a = page();
      const b = page();
      route(a.call);
      route(b.call);
      receive({ type: 'artifactThumbnail', artifactId: a.artifactId, dataUrl: JPEG });
      receive({ type: 'artifactThumbnail', artifactId: b.artifactId, dataUrl: JPEG });
      await flushPromises();
      expect([asks(a.artifactId), asks(b.artifactId)]).toEqual([1, 1]);
    } finally {
      for (const key of held) dropResultImages(key);
    }
  });

  it('keeps one request in flight per artifact, however many cards mount', () => {
    const { call, artifactId } = page();
    route(call);
    route({ ...call, id: `${call.id}-twin` });
    expect(asks(artifactId)).toBe(1);
  });

  it('asks no more once core said the artifact has none yet, until core pushes one', async () => {
    const { call, artifactId } = page();
    const first = route(call);
    receive({ type: 'artifactThumbnail', artifactId });
    await flushPromises();
    first.unmount();
    const again = route({ ...call, id: `${call.id}-again` });
    expect(asks(artifactId)).toBe(1);
    receive({ type: 'artifactThumbnail', artifactId, dataUrl: JPEG });
    await flushPromises();
    expect(again.find('[data-testid="artifact-card-thumbnail"] img').exists()).toBe(true);
  });
});

describe('the compact card', () => {
  it('shows a later write as one line, Updated artifact, with an Open named apart from the rich card\'s', async () => {
    const call = writeCall({ created: false, relPath: 'assets/app.js' }, 'Edit');
    const wrapper = route(call);
    const card = wrapper.get('[data-testid="artifact-card"]');
    expect(card.attributes('data-variant')).toBe('compact');
    expect(card.attributes('data-tool')).toBe('Edit');
    expect(card.text()).toContain('Updated artifact');
    expect(wrapper.get('[data-testid="artifact-card-title"]').text()).toBe('Release dashboard');
    expect(wrapper.find('[data-testid="artifact-card-thumbnail"]').exists()).toBe(false);
    const open = wrapper.get('[data-testid="artifact-card-open"]');
    expect(open.attributes('aria-label')).toBe('Open Release dashboard, updated');
    await open.trigger('click');
    expect(posted).toEqual([{ type: 'openArtifactTab', artifactId: (call.metadata!['artifact'] as ArtifactToolMeta).artifactId }]);
  });

  it('counts the lines the write added and removed, and gains the version badge and its Open name once the run ended', async () => {
    const call = { ...writeCall({ created: false }, 'Edit'), input: { file_path: 'index.html', old_string: 'one\ntwo\n', new_string: 'one\nTWO\nthree\n' } };
    const wrapper = route(call);
    expect(wrapper.get('[data-testid="artifact-card-change"]').text()).toBe('+2 −1');
    expect(wrapper.find('[data-testid="artifact-card-version"]').exists()).toBe(false);
    const artifact = { ...(call.metadata!['artifact'] as ArtifactToolMeta), version: 2 };
    await wrapper.setProps({ toolCall: { ...call, metadata: { artifact } } });
    expect(wrapper.get('[data-testid="artifact-card-version"]').text()).toBe('v2');
    expect(wrapper.get('[data-testid="artifact-card-open"]').attributes('aria-label')).toBe('Open Release dashboard v2');
  });

  it('shows no line counts for a blocked write, which never landed', () => {
    const call = { ...writeCall({ created: false }, 'Edit'), input: { file_path: 'index.html', old_string: 'one', new_string: 'two' }, status: 'blocked' as const };
    expect(route(call).find('[data-testid="artifact-card-change"]').exists()).toBe(false);
  });
});

describe('the rich card\'s version', () => {
  it('reads "Created artifact · v1" once the run recorded the first version', () => {
    const wrapper = route(writeCall({ version: 1 }));
    const card = wrapper.get('[data-testid="artifact-card"]');
    const kicker = document.getElementById(card.attributes('aria-labelledby')!.split(' ')[0]!) ?? wrapper.find(`[id="${card.attributes('aria-labelledby')!.split(' ')[0]}"]`).element;
    expect(kicker.textContent?.trim()).toBe('Created artifact · v1');
    expect(wrapper.get('[data-testid="artifact-card-open"]').attributes('aria-label')).toBe('Open Release dashboard');
  });

  it('shows no version that is not a whole number from 1', () => {
    for (const version of [0, 1.5, -1, '2'] as unknown as number[]) {
      expect(route(writeCall({ version })).get('[data-testid="artifact-card"]').text()).not.toContain('· v');
    }
  });
});

describe('routing', () => {
  it('shows a plain tool card where the host has no artifacts, as VS Code replaying a desktop conversation', () => {
    const wrapper = route(writeCall({}), false);
    expect(wrapper.find('[data-testid="artifact-card"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="plain-card"]').exists()).toBe(true);
    expect(posted).toEqual([]);
  });

  it('shows a plain tool card for a write that carries no artifact, or a malformed one', () => {
    expect(route(writeCall(null)).find('[data-testid="artifact-card"]').exists()).toBe(false);
    const malformed = writeCall({});
    malformed.metadata = { artifact: { artifactId: 'chat-1.x', title: 'X' } };
    expect(route(malformed).find('[data-testid="artifact-card"]').exists()).toBe(false);
  });

  it('routes only Write and Edit to the artifact card', () => {
    expect(route(writeCall({}, 'Read')).find('[data-testid="artifact-card"]').exists()).toBe(false);
  });
});

describe('the Imported badge', () => {
  it('marks the rich and the compact card of a bundle copy, outside the card\'s name', () => {
    const rich = route(writeCall({ imported: true }));
    expect(rich.get('[data-testid="artifact-card-imported"]').text()).toBe('Imported');
    const card = rich.get('[data-testid="artifact-card"]');
    const names = card.attributes('aria-labelledby')!.split(' ').map((id) => rich.find(`[id="${id}"]`).text().trim());
    expect(names).toEqual(['Created artifact', 'Release dashboard']);
    const compact = route(writeCall({ imported: true, created: false, version: 3 }));
    expect(compact.get('[data-testid="artifact-card-imported"]').text()).toBe('Imported');
  });

  it('shows none for the user\'s own page, or for an imported flag that is not true', () => {
    expect(route(writeCall({})).find('[data-testid="artifact-card-imported"]').exists()).toBe(false);
    const call = writeCall({});
    const metadata = { artifact: { ...(call.metadata!['artifact'] as object), imported: 'yes' } };
    expect(route({ ...call, metadata }).find('[data-testid="artifact-card-imported"]').exists()).toBe(false);
  });
});
