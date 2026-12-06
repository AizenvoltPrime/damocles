// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { ArtifactList, ArtifactListRow } from '@shared/types/artifacts';
import type { ShellArtifactGallery, ShellEditorTab } from '../../preload/shell-channels';
import ArtifactGalleryTab from '../editor/ArtifactGalleryTab.vue';
import { shellI18n } from '../i18n';
import { fakeShellApi, type FakeShellApi } from './fakes';

type Tab = ShellEditorTab & { artifactGallery: ShellArtifactGallery };

const TAB_ID = 'artifactGallery:p1';
const TAB: Tab = {
  id: TAB_ID, kind: 'artifactGallery', title: 'Artifacts · acme-web', displayPath: 'acme-web', projectKey: 'p1', dirty: false, readOnly: false, conflict: false,
  artifactGallery: { projectKey: 'p1', projectName: 'acme-web', authority: 'local' },
};
const NOW = Date.now();
const row = (artifactId: string, title: string, fields: Partial<ArtifactListRow> = {}): ArtifactListRow =>
  ({ artifactId, title, chatId: artifactId.split('.')[0]!, createdAt: NOW - 100_000, updatedAt: NOW - 60_000, ...fields });
const ROWS: ArtifactListRow[] = [
  row('c1.release-dashboard', 'Release dashboard', { chatTitle: 'Release planning', updatedAt: NOW - 3 * 60_000 }),
  row('c1.bundle-size', 'Bundle size report', { chatTitle: 'Release planning', updatedAt: NOW - 14 * 86_400_000 }),
  row('c2.ci-heatmap', 'CI heatmap', { chatTitle: 'Flaky test triage', imported: true, updatedAt: NOW - 86_400_000 }),
  row('c9.dependency-graph', 'Dependency graph', { chatDeleted: true, updatedAt: NOW - 4 * 86_400_000 }),
];
const LIST: ArtifactList = { projectName: 'acme-web', rows: ROWS };

const mounted: VueWrapper[] = [];
let changed: ((tabId: string) => void) | undefined;

function fakeApi(list: ArtifactList | 'noChat' | 'updateServer' = LIST): FakeShellApi {
  const api = fakeShellApi();
  vi.mocked(api.artifactGalleryList).mockResolvedValue(list);
  vi.mocked(api.onArtifactGalleryChanged).mockImplementation((listener) => {
    changed = listener;
    return () => { changed = undefined; };
  });
  return api;
}

async function mountTab(api: FakeShellApi = fakeApi(), hostName?: string): Promise<VueWrapper> {
  const wrapper = mount(ArtifactGalleryTab, { props: { api, tab: TAB, hostName }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

// The cards the filters leave visible (v-show hides the others), in their order.
const shown = (wrapper: VueWrapper): string[] => wrapper.findAll('[data-testid="artifact-gallery-card"]')
  .filter((card) => (card.element as HTMLElement).style.display !== 'none')
  .map((card) => card.get('[data-testid="artifact-gallery-open"]').text());
const more = (wrapper: VueWrapper, title: string) => wrapper.get(`[aria-label="More for ${title}"]`);

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  changed = undefined;
});

describe('the gallery tab', () => {
  it('shows four skeleton cards while the listing loads, then the cards and the count', async () => {
    const api = fakeApi();
    let resolve!: (list: ArtifactList) => void;
    vi.mocked(api.artifactGalleryList).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const wrapper = await mountTab(api);
    const loading = wrapper.get('[data-testid="artifact-gallery-loading"]');
    expect(loading.attributes()).toMatchObject({ 'aria-label': 'Loading artifacts', 'aria-busy': 'true' });
    expect(loading.findAll('li')).toHaveLength(4);
    expect(wrapper.get('[data-testid="artifact-gallery"]').attributes('data-state')).toBe('loading');

    resolve(LIST);
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-loading"]').exists()).toBe(false);
    expect(wrapper.get('h1').text()).toBe('Artifacts');
    expect(wrapper.get('[data-testid="artifact-gallery-count"]').text()).toContain('4 artifacts');
    expect(wrapper.text()).toContain('in acme-web');
    expect(wrapper.get('[data-testid="artifact-gallery-cards"]').attributes('aria-label')).toBe('Artifacts');
    expect(shown(wrapper)).toEqual(['Release dashboard', 'CI heatmap', 'Dependency graph', 'Bundle size report']);
  });

  it('shows a card with its Imported badge and its chat, or deleted chat in italics, and no versions', async () => {
    const wrapper = await mountTab();
    const cards = wrapper.findAll('[data-testid="artifact-gallery-card"]');
    const heatmap = cards.find((card) => card.text().includes('CI heatmap'))!;
    expect(heatmap.text()).toContain('Imported');
    expect(heatmap.text()).toContain('Flaky test triage');
    expect(heatmap.text()).toContain('1 day ago');
    const graph = cards.find((card) => card.text().includes('Dependency graph'))!;
    expect(graph.get('em').text()).toBe('deleted chat');
    expect(wrapper.text()).not.toMatch(/version/i);
  });

  it('filters by title or chat name, and quotes the query when nothing matches', async () => {
    const wrapper = await mountTab();
    const search = wrapper.get('input[type="search"]');
    expect(wrapper.get(`label[for="${search.attributes('id')}"]`).text()).toBe('Search artifacts');
    await search.setValue('heat');
    expect(shown(wrapper)).toEqual(['CI heatmap']);
    expect(wrapper.get('mark').text()).toBe('heat');
    await search.setValue('release planning');
    expect(shown(wrapper)).toEqual(['Release dashboard', 'Bundle size report']);
    await search.setValue('zzz');
    expect(shown(wrapper)).toEqual([]);
    const empty = wrapper.get('[data-testid="artifact-gallery-no-results"]');
    expect(empty.get('h2').text()).toBe('No artifacts match “zzz”');
    expect(empty.text()).toContain('Titles and chat names are searched, across every chat of acme-web and its deleted chats.');
  });

  it('filters by chat with a native select of All chats, each chat by title, and Deleted chats', async () => {
    const wrapper = await mountTab();
    const select = wrapper.get('select[data-testid="artifact-gallery-chat"]');
    expect(wrapper.get(`label[for="${select.attributes('id')}"]`).text()).toBe('Chat');
    expect(select.findAll('option').map((option) => option.text())).toEqual(['All chats', 'Flaky test triage', 'Release planning', 'Deleted chats']);
    await select.setValue('deleted');
    expect(shown(wrapper)).toEqual(['Dependency graph']);
    await select.setValue('c1');
    expect(shown(wrapper)).toEqual(['Release dashboard', 'Bundle size report']);
    await wrapper.get('input[type="search"]').setValue('heat');
    expect(wrapper.get('[data-testid="artifact-gallery-no-results"] h2').text()).toBe('No artifacts match “heat” in Release planning');
    await select.setValue('');
    expect(shown(wrapper)).toEqual(['CI heatmap']);
  });

  it('sorts by last update or by title, and Clear filters resets the search, the chat and the sort', async () => {
    const wrapper = await mountTab();
    const sort = wrapper.get('select[data-testid="artifact-gallery-sort"]');
    expect(wrapper.get(`label[for="${sort.attributes('id')}"]`).text()).toBe('Sort');
    expect(sort.findAll('option').map((option) => option.text())).toEqual(['Last updated', 'Title']);
    await sort.setValue('title');
    expect(shown(wrapper)).toEqual(['Bundle size report', 'CI heatmap', 'Dependency graph', 'Release dashboard']);

    await wrapper.get('select[data-testid="artifact-gallery-chat"]').setValue('c2');
    await wrapper.get('input[type="search"]').setValue('zzz');
    const clear = wrapper.findAll('button').find((button) => button.text() === 'Clear filters')!;
    await clear.trigger('click');
    expect((wrapper.get('input[type="search"]').element as HTMLInputElement).value).toBe('');
    expect((wrapper.get('select[data-testid="artifact-gallery-chat"]').element as HTMLSelectElement).value).toBe('');
    expect((sort.element as HTMLSelectElement).value).toBe('updated');
    expect(shown(wrapper)).toEqual(['Release dashboard', 'CI heatmap', 'Dependency graph', 'Bundle size report']);
    expect(document.activeElement).toBe(wrapper.get('input[type="search"]').element);
  });

  it('shows the empty state with no filters for a project with no artifacts', async () => {
    const wrapper = await mountTab(fakeApi({ projectName: 'acme-web', rows: [] }));
    const empty = wrapper.get('[data-testid="artifact-gallery-empty"]');
    expect(empty.get('h2').text()).toBe('No artifacts in acme-web yet');
    expect(empty.findAll('button').map((button) => button.text())).toEqual(['Import a bundle']);
    expect(wrapper.find('input[type="search"]').exists()).toBe(false);
  });

  it('asks for a chat of the project while none is loaded to list from, offering nothing, and lists once main says one loaded', async () => {
    const api = fakeApi('noChat');
    const wrapper = await mountTab(api);
    expect(wrapper.get('[data-testid="artifact-gallery"]').attributes('data-state')).toBe('noChat');
    expect(wrapper.find('[data-testid="artifact-gallery-empty"]').exists()).toBe(false);
    const noChat = wrapper.get('[data-testid="artifact-gallery-no-chat"]');
    expect(noChat.get('h2').text()).toBe('Open a chat in acme-web to see its artifacts');
    // Import a bundle needs a chat of the project to import into.
    expect(noChat.findAll('button')).toHaveLength(0);
    expect(wrapper.find('input[type="search"]').exists()).toBe(false);
    vi.mocked(api.artifactGalleryList).mockResolvedValue(LIST);
    changed!(TAB_ID);
    await flushPromises();
    expect(shown(wrapper)).toHaveLength(4);
  });

  it('says so in Greek while no chat of the project is loaded', async () => {
    shellI18n.global.locale.value = 'el';
    const wrapper = await mountTab(fakeApi('noChat'));
    expect(wrapper.get('[data-testid="artifact-gallery-no-chat"] h2').text()).toBe('Ανοίξτε μια συνομιλία του acme-web για να δείτε τα τεχνουργήματά του');
  });

  // happy-dom lays nothing out, so a pinned card reads top 0px: a filter's hide must leave a card's place to the grid
  it('pins only the card a delete removes, never one a filter hid and showed again', async () => {
    const api = fakeApi();
    const wrapper = mount(ArtifactGalleryTab, { props: { api, tab: TAB }, global: { plugins: [shellI18n], stubs: { 'transition-group': false } }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    const search = wrapper.get('input[type="search"]');
    await search.setValue('heat');
    await flushPromises();
    await search.setValue('');
    await flushPromises();
    const pinned = (): string[][] => wrapper.findAll('[data-testid="artifact-gallery-card"]').map((card) => {
      const { top, left, width, height } = (card.element as HTMLElement).style;
      return [top, left, width, height];
    });
    expect(pinned()).toEqual(Array.from({ length: 4 }, () => ['', '', '', '']));

    vi.mocked(api.artifactGalleryList).mockReturnValue(new Promise(() => undefined));
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await more(wrapper, 'Release dashboard').trigger('click');
    await flushPromises();
    const leaving = document.querySelector<HTMLElement>('[data-artifact-id="c1.release-dashboard"]');
    expect(leaving?.style.top).toBe('0px');
  });

  it('marks the match where it is in a title whose lowercase is longer, as İ\'s is', async () => {
    const wrapper = await mountTab(fakeApi({ projectName: 'acme-web', rows: [row('c1.istanbul', 'İİ heatmap', { chatTitle: 'Release planning' })] }));
    await wrapper.get('input[type="search"]').setValue('heat');
    expect(wrapper.get('[data-testid="artifact-gallery-open"] mark').text()).toBe('heat');
    await wrapper.get('input[type="search"]').setValue('i̇i̇');
    expect(wrapper.get('[data-testid="artifact-gallery-open"] mark').text()).toBe('İİ');
  });

  it('imports a bundle from the header and from the empty state', async () => {
    const api = fakeApi();
    const wrapper = await mountTab(api);
    const button = wrapper.get('[data-testid="artifact-gallery-import"]');
    expect(button.text()).toBe('Import');
    expect(button.attributes('title')).toBe('Import a Damocles bundle (.damocles-artifact or .damocles-design)');
    await button.trigger('click');
    expect(api.artifactGalleryImport).toHaveBeenCalledWith(TAB_ID);
    wrapper.unmount();
    const emptyApi = fakeApi({ projectName: 'acme-web', rows: [] });
    const empty = await mountTab(emptyApi);
    await empty.get('[data-testid="artifact-gallery-import-bundle"]').trigger('click');
    expect(emptyApi.artifactGalleryImport).toHaveBeenCalledWith(TAB_ID);
  });

  it('shows the drop target while a system file is dragged over, and imports the first bundle dropped', async () => {
    const api = fakeApi();
    vi.mocked(api.pathsForFiles).mockImplementation((files) => files.map((file) => `/home/u/Downloads/${file.name}`));
    const wrapper = await mountTab(api);
    const target = wrapper.get('[data-testid="artifact-gallery"]').element.parentElement!;
    const drag = (type: string, files: File[] = []): Event => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } });
      target.dispatchEvent(event);
      return event;
    };
    expect(drag('dragenter').defaultPrevented).toBe(true);
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-gallery-drop-target"]').text()).toBe('Drop a Damocles bundle to import it');
    drag('dragleave');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-drop-target"]').exists()).toBe(false);
    drag('dragenter');
    drag('drop', [new File(['x'], 'notes.txt'), new File(['x'], 'CI-Heatmap.Damocles-Artifact'), new File(['x'], 'b.damocles-artifact')]);
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-drop-target"]').exists()).toBe(false);
    expect(api.artifactGalleryImportFile).toHaveBeenCalledExactlyOnceWith(TAB_ID, '/home/u/Downloads/CI-Heatmap.Damocles-Artifact');
    drag('drop', [new File(['x'], 'notes.txt')]);
    expect(api.artifactGalleryImportFile).toHaveBeenCalledTimes(1);
    drag('drop', [new File(['x'], 'notes.txt'), new File(['x'], 'dashboard-redesign-v4.damocles-design')]);
    await flushPromises();
    expect(api.artifactGalleryImportFile).toHaveBeenLastCalledWith(TAB_ID, '/home/u/Downloads/dashboard-redesign-v4.damocles-design');
  });

  it('shows no drop target before a listing names a chat to import into', async () => {
    const wrapper = await mountTab(fakeApi('noChat'));
    const event = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [] } });
    wrapper.get('[data-testid="artifact-gallery"]').element.dispatchEvent(event);
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.find('[data-testid="artifact-gallery-drop-target"]').exists()).toBe(false);
  });

  it("marks a bundle copy's card Imported", async () => {
    const wrapper = await mountTab();
    const badges = wrapper.findAll('[data-testid="artifact-gallery-imported"]');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.text()).toBe('Imported');
    expect(wrapper.findAll('[data-testid="artifact-gallery-card"]').find((card) => card.text().includes('CI heatmap'))!.find('[data-testid="artifact-gallery-imported"]').exists()).toBe(true);
  });

  it("asks to update a host's server that keeps no gallery", async () => {
    const wrapper = await mountTab(fakeApi('updateServer'), 'devbox');
    expect(wrapper.get('[data-testid="artifact-gallery-update-server"] h2').text()).toBe('Update the Damocles server on devbox to show artifacts');
  });

  it('opens a card on click and from its More menu, and attaches it from the menu', async () => {
    const api = fakeApi();
    const wrapper = await mountTab(api);
    await wrapper.findAll('[data-testid="artifact-gallery-open"]')[0]!.trigger('click');
    expect(api.artifactGalleryOpen).toHaveBeenLastCalledWith(TAB_ID, 'c1.release-dashboard');

    api.answerNext({ kind: 'menu', itemId: 'attach' });
    const button = more(wrapper, 'CI heatmap');
    expect(button.attributes('aria-haspopup')).toBe('menu');
    await button.trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({
      kind: 'menu',
      label: 'Actions for CI heatmap',
      items: [{ id: 'open', label: 'Open' }, { id: 'attach', label: 'Attach to chat' }, { id: 'export', label: 'Export…', icon: 'arrow-up-from-line' }, { kind: 'separator' }, { id: 'delete', label: 'Delete…', danger: true }],
    });
    expect(api.artifactGalleryAttach).toHaveBeenCalledWith(TAB_ID, 'c2.ci-heatmap');
    api.answerNext({ kind: 'menu', itemId: 'open' });
    await button.trigger('click');
    await flushPromises();
    expect(api.artifactGalleryOpen).toHaveBeenLastCalledWith(TAB_ID, 'c2.ci-heatmap');
    api.answerNext({ kind: 'menu', itemId: 'export' });
    await button.trigger('click');
    await flushPromises();
    expect(api.artifactGalleryExport).toHaveBeenCalledExactlyOnceWith(TAB_ID, 'c2.ci-heatmap');
  });

  it('deletes only after the danger confirmation, returns focus to More on Cancel, and removes the card', async () => {
    const api = fakeApi();
    const wrapper = await mountTab(api);
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: false });
    await more(wrapper, 'Release dashboard').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toEqual({
      kind: 'confirm',
      title: 'Delete Release dashboard?',
      message: 'Its saved state is deleted too. Chats that made it keep their transcript.',
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
    });
    expect(api.artifactGalleryDelete).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(more(wrapper, 'Release dashboard').element);

    vi.mocked(api.artifactGalleryDelete).mockResolvedValueOnce('refused');
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await more(wrapper, 'Release dashboard').trigger('click');
    await flushPromises();
    expect(shown(wrapper)).toContain('Release dashboard');

    vi.mocked(api.artifactGalleryList).mockResolvedValue({ projectName: 'acme-web', rows: ROWS.slice(1) });
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await more(wrapper, 'Release dashboard').trigger('click');
    await flushPromises();
    expect(api.artifactGalleryDelete).toHaveBeenLastCalledWith(TAB_ID, 'c1.release-dashboard');
    expect(api.artifactGalleryList).toHaveBeenCalledTimes(2);
    expect(shown(wrapper)).toEqual(['CI heatmap', 'Dependency graph', 'Bundle size report']);
    expect(wrapper.get('[data-testid="artifact-gallery-count"]').text()).toContain('3 artifacts');
    expect(document.activeElement?.textContent?.trim()).toBe('CI heatmap');
  });

  it('keeps the listing core started during a delete, which lands after the delete answered', async () => {
    const api = fakeApi();
    const wrapper = await mountTab(api);
    let deleted!: (result: 'deleted') => void;
    vi.mocked(api.artifactGalleryDelete).mockReturnValueOnce(new Promise((done) => { deleted = done; }));
    let listed!: (list: ArtifactList) => void;
    vi.mocked(api.artifactGalleryList).mockReturnValueOnce(new Promise((done) => { listed = done; }));
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await more(wrapper, 'Release dashboard').trigger('click');
    await flushPromises();
    const after = { projectName: 'acme-web', rows: [...ROWS.slice(1), row('c3.new-page', 'New page', { chatTitle: 'Docs' })] };
    vi.mocked(api.artifactGalleryList).mockResolvedValue(after);
    changed!(TAB_ID);
    deleted('deleted');
    await flushPromises();
    listed(after);
    await flushPromises();
    expect(shown(wrapper)).toContain('New page');
    expect(shown(wrapper)).not.toContain('Release dashboard');
  });

  it('refetches when main says the project changed, for this tab only', async () => {
    const api = fakeApi();
    const wrapper = await mountTab(api);
    vi.mocked(api.artifactGalleryList).mockResolvedValue({ projectName: 'acme-web', rows: ROWS.slice(1) });
    changed!('artifactGallery:other');
    await flushPromises();
    expect(api.artifactGalleryList).toHaveBeenCalledTimes(1);
    changed!(TAB_ID);
    await flushPromises();
    expect(shown(wrapper)).toEqual(['CI heatmap', 'Dependency graph', 'Bundle size report']);
    wrapper.unmount();
    expect(changed).toBeUndefined();
  });

  it('shows each thumbnail as the data URL main answered, the only image URL besides the app\'s the shell CSP allows', async () => {
    const api = fakeApi();
    const jpeg = (artifactId: string): string => `data:image/jpeg;base64,${btoa(artifactId)}`;
    vi.mocked(api.artifactGalleryThumbnail).mockImplementation(async (_tabId, artifactId) => (artifactId === 'c9.dependency-graph' ? undefined : jpeg(artifactId)));
    const wrapper = await mountTab(api);
    expect(api.artifactGalleryThumbnail).toHaveBeenCalledTimes(4);
    const sources = (): Record<string, string | undefined> => Object.fromEntries(wrapper.findAll('[data-testid="artifact-gallery-card"]')
      .map((card) => {
        const image = card.find('[data-testid="artifact-gallery-thumbnail"]');
        return [card.attributes('data-artifact-id')!, image.exists() ? image.attributes('src') : undefined];
      }));
    const expected = { 'c1.release-dashboard': jpeg('c1.release-dashboard'), 'c1.bundle-size': jpeg('c1.bundle-size'), 'c2.ci-heatmap': jpeg('c2.ci-heatmap'), 'c9.dependency-graph': undefined };
    expect(sources()).toEqual(expected);

    // A filter only hides a card, so its thumbnail stays.
    await wrapper.get('input[type="search"]').setValue('heat');
    await wrapper.get('input[type="search"]').setValue('');
    expect(api.artifactGalleryThumbnail).toHaveBeenCalledTimes(4);
    expect(sources()).toEqual(expected);
  });
});
