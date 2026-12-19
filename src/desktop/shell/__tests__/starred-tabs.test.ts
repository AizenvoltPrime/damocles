// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import StarredTabs from '../components/StarredTabs.vue';
import TabContour from '../components/TabContour.vue';
import StarredGroupChip from '../components/StarredGroupChip.vue';
import { AA, contrast, luminance } from '@shared/themes/contrast';
import { colorMix, over, parseHex, TRANSPARENT, type Rgba } from '@shared/themes/color';
import { HUES, hueToken, LOOK_KINDS, onHueToken } from '@shared/themes/tokens';
import { spacedRemPx } from '@/composables/useRemPx';
import { THEME_PALETTES } from '../../theme-palettes';
import { CHAT_LIST_STORE, createChatListStore } from '../chat-list-store';
import { shellI18n } from '../i18n';
import { chat, FakeResizeObserver } from './fakes';
import type { DamoclesShellApi, ShellStarredChat, ShellStarredGroup, StarredEdit } from '../../preload/shell-channels';
import type { OverlayAnswer, OverlayMenuItem, OverlayRequest } from '../../preload/overlay-channels';

type Api = Pick<DamoclesShellApi, 'selectChat' | 'setStarred' | 'editStarred' | 'requestOverlay' | 'listChats' | 'searchChats'>;

const STARS: readonly ShellStarredChat[] = [{ id: 'a', projectKey: 'p1' }, { id: 'b', projectKey: 'p1', title: 'Published B' }, { id: 'c', projectKey: 'p1' }];
const PLACES = new Map([['p1', { project: 'alpha' }], ['p2', { project: 'beta' }], ['ssh+h1|app', { project: 'app', host: 'prod-1' }]]);
const mounted: VueWrapper[] = [];
let api: Api;
let answer: OverlayAnswer;

function fakeApi(): Api {
  return {
    selectChat: vi.fn(async () => ({ ok: true as const })),
    setStarred: vi.fn(async () => {}),
    editStarred: vi.fn(async (_edit: StarredEdit) => ({ saved: true })),
    requestOverlay: vi.fn(async (_request: OverlayRequest) => answer),
    listChats: vi.fn(async () => null),
    searchChats: vi.fn(async () => null),
  };
}

// The selected project's list holds a and c, so b shows the title main published with its star.
function mountTabs(starred: readonly ShellStarredChat[] = STARS, selectedChatId: string | undefined = 'a', groups: readonly ShellStarredGroup[] = []): VueWrapper {
  const store = createChatListStore(api);
  store.list.value = {
    projectKey: 'p1',
    chats: [chat({ id: 'a', title: 'Fix login' }), chat({ id: 'c', title: '', status: 'running' })],
    tags: [],
    worktrees: [],
    projectFolder: { counts: { needsYou: 0, running: 0 } },
  };
  const wrapper = mount(StarredTabs, {
    props: { api, starred, groups, nextGroupTone: 'accent', projectKey: 'p1', selectedChatId, places: PLACES },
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

// spacedRemPx's probe measures once: read before any test mocks the layout, it holds the 16px rem of density 1
beforeAll(() => {
  spacedRemPx(1);
});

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
    expect(tab(wrapper, 'c').text()).toContain(', running');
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
    expect(tab(wrapper, 'w').get('.sr-only').text()).toBe(', needs you');
    expect(tab(wrapper, 'w').find('.d-pulsing').exists()).toBe(true);
    expect(tab(wrapper, 'r').attributes('data-chat-state')).toBe('running');
    expect(tab(wrapper, 'r').get('.sr-only').text()).toBe(', running');
    expect(tab(wrapper, 'r').find('.d-spinning').exists()).toBe(true);
  });

  it('raises the open chat\'s tab, bold, the one tab stop, with × shown; the others show × on hover', () => {
    const wrapper = mountTabs(STARS, 'b');
    const open = tab(wrapper, 'b');
    expect(open.attributes('aria-selected')).toBe('true');
    expect(open.classes()).toEqual(expect.arrayContaining(['font-semibold', 'text-(--d-text)', 'z-2']));
    expect(open.attributes('tabindex')).toBe('0');
    expect(open.get('[data-testid="starred-tab-unstar"]').classes()).not.toContain('opacity-0');
    const other = tab(wrapper, 'a');
    expect(other.attributes('aria-selected')).toBe('false');
    expect(other.attributes('tabindex')).toBe('-1');
    expect(other.get('[data-testid="starred-tab-unstar"]').classes()).toEqual(expect.arrayContaining(['opacity-0', 'group-hover/tab:opacity-100']));
  });

  it('draws only the open tab\'s contour, in the header\'s color, and no tab an underline', () => {
    const wrapper = mountTabs(STARS, 'b');
    const contours = wrapper.findAll('[data-testid="tab-contour"]');
    expect(contours).toHaveLength(1);
    expect(contours[0]!.element.parentElement).toBe(tab(wrapper, 'b').element);
    expect(contours[0]!.attributes('aria-hidden')).toBe('true');
    // one flare before the tab, which the contour's path is drawn from whatever the density
    expect((contours[0]!.element as SVGElement).style.insetInlineStart).toBe('-0.5rem');
    expect(contours[0]!.classes().filter((name) => name.includes('inset-s'))).toEqual([]);
    for (const each of tabs(wrapper)) expect(each.classes().filter((name) => name.includes('after:')), each.attributes('data-chat-id')).toEqual([]);
  });

  // The strip is the recessed band over the header, every tab flat, with no border between them
  it('raises no tab while the open chat is not starred, and draws no border under the strip', () => {
    const wrapper = mountTabs(STARS, 'x');
    expect(wrapper.find('[data-testid="tab-contour"]').exists()).toBe(false);
    for (const each of tabs(wrapper)) {
      expect(each.attributes('aria-selected')).toBe('false');
      expect(each.classes()).not.toContain('font-semibold');
      expect(each.classes()).toContain('hover:bg-(--d-hover)');
    }
    const root = wrapper.get('[data-testid="starred-tabs"]');
    expect(root.classes().filter((name) => /^border|bg-/.test(name))).toEqual([]);
  });

  it('separates flat tabs with a line, hidden at the strip\'s start, beside the raised tab and beside a hovered tab', () => {
    const wrapper = mountTabs(STARS, 'b');
    const hides = ['first:before:bg-transparent', 'hover:before:bg-transparent', '[:hover+&]:before:bg-transparent', '[[aria-selected=true]+&]:before:bg-transparent'];
    for (const id of ['a', 'c']) expect(tab(wrapper, id).classes(), id).toEqual(expect.arrayContaining(['before:bg-(--d-border2)', ...hides]));
    // the raised tab draws none of its own
    expect(tab(wrapper, 'b').classes().filter((name) => name.startsWith('before:bg-'))).toEqual([]);
  });

  it('keeps each tab at least 6rem and the row at least every tab\'s minimum, so the strip scrolls past it', () => {
    const wrapper = mountTabs();
    expect(tab(wrapper, 'a').classes()).toEqual(expect.arrayContaining(['min-w-24', 'max-w-52']));
    expect((wrapper.get('[data-testid="starred-tab-strip"] > div').element as HTMLElement).style.minWidth).toBe('calc(var(--spacing) * 77)');
    expect(wrapper.get('[data-testid="starred-tab-strip"]').classes()).toContain('d-overflow-strip');
  });

  // A chat holding a draft shows the unsaved dot in the close slot, and × on hover or focus
  it('puts a draft\'s dot in the close slot, showing × on hover or focus, and adds ", draft" to the tab\'s name', () => {
    const wrapper = mountTabs([{ id: 'a', projectKey: 'p1' }, { id: 'b', projectKey: 'p1', title: 'Published B', draft: true }, { id: 'w', projectKey: 'p2', title: 'Waiting', status: 'waiting', draft: true }], 'b');
    for (const id of ['b', 'w']) {
      const close = tab(wrapper, id).get('[data-testid="starred-tab-unstar"]');
      expect(close.classes(), id).not.toContain('opacity-0');
      const dot = close.get('[data-testid="starred-tab-draft-dot"]');
      expect(dot.attributes('aria-hidden')).toBe('true');
      expect(dot.classes()).toEqual(expect.arrayContaining(['bg-(--d-text)', 'group-hover/tab:opacity-0', 'group-focus-visible/tab:opacity-0']));
      expect(close.get('svg').classes()).toEqual(expect.arrayContaining(['opacity-0', 'group-hover/tab:opacity-100', 'group-focus-visible/tab:opacity-100']));
    }
    expect(tab(wrapper, 'b').get('.sr-only').text()).toBe(', draft');
    expect(tab(wrapper, 'w').get('.sr-only').text()).toBe(', needs you, draft');
    expect(tab(wrapper, 'a').find('[data-testid="starred-tab-draft-dot"]').exists()).toBe(false);
    expect(tab(wrapper, 'a').find('.sr-only').exists()).toBe(false);
  });

  it('takes the draft from the shown list for a chat of the selected project, and titles a new chat by its draft', () => {
    const store = createChatListStore(api);
    store.list.value = {
      projectKey: 'p1',
      chats: [chat({ id: 'a', title: 'Fix login', draft: true }), chat({ id: 'new:1', title: '', draft: true, draftTitle: 'Add retry to the upload worker' })],
      tags: [],
      worktrees: [],
      projectFolder: { counts: { needsYou: 0, running: 0 } },
    };
    const wrapper = mount(StarredTabs, {
      props: { api, starred: [{ id: 'a', projectKey: 'p1' }, { id: 'new:1', projectKey: 'p1', title: '' }, { id: 'new:2', projectKey: 'p2', title: '', draft: true, draftTitle: 'Other project draft' }], groups: [], nextGroupTone: 'accent', projectKey: 'p1', selectedChatId: undefined, places: PLACES },
      global: { plugins: [shellI18n], provide: { [CHAT_LIST_STORE as symbol]: store } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    expect(tab(wrapper, 'a').find('[data-testid="starred-tab-draft-dot"]').exists()).toBe(true);
    expect(tab(wrapper, 'new:1').get('[data-testid="starred-tab-title"]').text()).toBe('Add retry to the upload worker');
    expect(tab(wrapper, 'new:2').get('[data-testid="starred-tab-title"]').text()).toBe('Other project draft');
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
      ? h(StarredTabs, { api, starred: starred.value, groups: [], nextGroupTone: 'accent', projectKey: 'p1', selectedChatId: 'a', places: PLACES, onLeave })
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
    expect(api.editStarred).toHaveBeenCalledWith({ kind: 'move', chatId: 'a', before: 'c', groupId: null });
    const up = key({ key: 'PageUp', ctrlKey: true, shiftKey: true });
    a.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(api.editStarred).toHaveBeenCalledTimes(1);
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
    expect(request.items.map((item) => (item.kind === 'item' ? `${item.id}${item.disabled ? ' (disabled)' : ''}` : item.kind === 'submenu' ? `${item.id} >` : '-'))).toEqual(['open', '-', 'moveLeft (disabled)', 'moveRight', '-', 'newGroup', '-', 'unstar']);
    expect(api.editStarred).toHaveBeenCalledWith({ kind: 'move', chatId: 'a', before: 'c', groupId: null });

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
    vi.mocked(api.editStarred).mockResolvedValueOnce({ saved: false });
    const wrapper = mountTabs();
    tab(wrapper, 'b').element.dispatchEvent(key({ key: 'PageDown', ctrlKey: true, shiftKey: true }));
    await flushPromises();
    await wrapper.setProps({ starred: [STARS[1]!, STARS[0]!, STARS[2]!] });
    await flushPromises();
    expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Fix login moved to position 2 of 3');
  });

  it('slides the tabs between a dragged tab\'s place and its slot aside, with no line, and asks main for the move on the drop', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const wrapper = mountTabs();
    const shift = (id: string): string => (tab(wrapper, id).element as HTMLElement).style.transform;

    tab(wrapper, 'a').element.dispatchEvent(pointer('pointerdown', 50));
    window.dispatchEvent(pointer('pointermove', 60));
    await nextTick();
    expect(tab(wrapper, 'a').attributes('data-dragging')).toBe('true');
    expect([shift('b'), shift('c')]).toEqual(['', '']);

    window.dispatchEvent(pointer('pointermove', 160));
    await nextTick();
    expect([shift('b'), shift('c')]).toEqual(['translateX(-100px)', '']);
    expect(tab(wrapper, 'b').classes()).toContain('t-gap-move');
    window.dispatchEvent(pointer('pointermove', 260));
    await nextTick();
    expect([shift('b'), shift('c')]).toEqual(['translateX(-100px)', 'translateX(-100px)']);

    window.dispatchEvent(pointer('pointerup', 260));
    await flushPromises();
    expect(api.editStarred).toHaveBeenCalledWith({ kind: 'move', chatId: 'a', before: null, groupId: null });
    // the open chat's tab opens nothing as its drag starts
    expect(api.selectChat).not.toHaveBeenCalled();
    await wrapper.setProps({ starred: [STARS[1]!, STARS[2]!, STARS[0]!] });
    await flushPromises();
    expect(tabs(wrapper).map((each) => each.attributes('data-chat-id'))).toEqual(['b', 'c', 'a']);
    expect([shift('a'), shift('b'), shift('c')]).toEqual(['', '', '']);
  });

  it('draws the dragged tab as the raised tab, with the contour', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const offline: readonly ShellStarredChat[] = [STARS[0]!, { ...STARS[1]!, offline: true }, STARS[2]!];
    const wrapper = mountTabs(offline);
    tab(wrapper, 'b').element.dispatchEvent(pointer('pointerdown', 150));
    window.dispatchEvent(pointer('pointermove', 160));
    await nextTick();
    expect(tab(wrapper, 'b').find('[data-testid="tab-contour"]').exists()).toBe(true);
    expect(tab(wrapper, 'b').classes()).toEqual(expect.arrayContaining(['font-semibold', 'text-(--d-text)']));
    expect(tab(wrapper, 'b').classes()).not.toContain('mb-1');
    expect(wrapper.findAll('[data-testid="tab-contour"]')).toHaveLength(2);
  });

  // Chromium truncates a timer's delay to whole ms and coarsens performance.now(), so the hold timer can find the time not up.
  it('arms a hold whose pointer rests, though its timer fires a little before the hold time is up', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const wrapper = mountTabs();
      tab(wrapper, 'b').element.dispatchEvent(pointer('pointerdown', 150));
      window.dispatchEvent(pointer('pointermove', 160));
      window.dispatchEvent(pointer('pointermove', 80));
      await nextTick();
      const announcement = wrapper.get('[data-testid="starred-tab-announcement"]');
      expect(announcement.text()).toBe('');

      now = 1249.5;
      vi.advanceTimersByTime(250);
      await nextTick();
      expect(tab(wrapper, 'a').attributes('data-hold-target')).toBeUndefined();
      now = 1250.5;
      vi.advanceTimersByTime(1);
      await flushPromises();
      expect(announcement.text()).toBe('Release to make a group with Fix login');
      expect(tab(wrapper, 'a').attributes('data-hold-target')).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  // The dragged tab is the open one, as in Edge
  it('opens the chat of a tab once its drag starts, and not again as it moves, nor back on Escape', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const wrapper = mountTabs();
    tab(wrapper, 'b').element.dispatchEvent(pointer('pointerdown', 150));
    window.dispatchEvent(pointer('pointermove', 152));
    expect(api.selectChat).not.toHaveBeenCalled();
    window.dispatchEvent(pointer('pointermove', 160));
    window.dispatchEvent(pointer('pointermove', 260));
    await nextTick();
    expect(api.selectChat).toHaveBeenCalledTimes(1);
    // keys, Escape among them, still reach the strip while the drag runs
    expect(api.selectChat).toHaveBeenCalledWith('b', { focus: false });
    await wrapper.setProps({ selectedChatId: 'b' });
    expect(tab(wrapper, 'b').attributes('data-dragging')).toBe('true');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(tab(wrapper, 'b').attributes('data-dragging')).toBeUndefined();
    // the release after Escape drops nothing
    window.dispatchEvent(pointer('pointerup', 260));
    await flushPromises();
    expect(api.selectChat).toHaveBeenCalledTimes(1);
    expect(api.editStarred).not.toHaveBeenCalled();
  });

  // No connect prompt starts mid-drag
  it('reorders the tab of a chat whose host is offline without opening it', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const wrapper = mountTabs([STARS[0]!, STARS[1]!, { ...STARS[2]!, offline: true }]);
    tab(wrapper, 'c').element.dispatchEvent(pointer('pointerdown', 250));
    window.dispatchEvent(pointer('pointermove', 240));
    window.dispatchEvent(pointer('pointermove', 40));
    await nextTick();
    expect(tab(wrapper, 'c').attributes('data-dragging')).toBe('true');
    window.dispatchEvent(pointer('pointerup', 40));
    await flushPromises();
    expect(api.editStarred).toHaveBeenCalledWith({ kind: 'move', chatId: 'c', before: 'a', groupId: null });
    expect(api.selectChat).not.toHaveBeenCalled();
  });

  it('leaves the strip\'s scroll to the drag while the chat its drag opened shows', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    const wrapper = mountTabs();
    tab(wrapper, 'b').element.dispatchEvent(pointer('pointerdown', 150));
    window.dispatchEvent(pointer('pointermove', 160));
    window.dispatchEvent(pointer('pointermove', 260));
    await nextTick();
    expect(api.selectChat).toHaveBeenCalledWith('b', { focus: false });
    await wrapper.setProps({ selectedChatId: 'b' });
    await flushPromises();
    expect(scrolled.mock.contexts).not.toContain(tab(wrapper, 'b').element);
    // a chat opened with no drag running scrolls its tab into view
    const idle = mountTabs();
    await idle.setProps({ selectedChatId: 'c' });
    await flushPromises();
    expect(scrolled.mock.contexts).toContain(tab(idle, 'c').element);
  });

  // The open chat stays open while an offline tab is dragged, and can be the hold's target
  it('outlines a hold target that is the raised open tab, 1px in the new group\'s tone', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let wrapper!: VueWrapper;
    try {
      wrapper = mountTabs([STARS[0]!, STARS[1]!, { ...STARS[2]!, offline: true }]);
      // c 40-140 covers 60% of a and 40% of b
      tab(wrapper, 'c').element.dispatchEvent(pointer('pointerdown', 250));
      window.dispatchEvent(pointer('pointermove', 240));
      window.dispatchEvent(pointer('pointermove', 90));
      vi.advanceTimersByTime(250);
      await nextTick();
    } finally {
      vi.useRealTimers();
    }
    await flushPromises();
    expect(api.selectChat).not.toHaveBeenCalled();
    expect(tab(wrapper, 'a').attributes('data-hold-target')).toBe('true');
    const contour = wrapper.findAllComponents(TabContour).find((each) => tab(wrapper, 'a').element.contains(each.vm.$el as Node))!;
    expect(contour.props()).toMatchObject({ edge: 1, hollow: false });
  });

  it('keeps a dropped tab where it was let go through a state that lands before main answers the move', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return new DOMRect(index * 100, 0, 100, 36);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    let answer!: (result: { saved: boolean }) => void;
    vi.mocked(api.editStarred).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const wrapper = mountTabs();
    tab(wrapper, 'a').element.dispatchEvent(pointer('pointerdown', 50));
    window.dispatchEvent(pointer('pointermove', 60));
    window.dispatchEvent(pointer('pointermove', 260));
    window.dispatchEvent(pointer('pointerup', 260));
    await flushPromises();
    await wrapper.setProps({ starred: [...STARS] });
    await flushPromises();
    expect(tab(wrapper, 'a').attributes('data-dragging')).toBe('true');
    answer({ saved: true });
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

describe('Starred tab groups', () => {
  const GROUPS: readonly ShellStarredGroup[] = [
    { id: 'g1', name: 'Auth', color: 'success', collapsed: false },
    { id: 'g2', color: 'warning', collapsed: false },
  ];
  // a loose, t2 and t3 in Auth, t4 and t5 in the unnamed amber group, t6 loose; t3 waits, t5 runs
  const GROUPED: readonly ShellStarredChat[] = [
    { id: 'a', projectKey: 'p1' },
    { id: 't2', projectKey: 'p1', title: 'Fix token refresh', groupId: 'g1' },
    { id: 't3', projectKey: 'p1', title: 'OAuth scopes', status: 'waiting', groupId: 'g1' },
    { id: 't4', projectKey: 'p1', title: 'Flaky e2e retries', groupId: 'g2' },
    { id: 't5', projectKey: 'p1', title: 'CI cache keys', status: 'running', groupId: 'g2' },
    { id: 't6', projectKey: 'p1', title: 'Release notes' },
  ];
  const withGroups = (changes: Readonly<Record<string, Partial<ShellStarredGroup>>>): ShellStarredGroup[] => GROUPS.map((group) => ({ ...group, ...changes[group.id] }));
  const chip = (wrapper: VueWrapper, id: string) => wrapper.get(`[data-testid="starred-group-chip"][data-group-id="${id}"]`);
  const shown = (wrapper: VueWrapper): string[] => tabs(wrapper).map((each) => each.attributes('data-chat-id')!);
  const lastEdit = (): StarredEdit => vi.mocked(api.editStarred).mock.calls.at(-1)![0];
  const moveKey = (element: Element, name: 'PageUp' | 'PageDown'): StarredEdit => {
    element.dispatchEvent(key({ key: name, ctrlKey: true, shiftKey: true }));
    return lastEdit();
  };
  const summary = (items: readonly OverlayMenuItem[]): string[] => items.map((item) => (item.kind === 'item' ? `${item.id}${item.disabled ? ' (disabled)' : ''}` : item.kind === 'submenu' ? `${item.id} >` : '-'));

  it('names each chip as S1 does and starts a member\'s description with its group', () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    expect(chip(wrapper, 'g1').attributes()).toMatchObject({ role: 'tab', 'aria-selected': 'false', 'aria-expanded': 'true', 'aria-label': 'Auth, group, 2 chats' });
    expect(chip(wrapper, 'g1').text()).toBe('Auth');
    expect(chip(wrapper, 'g2').attributes('aria-label')).toBe('Unnamed amber group, group, 2 chats');
    expect(chip(wrapper, 'g2').find('[data-testid="starred-group-dot"]').exists()).toBe(true);
    expect(tab(wrapper, 't2').attributes('aria-description')).toBe('In group Auth');
    expect(tab(wrapper, 't4').attributes('aria-description')).toBe('In group Unnamed amber group');
    expect(wrapper.find('[data-testid="starred-group-badge"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="starred-group-count"]').exists()).toBe(false);
    // each group wraps its chip and shown tabs, in its tone
    const box = wrapper.get('[data-starred-group][data-group-id="g1"]');
    expect(box.attributes('role')).toBe('none');
    expect(box.classes()).toContain('d-hue-green');
    expect([...box.element.children].map((child) => (child as HTMLElement).dataset['chatId'] ?? 'chip')).toEqual(['chip', 't2', 't3']);
  });

  // Waiting wins over running; the open chat beside its chip and an offline chat do not count
  it('adds a collapsed group\'s hidden status to its name and wears it as a corner badge, with the count', async () => {
    const wrapper = mountTabs(GROUPED, 'a', withGroups({ g1: { collapsed: true }, g2: { collapsed: true } }));
    expect(chip(wrapper, 'g1').attributes('aria-expanded')).toBe('false');
    expect(chip(wrapper, 'g1').attributes('aria-label')).toBe('Auth, group, 2 chats, 1 needs you');
    const waiting = chip(wrapper, 'g1').get('[data-testid="starred-group-badge"]');
    expect(waiting.attributes('aria-hidden')).toBe('true');
    expect(waiting.attributes('data-badge')).toBe('waiting');
    expect(waiting.attributes('data-status')).toBeUndefined();
    expect(waiting.classes()).toEqual(expect.arrayContaining(['bg-(--d-warning-fill)', 'd-pulsing', 'ring-(--d-pane-chat)']));
    expect(chip(wrapper, 'g1').get('[data-testid="starred-group-count"]').text()).toBe('2');
    expect(chip(wrapper, 'g2').attributes('aria-label')).toBe('Unnamed amber group, group, 2 chats, 1 running');
    expect(chip(wrapper, 'g2').get('[data-testid="starred-group-badge"]').classes()).toContain('bg-(--d-accent-fill)');

    await wrapper.setProps({ selectedChatId: 't3' });
    expect(chip(wrapper, 'g1').attributes('aria-label')).toBe('Auth, group, 2 chats');
    expect(chip(wrapper, 'g1').find('[data-testid="starred-group-badge"]').exists()).toBe(false);
    await wrapper.setProps({ starred: GROUPED.map((star) => (star.id === 't5' ? { ...star, status: undefined, offline: true as const } : star)) });
    expect(chip(wrapper, 'g2').attributes('aria-label')).toBe('Unnamed amber group, group, 2 chats');
  });

  it('names an unnamed group of a custom color, painted through its channels', () => {
    const wrapper = mountTabs([{ id: 't2', projectKey: 'p1', title: 'Solo', groupId: 'g9' }], 'a', [{ id: 'g9', color: '#e0569cff' as ShellStarredGroup['color'], collapsed: false }]);
    expect(chip(wrapper, 'g9').attributes('aria-label')).toBe('Unnamed custom-color group, group, 1 chat');
    expect(wrapper.get('[data-starred-group]').attributes('style')).toContain('--host-rgb');
  });

  // The contour's fill takes the header's color, which a wallpaper makes translucent, so it cannot hide the line itself.
  it('ends the group line at the open tab\'s contour, anchored to the tab, and draws it whole once another chat opens', async () => {
    const wrapper = mountTabs(GROUPED, 't3', GROUPS);
    const box = () => wrapper.get('[data-starred-group][data-group-id="g1"]');
    expect(tab(wrapper, 't3').classes()).toContain('[anchor-name:--open-tab]');
    expect(tab(wrapper, 't2').classes()).not.toContain('[anchor-name:--open-tab]');
    expect(box().classes()).toEqual(expect.arrayContaining(['before:inset-e-(--line-cut-before)', 'after:inset-s-(--line-cut-after)']));
    expect(box().classes()).not.toContain('after:inset-s-0');
    expect(box().attributes('style')).toContain('--line-cut-before: calc(anchor(--open-tab start) + 0.5rem - 2px)');
    expect(box().attributes('style')).toContain('--line-cut-after: calc(anchor(--open-tab end) + 0.5rem - 2px)');
    expect(wrapper.get('[data-starred-group][data-group-id="g2"]').classes()).toContain('after:inset-s-0');

    await wrapper.setProps({ selectedChatId: 'a' });
    expect(box().classes()).toContain('after:inset-s-0');
    expect(box().classes().filter((name) => name.includes('before:'))).toEqual([]);
    expect(box().attributes('style') ?? '').not.toContain('--line-cut');
  });

  it('keeps the open chat\'s tab beside its collapsed chip, its contour edged in the group\'s tone, until another chat opens', async () => {
    const wrapper = mountTabs(GROUPED, 't2', withGroups({ g1: { collapsed: true } }));
    expect(shown(wrapper)).toEqual(['a', 't2', 't4', 't5', 't6']);
    expect(tab(wrapper, 't2').element.parentElement).toBe(wrapper.get('[data-starred-group][data-group-id="g1"]').element);
    expect(tab(wrapper, 't2').classes()).toContain('[anchor-name:--open-tab]');
    expect(wrapper.get('[data-starred-group][data-group-id="g1"]').classes()).toContain('before:inset-e-(--line-cut-before)');
    expect(wrapper.getComponent(TabContour).props('edge')).toBe(2);
    await wrapper.setProps({ selectedChatId: 'a' });
    expect(shown(wrapper)).toEqual(['a', 't4', 't5', 't6']);
    expect(wrapper.getComponent(TabContour).props('edge')).toBeUndefined();
  });

  it('collapses and expands a group from its chip by click, Enter or Space through main, and announces it', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    await chip(wrapper, 'g1').trigger('click');
    expect(lastEdit()).toEqual({ kind: 'setCollapsed', groupId: 'g1', collapsed: true });
    // nothing hides until main publishes it
    expect(shown(wrapper)).toContain('t2');
    await wrapper.setProps({ groups: withGroups({ g1: { collapsed: true } }) });
    await flushPromises();
    expect(shown(wrapper)).toEqual(['a', 't4', 't5', 't6']);
    expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Auth collapsed, 2 chats');
    chip(wrapper, 'g1').element.dispatchEvent(key({ key: 'Enter' }));
    expect(lastEdit()).toEqual({ kind: 'setCollapsed', groupId: 'g1', collapsed: false });
    chip(wrapper, 'g2').element.dispatchEvent(key({ key: ' ' }));
    expect(lastEdit()).toEqual({ kind: 'setCollapsed', groupId: 'g2', collapsed: true });
  });

  it('folds a collapsing group\'s tabs away before asking main, under full motion', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      await chip(wrapper, 'g1').trigger('click');
      expect(tab(wrapper, 't2').classes()).toContain('d-fold-out');
      expect(api.editStarred).not.toHaveBeenCalled();
      vi.advanceTimersByTime(180);
      expect(lastEdit()).toEqual({ kind: 'setCollapsed', groupId: 'g1', collapsed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('roves over chips and shown tabs in visual order, skipping a collapsed group\'s hidden tabs', () => {
    const wrapper = mountTabs(GROUPED, 'a', withGroups({ g1: { collapsed: true } }));
    const stops = wrapper.findAll('[role="tab"]');
    expect(stops.filter((stop) => stop.attributes('tabindex') === '0').map((stop) => stop.attributes('data-chat-id'))).toEqual(['a']);
    const order: string[] = [];
    let at = tab(wrapper, 'a').element as HTMLElement;
    at.focus();
    for (let step = 0; step < 5; step++) {
      at.dispatchEvent(key({ key: 'ArrowRight' }));
      at = document.activeElement as HTMLElement;
      order.push(at.dataset['chatId'] ?? `chip:${at.dataset['groupId']}`);
    }
    expect(order).toEqual(['chip:g1', 'chip:g2', 't4', 't5', 't6']);
    at.dispatchEvent(key({ key: 'Home' }));
    expect(document.activeElement).toBe(tab(wrapper, 'a').element);
    expect(chip(wrapper, 'g2').attributes('tabindex')).toBe('-1');
  });

  it('moves a tab by Ctrl+Shift+PageUp/PageDown across a group\'s edge one step at a time, and past a collapsed group in one', () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    expect(moveKey(tab(wrapper, 'a').element, 'PageDown')).toEqual({ kind: 'move', chatId: 'a', before: 't2', groupId: 'g1' });
    expect(moveKey(tab(wrapper, 't2').element, 'PageUp')).toEqual({ kind: 'move', chatId: 't2', before: 't3', groupId: null });
    expect(moveKey(tab(wrapper, 't2').element, 'PageDown')).toEqual({ kind: 'move', chatId: 't2', before: 't4', groupId: 'g1' });
    expect(moveKey(tab(wrapper, 't3').element, 'PageUp')).toEqual({ kind: 'move', chatId: 't3', before: 't2', groupId: 'g1' });
    expect(moveKey(tab(wrapper, 't3').element, 'PageDown')).toEqual({ kind: 'move', chatId: 't3', before: 't4', groupId: null });
    expect(moveKey(tab(wrapper, 't6').element, 'PageUp')).toEqual({ kind: 'move', chatId: 't6', before: null, groupId: 'g2' });

    const collapsed = mountTabs(GROUPED, 'x', withGroups({ g1: { collapsed: true }, g2: { collapsed: true } }));
    expect(moveKey(tab(collapsed, 'a').element, 'PageDown')).toEqual({ kind: 'move', chatId: 'a', before: 't4', groupId: null });
    expect(moveKey(tab(collapsed, 't6').element, 'PageUp')).toEqual({ kind: 'move', chatId: 't6', before: 't4', groupId: null });
  });

  it('moves a whole group from its chip by Ctrl+Shift+PageUp/PageDown', () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    expect(moveKey(chip(wrapper, 'g2').element, 'PageUp')).toEqual({ kind: 'moveGroup', groupId: 'g2', before: 't2' });
    expect(moveKey(chip(wrapper, 'g1').element, 'PageDown')).toEqual({ kind: 'moveGroup', groupId: 'g1', before: 't6' });
    expect(moveKey(chip(wrapper, 'g1').element, 'PageUp')).toEqual({ kind: 'moveGroup', groupId: 'g1', before: 'a' });
  });

  it('offers Add to new group, Add to group with each other group\'s dot and name, and Remove from group in the tab menu', async () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    answer = { kind: 'menu', itemId: 'addToGroup:g2' };
    await tab(wrapper, 't2').trigger('contextmenu');
    await flushPromises();
    const request = vi.mocked(api.requestOverlay).mock.calls[0]![0];
    if (request.kind !== 'menu') throw new Error('no menu');
    expect(summary(request.items)).toEqual(['open', '-', 'moveLeft', 'moveRight', '-', 'newGroup', 'addToGroup >', 'removeFromGroup', '-', 'unstar']);
    const labels = request.items.flatMap((item) => (item.kind === 'separator' ? [] : [item.label]));
    expect(labels).toEqual(['Open', 'Move left', 'Move right', 'Add to new group', 'Add to group', 'Remove from group', 'Unstar']);
    const submenu = request.items.find((item) => item.kind === 'submenu');
    // the tab's own group is absent
    expect(submenu?.kind === 'submenu' ? submenu.items : []).toEqual([{ kind: 'item', id: 'addToGroup:g2', label: 'Unnamed group', dot: 'warning' }]);
    expect(lastEdit()).toEqual({ kind: 'addToGroup', chatId: 't2', groupId: 'g2' });

    answer = { kind: 'menu', itemId: 'newGroup' };
    await tab(wrapper, 'a').trigger('contextmenu');
    await flushPromises();
    const loose = vi.mocked(api.requestOverlay).mock.calls[1]![0];
    if (loose.kind !== 'menu') throw new Error('no menu');
    expect(summary(loose.items)).toEqual(['open', '-', 'moveLeft (disabled)', 'moveRight', '-', 'newGroup', 'addToGroup >', '-', 'unstar']);
    const both = loose.items.find((item) => item.kind === 'submenu');
    expect(both?.kind === 'submenu' ? both.items.map((item) => (item.kind === 'item' ? [item.label, item.dot] : [])) : []).toEqual([['Auth', 'success'], ['Unnamed group', 'warning']]);
    expect(lastEdit()).toEqual({ kind: 'newGroup', chatId: 'a' });

    answer = { kind: 'menu', itemId: 'removeFromGroup' };
    await tab(wrapper, 't3').trigger('contextmenu');
    await flushPromises();
    expect(lastEdit()).toEqual({ kind: 'removeFromGroup', chatId: 't3' });
  });

  it('opens the group menu from a chip by Shift+F10 or a right click: Edit group…, Collapse or Expand, moves, Ungroup and Unstar group…', async () => {
    const wrapper = mountTabs(GROUPED, 'a', withGroups({ g2: { collapsed: true } }));
    answer = { kind: 'menu', itemId: 'toggle' };
    chip(wrapper, 'g1').element.dispatchEvent(key({ key: 'F10', shiftKey: true }));
    await flushPromises();
    const request = vi.mocked(api.requestOverlay).mock.calls[0]![0];
    if (request.kind !== 'menu') throw new Error('no menu');
    expect(request.label).toBe('Actions for group Auth');
    expect(summary(request.items)).toEqual(['edit', 'toggle', '-', 'moveLeft', 'moveRight', '-', 'ungroup', 'unstarGroup']);
    expect(request.items[0]).toMatchObject({ label: 'Edit group…', shortcut: 'F2' });
    expect(request.items[1]).toMatchObject({ label: 'Collapse' });
    expect(request.items.at(-1)).toMatchObject({ label: 'Unstar group…', danger: true });
    await vi.waitFor(() => expect(lastEdit()).toEqual({ kind: 'setCollapsed', groupId: 'g1', collapsed: true }));

    answer = { kind: 'menu', itemId: 'ungroup' };
    await chip(wrapper, 'g2').trigger('contextmenu');
    await flushPromises();
    const second = vi.mocked(api.requestOverlay).mock.calls[1]![0];
    expect(second.kind === 'menu' ? second.items[1] : undefined).toMatchObject({ label: 'Expand' });
    expect(lastEdit()).toEqual({ kind: 'ungroup', groupId: 'g2' });
  });

  // A menu anchored in the strip opens 0.125rem below the strip, never over the group line
  it('opens the tab and group menus, from the keyboard or the pointer, at their tab or chip\'s start, just below the strip', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset['testid'] === 'starred-tabs') return new DOMRect(0, 0, 800, 36);
      if (this.dataset['chatId'] === 't2') return new DOMRect(140, 6, 100, 30);
      if (this.hasAttribute('data-starred-chip') && this.dataset['groupId'] === 'g1') return new DOMRect(104, 13, 40, 22);
      return new DOMRect(0, 0, 0, 0);
    });
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    const anchors = (): unknown[] => vi.mocked(api.requestOverlay).mock.calls.map((call) => (call[0].kind === 'menu' ? call[0].anchor : undefined));
    tab(wrapper, 't2').element.dispatchEvent(key({ key: 'F10', shiftKey: true }));
    await tab(wrapper, 't2').trigger('contextmenu', { clientX: 200, clientY: 20 });
    chip(wrapper, 'g1').element.dispatchEvent(key({ key: 'ContextMenu' }));
    await chip(wrapper, 'g1').trigger('contextmenu', { clientX: 120, clientY: 20 });
    await flushPromises();
    // 2px is 0.125rem at the 16px root
    expect(anchors()).toEqual([
      { x: 140, y: 6, width: 100, height: 32 },
      { x: 140, y: 6, width: 100, height: 32 },
      { x: 104, y: 13, width: 40, height: 25 },
      { x: 104, y: 13, width: 40, height: 25 },
    ]);
  });

  it('asks before Unstar group unstars every chat in it, listing them', async () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    vi.mocked(api.requestOverlay).mockResolvedValueOnce({ kind: 'menu', itemId: 'unstarGroup' }).mockResolvedValueOnce({ kind: 'confirm', confirmed: true });
    await chip(wrapper, 'g1').trigger('contextmenu');
    await flushPromises();
    const confirm = vi.mocked(api.requestOverlay).mock.calls[1]![0];
    expect(confirm).toEqual({
      kind: 'confirm',
      title: 'Unstar the 2 chats in Auth?',
      message: 'They leave the starred strip and the group is removed. The chats themselves stay in their projects. Starring them again does not bring the group back.',
      detail: { label: 'Chats', lines: ['Fix token refresh', 'OAuth scopes'] },
      confirmLabel: 'Unstar 2 chats',
      cancelLabel: 'Cancel',
      danger: true,
      acceptIcon: 'unstar',
    });
    // exactly the chats the confirm named, so a chat of a project the strip does not list stays starred
    expect(lastEdit()).toEqual({ kind: 'unstarGroup', groupId: 'g1', chatIds: ['t2', 't3'] });
  });

  const announced = (wrapper: VueWrapper): string => wrapper.get('[data-testid="starred-tab-announcement"]').text();

  it('says a tab left its group though the order stays, and its next move where it moved', async () => {
    const starred: readonly ShellStarredChat[] = [GROUPED[0]!, GROUPED[1]!, GROUPED[2]!, GROUPED[5]!];
    const wrapper = mountTabs(starred, 'a', [GROUPS[0]!]);
    expect(moveKey(tab(wrapper, 't3').element, 'PageDown')).toEqual({ kind: 'move', chatId: 't3', before: 't6', groupId: null });
    await flushPromises();
    // main publishes its state after it answers
    const left = starred.map((star) => (star.id === 't3' ? { id: 't3', projectKey: 'p1', title: 'OAuth scopes', status: 'waiting' as const } : star));
    await wrapper.setProps({ starred: left });
    await flushPromises();
    expect(announced(wrapper)).toBe('OAuth scopes left the group');

    expect(moveKey(tab(wrapper, 't3').element, 'PageDown')).toEqual({ kind: 'move', chatId: 't3', before: null, groupId: null });
    await flushPromises();
    await wrapper.setProps({ starred: [left[0]!, left[1]!, left[3]!, left[2]!] });
    await flushPromises();
    expect(announced(wrapper)).toBe('OAuth scopes moved to position 4 of 4');
  });

  it('tells two untitled tabs apart: one leaving its group is not said for the other\'s move', async () => {
    const starred: readonly ShellStarredChat[] = [{ id: 'a', projectKey: 'p1' }, { id: 'n1', projectKey: 'p1', groupId: 'g1' }, { id: 'n2', projectKey: 'p1' }, GROUPED[5]!];
    const wrapper = mountTabs(starred, 'a', [GROUPS[0]!]);
    moveKey(tab(wrapper, 'n1').element, 'PageDown');
    await flushPromises();
    const left = starred.map((star) => (star.id === 'n1' ? { id: 'n1', projectKey: 'p1' } : star));
    await wrapper.setProps({ starred: left, groups: [] });
    await flushPromises();
    expect(announced(wrapper)).toBe('New chat left the group');

    expect(moveKey(tab(wrapper, 'n2').element, 'PageDown')).toEqual({ kind: 'move', chatId: 'n2', before: null, groupId: null });
    await flushPromises();
    await wrapper.setProps({ starred: [left[0]!, left[1]!, left[3]!, left[2]!] });
    await flushPromises();
    expect(announced(wrapper)).toBe('New chat moved to position 4 of 4');
  });

  it('says a group moved, not the tab its move passed', async () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    expect(moveKey(chip(wrapper, 'g2').element, 'PageDown')).toEqual({ kind: 'moveGroup', groupId: 'g2', before: null });
    await flushPromises();
    await wrapper.setProps({ starred: [GROUPED[0]!, GROUPED[1]!, GROUPED[2]!, GROUPED[5]!, GROUPED[3]!, GROUPED[4]!] });
    await flushPromises();
    expect(announced(wrapper)).toBe('Unnamed amber group moved');
  });

  it('keeps its own words for the state that shows its edit, not an unrelated state main publishes first', async () => {
    const wrapper = mountTabs(GROUPED, 'a', GROUPS);
    moveKey(chip(wrapper, 'g2').element, 'PageDown');
    await flushPromises();
    await wrapper.setProps({ starred: GROUPED.map((star) => (star.id === 'a' ? { ...star, title: 'Renamed' } : star)) });
    await flushPromises();
    await wrapper.setProps({ starred: [GROUPED[0]!, GROUPED[1]!, GROUPED[2]!, GROUPED[5]!, GROUPED[3]!, GROUPED[4]!] });
    await flushPromises();
    expect(announced(wrapper)).toBe('Unnamed amber group moved');
  });

  it('unfolds a group whose collapse main could not save, so it can be collapsed again', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.editStarred).mockRejectedValueOnce(new Error('the store is gone'));
    vi.useFakeTimers();
    try {
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      await chip(wrapper, 'g1').trigger('click');
      expect(tab(wrapper, 't2').classes()).toContain('d-fold-out');
      vi.advanceTimersByTime(180);
      await flushPromises();
      expect(tab(wrapper, 't2').classes()).not.toContain('d-fold-out');
      expect(failed).toHaveBeenCalled();
      await chip(wrapper, 'g1').trigger('click');
      vi.advanceTimersByTime(180);
      await flushPromises();
      expect(vi.mocked(api.editStarred).mock.calls).toEqual([[{ kind: 'setCollapsed', groupId: 'g1', collapsed: true }], [{ kind: 'setCollapsed', groupId: 'g1', collapsed: true }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('the group editor', () => {
    const editorRequests = (): OverlayRequest[] => vi.mocked(api.requestOverlay).mock.calls.map((call) => call[0]).filter((request) => request.kind === 'starGroupEditor');

    // main commits what the editor kept as its request ends, so the strip commits nothing
    it('opens from F2 on a chip with the group\'s name and color, anchored at the chip, and returns focus to the chip', async () => {
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      answer = { kind: 'starGroupEditor', name: 'Release', color: 'info' };
      chip(wrapper, 'g1').element.dispatchEvent(key({ key: 'F2' }));
      await flushPromises();
      expect(editorRequests()).toEqual([{ kind: 'starGroupEditor', anchor: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }), groupId: 'g1', name: 'Auth', color: 'success' }]);
      expect(api.editStarred).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(chip(wrapper, 'g1').element));
    });

    it('opens from the group menu\'s Edit group…, an unnamed group\'s name empty', async () => {
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      vi.mocked(api.requestOverlay).mockResolvedValueOnce({ kind: 'menu', itemId: 'edit' }).mockResolvedValueOnce({ kind: 'starGroupEditor', name: '', color: 'warning' });
      await chip(wrapper, 'g2').trigger('contextmenu');
      await flushPromises();
      expect(editorRequests()).toMatchObject([{ kind: 'starGroupEditor', groupId: 'g2', name: '', color: 'warning' }]);
      expect(api.editStarred).not.toHaveBeenCalled();
    });

    it('opens on the group Add to new group made, and commits nothing when the editor could not show', async () => {
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      vi.mocked(api.editStarred).mockResolvedValueOnce({ saved: true, groupId: 'g2' });
      vi.mocked(api.requestOverlay).mockResolvedValueOnce({ kind: 'menu', itemId: 'newGroup' }).mockResolvedValueOnce({ kind: 'dismissed' });
      await tab(wrapper, 'a').trigger('contextmenu');
      await flushPromises();
      expect(editorRequests()).toMatchObject([{ kind: 'starGroupEditor', groupId: 'g2' }]);
      expect(vi.mocked(api.editStarred).mock.calls).toEqual([[{ kind: 'newGroup', chatId: 'a' }]]);
    });
  });

  // starred-drag.test.ts holds the geometry
  describe('a drag', () => {
    // a 0-100, [g1: chip 104-128, t2 140-240, t3 240-340], [g2: chip 358-382, t4 394-494, t5 494-594], t6 598-698
    const SPREAD: Readonly<Record<string, readonly [number, number]>> = {
      a: [0, 100], 'box:g1': [104, 236], 'chip:g1': [104, 24], t2: [140, 100], t3: [240, 100],
      'box:g2': [358, 236], 'chip:g2': [358, 24], t4: [394, 100], t5: [494, 100], t6: [598, 100],
    };
    // each tab by its chat id, and each group's chip and box, at [start, width] px along the strip
    function layout(rects: Readonly<Record<string, readonly [number, number]>>): void {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const group = this.dataset['groupId'];
        const key = this.dataset['chatId'] ?? (group === undefined ? undefined : `${this.hasAttribute('data-starred-chip') ? 'chip' : 'box'}:${group}`);
        const rect = key === undefined ? undefined : rects[key];
        return rect ? new DOMRect(rect[0], 0, rect[1], 36) : new DOMRect(0, 0, 800, 36);
      });
      vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    }
    const box = (wrapper: VueWrapper, id: string) => wrapper.get(`[data-starred-group][data-group-id="${id}"]`);
    const transform = (element: { element: Element }): string => (element.element as HTMLElement).style.transform;
    const contourOf = (wrapper: VueWrapper, id: string) => wrapper.findAllComponents(TabContour).find((each) => tab(wrapper, id).element.contains(each.vm.$el as Node));
    // presses `element` at `from` and drags it past the threshold, then on to `to`
    function dragFrom(element: Element, from: number, to: number): void {
      element.dispatchEvent(pointer('pointerdown', from));
      window.dispatchEvent(pointer('pointermove', from + (to > from ? 10 : -10)));
      window.dispatchEvent(pointer('pointermove', to));
    }

    it('opens the gap inside a group\'s span, dressing the dragged tab as the group\'s raised member, and drops it there', async () => {
      layout(SPREAD);
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      dragFrom(tab(wrapper, 'a').element, 50, 200);
      await nextTick();
      expect(tab(wrapper, 'a').attributes('data-dragging')).toBe('true');
      expect(contourOf(wrapper, 'a')?.props('edge')).toBe(2);
      expect(tab(wrapper, 'a').classes()).toContain('d-hue-green');
      // a's slot closes, so g1 slides into it, and t3 slides on to open the gap before it, which g1's line runs under
      expect(transform(box(wrapper, 'g1'))).toBe('translateX(-100px)');
      expect(transform(tab(wrapper, 't2'))).toBe('');
      expect(transform(tab(wrapper, 't3'))).toBe('translateX(100px)');
      expect(box(wrapper, 'g1').attributes('style')).toContain('--line-end: -100px');
      expect(box(wrapper, 'g1').classes()).toContain('t-gap-move');
      expect(transform(box(wrapper, 'g2'))).toBe('');
      window.dispatchEvent(pointer('pointerup', 200));
      await flushPromises();
      expect(api.editStarred).toHaveBeenCalledWith({ kind: 'move', chatId: 'a', before: 't3', groupId: 'g1' });
    });

    it('draws the open tab\'s group line whole while a drag runs, and cut again once it ends', async () => {
      layout(SPREAD);
      const wrapper = mountTabs(GROUPED, 't3', GROUPS);
      expect(box(wrapper, 'g1').classes()).toContain('before:inset-e-(--line-cut-before)');
      dragFrom(tab(wrapper, 'a').element, 50, 200);
      await nextTick();
      expect(box(wrapper, 'g1').classes()).toEqual(expect.arrayContaining(['after:inset-s-0', 'after:rounded-sm']));
      expect(box(wrapper, 'g1').classes().filter((name) => name.includes('before:'))).toEqual([]);
      expect(box(wrapper, 'g1').attributes('style')).not.toContain('--line-cut');
      // released where it started, so no move waits on main
      window.dispatchEvent(pointer('pointermove', 50));
      window.dispatchEvent(pointer('pointerup', 50));
      await flushPromises();
      expect(box(wrapper, 'g1').classes()).toEqual(expect.arrayContaining(['before:inset-e-(--line-cut-before)', 'after:inset-s-(--line-cut-after)']));
      expect(box(wrapper, 'g1').attributes('style')).toContain('--line-cut-before');
    });

    it('stretches the group line over a gap inside the group in a right-to-left strip too', async () => {
      // SPREAD mirrored in an 800px strip
      layout(Object.fromEntries(Object.entries(SPREAD).map(([key, [start, size]]) => [key, [800 - start - size, size] as const])));
      document.documentElement.style.direction = 'rtl';
      try {
        const wrapper = mountTabs(GROUPED, 'a', GROUPS);
        dragFrom(tab(wrapper, 'a').element, 750, 600);
        await nextTick();
        expect(transform(box(wrapper, 'g1'))).toBe('translateX(100px)');
        expect(transform(tab(wrapper, 't3'))).toBe('translateX(-100px)');
        expect(box(wrapper, 'g1').attributes('style')).toContain('--line-end: -100px');
      } finally {
        document.documentElement.style.direction = '';
      }
    });

    it.each([['answer', 'order'], ['order', 'answer']] as const)('says the dropped tab joined the group, not where it moved, when main\'s %s lands before its %s', async (first, _then) => {
      layout(SPREAD);
      let answer!: (result: { saved: boolean }) => void;
      vi.mocked(api.editStarred).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      dragFrom(tab(wrapper, 'a').element, 50, 200);
      window.dispatchEvent(pointer('pointerup', 200));
      await flushPromises();
      const order = (): Promise<void> => wrapper.setProps({ starred: [GROUPED[1]!, { ...GROUPED[0]!, groupId: 'g1' }, ...GROUPED.slice(2)] });
      if (first === 'answer') answer({ saved: true });
      else await order();
      await flushPromises();
      if (first === 'answer') await order();
      else answer({ saved: true });
      await flushPromises();
      expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Fix login moved to group Auth');
    });

    it('drags a group by its chip, opening nothing, and drops it only between units', async () => {
      layout(SPREAD);
      const wrapper = mountTabs(GROUPED, 'a', GROUPS);
      dragFrom(chip(wrapper, 'g2').element, 370, 150);
      await nextTick();
      expect(box(wrapper, 'g2').attributes('data-dragging')).toBe('true');
      // g2, its 0.25rem margins, and the 0.875rem g1 starts with once it follows a group, less the 0.25rem it had after a
      expect(transform(box(wrapper, 'g1'))).toBe('translateX(254px)');
      // the slot g2 left after g1, its 0.875rem start margin included, closes by the same
      expect(transform(tab(wrapper, 't6'))).toBe('');
      expect(transform(tab(wrapper, 'a'))).toBe('');
      window.dispatchEvent(pointer('pointerup', 150));
      await flushPromises();
      expect(api.editStarred).toHaveBeenCalledWith({ kind: 'moveGroup', groupId: 'g2', before: 't2' });
      expect(api.selectChat).not.toHaveBeenCalled();
    });

    it('rings a collapsed chip under the pointer, sliding nothing, and joins the tab at its group\'s end', async () => {
      layout({ ...SPREAD, 'box:g2': [358, 36], t6: [398, 100] });
      const wrapper = mountTabs(GROUPED, 'a', withGroups({ g2: { collapsed: true } }));
      dragFrom(tab(wrapper, 't6').element, 448, 370);
      await nextTick();
      expect(chip(wrapper, 'g2').attributes('data-drop-target')).toBe('true');
      // a 0.09375rem tone ring past a 0.125rem ring in the band's color
      expect(chip(wrapper, 'g2').classes()).toContain('shadow-[0_0_0_0.125rem_var(--d-pane-chat),0_0_0_0.21875rem_var(--tone)]');
      expect(chip(wrapper, 'g2').classes().filter((name) => /\dpx/.test(name))).toEqual([]);
      expect(box(wrapper, 'g2').attributes('data-drop-target')).toBe('true');
      for (const each of [box(wrapper, 'g1'), box(wrapper, 'g2'), tab(wrapper, 'a')]) expect(transform(each)).toBe('');
      window.dispatchEvent(pointer('pointerup', 370));
      await flushPromises();
      expect(api.editStarred).toHaveBeenCalledWith({ kind: 'move', chatId: 't6', before: null, groupId: 'g2' });
    });

    it('arms a hold to group on a loose tab covered 40% for 0.25 s: outlines only, 1px on the target and 2px on the dragged tab, then makes the group and opens its editor', async () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
        return new DOMRect(index * 100, 0, 100, 36);
      });
      vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      let wrapper!: VueWrapper;
      let before: string[] = [];
      try {
        wrapper = mountTabs();
        before = tab(wrapper, 'b').classes();
        dragFrom(tab(wrapper, 'c').element, 250, 190);
        await nextTick();
        expect(contourOf(wrapper, 'b')).toBeUndefined();
        vi.advanceTimersByTime(250);
        await nextTick();
      } finally {
        vi.useRealTimers();
      }
      await flushPromises();
      const target = contourOf(wrapper, 'b')!;
      expect(target.props()).toMatchObject({ edge: 1, hollow: true });
      // Nothing of it under the dragged tab, which covers it from 140px
      expect(target.props('clip')).toBe('polygon(evenodd, 0 0, 116px 0, 116px 100%, 0 100%, 0 0, 49px 0, 49px 100%, 116px 100%, 116px 0, 49px 0)');
      expect(contourOf(wrapper, 'c')?.props('edge')).toBe(2);
      for (const id of ['b', 'c']) expect(tab(wrapper, id).classes(), id).toContain('d-hue-blue');
      // the target's box, text and color stay: it is not raised and nothing moves it
      expect(tab(wrapper, 'b').classes()).toEqual(expect.arrayContaining(before));
      expect(tab(wrapper, 'b').classes()).not.toContain('font-semibold');
      expect(transform(tab(wrapper, 'b'))).toBe('');
      expect(wrapper.get('[data-testid="starred-tab-announcement"]').text()).toBe('Release to make a group with Published B');

      let answer!: (result: { saved: boolean; groupId?: string }) => void;
      vi.mocked(api.editStarred).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
      window.dispatchEvent(pointer('pointerup', 190));
      await flushPromises();
      expect(api.editStarred).toHaveBeenCalledWith({ kind: 'newGroup', chatId: 'b', with: 'c' });
      await wrapper.setProps({ starred: [STARS[0]!, { ...STARS[1]!, groupId: 'n9' }, { ...STARS[2]!, groupId: 'n9' }], groups: [{ id: 'n9', color: 'accent', collapsed: false }] });
      answer({ saved: true, groupId: 'n9' });
      await flushPromises();
      expect(vi.mocked(api.requestOverlay).mock.calls.map((call) => call[0])).toMatchObject([{ kind: 'starGroupEditor', groupId: 'n9', name: '', color: 'accent' }]);
    });

    // a group of a project the strip does not list holds a tone the shown groups leave free
    it('outlines an armed hold in the tone main publishes for the next group, not one the shown groups leave free', async () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
        return new DOMRect(index * 100, 0, 100, 36);
      });
      vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      let wrapper!: VueWrapper;
      try {
        wrapper = mountTabs();
        await wrapper.setProps({ nextGroupTone: 'info' });
        dragFrom(tab(wrapper, 'c').element, 250, 190);
        vi.advanceTimersByTime(250);
        await nextTick();
      } finally {
        vi.useRealTimers();
      }
      await flushPromises();
      for (const id of ['b', 'c']) expect(tab(wrapper, id).classes(), id).toContain('d-hue-indigo');
    });
  });
});

describe('A starred group chip', () => {
  const GROUP: ShellStarredGroup = { id: 'g1', name: 'Auth', color: 'success', collapsed: true };
  const mountChip = (): VueWrapper => {
    const wrapper = mount(StarredGroupChip, {
      props: { group: GROUP, count: 2, status: undefined, label: 'Auth, group, 2 chats', roving: true, popped: false },
      global: { stubs: { transition: false } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    return wrapper;
  };

  // On expand the count shrinks out
  it('shrinks its count out as its group expands, and drops it at once under reduced motion', async () => {
    const wrapper = mountChip();
    await wrapper.setProps({ group: { ...GROUP, collapsed: false } });
    expect(wrapper.get('[data-testid="starred-group-count"]').classes()).toContain('t-count-leave-active');
    await vi.waitFor(() => expect(wrapper.find('[data-testid="starred-group-count"]').exists()).toBe(false));

    document.documentElement.setAttribute('data-reduced-motion', '');
    await wrapper.setProps({ group: GROUP });
    expect(wrapper.get('[data-testid="starred-group-count"]').text()).toBe('2');
    await wrapper.setProps({ group: { ...GROUP, collapsed: false } });
    expect(wrapper.find('[data-testid="starred-group-count"]').exists()).toBe(false);
  });
});

// The collapsed chip's count, text-10 in an inverted pill, takes the label's checked pair reversed
describe('A collapsed chip\'s count', () => {
  type Tone = Readonly<Record<'--tone' | '--tone-on' | '--tone-solid', Rgba | undefined>>;
  // the color a utility of `prefix` among `classes` paints: (--a), (--a,var(--b)), or a color-mix of one with transparent
  function paint(classes: readonly string[], prefix: 'bg' | 'text', tone: Tone): Rgba | undefined {
    const read = (name: string): Rgba | undefined => tone[name as keyof Tone];
    for (const name of classes) {
      const variable = new RegExp(`^${prefix}-\\((--[\\w-]+)(?:,var\\((--[\\w-]+)\\))?\\)$`).exec(name);
      if (variable) return read(variable[1]!) ?? (variable[2] === undefined ? undefined : read(variable[2]));
      const mix = new RegExp(`^${prefix}-\\[color-mix\\(in_srgb,var\\((--[\\w-]+)\\)_(\\d+)%,transparent\\)\\]$`).exec(name);
      if (mix) return colorMix(read(mix[1]!)!, Number(mix[2]) / 100, TRANSPARENT);
    }
    return undefined;
  }
  const WHITE = parseHex('#ffffff')!;
  const BLACK = parseHex('#000000')!;

  it('reaches AA on every built-in look\'s hues and on custom colors, translucent ones included', () => {
    const wrapper = mount(StarredGroupChip, {
      props: { group: { id: 'g1', name: 'Auth', color: 'success', collapsed: true }, count: 2, status: undefined, label: 'Auth, group, 2 chats', roving: true, popped: false },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    const chipClasses = wrapper.classes();
    const countClasses = wrapper.get('[data-testid="starred-group-count"]').classes();
    const failing: string[] = [];
    for (const kind of LOOK_KINDS) {
      const palette = THEME_PALETTES[kind];
      // the strip's ground, which the group box sets as --tone-surface
      const ground = parseHex(palette['--d-pane-chat']!)!;
      const tones: [string, Tone][] = [
        ...HUES.map((hue): [string, Tone] => [hue, { '--tone': parseHex(palette[hueToken(hue)]!), '--tone-on': parseHex(palette[onHueToken(hue)]!), '--tone-solid': undefined }]),
        // .d-tone-custom: --tone-on is black or white by the luminance of the color over --tone-surface
        ...['#e0569cff', '#4cc2ff40', '#7a3fd180', '#f5d90a59'].map((hex): [string, Tone] => {
          const solid = over(parseHex(hex)!, ground);
          return [hex, { '--tone': parseHex(hex), '--tone-on': luminance(solid) < 0.179 ? WHITE : BLACK, '--tone-solid': solid }];
        }),
      ];
      for (const [name, tone] of tones) {
        const chip = over(paint(chipClasses, 'bg', tone)!, ground);
        const pill = over(paint(countClasses, 'bg', tone) ?? TRANSPARENT, chip);
        const text = over(paint(countClasses, 'text', tone) ?? paint(chipClasses, 'text', tone)!, pill);
        const ratio = contrast(text, pill);
        if (ratio < AA) failing.push(`${kind} ${name} ${ratio.toFixed(2)}`);
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('A raised tab\'s contour', () => {
  it('redraws its top corners when only the theme\'s corner radius changes', async () => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 120, 30)] as unknown as DOMRectList);
    let radius = 8;
    const computed = (values: Record<string, string>): CSSStyleDeclaration => ({ ...values, getPropertyValue: () => '' }) as unknown as CSSStyleDeclaration;
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element) => {
      if (element === document.documentElement) return computed({ fontSize: '16px' });
      if ((element as HTMLElement).dataset['testid'] === 'tab-contour-radius') return computed({ width: `${radius}px` });
      return computed({ width: '120px', height: '30px', marginBottom: '0px' });
    });
    const wrapper = mount(defineComponent({ render: () => h('div', { class: 'relative z-2' }, [h(TabContour, { edge: 2 })]) }), { attachTo: document.body });
    mounted.push(wrapper);
    await nextTick();
    const fill = (): string => wrapper.get('[data-testid="tab-contour-fill"]').attributes('d')!;
    expect(fill()).toContain('A7 7 0 0 1 16 1');
    // the tab's rounded-t-8, which a theme's --d-radius-scale sets, as the probe's width
    const probe = wrapper.get('[data-testid="tab-contour-radius"]');
    expect(probe.classes()).toEqual(expect.arrayContaining(['w-(--radius-8)', 'h-0']));
    const observer = FakeResizeObserver.instances.find((each) => each.observed.includes(probe.element))!;
    radius = 16;
    observer.callback();
    await nextTick();
    expect(fill()).toContain('A15 15 0 0 1 24 1');
  });
});
