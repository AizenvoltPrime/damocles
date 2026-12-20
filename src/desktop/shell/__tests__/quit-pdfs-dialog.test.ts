// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import type { QuitPdfRow } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import QuitPdfsDialog from '../overlay/components/QuitPdfsDialog.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi, type FakeOverlayApi } from './fakes';

const FOLDER = 'C:\\Users\\alexios\\Lettings\\contracts\\2025';
const LOCAL: QuitPdfRow = { name: 'lease-agreement.pdf', where: { kind: 'folder', path: FOLDER } };
const REMOTE: QuitPdfRow = { name: 'tax-form-2026.pdf', where: { kind: 'host', host: 'build-box' } };

let api: FakeOverlayApi;
const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  api = fakeOverlayApi();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function open(pdfs: readonly QuitPdfRow[]): Promise<void> {
  mounted.push(mount(OverlayApp, {
    props: { api, settingsBridge: createOverlaySettingsBridge(api) },
    global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  }));
  await flushPromises();
  api.request('q1', { kind: 'quitPdfs', pdfs });
  await flushPromises();
}

const dialog = () => document.querySelector<HTMLElement>('[data-testid="quit-pdfs"]')!;
const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="quit-pdfs-${id}"]`)!;
const list = () => document.querySelector<HTMLElement>('[data-testid="quit-pdfs-list"]')!;
// the name and where it is, each on its own line
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="quit-pdfs-row"]')].map((row) => [...row.querySelectorAll(':scope > span > span')].map((line) => line.textContent!.trim()).join(' '));

describe('quit with filled PDFs', () => {
  it('warns with the count, the message and each PDF in its folder or on its host, and focuses Save Copies…', async () => {
    await open([LOCAL, REMOTE]);
    expect(dialog().getAttribute('role')).toBe('alertdialog');
    expect(dialog().dataset['severity']).toBe('warning');
    expect(dialog().querySelector('h2')!.textContent!.trim()).toBe('Save copies of 2 PDFs with filled fields?');
    expect(dialog().textContent).toContain('The originals never change. Filled fields are lost if you don\'t save copies.');
    expect(list().getAttribute('aria-label')).toBe('PDFs with filled fields');
    expect(rows()).toEqual(['lease-agreement.pdf in C:\\Users\\alexios\\Lettings\\contracts\\2025', 'tax-form-2026.pdf on build-box']);
    // the path reads left to right inside right-to-left text
    expect(list().querySelector('[dir="ltr"]')!.textContent).toBe(FOLDER);
    expect([...dialog().querySelectorAll('button')].map((shown) => shown.textContent!.trim())).toEqual(['Cancel', 'Don\'t Save', 'Save Copies…']);
    await vi.waitFor(() => expect(document.activeElement).toBe(button('save')));
  });

  it('asks about one PDF in the singular', async () => {
    await open([REMOTE]);
    expect(dialog().querySelector('h2')!.textContent!.trim()).toBe('Save a copy of 1 PDF with filled fields?');
    expect(button('save').textContent!.trim()).toBe('Save a Copy…');
  });

  it('answers each button\'s choice', async () => {
    await open([LOCAL]);
    button('save').click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q1', { kind: 'quitPdfs', choice: 'save' }));
    api.request('q2', { kind: 'quitPdfs', pdfs: [LOCAL] });
    await flushPromises();
    button('discard').click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q2', { kind: 'quitPdfs', choice: 'discard' }));
    api.request('q3', { kind: 'quitPdfs', pdfs: [LOCAL] });
    await flushPromises();
    button('cancel').click();
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q3', { kind: 'quitPdfs', choice: 'cancel' }));
  });

  it('answers Cancel on Escape', async () => {
    await open([LOCAL]);
    await vi.waitFor(() => expect(document.activeElement).toBe(button('save')));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('q1', { kind: 'quitPdfs', choice: 'cancel' }));
  });

  it('takes a Tab stop only while its list scrolls', async () => {
    await open(Array.from({ length: 12 }, (_, index) => ({ ...REMOTE, name: `form-${index}.pdf` })));
    expect(list().hasAttribute('tabindex')).toBe(false);
    Object.defineProperty(list(), 'scrollHeight', { configurable: true, value: 600 });
    Object.defineProperty(list(), 'clientHeight', { configurable: true, value: 152 });
    for (const observer of FakeResizeObserver.instances) observer.callback();
    await flushPromises();
    expect(list().getAttribute('tabindex')).toBe('0');
  });

  it('speaks Greek', async () => {
    shellI18n.global.locale.value = 'el';
    mounted.push(mount(QuitPdfsDialog, { props: { request: { kind: 'quitPdfs', pdfs: [LOCAL, REMOTE] } }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    expect(dialog().querySelector('h2')!.textContent!.trim()).toBe('Να αποθηκευτούν αντίγραφα 2 PDF με συμπληρωμένα πεδία;');
    expect(rows()).toEqual(['lease-agreement.pdf στο C:\\Users\\alexios\\Lettings\\contracts\\2025', 'tax-form-2026.pdf στο build-box']);
    expect([...dialog().querySelectorAll('button')].map((shown) => shown.textContent!.trim())).toEqual(['Ακύρωση', 'Χωρίς αποθήκευση', 'Αποθήκευση αντιγράφων…']);
  });
});
