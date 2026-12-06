// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ArtifactExportDialog from '../overlay/components/ArtifactExportDialog.vue';
import { applyShellLocale, shellI18n } from '../i18n';
import type { OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';

const mounted: VueWrapper[] = [];
const answers: OverlayAnswer[] = [];

beforeEach(async () => {
  await applyShellLocale('en');
  answers.length = 0;
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

type ExportRequest = Extract<OverlayRequest, { kind: 'artifactExport' }>;
async function open(request: ExportRequest = { kind: 'artifactExport', title: 'Release dashboard', version: 12, stateBytes: 2048 }): Promise<VueWrapper> {
  const wrapper = mount(ArtifactExportDialog, { props: { request, onAnswer: (answer: OverlayAnswer) => answers.push(answer) }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="artifact-export"]')!;
const radio = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((each) => document.getElementById(each.getAttribute('aria-labelledby')!)?.textContent === name)!;
const stateBox = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="artifact-export-state"]')!;
const go = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="artifact-export-go"]')!;
const note = (): string => document.querySelector('[data-testid="artifact-export-state-note"]')!.textContent!.trim();

async function pick(name: string): Promise<void> {
  radio(name).click();
  await flushPromises();
}

describe('ArtifactExportDialog', () => {
  it('is the dialog "Export <title>" with the version, the four formats, the bundle chosen and saved state off', async () => {
    await open();
    expect(dialog().getAttribute('role')).toBe('dialog');
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Export Release dashboard');
    expect(dialog().textContent).toContain('v12');
    const names = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].map((each) => document.getElementById(each.getAttribute('aria-labelledby')!)!.textContent);
    expect(names).toEqual(['Damocles bundle', 'Standalone HTML', 'PDF', 'Image']);
    expect(dialog().textContent).toContain('.damocles-artifact');
    expect(radio('Damocles bundle').getAttribute('aria-checked')).toBe('true');
    expect(stateBox().getAttribute('aria-checked')).toBe('false');
    expect(stateBox().hasAttribute('disabled')).toBe(false);
    expect(note()).toBe('What the page saved (2 kB). Off unless you choose it.');
    expect(go().textContent!.trim()).toBe('Export bundle…');
    expect(document.querySelector('[data-testid="artifact-export-html-note"]')).toBeNull();
  });

  it('names its button after the format, keeps the saved state tick on HTML and clears it for PDF and the image', async () => {
    await open();
    stateBox().click();
    await flushPromises();
    expect(stateBox().getAttribute('aria-checked')).toBe('true');
    await pick('Standalone HTML');
    expect(go().textContent!.trim()).toBe('Export HTML…');
    expect(stateBox().hasAttribute('disabled')).toBe(false);
    expect(stateBox().getAttribute('aria-checked')).toBe('true');
    expect(note()).toBe('What the page saved (2 kB). Off unless you choose it.');
    expect(document.querySelector('[data-testid="artifact-export-html-note"]')!.textContent!.trim()).toBe('Outside Damocles, live data does not work, and what the page saves lasts only until it reloads.');
    await pick('PDF');
    expect(go().textContent!.trim()).toBe('Export PDF…');
    expect(stateBox().hasAttribute('disabled')).toBe(true);
    expect(stateBox().getAttribute('aria-checked')).toBe('false');
    expect(note()).toBe('PDF and image exports never carry saved state.');
    expect(document.querySelector('[data-testid="artifact-export-html-note"]')).toBeNull();
    await pick('Image');
    expect(go().textContent!.trim()).toBe('Export image…');
    expect(stateBox().hasAttribute('disabled')).toBe(true);
    await pick('Standalone HTML');
    expect(stateBox().hasAttribute('disabled')).toBe(false);
    expect(stateBox().getAttribute('aria-checked')).toBe('false');
  });

  it('answers saved state with HTML when its box is ticked there', async () => {
    await open();
    await pick('Standalone HTML');
    stateBox().click();
    await flushPromises();
    go().click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'artifactExport', format: 'html', includeState: true }]);
  });

  it('disables the box for HTML too when the page saved nothing', async () => {
    await open({ kind: 'artifactExport', title: 'Release dashboard', stateBytes: 0 });
    await pick('Standalone HTML');
    expect(stateBox().hasAttribute('disabled')).toBe(true);
    expect(note()).toBe('This page has saved nothing.');
  });

  it('answers the format and the box, and saved state never with another format', async () => {
    await open();
    stateBox().click();
    await flushPromises();
    go().click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'artifactExport', format: 'bundle', includeState: true }]);
    answers.length = 0;
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    await open();
    await pick('Image');
    go().click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'artifactExport', format: 'png', includeState: false }]);
  });

  it('answers dismissed on Cancel', async () => {
    await open();
    document.querySelector<HTMLElement>('[data-testid="artifact-export-cancel"]')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'dismissed' }]);
  });

  it('disables the box for a page that saved nothing, and words an unknown size without one', async () => {
    await open({ kind: 'artifactExport', title: 'Release dashboard', version: 12, stateBytes: 0 });
    expect(stateBox().hasAttribute('disabled')).toBe(true);
    expect(note()).toBe('This page has saved nothing.');
    // The note gives the reason, so it keeps its contrast while the control and its label dim.
    expect(document.querySelector('[data-testid="artifact-export-state-note"]')!.closest('[class*="opacity-"]')).toBeNull();
    expect(document.querySelector(`label[for="${stateBox().id}"]`)!.className).toContain('opacity-(--d-opacity-disabled)');
    expect(stateBox().className).toContain('disabled:opacity-(--d-opacity-disabled)');
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    await open({ kind: 'artifactExport', title: 'Release dashboard' });
    expect(note()).toBe('What the page saved. Off unless you choose it.');
    expect(dialog().textContent).not.toContain('v12');
  });

  it('reads in Greek', async () => {
    await applyShellLocale('el');
    await open();
    expect(go().textContent!.trim()).toBe('Εξαγωγή πακέτου…');
    expect(dialog().textContent).toContain('Συμπερίληψη αποθηκευμένης κατάστασης');
    await pick('Αυτόνομο HTML');
    expect(document.querySelector('[data-testid="artifact-export-html-note"]')!.textContent!.trim()).toBe('Εκτός Damocles, τα ζωντανά δεδομένα δεν λειτουργούν, και ό,τι αποθηκεύει η σελίδα διατηρείται μόνο μέχρι την επαναφόρτωσή της.');
    await pick('Εικόνα');
    expect(note()).toBe('Οι εξαγωγές PDF και εικόνας δεν περιέχουν ποτέ αποθηκευμένη κατάσταση.');
  });
});
