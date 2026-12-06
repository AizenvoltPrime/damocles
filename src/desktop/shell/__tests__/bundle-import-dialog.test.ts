// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import BundleImportDialog from '../overlay/components/BundleImportDialog.vue';
import { applyShellLocale, shellI18n } from '../i18n';
import type { BundleImportView, OverlayAnswer } from '../../preload/overlay-channels';
import type { ArtifactBundleSummary, DesignBundleSummary } from '../../../shared/types/bundles';

const CHAT_ID = '0193f2c1-7a4e-7c1d-9b2e-5f0a1c3d8e21';
const FOLDER = `/home/priya/.damocles/artifacts/${CHAT_ID}/ci-heatmap-5c0e7b19/`;
const EXPORTED = Date.UTC(2026, 4, 12, 12);
const FILE = '/home/priya/Downloads/ci-heatmap.damocles-artifact';
const artifact = (extra: Partial<ArtifactBundleSummary> = {}): ArtifactBundleSummary => ({
  kind: 'artifact', title: 'CI heatmap', versions: 3, size: 43_008, exportedAt: EXPORTED, appVersion: '0.42.0', includesState: false, tools: [],
  chatId: CHAT_ID, name: 'ci-heatmap-5c0e7b19', folder: FOLDER, ...extra,
});
const DESIGN_FOLDER = `/home/priya/.damocles/designs/${CHAT_ID}/checkout-redesign-i7c21e9a/`;
const design = (extra: Partial<DesignBundleSummary> = {}): DesignBundleSummary => ({
  kind: 'design', title: 'Checkout redesign', version: 4, versions: [1, 2, 3, 4].map((version) => ({ version, finishedAt: EXPORTED - (5 - version) * 1000 })),
  decisions: 11, screens: 6, size: Math.round(1.8 * 1024 * 1024), exportedAt: EXPORTED, appVersion: '0.42.0', includesReferences: true,
  chatId: CHAT_ID, name: 'checkout-redesign-i7c21e9a', folder: DESIGN_FOLDER, ...extra,
});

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

async function open(summary: BundleImportView): Promise<HTMLElement> {
  const wrapper = mount(BundleImportDialog, {
    props: { request: { kind: 'bundleImport', file: FILE, chatTitle: 'Release planning', summary }, onAnswer: (answer: OverlayAnswer) => answers.push(answer) },
    global: { plugins: [shellI18n] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return document.querySelector<HTMLElement>(`[data-testid="bundle-import-${summary.kind}"]`)!;
}

const nameOf = (element: HTMLElement): string => element.getAttribute('aria-labelledby')!.split(' ').map((id) => document.getElementById(id)!.textContent!.trim()).join(' ');
const buttonNamed = (name: string): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>('button')].find((each) => each.textContent!.trim() === name);
const testId = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
// Each "Needs approval again" row: its name line, then its detail line.
const toolRows = (): string[] => [...document.querySelectorAll('[data-testid="bundle-import-tool"]')].map((row) => [...row.children[1]!.children].map((part) => part.textContent!.replace(/\s+/g, ' ').trim()).join(' | '));

describe('BundleImportDialog', () => {
  it('summarizes an artifact bundle: title, versions, size, export date and version, saved state and where it lands', async () => {
    const dialog = await open(artifact());
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(nameOf(dialog)).toBe('Import artifact');
    expect(dialog.textContent).toContain('Adds a copy to Release planning.');
    expect(testId('bundle-import-title')!.textContent!.trim()).toBe('CI heatmap');
    const meta = testId('bundle-import-meta')!.textContent!.replace(/\s+/g, ' ').trim();
    expect(meta).toBe(`3 versions · 42 kB Exported ${new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(EXPORTED)} · Damocles 0.42.0`);
    expect(testId('bundle-import-state')!.textContent).toBe('Saved state: not included');
    const folder = testId('bundle-import-folder')!;
    expect(folder.textContent).toBe('Saved to artifacts/0193f2c1…/ci-heatmap-5c0e7b19/');
    expect(folder.getAttribute('title')).toBe(FOLDER);
    expect(testId('bundle-import-no-tools')!.textContent!.trim()).toBe('Uses no tools');
    expect(testId('bundle-import-tools')).toBeNull();
    expect(buttonNamed('Import into Release planning')).toBeDefined();
    expect(buttonNamed('Choose another file')).toBeUndefined();
  });

  it('lists each tool under "Needs approval again" in place of "Uses no tools", and says when saved state comes along', async () => {
    const tools = [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'linear_search_issues', server: 'Linear' }, { kind: 'tool', name: 'Unknown' }] as const;
    await open(artifact({ includesState: true, versions: 1, tools }));
    expect(testId('bundle-import-no-tools')).toBeNull();
    const section = testId('bundle-import-tools')!;
    expect(document.getElementById(section.getAttribute('aria-labelledby')!)!.textContent!.trim()).toBe('Needs approval again');
    expect(toolRows()).toEqual([
      'Model calls | Spend counts toward Release planning',
      'ForgeIssues | Reads the chat\'s GitHub or GitLab project, read-only',
      'MCP tool linear_search_issues | From the Linear server',
      'Unknown | A Damocles tool',
    ]);
    expect(testId('bundle-import-state')!.textContent).toBe('Saved state: included');
    expect(testId('bundle-import-meta')!.textContent).toContain('1 version ·');
  });

  it('answers import, or dismissed on Cancel', async () => {
    await open(artifact());
    buttonNamed('Import into Release planning')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'bundleImport', choice: 'import' }]);
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    await open(artifact());
    buttonNamed('Cancel')!.click();
    await flushPromises();
    expect(answers.at(-1)).toEqual({ kind: 'dismissed' });
  });

  it('leaves out an export time no Date holds, which an older core passes', async () => {
    await open(artifact({ exportedAt: 9e15 }));
    expect(testId('bundle-import-meta')!.textContent!.replace(/\s+/g, ' ').trim()).toBe('3 versions · 42 kB Exported with Damocles 0.42.0');
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    await open(design({ exportedAt: 9e15 }));
    expect(testId('bundle-import-exported')!.textContent).toBe('Exported with Damocles 0.42.0');
  });

  it('summarizes a design bundle: decisions, screens, the version history, never who exported it, and the design chat it creates', async () => {
    const dialog = await open(design());
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('data-severity')).toBe('design');
    expect(nameOf(dialog)).toBe('Import design');
    expect(dialog.textContent).toContain('Brings in the design with its decisions and version history.');
    expect(testId('bundle-import-title')!.tagName).toBe('H3');
    expect(testId('bundle-import-title')!.textContent!.trim()).toBe('Checkout redesign');
    const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(EXPORTED);
    expect(testId('bundle-import-meta')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(`4 versions · 11 decisions · 6 screens · 1.8 MBExported ${date} · Damocles 0.42.0`);
    expect(testId('bundle-import-decisions')!.textContent).toBe('11 decisions');
    expect(testId('bundle-import-exported')!.textContent).toBe(`Exported ${date} · Damocles 0.42.0`);
    expect(dialog.textContent).not.toMatch(/exported by/i);
    expect(testId('bundle-import-references')!.textContent).toBe('References and markup: included');
    expect(testId('bundle-import-history')!.textContent).toBe('Version history: v1 to v4');
    const folder = testId('bundle-import-folder')!;
    expect(folder.textContent).toBe('Saved to designs/0193f2c1…/checkout-redesign-i7c21e9a/');
    expect(folder.getAttribute('title')).toBe(DESIGN_FOLDER);
    expect(testId('bundle-import-creates')!.textContent).toBe('Creates a design chat under Release planning.');
    expect(testId('bundle-import-file')).toBeNull();
    expect(buttonNamed('Import design')).toBeDefined();
    expect(buttonNamed('Choose another file')).toBeUndefined();
  });

  it('counts one of each in the singular, and answers import', async () => {
    await open(design({ version: 1, versions: [{ version: 1, finishedAt: EXPORTED }], decisions: 1, screens: 1, includesReferences: false }));
    expect(testId('bundle-import-meta')!.textContent).toContain('1 version');
    expect(testId('bundle-import-decisions')!.textContent).toBe('1 decision');
    expect(testId('bundle-import-meta')!.textContent).toContain('1 screen ·');
    expect(testId('bundle-import-history')!.textContent).toBe('Version history: v1');
    expect(testId('bundle-import-references')!.textContent).toBe('References and markup: not included');
    buttonNamed('Import design')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'bundleImport', choice: 'import' }]);
  });

  it('says a newer Damocles made the bundle, names the file and offers Choose another file', async () => {
    const dialog = await open({ kind: 'newer', schemaVersion: 3, supported: 1 });
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(nameOf(dialog)).toBe('Warning Made by a newer Damocles');
    expect(dialog.textContent).toContain('This bundle uses bundle format 3; this Damocles reads format 1. Update Damocles, then import it again.');
    expect(testId('bundle-import-file')!.textContent!.trim()).toBe(FILE);
    expect(buttonNamed('Import into Release planning')).toBeUndefined();
    expect(document.activeElement).toBe(buttonNamed('Choose another file'));
    buttonNamed('Choose another file')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'bundleImport', choice: 'chooseAnother' }]);
  });

  it('names the newer Damocles version when the bundle carries it', async () => {
    const dialog = await open({ kind: 'newer', schemaVersion: 2, supported: 1, appVersion: '9.0.0' });
    expect(dialog.textContent).toContain('Damocles 9.0.0 made this bundle in format 2; this Damocles reads format 1.');
  });

  it('shows a bad bundle\'s cause with Choose another file', async () => {
    const dialog = await open({ kind: 'bad', cause: 'An object does not match its hash.' });
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(nameOf(dialog)).toBe('Warning This bundle can\'t be imported');
    expect(dialog.textContent).toContain('An object does not match its hash.');
    expect(testId('bundle-import-file')!.textContent!.trim()).toBe(FILE);
    buttonNamed('Choose another file')!.click();
    await flushPromises();
    expect(answers).toEqual([{ kind: 'bundleImport', choice: 'chooseAnother' }]);
  });

  it('reads in Greek', async () => {
    await applyShellLocale('el');
    const dialog = await open(artifact());
    expect(nameOf(dialog)).toBe('Εισαγωγή τεχνουργήματος');
    expect(buttonNamed('Εισαγωγή στη συνομιλία Release planning')).toBeDefined();
    expect(testId('bundle-import-no-tools')!.textContent!.trim()).toBe('Δεν χρησιμοποιεί εργαλεία');
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    await open(artifact({ tools: [{ kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'search', server: 'docs' }] }));
    expect(toolRows()).toEqual([
      'ForgeIssues | Διαβάζει το έργο της συνομιλίας στο GitHub ή στο GitLab, μόνο για ανάγνωση',
      'Εργαλείο MCP search | Από τον διακομιστή docs',
    ]);
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    const designDialog = await open(design());
    expect(nameOf(designDialog)).toBe('Εισαγωγή σχεδίασης');
    expect(testId('bundle-import-decisions')!.textContent).toBe('11 αποφάσεις');
    expect(buttonNamed('Εισαγωγή σχεδίασης')).toBeDefined();
  });
});
