// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { FILE_DRAG_MIME } from '@shared/file-drag';
import { i18n } from '@/i18n';
import { useOverlayEscape } from '@/composables/useOverlayEscape';
import ArtifactBundleDrop from '../ArtifactBundleDrop.vue';

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

function mountDrop() {
  const bridge = { pathsForFiles: vi.fn((files: ArrayLike<File>) => Array.from(files, (file) => `C:\\Users\\u\\Downloads\\${file.name}`)), importBundle: vi.fn() };
  const wrapper = mount(ArtifactBundleDrop, { props: { bridge }, attachTo: document.body, global: { plugins: [i18n] } });
  mounted.push(wrapper);
  return { wrapper, bridge };
}

function drag(type: string, files: File[] = [], types: string[] = ['Files']): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types, files, dropEffect: 'none' } });
  document.body.dispatchEvent(event);
  return event;
}

const target = (): HTMLElement | null => document.querySelector('[data-testid="artifact-bundle-drop"]');

describe('the chat\'s bundle drop target', () => {
  it('shows while a system file is dragged over the chat, through nested enters and leaves', async () => {
    i18n.global.locale.value = 'en';
    mountDrop();
    expect(drag('dragenter').defaultPrevented).toBe(true);
    drag('dragenter');
    await flushPromises();
    expect(target()!.textContent!.trim()).toBe('Drop a Damocles bundle to import it into this chat');
    drag('dragleave');
    await flushPromises();
    expect(target()).not.toBeNull();
    drag('dragleave');
    await flushPromises();
    expect(target()).toBeNull();
  });

  it('imports the first bundle dropped, by its path, and nothing for other files', async () => {
    const { bridge } = mountDrop();
    drag('dragenter');
    const drop = drag('drop', [new File(['x'], 'notes.txt'), new File(['x'], 'ci-heatmap.damocles-artifact')]);
    await flushPromises();
    expect(drop.defaultPrevented).toBe(true);
    expect(target()).toBeNull();
    expect(bridge.pathsForFiles).toHaveBeenCalledOnce();
    expect(bridge.importBundle).toHaveBeenCalledExactlyOnceWith('C:\\Users\\u\\Downloads\\ci-heatmap.damocles-artifact');
    drag('drop', [new File(['x'], 'notes.txt')]);
    expect(bridge.importBundle).toHaveBeenCalledOnce();
  });

  it('imports a dropped design bundle, its extension in any case, the same way', async () => {
    const { bridge } = mountDrop();
    drag('drop', [new File(['x'], 'notes.txt'), new File(['x'], 'Dashboard-Redesign-v4.DAMOCLES-DESIGN')]);
    await flushPromises();
    expect(bridge.importBundle).toHaveBeenCalledExactlyOnceWith('C:\\Users\\u\\Downloads\\Dashboard-Redesign-v4.DAMOCLES-DESIGN');
  });

  it('sends nothing for a file with no disk path', () => {
    const { bridge } = mountDrop();
    bridge.pathsForFiles.mockReturnValue(['']);
    drag('drop', [new File(['x'], 'made-in-page.damocles-artifact')]);
    expect(bridge.importBundle).not.toHaveBeenCalled();
  });

  it('yields while an overlay is open over the chat: no target, no import', async () => {
    const { bridge } = mountDrop();
    const overlay = mount(defineComponent({ setup: () => { useOverlayEscape(() => undefined); return () => h('div'); } }));
    mounted.push(overlay);
    expect(drag('dragenter').defaultPrevented).toBe(false);
    expect(drag('dragover').defaultPrevented).toBe(false);
    const drop = drag('drop', [new File(['x'], 'ci-heatmap.damocles-artifact')]);
    await flushPromises();
    expect(drop.defaultPrevented).toBe(false);
    expect(target()).toBeNull();
    expect(bridge.importBundle).not.toHaveBeenCalled();

    overlay.unmount();
    mounted.splice(mounted.indexOf(overlay), 1);
    drag('drop', [new File(['x'], 'ci-heatmap.damocles-artifact')]);
    expect(bridge.importBundle).toHaveBeenCalledOnce();
  });

  it('leaves the shell\'s own file drags, which mention a file, to the composer', async () => {
    const { bridge } = mountDrop();
    expect(drag('dragenter', [], ['Files', FILE_DRAG_MIME]).defaultPrevented).toBe(false);
    expect(drag('dragenter', [], ['text/plain']).defaultPrevented).toBe(false);
    await flushPromises();
    expect(target()).toBeNull();
    drag('drop', [new File(['x'], 'a.damocles-artifact')], ['Files', FILE_DRAG_MIME]);
    expect(bridge.importBundle).not.toHaveBeenCalled();
  });
});
