// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ArtifactHistoryPopover from '../overlay/components/ArtifactHistoryPopover.vue';
import { versionAge } from '../overlay/artifact-history';
import { applyShellLocale, shellI18n } from '../i18n';
import type { ArtifactVersionRow } from '../../../shared/types/artifacts';
import type { ArtifactHistoryView, OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';
import { fakeOverlayApi, opened, type FakeOverlayApi } from './fakes';

const NOW = Date.UTC(2026, 10, 27, 12, 0);
const MINUTE = 60_000;
const TAB_ID = 'artifact-0f8fad5b-d9cb-469f-a165-70867728950e';
const request: Extract<OverlayRequest, { kind: 'artifactHistory' }> = { kind: 'artifactHistory', tabId: TAB_ID, anchor: { x: 200, y: 40, width: 48, height: 22 } };

const row = (version: number, source: ArtifactVersionRow['source'], minutesAgo: number, extra: Partial<ArtifactVersionRow> = {}): ArtifactVersionRow => ({
  version, createdAt: NOW - minutesAgo * MINUTE, source, chatId: 'chat-1', chatTitle: 'Release planning', ...extra,
});
// The design's twelve versions, newest first.
const ROWS: readonly ArtifactVersionRow[] = [
  row(12, 'agent', 3), row(11, 'user', 20), row(10, 'restore', 60, { restoredFrom: 7 }), row(9, 'agent', 120, { chatTitle: 'Flaky test triage' }),
  ...[8, 7, 6, 5, 4, 3, 2, 1].map((version) => row(version, version % 4 === 3 ? 'user' : 'agent', 3 * 24 * 60 + (8 - version) * 60)),
];
const history = (rows: readonly ArtifactVersionRow[] = ROWS, extra: Partial<ArtifactHistoryView> = {}): ArtifactHistoryView => ({ count: rows.length, oldest: rows.at(-1)?.version ?? 0, bytes: 1_887_437, rows, ...extra });

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;
const answers: OverlayAnswer[] = [];

async function mountPopover(first: ArtifactHistoryView | undefined = history()): Promise<VueWrapper> {
  api = fakeOverlayApi();
  vi.mocked(api.artifactHistory).mockResolvedValue(opened(first));
  answers.length = 0;
  const wrapper = mount(ArtifactHistoryPopover, { props: { api, request, onAnswer: (answer: OverlayAnswer) => answers.push(answer) }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

const button = (name: string): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>('button')].find((each) => each.getAttribute('aria-label') === name || each.textContent?.trim() === name);
const rowOf = (wrapper: VueWrapper, version: number) => wrapper.get(`[data-testid="artifact-history-row"][data-version="${version}"]`);
const press = (key: string): void => {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  await applyShellLocale('en');
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the version history popover', () => {
  it('is the dialog "Version history" with the count, the rows newest first, the current one marked, and the disk size', async () => {
    const wrapper = await mountPopover();
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.attributes('aria-label')).toBe('Version history');
    expect(document.activeElement).toBe(dialog.element);
    expect(wrapper.get('h2').text()).toBe('History');
    expect(wrapper.get('[data-testid="artifact-history-count"]').text()).toBe('12 versions');
    expect(api.artifactHistory).toHaveBeenCalledWith(TAB_ID);
    const rows = wrapper.findAll('[data-testid="artifact-history-row"]');
    expect(rows.map((each) => each.attributes('data-version'))).toEqual(['12', '11', '10', '9', '8', '7', '6', '5', '4', '3', '2', '1']);
    expect(rows[0]!.text()).toBe('v12Agent turn in “Release planning”current');
    expect(rows[0]!.attributes('data-current')).toBe('true');
    expect(rows[0]!.findAll('button')).toHaveLength(0);
    expect(rows[1]!.text()).toContain('Your edit');
    expect(rows[1]!.find('time').text()).toBe('20 min');
    expect(rows[2]!.text()).toContain('Restored v7');
    expect(rows[3]!.text()).toContain('Agent turn in “Flaky test triage”');
    expect(button('Restore v9')?.textContent?.trim()).toBe('Restore');
    expect(button('Restore v12')).toBeUndefined();
    expect(button('Delete versions older than v9')?.getAttribute('title')).toBe('Delete versions older than v9');
    expect(button('Delete versions older than v2')).toBeDefined();
    expect(button('Delete versions older than v1')).toBeUndefined();
    expect(wrapper.get('[data-testid="artifact-history-size"]').text()).toBe('History uses 1.8 MB on this computer');
  });

  // happy-dom does no hit testing: a fading age is its own stacking context and would cover the trash button it shares a cell with
  it('keeps the age a row hides on hover or focus from covering the row\'s buttons', async () => {
    const wrapper = await mountPopover();
    const row9 = rowOf(wrapper, 9);
    expect(row9.get('time').classes()).toContain('pointer-events-none');
    expect(row9.get('[data-testid="artifact-history-actions"]').classes()).toContain('relative');
  });

  it('names the remote host the history lives on', async () => {
    const wrapper = await mountPopover(history(ROWS, { bytes: 768_000, host: 'devbox' }));
    expect(wrapper.get('[data-testid="artifact-history-size"]').text()).toBe('History uses 750 kB on devbox');
  });

  it('shows one skeleton row while the history loads', async () => {
    api = fakeOverlayApi();
    vi.mocked(api.artifactHistory).mockReturnValue(new Promise(() => undefined));
    const wrapper = mount(ArtifactHistoryPopover, { props: { api, request }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    const loading = wrapper.get('[data-testid="artifact-history-loading"]');
    expect(loading.attributes('aria-busy')).toBe('true');
    expect(loading.attributes('aria-label')).toBe('Loading versions');
    expect(wrapper.find('[data-testid="artifact-history-row"]').exists()).toBe(false);
  });

  it('restores a version and shows the rows the restore recorded arriving on top', async () => {
    const wrapper = await mountPopover();
    const restored = [row(14, 'restore', 0, { restoredFrom: 9 }), row(13, 'unrecorded', 0), ...ROWS];
    vi.mocked(api.artifactRestore).mockResolvedValue(opened({ version: 14, unrecorded: 13 }));
    vi.mocked(api.artifactHistory).mockResolvedValue(opened(history(restored)));
    button('Restore v9')!.click();
    await flushPromises();
    expect(api.artifactRestore).toHaveBeenCalledWith(TAB_ID, 9);
    expect(wrapper.get('[data-testid="artifact-history-count"]').text()).toBe('14 versions');
    const top = rowOf(wrapper, 14);
    expect(top.text()).toContain('Restored v9');
    expect(top.attributes('data-current')).toBe('true');
    expect(top.classes()).toContain('d-row-arrive');
    expect(rowOf(wrapper, 13).text()).toContain('Changes before restore');
    expect(rowOf(wrapper, 13).classes()).toContain('d-row-arrive');
    expect(rowOf(wrapper, 12).classes()).not.toContain('d-row-arrive');
    expect(rowOf(wrapper, 12).attributes('data-current')).toBeUndefined();
  });

  it('says so when the version is gone, and when main could not restore it', async () => {
    const wrapper = await mountPopover();
    button('Restore v9')!.click();
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-history-alert"]').text()).toBe('v9 is no longer in the history.');
    vi.mocked(api.artifactRestore).mockRejectedValue(new Error('core gone'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    button('Restore v8')!.click();
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-history-alert"]').text()).toBe('Damocles could not restore v8.');
  });

  it('asks before deleting older versions, marks them, and returns focus to the row after Cancel', async () => {
    const wrapper = await mountPopover();
    const trash = button('Delete versions older than v9')!;
    trash.focus();
    trash.click();
    await flushPromises();
    const confirm = wrapper.get('[role="alertdialog"]');
    const label = document.getElementById(confirm.attributes('aria-labelledby')!);
    expect(label?.textContent?.trim()).toBe('Delete 8 versions older than v9? This cannot be undone.');
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
    expect(rowOf(wrapper, 8).attributes('data-doomed')).toBe('true');
    expect(rowOf(wrapper, 9).attributes('data-doomed')).toBeUndefined();
    button('Cancel')!.click();
    await flushPromises();
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Delete versions older than v9');
    expect(api.artifactPrune).not.toHaveBeenCalled();
  });

  it('deletes the versions older than the row once confirmed, then shows the smaller history', async () => {
    const wrapper = await mountPopover();
    vi.mocked(api.artifactPrune).mockResolvedValue(opened({ deleted: 8, bytes: 768_000 }));
    vi.mocked(api.artifactHistory).mockResolvedValue(opened(history(ROWS.slice(0, 4), { bytes: 768_000 })));
    button('Delete versions older than v9')!.click();
    await flushPromises();
    button('Delete versions')!.click();
    await flushPromises();
    expect(api.artifactPrune).toHaveBeenCalledWith(TAB_ID, 9);
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="artifact-history-row"]')).toHaveLength(4);
    expect(wrapper.get('[data-testid="artifact-history-count"]').text()).toBe('4 versions');
    expect(wrapper.get('[data-testid="artifact-history-size"]').text()).toBe('History uses 750 kB on this computer');
    expect(button('Delete versions older than v9')).toBeUndefined();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Restore v9');
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-history-status"]').text()).toBe('Deleted 8 older versions.');
  });

  const confirmText = (): string | undefined => document.querySelector('[data-testid="artifact-history-confirm"] p')?.textContent?.trim();

  it('keeps the confirmation\'s count and marks through a reload, and asks nothing while a restore runs', async () => {
    const wrapper = await mountPopover();
    button('Delete versions older than v9')!.click();
    await flushPromises();
    expect(confirmText()).toBe('Delete 8 versions older than v9? This cannot be undone.');
    vi.mocked(api.artifactRestore).mockResolvedValue(opened({ version: 14, unrecorded: 13 }));
    // every reload brings new row objects, as each IPC answer does
    vi.mocked(api.artifactHistory).mockResolvedValue(opened(history([row(14, 'restore', 0, { restoredFrom: 5 }), row(13, 'unrecorded', 0), ...structuredClone(ROWS)])));
    button('Restore v5')!.click();
    await flushPromises();
    expect(confirmText()).toBe('Delete 8 versions older than v9? This cannot be undone.');
    expect(rowOf(wrapper, 8).attributes('data-doomed')).toBe('true');
    expect(rowOf(wrapper, 9).attributes('data-doomed')).toBeUndefined();

    button('Cancel')!.click();
    vi.mocked(api.artifactRestore).mockReturnValue(new Promise(() => undefined));
    button('Restore v5')!.click();
    await flushPromises();
    button('Delete versions older than v9')!.click();
    await flushPromises();
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false);
  });

  it('counts the versions a delete removes from the oldest number kept, past a version whose record does not read', async () => {
    await mountPopover(history(ROWS.filter((each) => each.version !== 10), { count: 12, oldest: 1 }));
    button('Delete versions older than v9')!.click();
    await flushPromises();
    expect(confirmText()).toBe('Delete 8 versions older than v9? This cannot be undone.');
  });

  it('says the history could not be read when a reload after a restore fails, beside the rows it still shows', async () => {
    const wrapper = await mountPopover();
    vi.mocked(api.artifactRestore).mockResolvedValue(opened({ version: 13 }));
    vi.mocked(api.artifactHistory).mockRejectedValue(new Error('core gone'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    button('Restore v9')!.click();
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-history-alert"]').text()).toBe('Damocles could not read the history.');
    expect(wrapper.findAll('[data-testid="artifact-history-row"]')).toHaveLength(12);
  });

  it('shows a version whose time no Date holds without its age', async () => {
    const wrapper = await mountPopover(history([row(2, 'agent', 1), row(1, 'user', 0, { createdAt: 9e15 })]));
    expect(rowOf(wrapper, 1).find('time').exists()).toBe(false);
    expect(rowOf(wrapper, 1).text()).toContain('Your edit');
  });

  it('cancels an open confirmation on Escape first, then closes', async () => {
    await mountPopover();
    button('Delete versions older than v9')!.click();
    await flushPromises();
    press('Escape');
    await flushPromises();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(answers).toEqual([]);
    press('Escape');
    expect(answers).toEqual([{ kind: 'dismissed' }]);
  });

  it('says why when main could not read the history, and reads again on Try again', async () => {
    api = fakeOverlayApi();
    vi.mocked(api.artifactHistory).mockRejectedValueOnce(new Error('core gone')).mockResolvedValue(opened(history()));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const wrapper = mount(ArtifactHistoryPopover, { props: { api, request }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    expect(wrapper.get('[data-testid="artifact-history-error"]').text()).toContain('Damocles could not read the history.');
    await wrapper.get('[data-testid="artifact-history-retry"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-testid="artifact-history-row"]')).toHaveLength(12);
  });

  it('speaks Greek', async () => {
    await applyShellLocale('el');
    const wrapper = await mountPopover();
    expect(wrapper.get('[role="dialog"]').attributes('aria-label')).toBe('Ιστορικό εκδόσεων');
    expect(wrapper.get('[data-testid="artifact-history-count"]').text()).toBe('12 εκδόσεις');
    expect(button('Επαναφορά της v9')).toBeDefined();
  });
});

describe('versionAge', () => {
  it('reads now, minutes, hours, the weekday within a week, then the date', () => {
    expect(versionAge(NOW - 20_000, NOW, 'en')).toBe('now');
    expect(versionAge(NOW - 3 * MINUTE, NOW, 'en')).toBe('3 min');
    expect(versionAge(NOW - 125 * MINUTE, NOW, 'en')).toBe('2 hr');
    expect(versionAge(Date.UTC(2026, 10, 23, 12), NOW, 'en')).toBe('Mon');
    expect(versionAge(Date.UTC(2026, 9, 3, 12), NOW, 'en')).toBe('Oct 3');
    expect(versionAge(Date.UTC(2025, 9, 3, 12), NOW, 'en')).toBe('Oct 3, 2025');
  });
});
