// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import StarredTabs from '../components/StarredTabs.vue';
import { CHAT_LIST_STORE, createChatListStore } from '../chat-list-store';
import { shellI18n } from '../i18n';
import { chat } from './fakes';
import type { DamoclesShellApi, ShellStarredChat } from '../../preload/shell-channels';
import type { OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';

type Api = Pick<DamoclesShellApi, 'selectChat' | 'setStarred' | 'moveStarred' | 'requestOverlay' | 'listChats' | 'searchChats'>;

const STARS: readonly ShellStarredChat[] = [{ id: 'a', projectKey: 'p1' }, { id: 'b', projectKey: 'p1', title: 'Published B' }, { id: 'c', projectKey: 'p1' }];
const PLACES = new Map([['p1', { project: 'alpha' }], ['p2', { project: 'beta' }], ['ssh+h1|app', { project: 'app', host: 'prod-1' }]]);
const mounted: VueWrapper[] = [];
let api: Api;
let answer: OverlayAnswer;

function fakeApi(): Api {
  return {
    selectChat: vi.fn(async () => ({ ok: true as const })),
    setStarred: vi.fn(async () => {}),
    moveStarred: vi.fn(async () => true),
    requestOverlay: vi.fn(async (_request: OverlayRequest) => answer),
    listChats: vi.fn(async () => null),
    searchChats: vi.fn(async () => null),
  };
}

// The selected project's list holds a and c, so b shows the title main published with its star.
function mountTabs(starred: readonly ShellStarredChat[] = STARS, selectedChatId: string | undefined = 'a'): VueWrapper {
  const store = createChatListStore(api);
  store.list.value = {
    projectKey: 'p1',
    chats: [chat({ id: 'a', title: 'Fix login' }), chat({ id: 'c', title: '', status: 'running' })],
    tags: [],
    worktrees: [],
    projectFolder: { counts: { needsYou: 0, running: 0 } },
  };
  const wrapper = mount(StarredTabs, {
    props: { api, starred, projectKey: 'p1', selectedChatId, places: PLACES },
    global: { plugins: [shellI18n], provide: { [CHAT_LIST_STORE as symbol]: store } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

const tabs = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="starred-tab"]');
const tab = (wrapper: VueWrapper, id: string) => wrapper.get(`[data-testid="starred-tab"][data-chat-id="${id}"]`);
const key = (init: KeyboardEventInit): KeyboardEvent => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
const pointer = (type: string, clientX: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientX, clientY: 10 });

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  api = fakeApi();
  answer = { kind: 'dismissed' };
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.documentElement.removeAttribute('data-reduced-motion');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Starred tabs', () => {
  it('lists the starred chats in main\'s order, titled from the chat list, else as main published them, with their state', () => {
    const wrapper = mountTabs();
    expect(wrapper.get('[role="tablist"]').attributes('aria-label')).toBe('Starred chats');
    expect(tabs(wrapper).map((each) => each.get('[data-testid="starred-tab-title"]').text())).toEqual(['Fix login', 'Published B', 'New chat']);
    expect(tab(wrapper, 'c').attributes('data-chat-state')).toBe('running');
    expect(tab(wrapper, 'c').text()).toContain('Running');
    // the list lacks b and main published no state for it
    expect(tab(wrapper, 'b').attributes('data-chat-state')).toBeUndefined();
  });

  it('names where a chat of another project is, in its tooltip and description, and marks one whose host is not connected', async () => {
    const wrapper = mountTabs([
      { id: 'a', projectKey: 'p1' },
      // the selected project's list holds a chat c, which is not this star's chat
      { id: 'c', projectKey: 'p2', title: 'Beta chat', status: 'idle' },
      { id: 'r', projectKey: 'ssh+h1|app', title: 'Deploy', offline: true },
    ]);
    expect(tab(wrapper, 'a').attributes('title')).toBe('Fix login');
    expect(tab(wrapper, 'a').attributes('aria-description')).toBeUndefined();
    expect(tab(wrapper, 'a').attributes('data-elsewhere')).toBeUndefined();
    expect(tab(wrapper, 'c').attributes('title')).toBe('Beta chat\nbeta');
    expect(tab(wrapper, 'c').attributes('aria-description')).toBe('beta');
    expect(tab(wrapper, 'c').attributes('data-chat-state')).toBe('idle');
    const offline = tab(wrapper, 'r');
    expect(offline.attributes('title')).toBe('Deploy\napp on prod-1\nprod-1 is not connected');
    expect(offline.attributes('aria-description')).toBe('app on prod-1, prod-1 is not connected');
    expect(offline.attributes('data-offline')).toBe('true');
    expect(offline.attributes('data-chat-state')).toBeUndefined();
    expect(offline.find('[data-testid="starred-tab-offline"]').exists()).toBe(true);
    // the description says the place once; nothing in the tab's content repeats it
    expect(offline.findAll('.sr-only')).toHaveLength(0);
    await offline.trigger('click');
    expect(api.selectChat).toHaveBeenCalledWith('r');
  });

  it('shows another project\'s name after the title, muted, shrinking first and out of the accessible name', () => {
    const wrapper = mountTabs([{ id: 'a', projectKey: 'p1' }, { id: 'r', projectKey: 'ssh+h1|app', title: 'Deploy' }]);
    expect(tab(wrapper, 'a').find('[data-testid="starred-tab-project"]').exists()).toBe(false);
    expect(tab(wrapper, 'a').get('[data-testid="starred-tab-title"]').classes()).toContain('flex-1');
    const other = tab(wrapper, 'r');
    const project = other.get('[data-testid="starred-tab-project"]');
    expect(project.text()).toBe('app');
    expect(project.attributes('aria-hidden')).toBe('true');
    expect(project.classes()).toEqual(expect.arrayContaining(['text-(--d-faint-text)', 'truncate', 'min-w-0', 'flex-[1_999_auto]']));
    expect(other.get('[data-testid="starred-tab-title"]').classes()).toEqual(expect.arrayContaining(['flex-[0_1_auto]', 'truncate']));
    expect(other.get('[data-testid="starred-tab-title"]').element.nextElementSibling).toBe(project.element);
  });

  it('shows the state main published for a chat of another project, and says it to a screen reader', () => {
    const wrapper = mountTabs([
      { id: 'w', projectKey: 'p2', title: 'Waiting', status: 'waiting' },
      { id: 'r', projectKey: 'p2', title: 'Running', status: 'running' },
    ]);
    expect(tab(wrapper, 'w').attributes('data-chat-state')).toBe('waiting');
    expect(tab(wrapper, 'w').get('.sr-only').text()).toBe(', Needs you');
    expect(tab(wrapper, 'w').find('.d-pulsing').exists()).toBe(true);
    expect(tab(wrapper, 'r').attributes('data-chat-state')).toBe('running');
    expect(tab(wrapper, 'r').get('.sr-only').text()).toBe(', Running');
    expect(tab(wrapper, 'r').find('.d-spinning').exists()).toBe(true);
  });

  it('marks the open chat\'s tab bold over an accent underline, the one tab stop, with × shown; the others show × on hover', () => {
    const wrapper = mountTabs(STARS, 'b');
    const open = tab(wrapper, 'b');
    expect(open.attributes('aria-selected')).toBe('true');
    expect(open.classes()).toEqual(expect.arrayContaining(['font-semibold', 'after:bg-(--d-accent-fill)']));
    expect(open.attributes('tabindex')).toBe('0');
    expect(open.get('[data-testid="starred-tab-unstar"]').classes()).not.toContain('opacity-0');
    const other = tab(wrapper, 'a');
    expect(other.attributes('aria-selected')).toBe('false');
    expect(other.attributes('tabindex')).toBe('-1');
    expect(other.get('[data-testid="starred-tab-unstar"]').classes()).toEqual(expect.arrayContaining(['opacity-0', 'group-hover/tab:opacity-100']));
  });

  it('keeps each tab at least 6rem and the row at least every tab\'s minimum, so the strip scrolls past it', () => {
    const wrapper = mountTabs();
    expect(tab(wrapper, 'a').classes()).toEqual(expect.arrayContaining(['min-w-24', 'max-w-52']));
    expect((wrapper.get('[data-testid="starred-tab-strip"] > div').element as HTMLElement).style.minWidth).toBe('calc(3 * 6rem + 2 * 0.25rem)');
    expect(wrapper.get('[data-testid="starred-tab-strip"]').classes()).toContain('d-overflow-strip');
  });

  it('opens a chat on click and unstars it with ×, which opens nothing', async () => {
    const wrapper = mountTabs();
    await tab(wrapper, 'b').trigger('click');
    expect(api.selectChat).toHaveBeenCalledWith('b');
    await tab(wrapper, 'c').get('[data-testid="starred-tab-unstar"]').trigger('click');
    expect(api.setStarred).toHaveBeenCalledWith('c', false);
    expect(api.selectChat).toHaveBeenCalledTimes(1);
  });

  it('moves focus with Left, Right, Home and End, opens with Enter, and unstars with Delete', async () => {
    const wrapper = mountTabs();
    const a = tab(wrapper, 'a').element as HTMLElement;
    a.focus();
    a.dispatchEvent(key({ key: 'ArrowRight' }));
    expect(document.activeElement).toBe(tab(wrapper, 'b').element);
    (document.activeElement as HTMLElement).dispatchEvent(key({ key: 'End' }));
    expect(document.activeElement).toBe(tab(wrapper, 'c').element);
    (document.activeElement as HTMLElement).dispatchEvent(key({ key: 'ArrowRight' }));
    expect(document.activeElement).toBe(a);
    a.dispatchEvent(key({ key: 'ArrowLeft' }));
    expect(document.activeElement).toBe(tab(wrapper, 'c').element);
    (document.activeElement as HTMLElement).dispatchEvent(key({ key: 'Home' }));
    expect(document.activeElement).toBe(a);
    a.dispatchEvent(key({ key: 'Enter' }));
    expect(api.selectChat).toHaveBeenCalledWith('a');
    a.dispatchEvent(key({ key: 'Delete' }));
    expect(api.setStarred).toHaveBeenCalledWith('a', false);
  });

  it('hands focus to the neighbour of a tab Delete unstarred once main published the unstar, and keeps it on a tab main refused to unstar', async () => {
    const wrapper = mountTabs();
    const a = tab(wrapper, 'a').element as HTMLElement;
    a.focus();
    a.dispatchEvent(key({ key: 'Delete' }));
    await flushPromises();
    expect(document.activeElement).toBe(a);
    await wrapper.setProps({ starred: STARS.slice(1) });
    await flushPromises();
    expect(document.activeElement).toBe(tab(wrapper, 'b').element);

    // a refusal answers too, and main publishes the stars unchanged
    (document.activeElement as HTMLElement).dispatchEvent(key({ key: 'Delete' }));
    await flushPromises();
    await wrapper.setProps({ starred: [...STARS.slice(1)] });
    await flushPromises();
    expect(document.activeElement).toBe(tab(wrapper, 'b').element);
  });

  // The grid shows the strip only while a chat is starred, so the last unstar unmounts it.
  it('asks its parent for a focus target when the last tab Delete unstarred goes, and not for one unstarred with ×', async () => {
    const starred = ref<readonly ShellStarredChat[]>([{ id: 'a', projectKey: 'p1' }]);
    const onLeave = vi.fn();
    const Grid = defineComponent(() => () => (starred.value.length > 0
      ? h(StarredTabs, { api, starred: starred.value, projectKey: 'p1', selectedChatId: 'a', places: PLACES, onLeave })
      : h('p')));
    const wrapper = mount(Grid, { global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    const a = wrapper.get('[data-testid="starred-tab"]').element as HTMLElement;
    a.focus();
    a.dispatchEvent(key({ key: 'Delete' }));
    await flushPromises();
    expect(onLeave).not.toHaveBeenCalled();
    starred.value = [];
    await flushPromises();
    expect(onLeave).toHaveBeenCalledTimes(1);

    starred.value = [{ id: 'a', projectKey: 'p1' }];
    await flushPromises();
    await wrapper.get('[data-testid="starred-tab-unstar"]').trigger('click');
    await flushPromises();
    starred.value = [];
    await flushPromises();
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('reorders the focused tab with Ctrl+Shift+PageUp/PageDown, taking the keys at either end too', () => {
    const wrapper = mountTabs();
    const a = tab(wrapper, 'a').element as HTMLElement;
    const down = key({ key: 'PageDown', ctrlKey: true, shiftKey: true });
    a.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(api.moveStarred).toHaveBeenCalledWith('a', 1);
    const up = key({ key: 'PageUp', ctrlKey: true, shiftKey: true });
    a.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(api.moveStarred).toHaveBeenCalledTimes(1);
  });

  it('opens the tab menu with Shift+F10: Open, Move left, Move right and Unstar, each acting on the tab', async () => {
    const wrapper = mountTabs();
    answer = { kind: 'menu', itemId: 'moveRight' };
    tab(wrapper, 'a').element.dispatchEvent(key({ key: 'F10', shiftKey: true }));
    await flushPromises();
    const request = vi.mocked(api.requestOverlay).mock.calls[0]![0];
    expect(request.kind).toBe('menu');
    if (request.kind !== 'menu') return;
    expect(request.label).toBe('Fix login tab');
    expect(request.items.map((item) => (item.kind === 'item' ? `${item.id}${item.disabled ? ' (disabled)' : ''}` : '-'))).toEqual(['open', '-', 'moveLeft (disabled)', 'moveRight', '-', 'unstar']);
    expect(api.moveStarred).toHaveBeenCalledWith('a', 1);

    answer = { kind: 'menu', itemId: 'unstar' };
    await tab(wrapper, 'c').trigger('contextmenu');
    await flushPromises();
    expect(api.setStarred).toHaveBeenCalledWith('c', false);
    answer = { kind: 'menu', itemId: 'open' };
    await tab(wrapper, 'b').trigger('contextmenu');
    await flushPromises();
    expect(api.selectChat).toHaveBeenCalledWith('b');
  });

  it('moves nothing itself: the published order moves the tab, which slides into place and is announced', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    const wrapper = mountTabs();
    tab(wrapper, 'a').element.dispatchEvent(key({ key: 'PageDown', ctrlKey: true, shiftKey: true }));
    await nextTick();
    expect(tabs(wrapper).map((each) => each.attributes('data-chat-id'))).toEqual(['a', 'b', 'c']);

    await wrapper.setProps({ starred: [STARS[1]!, STARS[0]!, STARS[2]!] });
    await flushPromises();
    expect(tabs(wrapper).map((each) => each.attributes('data-chat-id'))).toEqual(['b', 'a', 'c']);
    expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Fix login moved to position 2 of 3');
    expect(tab(wrapper, 'a').classes()).toContain('t-row-move');
  });

  it('announces a later order change by what moved, not by a move main refused', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.mocked(api.moveStarred).mockResolvedValueOnce(false);
    const wrapper = mountTabs();
    tab(wrapper, 'b').element.dispatchEvent(key({ key: 'PageDown', ctrlKey: true, shiftKey: true }));
    await flushPromises();
    await wrapper.setProps({ starred: [STARS[1]!, STARS[0]!, STARS[2]!] });
    await flushPromises();
    expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Fix login moved to position 2 of 3');
  });

  it('marks the slot of a dragged tab with one accent line, the other tabs staying put, and asks main for the move on the drop', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const wrapper = mountTabs();
    const line = () => wrapper.find('[data-testid="starred-tab-drop-line"]');

    tab(wrapper, 'a').element.dispatchEvent(pointer('pointerdown', 50));
    window.dispatchEvent(pointer('pointermove', 60));
    await nextTick();
    expect(tab(wrapper, 'a').attributes('data-dragging')).toBe('true');
    expect(line().exists()).toBe(false);

    window.dispatchEvent(pointer('pointermove', 160));
    await nextTick();
    expect(wrapper.findAll('[data-testid="starred-tab-drop-line"]')).toHaveLength(1);
    expect(line().attributes('aria-hidden')).toBe('true');
    expect(line().classes()).toContain('bg-(--d-accent-fill)');
    expect((line().element as HTMLElement).style.left).toBe('200px');
    for (const id of ['b', 'c']) {
      expect((tab(wrapper, id).element as HTMLElement).style.transform, id).toBe('');
      expect(tab(wrapper, id).classes(), id).not.toContain('t-row-move');
    }
    window.dispatchEvent(pointer('pointermove', 260));
    await nextTick();
    expect((line().element as HTMLElement).style.left).toBe('300px');

    window.dispatchEvent(pointer('pointerup', 260));
    await flushPromises();
    expect(api.moveStarred).toHaveBeenCalledWith('a', 2);
    expect(line().exists()).toBe(false);
  });

  it('keeps a dropped tab where it was let go through a state that lands before main answers the move', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    let answer!: (saved: boolean) => void;
    vi.mocked(api.moveStarred).mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const wrapper = mountTabs();
    tab(wrapper, 'a').element.dispatchEvent(pointer('pointerdown', 50));
    window.dispatchEvent(pointer('pointermove', 60));
    window.dispatchEvent(pointer('pointermove', 260));
    window.dispatchEvent(pointer('pointerup', 260));
    await flushPromises();
    await wrapper.setProps({ starred: [...STARS] });
    await flushPromises();
    expect(tab(wrapper, 'a').attributes('data-dragging')).toBe('true');
    answer(true);
    await wrapper.setProps({ starred: [STARS[1]!, STARS[2]!, STARS[0]!] });
    await flushPromises();
    expect(tab(wrapper, 'a').attributes('data-dragging')).toBeUndefined();
  });

  it('announces a move without the slide under reduced motion', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    const wrapper = mountTabs();
    await wrapper.setProps({ starred: [STARS[0]!, STARS[2]!, STARS[1]!] });
    await flushPromises();
    expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Published B moved to position 3 of 3');
    expect(tabs(wrapper).some((each) => each.classes().includes('t-row-move'))).toBe(false);
  });
});
