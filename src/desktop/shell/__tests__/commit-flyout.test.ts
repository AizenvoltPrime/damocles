// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { remPx, spacedRemPx } from '@/composables/useRemPx';
import CommitFlyout, { MESSAGE_TEXT } from '../overlay/components/CommitFlyout.vue';
import { applyShellLocale, shellI18n } from '../i18n';
import type { CommitFlyoutView, OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';
import type { ScmCommitDetails } from '../../preload/scm-channels';
import { FakeResizeObserver, fakeOverlayApi, opened, type FakeOverlayApi } from './fakes';

const HASH = '4e1a9c2b'.padEnd(40, '0');
const NOW = Date.UTC(2026, 0, 10, 12);
const MESSAGE = 'Add the account chip (#123)\n\nFollow-up to !45 and damocles/forge#12.';
const COMMIT = { hash: HASH, parents: [], author: 'Alexios \u202EStefanopoulos', email: 'a@x.gr', authorDate: NOW, subject: 'Add the account chip (#123)', refs: [{ id: 'refs/heads/main', name: 'main', kind: 'branch' as const, current: true }, { id: 'refs/tags/v1', name: 'v1', kind: 'tag' as const, current: false }] };
const DETAILS: ScmCommitDetails = {
  hash: HASH, parents: [], message: MESSAGE, messageTruncated: false, author: COMMIT.author, email: COMMIT.email, authorDate: NOW,
  stat: { files: 2, insertions: 3, deletions: 1 },
  files: [{ path: 'src/a.ts', status: 'M', insertions: 3, deletions: 1 }, { path: 'assets/logo.png', oldPath: 'logo.png', status: 'R' }],
  filesTruncated: false,
};
// Shell CSS px: a 320px sidebar in a 1280 by 820 window, the row at 400, the title bar ending at 36.
const ANCHOR = { sidebar: { x: 0, y: 36, width: 320, height: 784 }, row: { x: 8, y: 400, width: 304, height: 26 }, dock: { x: 0, y: 300, width: 320, height: 520 }, top: 36, viewport: { width: 1280, height: 820 } };
const TARGET = { repoId: 'r1', hash: HASH };

// forge null: no registered server, so the view carries no forgeKind
const view = (extra: Partial<CommitFlyoutView> = {}, forge: CommitFlyoutView['forgeKind'] | null = 'gitlab'): CommitFlyoutView =>
  ({ commit: COMMIT, details: { state: 'ready', details: DETAILS }, status: null, merged: null, ...(forge === null ? {} : { forgeKind: forge }), ...extra });
const request = (extra: Partial<CommitFlyoutView> = {}, forge: CommitFlyoutView['forgeKind'] | null = 'gitlab'): Extract<OverlayRequest, { kind: 'commitFlyout' }> => ({ kind: 'commitFlyout', ...TARGET, anchor: ANCHOR, view: view(extra, forge) });

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;
const answers: OverlayAnswer[] = [];

async function mountCard(extra: Partial<CommitFlyoutView> = {}, forge: CommitFlyoutView['forgeKind'] | null = 'gitlab'): Promise<VueWrapper> {
  api = fakeOverlayApi();
  answers.length = 0;
  const wrapper = mount(CommitFlyout, { props: { api, request: request(extra, forge), onAnswer: (answer: OverlayAnswer) => answers.push(answer) }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

const byTestId = (wrapper: VueWrapper, id: string) => wrapper.get(`[data-testid="${id}"]`);

// useRemPx's probes, as density-minimums.test.ts drives them: the root font's 1rem, and Tailwind's --spacing, whose
// calc(var()) width happy-dom drops; back to density 1 after the test.
function atDensity(density: number): void {
  remPx(1);
  spacedRemPx(1);
  const report = (root: boolean, width: number): void => {
    const probe = FakeResizeObserver.instances.find((observer) => {
      const element = observer.observed[0] as HTMLElement | undefined;
      return element?.style.visibility === 'hidden' && (element.style.width === '1rem') === root;
    })!;
    (probe.callback as (entries: unknown[]) => void)([{ contentRect: { width } }]);
  };
  report(true, 16);
  report(false, 16 * density);
  onTestFinished(() => report(false, 16));
}
const press = (key: string, shiftKey = false): void => {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
};

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  await applyShellLocale('en');
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the commit details card', () => {
  it('is a non-modal dialog named by its subject, with a close button that answers close', async () => {
    const wrapper = await mountCard();
    const card = byTestId(wrapper, 'commit-flyout');
    expect(card.attributes('role')).toBe('dialog');
    expect(card.attributes('aria-modal')).toBeUndefined();
    const heading = document.getElementById(card.attributes('aria-labelledby')!)!;
    expect(heading.tagName).toBe('H2');
    expect(heading.textContent?.trim()).toBe('Add the account chip (#123)');
    // the panel's bounds are the card's rect, which would clip a shadow
    expect(card.classes().some((name) => name.startsWith('shadow'))).toBe(false);
    const close = byTestId(wrapper, 'commit-flyout-close');
    expect(close.attributes('aria-label')).toBe('Close commit details');
    await close.trigger('click');
    expect(answers).toEqual([{ kind: 'commitFlyout', reason: 'close' }]);
  });

  it('answers escape on Escape', async () => {
    await mountCard();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(answers).toEqual([{ kind: 'commitFlyout', reason: 'escape' }]);
  });

  it('tells main its rect beside the sidebar from the anchor and its measured height, once per change', async () => {
    const wrapper = await mountCard();
    expect(api.placeCommitFlyout).toHaveBeenCalledTimes(1);
    expect(api.placeCommitFlyout).toHaveBeenCalledWith(TARGET, { x: 328, y: 388, width: 480, height: 0 });
    expect(byTestId(wrapper, 'commit-flyout').attributes('data-side')).toBe('beside');
    await wrapper.setProps({ request: { ...request(), anchor: { ...ANCHOR, row: { ...ANCHOR.row, y: 500 } } } });
    await flushPromises();
    expect(api.placeCommitFlyout).toHaveBeenLastCalledWith(TARGET, { x: 328, y: 488, width: 480, height: 0 });
    // new content at the same place sends nothing
    await wrapper.setProps({ request: { ...request({ merged: { kind: 'mergeRequest', number: 45, serverName: 'gitlab.indigital.gr' } }), anchor: { ...ANCHOR, row: { ...ANCHOR.row, y: 500 } } } });
    await flushPromises();
    expect(api.placeCommitFlyout).toHaveBeenCalledTimes(2);
  });

  it('shows the author, the date, the copyable hash, the refs and the stat, escaping hidden characters', async () => {
    const wrapper = await mountCard();
    expect(byTestId(wrapper, 'commit-flyout-author').text()).toBe('Alexios \\u{202E}Stefanopoulos');
    expect(byTestId(wrapper, 'commit-flyout-author').attributes('title')).toBe('a@x.gr');
    const copy = byTestId(wrapper, 'commit-flyout-copy-id');
    expect(copy.attributes('aria-label')).toBe('Copy Commit ID 4e1a9c2b');
    expect(copy.text()).toBe('4e1a9c2b');
    await copy.trigger('click');
    expect(api.commitFlyoutCopyHash).toHaveBeenCalledWith(TARGET);
    expect(byTestId(wrapper, 'commit-flyout-refs').attributes('aria-label')).toBe('References');
    expect(byTestId(wrapper, 'commit-flyout-refs').findAll('.sr-only').map((each) => each.text())).toEqual(['current branch main', 'tag v1']);
    expect(byTestId(wrapper, 'commit-flyout-stat').text()).toBe('2 files changed, +3 insertions, -1 deletion');
  });

  it('lists the files with their status and counts; a binary file has none, and a click opens its diff', async () => {
    const wrapper = await mountCard();
    const files = wrapper.findAll('[data-testid="commit-flyout-file"]');
    expect(byTestId(wrapper, 'commit-flyout-files').attributes('aria-label')).toBe('Changed files');
    expect(files.map((file) => file.attributes('aria-label'))).toEqual([
      'src/a.ts, modified, +3 insertions, -1 deletion',
      'assets/logo.png, renamed, renamed from logo.png',
    ]);
    expect(files[0]!.get('[data-testid="commit-flyout-file-counts"]').text()).toBe('+3-1');
    expect(files[1]!.find('[data-testid="commit-flyout-file-counts"]').exists()).toBe(false);
    await files[1]!.trigger('click');
    expect(api.commitFlyoutOpenFile).toHaveBeenCalledWith(TARGET, 'assets/logo.png');
  });

  it('says when it lists only the first files, as many as it lists, and when the message is cut', async () => {
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, filesTruncated: true, messageTruncated: true } } });
    expect(byTestId(wrapper, 'commit-flyout-files-truncated').text()).toBe('Showing the first 2 files.');
    expect(byTestId(wrapper, 'commit-flyout-message-truncated').text()).toBe('The message is longer; Copy Commit Message copies all of it.');
  });

  // the inline details lived in the virtual list; a 10,000-file commit must not render 10,000 rows in the overlay
  it('renders only a window of a long file list, which is one tab stop the arrow keys move through', async () => {
    const many = Array.from({ length: 10_000 }, (_, index) => ({ path: `src/file-${index}.ts`, status: 'A' as const, insertions: 1, deletions: 0 }));
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, files: many } } });
    const files = () => wrapper.findAll('[data-testid="commit-flyout-file"]');
    expect(files().length).toBeGreaterThan(0);
    expect(files().length).toBeLessThan(100);
    expect(files().filter((file) => file.attributes('tabindex') === '0')).toHaveLength(1);
    expect(files()[0]!.attributes('tabindex')).toBe('0');
    expect(files()[0]!.element.closest('li')!.getAttribute('aria-posinset')).toBe('1');
    expect(files()[0]!.element.closest('li')!.getAttribute('aria-setsize')).toBe('10000');

    (files()[0]!.element as HTMLElement).focus();
    press('ArrowDown');
    await flushPromises();
    expect(document.activeElement?.getAttribute('data-path')).toBe('src/file-1.ts');
    expect(wrapper.find('[data-testid="commit-flyout-file"][data-path="src/file-1.ts"]').attributes('tabindex')).toBe('0');
    expect(wrapper.find('[data-testid="commit-flyout-file"][data-path="src/file-0.ts"]').attributes('tabindex')).toBe('-1');
    press('Home');
    await flushPromises();
    expect(document.activeElement?.getAttribute('data-path')).toBe('src/file-0.ts');
  });

  it('puts the file list in the tab order once, so its actions come one Tab after it', async () => {
    const wrapper = await mountCard();
    const files = wrapper.findAll('[data-testid="commit-flyout-file"]');
    expect(files.map((file) => file.attributes('tabindex'))).toEqual(['0', '-1']);
    (files[0]!.element as HTMLElement).focus();
    press('End');
    await flushPromises();
    expect(document.activeElement).toBe(files[1]!.element);
    expect(files.map((file) => file.attributes('tabindex'))).toEqual(['-1', '0']);
  });

  it('keeps one row in the tab order when the same commit lists fewer files, and moves focus from a row that went to it', async () => {
    const three = [...DETAILS.files, { path: 'src/c.ts', status: 'A' as const, insertions: 1, deletions: 0 }];
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, files: three } } });
    (wrapper.findAll('[data-testid="commit-flyout-file"]')[0]!.element as HTMLElement).focus();
    press('End');
    await flushPromises();
    expect(document.activeElement?.getAttribute('data-path')).toBe('src/c.ts');

    await wrapper.setProps({ request: request({ details: { state: 'ready', details: { ...DETAILS, files: DETAILS.files.slice(0, 1) } } }) });
    await flushPromises();
    const files = wrapper.findAll('[data-testid="commit-flyout-file"]');
    expect(files.map((file) => file.attributes('tabindex'))).toEqual(['0']);
    expect(document.activeElement).toBe(files[0]!.element);
  });

  it('lists the first refs main sent and says how many it left out', async () => {
    const wrapper = await mountCard({ refsOmitted: 3 });
    expect(byTestId(wrapper, 'commit-flyout-refs-omitted').text()).toBe('3 more references not shown');
    const all = await mountCard();
    expect(all.find('[data-testid="commit-flyout-refs-omitted"]').exists()).toBe(false);
  });

  // core and main cut a long message, which can turn #1234 into #12
  it('links no reference that runs into the end of a cut message', async () => {
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, message: 'Fix login, see #7 and #12', messageTruncated: true } } });
    expect(wrapper.findAll('[data-testid="commit-flyout-message-ref"]').map((link) => link.text())).toEqual(['#7']);
    expect(byTestId(wrapper, 'commit-flyout-message').text()).toBe('Fix login, see #7 and #12');
  });

  it('shows a tab in the message as whitespace, never as an escape', async () => {
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, message: 'Merge\n\n# Conflicts:\n#\tconflict.ts' } } });
    const message = byTestId(wrapper, 'commit-flyout-message');
    expect(message.text()).toBe('Merge\n\n# Conflicts:\n#\tconflict.ts');
    expect(message.classes()).toContain('whitespace-pre-wrap');
  });

  it('runs Open Changes, Add to Chat and Copy Commit Message for its commit', async () => {
    const wrapper = await mountCard();
    await byTestId(wrapper, 'commit-flyout-open-changes').trigger('click');
    await byTestId(wrapper, 'commit-flyout-add-to-chat').trigger('click');
    const copy = byTestId(wrapper, 'commit-flyout-copy-message');
    expect(copy.attributes('aria-label')).toBe('Copy Commit Message');
    await copy.trigger('click');
    expect(api.commitFlyoutOpenChanges).toHaveBeenCalledWith(TARGET);
    expect(api.commitFlyoutAddToChat).toHaveBeenCalledWith(TARGET);
    expect(api.commitFlyoutCopyMessage).toHaveBeenCalledWith(TARGET);
  });

  it('links #123, !45 and damocles/forge#12 on GitLab, which open by id; GitHub never links !45; no server, no links', async () => {
    const gitlab = await mountCard();
    const links = gitlab.findAll('[data-testid="commit-flyout-message-ref"]');
    expect(links.map((link) => link.text())).toEqual(['#123', '!45', 'damocles/forge#12']);
    expect(links[0]!.attributes('role')).toBe('link');
    expect(links[0]!.classes()).toEqual(expect.arrayContaining(['underline', 'decoration-dotted']));
    await links[2]!.trigger('click');
    expect(api.commitFlyoutOpenReference).toHaveBeenCalledWith(TARGET, { sigil: '#', number: 12, path: 'damocles/forge' });

    const github = await mountCard({ forgeKind: 'github' });
    expect(github.findAll('[data-testid="commit-flyout-message-ref"]').map((link) => link.text())).toEqual(['#123', 'damocles/forge#12']);
    const none = await mountCard({}, null);
    expect(none.findAll('[data-testid="commit-flyout-message-ref"]')).toHaveLength(0);
    expect(byTestId(none, 'commit-flyout-message').text()).toBe(MESSAGE);
  });

  it('renders markup in a message as text', async () => {
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, message: 'Fix <img src=x onerror=alert(1)> in #7' } } });
    expect(byTestId(wrapper, 'commit-flyout-message').find('img').exists()).toBe(false);
    expect(byTestId(wrapper, 'commit-flyout-message').text()).toBe('Fix <img src=x onerror=alert(1)> in #7');
  });

  // The split itself is grid layout (graph.spec.ts measures it); these are the floors it grows from, equal while both
  // contents are taller than the floor.
  it('gives the message and the file list the same floor of three file rows, or their whole height when shorter', async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ path: `src/f${index}.ts`, status: 'M' as const, insertions: 1, deletions: 0 }));
    const wrapper = await mountCard({ details: { state: 'ready', details: { ...DETAILS, files: many } } });
    const floor = byTestId(wrapper, 'commit-flyout-message-floor');
    const list = (): HTMLElement => byTestId(wrapper, 'commit-flyout-files').element.parentElement!;
    // the message's hidden copy, clipped at the floor, sizes the message's row from below
    expect(floor.attributes('aria-hidden')).toBe('true');
    expect(floor.text()).toBe(MESSAGE);
    expect((floor.element as HTMLElement).style.maxHeight).toBe('calc(var(--file-row) * 3)');
    expect(list().style.minHeight).toBe('calc(var(--file-row) * 3)');
    // the copy wraps as the message does: the same box and type, its references inline-blocks as their buttons are, and
    // nothing in it can take focus
    const shared = MESSAGE_TEXT.split(' ');
    expect(byTestId(wrapper, 'commit-flyout-message').classes()).toEqual(expect.arrayContaining(shared));
    expect(floor.classes().sort()).toEqual([...shared, 'invisible', 'col-start-1', 'row-start-1', 'overflow-clip'].sort());
    expect(floor.findAll('span.inline-block').map((span) => span.text())).toEqual(['#123', '!45', 'damocles/forge#12']);
    expect(floor.findAll('button, [tabindex]')).toHaveLength(0);

    await wrapper.setProps({ request: request({ details: { state: 'ready', details: { ...DETAILS, message: 'Short', files: DETAILS.files } } }) });
    await flushPromises();
    expect(byTestId(wrapper, 'commit-flyout-message-floor').text()).toBe('Short');
    expect(list().style.minHeight).toBe('calc(var(--file-row) * 2)');
  });

  it.each([
    { density: 0.85, row: 24 },
    { density: 1.15, row: 29.9 },
  ])('places the file rows at their height on the spacing scale, or at the hit floor when that is taller, at density $density', async ({ density, row }) => {
    atDensity(density);
    const wrapper = await mountCard();
    expect(Number.parseFloat((byTestId(wrapper, 'commit-flyout-files').element as HTMLElement).style.height)).toBeCloseTo(2 * row, 6);
    const rows = wrapper.findAll<HTMLElement>('[data-testid="commit-flyout-files"] > li');
    expect(rows.map((each) => Number.parseFloat(each.element.style.top))).toEqual([0, expect.closeTo(row, 6)]);
  });

  // the card's own observer misses a message row that shrinks while the card stays at its greatest height
  it('puts the message in the tab order once its own box starts to scroll, and takes it out once it fits', async () => {
    const wrapper = await mountCard();
    const message = () => byTestId(wrapper, 'commit-flyout-message');
    const observer = FakeResizeObserver.instances.find((each) => each.observed.includes(message().element))!;
    let content = 400;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset['testid'] === 'commit-flyout-message' ? content : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset['testid'] === 'commit-flyout-message' ? 256 : 0;
    });
    observer.callback();
    await flushPromises();
    expect(message().attributes('tabindex')).toBe('0');
    expect(message().attributes('role')).toBe('region');

    content = 256;
    observer.callback();
    await flushPromises();
    expect(message().attributes('tabindex')).toBeUndefined();
    expect(message().attributes('role')).toBeUndefined();
    expect(api.placeCommitFlyout).toHaveBeenCalledTimes(1);
  });

  it('puts the message in the tab order, named, only when it scrolls', async () => {
    const wrapper = await mountCard();
    expect(byTestId(wrapper, 'commit-flyout-message').attributes('tabindex')).toBeUndefined();
    expect(byTestId(wrapper, 'commit-flyout-message').attributes('aria-label')).toBeUndefined();
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset['testid'] === 'commit-flyout-message' ? 400 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset['testid'] === 'commit-flyout-message' ? 256 : 0;
    });
    await wrapper.setProps({ request: { ...request(), anchor: { ...ANCHOR, row: { ...ANCHOR.row, y: 420 } } } });
    await flushPromises();
    const message = byTestId(wrapper, 'commit-flyout-message');
    expect(message.attributes('tabindex')).toBe('0');
    expect(message.attributes('role')).toBe('region');
    expect(message.attributes('aria-label')).toBe('Commit message');
  });

  it('says the commit is loading, busy, and then that it could not be read', async () => {
    const loading = await mountCard({ details: { state: 'loading' } });
    // only what loads is busy, not the hash, author and refs beside it
    expect(byTestId(loading, 'commit-flyout-body').attributes('aria-busy')).toBeUndefined();
    expect(byTestId(loading, 'commit-flyout-note').attributes('aria-busy')).toBe('true');
    expect(byTestId(loading, 'commit-flyout-note').text()).toBe('Loading the commit');
    const failed = await mountCard({ details: { state: 'failed' } });
    expect(byTestId(failed, 'commit-flyout-note').attributes('aria-busy')).toBeUndefined();
    expect(byTestId(failed, 'commit-flyout-note').text()).toBe('Damocles could not read this commit.');
    expect(failed.find('[data-testid="commit-flyout-files"]').exists()).toBe(false);
  });

  it('shows the CI check loading, then the pipeline and the merged MR as links; opening the pipeline says where', async () => {
    const wrapper = await mountCard({ status: { status: 'loading' } });
    const ci = () => byTestId(wrapper, 'commit-flyout-ci');
    expect(ci().attributes('aria-busy')).toBe('true');
    expect(ci().text()).toBe('Checking CI and merge requests…');

    await wrapper.setProps({ request: request({ status: { status: 'ready', pipeline: { id: 99_001, number: 4312, state: 'passed', serverName: 'gitlab.indigital.gr', kind: 'gitlab' } }, merged: { kind: 'mergeRequest', number: 45, serverName: 'gitlab.indigital.gr' } }) });
    expect(ci().attributes('aria-busy')).toBeUndefined();
    expect(byTestId(wrapper, 'commit-flyout-pipeline').text()).toBe('Pipeline #4312 passed');
    expect(byTestId(wrapper, 'commit-flyout-merged').text()).toBe('Merged in !45');
    await byTestId(wrapper, 'commit-flyout-merged-link').trigger('click');
    expect(api.commitFlyoutOpenMerged).toHaveBeenCalledWith(TARGET);

    await byTestId(wrapper, 'commit-flyout-pipeline').trigger('click');
    await flushPromises();
    expect(api.commitFlyoutOpenPipeline).toHaveBeenCalledWith(TARGET);
    const said = byTestId(wrapper, 'commit-flyout-opened');
    expect(said.attributes('role')).toBe('status');
    expect(said.text()).toBe('Opened Pipeline #4312 on gitlab.indigital.gr in your browser.');

    // another commit in the same card starts without the last one's line
    await wrapper.setProps({ request: { ...request(), hash: 'f'.repeat(40) } });
    expect(byTestId(wrapper, 'commit-flyout-opened').text()).toBe('');
  });

  it('says in an alert when the pipeline could not be opened', async () => {
    const wrapper = await mountCard({ status: { status: 'ready', pipeline: { id: 0, number: 0, state: 'failed', serverName: 'github.com', kind: 'github' } }, forgeKind: 'github' });
    vi.mocked(api.commitFlyoutOpenPipeline).mockResolvedValueOnce(opened(null));
    expect(byTestId(wrapper, 'commit-flyout-pipeline').text()).toBe('Checks failed');
    await byTestId(wrapper, 'commit-flyout-pipeline').trigger('click');
    await flushPromises();
    expect(byTestId(wrapper, 'commit-flyout-open-failed').attributes('role')).toBe('alert');
    expect(byTestId(wrapper, 'commit-flyout-open-failed').text()).toBe('Damocles could not open the pipeline.');
    expect(byTestId(wrapper, 'commit-flyout-opened').text()).toBe('');
  });

  it('says why the CI status could not be read; Try again asks main again, keeps focus on the CI line and says the outcome once', async () => {
    const wrapper = await mountCard({ status: { status: 'error', message: 'gitlab.indigital.gr did not answer.' } });
    expect(byTestId(wrapper, 'commit-flyout-ci').text()).toContain('gitlab.indigital.gr did not answer.');
    const said = () => byTestId(wrapper, 'commit-flyout-opened');
    // a CI line that was never retried says nothing as it changes
    await wrapper.setProps({ request: request({ status: { status: 'error', message: 'Still down.' } }) });
    expect(said().text()).toBe('');

    (byTestId(wrapper, 'commit-flyout-ci-retry').element as HTMLElement).focus();
    await byTestId(wrapper, 'commit-flyout-ci-retry').trigger('click');
    expect(api.commitFlyoutRetryStatus).toHaveBeenCalledWith(TARGET);
    expect(document.activeElement).toBe(byTestId(wrapper, 'commit-flyout-ci').element);
    await wrapper.setProps({ request: request({ status: { status: 'loading' } }) });
    expect(document.activeElement).toBe(byTestId(wrapper, 'commit-flyout-ci').element);
    expect(said().text()).toBe('');
    await wrapper.setProps({ request: request({ status: { status: 'ready', pipeline: { id: 1, number: 4312, state: 'failed', serverName: 'gitlab.indigital.gr', kind: 'gitlab' } }, merged: { kind: 'mergeRequest', number: 45, serverName: 'gitlab.indigital.gr' } }) });
    expect(said().text()).toBe('Pipeline #4312 failed, Merged in !45');
    expect(said().classes()).toContain('sr-only');
    // the next update of the same line is not announced again
    await wrapper.setProps({ request: { ...request({ status: { status: 'ready', pipeline: { id: 1, number: 4312, state: 'passed', serverName: 'gitlab.indigital.gr', kind: 'gitlab' } } }), anchor: ANCHOR } });
    expect(said().text()).toBe('Pipeline #4312 failed, Merged in !45');
  });

  it('says there is no CI status when a retry finds none, and gives focus to the close button', async () => {
    const wrapper = await mountCard({ status: { status: 'error', message: 'gitlab.indigital.gr did not answer.' } });
    await byTestId(wrapper, 'commit-flyout-ci-retry').trigger('click');
    await wrapper.setProps({ request: request({ status: { status: 'loading' } }) });
    await wrapper.setProps({ request: request({ status: null }) });
    await flushPromises();
    expect(byTestId(wrapper, 'commit-flyout-opened').text()).toBe('No CI status for this commit.');
    expect(document.activeElement).toBe(byTestId(wrapper, 'commit-flyout-close').element);
  });

  it('shows the merged pull request alone without a pipeline, and no CI line with neither', async () => {
    const merged = await mountCard({ merged: { kind: 'pullRequest', number: 12, serverName: 'github.com' }, forgeKind: 'github' });
    expect(byTestId(merged, 'commit-flyout-ci').text()).toBe('Merged in #12');
    expect(merged.find('[data-testid="commit-flyout-pipeline"]').exists()).toBe(false);
    const none = await mountCard();
    expect(none.find('[data-testid="commit-flyout-ci"]').exists()).toBe(false);
  });

  it('focuses its close button when main hands it focus, and hands focus back past either end', async () => {
    const wrapper = await mountCard();
    api.commitFlyoutFocus();
    const close = byTestId(wrapper, 'commit-flyout-close').element;
    expect(document.activeElement).toBe(close);
    press('Tab', true);
    expect(api.leaveCommitFlyout).toHaveBeenCalledTimes(1);
    expect(api.leaveCommitFlyout).toHaveBeenCalledWith(TARGET, 'backward');

    (byTestId(wrapper, 'commit-flyout-copy-id').element as HTMLElement).focus();
    press('Tab');
    expect(api.leaveCommitFlyout).toHaveBeenCalledTimes(1);
    (byTestId(wrapper, 'commit-flyout-copy-message').element as HTMLElement).focus();
    press('Tab');
    expect(api.leaveCommitFlyout).toHaveBeenCalledTimes(2);
    expect(api.leaveCommitFlyout).toHaveBeenLastCalledWith(TARGET, 'forward');
    expect(answers).toEqual([]);
  });
});
