// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { ShellEditorTab, ShellMediaViewer } from '../../preload/shell-channels';
import MediaViewerTab from '../editor/MediaViewerTab.vue';
import EditorPane from '../editor/EditorPane.vue';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { createTerminalStore, TERMINAL_STORE } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { EDITOR_STATE, FakeResizeObserver, fakeShellApi, STATE, type FakeShellApi } from './fakes';

type MediaTab = ShellEditorTab & { viewer: ShellMediaViewer };

// 50.7 MiB and 4.1 MiB, as fileSize counts.
const VIDEO_BYTES = 53_163_000;
const AUDIO_BYTES = 4_299_000;
const READY_VIDEO: ShellMediaViewer = { kind: 'media', status: 'ready', disk: 'current', media: 'video', width: 1920, height: 1080, durationMs: 141_000, sizeBytes: VIDEO_BYTES };

// A field given as undefined is left out, as main leaves out what it does not know.
type Loose<T> = { [K in keyof T]?: T[K] | undefined };
const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;

function mediaTab(viewer: Loose<ShellMediaViewer> = {}, extra: Loose<ShellEditorTab> = {}, name = 'demo-walkthrough.mp4'): MediaTab {
  return defined({
    id: `media:p1/docs/demo/${name}`, kind: 'media', title: name, projectKey: 'p1', relativePath: `docs/demo/${name}`, displayPath: `/w/alpha/docs/demo/${name}`,
    dirty: false, readOnly: false, conflict: false, revealable: true, ...extra, viewer: defined({ ...READY_VIDEO, ...viewer }),
  }) as MediaTab;
}

// The stage measures 800 × 500 at (40, 90), as the pane lays it out; happy-dom lays out nothing.
const STAGE = { left: 40, top: 90, right: 840, bottom: 590, width: 800, height: 500 };
function layOutStage(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return (this.dataset['testid'] === 'media-viewer-stage' ? STAGE : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
  });
}

const mounted: VueWrapper[] = [];
function mountTab(tab: MediaTab = mediaTab(), api: FakeShellApi = fakeShellApi()): { wrapper: VueWrapper; api: FakeShellApi } {
  const wrapper = mount(MediaViewerTab, { props: { api, tab }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return { wrapper, api };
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

describe('the card', () => {
  it('reports the stage with the tab and the card\'s inner radius while the file plays, none in other states, and none once the tab goes', async () => {
    layOutStage();
    const computed = window.getComputedStyle.bind(window);
    vi.stubGlobal('getComputedStyle', (element: Element) => {
      const style = computed(element);
      if ((element as HTMLElement).dataset['testid'] !== 'media-viewer-card') return style;
      return { ...style, borderTopLeftRadius: '10px', borderTopWidth: '1px' } as CSSStyleDeclaration;
    });
    const { wrapper, api } = mountTab(mediaTab({ status: 'loading', media: undefined }));
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith(null);
    await wrapper.setProps({ tab: mediaTab() });
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith({ tabId: 'media:p1/docs/demo/demo-walkthrough.mp4', x: 40, y: 90, width: 800, height: 500, radius: 9 });
    for (const status of ['unsupported', 'readError'] as const) {
      await wrapper.setProps({ tab: mediaTab({ status }) });
      expect(api.reportViewerBounds).toHaveBeenLastCalledWith(null);
    }
    await wrapper.setProps({ tab: mediaTab() });
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith(null);
  });

  it('offers the view a focus stop while the file plays', () => {
    const { wrapper } = mountTab();
    expect(wrapper.get('[data-testid="page-stand-in"]').attributes('aria-disabled')).toBeUndefined();
  });
});

describe('the meta line under the card', () => {
  it('gives a video\'s size, length and bytes, outside the card the view covers', () => {
    const { wrapper } = mountTab();
    const meta = wrapper.get('[data-testid="media-viewer-meta"]');
    expect(meta.text()).toBe('1920 × 1080 · 00:02:21 · 50.7 MB');
    expect(meta.attributes('dir')).toBe('ltr');
    expect(wrapper.get('[data-testid="media-viewer-card"]').element.contains(meta.element)).toBe(false);
  });

  it('gives audio its length and bytes', () => {
    const { wrapper } = mountTab(mediaTab({ media: 'audio', width: 0, height: 0, durationMs: 192_000, sizeBytes: AUDIO_BYTES }, {}, 'standup-notes.m4a'));
    expect(wrapper.get('[data-testid="media-viewer-meta"]').text()).toBe('00:03:12 · 4.1 MB');
  });

  it('counts hours past a day, leaves out a length the stream does not know, and writes numbers in Greek', () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper } = mountTab(mediaTab({ durationMs: 0 }));
    expect(wrapper.get('[data-testid="media-viewer-meta"]').text()).toBe('1920 × 1080 · 50,7 MB');
    const long = mountTab(mediaTab({ durationMs: ((101 * 60 + 2) * 60 + 3) * 1000 })).wrapper;
    expect(long.get('[data-testid="media-viewer-meta"]').text()).toBe('1920 × 1080 · 101:02:03 · 50,7 MB');
  });

  it('shows no meta line before the file plays', () => {
    const { wrapper } = mountTab(mediaTab({ status: 'loading', media: undefined, width: undefined, height: undefined, durationMs: undefined }));
    expect(wrapper.find('[data-testid="media-viewer-meta"]').exists()).toBe(false);
  });
});

describe('the states in the card', () => {
  it('says the video or the audio loads, through the tab\'s one live region, the card hidden from screen readers', async () => {
    const { wrapper } = mountTab(mediaTab({ status: 'loading', media: undefined }));
    const announcer = wrapper.get('[data-testid="media-viewer-announcer"]');
    expect(announcer.attributes('role')).toBe('status');
    expect(announcer.text()).toBe('Loading video…');
    const status = wrapper.get('[data-testid="media-viewer-status"]');
    expect(status.attributes('data-status')).toBe('loading');
    expect(status.attributes('aria-hidden')).toBe('true');
    expect(status.text()).toBe('Loading video…');

    await wrapper.setProps({ tab: mediaTab({ status: 'loading', media: undefined }, {}, 'standup-notes.mp3') });
    expect(announcer.text()).toBe('Loading audio…');
    await wrapper.setProps({ tab: mediaTab({ status: 'loading', media: 'audio' }, {}, 'standup-notes.webm') });
    expect(announcer.text()).toBe('Loading audio…');
    await wrapper.setProps({ tab: mediaTab() });
    await flushPromises();
    expect(announcer.text()).toBe('');
    expect(wrapper.find('[data-testid="media-viewer-status"]').exists()).toBe(false);
  });

  it('says a format can\'t be played here with the file\'s size, and offers only Reveal in File Explorer', async () => {
    const { wrapper, api } = mountTab(mediaTab({ status: 'unsupported', sizeBytes: 22_649_242 }, {}, 'capture.mkv'));
    const status = wrapper.get('[data-testid="media-viewer-status"]');
    expect(status.attributes('aria-hidden')).toBeUndefined();
    expect(status.text()).toContain('This file\'s format can\'t be played here');
    expect(status.text()).toContain('Open it from File Explorer in an app that plays it. 21.6 MB');
    expect(wrapper.get('[data-testid="media-viewer-announcer"]').text()).toBe('This file\'s format can\'t be played here');
    const buttons = status.findAll('button');
    expect(buttons.map((button) => button.text())).toEqual(['Reveal in File Explorer']);
    await buttons[0]!.trigger('click');
    expect(api.editorTab).toHaveBeenCalledWith({ action: 'revealInExplorer', tabId: 'media:p1/docs/demo/capture.mkv' });

    await wrapper.setProps({ tab: mediaTab({ status: 'unsupported' }, { revealable: undefined }, 'capture.mkv') });
    expect(wrapper.get('[data-testid="media-viewer-status"]').findAll('button')).toHaveLength(0);
  });

  it('says the file could not be opened, and Retry reloads the view once while main answers', async () => {
    let answer: () => void = () => undefined;
    const api = fakeShellApi([], { viewerAction: vi.fn(() => new Promise<void>((resolve) => { answer = resolve; })) });
    const { wrapper } = mountTab(mediaTab({ status: 'readError' }), api);
    const status = wrapper.get('[data-testid="media-viewer-status"]');
    expect(status.text()).toContain('Damocles could not open \'demo-walkthrough.mp4\'.');
    expect(wrapper.get('[data-testid="media-viewer-announcer"]').text()).toBe('Damocles could not open \'demo-walkthrough.mp4\'.');
    const retry = wrapper.get('[data-testid="media-viewer-retry"]');
    expect(retry.text()).toBe('Retry');
    await retry.trigger('click');
    await retry.trigger('click');
    expect(retry.attributes('aria-disabled')).toBe('true');
    expect(api.viewerAction).toHaveBeenCalledTimes(1);
    expect(api.viewerAction).toHaveBeenCalledWith({ tabId: 'media:p1/docs/demo/demo-walkthrough.mp4', action: 'reload' });
    answer();
    await flushPromises();
    expect(retry.attributes('aria-disabled')).toBeUndefined();
  });

  it('logs a reload main refused, and Retry takes clicks again', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const api = fakeShellApi([], { viewerAction: vi.fn(async () => { throw new Error('the tab closed'); }) });
    const { wrapper } = mountTab(mediaTab({ status: 'readError' }), api);
    await wrapper.get('[data-testid="media-viewer-retry"]').trigger('click');
    await flushPromises();
    expect(logged).toHaveBeenCalledWith('[media viewer] main refused reload', expect.any(Error));
    expect(wrapper.get('[data-testid="media-viewer-retry"]').attributes('aria-disabled')).toBeUndefined();
  });
});

describe('a remote project\'s host', () => {
  it('shows the editor\'s offline placeholder with Reconnect in place of the card, and says it connects', async () => {
    let answer: () => void = () => undefined;
    const api = fakeShellApi([], { reconnectHost: vi.fn(() => new Promise<void>((resolve) => { answer = resolve; })) });
    const { wrapper } = mountTab(mediaTab({ status: 'offline', hostName: 'build-box', hostId: 'h1' }, { revealable: undefined }), api);
    expect(wrapper.find('[data-testid="media-viewer-card"]').exists()).toBe(false);
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith(null);
    const offline = wrapper.get('[data-testid="editor-offline"]');
    expect(offline.text()).toContain('build-box is offline.');
    const reconnect = wrapper.get<HTMLElement>('[data-testid="editor-reconnect"]');
    reconnect.element.focus();
    await reconnect.trigger('click');
    await reconnect.trigger('click');
    expect(api.reconnectHost).toHaveBeenCalledTimes(1);
    expect(api.reconnectHost).toHaveBeenCalledWith('h1');
    // a disabled control would drop focus to the page's body
    expect(reconnect.attributes('disabled')).toBeUndefined();
    expect(reconnect.attributes('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(reconnect.element);
    expect(wrapper.get('[data-testid="editor-connecting"]').text()).toBe('Connecting to build-box…');
    answer();
    await flushPromises();
    expect(wrapper.get('[data-testid="editor-connecting"]').text()).toBe('');
    expect(reconnect.attributes('aria-disabled')).toBeUndefined();
  });

  it('gives focus on Reconnect to the file\'s stop once the host is back', async () => {
    const { wrapper } = mountTab(mediaTab({ status: 'offline', hostName: 'build-box', hostId: 'h1' }, { revealable: undefined }));
    wrapper.get<HTMLElement>('[data-testid="editor-reconnect"]').element.focus();
    await wrapper.setProps({ tab: mediaTab({ status: 'loading', media: undefined, hostName: 'build-box', hostId: 'h1' }, { revealable: undefined }) });
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="page-stand-in"]').element);
  });

  it('asks for a server update on an old server, with nothing to retry', () => {
    const { wrapper } = mountTab(mediaTab({ status: 'oldServer', hostName: 'build-box', hostId: 'h1' }, { revealable: undefined }));
    expect(wrapper.get('[data-testid="editor-offline"]').text()).toBe('Update the Damocles server on build-box to preview media.');
    expect(wrapper.find('[data-testid="editor-reconnect"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="media-viewer-card"]').exists()).toBe(false);
  });
});

describe('the strips', () => {
  it('says the file changed on disk, and Reload plays the new version', async () => {
    const { wrapper, api } = mountTab(mediaTab({ disk: 'changed' }, { conflict: true }));
    const strip = wrapper.get('[data-testid="media-viewer-changed"]');
    expect(strip.attributes('role')).toBe('alert');
    expect(strip.text()).toContain('demo-walkthrough.mp4 changed on disk. Reload to play the new version.');
    const reload = wrapper.get('[data-testid="media-viewer-reload"]');
    expect(reload.text()).toBe('Reload');
    await reload.trigger('click');
    expect(api.viewerAction).toHaveBeenCalledWith({ tabId: 'media:p1/docs/demo/demo-walkthrough.mp4', action: 'reload' });
    expect(wrapper.find('[data-testid="media-viewer-deleted"]').exists()).toBe(false);
  });

  it('says the file was deleted and playback stopped, with nothing to do', () => {
    const { wrapper } = mountTab(mediaTab({ disk: 'deleted' }, { deleted: true }));
    const strip = wrapper.get('[data-testid="media-viewer-deleted"]');
    expect(strip.attributes('role')).toBe('alert');
    expect(strip.text()).toBe('This file was deleted on disk. Playback stopped.');
    expect(strip.findAll('button')).toHaveLength(0);
    expect(wrapper.find('[data-testid="media-viewer-changed"]').exists()).toBe(false);
  });

  it('gives focus on Reload or Retry to the file\'s view once the strip or the card it sat on leaves', async () => {
    const { wrapper, api } = mountTab(mediaTab({ disk: 'changed' }, { conflict: true }));
    wrapper.get<HTMLElement>('[data-testid="media-viewer-reload"]').element.focus();
    await wrapper.setProps({ tab: mediaTab({ status: 'loading', media: undefined }) });
    await flushPromises();
    expect(api.focusPage).toHaveBeenCalledTimes(1);
    await wrapper.setProps({ tab: mediaTab({ status: 'readError' }) });
    await flushPromises();
    wrapper.get<HTMLElement>('[data-testid="media-viewer-retry"]').element.focus();
    await wrapper.setProps({ tab: mediaTab({ status: 'loading', media: undefined }) });
    await flushPromises();
    expect(api.focusPage).toHaveBeenCalledTimes(2);
  });

  it('shows neither strip for a file as it is on disk', () => {
    const { wrapper } = mountTab();
    expect(wrapper.find('[data-testid="media-viewer-changed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="media-viewer-deleted"]').exists()).toBe(false);
  });
});

describe('in Greek', () => {
  it('words every state and strip', async () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper } = mountTab(mediaTab({ status: 'loading', media: undefined }));
    expect(wrapper.get('[data-testid="media-viewer-announcer"]').text()).toBe('Φόρτωση βίντεο…');
    await wrapper.setProps({ tab: mediaTab({ status: 'unsupported', sizeBytes: 22_649_242 }) });
    expect(wrapper.get('[data-testid="media-viewer-status"]').text()).toContain('Η μορφή αυτού του αρχείου δεν αναπαράγεται εδώ');
    expect(wrapper.get('[data-testid="media-viewer-status"]').text()).toContain('Ανοίξτε το από την Εξερεύνηση αρχείων σε μια εφαρμογή που το αναπαράγει.');
    expect(wrapper.get('[data-testid="media-viewer-status"]').text()).toContain('Εμφάνιση στην Εξερεύνηση αρχείων');
    await wrapper.setProps({ tab: mediaTab({ status: 'readError' }) });
    expect(wrapper.get('[data-testid="media-viewer-retry"]').text()).toBe('Επανάληψη');
    await wrapper.setProps({ tab: mediaTab({ disk: 'changed' }) });
    expect(wrapper.get('[data-testid="media-viewer-changed"]').text()).toContain('Το demo-walkthrough.mp4 άλλαξε στον δίσκο. Κάντε ανανέωση για να αναπαραχθεί η νέα έκδοση.');
    expect(wrapper.get('[data-testid="media-viewer-reload"]').text()).toBe('Ανανέωση');
    await wrapper.setProps({ tab: mediaTab({ disk: 'deleted' }) });
    expect(wrapper.get('[data-testid="media-viewer-deleted"]').text()).toBe('Αυτό το αρχείο διαγράφηκε από τον δίσκο. Η αναπαραγωγή σταμάτησε.');
    await wrapper.setProps({ tab: mediaTab({ status: 'oldServer', hostName: 'build-box' }) });
    expect(wrapper.get('[data-testid="editor-offline"]').text()).toBe('Ενημερώστε τον διακομιστή Damocles στο build-box για προεπισκόπηση πολυμέσων.');
  });
});

describe('in the editor pane', () => {
  async function mountPane(api: FakeShellApi): Promise<VueWrapper> {
    const store = createEditorStore(api);
    await store.start();
    const scm = createScmStore(api.scm);
    await scm.start();
    const wrapper = mount(EditorPane, { props: { api, state: STATE }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: scm, [TERMINAL_STORE as symbol]: createTerminalStore(api) }, stubs: { PaneGrip: true } }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    return wrapper;
  }

  it('renders a media tab in place of the binary file notice, with its own strip in place of the text conflict bar', async () => {
    layOutStage();
    const tab = mediaTab({ disk: 'changed' }, { conflict: true });
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [tab], activeTabId: tab.id })) });
    const wrapper = await mountPane(api);
    expect(wrapper.find('[data-testid="media-viewer-tab"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="editor-not-displayed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="conflict-bar"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="media-viewer-changed"]').exists()).toBe(true);
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tabId: tab.id }));
  });

  it('reports the old media tab\'s area gone before the next one\'s', async () => {
    layOutStage();
    const first = mediaTab();
    const second = mediaTab({}, {}, 'phone-recording.mp4');
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [first, second], activeTabId: first.id })) });
    await mountPane(api);
    vi.mocked(api.reportViewerBounds).mockClear();
    api.pushEditorState({ ...EDITOR_STATE, tabs: [first, second], activeTabId: second.id });
    await flushPromises();
    expect(vi.mocked(api.reportViewerBounds).mock.calls).toEqual([[null], [expect.objectContaining({ tabId: second.id })]]);
  });
});
