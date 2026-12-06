// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import DesignExportDialog from '../overlay/components/DesignExportDialog.vue';
import { applyShellLocale, shellI18n } from '../i18n';
import type { OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';

const MIB = 1024 * 1024;
const OLD = 'Finished before Damocles kept version files';
type ExportRequest = Extract<OverlayRequest, { kind: 'designExport' }>;
const REQUEST: ExportRequest = {
  kind: 'designExport',
  title: 'Dashboard redesign',
  versions: [
    { version: 1, finishedAt: 1, unavailable: OLD },
    { version: 2, finishedAt: 2, size: 400 * 1024, decisions: 6, screens: 4, referencesSize: Math.round(3.475 * MIB), references: 5, feedback: 12 },
    { version: 3, finishedAt: 3, size: 600 * 1024, decisions: 9, screens: 6, referencesSize: 0, references: 0, feedback: 0 },
    { version: 4, finishedAt: 4, size: 640 * 1024, decisions: 11, screens: 6, referencesSize: Math.round(3.475 * MIB), references: 5, feedback: 12 },
  ],
};
const NO_REFERENCES = 'This version has no reference images or markup feedback.';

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

async function open(request: ExportRequest = REQUEST): Promise<void> {
  const wrapper = mount(DesignExportDialog, { props: { request, onAnswer: (answer: OverlayAnswer) => answers.push(answer) }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  await flushPromises();
}

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="design-export"]')!;
const select = (): HTMLSelectElement => document.querySelector<HTMLSelectElement>('[data-testid="design-export-version"]')!;
const box = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="design-export-references"]')!;
const text = (id: string): string => document.querySelector(`[data-testid="${id}"]`)!.textContent!.replace(/\s+/g, ' ').trim();
const labelOf = (control: HTMLElement): string => document.querySelector(`label[for="${control.id}"]`)!.textContent!.trim();

async function choose(version: string): Promise<void> {
  select().value = version;
  select().dispatchEvent(new Event('change'));
  await flushPromises();
}

describe('DesignExportDialog', () => {
  it('is the dialog "Export <title>" with the latest version chosen and references off', async () => {
    await open();
    expect(dialog().getAttribute('role')).toBe('dialog');
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Export Dashboard redesign');
    expect(dialog().textContent).toContain('.damocles-design');
    expect(labelOf(select())).toBe('Version');
    expect(select().value).toBe('4');
    expect([...select().options].map((option) => [option.value, option.textContent!.trim(), option.disabled])).toEqual([
      ['4', 'v4 (latest)', false],
      ['3', 'v3', false],
      ['2', 'v2', false],
      ['1', `v1 · ${OLD}`, true],
    ]);
    expect(text('design-export-carries')).toBe('Carries its 11 decisions, 6 screens and the history v1 to v4.');
    expect(labelOf(box())).toBe('Include reference images and markup feedback');
    expect(box().getAttribute('role')).toBe('checkbox');
    expect(box().getAttribute('aria-checked')).toBe('false');
    expect(dialog().textContent).toContain('Adds 5 reference images and 12 markup notes, so the importer sees what you showed the agent.');
    expect(text('design-export-size')).toBe('Bundle about 640 kB');
    expect(document.querySelector('[data-testid="design-export-go"]')!.textContent!.trim()).toBe('Export…');
  });

  it('defaults to the latest version that can be exported, never a disabled one', async () => {
    await open({ ...REQUEST, versions: [REQUEST.versions[1]!, { version: 3, finishedAt: 3, unavailable: OLD }] });
    expect(select().value).toBe('2');
    expect(select().options[0]!.textContent!.trim()).toBe(`v3 · ${OLD}`);
    expect(select().options[0]!.disabled).toBe(true);
  });

  it('sizes the bundle from the chosen version, plus references while the box is checked', async () => {
    await open();
    box().click();
    await flushPromises();
    expect(text('design-export-size')).toBe('Bundle about 4.1 MB');
    await choose('2');
    expect(text('design-export-size')).toBe('Bundle about 3.9 MB');
    expect(text('design-export-carries')).toBe('Carries its 6 decisions, 4 screens and the history v1 to v2.');
    box().click();
    await flushPromises();
    expect(text('design-export-size')).toBe('Bundle about 400 kB');
  });

  it('answers the chosen version and the box, or dismissed on Cancel', async () => {
    await open();
    await choose('2');
    box().click();
    await flushPromises();
    document.querySelector<HTMLElement>('[data-testid="design-export-go"]')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'designExport', version: 2, includeReferences: true }]);
    document.querySelector<HTMLElement>('[data-testid="design-export-cancel"]')!.click();
    await flushPromises();
    expect(answers.at(-1)).toEqual({ kind: 'dismissed' });
  });

  it('offers the references of the chosen version only, and none for a version without them', async () => {
    await open();
    box().click();
    await flushPromises();
    await choose('3');
    expect(box().hasAttribute('disabled')).toBe(true);
    expect(box().getAttribute('aria-checked')).toBe('false');
    expect(dialog().textContent).toContain(NO_REFERENCES);
    expect(text('design-export-size')).toBe('Bundle about 600 kB');
    document.querySelector<HTMLElement>('[data-testid="design-export-go"]')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'designExport', version: 3, includeReferences: false }]);
  });

  it('disables the box for a design with no references or markup feedback', async () => {
    const none = { referencesSize: 0, references: 0, feedback: 0 };
    await open({ ...REQUEST, versions: REQUEST.versions.map((choice) => ('unavailable' in choice ? choice : { ...choice, ...none })) });
    expect(box().hasAttribute('disabled')).toBe(true);
    expect(dialog().textContent).toContain(NO_REFERENCES);
    // The note gives the reason, so it keeps its contrast while the control and its label dim.
    const note = document.getElementById(box().getAttribute('aria-describedby')!)!;
    expect(note.closest('[class*="opacity-"]')).toBeNull();
    expect(document.querySelector(`label[for="${box().id}"]`)!.className).toContain('opacity-(--d-opacity-disabled)');
    document.querySelector<HTMLElement>('[data-testid="design-export-go"]')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'designExport', version: 4, includeReferences: false }]);
  });

  it('reads in Greek', async () => {
    await applyShellLocale('el');
    await open();
    expect(labelOf(select())).toBe('Έκδοση');
    expect(text('design-export-size')).toContain('Πακέτο περίπου');
    expect(text('design-export-carries')).toBe('Περιέχει 11 αποφάσεις, 6 οθόνες και το ιστορικό v1 έως v4.');
  });
});
