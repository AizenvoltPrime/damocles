// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ChatConnection } from '@shared/host-connection';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import { useDockCardVisibility } from '@/composables/useDockCardVisibility';
import { SHOWN_HOLD_MS } from '@/composables/trusted-hold';
import { useConnectionStore } from '@/stores/useConnectionStore';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { usePromptQueueStore } from '@/stores/usePromptQueueStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { installVisibilityObserver } from '@/__tests__/visibility-observer';
import { installResizeObserver } from '@/__tests__/resize-observer';

// the setup file ends the shown hold at once; a reveal that moves a card restarts the real one
vi.unmock('@/composables/trusted-hold');

let wrapper: VueWrapper | null = null;
let push: (next: ChatConnection) => void = () => undefined;

beforeEach(() => {
  setActivePinia(createPinia());
  vi.useFakeTimers();
  // only what the connection store and the queue's sign-ins read of main's bridge
  window.damoclesBridge = {
    getHost: () => undefined,
    onHost: () => () => undefined,
    getConnection: () => undefined,
    onConnection: (listener: (next: ChatConnection) => void) => {
      push = listener;
      return () => undefined;
    },
  } as unknown as NonNullable<typeof window.damoclesBridge>;
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { damoclesBridge?: unknown }).damoclesBridge;
});

const raise = (id: string): void => usePermissionStore().addPermission(id, { owner: { kind: 'main' }, toolName: 'Bash' });

/** The card of the permission `p1`, which the queue shows. */
function card(): VueWrapper {
  raise('p1');
  const Card = defineComponent({
    setup() {
      const root = ref<HTMLElement | null>(null);
      const { isVisible, explain } = useDockCardVisibility(root, 'permission', 'p1');
      return () => h('section', { ref: root, 'data-visible': String(isVisible.value), 'data-explain': String(explain.value) });
    },
  });
  wrapper = mount(Card, { attachTo: document.body });
  return wrapper;
}

describe('a card of the chat page\'s prompts', () => {
  it('is checked only where the host paints theme CSS', async () => {
    const visibility = installVisibilityObserver(false);
    useSettingsStore().setHostCapabilities(VSCODE_HOST_CAPABILITIES);
    const w = card();
    await nextTick();
    vi.advanceTimersByTime(SHOWN_HOLD_MS);
    await nextTick();
    expect(visibility.observed()).toEqual([]);
    expect(w.attributes('data-visible')).toBe('true');

    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, damoclesTheme: true });
    await nextTick();
    expect(visibility.observed()).toEqual([w.element]);
    expect(w.attributes('data-visible')).toBe('false');
  });

  // The prompts are dimmed while the host is away, which the check reads as not visible; the page says why above them.
  it('is held without saying that it checks its visibility while its host is away', async () => {
    installVisibilityObserver(false);
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, damoclesTheme: true });
    const connection = useConnectionStore();
    connection.attach();
    push({ state: { phase: 'offline' }, queued: [] } as unknown as ChatConnection);
    expect(connection.awayShown).toBe(true);
    const w = card();
    await nextTick();
    vi.advanceTimersByTime(2000);
    await nextTick();
    expect(w.attributes('data-visible')).toBe('false');
    expect(w.attributes('data-explain')).toBe('false');

    push({ state: { phase: 'connected' }, queued: [] } as unknown as ChatConnection);
    await nextTick();
    expect(w.attributes('data-explain')).toBe('true');
  });
});

describe('the hold of a card of the chat page\'s prompts', () => {
  /** A card shown and settled where nothing is checked. */
  async function settledCard(): Promise<VueWrapper> {
    useSettingsStore().setHostCapabilities(VSCODE_HOST_CAPABILITIES);
    const w = card();
    await nextTick();
    vi.advanceTimersByTime(SHOWN_HOLD_MS);
    await nextTick();
    expect(w.attributes('data-visible')).toBe('true');
    return w;
  }

  // The page draws the next card a flush after the queue moves on, and a press before that is on this one.
  it('is on from the moment the queue shows another prompt or none', async () => {
    const w = await settledCard();
    const ready = (): string | null => w.element.getAttribute('data-trusted-ready');
    raise('p2');
    expect(ready()).toBe('true');
    usePromptQueueStore().step(1);
    expect(ready()).toBe('false');
    usePromptQueueStore().step(-1);
    expect(ready()).toBe('true');
    usePermissionStore().removePermission('p2');
    usePermissionStore().removePermission('p1');
    expect(ready()).toBe('false');
  });

  // The second click of a double-click would land on whatever the reveal scrolled under a pointer that has not moved.
  it('starts again, whole, when a reveal moves the card', async () => {
    const resizes = installResizeObserver();
    const fold = 600;
    let [top, height] = [400, 200];
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => DOMRect.fromRect({ x: 0, y: top, width: 100, height }));
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {
      top = fold - height;
    });
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(fold);
    const w = await settledCard();
    height = 300;
    resizes.resize(w.element);
    await nextTick();
    expect(w.attributes('data-visible')).toBe('false');

    vi.advanceTimersByTime(SHOWN_HOLD_MS - 1);
    await nextTick();
    expect(w.attributes('data-visible')).toBe('false');
    vi.advanceTimersByTime(1);
    await nextTick();
    expect(w.attributes('data-visible')).toBe('true');
  });
});
