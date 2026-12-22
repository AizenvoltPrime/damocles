// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { ShellEditorTab, ShellPdfViewer, ShellPlatform } from '../../preload/shell-channels';
import type { OverlayMenuItem, OverlayRequest } from '../../preload/overlay-channels';
import PdfViewerTab from '../editor/PdfViewerTab.vue';
import EditorPane from '../editor/EditorPane.vue';
import { createEditorStore, EDITOR_STORE, type EditorTargetCommand } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { createTerminalStore, TERMINAL_STORE } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { EDITOR_STATE, FakeResizeObserver, fakeShellApi, STATE, type FakeShellApi } from './fakes';

type PdfTab = ShellEditorTab & { viewer: ShellPdfViewer };

const TAB_ID = 'pdf:p1/Lettings/contracts/2025/lease-agreement.pdf';
const SENTINEL = 'Damocles-PW-SENTINEL-5c1e';
// 120 MiB, as fileSize counts.
const FILE_BYTES = 125_829_120;
const READY: ShellPdfViewer = { kind: 'pdf', status: 'ready', disk: 'current', page: 4, pages: 120, zoom: 'fit-width', percent: 113, rotation: 0, loadedPercent: 100, find: null, filled: false, sizeBytes: FILE_BYTES };

type Loose<T> = { [K in keyof T]?: T[K] | undefined };
const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;

function pdfTab(viewer: Loose<ShellPdfViewer> = {}, extra: Loose<ShellEditorTab> = {}): PdfTab {
  return defined({
    id: TAB_ID, kind: 'pdf', title: 'lease-agreement.pdf', projectKey: 'p1', relativePath: 'Lettings/contracts/2025/lease-agreement.pdf', displayPath: '/w/alpha/Lettings/contracts/2025/lease-agreement.pdf',
    dirty: false, readOnly: false, conflict: false, revealable: true, ...extra, viewer: defined({ ...READY, ...viewer }),
  }) as PdfTab;
}

const STAGE = { left: 40, top: 120, right: 840, bottom: 620, width: 800, height: 500 };
function layOutStage(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return (this.dataset['testid'] === 'pdf-viewer-stage' ? STAGE : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
  });
}

// The editor store's command target, as main's findInPdf reaches it.
let commandTarget: ((command: EditorTargetCommand) => Promise<void>) | undefined;
const fakeStore = { setCommandTarget: (_tabId: string, run: (command: EditorTargetCommand) => Promise<void>) => { commandTarget = run; return () => { commandTarget = undefined; }; } };

const mounted: VueWrapper[] = [];
function mountTab(tab: PdfTab = pdfTab(), api: FakeShellApi = fakeShellApi(), platform: ShellPlatform = 'win32'): { wrapper: VueWrapper; api: FakeShellApi } {
  const wrapper = mount(PdfViewerTab, { props: { api, tab, platform }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: fakeStore } }, attachTo: document.body });
  mounted.push(wrapper);
  return { wrapper, api };
}

const byLabel = (wrapper: VueWrapper, label: string) => wrapper.get(`[aria-label="${label}"]`);
const actions = (api: FakeShellApi) => vi.mocked(api.viewerAction).mock.calls.map(([request]) => request);
const announcer = (wrapper: VueWrapper) => wrapper.get('[data-testid="pdf-viewer-announcer"]');
const lastMenu = (api: FakeShellApi): Extract<OverlayRequest, { kind: 'menu' }> => {
  const request = api.overlayRequests.at(-1);
  if (request?.kind !== 'menu') throw new Error('no menu was asked for');
  return request;
};
const itemRows = (items: readonly OverlayMenuItem[]) => items.map((item) => (item.kind === 'item' ? { id: item.id, label: item.label, checked: item.checked, radio: item.radio, disabled: item.disabled } : { separator: true }));

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  commandTarget = undefined;
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the toolbar', () => {
  it('names every control as the design does, shows "4 / 120", and offers Print with no shortcut', () => {
    const { wrapper } = mountTab();
    expect(wrapper.get('[data-testid="pdf-toolbar"]').attributes('aria-label')).toBe('PDF actions');
    for (const name of ['Previous page', 'Next page', 'Zoom out', 'Zoom: Fit width, 113%', 'Zoom in', 'Rotate', 'Find', 'Print…', 'More actions']) expect(wrapper.find(`[aria-label="${name}"]`).exists()).toBe(true);
    const page = wrapper.get<HTMLInputElement>('[data-testid="pdf-page-input"]');
    expect(page.element.value).toBe('4');
    expect(wrapper.get(`label[for="${page.attributes('id')}"]`).text()).toBe('Page number');
    expect(wrapper.get('[data-testid="pdf-page-box"]').text()).toBe('Page number/ 120');
    expect(wrapper.get('[data-testid="pdf-page-box"]').attributes('dir')).toBe('ltr');
    expect(wrapper.get(`[id="${page.attributes('aria-describedby')}"]`).text()).toBe('of 120 pages');
    const print = wrapper.get('[data-testid="pdf-print"]');
    expect(print.attributes('aria-disabled')).toBeUndefined();
    expect(print.attributes('title')).toBe('Print a clean copy');
    expect(print.attributes('aria-keyshortcuts')).toBeUndefined();
    expect(byLabel(wrapper, 'Zoom: Fit width, 113%').attributes('aria-haspopup')).toBe('menu');
    const save = byLabel(wrapper, 'Save a copy…');
    expect(save.attributes('aria-keyshortcuts')).toBe('Control+Shift+S');
    expect(save.attributes('title')).toBe('Save a copy of the PDF, with any filled fields (Ctrl+Shift+S)');
    expect(save.attributes('aria-disabled')).toBeUndefined();
  });

  it('says a remote PDF\'s copy is saved on this computer, in English and Greek', async () => {
    const { wrapper } = mountTab(pdfTab({ hostName: 'build-box', hostId: 'h1' }));
    const save = byLabel(wrapper, 'Save a copy on this computer…');
    expect(save.text()).toBe('Save a copy on this computer…');
    expect(save.attributes('title')).toBe('Save a copy on this computer, with any filled fields; the original stays on build-box (Ctrl+Shift+S)');
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab({ hostName: 'build-box', hostId: 'h1' }) });
    expect(wrapper.find('[aria-label="Αποθήκευση αντιγράφου σε αυτόν τον υπολογιστή…"]').exists()).toBe(true);
  });

  it('names a percent zoom by its percent, and speaks Greek', async () => {
    const { wrapper } = mountTab(pdfTab({ zoom: 'percent', percent: 150 }));
    expect(wrapper.find('[aria-label="Zoom: 150%"]').exists()).toBe(true);
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab() });
    expect(wrapper.find('[aria-label="Ζουμ: Προσαρμογή στο πλάτος, 113%"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Επόμενη σελίδα"]').exists()).toBe(true);
  });

  it('goes to the previous and next page through main, and says the new page', async () => {
    const { wrapper, api } = mountTab();
    await byLabel(wrapper, 'Next page').trigger('click');
    await byLabel(wrapper, 'Previous page').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'goto', page: 5 } }, { tabId: TAB_ID, action: { kind: 'goto', page: 4 } }]);
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Page 4 of 120');
  });

  it('disables Previous on the first page and Next on the last, and refuses their clicks', async () => {
    const { wrapper, api } = mountTab(pdfTab({ page: 1, pages: 1 }));
    for (const name of ['Previous page', 'Next page']) {
      expect(byLabel(wrapper, name).attributes('aria-disabled')).toBe('true');
      await byLabel(wrapper, name).trigger('click');
    }
    expect(api.viewerAction).not.toHaveBeenCalled();
  });

  it('keeps the page when the number is past the document, says why in the live region, and shows the page again', async () => {
    vi.useFakeTimers();
    const { wrapper, api } = mountTab(pdfTab({ page: 5 }));
    const page = wrapper.get<HTMLInputElement>('[data-testid="pdf-page-input"]');
    await page.setValue('300');
    await page.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(api.viewerAction).not.toHaveBeenCalled();
    expect(page.attributes('aria-invalid')).toBe('true');
    expect(announcer(wrapper).text()).toBe('There is no page 300. This PDF has 120 pages.');
    vi.advanceTimersByTime(1200);
    await flushPromises();
    expect(page.element.value).toBe('5');
    expect(page.attributes('aria-invalid')).toBeUndefined();
    await page.setValue('7');
    await page.trigger('keydown', { key: 'Enter' });
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'goto', page: 7 } }]);
  });

  it('follows the view\'s page after Enter while the field keeps focus, and holds what is typed until Enter or Escape', async () => {
    const { wrapper, api } = mountTab(pdfTab({ page: 4 }));
    const page = wrapper.get<HTMLInputElement>('[data-testid="pdf-page-input"]');
    page.element.focus();
    await page.setValue('10');
    await page.trigger('keydown', { key: 'Enter' });
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'goto', page: 10 } }]);
    expect(document.activeElement).toBe(page.element);
    for (const shown of [10, 11, 12]) {
      await wrapper.setProps({ tab: pdfTab({ page: shown }) });
      expect(page.element.value).toBe(String(shown));
    }
    // typed, with no change event yet: that comes with Enter or leaving the field
    page.element.value = '3';
    await page.trigger('input');
    await wrapper.setProps({ tab: pdfTab({ page: 13 }) });
    expect(page.element.value).toBe('3');
    await page.trigger('keydown', { key: 'Escape' });
    expect(page.element.value).toBe('13');
    await wrapper.setProps({ tab: pdfTab({ page: 14 }) });
    expect(page.element.value).toBe('14');
  });

  it('leaves no timer behind once the tab goes while a page number out of range shows', async () => {
    vi.useFakeTimers();
    const { wrapper } = mountTab(pdfTab({ page: 5 }));
    const page = wrapper.get<HTMLInputElement>('[data-testid="pdf-page-input"]');
    await page.setValue('300');
    await page.trigger('keydown', { key: 'Enter' });
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says nothing for a zoom that changes nothing, nor for the next change of a fit zoom\'s percent', async () => {
    const { wrapper, api } = mountTab();
    api.answerNext({ kind: 'menu', itemId: 'fit-width' });
    await byLabel(wrapper, 'Zoom: Fit width, 113%').trigger('click');
    await flushPromises();
    // the pane narrows, so the fit gives another percent
    await wrapper.setProps({ tab: pdfTab({ percent: 96 }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('');
    api.answerNext({ kind: 'menu', itemId: '150' });
    await byLabel(wrapper, 'Zoom: Fit width, 96%').trigger('click');
    await flushPromises();
    await wrapper.setProps({ tab: pdfTab({ zoom: 'percent', percent: 150 }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Zoom 150%');
    api.answerNext({ kind: 'menu', itemId: '150' });
    await byLabel(wrapper, 'Zoom: 150%').trigger('click');
    await flushPromises();
    await wrapper.setProps({ tab: pdfTab({ zoom: 'fit-page', percent: 80 }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Zoom 150%');
  });

  it('writes its keys as each platform does, in the titles, the menus and aria-keyshortcuts', async () => {
    for (const [platform, keys] of [
      ['win32', { zoomOut: 'Ctrl+-', zoomIn: 'Ctrl+=', find: 'Ctrl+F', save: 'Ctrl+Shift+S', fit: 'Ctrl+0', aria: 'Control' }],
      ['darwin', { zoomOut: '⌘-', zoomIn: '⌘=', find: '⌘F', save: '⇧⌘S', fit: '⌘0', aria: 'Meta' }],
    ] as const) {
      const { wrapper, api } = mountTab(pdfTab({ filled: true }, { dirty: true }), fakeShellApi(), platform);
      expect(byLabel(wrapper, 'Zoom out').attributes()).toMatchObject({ title: `Zoom out (${keys.zoomOut})`, 'aria-keyshortcuts': `${keys.aria}+-` });
      expect(byLabel(wrapper, 'Zoom in').attributes()).toMatchObject({ title: `Zoom in (${keys.zoomIn})`, 'aria-keyshortcuts': `${keys.aria}+=` });
      expect(byLabel(wrapper, 'Find').attributes()).toMatchObject({ title: `Find in PDF (${keys.find})`, 'aria-keyshortcuts': `${keys.aria}+F` });
      expect(byLabel(wrapper, 'Save a copy…').attributes()).toMatchObject({ title: `Save a copy of the PDF, with any filled fields (${keys.save})`, 'aria-keyshortcuts': `${keys.aria}+Shift+S` });
      expect(wrapper.get('[data-testid="pdf-viewer-filled-save"]').attributes('aria-keyshortcuts')).toBe(`${keys.aria}+Shift+S`);
      await byLabel(wrapper, 'Zoom: Fit width, 113%').trigger('click');
      await flushPromises();
      expect(lastMenu(api).items[0]).toMatchObject({ id: 'fit-width', shortcut: keys.fit });
      await byLabel(wrapper, 'More actions').trigger('click');
      await flushPromises();
      const shortcuts = Object.fromEntries(lastMenu(api).items.flatMap((item) => (item.kind === 'item' ? [[item.id, item.shortcut]] : [])));
      expect(shortcuts).toMatchObject({ find: keys.find, save: keys.save });
    }
  });

  it('claims no key for Previous and Next page, which no key moves', () => {
    const { wrapper } = mountTab();
    for (const name of ['Previous page', 'Next page']) {
      expect(byLabel(wrapper, name).attributes('aria-keyshortcuts')).toBeUndefined();
      expect(byLabel(wrapper, name).attributes('title')).toBe(name);
    }
  });

  it('opens the Zoom menu in the overlay with its radio items, and sends the pick', async () => {
    const { wrapper, api } = mountTab();
    api.answerNext({ kind: 'menu', itemId: '150' });
    await byLabel(wrapper, 'Zoom: Fit width, 113%').trigger('click');
    await flushPromises();
    const menu = lastMenu(api);
    expect(menu.label).toBe('Zoom');
    expect(itemRows(menu.items)).toEqual([
      { id: 'fit-width', label: 'Fit width', checked: true, radio: true, disabled: undefined },
      { id: 'fit-page', label: 'Fit page', checked: false, radio: true, disabled: undefined },
      { id: 'actual', label: 'Actual size', checked: false, radio: true, disabled: undefined },
      { separator: true },
      ...[50, 75, 125, 150, 200, 400].map((percent) => ({ id: String(percent), label: `${percent}%`, checked: false, radio: true, disabled: undefined })),
    ]);
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'zoom-percent', percent: 150 } }]);
    api.answerNext({ kind: 'menu', itemId: 'fit-page' });
    await byLabel(wrapper, 'Zoom: Fit width, 113%').trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(actions(api).at(-1)).toEqual({ tabId: TAB_ID, action: { kind: 'zoom', zoom: 'fit-page' } });
    // The view's report of the zoom is spoken.
    await wrapper.setProps({ tab: pdfTab({ zoom: 'fit-page', percent: 80 }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Zoom Fit page');
  });

  it('zooms in and out through main, each disabled at the end of the steps', async () => {
    const { wrapper, api } = mountTab();
    await byLabel(wrapper, 'Zoom in').trigger('click');
    await byLabel(wrapper, 'Zoom out').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'zoom', zoom: 'in' } }, { tabId: TAB_ID, action: { kind: 'zoom', zoom: 'out' } }]);
    await wrapper.setProps({ tab: pdfTab({ zoom: 'percent', percent: 400 }) });
    expect(byLabel(wrapper, 'Zoom in').attributes('aria-disabled')).toBe('true');
    await wrapper.setProps({ tab: pdfTab({ zoom: 'percent', percent: 25 }) });
    expect(byLabel(wrapper, 'Zoom out').attributes('aria-disabled')).toBe('true');
    await byLabel(wrapper, 'Zoom out').trigger('click');
    expect(api.viewerAction).toHaveBeenCalledTimes(2);
  });

  it('rotates through main and says the turn the view reports', async () => {
    const { wrapper, api } = mountTab();
    await byLabel(wrapper, 'Rotate').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'rotate' } }]);
    await wrapper.setProps({ tab: pdfTab({ rotation: 90 }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Pages rotated 90°');
  });

  it('holds Rotate, Find, Print… and Save a copy in More actions', async () => {
    const { wrapper, api } = mountTab();
    api.answerNext({ kind: 'menu', itemId: 'rotate' });
    await byLabel(wrapper, 'More actions').trigger('click');
    await flushPromises();
    const menu = lastMenu(api);
    expect(menu.label).toBe('More actions');
    expect(itemRows(menu.items)).toEqual([
      { id: 'rotate', label: 'Rotate', checked: undefined, radio: undefined, disabled: undefined },
      { id: 'find', label: 'Find', checked: undefined, radio: undefined, disabled: undefined },
      { id: 'print', label: 'Print…', checked: undefined, radio: undefined, disabled: false },
      { separator: true },
      { id: 'save', label: 'Save a copy…', checked: undefined, radio: undefined, disabled: false },
    ]);
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'rotate' } }]);
    api.answerNext({ kind: 'menu', itemId: 'find' });
    await byLabel(wrapper, 'More actions').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="pdf-find-bar"]').exists()).toBe(true);
    api.answerNext({ kind: 'menu', itemId: 'save' });
    await byLabel(wrapper, 'More actions').trigger('click');
    await flushPromises();
    expect(actions(api).at(-1)).toEqual({ tabId: TAB_ID, action: { kind: 'save-copy' } });
    api.answerNext({ kind: 'menu', itemId: 'print' });
    await byLabel(wrapper, 'More actions').trigger('click');
    await flushPromises();
    expect(actions(api).at(-1)).toEqual({ tabId: TAB_ID, action: { kind: 'print' } });
  });

  it('disables every control and shows no page until the PDF shows', () => {
    const { wrapper, api } = mountTab(pdfTab({ status: 'loading', page: 0, pages: 0, percent: 0, loadedPercent: 38 }));
    for (const name of ['Previous page', 'Next page', 'Zoom out', 'Zoom: Fit width, –', 'Zoom in', 'Rotate', 'Find', 'Print…', 'Save a copy…', 'More actions']) expect(byLabel(wrapper, name).attributes('aria-disabled')).toBe('true');
    expect(wrapper.get<HTMLInputElement>('[data-testid="pdf-page-input"]').element.disabled).toBe(true);
    expect(wrapper.get('[data-testid="pdf-page-box"]').text()).toContain('/ –');
    void byLabel(wrapper, 'More actions').trigger('click');
    expect(api.requestOverlay).not.toHaveBeenCalled();
  });
});

describe('the find bar', () => {
  async function openFind(wrapper: VueWrapper): Promise<void> {
    await byLabel(wrapper, 'Find').trigger('click');
    await flushPromises();
  }

  it('opens under the toolbar with its field focused, searches as you type and moves with Enter and Shift+Enter', async () => {
    const { wrapper, api } = mountTab();
    await openFind(wrapper);
    expect(byLabel(wrapper, 'Find').attributes('aria-pressed')).toBe('true');
    const field = wrapper.get<HTMLInputElement>('[data-testid="pdf-find-input"]');
    expect(document.activeElement).toBe(field.element);
    expect(field.attributes('aria-label')).toBe('Find in PDF');
    await field.setValue('deposit');
    await field.trigger('keydown', { key: 'Enter' });
    await field.trigger('keydown', { key: 'Enter', shiftKey: true });
    expect(byLabel(wrapper, 'Match case').attributes('aria-pressed')).toBe('false');
    await byLabel(wrapper, 'Match case').trigger('click');
    expect(byLabel(wrapper, 'Match case').attributes('aria-pressed')).toBe('true');
    expect(byLabel(wrapper, 'Match case').attributes('data-state')).toBe('on');
    expect(byLabel(wrapper, 'Match whole word').attributes('aria-pressed')).toBe('false');
    const finds = { query: 'deposit', caseSensitive: false, entireWord: false };
    expect(actions(api)).toEqual([
      { tabId: TAB_ID, action: { kind: 'find', ...finds, direction: 'next' } },
      { tabId: TAB_ID, action: { kind: 'find', ...finds, direction: 'next' } },
      { tabId: TAB_ID, action: { kind: 'find', ...finds, direction: 'prev' } },
      { tabId: TAB_ID, action: { kind: 'find', ...finds, caseSensitive: true, direction: 'next' } },
    ]);
  });

  it('shows the view\'s "3 of 17" in its status, and No results for none', async () => {
    const { wrapper } = mountTab();
    await openFind(wrapper);
    await wrapper.get('[data-testid="pdf-find-input"]').setValue('deposit');
    await wrapper.setProps({ tab: pdfTab({ find: { current: 3, total: 17 } }) });
    const status = wrapper.get('[data-testid="pdf-find-status"]');
    expect(status.attributes('role')).toBe('status');
    expect(status.text()).toBe('3 of 17');
    await wrapper.setProps({ tab: pdfTab({ find: { current: 0, total: 0 } }) });
    expect(status.text()).toBe('No results');
    expect(status.attributes('data-none')).toBe('');
  });

  it('closes with Escape, clearing the view\'s highlights, and gives focus back to Find', async () => {
    const { wrapper, api } = mountTab();
    await openFind(wrapper);
    await wrapper.get('[data-testid="pdf-find-input"]').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('[data-testid="pdf-find-bar"]').exists()).toBe(false);
    expect(actions(api).at(-1)).toEqual({ tabId: TAB_ID, action: { kind: 'find-close' } });
    expect(document.activeElement).toBe(byLabel(wrapper, 'Find').element);
  });

  it('opens on main\'s findInPdf (Ctrl+F) with its field focused', async () => {
    const { wrapper } = mountTab();
    await commandTarget?.('findInPdf');
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="pdf-find-input"]').element);
  });

  it('only focuses and selects the query on Ctrl+F while open, staying on the current match', async () => {
    const { wrapper, api } = mountTab();
    await openFind(wrapper);
    const field = wrapper.get<HTMLInputElement>('[data-testid="pdf-find-input"]');
    await field.setValue('deposit');
    (byLabel(wrapper, 'Find').element as HTMLElement).focus();
    const sent = actions(api).length;
    await commandTarget?.('findInPdf');
    await flushPromises();
    expect(document.activeElement).toBe(field.element);
    expect([field.element.selectionStart, field.element.selectionEnd]).toEqual([0, 'deposit'.length]);
    expect(actions(api)).toHaveLength(sent);
  });

  it('searches once a composition ends, never for the text before it on each composing key', async () => {
    const { wrapper, api } = mountTab();
    await openFind(wrapper);
    const field = wrapper.get<HTMLInputElement>('[data-testid="pdf-find-input"]');
    await field.trigger('compositionstart');
    field.element.value = 'σ';
    await field.trigger('input');
    field.element.value = 'σύ';
    await field.trigger('input');
    expect(actions(api)).toEqual([]);
    await field.trigger('compositionend');
    await flushPromises();
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'find', query: 'σύ', direction: 'next', caseSensitive: false, entireWord: false } }]);
  });

  it('clears the view\'s highlights when the tab goes with the bar open, and opens no bar when it comes back', async () => {
    const { wrapper, api } = mountTab();
    await openFind(wrapper);
    await wrapper.get('[data-testid="pdf-find-input"]').setValue('deposit');
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(actions(api).at(-1)).toEqual({ tabId: TAB_ID, action: { kind: 'find-close' } });
    const again = mountTab(pdfTab({ find: { current: 1, total: 3 } }), api).wrapper;
    expect(again.find('[data-testid="pdf-find-bar"]').exists()).toBe(false);
  });

  it('clears the view\'s highlights when the PDF stops showing with the bar open, as a filled view whose host goes offline', async () => {
    const { wrapper, api } = mountTab(pdfTab({ filled: true }, { dirty: true }));
    await openFind(wrapper);
    await wrapper.get('[data-testid="pdf-find-input"]').setValue('deposit');
    await wrapper.setProps({ tab: pdfTab({ filled: true, status: 'offline', hostName: 'build-box', hostId: 'h1' }, { dirty: true }) });
    await flushPromises();
    expect(actions(api).at(-1)).toEqual({ tabId: TAB_ID, action: { kind: 'find-close' } });
    await wrapper.setProps({ tab: pdfTab({ filled: true }, { dirty: true }) });
    await flushPromises();
    expect(wrapper.find('[data-testid="pdf-find-bar"]').exists()).toBe(false);
    expect(actions(api).filter((request) => request.action !== 'reload' && request.action.kind === 'find-close')).toHaveLength(1);
  });
});

describe('the password card', () => {
  const field = (wrapper: VueWrapper) => wrapper.get<HTMLInputElement>('[data-testid="pdf-password-input"]');

  it('takes the password in the shell: a password field bounded at 1,024 characters, focused, named by its label', () => {
    const { wrapper } = mountTab(pdfTab({ status: 'password', page: 0, pages: 0, percent: 0 }));
    const input = field(wrapper);
    expect(input.attributes('type')).toBe('password');
    expect(input.attributes('maxlength')).toBe('1024');
    expect(document.activeElement).toBe(input.element);
    expect(wrapper.get(`label[for="${input.attributes('id')}"]`).text()).toBe('Password');
    expect(wrapper.text()).toContain('lease-agreement.pdf is protected with a password.');
    expect(wrapper.get('[data-testid="pdf-password-card"]').attributes('aria-labelledby')).toBeDefined();
  });

  it('shows the typed password with the pressed Show password button, without submitting the form', async () => {
    const api = fakeShellApi();
    const { wrapper } = mountTab(pdfTab({ status: 'password', page: 0, pages: 0, percent: 0 }), api);
    const show = byLabel(wrapper, 'Show password');
    expect(show.attributes('type')).toBe('button');
    expect(show.attributes('aria-pressed')).toBe('false');
    await show.trigger('click');
    expect(show.attributes('aria-pressed')).toBe('true');
    expect(field(wrapper).attributes('type')).toBe('text');
    await show.trigger('click');
    expect(field(wrapper).attributes('type')).toBe('password');
    expect(actions(api)).toEqual([]);
  });

  it('sends one password action per try, empties the field after it resolves and after it rejects, and leaks it nowhere', async () => {
    const logged = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log'), vi.spyOn(console, 'info')];
    const api = fakeShellApi();
    const { wrapper } = mountTab(pdfTab({ status: 'password', page: 0, pages: 0, percent: 0 }), api);
    await field(wrapper).setValue(SENTINEL);
    await wrapper.get('[data-testid="pdf-password-card"]').trigger('submit');
    await flushPromises();
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'password', password: SENTINEL } }]);
    expect(field(wrapper).element.value).toBe('');

    await wrapper.setProps({ tab: pdfTab({ status: 'wrong-password', page: 0, pages: 0, percent: 0 }) });
    await flushPromises();
    vi.mocked(api.viewerAction).mockRejectedValueOnce(new Error(`refused ${SENTINEL}`));
    await field(wrapper).setValue(`${SENTINEL}-2`);
    await wrapper.get('[data-testid="pdf-password-open"]').trigger('click');
    await wrapper.get('[data-testid="pdf-password-card"]').trigger('submit');
    await flushPromises();
    expect(field(wrapper).element.value).toBe('');
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
    // Only viewerAction ever carried it.
    const others = Object.entries(api).filter(([name, value]) => name !== 'viewerAction' && vi.isMockFunction(value));
    for (const [, spy] of others) expect(JSON.stringify((spy as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(SENTINEL);
    expect(JSON.stringify(api.overlayRequests)).not.toContain(SENTINEL);
    expect(wrapper.html()).not.toContain(SENTINEL);
  });

  it('shows a wrong password\'s error with the field empty, until a key is typed', async () => {
    const { wrapper } = mountTab(pdfTab({ status: 'password', page: 0, pages: 0, percent: 0 }));
    await wrapper.setProps({ tab: pdfTab({ status: 'wrong-password', page: 0, pages: 0, percent: 0 }) });
    await flushPromises();
    const error = wrapper.get('[data-testid="pdf-password-error"]');
    expect(error.text()).toBe('That password is not correct.');
    expect(field(wrapper).element.value).toBe('');
    expect(field(wrapper).attributes('aria-invalid')).toBe('true');
    expect(field(wrapper).attributes('aria-describedby')).toBe(error.attributes('id'));
    expect(document.activeElement).toBe(field(wrapper).element);
    await field(wrapper).setValue('l');
    expect(wrapper.find('[data-testid="pdf-password-error"]').exists()).toBe(false);
  });

  it('says the PDF opened once the right password shows it', async () => {
    const { wrapper } = mountTab(pdfTab({ status: 'wrong-password', page: 0, pages: 0, percent: 0 }));
    await wrapper.setProps({ tab: pdfTab({ status: 'ready', page: 1 }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Opened lease-agreement.pdf.');
    expect(wrapper.find('[data-testid="pdf-password-card"]').exists()).toBe(false);
  });

  it('checks each try with no error showing, and shows it again for a second wrong try in a row', async () => {
    const { wrapper } = mountTab(pdfTab({ status: 'password', page: 0, pages: 0, percent: 0 }));
    const error = () => wrapper.find('[data-testid="pdf-password-error"]');
    const open = () => wrapper.get('[data-testid="pdf-password-open"]');
    const tryPassword = async (password: string): Promise<void> => {
      await field(wrapper).setValue(password);
      await wrapper.get('[data-testid="pdf-password-card"]').trigger('submit');
      await flushPromises();
    };
    await tryPassword('first');
    expect(open().attributes()).toMatchObject({ 'aria-busy': 'true', 'aria-disabled': 'true' });
    await wrapper.setProps({ tab: pdfTab({ status: 'wrong-password', page: 0, pages: 0, percent: 0 }) });
    await flushPromises();
    expect(error().exists()).toBe(true);
    expect(open().attributes('aria-busy')).toBeUndefined();
    await tryPassword('second');
    // main has passed it on; the view still checks it
    expect(error().exists()).toBe(false);
    expect(open().attributes('aria-busy')).toBe('true');
    // the view asks again while pdf.js checks, then says it is wrong
    await wrapper.setProps({ tab: pdfTab({ status: 'password', page: 0, pages: 0, percent: 0 }) });
    await flushPromises();
    expect(error().exists()).toBe(false);
    field(wrapper).element.blur();
    await wrapper.setProps({ tab: pdfTab({ status: 'wrong-password', page: 0, pages: 0, percent: 0 }) });
    await flushPromises();
    expect(error().exists()).toBe(true);
    expect(document.activeElement).toBe(field(wrapper).element);
    expect(open().attributes('aria-busy')).toBeUndefined();
  });

  it('shows no error while the right password opens the PDF, and gives focus to the pages once it shows', async () => {
    const { wrapper, api } = mountTab(pdfTab({ status: 'wrong-password', page: 0, pages: 0, percent: 0 }));
    await field(wrapper).setValue('right');
    await wrapper.get('[data-testid="pdf-password-card"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-testid="pdf-password-error"]').exists()).toBe(false);
    expect(document.activeElement).toBe(field(wrapper).element);
    expect(api.focusPage).not.toHaveBeenCalled();
    await wrapper.setProps({ tab: pdfTab({ status: 'ready', page: 1 }) });
    await flushPromises();
    expect(api.focusPage).toHaveBeenCalledWith({ tabId: TAB_ID });
  });
});

describe('the states', () => {
  it('reports the stage to main only while the PDF shows', async () => {
    layOutStage();
    const { wrapper, api } = mountTab(pdfTab({ status: 'loading', loadedPercent: 0 }));
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith(null);
    await wrapper.setProps({ tab: pdfTab() });
    expect(api.reportViewerBounds).toHaveBeenLastCalledWith(expect.objectContaining({ tabId: TAB_ID, x: 40, y: 120, width: 800, height: 500 }));
    for (const status of ['password', 'wrong-password', 'damaged', 'readError'] as const) {
      await wrapper.setProps({ tab: pdfTab({ status }) });
      expect(api.reportViewerBounds).toHaveBeenLastCalledWith(null);
    }
    expect(wrapper.get('[data-testid="page-stand-in"]').attributes('aria-disabled')).toBe('true');
  });

  it('says the PDF loads with the share loaded, the card hidden from screen readers', async () => {
    const { wrapper } = mountTab(pdfTab({ status: 'loading', page: 0, pages: 0, percent: 0, loadedPercent: 38 }));
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Loading lease-agreement.pdf… 38%');
    const status = wrapper.get('[data-testid="pdf-viewer-status"]');
    expect(status.attributes('aria-hidden')).toBe('true');
    expect(status.text()).toContain('Loading lease-agreement.pdf… 38%');
    expect(status.text()).toContain('45.6 MB of 120 MB');
    expect(wrapper.find('[data-testid="pdf-load-line"]').exists()).toBe(true);
  });

  it('says a damaged PDF can\'t be opened and offers Reveal in File Explorer', async () => {
    const { wrapper, api } = mountTab(pdfTab({ status: 'damaged' }));
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('This PDF can\'t be opened.');
    const status = wrapper.get('[data-testid="pdf-viewer-status"]');
    expect(status.text()).toContain('This PDF can\'t be opened');
    expect(status.text()).toContain('It is damaged or is not a PDF: pdf.js found an invalid file structure.');
    await wrapper.get('[data-testid="pdf-viewer-reveal"]').trigger('click');
    expect(api.editorTab).toHaveBeenCalledWith({ action: 'revealInExplorer', tabId: TAB_ID });
  });

  it('offers Retry after a read failed, which rebuilds the view', async () => {
    const { wrapper, api } = mountTab(pdfTab({ status: 'readError' }));
    await wrapper.get('[data-testid="pdf-viewer-retry"]').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: 'reload' }]);
  });

  it('shows the changed strip with Reload, and the deleted strip', async () => {
    const { wrapper, api } = mountTab(pdfTab({ disk: 'changed' }));
    const changed = wrapper.get('[data-testid="pdf-viewer-changed"]');
    expect(changed.attributes('role')).toBe('alert');
    expect(changed.text()).toContain('lease-agreement.pdf changed on disk. Reload shows the new version.');
    await wrapper.get('[data-testid="pdf-viewer-reload"]').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: 'reload' }]);
    await wrapper.setProps({ tab: pdfTab({ disk: 'deleted' }) });
    await flushPromises();
    expect(wrapper.get('[data-testid="pdf-viewer-deleted"]').text()).toBe('lease-agreement.pdf was deleted from disk. It stays open here until you close the tab.');
  });

  it('gives focus on Reload or Retry to the pages once the strip or the card it sat on leaves', async () => {
    const { wrapper, api } = mountTab(pdfTab({ disk: 'changed' }));
    wrapper.get<HTMLElement>('[data-testid="pdf-viewer-reload"]').element.focus();
    await wrapper.setProps({ tab: pdfTab({ status: 'loading', page: 0, pages: 0, percent: 0, loadedPercent: 0 }) });
    await flushPromises();
    expect(api.focusPage).toHaveBeenCalledTimes(1);
    await wrapper.setProps({ tab: pdfTab({ status: 'readError' }) });
    await flushPromises();
    wrapper.get<HTMLElement>('[data-testid="pdf-viewer-retry"]').element.focus();
    await wrapper.setProps({ tab: pdfTab({ status: 'loading', page: 0, pages: 0, percent: 0, loadedPercent: 0 }) });
    await flushPromises();
    expect(api.focusPage).toHaveBeenCalledTimes(2);
  });

  it('keeps Reconnect focusable while it connects, and gives focus to the pages\' stop once the host is back', async () => {
    let answer: () => void = () => undefined;
    const api = fakeShellApi([], { reconnectHost: vi.fn(() => new Promise<void>((resolve) => { answer = resolve; })) });
    const { wrapper } = mountTab(pdfTab({ status: 'offline', hostName: 'build-box', hostId: 'h1' }), api);
    const reconnect = wrapper.get<HTMLElement>('[data-testid="editor-reconnect"]');
    reconnect.element.focus();
    await reconnect.trigger('click');
    await reconnect.trigger('click');
    expect(api.reconnectHost).toHaveBeenCalledTimes(1);
    expect(reconnect.attributes('disabled')).toBeUndefined();
    expect(reconnect.attributes()).toMatchObject({ 'aria-disabled': 'true', 'aria-busy': 'true' });
    expect(document.activeElement).toBe(reconnect.element);
    await wrapper.setProps({ tab: pdfTab({ status: 'loading', hostName: 'build-box', hostId: 'h1', page: 0, pages: 0, percent: 0, loadedPercent: 0 }) });
    answer();
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="page-stand-in"]').element);
  });

  it('replaces the tab with the offline placeholder, and with the update notice for an old server', async () => {
    const { wrapper } = mountTab(pdfTab({ status: 'offline', hostName: 'build-box', hostId: 'h1' }));
    expect(wrapper.find('[data-testid="pdf-toolbar"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="editor-offline"]').text()).toContain('build-box');
    expect(wrapper.find('[data-testid="editor-reconnect"]').exists()).toBe(true);
    await wrapper.setProps({ tab: pdfTab({ status: 'oldServer', hostName: 'build-box', hostId: 'h1' }) });
    expect(wrapper.get('[data-testid="editor-offline"]').text()).toBe('Update the Damocles server on build-box to preview PDFs.');
  });
});

describe('filled fields and Save a copy', () => {
  const MIB = 1024 * 1024;
  const filledStrip = (wrapper: VueWrapper) => wrapper.find('[data-testid="pdf-viewer-filled"]');
  const band = (wrapper: VueWrapper) => wrapper.find('[data-testid="pdf-viewer-band"]');

  it('shows the strip while fields are filled, says so once, and its Save a Copy… asks main for the copy', async () => {
    const { wrapper, api } = mountTab();
    expect(filledStrip(wrapper).exists()).toBe(false);
    await wrapper.setProps({ tab: pdfTab({ filled: true }, { dirty: true }) });
    await flushPromises();
    const strip = filledStrip(wrapper);
    expect(strip.get('strong').text()).toBe('Filled fields are kept only in a copy.');
    expect(strip.text()).toBe('Filled fields are kept only in a copy. The original file never changes.Save a Copy…');
    expect(announcer(wrapper).text()).toBe('Filled fields are kept only in a copy. Use Save a copy to keep them.');
    const save = wrapper.get('[data-testid="pdf-viewer-filled-save"]');
    expect(save.attributes('aria-keyshortcuts')).toBe('Control+Shift+S');
    await save.trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'save-copy' } }]);
  });

  it('says a remote PDF\'s copy is saved on this computer, in English and Greek', async () => {
    const { wrapper } = mountTab(pdfTab({ filled: true, hostName: 'build-box', hostId: 'h1' }, { dirty: true }));
    expect(filledStrip(wrapper).text()).toContain('The copy is saved on this computer; the original on build-box never changes.');
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab({ filled: true, hostName: 'build-box', hostId: 'h1' }, { dirty: true }) });
    expect(filledStrip(wrapper).get('strong').text()).toBe('Τα συμπληρωμένα πεδία κρατιούνται μόνο σε αντίγραφο.');
    expect(wrapper.get('[data-testid="pdf-viewer-filled-save"]').text()).toBe('Αποθήκευση αντιγράφου…');
  });

  it('gives focus on the strip to the pages when the saved copy clears it', async () => {
    const { wrapper, api } = mountTab(pdfTab({ filled: true }, { dirty: true }));
    wrapper.get<HTMLElement>('[data-testid="pdf-viewer-filled-save"]').element.focus();
    expect(api.focusPage).not.toHaveBeenCalled();
    await wrapper.setProps({ tab: pdfTab() });
    await flushPromises();
    // the stand-in takes focus and passes it into the view
    expect(api.focusPage).toHaveBeenCalledWith({ tabId: TAB_ID });
  });

  it('disables every Save a copy while a copy runs, and shows the band only once its wait passes 300 ms', async () => {
    vi.useFakeTimers();
    const { wrapper } = mountTab(pdfTab({ filled: true, copy: { kind: 'filled', phase: 'choosing', bytesDone: 0 } }, { dirty: true }));
    for (const id of ['pdf-save-copy', 'pdf-viewer-filled-save']) expect(wrapper.get(`[data-testid="${id}"]`).attributes('aria-disabled')).toBe('true');
    vi.advanceTimersByTime(1000);
    await flushPromises();
    // main's Save dialog is open: no band
    expect(band(wrapper).exists()).toBe(false);
    await wrapper.setProps({ tab: pdfTab({ filled: true, copy: { kind: 'filled', phase: 'writing', bytesDone: 0 } }, { dirty: true }) });
    vi.advanceTimersByTime(299);
    await flushPromises();
    expect(band(wrapper).exists()).toBe(false);
    vi.advanceTimersByTime(1);
    await flushPromises();
    expect(band(wrapper).text()).toContain('Saving a copy to this computer…');
    expect(announcer(wrapper).text()).toBe('Saving a copy of lease-agreement.pdf.');
    await wrapper.setProps({ tab: pdfTab() });
    await flushPromises();
    expect(band(wrapper).exists()).toBe(false);
    expect(wrapper.get('[data-testid="pdf-save-copy"]').attributes('aria-disabled')).toBeUndefined();
  });

  it('counts a remote filled copy\'s load and a plain copy in MB from the host, and its Cancel asks main to stop', async () => {
    vi.useFakeTimers();
    const remote = { hostName: 'build-box', hostId: 'h1' };
    const { wrapper, api } = mountTab(pdfTab({ ...remote, filled: true, copy: { kind: 'filled', phase: 'loading', bytesDone: 64 * MIB, bytesTotal: FILE_BYTES } }, { dirty: true }));
    vi.advanceTimersByTime(300);
    await flushPromises();
    expect(wrapper.get('[data-testid="pdf-viewer-band-count"]').text()).toBe('64 of 120\u00a0MB loaded from build-box');
    // a long unbroken host name wraps instead of running into Cancel
    expect(band(wrapper).get('p').classes()).toContain('wrap-anywhere');
    const bar = band(wrapper).get('[role="progressbar"]');
    expect(bar.attributes()).toMatchObject({ 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '53', 'aria-valuetext': '64 of 120\u00a0MB loaded from build-box' });
    expect(announcer(wrapper).text()).toBe('Loading the rest of lease-agreement.pdf from build-box.');
    await wrapper.setProps({ tab: pdfTab({ ...remote, copy: { kind: 'plain', phase: 'writing', bytesDone: 30 * MIB, bytesTotal: FILE_BYTES } }) });
    expect(wrapper.get('[data-testid="pdf-viewer-band-count"]').text()).toBe('30 of 120\u00a0MB copied from build-box');
    await wrapper.get('[data-testid="pdf-viewer-band-cancel"]').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'cancel-copy' } }]);
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Cancelled.');
  });

  it('offers Save a Copy… on the changed strip, saying Reload clears the fields, and on the deleted strip, while fields are filled', async () => {
    const { wrapper, api } = mountTab(pdfTab({ filled: true, disk: 'changed' }, { dirty: true }));
    expect(filledStrip(wrapper).exists()).toBe(false);
    expect(wrapper.get('[data-testid="pdf-viewer-changed"]').text()).toContain('Reload shows the new version and clears the filled fields; save a copy first to keep them.');
    await wrapper.get('[data-testid="pdf-viewer-changed-save"]').trigger('click');
    await wrapper.setProps({ tab: pdfTab({ filled: true, disk: 'deleted' }, { dirty: true }) });
    await flushPromises();
    expect(filledStrip(wrapper).exists()).toBe(false);
    await wrapper.get('[data-testid="pdf-viewer-deleted-save"]').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'save-copy' } }, { tabId: TAB_ID, action: { kind: 'save-copy' } }]);
    await wrapper.setProps({ tab: pdfTab({ disk: 'deleted' }) });
    expect(wrapper.find('[data-testid="pdf-viewer-deleted-save"]').exists()).toBe(false);
  });

  it('says the filled fields can\'t be saved when the file changed before main kept its original, and offers no Save a copy', async () => {
    const { wrapper, api } = mountTab(pdfTab({ disk: 'changed', original: 'lost' }));
    expect(wrapper.get('[data-testid="pdf-viewer-changed"]').text()).toBe('lease-agreement.pdf changed on disk. The filled fields can\'t be saved, since the file changed before Damocles kept its original.Reload');
    expect(filledStrip(wrapper).exists()).toBe(false);
    const save = wrapper.get('[data-testid="pdf-save-copy"]');
    expect(save.attributes('aria-disabled')).toBe('true');
    await save.trigger('click');
    expect(api.viewerAction).not.toHaveBeenCalled();
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab({ disk: 'deleted', original: 'lost' }) });
    await flushPromises();
    expect(wrapper.get('[data-testid="pdf-viewer-deleted"]').text()).toContain('Τα συμπληρωμένα πεδία δεν μπορούν να αποθηκευτούν, επειδή το αρχείο άλλαξε πριν το Damocles κρατήσει το αρχικό του.');
  });
});

describe('Print', () => {
  const MIB = 1024 * 1024;
  const band = (wrapper: VueWrapper) => wrapper.find('[data-testid="pdf-viewer-band"]');
  const count = (wrapper: VueWrapper) => wrapper.get('[data-testid="pdf-viewer-band-count"]').text();

  it('asks main to print a clean copy from the toolbar, titled in English and Greek', async () => {
    const { wrapper, api } = mountTab();
    await wrapper.get('[data-testid="pdf-print"]').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'print' } }]);
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab() });
    const print = wrapper.get('[data-testid="pdf-print"]');
    expect(print.attributes('aria-label')).toBe('Εκτύπωση…');
    expect(print.text()).toBe('Εκτύπωση…');
    expect(print.attributes('title')).toBe('Εκτύπωση καθαρού αντιγράφου');
  });

  it('disables Print in the toolbar and More actions, saying why, for a PDF that doesn\'t allow printing', async () => {
    const { wrapper, api } = mountTab(pdfTab({ printPermission: 'forbidden' }));
    const print = wrapper.get('[data-testid="pdf-print"]');
    expect(print.attributes('aria-disabled')).toBe('true');
    expect(print.attributes('title')).toBe('This PDF doesn\'t allow printing.');
    await print.trigger('click');
    expect(api.viewerAction).not.toHaveBeenCalled();
    api.answerNext({ kind: 'menu', itemId: 'print' });
    await byLabel(wrapper, 'More actions').trigger('click');
    await flushPromises();
    expect(itemRows(lastMenu(api).items).find((item) => 'id' in item && item.id === 'print')).toMatchObject({ disabled: true });
    expect(api.viewerAction).not.toHaveBeenCalled();
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab({ printPermission: 'forbidden' }) });
    expect(wrapper.get('[data-testid="pdf-print"]').attributes('title')).toBe('Αυτό το PDF δεν επιτρέπει την εκτύπωση.');
  });

  it('disables Print and every Save a copy while a print runs, and Print while a copy runs', async () => {
    const { wrapper, api } = mountTab(pdfTab({ filled: true, print: { phase: 'preparing', pagesDone: 0, pagesTotal: 120 } }, { dirty: true }));
    for (const id of ['pdf-print', 'pdf-save-copy', 'pdf-viewer-filled-save']) expect(wrapper.get(`[data-testid="${id}"]`).attributes('aria-disabled')).toBe('true');
    expect(wrapper.get('[data-testid="pdf-print"]').attributes('aria-busy')).toBe('true');
    await wrapper.get('[data-testid="pdf-print"]').trigger('click');
    await wrapper.get('[data-testid="pdf-save-copy"]').trigger('click');
    await wrapper.setProps({ tab: pdfTab({ copy: { kind: 'plain', phase: 'choosing', bytesDone: 0 } }) });
    expect(wrapper.get('[data-testid="pdf-print"]').attributes('aria-disabled')).toBe('true');
    await wrapper.get('[data-testid="pdf-print"]').trigger('click');
    expect(api.viewerAction).not.toHaveBeenCalled();
  });

  it('shows "Preparing to print… n of N pages" only once its wait passes 300 ms, saying so, and says the print dialog opens', async () => {
    vi.useFakeTimers();
    const { wrapper } = mountTab(pdfTab({ print: { phase: 'preparing', pagesDone: 0, pagesTotal: 120 } }));
    vi.advanceTimersByTime(299);
    await flushPromises();
    expect(band(wrapper).exists()).toBe(false);
    vi.advanceTimersByTime(1);
    await wrapper.setProps({ tab: pdfTab({ print: { phase: 'preparing', pagesDone: 37, pagesTotal: 120 } }) });
    await flushPromises();
    expect(band(wrapper).get('strong').text()).toBe('Preparing to print…');
    expect(count(wrapper)).toBe('37 of 120 pages');
    expect(band(wrapper).get('[role="progressbar"]').attributes()).toMatchObject({ 'aria-valuemax': '100', 'aria-valuenow': '31', 'aria-valuetext': '37 of 120 pages' });
    expect(announcer(wrapper).text()).toBe('Preparing lease-agreement.pdf to print.');
    await wrapper.setProps({ tab: pdfTab({ print: { phase: 'opening' } }) });
    await flushPromises();
    expect(count(wrapper)).toBe('Opening the print dialog…');
    expect(announcer(wrapper).text()).toBe('Opening the print dialog…');
    await wrapper.setProps({ tab: pdfTab() });
    await flushPromises();
    expect(band(wrapper).exists()).toBe(false);
    expect(wrapper.get('[data-testid="pdf-print"]').attributes('aria-disabled')).toBeUndefined();
  });

  it('says a quick print opens its dialog, with no band and nothing said after', async () => {
    vi.useFakeTimers();
    const { wrapper } = mountTab(pdfTab({ print: { phase: 'preparing', pagesDone: 1, pagesTotal: 2 } }));
    await wrapper.setProps({ tab: pdfTab({ print: { phase: 'opening' } }) });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Opening the print dialog…');
    await wrapper.setProps({ tab: pdfTab() });
    vi.advanceTimersByTime(1000);
    await flushPromises();
    expect(band(wrapper).exists()).toBe(false);
    expect(announcer(wrapper).text()).toBe('Opening the print dialog…');
  });

  it('keeps Print disabled while the print dialog is open, and asks main to bring that dialog forward on a click or the menu', async () => {
    const { wrapper, api } = mountTab(pdfTab({ print: { phase: 'opening' } }));
    const print = wrapper.get('[data-testid="pdf-print"]');
    expect(print.attributes('aria-disabled')).toBe('true');
    await print.trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'print' } }]);
    api.answerNext({ kind: 'menu', itemId: 'print' });
    await byLabel(wrapper, 'More actions').trigger('click');
    await flushPromises();
    expect(itemRows(lastMenu(api).items).find((item) => 'id' in item && item.id === 'print')).toMatchObject({ disabled: false });
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'print' } }, { tabId: TAB_ID, action: { kind: 'print' } }]);
  });

  it('counts a remote PDF\'s load in MB from its host before its pages, in English and Greek, and a local one\'s in MB', async () => {
    vi.useFakeTimers();
    const remote = { hostName: 'build-box', hostId: 'h1' };
    const { wrapper } = mountTab(pdfTab({ ...remote, print: { phase: 'loading', bytesDone: 64 * MIB, bytesTotal: FILE_BYTES } }));
    vi.advanceTimersByTime(300);
    await flushPromises();
    expect(band(wrapper).get('strong').text()).toBe('Preparing to print…');
    expect(count(wrapper)).toBe('64 of 120\u00a0MB loaded from build-box');
    expect(announcer(wrapper).text()).toBe('Preparing lease-agreement.pdf to print.');
    shellI18n.global.locale.value = 'el';
    await wrapper.setProps({ tab: pdfTab({ ...remote, print: { phase: 'preparing', pagesDone: 1, pagesTotal: 120 } }) });
    expect(band(wrapper).get('strong').text()).toBe('Προετοιμασία για εκτύπωση…');
    expect(count(wrapper)).toBe('1 από 120 σελίδες');
    shellI18n.global.locale.value = 'en';
    await wrapper.setProps({ tab: pdfTab({ print: { phase: 'loading', bytesDone: 64 * MIB, bytesTotal: FILE_BYTES } }) });
    expect(count(wrapper)).toBe('64 of 120\u00a0MB loaded');
  });

  it('cancels through main from the band, says so, and gives focus back to Print', async () => {
    vi.useFakeTimers();
    const { wrapper, api } = mountTab(pdfTab({ print: { phase: 'preparing', pagesDone: 3, pagesTotal: 120 } }));
    vi.advanceTimersByTime(300);
    await flushPromises();
    await wrapper.get('[data-testid="pdf-viewer-band-cancel"]').trigger('click');
    expect(actions(api)).toEqual([{ tabId: TAB_ID, action: { kind: 'cancel-print' } }]);
    await wrapper.setProps({ tab: pdfTab() });
    await flushPromises();
    expect(announcer(wrapper).text()).toBe('Cancelled.');
    expect(document.activeElement).toBe(wrapper.get('[data-testid="pdf-print"]').element);
  });
});

describe('the editor pane', () => {
  it('marks a tab with filled fields with the dirty dot and its spoken "unsaved changes"', async () => {
    layOutStage();
    const tab = pdfTab({ filled: true }, { dirty: true });
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [tab], activeTabId: tab.id })) });
    const store = createEditorStore(api);
    await store.start();
    const scm = createScmStore(api.scm);
    await scm.start();
    const wrapper = mount(EditorPane, { props: { api, state: STATE }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: scm, [TERMINAL_STORE as symbol]: createTerminalStore(api) }, stubs: { PaneGrip: true } }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    const editorTab = wrapper.get('[data-testid="editor-tab"]');
    expect(editorTab.attributes('data-dirty')).toBe('true');
    expect(editorTab.text()).toContain('unsaved changes');
    expect(wrapper.get('[data-testid="editor-tab-close"]').classes()).toContain('editor-tab-close-dirty');
  });

  it('renders a PDF tab in place of the binary file notice, with its own strip in place of the text conflict bar', async () => {
    layOutStage();
    const tab = pdfTab({ disk: 'changed' }, { conflict: true });
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [tab], activeTabId: tab.id })) });
    const store = createEditorStore(api);
    await store.start();
    const scm = createScmStore(api.scm);
    await scm.start();
    const wrapper = mount(EditorPane, { props: { api, state: STATE }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: scm, [TERMINAL_STORE as symbol]: createTerminalStore(api) }, stubs: { PaneGrip: true } }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    expect(wrapper.find('[data-testid="pdf-viewer-tab"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="editor-not-displayed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="media-viewer-tab"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="conflict-bar"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="pdf-viewer-changed"]').exists()).toBe(true);
  });
});
