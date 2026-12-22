// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { TOOL_GENERATE_IMAGE } from '@shared/tool-names';
import PermissionPrompt from '../PermissionPrompt.vue';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { i18n } from '@/i18n';

/**
 * A GenerateImage approval shows what the user is paying for and where it lands: the path exactly as
 * the model sent it (the string permission rules match) and the prompt as plain text.
 */

const mounted: VueWrapper[] = [];

function prompt(props: { filePath?: string; prompt: string; imageModel?: string; toolInput?: Record<string, unknown> }): VueWrapper {
  // its gate takes an answer only for the request the queue shows
  const pinia = createPinia();
  usePermissionStore(pinia).addPermission('g-1', { owner: { kind: 'main' }, toolName: TOOL_GENERATE_IMAGE });
  const wrapper = mount(PermissionPrompt, {
    props: { visible: true, toolUseId: 'g-1', toolName: TOOL_GENERATE_IMAGE, ...props },
    global: { plugins: [i18n, pinia], stubs: { PermissionDestinationPicker: true } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
});

describe('PermissionPrompt for GenerateImage', () => {
  it('shows the path exactly as sent and the prompt, with no diff', () => {
    const wrapper = prompt({ filePath: './assets/../assets/hero image.png', prompt: 'A red fox in snow' });

    expect(wrapper.get('[data-testid="image-permission-path"]').text()).toBe('./assets/../assets/hero image.png');
    expect(wrapper.get('[data-testid="image-permission-prompt"]').text()).toBe('A red fox in snow');
    expect(wrapper.text()).toContain(i18n.global.t('permission.generateImage'));
    expect(wrapper.text()).not.toContain(i18n.global.t('prompts.permission.allowCreate'));
    expect(wrapper.findComponent({ name: 'DiffView' }).exists()).toBe(false);
  });

  it('says an image for a theme writes no file, with no path, and still shows the prompt, its aspect ratio and the model it is billed to', () => {
    const wrapper = prompt({ prompt: 'Warm dunes', imageModel: 'openrouter/openai/gpt-image-1', toolInput: { prompt: 'Warm dunes', aspect_ratio: '16:9' } });

    expect(wrapper.find('[data-testid="image-permission-path"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="image-permission-theme"]').text()).toBe(i18n.global.t('permission.imageForTheme'));
    expect(wrapper.text()).toContain(i18n.global.t('permission.generateThemeImage'));
    expect(wrapper.get('[data-testid="image-permission-prompt"]').text()).toBe('Warm dunes');
    expect(wrapper.get('[data-testid="image-permission-aspect-ratio"]').text()).toBe(`${i18n.global.t('permission.imageAspectRatio')} 16:9`);
    expect(wrapper.find('[data-testid="image-permission-size"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="image-permission-model"]').text()).toContain('openrouter/openai/gpt-image-1');
  });

  it('names the model the call is billed for, the aspect ratio and size it asks for, and says who bills it', () => {
    const wrapper = prompt({ filePath: 'a.png', prompt: 'p', imageModel: 'radius/flux-3-image', toolInput: { prompt: 'p', file_path: 'a.png', aspect_ratio: '21:9', size: '2K' } });

    expect(wrapper.get('[data-testid="image-permission-model"]').text()).toBe(`${i18n.global.t('permission.imageModel')} radius/flux-3-image`);
    expect(wrapper.get('[data-testid="image-permission-aspect-ratio"]').text()).toBe(`${i18n.global.t('permission.imageAspectRatio')} 21:9`);
    expect(wrapper.get('[data-testid="image-permission-size"]').text()).toBe(`${i18n.global.t('permission.imageSize')} 2K`);
    expect(wrapper.get('[data-testid="image-permission-billing"]').text()).toBe(i18n.global.t('permission.imageBilled'));
  });

  it('shows no aspect ratio or size the call leaves to the model', () => {
    const wrapper = prompt({ filePath: 'a.png', prompt: 'p', toolInput: { prompt: 'p', file_path: 'a.png' } });

    expect(wrapper.find('[data-testid="image-permission-aspect-ratio"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="image-permission-size"]').exists()).toBe(false);
  });

  it('renders markup in the prompt as text, never as HTML', () => {
    const wrapper = prompt({ filePath: 'a.png', prompt: '<img src=x onerror="alert(1)"><b>bold</b>' });
    const body = wrapper.get('[data-testid="image-permission-prompt"]');

    expect(body.text()).toBe('<img src=x onerror="alert(1)"><b>bold</b>');
    expect(body.find('img').exists()).toBe(false);
    expect(body.find('b').exists()).toBe(false);
  });

  it('keeps a long prompt in a bounded, focusable, named scroll region', () => {
    const wrapper = prompt({ filePath: 'a.png', prompt: 'word '.repeat(2000) });
    const body = wrapper.get('[data-testid="image-permission-prompt"]');

    expect(body.classes()).toEqual(expect.arrayContaining(['max-h-40', 'overflow-y-auto', 'whitespace-pre-wrap']));
    expect(body.attributes('tabindex')).toBe('0');
    expect(body.attributes('role')).toBe('region');
    expect(body.attributes('aria-label')).toBe(i18n.global.t('permission.imagePrompt'));
  });

  it('approves and denies through the existing shortcuts', async () => {
    const wrapper = prompt({ filePath: 'a.png', prompt: 'p' });
    await wrapper.get('[role="listbox"]').trigger('keydown', { key: '1' });
    await wrapper.get('[role="listbox"]').trigger('keydown', { key: '3' });

    expect(wrapper.emitted('approve')).toEqual([[true], [false]]);
  });
});
