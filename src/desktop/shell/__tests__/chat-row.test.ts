// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { defaultTagColor, type TagColor } from '@shared/tag-colors';
import { TONE_HUES } from '@shared/tone-hues';
import ChatRow from '../components/ChatRow.vue';
import SidebarFrame from '../components/SidebarFrame.vue';
import { shellI18n } from '../i18n';
import { chat } from './fakes';
import { formatClock } from '@/utils/clock';

const mounted: VueWrapper[] = [];

function mountRow(props: Partial<InstanceType<typeof ChatRow>['$props']> = {}): VueWrapper {
  const wrapper = mount(ChatRow, {
    props: { chat: chat({ id: 'c1', title: 'Fix login', tag: 'docs' }), optionId: 'o1', selected: false, active: false, renaming: false, ...props },
    global: { plugins: [shellI18n] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

describe('a chat row tag', () => {
  it('keeps a neutral badge with a dot in the tag color, and a click filters by the tag', async () => {
    const wrapper = mountRow({ tagColor: '#00809a99' as TagColor });
    const badge = wrapper.get('[data-testid="chat-tag"]');
    expect(badge.classes()).toContain('text-(--d-muted)');
    expect(badge.attributes('title')).toBe('Show chats tagged docs');
    const dot = badge.get('[data-testid="tag-dot"]');
    expect(dot.attributes('aria-hidden')).toBe('true');
    expect(dot.attributes('data-tag-color')).toBe('#00809a99');
    expect(dot.classes()).toContain('d-tone-custom');
    expect((dot.element as HTMLElement).style.getPropertyValue('--host-alpha')).toBe(String(0x99 / 255));

    await badge.trigger('click');
    expect(wrapper.emitted('filterTag')).toEqual([['docs']]);
    expect(wrapper.emitted('select')).toBeUndefined();
  });

  it('shows the tag default color when the tag has none saved', () => {
    const wrapper = mountRow();
    expect(wrapper.get('[data-testid="tag-dot"]').attributes('data-tag-color')).toBe(defaultTagColor('docs'));
    expect(wrapper.get('[data-testid="tag-dot"]').classes()).toContain(`d-hue-${TONE_HUES[defaultTagColor('docs')]}`);
  });

  it('folds to its dot alone below 17rem of sidebar, its name kept for the title and the accessible name', () => {
    const wrapper = mountRow({ tagColor: 'design' });
    const badge = wrapper.get('[data-testid="chat-tag"]');
    expect(badge.classes()).toEqual(expect.arrayContaining(['@max-[17rem]/sb:not-forced-colors:border-0', '@max-[17rem]/sb:p-0', '@max-[17rem]/sb:min-w-0']));
    const name = badge.get('[data-testid="chat-tag-name"]');
    expect(name.classes()).toContain('@max-[17rem]/sb:sr-only');
    expect(name.text()).toBe('docs');
    expect(wrapper.get('[role="option"]').text()).toContain('docs');

    const frame = mount(SidebarFrame, { props: { width: 240, visible: true, resizing: false, instant: false }, global: { plugins: [shellI18n] } });
    mounted.push(frame);
    expect(frame.get('nav').classes()).toContain('@container/sb');
  });

  it('shows no badge on an untagged chat', () => {
    const wrapper = mountRow({ chat: chat({ id: 'c2', title: 'Plain' }) });
    expect(wrapper.find('[data-testid="chat-tag"]').exists()).toBe(false);
  });
});

describe('a chat row star (D24)', () => {
  const hoverActions = (wrapper: VueWrapper): string[] => wrapper.findAll('[data-testid^="chat-action-"]').map((button) => button.attributes('data-testid') ?? '');

  it('offers Star first among the hover actions, then Rename, Tag and Delete, and asks for the star', async () => {
    const wrapper = mountRow();
    // More, last, shows only in a narrow row
    expect(hoverActions(wrapper)).toEqual(['chat-action-star', 'chat-action-rename', 'chat-action-tag', 'chat-action-delete', 'chat-action-menu']);
    const star = wrapper.get('[data-testid="chat-action-star"]');
    expect(star.attributes('title')).toBe('Star chat');
    await star.trigger('click');
    expect(wrapper.emitted('star')).toEqual([[]]);
    expect(wrapper.emitted('select')).toBeUndefined();
  });

  it('marks a starred chat with an amber star before its title, says so to a screen reader, and offers Unstar', () => {
    const wrapper = mountRow({ starred: true });
    const title = wrapper.get('[data-testid="chat-title"]');
    const mark = title.get('[data-testid="chat-star-mark"]');
    expect(title.element.firstElementChild).toBe(mark.element);
    expect(mark.attributes('aria-hidden')).toBe('true');
    expect(mark.classes()).toContain('text-(--d-warning-text)');
    expect(title.text()).toBe('Fix login');
    expect(wrapper.get('[role="option"]').text()).toContain('Starred,');
    expect(wrapper.get('[data-testid="chat-action-star"]').attributes('title')).toBe('Unstar chat');
  });

  it('shows no star on a chat main does not let the user star', () => {
    const wrapper = mountRow({ chat: chat({ id: 'new:p1', title: '', actions: ['delete'] }), starred: false });
    expect(hoverActions(wrapper)).toEqual(['chat-action-delete', 'chat-action-menu']);
    expect(wrapper.find('[data-testid="chat-star-mark"]').exists()).toBe(false);
  });

  it('gives a design chat row the star too', () => {
    const wrapper = mountRow({ chat: chat({ id: 'd1', title: 'Look', design: { parentId: 'c1' } }), nested: 'ends', starred: true });
    expect(hoverActions(wrapper)).toEqual(['chat-action-star', 'chat-action-rename', 'chat-action-tag', 'chat-action-delete', 'chat-action-menu']);
    expect(wrapper.find('[data-testid="chat-star-mark"]').exists()).toBe(true);
  });
});

// VS Code's action bar with overflow, ranked: the row folds Delete, Tag and Rename into More before Star, and New chat here
// keeps its own slot, only as far as the row's measured width requires to keep the title its 4rem.
describe('a chat row\'s hover actions in the room the row has', () => {
  type Observed = { callback: ResizeObserverCallback; target: Element };
  let observed: Observed[] = [];
  beforeEach(() => {
    observed = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element): void { observed.push({ callback: this.callback, target }); }
      unobserve(): void {}
      disconnect(): void {}
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  // The row's content box, as the 264px default sidebar (48px rail, 6px list padding, ps-2 pe-1.5) gives it: 189px.
  const DEFAULT_ROW = 189;
  // and the 220px narrowest sidebar
  const NARROWEST_ROW = 145;

  async function rowAt(width: number, props: Partial<InstanceType<typeof ChatRow>['$props']> = {}) {
    const wrapper = mountRow(props);
    await nextTick();
    const row = wrapper.get('[role="option"]').element;
    const entry = { target: row, contentRect: { width }, borderBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry;
    for (const each of observed.filter((one) => one.target === row)) each.callback([entry], {} as ResizeObserver);
    await nextTick();
    // what CSS shows of an action in a row this wide: its inline display and its rules on the row's own width
    const shown = (action: string): boolean => {
      const element = wrapper.find<HTMLElement>(`[data-testid="chat-action-${action}"]`);
      if (!element.exists() || element.element.style.display === 'none') return false;
      let hidden = element.classes().includes('hidden');
      for (const name of element.classes()) {
        const rule = /^@max-\[([\d.]+)rem\]\/chatrow:(hidden|inline-flex)$/.exec(name);
        if (rule && width / 16 < Number(rule[1])) hidden = rule[2] === 'hidden';
      }
      return !hidden;
    };
    const actions = ['star', 'rename', 'tag', 'delete', 'menu', 'new-in-worktree'];
    return { wrapper, visible: () => actions.filter(shown) };
  }

  it('shows a chat\'s Star, Rename, Tag and Delete at the default width, with no More', async () => {
    const { visible } = await rowAt(DEFAULT_ROW);
    expect(visible()).toEqual(['star', 'rename', 'tag', 'delete']);
  });

  it('keeps a live worktree chat\'s Star and New chat here at the default width, folding Rename, Tag and Delete into More', async () => {
    const { wrapper, visible } = await rowAt(DEFAULT_ROW, { opensHere: true });
    expect(visible()).toEqual(['star', 'menu', 'new-in-worktree']);
    const more = wrapper.get('[data-testid="chat-action-menu"]');
    expect(more.attributes()).toMatchObject({ 'aria-haspopup': 'menu', title: 'More' });
    await more.trigger('click');
    expect(wrapper.emitted('actions')).toEqual([[more.element]]);
    expect(wrapper.emitted('select')).toBeUndefined();
  });

  it('folds Star too in the narrowest sidebar, where a worktree chat keeps New chat here alone', async () => {
    expect((await rowAt(NARROWEST_ROW)).visible()).toEqual(['star', 'menu']);
    expect((await rowAt(NARROWEST_ROW, { opensHere: true })).visible()).toEqual(['new-in-worktree']);
  });

  it('shows every action while the row has room for them beside a 4rem title', async () => {
    expect((await rowAt(DEFAULT_ROW + 30, { opensHere: true })).visible()).toEqual(['star', 'rename', 'tag', 'delete', 'new-in-worktree']);
  });

  it('keeps a nested design chat\'s Actions button and folds into it from Delete', async () => {
    // a nested row's ps-6.5 leaves 171px of the default 203px row
    const { visible } = await rowAt(171, { chat: chat({ id: 'd1', title: 'Look', design: { parentId: 'c1' } }), nested: 'ends' });
    expect(visible()).toEqual(['star', 'rename', 'menu']);
  });
});

// The unsaved dot of a chat holding a draft, in the design dot's slot at the row's end.
describe('a chat row\'s draft', () => {
  it('shows the dot in the design dot\'s slot, hidden while the hover actions show', () => {
    const wrapper = mountRow({ chat: chat({ id: 'c1', title: 'Fix login', draft: true }) });
    const dot = wrapper.get('[data-testid="chat-draft-dot"]');
    expect(dot.attributes('aria-hidden')).toBe('true');
    expect(dot.classes()).toEqual(expect.arrayContaining(['group-hover/row:hidden', 'bg-(--d-text)']));
    // past the title column, before the hover actions
    const row = wrapper.get('[role="option"]').element;
    const actions = row.querySelector('[data-testid="chat-action-star"]')!.parentElement!;
    expect(dot.element.parentElement).toBe(row);
    expect(dot.element.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hides the dot while the row\'s menu is open', () => {
    const wrapper = mountRow({ chat: chat({ id: 'c1', title: 'Fix login', draft: true }), menuOpen: true });
    expect(wrapper.get('[data-testid="chat-draft-dot"]').classes()).toContain('hidden');
  });

  it('shows no dot on a chat with no draft', () => {
    const wrapper = mountRow();
    expect(wrapper.find('[data-testid="chat-draft-dot"]').exists()).toBe(false);
    expect(wrapper.get('[role="option"]').text()).not.toContain('Draft,');
  });

  it('says "Draft," in the screen-reader prefix, after the state and the star', () => {
    const wrapper = mountRow({ chat: chat({ id: 'c1', title: 'OAuth scopes', status: 'waiting', draft: true }), starred: true });
    const prefix = wrapper.findAll('[role="option"] .sr-only').map((each) => each.text());
    expect(prefix).toEqual(['Needs you,', 'Starred,', 'Draft,']);
  });

  it('titles a new chat with a draft by the draft\'s first line, then "New chat · <time>", and says it is a new chat once', () => {
    const timestamp = Date.now();
    const wrapper = mountRow({ chat: chat({ id: 'new:p1', title: '', timestamp, draft: true, draftTitle: 'Add retry to the upload worker', model: { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Opus 4.6' } }) });
    expect(wrapper.get('[data-testid="chat-title"]').text()).toBe('Add retry to the upload worker');
    const meta = wrapper.get('[data-testid="chat-new-draft-line"]');
    expect(meta.findAll('span').map((part) => part.text())).toEqual(['New chat', '·', formatClock(timestamp, 'en')]);
    expect(wrapper.get('[role="option"]').text()).not.toContain('Opus 4.6');
    expect(wrapper.findAll('[role="option"] .sr-only').map((each) => each.text())).toEqual(['Draft,']);
    expect(wrapper.get('[role="option"]').text().split('New chat')).toHaveLength(2);
    expect(wrapper.find('[data-testid="chat-draft-dot"]').exists()).toBe(true);
  });

  it('keeps an empty new chat titled "New chat" with its time and model', () => {
    const wrapper = mountRow({ chat: chat({ id: 'new:p1', title: '', model: { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Opus 4.6' } }) });
    expect(wrapper.get('[data-testid="chat-title"]').text()).toBe('New chat');
    expect(wrapper.find('[data-testid="chat-new-draft-line"]').exists()).toBe(false);
    expect(wrapper.get('[role="option"]').text()).toContain('Opus 4.6');
  });

  it('keeps a stored chat\'s own title over a draft title', () => {
    const wrapper = mountRow({ chat: chat({ id: 'c1', title: 'Fix login', draft: true, draftTitle: 'ignored' }) });
    expect(wrapper.get('[data-testid="chat-title"]').text()).toBe('Fix login');
    expect(wrapper.find('[data-testid="chat-new-draft-line"]').exists()).toBe(false);
  });

  it('shows the dot on a stored chat the pool unloaded', () => {
    const wrapper = mountRow({ chat: chat({ id: 'c1', title: 'Fix login', loaded: false, draft: true }) });
    expect(wrapper.get('[role="option"]').attributes('data-loaded')).toBe('false');
    expect(wrapper.find('[data-testid="chat-draft-dot"]').exists()).toBe(true);
  });
});
