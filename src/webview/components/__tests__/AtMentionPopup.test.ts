// @vitest-environment happy-dom
import { afterEach, describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import AtMentionPopup from '../AtMentionPopup.vue';
import type { AtMentionItem } from '@shared/types/commands';
import { i18n } from '@/i18n';

const HOSTILE = '<img src=x onerror=alert(1)>';

const ITEMS: AtMentionItem[] = [
  { type: 'file', data: { relativePath: `src/${HOSTILE}.ts`, isDirectory: false } },
  { type: 'builtin-agent', data: { id: HOSTILE, name: 'n', description: 'd', icon: 'i' } },
  { type: 'custom-agent', data: { name: HOSTILE, description: 'd', source: 'project' } },
];

const mounted: VueWrapper[] = [];

function popup(items: AtMentionItem[], query: string): VueWrapper {
  const wrapper = mount(AtMentionPopup, {
    props: { isOpen: true, listId: 'mentions', items, selectedIndex: 0, anchorElement: null, query, isLoading: false },
    global: { plugins: [i18n], stubs: { teleport: true } },
  });
  mounted.push(wrapper);
  return wrapper;
}

function highlighted(wrapper: VueWrapper): string[] {
  return wrapper.findAll('[role="option"] span.font-bold').map((match) => match.text());
}

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

describe('the @-mention popup', () => {
  it.each(['', 'onerror'])('renders file and agent names as text, never markup (query %j)', (query) => {
    const wrapper = popup(ITEMS, query);

    expect(wrapper.find('img').exists()).toBe(false);
    const rows = wrapper.findAll('[role="option"]').map((row) => row.text());
    expect(rows[0]).toContain(`${HOSTILE}.ts`);
    expect(rows[1]).toContain(`agent-${HOSTILE}`);
    expect(rows[2]).toContain(`agent-${HOSTILE}`);
    expect(highlighted(wrapper)).toEqual(query ? [query, query, query] : []);
  });

  it('heads its groups (Artifacts, Files, Agents) only when more than one group has matches', () => {
    const artifact: AtMentionItem = { type: 'artifact', data: { artifactId: 'c.release', title: 'Release dashboard', chatId: 'c', chatTitle: 'Release planning', createdAt: 0, updatedAt: Date.now() } };
    const headers = (wrapper: VueWrapper): string[] => wrapper.findAll('[data-testid="at-mention-group"]').map((header) => header.text());

    expect(headers(popup([artifact, ITEMS[0]!, ITEMS[1]!], 'rel'))).toEqual(['Artifacts', 'Files', 'Agents']);
    expect(headers(popup([ITEMS[0]!, ITEMS[1]!], ''))).toEqual(['Files', 'Agents']);
    expect(headers(popup([artifact], 'rel'))).toEqual([]);
    expect(headers(popup([ITEMS[1]!, ITEMS[2]!], ''))).toEqual([]);
  });

  // A name that holds all the visible text in order (WCAG 2.5.3), which voice control and axe's label-content-name-mismatch need.
  it('names an artifact option by everything it shows, in order: title, chat and age, the artifact badge', () => {
    const deleted: AtMentionItem = { type: 'artifact', data: { artifactId: 'c.graph', title: 'Dependency graph', chatId: 'c', chatDeleted: true, createdAt: 0, updatedAt: Date.now() - 3 * 60_000 } };
    const wrapper = popup([deleted, ITEMS[0]!], 'dep');
    const option = wrapper.get('[role="option"]');
    const name = option.attributes('aria-labelledby')!.split(' ').map((id) => wrapper.get(`[id="${id}"]`).text()).join(' ');
    const words = (text: string): string[] => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

    expect(name).toBe('Dependency graph deleted chat · 3 minutes ago artifact');
    expect(words(option.element.textContent!)).toEqual(words(name));
    expect(option.attributes('aria-describedby')).toBeUndefined();
    expect(wrapper.get('[role="group"]').attributes('aria-labelledby')).toBe('mentions-group-artifacts');
  });

  it('highlights the match itself after a character whose lowercase is longer', () => {
    const wrapper = popup([{ type: 'file', data: { relativePath: 'src/İstanbul-file.ts', isDirectory: false } }], 'file');

    expect(highlighted(wrapper)).toEqual(['file']);
  });
});
