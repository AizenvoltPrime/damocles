// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { OverlayAnswer, OverlayMenuItem } from '../../preload/overlay-channels';
import type { ShellArtifact, ShellEditorTab } from '../../preload/shell-channels';
import { ref } from 'vue';
import ArtifactTab from '../editor/ArtifactTab.vue';
import { EDITOR_STORE } from '../editor/editor-store';
import { toolbarLayout } from '../editor/artifact-toolbar';
import { applyShellLocale, shellI18n } from '../i18n';
import { FORGE_READ_TOOLS } from '../../../shared/tool-names';
import { FakeResizeObserver, fakeShellApi, type FakeShellApi } from './fakes';

type Tab = ShellEditorTab & { artifact: ShellArtifact };

const TAB_ID = 'artifact-0190a0b1-0000-7000-8000-00000000a7ab';
function artifactTab(artifact: Partial<ShellArtifact> = {}): Tab {
  return {
    id: TAB_ID, kind: 'artifact', title: 'Release dashboard', displayPath: '/home/u/.damocles/artifacts/chat-1/release-dashboard/index.html',
    dirty: false, readOnly: false, conflict: false,
    artifact: { artifactId: 'chat-1.release-dashboard', path: '/home/u/.damocles/artifacts/chat-1/release-dashboard/index.html', status: 'ready', ...artifact },
  };
}

const mounted: VueWrapper[] = [];
function mountTab(tab: Tab = artifactTab(), api: FakeShellApi = fakeShellApi(), hostTitle: string | null = 'Release planning'): { wrapper: VueWrapper; api: FakeShellApi } {
  const wrapper = mount(ArtifactTab, { props: { api, tab, hostTitle: hostTitle ?? undefined }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return { wrapper, api };
}

// The tab's own width, as its ResizeObserver reports it; 16 px is a rem in happy-dom.
async function resizeTab(wrapper: VueWrapper, widthPx: number): Promise<void> {
  const observer = FakeResizeObserver.instances.find((instance) => instance.observed.includes(wrapper.element));
  (observer!.callback as (entries: readonly { contentRect: { width: number } }[]) => void)([{ contentRect: { width: widthPx } }]);
  await flushPromises();
}

const statusText = (wrapper: VueWrapper): string => wrapper.get('[data-testid="artifact-status"]').text();

// The dim sits on an element no animation runs on: d-fade-in's `both` fill would hold opacity 1 over it.
function expectDimmedFrame(wrapper: VueWrapper): void {
  const frame = wrapper.get('[data-testid="artifact-last-frame"]');
  expect(frame.classes()).toContain('opacity-(--d-opacity-disabled)');
  expect(frame.classes().some((name) => name.startsWith('d-') || name.startsWith('t-'))).toBe(false);
  const image = frame.get('img');
  expect(image.attributes('src')).toBe('data:image/jpeg;base64,AAAA');
  expect(image.classes()).toContain('d-fade-in');
}

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the toolbar', () => {
  it('names the toolbar, the title, the host chat crumb and its buttons, showing the title only in the tab strip', () => {
    const { wrapper } = mountTab();
    const toolbar = wrapper.get('[data-testid="artifact-toolbar"]');
    expect(toolbar.attributes('role')).toBe('group');
    expect(toolbar.attributes('aria-label')).toBe('Artifact toolbar');
    const heading = wrapper.get('h1');
    expect(heading.text()).toBe('Release dashboard');
    expect(heading.classes()).toContain('sr-only');
    const crumb = wrapper.get('[data-testid="artifact-chat-crumb"]');
    expect(crumb.text()).toBe('Release planning');
    expect(crumb.attributes('aria-label')).toBe('Host chat: Release planning');
    expect(crumb.attributes('title')).toBe('Send to chat, model calls and approvals go to “Release planning”. Click to show it.');
    expect(wrapper.get('[data-testid="artifact-reload"]').attributes('aria-label')).toBe('Reload');
    const more = wrapper.get('[data-testid="artifact-more"]');
    expect(more.attributes('aria-label')).toBe('More actions');
    expect(more.attributes('aria-haspopup')).toBe('menu');
    expect(wrapper.get('[data-testid="artifact-statusline"]').text()).toBe('Sandboxed · network off');
  });

  it('shows no host chat crumb, and no separator, while no chat is selected', () => {
    const { wrapper } = mountTab(artifactTab({ version: 3 }), fakeShellApi(), null);
    expect(wrapper.find('[data-testid="artifact-chat-crumb"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="artifact-crumb-separator"]').exists()).toBe(false);
    expect(mountTab().wrapper.find('[data-testid="artifact-crumb-separator"]').exists()).toBe(false);
    expect(mountTab(artifactTab({ version: 3 })).wrapper.find('[data-testid="artifact-crumb-separator"]').exists()).toBe(true);
  });

  it('focuses the host chat from its crumb', async () => {
    const { wrapper, api } = mountTab();
    await wrapper.get('[data-testid="artifact-chat-crumb"]').trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'focusHost' });
  });

  it('reloads the page from Reload', async () => {
    const { wrapper, api } = mountTab();
    await wrapper.get('[data-testid="artifact-reload"]').trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'reload' });
  });

  it('copies the path from More, an overlay menu named More actions that says it is open while it shows', async () => {
    const { wrapper, api } = mountTab();
    api.answerNext({ kind: 'menu', itemId: 'copyPath' });
    const opening = wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="artifact-more"]').attributes('aria-expanded')).toBe('true');
    await opening;
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    expect(request).toMatchObject({
      kind: 'menu',
      label: 'More actions',
      items: [
        { kind: 'item', id: 'copyPath', label: 'Copy path', icon: 'copy' },
        { kind: 'item', id: 'showGallery', label: 'Show in gallery', icon: 'layout-grid' },
        { kind: 'item', id: 'attach', label: 'Attach to chat', icon: 'paperclip' },
        { kind: 'separator' },
        { id: 'clearState' },
        { kind: 'item', id: 'resetAccess', label: 'Reset access approvals', icon: 'shield-off', disabled: true },
        { kind: 'separator' },
        { kind: 'item', id: 'delete', label: 'Delete artifact…', icon: 'trash-2', danger: true },
      ],
    });
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'copyPath' });
    expect(wrapper.get('[data-testid="artifact-more"]').attributes('aria-expanded')).toBe('false');
  });

  it('offers Copy path disabled until main knows the path', async () => {
    const { path: _path, ...unread } = artifactTab().artifact;
    const { wrapper, api } = mountTab({ ...artifactTab(), artifact: unread });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ items: [{ id: 'copyPath', disabled: true }, { id: 'showGallery' }, { id: 'attach' }, { kind: 'separator' }, { id: 'clearState' }, { id: 'resetAccess' }, { kind: 'separator' }, { id: 'delete' }] });
  });

  it('shows its actions as icons named by their labels at every width, and moves Open in browser and Export into More below 28rem', async () => {
    const { wrapper, api } = mountTab();
    for (const [id, name] of [['editSource', 'Edit source'], ['reload', 'Reload'], ['openInBrowser', 'Open in browser'], ['export', 'Export']]) {
      const button = wrapper.get(`[data-testid="artifact-${id}"]`);
      expect(button.text()).toBe('');
      expect(button.find('svg').exists()).toBe(true);
      expect(button.attributes('aria-label')).toBe(name);
    }
    await resizeTab(wrapper, 28 * 16);
    expect(wrapper.get('[data-testid="artifact-chat-crumb"]').text()).toBe('Release planning');
    expect(wrapper.find('[data-testid="artifact-export"]').exists()).toBe(true);
    await resizeTab(wrapper, 27 * 16);
    expect(wrapper.find('[data-testid="artifact-reload"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-export"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="artifact-openInBrowser"]').exists()).toBe(false);
    api.answerNext({ kind: 'menu', itemId: 'export' });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({
      items: [
        { kind: 'item', id: 'openInBrowser', label: 'Open in browser', icon: 'arrow-up-right' },
        { kind: 'item', id: 'export', label: 'Export…', icon: 'arrow-up-from-line' },
        { kind: 'separator' },
        { id: 'copyPath' }, { id: 'showGallery' }, { id: 'attach' }, { kind: 'separator' }, { id: 'clearState' }, { id: 'resetAccess' }, { kind: 'separator' }, { id: 'delete' },
      ],
    });
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'export' });
  });

  it('runs a More choice it offered even when the tab widened while the menu was open', async () => {
    let answer: (value: OverlayAnswer) => void = () => undefined;
    const api = fakeShellApi([], { requestOverlay: vi.fn(() => new Promise<OverlayAnswer>((resolve) => { answer = resolve; })) });
    const { wrapper } = mountTab(artifactTab(), api);
    await resizeTab(wrapper, 27 * 16);
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await resizeTab(wrapper, 50 * 16);
    expect(wrapper.find('[data-testid="artifact-export"]').exists()).toBe(true);
    answer({ kind: 'menu', itemId: 'export' });
    await flushPromises();
    expect(api.artifactAction).toHaveBeenCalledExactlyOnceWith({ tabId: TAB_ID, action: 'export' });
  });

  it('says open only on the button that opened More, the toolbar\'s or the status line\'s access list', async () => {
    let answer: (value: OverlayAnswer) => void = () => undefined;
    const api = fakeShellApi([], { requestOverlay: vi.fn(() => new Promise<OverlayAnswer>((resolve) => { answer = resolve; })) });
    const { wrapper } = mountTab(artifactTab({ grants: [{ kind: 'model' }] }), api);
    const more = () => wrapper.get('[data-testid="artifact-more"]').attributes('aria-expanded');
    const list = () => wrapper.get('[data-testid="artifact-access-list"]').attributes('aria-expanded');
    await wrapper.get('[data-testid="artifact-access-list"]').trigger('click');
    expect([more(), list()]).toEqual(['false', 'true']);
    answer({ kind: 'dismissed' });
    await flushPromises();
    expect([more(), list()]).toEqual(['false', 'false']);
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    expect([more(), list()]).toEqual(['true', 'false']);
    answer({ kind: 'dismissed' });
    await flushPromises();
    expect([more(), list()]).toEqual(['false', 'false']);
  });

  it('exports and opens the page in the browser from the toolbar', async () => {
    const { wrapper, api } = mountTab();
    const exportButton = wrapper.get('[data-testid="artifact-export"]');
    expect(exportButton.attributes('title')).toBe('Export as a Damocles bundle, HTML, PDF or image');
    await exportButton.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'export' });
    const open = wrapper.get('[data-testid="artifact-openInBrowser"]');
    expect(open.attributes('title')).toBe('Open the page in your browser, without its saved state');
    await open.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'openInBrowser' });
  });

  it('disables Export and Open in browser on a deleted artifact', async () => {
    const { wrapper, api } = mountTab(artifactTab({ status: 'removed' }));
    for (const id of ['export', 'openInBrowser']) {
      const button = wrapper.get(`[data-testid="artifact-${id}"]`);
      expect(button.attributes('aria-disabled')).toBe('true');
      await button.trigger('click');
    }
    expect(api.artifactAction).not.toHaveBeenCalled();
  });

  it('shows the Imported badge, popping in, only for a bundle copy', () => {
    expect(mountTab().wrapper.find('[data-testid="artifact-imported"]').exists()).toBe(false);
    const badge = mountTab(artifactTab({ imported: true })).wrapper.get('[data-testid="artifact-imported"]');
    expect(badge.text()).toBe('Imported');
    expect(badge.attributes('title')).toBe('Imported from a Damocles bundle');
    expect(badge.classes()).toContain('d-badge-pop');
  });
});

describe('versions and Edit source', () => {
  it('orders the toolbar as a breadcrumb, host chat › version › Imported, then Edit source, Reload, Open in browser, Export, More', () => {
    const { wrapper } = mountTab(artifactTab({ version: 12, imported: true }));
    const order = wrapper.get('[data-testid="artifact-toolbar"]').findAll('h1, button, [data-testid="artifact-crumb-separator"], [data-testid="artifact-imported"]').map((each) => each.attributes('data-testid'));
    expect(order).toEqual(['artifact-title', 'artifact-chat-crumb', 'artifact-crumb-separator', 'artifact-version', 'artifact-imported', 'artifact-editSource', 'artifact-reload', 'artifact-openInBrowser', 'artifact-export', 'artifact-more']);
  });

  // The name starts with the text the pill shows (WCAG 2.5.3), so "click v12" reaches it.
  it('names the version pill "v12, version history", a dialog button that shows v12', () => {
    const { wrapper } = mountTab(artifactTab({ version: 12 }));
    const pill = wrapper.get('[data-testid="artifact-version"]');
    expect(pill.attributes('aria-label')).toBe('v12, version history');
    expect(pill.attributes('aria-haspopup')).toBe('dialog');
    expect(pill.attributes('aria-expanded')).toBe('false');
    expect(pill.text()).toBe('v12');
  });

  it('shows no pill while main does not know the version', () => {
    const { wrapper } = mountTab();
    expect(wrapper.find('[data-testid="artifact-version"]').exists()).toBe(false);
  });

  it('opens the history popover from the pill, with the tab and the pill\'s rect, and says it is open while it shows', async () => {
    const { wrapper, api } = mountTab(artifactTab({ version: 12 }));
    api.answerNext({ kind: 'dismissed' });
    const opening = wrapper.get('[data-testid="artifact-version"]').trigger('click');
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="artifact-version"]').attributes('aria-expanded')).toBe('true');
    await opening;
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toEqual({ kind: 'artifactHistory', tabId: TAB_ID, anchor: { x: 0, y: 0, width: 0, height: 0 } });
    expect(wrapper.get('[data-testid="artifact-version"]').attributes('aria-expanded')).toBe('false');
  });

  it('swaps the number when a new version lands', async () => {
    const { wrapper } = mountTab(artifactTab({ version: 12 }));
    await wrapper.setProps({ tab: artifactTab({ version: 13 }) });
    await flushPromises();
    const pill = wrapper.get('[data-testid="artifact-version"]');
    expect(pill.attributes('aria-label')).toBe('v13, version history');
    expect(wrapper.findAll('[data-testid="artifact-version-number"]').at(-1)!.text()).toBe('v13');
  });

  it('opens the source from Edit source', async () => {
    const { wrapper, api } = mountTab();
    const edit = wrapper.get('[data-testid="artifact-editSource"]');
    expect(edit.attributes('aria-label')).toBe('Edit source');
    expect(edit.attributes('title')).toBe('Open index.html in a code tab; the page reloads when you save');
    await edit.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'editSource' });
  });

  it('offers Edit source disabled until main knows the path, and for a deleted artifact', async () => {
    const { path: _path, ...unread } = artifactTab().artifact;
    const { wrapper, api } = mountTab({ ...artifactTab(), artifact: unread });
    const edit = wrapper.get('[data-testid="artifact-editSource"]');
    expect(edit.attributes('aria-disabled')).toBe('true');
    await edit.trigger('click');
    expect(api.artifactAction).not.toHaveBeenCalled();
    const { wrapper: removed } = mountTab(artifactTab({ status: 'removed' }));
    expect(removed.get('[data-testid="artifact-editSource"]').attributes('aria-disabled')).toBe('true');
  });
});

describe('saved state', () => {
  const stateSize = (wrapper: VueWrapper) => wrapper.find('[data-testid="artifact-state-size"]');

  async function openMore(wrapper: VueWrapper, api: FakeShellApi): Promise<OverlayMenuItem | undefined> {
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request.items.find((item) => item.kind === 'item' && item.id === 'clearState') : undefined;
  }

  it('shows the size in the status line, in the UI language, and follows its changes', async () => {
    const { wrapper } = mountTab(artifactTab({ stateBytes: 2048 }));
    expect(stateSize(wrapper).text()).toBe('Saved state 2 kB');
    await wrapper.setProps({ tab: artifactTab({ stateBytes: 1536 }) });
    await flushPromises();
    expect(stateSize(wrapper).text()).toBe('Saved state 1.5 kB');
    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(stateSize(wrapper).text()).toBe('Αποθηκευμένη κατάσταση 1,5 kB');
  });

  it('rolls the size up as it grows and down as it shrinks', async () => {
    const { wrapper } = mountTab(artifactTab({ stateBytes: 2048 }));
    const swap = () => wrapper.findAllComponents({ name: 'Transition' }).find((transition) => transition.find('[data-testid="artifact-state-size-value"]').exists());
    await wrapper.setProps({ tab: artifactTab({ stateBytes: 4096 }) });
    expect(swap()?.props('name')).toBe('t-swap');
    await wrapper.setProps({ tab: artifactTab({ stateBytes: 0 }) });
    expect(swap()?.props('name')).toBe('t-swap-down');
  });

  it('hides the size while main does not know it, and below a 28rem tab', () => {
    const { wrapper } = mountTab();
    expect(stateSize(wrapper).exists()).toBe(false);
    const { wrapper: known } = mountTab(artifactTab({ stateBytes: 0 }));
    expect(stateSize(known).text()).toBe('Saved state 0 bytes');
    expect(stateSize(known).classes()).toContain('@max-[28rem]/artifact:hidden');
  });

  it('says in the status line, not over the page, that the host\'s server keeps no saved state until updated, and updates it', async () => {
    const { wrapper, api } = mountTab(artifactTab({ hostName: 'devbox', stateUpdateServer: true }));
    const hint = wrapper.get('[data-testid="artifact-statusline"] [data-testid="artifact-state-update"]');
    expect(hint.get('span').text()).toBe('Update the Damocles server on devbox to keep saved state');
    expect(wrapper.find('[data-testid="artifact-status-card"]').exists()).toBe(false);
    const update = hint.get('button');
    expect(update.text()).toBe('Update server');
    await update.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'updateServer' });
    expect(mountTab(artifactTab({ hostName: 'devbox' })).wrapper.find('[data-testid="artifact-state-update"]').exists()).toBe(false);
  });

  it('offers Clear saved state with the size beside it, disabled while nothing is saved or the size is unknown', async () => {
    const { wrapper, api } = mountTab(artifactTab({ stateBytes: 2048 }));
    expect(await openMore(wrapper, api)).toEqual({ kind: 'item', id: 'clearState', label: 'Clear saved state', icon: 'eraser', shortcut: '2 kB' });
    await wrapper.setProps({ tab: artifactTab({ stateBytes: 0 }) });
    expect(await openMore(wrapper, api)).toMatchObject({ shortcut: '0 bytes', disabled: true });
    await wrapper.setProps({ tab: artifactTab() });
    const unknown = await openMore(wrapper, api);
    expect(unknown).toMatchObject({ disabled: true });
    expect(unknown).not.toHaveProperty('shortcut');
  });

  it('asks in a danger confirmation, which focuses Cancel, and clears only once confirmed', async () => {
    const { wrapper, api } = mountTab(artifactTab({ stateBytes: 2048 }));
    api.answerNext({ kind: 'menu', itemId: 'clearState' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toEqual({
      kind: 'confirm',
      title: 'Clear the saved state of “Release dashboard”?',
      message: 'Everything the page saved is deleted, and its open tabs reload. This cannot be undone.',
      confirmLabel: 'Clear saved state',
      cancelLabel: 'Cancel',
      // the overlay focuses Cancel first for a danger confirmation (overlay.test.ts)
      danger: true,
    });
    expect(api.artifactAction).toHaveBeenCalledExactlyOnceWith({ tabId: TAB_ID, action: 'clearState' });
  });

  it('shows the gallery and attaches to the chat from More', async () => {
    const { wrapper, api } = mountTab();
    api.answerNext({ kind: 'menu', itemId: 'showGallery' });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    api.answerNext({ kind: 'menu', itemId: 'attach' });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(vi.mocked(api.artifactAction).mock.calls.map(([request]) => request.action)).toEqual(['showGallery', 'attach']);
  });

  it('deletes the artifact only after a danger confirmation named after it', async () => {
    const { wrapper, api } = mountTab();
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toEqual({
      kind: 'confirm',
      title: 'Delete Release dashboard?',
      message: 'Its saved state is deleted too. Chats that made it keep their transcript.',
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
    });
    expect(api.artifactAction).not.toHaveBeenCalled();
    api.answerNext({ kind: 'menu', itemId: 'delete' });
    api.answerNext({ kind: 'confirm', confirmed: true });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.artifactAction).toHaveBeenCalledExactlyOnceWith({ tabId: TAB_ID, action: 'delete' });
  });

  it('offers no Attach or Delete for a deleted artifact, which still shows the gallery', async () => {
    const { wrapper, api } = mountTab(artifactTab({ status: 'removed' }));
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ items: [{ id: 'copyPath' }, { id: 'showGallery' }, { id: 'attach', disabled: true }, { kind: 'separator' }, { id: 'clearState' }, { id: 'resetAccess' }, { kind: 'separator' }, { id: 'delete', disabled: true }] });
  });

  it('clears nothing when the confirmation is cancelled or dismissed', async () => {
    const { wrapper, api } = mountTab(artifactTab({ stateBytes: 2048 }));
    api.answerNext({ kind: 'menu', itemId: 'clearState' });
    api.answerNext({ kind: 'confirm', confirmed: false });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    api.answerNext({ kind: 'menu', itemId: 'clearState' });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.filter((request) => request.kind === 'confirm')).toHaveLength(2);
    expect(api.artifactAction).not.toHaveBeenCalled();
  });
});

describe('the toolbar layout', () => {
  const ACTIONS = [
    { id: 'reload', overflows: false },
    { id: 'openInBrowser', overflows: true },
    { id: 'export', overflows: true },
  ];

  it('keeps every action in a tab not measured yet or at least 28rem wide', () => {
    for (const width of [undefined, 28, 80]) expect(toolbarLayout(ACTIONS, width)).toEqual({ inline: ACTIONS, overflow: [] });
  });

  it('moves Open in browser and Export into More below 28rem, in their order', () => {
    expect(toolbarLayout(ACTIONS, 27.9)).toEqual({ inline: [ACTIONS[0]], overflow: [ACTIONS[1], ACTIONS[2]] });
  });
});

describe('the page area', () => {
  it('reports the stage while the tab is mounted, loading included, and no area once it goes', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return (this.dataset['testid'] === 'artifact-stage' ? { left: 40, top: 90, right: 840, bottom: 590, width: 800, height: 500 } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
    });
    const { wrapper, api } = mountTab(artifactTab({ status: 'loading' }));
    expect(api.reportArtifactBounds).toHaveBeenLastCalledWith({ tabId: TAB_ID, x: 40, y: 90, width: 800, height: 500, radius: 0 });
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(api.reportArtifactBounds).toHaveBeenLastCalledWith(null);
  });

  it('reports no area while the editor pane is hidden and its stage measures empty', () => {
    const { api } = mountTab();
    expect(api.reportArtifactBounds).toHaveBeenLastCalledWith(null);
  });
});

describe('the states', () => {
  it('shows nothing over a ready page', () => {
    const { wrapper } = mountTab();
    expect(wrapper.find('[data-testid="artifact-status-card"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="page-stand-in"]').attributes('aria-disabled')).toBeUndefined();
  });

  it('says it is loading the page, with its path', () => {
    const { wrapper } = mountTab(artifactTab({ status: 'loading' }));
    expect(wrapper.get('[data-testid="artifact-status-card"] h2').text()).toBe('Loading Release dashboard…');
    expect(wrapper.get('[data-testid="artifact-path"]').text()).toBe('/home/u/.damocles/artifacts/chat-1/release-dashboard/index.html');
    expect(wrapper.find('.d-spinning').exists()).toBe(true);
    expect(wrapper.get('[data-testid="page-stand-in"]').attributes('aria-disabled')).toBe('true');
  });

  it('says a removed artifact was deleted and closes the tab', async () => {
    const { wrapper, api } = mountTab(artifactTab({ status: 'removed' }));
    expect(statusText(wrapper)).toContain('This artifact was deleted');
    expect(statusText(wrapper)).toContain('Release dashboard is gone from this computer.');
    await wrapper.get('[data-testid="artifact-close-tab"]').trigger('click');
    expect(wrapper.get('[data-testid="artifact-close-tab"]').text()).toBe('Close tab');
    expect(api.editorTab).toHaveBeenCalledWith({ action: 'close', tabId: TAB_ID });
    const gallery = wrapper.get('[data-testid="artifact-show-gallery"]');
    expect(gallery.text()).toBe('Show gallery');
    await gallery.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'showGallery' });
  });

  it('names the host a remote artifact was deleted from', () => {
    const { wrapper } = mountTab(artifactTab({ status: 'removed', hostName: 'devbox' }));
    expect(statusText(wrapper)).toContain('Release dashboard is gone from devbox.');
  });

  it('keeps the last frame dimmed under the reconnecting card', async () => {
    const api = { ...fakeShellApi(), artifactLastFrame: vi.fn(async (): Promise<string | null> => 'data:image/jpeg;base64,AAAA') };
    const { wrapper } = mountTab(artifactTab({ status: 'reconnecting', hostName: 'devbox', lastFrameId: 3 }), api);
    await flushPromises();
    expect(api.artifactLastFrame).toHaveBeenCalledWith(TAB_ID);
    expectDimmedFrame(wrapper);
    expect(statusText(wrapper)).toContain('Reconnecting to devbox…');
    expect(statusText(wrapper)).toContain('The artifact lives on devbox. Its last frame stays here until the connection returns.');
    await wrapper.setProps({ tab: artifactTab({ status: 'ready', hostName: 'devbox' }) });
    expect(wrapper.find('[data-testid="artifact-last-frame"]').exists()).toBe(false);
  });

  it('asks to update the host\'s server, and updates it', async () => {
    const { wrapper, api } = mountTab(artifactTab({ status: 'updateServer', hostName: 'devbox' }));
    const card = wrapper.get('[data-testid="artifact-status-card"]');
    expect(card.get('h2').text()).toBe('Update the Damocles server on devbox to show artifacts');
    expect(card.get('p').text()).toBe('That server is older than this app. Updating restarts it; your terminals keep running.');
    const button = wrapper.get('[data-testid="artifact-update-server"]');
    expect(button.text()).toBe('Update server');
    await button.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'updateServer' });
  });

  it('says a hung or crashed page stopped responding, and Reload starts it again', async () => {
    const { wrapper, api } = mountTab(artifactTab({ status: 'stopped' }));
    expect(statusText(wrapper)).toContain('This page stopped responding');
    const reload = wrapper.get('[data-testid="artifact-stopped-reload"]');
    expect(reload.text()).toBe('Reload');
    await reload.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'reload' });
  });

  it('says every state in one live region that stays for the tab\'s life', async () => {
    const { wrapper } = mountTab(artifactTab({ status: 'loading' }));
    const region = wrapper.get('[data-testid="artifact-status"]').element;
    expect(region.getAttribute('role')).toBe('status');
    await wrapper.setProps({ tab: artifactTab({ status: 'stopped' }) });
    expect(wrapper.get('[data-testid="artifact-status"]').element).toBe(region);
  });
});

describe('the error bar', () => {
  const LINES = ["TypeError: Cannot read properties of undefined (reading 'map')", 'Uncaught (in promise) Error: ForgeIssues returned 0 pages'];
  const bar = (wrapper: VueWrapper) => wrapper.find('[data-testid="artifact-errors"]');

  it('shows no bar while the page threw nothing after it loaded', () => {
    const { wrapper } = mountTab();
    expect(bar(wrapper).exists()).toBe(false);
  });

  it('says how many errors the page threw, as an alert with the first in code', () => {
    const { wrapper } = mountTab(artifactTab({ pageErrors: { id: 1, lines: LINES } }));
    expect(bar(wrapper).attributes('role')).toBe('alert');
    expect(bar(wrapper).get('strong').text()).toBe('The page threw 2 errors after it loaded.');
    expect(bar(wrapper).get('code').text()).toBe(LINES[0]);
  });

  it('says one error in the singular', () => {
    const { wrapper } = mountTab(artifactTab({ pageErrors: { id: 1, lines: [LINES[0]!] } }));
    expect(bar(wrapper).get('strong').text()).toBe('The page threw an error after it loaded.');
  });

  it('shows the page text as text, its hidden characters escaped', () => {
    const { wrapper } = mountTab(artifactTab({ pageErrors: { id: 1, lines: ['<b>bold</b>\u202Eevil'] } }));
    expect(bar(wrapper).get('code').text()).toBe('<b>bold</b>\\u{202E}evil');
    expect(bar(wrapper).find('b').exists()).toBe(false);
  });

  it('expands the console lines from Show console, which says it controls them and turns into Hide console', async () => {
    const { wrapper } = mountTab(artifactTab({ pageErrors: { id: 1, lines: LINES } }));
    const toggle = wrapper.get('[data-testid="artifact-errors-console"]');
    const console = wrapper.get('[data-testid="artifact-console"]');
    expect(toggle.text()).toBe('Show console');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(toggle.attributes('aria-controls')).toBe(console.attributes('id'));
    expect(console.isVisible()).toBe(false);
    await toggle.trigger('click');
    expect(toggle.text()).toBe('Hide console');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(console.isVisible()).toBe(true);
    expect(console.attributes('aria-label')).toBe('Console');
    expect(console.findAll('span.block').map((line) => line.text())).toEqual(LINES.map((line) => `✕ ${line}`));
    await toggle.trigger('click');
    expect(toggle.text()).toBe('Show console');
    expect(console.isVisible()).toBe(false);
  });

  it('sends the errors to the host chat from Fix with agent', async () => {
    const { wrapper, api } = mountTab(artifactTab({ pageErrors: { id: 1, lines: LINES } }));
    const fix = wrapper.get('[data-testid="artifact-errors-fix"]');
    expect(fix.text()).toBe('Fix with agent');
    await fix.trigger('click');
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'fixWithAgent' });
  });

  it('asks main to clear the errors from Dismiss errors, closes once main did with focus on the toolbar, and a new id opens it again', async () => {
    const { wrapper, api } = mountTab(artifactTab({ pageErrors: { id: 1, lines: LINES } }));
    const dismiss = wrapper.get('[data-testid="artifact-errors-dismiss"]');
    expect(dismiss.attributes('aria-label')).toBe('Dismiss errors');
    await wrapper.get('[data-testid="artifact-errors-console"]').trigger('click');
    (dismiss.element as HTMLElement).focus();
    await dismiss.trigger('click');
    await flushPromises();
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'dismissErrors' });
    expect(bar(wrapper).exists()).toBe(true);
    await wrapper.setProps({ tab: artifactTab() });
    await flushPromises();
    expect(bar(wrapper).exists()).toBe(false);
    expect(wrapper.get('[data-testid="artifact-console"]').isVisible()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get('[data-testid="artifact-more"]').element);
    await wrapper.setProps({ tab: artifactTab({ pageErrors: { id: 2, lines: [LINES[1]!] } }) });
    expect(bar(wrapper).get('strong').text()).toBe('The page threw an error after it loaded.');
    expect(wrapper.get('[data-testid="artifact-errors-console"]').attributes('aria-expanded')).toBe('false');
  });

  it('closes when main clears the errors, returning focus from the console, and leaves focus elsewhere alone', async () => {
    const { wrapper } = mountTab(artifactTab({ pageErrors: { id: 1, lines: LINES }, version: 12 }));
    await wrapper.get('[data-testid="artifact-errors-console"]').trigger('click');
    (wrapper.get('[data-testid="artifact-console"]').element as HTMLElement).focus();
    await wrapper.setProps({ tab: artifactTab({ version: 12 }) });
    await flushPromises();
    expect(bar(wrapper).exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get('[data-testid="artifact-version"]').element);
    await wrapper.setProps({ tab: artifactTab({ pageErrors: { id: 2, lines: LINES }, version: 12 }) });
    const reload = wrapper.get('[data-testid="artifact-reload"]').element as HTMLElement;
    reload.focus();
    await wrapper.setProps({ tab: artifactTab({ version: 12 }) });
    await flushPromises();
    expect(document.activeElement).toBe(reload);
  });

  it('speaks Greek', async () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper } = mountTab(artifactTab({ pageErrors: { id: 1, lines: LINES } }));
    expect(bar(wrapper).get('strong').text()).toBe('Η σελίδα παρουσίασε 2 σφάλματα αφού φόρτωσε.');
    expect(wrapper.get('[data-testid="artifact-errors-dismiss"]').attributes('aria-label')).toBe('Παράβλεψη σφαλμάτων');
  });
});

describe('the access ask', () => {
  const ask = { id: 1, access: { kind: 'model' } } as const;
  const bar = (wrapper: VueWrapper) => wrapper.find('[data-testid="artifact-access-ask"]');

  it('asks in a warning alertdialog named and described by its lines, with Deny and Allow, focus on Deny', async () => {
    const { wrapper } = mountTab(artifactTab({ accessAsk: ask }));
    await flushPromises();
    const dialog = bar(wrapper);
    expect(dialog.attributes('role')).toBe('alertdialog');
    expect(document.getElementById(dialog.attributes('aria-labelledby')!)?.textContent).toBe('This page wants to ask the model.');
    expect(document.getElementById(dialog.attributes('aria-describedby')!)?.textContent)
      .toBe('The chat\'s model answers one request per click, and the spend counts toward “Release planning”. Asked once for this artifact.');
    expect(dialog.classes().join(' ')).toContain('--d-warning-fill');
    const deny = wrapper.get('[data-testid="artifact-access-deny"]');
    expect(deny.text()).toBe('Deny');
    expect(wrapper.get('[data-testid="artifact-access-allow"]').text()).toBe('Allow');
    expect(document.activeElement).toBe(deny.element);
  });

  it('opens as a strip, moving focus to Deny when main opens an ask', async () => {
    const { wrapper } = mountTab();
    expect(bar(wrapper).exists()).toBe(false);
    await wrapper.setProps({ tab: artifactTab({ accessAsk: ask }) });
    await flushPromises();
    const strip = wrapper.findAllComponents({ name: 'Transition' }).find((transition) => transition.find('[data-testid="artifact-access-ask"]').exists());
    expect(strip?.props('name')).toBe('t-strip');
    expect(document.activeElement).toBe(wrapper.get('[data-testid="artifact-access-deny"]').element);
  });

  it('takes the editor\'s focus request on Deny while an ask is open, and leaves it otherwise', async () => {
    const focusRequest = ref<{ tabId: string; serial: number } | null>(null);
    const takeFocus = (tabId: string): boolean => {
      if (focusRequest.value?.tabId !== tabId) return false;
      focusRequest.value = null;
      return true;
    };
    const provide = { [EDITOR_STORE as symbol]: { focusRequest, takeFocus } };
    const asking = mount(ArtifactTab, { props: { api: fakeShellApi(), tab: artifactTab({ accessAsk: ask }), hostTitle: 'Release planning' }, global: { plugins: [shellI18n], provide }, attachTo: document.body });
    mounted.push(asking);
    await flushPromises();
    (document.activeElement as HTMLElement).blur();
    focusRequest.value = { tabId: TAB_ID, serial: 1 };
    await flushPromises();
    expect(focusRequest.value).toBeNull();
    expect(document.activeElement).toBe(asking.get('[data-testid="artifact-access-deny"]').element);
    await asking.setProps({ tab: artifactTab() });
    focusRequest.value = { tabId: TAB_ID, serial: 2 };
    await flushPromises();
    expect(focusRequest.value).toEqual({ tabId: TAB_ID, serial: 2 });
  });

  it('answers the ask from Deny and Allow, naming the ask the bar shows', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { wrapper, api } = mountTab(artifactTab({ accessAsk: ask }));
    now += 500;
    await wrapper.get('[data-testid="artifact-access-deny"]').trigger('click');
    await wrapper.get('[data-testid="artifact-access-allow"]').trigger('click');
    await flushPromises();
    await wrapper.setProps({ tab: artifactTab({ accessAsk: { id: 7, access: { kind: 'model' } } }) });
    await wrapper.get('[data-testid="artifact-access-deny"]').trigger('click');
    expect(vi.mocked(api.artifactAction).mock.calls.map(([request]) => request)).toEqual([
      { tabId: TAB_ID, action: 'denyAccess', askId: 1 },
      { tabId: TAB_ID, action: 'allowAccess', askId: 1 },
      { tabId: TAB_ID, action: 'denyAccess', askId: 7 },
    ]);
  });

  it('takes no answer on a bar that is leaving', async () => {
    const wrapper = mount(ArtifactTab, { props: { api: fakeShellApi(), tab: artifactTab({ accessAsk: ask }), hostTitle: 'Release planning' }, global: { plugins: [shellI18n], stubs: { transition: false } }, attachTo: document.body });
    mounted.push(wrapper);
    const leaving = bar(wrapper).element as HTMLElement;
    expect(leaving.inert).toBe(false);
    await wrapper.setProps({ tab: artifactTab({ accessAsk: { id: 2, access: { kind: 'model' } } }) });
    const bars = wrapper.findAll('[data-testid="artifact-access-ask"]').map((found) => found.element as HTMLElement);
    expect(bars).toHaveLength(2);
    expect(bars).toContain(leaving);
    expect(leaving.inert).toBe(true);
    expect(bars.filter((element) => element !== leaving).map((element) => element.inert)).toEqual([false]);
  });

  it('ignores a click on Allow (an Enter or Space press clicks too) for 500 ms after each ask shows', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { wrapper, api } = mountTab(artifactTab({ accessAsk: ask }));
    const allow = () => wrapper.get('[data-testid="artifact-access-allow"]');
    now += 499;
    await allow().trigger('click');
    expect(api.artifactAction).not.toHaveBeenCalled();
    now += 1;
    await allow().trigger('click');
    expect(api.artifactAction).toHaveBeenCalledExactlyOnceWith({ tabId: TAB_ID, action: 'allowAccess', askId: 1 });
    await wrapper.setProps({ tab: artifactTab({ accessAsk: { id: 2, access: { kind: 'model' } } }) });
    now += 100;
    await allow().trigger('click');
    expect(api.artifactAction).toHaveBeenCalledOnce();
  });

  it('returns focus to the version pill once main closes the ask', async () => {
    const { wrapper } = mountTab(artifactTab({ accessAsk: ask, version: 12 }));
    await flushPromises();
    await wrapper.setProps({ tab: artifactTab({ version: 12 }) });
    await flushPromises();
    expect(bar(wrapper).exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get('[data-testid="artifact-version"]').element);
  });

  it('dims the page\'s last frame under the bar and keeps the page from taking focus', async () => {
    const api = { ...fakeShellApi(), artifactLastFrame: vi.fn(async (): Promise<string | null> => 'data:image/jpeg;base64,AAAA') };
    const { wrapper } = mountTab(artifactTab({ accessAsk: ask, lastFrameId: 4 }), api);
    await flushPromises();
    expect(api.artifactLastFrame).toHaveBeenCalledWith(TAB_ID);
    expectDimmedFrame(wrapper);
    expect(wrapper.get('[data-testid="page-stand-in"]').attributes('aria-disabled')).toBe('true');
    expect(wrapper.find('[data-testid="artifact-status-card"]').exists()).toBe(false);
    await wrapper.setProps({ tab: artifactTab() });
    expect(wrapper.find('[data-testid="artifact-last-frame"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="page-stand-in"]').attributes('aria-disabled')).toBeUndefined();
  });

  it('names no chat while main has not read its title, and speaks Greek', () => {
    const { wrapper } = mountTab(artifactTab({ accessAsk: ask }), fakeShellApi(), null);
    expect(bar(wrapper).text()).toContain('the spend counts toward its chat.');
    shellI18n.global.locale.value = 'el';
    const { wrapper: greek } = mountTab(artifactTab({ accessAsk: ask }));
    expect(bar(greek).get('strong').text()).toBe('Αυτή η σελίδα θέλει να ρωτήσει το μοντέλο.');
    expect(greek.get('[data-testid="artifact-access-deny"]').text()).toBe('Άρνηση');
  });
});

describe('the access ask for a tool', () => {
  const bar = (wrapper: VueWrapper) => wrapper.get('[data-testid="artifact-access-ask"]');
  // Looked up inside the bar: each mount is its own app, so useId ids repeat across mounts.
  const byIdIn = (wrapper: VueWrapper, attribute: string): string | null | undefined => bar(wrapper).element.querySelector(`[id="${bar(wrapper).attributes(attribute)!}"]`)?.textContent;
  const nameOf = (wrapper: VueWrapper): string | null | undefined => byIdIn(wrapper, 'aria-labelledby');
  const detailOf = (wrapper: VueWrapper): string | null | undefined => byIdIn(wrapper, 'aria-describedby');
  const forgeAsk = (name: string, forge: 'github' | 'gitlab', everyCall?: true): NonNullable<ShellArtifact['accessAsk']> =>
    ({ id: 1, access: { kind: 'tool', name }, forge, ...(everyCall ? { everyCall } : {}) });
  const mcpAsk = (name: string, server: string, everyCall?: true): NonNullable<ShellArtifact['accessAsk']> =>
    ({ id: 1, access: { kind: 'tool', name, server }, ...(everyCall ? { everyCall } : {}) });

  it.each([
    ['ForgePipelines', 'github', 'This page wants to read GitHub workflow runs (ForgePipelines).'],
    ['ForgeJobs', 'github', 'This page wants to read GitHub workflow jobs (ForgeJobs).'],
    ['ForgeJobLog', 'github', 'This page wants to read GitHub job logs (ForgeJobLog).'],
    ['ForgeMergeRequest', 'github', 'This page wants to read GitHub pull requests (ForgeMergeRequest).'],
    ['ForgeMergeRequests', 'github', 'This page wants to read GitHub pull requests (ForgeMergeRequests).'],
    ['ForgeIssue', 'github', 'This page wants to read GitHub issues (ForgeIssue).'],
    ['ForgeIssues', 'github', 'This page wants to read GitHub issues (ForgeIssues).'],
    ['ForgePipelines', 'gitlab', 'This page wants to read GitLab pipelines (ForgePipelines).'],
    ['ForgeJobs', 'gitlab', 'This page wants to read GitLab pipeline jobs (ForgeJobs).'],
    ['ForgeJobLog', 'gitlab', 'This page wants to read GitLab job logs (ForgeJobLog).'],
    ['ForgeMergeRequest', 'gitlab', 'This page wants to read GitLab merge requests (ForgeMergeRequest).'],
    ['ForgeMergeRequests', 'gitlab', 'This page wants to read GitLab merge requests (ForgeMergeRequests).'],
    ['ForgeIssue', 'gitlab', 'This page wants to read GitLab issues (ForgeIssue).'],
    ['ForgeIssues', 'gitlab', 'This page wants to read GitLab issues (ForgeIssues).'],
  ] as const)('names what %s reads on %s', (name, forge, headline) => {
    const { wrapper } = mountTab(artifactTab({ accessAsk: forgeAsk(name, forge) }));
    expect(nameOf(wrapper)).toBe(headline);
    expect(detailOf(wrapper)).toBe(`It reads with your ${forge === 'github' ? 'GitHub' : 'GitLab'} account and changes nothing. Asked once for this artifact.`);
    expect(wrapper.get('[data-testid="artifact-access-deny"]').text()).toBe('Deny');
    expect(wrapper.get('[data-testid="artifact-access-allow"]').text()).toBe('Allow');
  });

  it('has a noun for every forge read tool on both hosts in every locale', async () => {
    await applyShellLocale('el');
    const keys = [...FORGE_READ_TOOLS].flatMap((name) => ['github', 'gitlab'].map((forge) => `editor.artifact.forgeReads.${forge}.${name}`));
    for (const locale of ['en', 'el'] as const) expect(keys.filter((key) => !shellI18n.global.te(key, locale))).toEqual([]);
  });

  it('names an MCP tool and its server, read-only and asked once', () => {
    const { wrapper } = mountTab(artifactTab({ accessAsk: mcpAsk('linear_search_issues', 'Linear') }));
    expect(nameOf(wrapper)).toBe('This page wants to use the MCP tool linear_search_issues (Linear).');
    expect(detailOf(wrapper)).toBe('Its server marks it read-only. Asked once for this artifact.');
  });

  it('says a settings ask rule asks on every call', () => {
    expect(detailOf(mountTab(artifactTab({ accessAsk: forgeAsk('ForgeIssues', 'github', true) })).wrapper))
      .toBe('It reads with your GitHub account and changes nothing. Your settings ask on every call.');
    expect(detailOf(mountTab(artifactTab({ accessAsk: mcpAsk('search', 'docs', true) })).wrapper)).toBe('Its server marks it read-only. Your settings ask on every call.');
  });

  it('shows tool and server names as text, never markup, their hidden characters escaped', () => {
    const { wrapper } = mountTab(artifactTab({ accessAsk: mcpAsk('<img src=x onerror=alert(1)>', '<b>srv</b>\u202E') }));
    expect(bar(wrapper).find('img').exists()).toBe(false);
    expect(bar(wrapper).find('b').exists()).toBe(false);
    expect(nameOf(wrapper)).toBe('This page wants to use the MCP tool <img src=x onerror=alert(1)> (<b>srv</b>\\u{202E}).');
  });

  it('speaks Greek', () => {
    shellI18n.global.locale.value = 'el';
    expect(nameOf(mountTab(artifactTab({ accessAsk: forgeAsk('ForgeIssues', 'github') })).wrapper)).toBe('Αυτή η σελίδα θέλει να διαβάσει τα ζητήματα του GitHub (ForgeIssues).');
    expect(nameOf(mountTab(artifactTab({ accessAsk: forgeAsk('ForgeMergeRequests', 'gitlab') })).wrapper)).toBe('Αυτή η σελίδα θέλει να διαβάσει τα merge requests του GitLab (ForgeMergeRequests).');
    const { wrapper } = mountTab(artifactTab({ accessAsk: mcpAsk('linear_search_issues', 'Linear') }));
    expect(nameOf(wrapper)).toBe('Αυτή η σελίδα θέλει να χρησιμοποιήσει το εργαλείο MCP linear_search_issues (Linear).');
    expect(detailOf(wrapper)).toBe('Ο διακομιστής του το δηλώνει μόνο για ανάγνωση. Ερωτάστε μία φορά για αυτό το τεχνούργημα.');
  });
});

describe('the imported notice', () => {
  const notice = (wrapper: VueWrapper) => wrapper.find('[data-testid="artifact-imported-notice"]');

  const TEXT = 'Imported page. Its “Send to chat” buttons fill your message box in Release planning; you press send. Each tool it uses asks again.';

  it('says an imported page only fills the message box, as a note, while main sets it', () => {
    expect(notice(mountTab().wrapper).exists()).toBe(false);
    const { wrapper } = mountTab(artifactTab({ imported: true, importedNotice: true }));
    expect(notice(wrapper).attributes('role')).toBe('note');
    expect(notice(wrapper).get('p').text()).toBe(TEXT);
    expect(notice(wrapper).classes().join(' ')).toContain('--d-info-fill');
  });

  it("speaks the notice once through the tab's live region, after the region is there, and not again when the tab shows again", async () => {
    const tab = { ...artifactTab({ imported: true, importedNotice: true }), id: 'artifact-0190a0b1-0000-7000-8000-00000000b001' };
    const { wrapper } = mountTab(tab);
    expect(statusText(wrapper)).not.toContain('Imported page.');
    await flushPromises();
    expect(statusText(wrapper)).toBe(TEXT);
    mounted.splice(mounted.indexOf(wrapper), 1)[0]!.unmount();
    const { wrapper: again } = mountTab(tab);
    await flushPromises();
    expect(notice(again).exists()).toBe(true);
    expect(statusText(again)).toBe('');
    const { wrapper: other } = mountTab({ ...tab, id: 'artifact-0190a0b1-0000-7000-8000-00000000b002' });
    await flushPromises();
    expect(statusText(other)).toBe(TEXT);
  });

  it('asks main to record Got it, and closes once main did, returning focus to the toolbar', async () => {
    const { wrapper, api } = mountTab(artifactTab({ imported: true, importedNotice: true }));
    const gotIt = wrapper.get('[data-testid="artifact-imported-notice-dismiss"]');
    expect(gotIt.text()).toBe('Got it');
    (gotIt.element as HTMLElement).focus();
    await gotIt.trigger('click');
    await flushPromises();
    expect(api.artifactAction).toHaveBeenCalledWith({ tabId: TAB_ID, action: 'dismissImportedNotice' });
    expect(notice(wrapper).exists()).toBe(true);
    await wrapper.setProps({ tab: artifactTab({ imported: true }) });
    await flushPromises();
    expect(notice(wrapper).exists()).toBe(false);
    expect(statusText(wrapper)).toBe('');
    expect(document.activeElement).toBe(wrapper.get('[data-testid="artifact-more"]').element);
  });

  it('sits under the access ask and the error bar', () => {
    const { wrapper } = mountTab(artifactTab({ importedNotice: true, accessAsk: { id: 1, access: { kind: 'model' } }, pageErrors: { id: 1, lines: ['x'] } }));
    const order = [...wrapper.element.querySelectorAll('[data-testid="artifact-access-ask"], [data-testid="artifact-errors"], [data-testid="artifact-imported-notice"]')].map((element) => element.getAttribute('data-testid'));
    expect(order).toEqual(['artifact-access-ask', 'artifact-errors', 'artifact-imported-notice']);
  });
});

describe('access in the status line', () => {
  const list = (wrapper: VueWrapper) => wrapper.find('[data-testid="artifact-access-list"]');
  async function resetItem(wrapper: VueWrapper, api: FakeShellApi): Promise<OverlayMenuItem | undefined> {
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    const request = api.overlayRequests.at(-1);
    return request?.kind === 'menu' ? request.items.find((item) => item.kind === 'item' && item.id === 'resetAccess') : undefined;
  }

  it('lists the access the page has, hidden below a 28rem tab, and nothing while it has none or main does not know', () => {
    expect(list(mountTab().wrapper).exists()).toBe(false);
    expect(list(mountTab(artifactTab({ grants: [] })).wrapper).exists()).toBe(false);
    const { wrapper } = mountTab(artifactTab({ grants: [{ kind: 'model' }] }));
    expect(list(wrapper).text()).toBe('Model calls allowed');
    expect(list(wrapper).attributes('aria-haspopup')).toBe('menu');
    expect(list(wrapper).classes()).toContain('@max-[28rem]/artifact:hidden');
  });

  it('lists tool grants by name, an MCP tool with its server, and counts them in Reset access approvals', async () => {
    expect(list(mountTab(artifactTab({ grants: [{ kind: 'tool', name: 'ForgeIssues' }] })).wrapper).text()).toBe('ForgeIssues allowed');
    expect(list(mountTab(artifactTab({ grants: [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }] })).wrapper).text()).toBe('Model calls, ForgeIssues allowed');
    const grants = [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'linear_search_issues', server: '<b>Linear</b>' }] as const;
    const { wrapper, api } = mountTab(artifactTab({ grants }));
    expect(list(wrapper).text()).toBe('Model calls, ForgeIssues, linear_search_issues (<b>Linear</b>) allowed');
    expect(list(wrapper).find('b').exists()).toBe(false);
    expect(await resetItem(wrapper, api)).toEqual({ kind: 'item', id: 'resetAccess', label: 'Reset access approvals', icon: 'shield-off', shortcut: '3 allowed' });
  });

  it('opens More from the list', async () => {
    const { wrapper, api } = mountTab(artifactTab({ grants: [{ kind: 'model' }] }));
    await list(wrapper).trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'More actions' });
  });

  it('offers Reset access approvals with the count beside it, disabled while the page has no access', async () => {
    const { wrapper, api } = mountTab(artifactTab({ grants: [{ kind: 'model' }] }));
    expect(await resetItem(wrapper, api)).toEqual({ kind: 'item', id: 'resetAccess', label: 'Reset access approvals', icon: 'shield-off', shortcut: '1 allowed' });
    await wrapper.setProps({ tab: artifactTab({ grants: [] }) });
    expect(await resetItem(wrapper, api)).toEqual({ kind: 'item', id: 'resetAccess', label: 'Reset access approvals', icon: 'shield-off', disabled: true });
  });

  it('resets the approvals from More without asking', async () => {
    const { wrapper, api } = mountTab(artifactTab({ grants: [{ kind: 'model' }] }));
    api.answerNext({ kind: 'menu', itemId: 'resetAccess' });
    await wrapper.get('[data-testid="artifact-more"]').trigger('click');
    await flushPromises();
    expect(api.artifactAction).toHaveBeenCalledExactlyOnceWith({ tabId: TAB_ID, action: 'resetAccess' });
    expect(api.overlayRequests.filter((request) => request.kind === 'confirm')).toEqual([]);
  });

  it('speaks Greek', async () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper, api } = mountTab(artifactTab({ grants: [{ kind: 'model' }] }));
    expect(list(wrapper).text()).toBe('Επιτρέπονται: Κλήσεις μοντέλου');
    expect(await resetItem(wrapper, api)).toMatchObject({ label: 'Επαναφορά εγκρίσεων πρόσβασης', shortcut: '1 επιτρέπεται' });
  });
});
