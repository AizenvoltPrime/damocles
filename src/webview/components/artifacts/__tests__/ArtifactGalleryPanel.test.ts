// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { WebviewToExtensionMessage } from '@shared/types/messages';
import type { ArtifactList, ArtifactListRow } from '@shared/types/artifacts';
import { i18n } from '@/i18n';
import ArtifactGalleryPanel from '../ArtifactGalleryPanel.vue';

const posted: WebviewToExtensionMessage[] = [];
vi.mock('@/composables/usePlatformBridge', () => ({
  usePlatformBridge: () => ({ postMessage: (message: WebviewToExtensionMessage) => posted.push(message), onMessage: () => () => {}, getState: () => undefined, setState: () => {} }),
}));

const NOW = Date.now();
const row = (name: string, title: string, extra: Partial<ArtifactListRow> = {}): ArtifactListRow => ({
  artifactId: `chat-1.${name}`, title, chatId: 'chat-1', chatTitle: 'Release planning', createdAt: NOW - 60_000, updatedAt: NOW - 60_000, ...extra,
});
const LIST: ArtifactList = {
  projectName: 'acme-web',
  rows: [
    row('release-dashboard', 'Release dashboard', { thisChat: true }),
    row('bundle-size', 'Bundle size report', { thisChat: true }),
    row('ci-heatmap', 'CI heatmap', { chatId: 'chat-2', chatTitle: 'Flaky test triage' }),
    { artifactId: 'chat-3.dependency-graph', title: 'Dependency graph', chatId: 'chat-3', chatDeleted: true, createdAt: NOW - 60_000, updatedAt: NOW - 60_000 },
    row('onboarding', 'Onboarding checklist', { chatId: 'chat-4', chatTitle: 'Onboarding docs' }),
  ],
};

const mounted: VueWrapper[] = [];
beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  posted.length = 0;
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

const flush = async (): Promise<void> => {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const dialog = (): HTMLElement | null => document.body.querySelector<HTMLElement>('[role="dialog"]');
const byName = (role: string, name: string): HTMLElement | undefined => [...document.body.querySelectorAll<HTMLElement>(role === 'button' ? 'button' : `[role="${role}"]`)]
  .find((element) => accessibleName(element) === name);
function accessibleName(element: HTMLElement): string {
  return rawName(element).replace(/\s+/g, ' ').trim();
}
function rawName(element: HTMLElement): string {
  const label = element.getAttribute('aria-label');
  if (label) return label;
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) return labelledBy.split(' ').map((id) => document.getElementById(id)?.textContent?.trim() ?? '').join(' ');
  return element.textContent?.trim() ?? '';
}
const search = (): HTMLInputElement => document.body.querySelector<HTMLInputElement>('[data-testid="artifact-gallery-search"]')!;
const rowTitles = (): string[] => [...document.body.querySelectorAll<HTMLElement>('[data-artifact-open]')].map(accessibleName);

async function openPanel(list: ArtifactList = LIST): Promise<VueWrapper> {
  const wrapper = mount(ArtifactGalleryPanel, { props: { list, compact: false }, attachTo: document.body, global: { plugins: [i18n] } });
  mounted.push(wrapper);
  byName('button', `Artifacts ${list.rows.length}${list.truncated ? '+' : ''}`)!.click();
  await flush();
  return wrapper;
}

async function typeQuery(value: string): Promise<void> {
  search().value = value;
  search().dispatchEvent(new Event('input'));
  await flush();
}

function key(target: Element, name: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
}

describe('a cut listing', () => {
  it('counts "<n>+" on the button and its name, and says only the newest show, in English and Greek', async () => {
    const wrapper = await openPanel({ ...LIST, truncated: true });
    const button = document.body.querySelector<HTMLElement>('[data-testid="chat-header-artifacts"]')!;
    expect(button.textContent).toContain(`${LIST.rows.length}+`);
    const note = () => document.body.querySelector<HTMLElement>('[data-testid="artifact-gallery-truncated"]')?.textContent?.trim();
    expect(note()).toBe(`Showing the ${LIST.rows.length} most recently updated artifacts.`);
    i18n.global.locale.value = 'el';
    await flush();
    expect(note()).toBe(`Εμφανίζονται τα ${LIST.rows.length} πιο πρόσφατα ενημερωμένα τεχνουργήματα.`);
    await wrapper.setProps({ list: LIST });
    expect(note()).toBeUndefined();
    expect(button.textContent).not.toContain('+');
  });
});

describe('the gallery panel', () => {
  it('opens from "Artifacts <count>" as the dialog "Artifacts in <project>" with this chat first, then the project\'s other chats', async () => {
    await openPanel();
    expect(accessibleName(dialog()!)).toBe('Artifacts in acme-web');
    // a non-empty aria-labelledby would name the dialog after the button instead
    expect(dialog()!.getAttribute('aria-labelledby') ?? '').toBe('');
    const sections = [...dialog()!.querySelectorAll('section')].map((section) => [
      accessibleName(section),
      [...section.querySelectorAll<HTMLElement>('[data-artifact-open]')].map(accessibleName),
    ]);
    expect(sections).toEqual([
      ['This chat 2', ['Release dashboard', 'Bundle size report']],
      ['Other chats in acme-web 3', ['CI heatmap', 'Dependency graph', 'Onboarding checklist']],
    ]);
    expect(dialog()!.querySelector('em')?.textContent).toBe('deleted chat');
    expect(document.activeElement).toBe(search());
  });

  it('closes on Escape in the search and gives focus back to the button', async () => {
    await openPanel();
    key(search(), 'Escape');
    await flush();
    expect(dialog()).toBeNull();
    expect(accessibleName(document.activeElement as HTMLElement)).toBe('Artifacts 5');
  });

  it('filters by title or chat, shows the no-results state with the query in curly quotes, and clears it', async () => {
    await openPanel();
    await typeQuery('heat');
    expect(rowTitles()).toEqual(['CI heatmap']);
    expect(byName('button', 'More for CI heatmap')).toBeDefined();

    await typeQuery('onboarding docs');
    expect(rowTitles()).toEqual(['Onboarding checklist']);

    await typeQuery('zzz');
    expect(rowTitles()).toEqual([]);
    expect([...dialog()!.querySelectorAll('h3')].map((heading) => heading.textContent?.trim())).toEqual(['No artifacts match “zzz”']);
    byName('button', 'Clear search')!.click();
    await flush();
    expect(rowTitles()).toHaveLength(5);
    expect(document.activeElement).toBe(search());
  });

  // axe heading-order: the page has an h1, so the panel's h3s need an h2 a screen reader can reach before them.
  it('heads its groups and states with h3s under the panel\'s own h2, which screen readers reach', async () => {
    await openPanel();
    const title = dialog()!.querySelector('h2')!;
    expect(title.textContent?.trim()).toBe('Artifacts');
    expect(title.closest('[aria-hidden="true"]')).toBeNull();
    const levels = [...dialog()!.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((heading) => Number(heading.tagName[1]));
    expect(levels[0]).toBe(2);
    expect(levels.every((level, index) => index === 0 || level <= levels[index - 1]! + 1)).toBe(true);
  });

  it('shows the empty state without a search field, and "Ask for a dashboard" closes the panel for the composer', async () => {
    const wrapper = await openPanel({ projectName: 'acme-web', rows: [] });
    expect(dialog()!.querySelector('[data-testid="artifact-gallery-search"]')).toBeNull();
    expect(dialog()!.querySelector('h3')?.textContent?.trim()).toBe('No artifacts yet');
    expect(dialog()!.textContent).toContain('Artifacts the agent builds in acme-web appear here. Ask for a dashboard, a diagram or a checklist.');
    expect(byName('button', 'Import a bundle')).toBeUndefined();
    byName('button', 'Ask for a dashboard')!.click();
    await flush();
    expect(wrapper.emitted('askForDashboard')).toHaveLength(1);
    expect(dialog()).toBeNull();
  });

  it('attaches a row and keeps the panel open; Open in editor tab asks for the gallery tab and closes it', async () => {
    await openPanel();
    byName('button', 'Attach Release dashboard to chat')!.click();
    await flush();
    expect(posted).toEqual([{ type: 'attachArtifact', artifactId: 'chat-1.release-dashboard' }]);
    expect(dialog()).not.toBeNull();

    byName('button', 'Open in editor tab')!.click();
    await flush();
    expect(posted.at(-1)).toEqual({ type: 'openArtifactGallery' });
    expect(dialog()).toBeNull();
  });

  it('walks the rows with the arrow keys and returns to the search from the first one', async () => {
    await openPanel();
    key(search(), 'ArrowDown');
    expect(accessibleName(document.activeElement as HTMLElement)).toBe('Release dashboard');
    key(document.activeElement!, 'ArrowDown');
    key(document.activeElement!, 'ArrowDown');
    expect(accessibleName(document.activeElement as HTMLElement)).toBe('CI heatmap');
    key(byName('button', 'More for CI heatmap')!, 'ArrowUp');
    expect(accessibleName(document.activeElement as HTMLElement)).toBe('Bundle size report');
    key(document.activeElement!, 'ArrowUp');
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(search());
  });

  it('holds Open, Attach to chat and Delete… in a row\'s More menu, and deletes only after "Delete <title>?"', async () => {
    await openPanel();
    const more = byName('button', 'More for CI heatmap')!;
    more.focus();
    key(more, 'Enter');
    await flush();
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual(['Open', 'Attach to chat', 'Delete…']);

    items[2]!.click();
    await flush();
    const confirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm.querySelector('h2')?.textContent?.trim()).toBe('Delete CI heatmap?');
    expect(posted).toEqual([]);
    byName('button', 'Delete')!.click();
    await flush();
    expect(posted).toEqual([{ type: 'deleteArtifact', artifactId: 'chat-1.ci-heatmap' }]);
    expect(dialog()).not.toBeNull();
  });

  it('opens a row from its More menu and closes the panel', async () => {
    await openPanel();
    const more = byName('button', 'More for Release dashboard')!;
    more.focus();
    key(more, 'Enter');
    await flush();
    document.body.querySelector<HTMLElement>('[role="menuitem"]')!.click();
    await flush();
    expect(posted).toEqual([{ type: 'openArtifactTab', artifactId: 'chat-1.release-dashboard' }]);
    expect(dialog()).toBeNull();
  });
});

describe('the gallery panel on desktop', () => {
  const bridge = { importBundle: vi.fn(), exportArtifact: vi.fn() };
  beforeEach(() => {
    bridge.importBundle.mockClear();
    bridge.exportArtifact.mockClear();
    vi.stubGlobal('damoclesBridge', bridge);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('imports a bundle from Import, closing the panel', async () => {
    await openPanel();
    const button = byName('button', 'Import')!;
    expect(button.getAttribute('title')).toBe('Import a Damocles bundle (.damocles-artifact or .damocles-design)');
    button.click();
    await flush();
    expect(bridge.importBundle).toHaveBeenCalledExactlyOnceWith();
    expect(dialog()).toBeNull();
  });

  it('offers "Import a bundle" in the empty state', async () => {
    await openPanel({ projectName: 'acme-web', rows: [] });
    byName('button', 'Import a bundle')!.click();
    await flush();
    expect(bridge.importBundle).toHaveBeenCalledOnce();
  });

  it('holds Export… in a row\'s More menu', async () => {
    await openPanel();
    const more = byName('button', 'More for CI heatmap')!;
    more.focus();
    key(more, 'Enter');
    await flush();
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual(['Open', 'Attach to chat', 'Export…', 'Delete…']);
    items[2]!.click();
    await flush();
    expect(bridge.exportArtifact).toHaveBeenCalledExactlyOnceWith('chat-1.ci-heatmap');
    expect(posted).toEqual([]);
  });

  // The name holds all the open button's visible text (WCAG 2.5.3): the chat, age and badge sit outside the button.
  it('names a row\'s open button by the title it shows alone, and describes it by its chat and age', async () => {
    await openPanel({ projectName: 'acme-web', rows: [row('ci-heatmap-5c0e7b19', 'CI heatmap', { thisChat: true, imported: true })] });
    const open = document.body.querySelector<HTMLElement>('[data-artifact-open]')!;
    expect(open.getAttribute('aria-labelledby')).toBeNull();
    expect(open.textContent!.trim()).toBe('CI heatmap');
    const description = document.getElementById(open.getAttribute('aria-describedby')!)!;
    expect(open.contains(description)).toBe(false);
    expect(description.textContent!.replace(/\s+/g, ' ').trim()).toMatch(/, 1 minute ago$/);
  });

  it('marks a bundle copy\'s row Imported, outside the row\'s name', async () => {
    await openPanel({ projectName: 'acme-web', rows: [row('ci-heatmap-5c0e7b19', 'CI heatmap', { thisChat: true, imported: true }), row('release-dashboard', 'Release dashboard', { thisChat: true })] });
    const badges = [...document.body.querySelectorAll<HTMLElement>('[data-testid="artifact-gallery-imported"]')];
    expect(badges.map((badge) => badge.textContent?.trim())).toEqual(['Imported']);
    expect(badges[0]!.closest('[data-artifact-row]')!.textContent).toContain('CI heatmap');
    expect(rowTitles()).toEqual(['CI heatmap', 'Release dashboard']);
  });
});
