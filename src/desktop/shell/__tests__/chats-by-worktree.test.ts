// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { MAX_FOLDED_GROUPS, type ShellChatGrouping, type ShellChatList, type ShellWorktreeGroup } from '../../preload/shell-channels';
import type { OverlayAnswer } from '../../preload/overlay-channels';
import ChatsSection from '../components/ChatsSection.vue';
import { createChatListStore } from '../chat-list-store';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, chat, fakeShellApi, type FakeShellApi } from './fakes';

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const FINISH = { busy: false, hasRemote: true, detachedTarget: false };
const group = (key: string, createdAt: number, overrides: Partial<ShellWorktreeGroup> = {}): ShellWorktreeGroup => ({
  key,
  worktreeId: key,
  branch: `ax/${key}`,
  status: 'live',
  baseBranch: 'main',
  finish: FINISH,
  newChatIn: { projectKey: 'p1', worktreeId: key },
  createdAt,
  counts: { needsYou: 0, running: 0 },
  ...overrides,
});
const PENDING: ShellWorktreeGroup = { key: 'pending:n', branch: 'feat/a', status: 'pending', baseBranch: 'feat/a', createdAt: 900, counts: { needsYou: 0, running: 1 } };
const CHATS = [
  chat({ id: 'a', title: 'Fix login', groupKey: 'w1', status: 'waiting' }),
  chat({ id: 'b', title: 'Plain chat' }),
  chat({ id: 'n', title: 'Pending chat', groupKey: 'pending:n', status: 'running' }),
];
const WORKTREES = [group('w1', 300, { counts: { needsYou: 1, running: 0 } }), group('w2', 200), group('w3', 100), PENDING];

function listApi(worktrees: readonly ShellWorktreeGroup[] = WORKTREES): FakeShellApi {
  const list = (projectKey: string): ShellChatList => ({ projectKey, chats: CHATS, tags: [], worktrees, projectFolder: { branch: 'main', counts: { needsYou: 0, running: 0 } } });
  return fakeShellApi(CHATS, {
    listChats: vi.fn(async (projectKey: string) => list(projectKey)),
    searchChats: vi.fn(async (projectKey: string, query: string) => ({ ...list(projectKey), chats: CHATS.filter((each) => each.title.includes(query)) })),
  });
}

function mountChats(api: FakeShellApi, view: { grouping?: ShellChatGrouping; folded?: string[]; revision?: number; worktreeOrder?: string[] } = {}): VueWrapper {
  const wrapper = mount(ChatsSection, {
    props: {
      api,
      store: createChatListStore(api),
      projectKey: 'p1',
      stateRevision: 1,
      projectName: 'alpha',
      selectedChatId: 'b',
      newChatInWorktreeShortcut: 'Shift+Alt+N',
      tagColors: {},
      grouping: view.grouping ?? 'worktree',
      folded: { key: 'p1', revision: view.revision ?? 0, groups: view.folded ?? [] },
      worktreeOrder: view.worktreeOrder ?? [],
    },
    global: { plugins: [shellI18n] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

// Each row as the list reads: a header by its group key, a chat by its id.
const shape = (wrapper: VueWrapper): string[] => wrapper.findAll('[role="option"]').map((row) => row.attributes('data-group-key') ?? row.attributes('data-chat-id') ?? '');
const header = (wrapper: VueWrapper, key: string) => wrapper.get(`[data-group-key="${key}"]`);
const press = async (wrapper: VueWrapper, key: string, init: KeyboardEventInit = {}): Promise<void> => {
  await wrapper.get('[data-testid="chat-list"]').trigger('keydown', { key, ...init });
  await flushPromises();
};
// Puts the keyboard on a header, as a click on it does (which also folds it, so a second click folds it back).
async function activate(wrapper: VueWrapper, key: string): Promise<void> {
  await header(wrapper, key).trigger('click');
  await header(wrapper, key).trigger('click');
}

describe('chats grouped by worktree', () => {
  it('lists the Project folder, then a pending worktree, then the others newest first, empty ones included', async () => {
    const wrapper = mountChats(listApi());
    await flushPromises();
    expect(shape(wrapper)).toEqual(['project', 'b', 'pending:n', 'n', 'w1', 'a', 'w2', 'w3']);
    expect(header(wrapper, 'project').text()).toContain('Project folder · main');
    expect(header(wrapper, 'pending:n').text()).toContain('New worktree from feat/a');
    expect(header(wrapper, 'pending:n').find('[data-testid="chat-group-delete"]').exists()).toBe(false);
    expect(header(wrapper, 'pending:n').find('[data-testid="chat-group-new"]').exists()).toBe(false);
    expect(header(wrapper, 'pending:n').attributes('aria-label')).toBe('New worktree from feat/a, 1 running, expanded');
    expect(header(wrapper, 'pending:n').find('[data-testid="chat-group-running"]').exists()).toBe(true);
    expect(header(wrapper, 'w1').attributes('aria-label')).toBe('ax/w1, 1 needs you, expanded');
    expect(header(wrapper, 'w2').find('[data-testid="chat-group-delete"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="chats-empty"]').exists()).toBe(false);
  });

  it('shows an empty worktree group, not the empty state, when the project has no chats', async () => {
    const api = fakeShellApi([], { listChats: vi.fn(async (projectKey: string): Promise<ShellChatList> => ({ projectKey, chats: [], tags: [], worktrees: [group('w1', 1)], projectFolder: { counts: { needsYou: 0, running: 0 } } })) });
    const wrapper = mountChats(api);
    await flushPromises();
    expect(shape(wrapper)).toEqual(['w1']);
    expect(wrapper.find('[data-testid="chats-empty"]').exists()).toBe(false);
  });

  it('follows the saved order and lists only the header of a folded group', async () => {
    const wrapper = mountChats(listApi(), { worktreeOrder: ['w3', 'w1', 'w2'], folded: ['w1', 'project'] });
    await flushPromises();
    expect(shape(wrapper)).toEqual(['project', 'pending:n', 'n', 'w3', 'w1', 'w2']);
    expect(header(wrapper, 'w1').attributes('data-folded')).toBe('true');
  });

  it('folds and unfolds a header by click, Enter and Right/Left, saving the project\'s folded keys with their revision', async () => {
    const api = listApi();
    const wrapper = mountChats(api, { folded: ['w2'], revision: 3 });
    await flushPromises();
    const saves = (): unknown[] => vi.mocked(api.saveViewState).mock.calls.map(([save]) => save);
    const folds = (groups: string[]) => ({ kind: 'folded', key: 'p1', revision: 3, groups });
    await header(wrapper, 'w1').trigger('click');
    expect(saves()).toEqual([folds(['w2', 'w1'])]);
    expect(header(wrapper, 'w1').attributes('data-folded')).toBe('true');
    await press(wrapper, 'Enter');
    expect(saves().at(-1)).toEqual(folds(['w2']));
    await press(wrapper, 'ArrowRight');
    expect(saves()).toHaveLength(2);
    await press(wrapper, 'ArrowLeft');
    expect(saves().at(-1)).toEqual(folds(['w2', 'w1']));
    await press(wrapper, 'ArrowRight');
    expect(saves().at(-1)).toEqual(folds(['w2']));
  });

  it('keeps the newest MAX_FOLDED_GROUPS folds, as main does, so the list shows what is saved', async () => {
    const api = listApi();
    const older = Array.from({ length: MAX_FOLDED_GROUPS - 1 }, (_, index) => `gone${index}`);
    const wrapper = mountChats(api, { folded: ['w2', ...older] });
    await flushPromises();
    await header(wrapper, 'w1').trigger('click');
    expect(vi.mocked(api.saveViewState).mock.lastCall![0]).toEqual({ kind: 'folded', key: 'p1', revision: 0, groups: [...older, 'w1'] });
    expect(header(wrapper, 'w1').attributes('data-folded')).toBe('true');
    expect(header(wrapper, 'w2').attributes('data-folded')).not.toBe('true');
  });

  it('applies main\'s folded groups only when the project or their revision changes, never on another push', async () => {
    const api = listApi();
    const wrapper = mountChats(api, { folded: ['w2'] });
    await flushPromises();
    await header(wrapper, 'w1').trigger('click');
    // a push from before the save, under the same revision, keeps the fold
    await wrapper.setProps({ folded: { key: 'p1', revision: 0, groups: ['w2'] } });
    expect(header(wrapper, 'w1').attributes('data-folded')).toBe('true');
    // main changed them: they show, and are not saved back
    await wrapper.setProps({ folded: { key: 'p1', revision: 1, groups: [] } });
    expect(header(wrapper, 'w1').attributes('data-folded')).not.toBe('true');
    expect(header(wrapper, 'w2').attributes('data-folded')).not.toBe('true');
    expect(api.saveViewState).toHaveBeenCalledTimes(1);
    // another project's
    await wrapper.setProps({ folded: { key: 'p2', revision: 0, groups: ['w3'] } });
    expect(header(wrapper, 'w3').attributes('data-folded')).toBe('true');
    expect(api.saveViewState).toHaveBeenCalledTimes(1);
  });

  it('moves a group with Alt+Up/Down among the movable ones and saves the whole order through main', async () => {
    const api = listApi();
    const wrapper = mountChats(api);
    await flushPromises();
    await activate(wrapper, 'w2');
    await press(wrapper, 'ArrowDown', { altKey: true });
    expect(api.setWorktreeOrder).toHaveBeenLastCalledWith('p1', ['w1', 'w3', 'w2']);
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(api.setWorktreeOrder).toHaveBeenLastCalledWith('p1', ['w2', 'w1', 'w3']);
    // the order shows only once main publishes it
    expect(shape(wrapper)).toEqual(['project', 'b', 'pending:n', 'n', 'w1', 'a', 'w2', 'w3']);
    await wrapper.setProps({ worktreeOrder: ['w2', 'w1', 'w3'] });
    await flushPromises();
    expect(shape(wrapper)).toEqual(['project', 'b', 'pending:n', 'n', 'w2', 'w1', 'a', 'w3']);
    expect(wrapper.get('[data-testid="chat-group-moved"]').text()).toBe('ax/w2 moved to position 1 of 3');
    // the first moves no further up; a pending group never moves
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(api.setWorktreeOrder).toHaveBeenCalledTimes(2);
    await activate(wrapper, 'pending:n');
    await press(wrapper, 'ArrowDown', { altKey: true });
    expect(api.setWorktreeOrder).toHaveBeenCalledTimes(2);
  });

  it('drags a header past groups the virtual list has not rendered, with one line marking the slot', async () => {
    const many = Array.from({ length: 40 }, (_, index) => chat({ id: `c${index}`, title: `Chat ${index}`, groupKey: 'w1' }));
    const worktrees = [group('w1', 3), group('w2', 2), group('w3', 1)];
    const api = fakeShellApi(many, { listChats: vi.fn(async (projectKey: string): Promise<ShellChatList> => ({ projectKey, chats: many, tags: [], worktrees, projectFolder: { counts: { needsYou: 0, running: 0 } } })) });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    const wrapper = mountChats(api);
    await flushPromises();
    expect(wrapper.find('[data-group-key="w3"]').exists()).toBe(false);
    const pointer = (type: string, clientY: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientY });

    header(wrapper, 'w1').element.dispatchEvent(pointer('pointerdown', 10));
    window.dispatchEvent(pointer('pointermove', 20));
    window.dispatchEvent(pointer('pointermove', 1_000_000));
    await flushPromises();
    expect(wrapper.findAll('[data-testid="chat-group-drop-line"]')).toHaveLength(1);
    window.dispatchEvent(pointer('pointerup', 1_000_000));
    await flushPromises();
    expect(api.setWorktreeOrder).toHaveBeenCalledWith('p1', ['w2', 'w3', 'w1']);
  });

  describe('a header dragged', () => {
    const pointer = (type: string, clientY: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientY });
    // the row that carries a header's drag
    const dragged = (wrapper: VueWrapper, key: string) => wrapper.get(`[data-drag-id="${key}"]`);
    // drags `key`'s header far above every other, so it lands first
    function dragToTop(wrapper: VueWrapper, key: string): void {
      vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
      header(wrapper, key).element.dispatchEvent(pointer('pointerdown', 10));
      window.dispatchEvent(pointer('pointermove', 20));
      window.dispatchEvent(pointer('pointermove', -1_000_000));
    }

    it('announces the group it moved, not the neighbour it swapped with', async () => {
      const api = listApi();
      const wrapper = mountChats(api);
      await flushPromises();
      dragToTop(wrapper, 'w2');
      window.dispatchEvent(pointer('pointerup', -1_000_000));
      await flushPromises();
      expect(api.setWorktreeOrder).toHaveBeenCalledWith('p1', ['w2', 'w1', 'w3']);
      await wrapper.setProps({ worktreeOrder: ['w2', 'w1', 'w3'] });
      await flushPromises();
      expect(wrapper.get('[data-testid="chat-group-moved"]').text()).toBe('ax/w2 moved to position 1 of 3');
    });

    it('stays where it was let go through a state that lands before main answers the write', async () => {
      const api = listApi();
      let answer!: (saved: boolean) => void;
      vi.mocked(api.setWorktreeOrder).mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)));
      const wrapper = mountChats(api);
      await flushPromises();
      dragToTop(wrapper, 'w2');
      window.dispatchEvent(pointer('pointerup', -1_000_000));
      await flushPromises();
      await wrapper.setProps({ worktreeOrder: [] });
      await flushPromises();
      expect(dragged(wrapper, 'w2').attributes('data-dragging')).toBe('true');
      answer(true);
      await wrapper.setProps({ worktreeOrder: ['w2', 'w1', 'w3'] });
      await flushPromises();
      expect(dragged(wrapper, 'w2').attributes('data-dragging')).toBeUndefined();
    });

    it('ends when the groups shown change under it, and its release saves nothing', async () => {
      const api = listApi();
      const wrapper = mountChats(api);
      await flushPromises();
      dragToTop(wrapper, 'w2');
      await flushPromises();
      expect(dragged(wrapper, 'w2').attributes('data-dragging')).toBe('true');
      vi.mocked(api.listChats).mockImplementation(async (projectKey: string) => ({ projectKey, chats: CHATS, tags: [], worktrees: [group('w4', 400), ...WORKTREES], projectFolder: { counts: { needsYou: 0, running: 0 } } }));
      api.chatsChanged('p1');
      await flushPromises();
      expect(dragged(wrapper, 'w2').attributes('data-dragging')).toBeUndefined();
      window.dispatchEvent(pointer('pointerup', -1_000_000));
      await flushPromises();
      expect(api.setWorktreeOrder).not.toHaveBeenCalled();
    });
  });

  it('refuses a move by a neighbour the saved order lacks, as in a search answer listing a group the list does not', async () => {
    vi.useFakeTimers();
    const searched = [chat({ id: 'a', title: 'Fix login', groupKey: 'w1' }), chat({ id: 'd', title: 'Fix w4', groupKey: 'w4' }), chat({ id: 'e', title: 'Fix w2', groupKey: 'w2' })];
    const api = listApi([group('w1', 300), group('w2', 200), group('w3', 100)]);
    vi.mocked(api.searchChats).mockImplementation(async (projectKey: string) => ({ projectKey, chats: searched, tags: [], worktrees: [group('w4', 400), group('w1', 300), group('w2', 200), group('w3', 100)], projectFolder: { counts: { needsYou: 0, running: 0 } } }));
    const wrapper = mountChats(api);
    await vi.runAllTimersAsync();
    await wrapper.get('[data-testid="chat-search-toggle"]').trigger('click');
    await wrapper.get('[data-testid="chat-search"]').setValue('Fix');
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await flushPromises();
    expect(shape(wrapper)).toEqual(['w4', 'd', 'w1', 'a', 'w2', 'e']);
    await activate(wrapper, 'w1');
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(api.setWorktreeOrder).not.toHaveBeenCalled();
  });

  it('starts Delete worktree with Delete, never on the Project folder, nor while a chat of it works', async () => {
    const api = listApi([group('w1', 2), group('w2', 1, { finish: { ...FINISH, busy: true } })]);
    const wrapper = mountChats(api);
    await flushPromises();
    await activate(wrapper, 'w1');
    await press(wrapper, 'Delete');
    expect(api.worktreeFinish).toHaveBeenLastCalledWith({ projectKey: 'p1', worktreeId: 'w1', action: 'delete' });
    await activate(wrapper, 'w2');
    await press(wrapper, 'Delete');
    await activate(wrapper, 'project');
    await press(wrapper, 'Delete');
    expect(api.worktreeFinish).toHaveBeenCalledTimes(1);
  });

  it('opens a header menu with Shift+F10: New chat here, the finish actions, Move up and Move down', async () => {
    const api = listApi();
    api.answerNext({ kind: 'menu', itemId: 'moveUp' } satisfies OverlayAnswer);
    const wrapper = mountChats(api);
    await flushPromises();
    await activate(wrapper, 'w3');
    await press(wrapper, 'F10', { shiftKey: true });
    const menu = api.overlayRequests.at(-1);
    const ids = menu?.kind === 'menu' ? menu.items.flatMap((item) => (item.kind === 'item' ? [item.id] : [])) : [];
    expect(ids).toEqual(['newChatInWorktree', 'worktree:apply', 'worktree:merge', 'worktree:update', 'worktree:push', 'worktree:delete', 'moveUp', 'moveDown']);
    expect(menu?.kind === 'menu' && menu.items.find((item) => item.kind === 'item' && item.id === 'moveDown')).toMatchObject({ disabled: true });
    expect(api.setWorktreeOrder).toHaveBeenLastCalledWith('p1', ['w1', 'w3', 'w2']);
  });

  it('shows "Merged into {base} · Clean up…" on a merged live worktree, whose Clean up opens Delete worktree', async () => {
    const api = listApi([group('w1', 300, { merged: { into: 'main', via: 'squash' } }), group('w2', 200, { status: 'inProjectFolder', merged: { into: 'main', via: 'merge' } }), group('w3', 100)]);
    const wrapper = mountChats(api);
    await flushPromises();
    const line = header(wrapper, 'w1').get('[data-testid="chat-group-merged"]');
    expect(line.text()).toBe('Merged into main·Clean up…');
    expect(line.attributes('data-via')).toBe('squash');
    expect(header(wrapper, 'w1').attributes('aria-label')).toBe('ax/w1, merged into main, expanded');
    expect(header(wrapper, 'w2').find('[data-testid="chat-group-merged"]').exists()).toBe(false);
    expect(header(wrapper, 'w3').find('[data-testid="chat-group-merged"]').exists()).toBe(false);
    await line.get('[data-testid="chat-group-clean-up"]').trigger('click');
    expect(api.worktreeFinish).toHaveBeenLastCalledWith({ projectKey: 'p1', worktreeId: 'w1', action: 'delete' });
    expect(api.saveViewState).not.toHaveBeenCalled();
  });

  it('starts a chat from a header\'s hover actions: in the worktree, or in the project folder', async () => {
    const api = listApi();
    const wrapper = mountChats(api);
    await flushPromises();
    await header(wrapper, 'w2').get('[data-testid="chat-group-new"]').trigger('click');
    expect(api.newChatInWorktree).toHaveBeenLastCalledWith({ projectKey: 'p1', worktreeId: 'w2' });
    await header(wrapper, 'w2').get('[data-testid="chat-group-merge"]').trigger('click');
    expect(api.worktreeFinish).toHaveBeenLastCalledWith({ projectKey: 'p1', worktreeId: 'w2', action: 'merge' });
    await header(wrapper, 'project').get('[data-testid="chat-group-new"]').trigger('click');
    expect(api.newChat).toHaveBeenLastCalledWith('p1');
    // the hover actions never fold the group
    expect(api.saveViewState).not.toHaveBeenCalled();
  });

  // VS Code's action bar with overflow, ranked New chat here, Merge, Delete: what the header's measured width cannot hold beside
  // a 3rem branch folds from the end into the header's menu button, so a click on the header's middle still folds it.
  describe('a header\'s hover actions in the room it has', () => {
    // the header's content box in the 264px default sidebar (48px rail, 6px list padding, ps-1 pe-1.5), and in the 220px narrowest
    const DEFAULT_HEADER = 193;
    const NARROWEST_HEADER = 149;

    async function headerAt(width: number) {
      const api = listApi();
      const wrapper = mountChats(api);
      await flushPromises();
      const head = header(wrapper, 'w2');
      const entry = { target: head.element, contentRect: { width }, borderBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry;
      for (const observer of FakeResizeObserver.instances.filter((each) => each.observed.includes(head.element))) {
        (observer.callback as ResizeObserverCallback)([entry], observer as unknown as ResizeObserver);
      }
      await flushPromises();
      // what CSS shows of an action in a header this wide: its inline display and its rules on the header's own width
      const shown = (action: string): boolean => {
        const element = head.find<HTMLElement>(`[data-testid="chat-group-${action}"]`);
        if (!element.exists() || element.element.style.display === 'none') return false;
        return !element.classes().some((name) => {
          const rule = /^@max-\[([\d.]+)rem\]\/chatrow:hidden$/.exec(name);
          return rule !== null && width / 16 < Number(rule[1]);
        });
      };
      return { api, head, visible: () => ['new', 'merge', 'delete', 'menu'].filter(shown) };
    }

    it('shows New chat here, Merge and Delete beside the menu button at the default width', async () => {
      expect((await headerAt(DEFAULT_HEADER)).visible()).toEqual(['new', 'merge', 'delete', 'menu']);
    });

    it('folds Delete, then Merge, into the menu button in the narrowest sidebar, whose menu offers both', async () => {
      const { api, head, visible } = await headerAt(NARROWEST_HEADER);
      expect(visible()).toEqual(['new', 'menu']);
      await head.get('[data-testid="chat-group-menu"]').trigger('click');
      const menu = api.overlayRequests.at(-1);
      const ids = menu?.kind === 'menu' ? menu.items.flatMap((item) => (item.kind === 'item' ? [item.id] : [])) : [];
      expect(ids).toEqual(expect.arrayContaining(['worktree:merge', 'worktree:delete']));
    });
  });

  it('under a search hides the groups without a match and shows a folded group\'s matches, with main\'s counts', async () => {
    vi.useFakeTimers();
    const wrapper = mountChats(listApi(), { folded: ['w1'] });
    await vi.runAllTimersAsync();
    await wrapper.get('[data-testid="chat-search-toggle"]').trigger('click');
    await wrapper.get('[data-testid="chat-search"]').setValue('Fix');
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await flushPromises();
    expect(shape(wrapper)).toEqual(['w1', 'a']);
    expect(header(wrapper, 'w1').attributes('aria-label')).toBe('ax/w1, 1 needs you, expanded');
  });

  it('switches between worktree and date grouping with the icon pair, arrows moving the choice', async () => {
    const wrapper = mountChats(listApi(), { grouping: 'date' });
    await flushPromises();
    expect(wrapper.find('[data-group-key]').exists()).toBe(false);
    const options = wrapper.findAll('[data-testid="chat-grouping-option"]');
    expect(options.map((option) => [option.attributes('data-mode'), option.attributes('aria-checked'), option.attributes('tabindex')])).toEqual([['worktree', 'false', '-1'], ['date', 'true', '0']]);
    expect(wrapper.get('[data-testid="chat-grouping"]').attributes('aria-label')).toBe('Group chats by');
    await options[0]!.trigger('click');
    expect(wrapper.emitted('grouping')?.at(-1)).toEqual(['worktree']);
    await options[1]!.trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.emitted('grouping')?.at(-1)).toEqual(['worktree']);
    await options[1]!.trigger('keydown', { key: 'ArrowLeft' });
    expect(wrapper.emitted('grouping')).toHaveLength(3);
  });

  it('keeps each project\'s scroll position while switching projects', async () => {
    const api = listApi();
    const store = createChatListStore(api);
    const wrapper = mount(ChatsSection, {
      props: { api, store, projectKey: 'p1', stateRevision: 1, projectName: 'alpha', selectedChatId: undefined, newChatInWorktreeShortcut: 'Shift+Alt+N', tagColors: {}, grouping: 'worktree', folded: null, worktreeOrder: [] },
      global: { plugins: [shellI18n] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();
    const list = wrapper.get('[data-testid="chat-list"]').element as HTMLElement;
    list.scrollTop = 40;
    await wrapper.setProps({ projectKey: 'p2' });
    await flushPromises();
    expect(store.scrollTops.get('p1')).toBe(40);
    list.scrollTop = 0;
    await wrapper.setProps({ projectKey: 'p1' });
    await flushPromises();
    expect(list.scrollTop).toBe(40);
  });
});
