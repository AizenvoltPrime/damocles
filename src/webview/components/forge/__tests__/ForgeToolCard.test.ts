// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ToolCall } from '@shared/types/session';
import type { DamoclesBridge } from '@shared/damocles-bridge';
import type { ForgeCardTarget, ForgeChangeRow, ForgeJobRow, ForgePageOpen, ForgePageTarget, ForgePipelineRow, ForgeToolDetails } from '@shared/forge/tool-details';
import { applyLocale, i18n } from '@/i18n';
import { useUIStore } from '@/stores/useUIStore';
import ToolCallRouter from '../../ToolCallRouter.vue';
import ForgeToolCard from '../ForgeToolCard.vue';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

const GITLAB: ForgeCardTarget = { serverId: 'gitlab.com', kind: 'gitlab', repoPath: 'group/proj' };
const GITHUB: ForgeCardTarget = { serverId: 'github.com', kind: 'github', repoPath: 'owner/repo' };
const CHANGE: ForgeChangeRow = { number: 45, title: 'Refresh tokens one at a time', state: 'open', draft: false, author: 'alexios-s', sourceBranch: 'fix/token-refresh', targetBranch: 'main' };

function call(name: string, metadata: Record<string, unknown> | undefined, over: Partial<ToolCall> = {}): ToolCall {
  return { id: `call-${name}`, name, input: {}, status: 'completed', result: 'framed text', ...(metadata ? { metadata } : {}), ...over };
}
const running = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `call-${name}`, name, input, status: 'running' });

let posted: unknown[] = [];
const mounted: VueWrapper[] = [];
function route(toolCall: ToolCall): VueWrapper {
  const wrapper = mount(ToolCallRouter, {
    props: { toolCall, toolUseId: toolCall.id, toolName: toolCall.name, message: { id: 'a1', role: 'assistant', content: '', timestamp: 1 } },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

function installBridge(openForgePage: (target: ForgePageTarget) => Promise<ForgePageOpen>): ReturnType<typeof vi.fn> {
  const spy = vi.fn(openForgePage);
  window.damoclesBridge = { openForgePage: spy, getOffline: () => undefined } as unknown as DamoclesBridge;
  return spy;
}

const card = (wrapper: VueWrapper) => wrapper.get('[data-testid="forge-tool-card"]');
const rows = (wrapper: VueWrapper) => wrapper.findAll('ul[data-testid="forge-tool-rows"] > li > button');
const arg = (wrapper: VueWrapper) => wrapper.get('[data-part="summary"]').text();

beforeEach(() => {
  posted = [];
  setActivePinia(createPinia());
  void applyLocale('en');
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message));
  // the desktop chat page, whose bridge opens a row's page
  installBridge(async () => 'opened');
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  delete window.damoclesBridge;
  vi.restoreAllMocks();
});

describe('the forge tool card', () => {
  it('shows a merge request with its number, title, state, author and branches', () => {
    const wrapper = route(call('ForgeMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: CHANGE }));
    expect(arg(wrapper)).toBe('!45 · group/proj on gitlab.com');
    const [row] = rows(wrapper);
    expect(rows(wrapper)).toHaveLength(1);
    expect(row!.attributes('aria-label')).toBe('Open merge request !45 on gitlab.com');
    expect(row!.text()).toContain('!45');
    expect(row!.text()).toContain('Refresh tokens one at a time');
    expect(row!.get('[data-state]').text()).toBe('Open');
    expect(row!.text()).toContain('by alexios-s');
    expect(document.getElementById(row!.attributes('aria-describedby')!)?.textContent).toContain('Refresh tokens one at a time');
    expect(card(wrapper).get('[data-testid="forge-tool-branches"]').text()).toBe('fix/token-refresh into main');
  });

  it('lists pull requests with GitHub numbers, their states and a draft marker', () => {
    const changes: ForgeChangeRow[] = [
      { ...CHANGE, number: 44, title: 'Persist the rotated token first', state: 'merged' },
      { ...CHANGE, number: 46, title: 'Try a lock file', state: 'closed', draft: true },
    ];
    const wrapper = route(call('ForgeMergeRequests', { v: 1, target: GITHUB, tool: 'ForgeMergeRequests', state: 'all', changes }));
    expect(arg(wrapper)).toBe('all · owner/repo on github.com');
    expect(rows(wrapper).map((row) => row.attributes('aria-label'))).toEqual(['Open pull request #44 on github.com', 'Open pull request #46 on github.com']);
    expect(rows(wrapper).map((row) => row.get('[data-state]').text())).toEqual(['Merged', 'Closed']);
    expect(rows(wrapper)[0]!.text()).not.toContain('Draft');
    expect(rows(wrapper)[1]!.text()).toContain('Draft');
  });

  it('shows an issue with its labels', () => {
    const wrapper = route(call('ForgeIssue', { v: 1, target: GITLAB, tool: 'ForgeIssue', issue: { number: 12, title: 'Token refresh races on two windows', state: 'closed', author: 'work-alexios', labels: ['bug', 'auth'] } }));
    expect(arg(wrapper)).toBe('#12 · group/proj on gitlab.com');
    expect(rows(wrapper).map((row) => row.attributes('aria-label'))).toEqual(['Open issue #12 on gitlab.com']);
    expect(rows(wrapper)[0]!.get('[data-state]').text()).toBe('Closed');
    expect(wrapper.findAll('[data-testid="forge-tool-labels"] li').map((label) => label.text())).toEqual(['bug', 'auth']);
  });

  it('shows a number or label a server repeats once per time it is listed', async () => {
    const warn = vi.spyOn(console, 'warn');
    const issue = { number: 12, title: 'Token refresh races', state: 'open', author: 'a', labels: ['bug', 'bug'] };
    const list = (issues: unknown[]) => call('ForgeIssues', { v: 1, target: GITLAB, tool: 'ForgeIssues', state: 'all', issues });
    const wrapper = route(list([{ ...issue, number: 13 }]));
    await wrapper.setProps({ toolCall: list([issue, { ...issue, title: 'Again' }]) });
    expect(rows(wrapper).map((row) => row.get('[data-testid="forge-tool-row-title"]').text())).toEqual(['Token refresh races', 'Again']);
    const one = route(call('ForgeIssue', { v: 1, target: GITLAB, tool: 'ForgeIssue', issue: { ...issue, labels: ['auth'] } }));
    await one.setProps({ toolCall: call('ForgeIssue', { v: 1, target: GITLAB, tool: 'ForgeIssue', issue }) });
    expect(one.findAll('[data-testid="forge-tool-labels"] li').map((label) => label.text())).toEqual(['bug', 'bug']);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('Duplicate keys');
  });

  it('says a list is empty', () => {
    const wrapper = route(call('ForgeIssues', { v: 1, target: GITLAB, tool: 'ForgeIssues', state: 'open', issues: [] }));
    expect(arg(wrapper)).toBe('open · group/proj on gitlab.com');
    expect(rows(wrapper)).toHaveLength(0);
    expect(wrapper.get('[data-testid="forge-tool-empty"]').text()).toBe('No issues.');
  });

  it('shows the comment core posted, not the call input, under the item it opens', () => {
    const body = 'Pushed the fix.\n<b>not bold</b> Token [redacted]';
    const input = { number: 45, body: 'Pushed the fix.\n<b>not bold</b> Token glpat-stubAlexiosSApi000000008' };
    const wrapper = route(call('ForgeComment', { v: 1, target: GITLAB, tool: 'ForgeComment', on: 'mergeRequest', number: 45, body }, { input }));
    expect(arg(wrapper)).toBe('!45 · group/proj on gitlab.com');
    expect(rows(wrapper).map((row) => row.attributes('aria-label'))).toEqual(['Open merge request !45 on gitlab.com']);
    const shown = wrapper.get('[data-testid="forge-tool-posted"]');
    expect(shown.text()).toContain('Posted comment');
    expect(shown.get('p:last-child').element.textContent).toBe(body);
    expect(shown.find('b').exists()).toBe(false);
    // a call recorded before its details carried the posted text shows none
    const older = route(call('ForgeComment', { v: 1, target: GITLAB, tool: 'ForgeComment', on: 'issue', number: 12 }, { input }));
    expect(older.find('[data-testid="forge-tool-posted"]').exists()).toBe(false);
  });

  it('shows a hidden or bidi character in the posted text as its escape', () => {
    const details: ForgeToolDetails = { v: 1, target: GITLAB, tool: 'ForgeComment', on: 'issue', number: 12, body: 'Fix \u202Egnp.exe\tnow\u200B' };
    const wrapper = mount(ForgeToolCard, { props: { toolCall: call('ForgeComment', undefined), details }, global: { plugins: [i18n] }, attachTo: document.body });
    mounted.push(wrapper);
    expect(wrapper.get('[data-testid="forge-tool-posted"] p:last-child').element.textContent).toBe('Fix \\u{202E}gnp.exe\tnow\\u{200B}');
  });

  it('shows the merge request it opened with the description it posted', () => {
    const change: ForgeChangeRow = { ...CHANGE, number: 47, title: 'Draft: Refresh once', draft: true };
    const wrapper = route(call('ForgeOpenMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeOpenMergeRequest', change, body: 'Runs once per account.' }, { input: { title: 'Refresh once', body: 'Runs once per account.', draft: true } }));
    expect(arg(wrapper)).toBe('!47 · group/proj on gitlab.com');
    expect(rows(wrapper)[0]!.text()).toContain('Draft: Refresh once');
    expect(rows(wrapper)[0]!.text()).toContain('Draft');
    expect(wrapper.get('[data-testid="forge-tool-posted"]').text()).toContain('Runs once per account.');
  });

  it('opens a row through the bridge with the page target only, and does not expand the card', async () => {
    const open = installBridge(async () => 'opened');
    const wrapper = route(call('ForgeMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: CHANGE }));
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]).toEqual([{ serverId: 'gitlab.com', repoPath: 'group/proj', page: 'mergeRequest', id: 45 }]);
    expect(posted).toEqual([]);
    expect(useUIStore().expandedToolId).toBeNull();
    expect(wrapper.find('[data-testid="forge-tool-unknown-server"]').exists()).toBe(false);
  });

  it('shows rows as plain text that opens nothing without the desktop bridge', async () => {
    delete window.damoclesBridge;
    const wrapper = route(call('ForgeIssues', { v: 1, target: GITHUB, tool: 'ForgeIssues', state: 'closed', issues: [{ number: 7, title: 'Crash', state: 'closed', author: 'a' }] }));
    expect(rows(wrapper)).toHaveLength(0);
    const row = wrapper.get('ul[data-testid="forge-tool-rows"] > li > [data-testid="forge-tool-row"]');
    expect(row.element.tagName).toBe('DIV');
    expect(row.attributes('aria-label')).toBeUndefined();
    expect(row.text()).toContain('Crash');
    await row.trigger('click');
    expect(posted).toEqual([]);
  });

  it('names the server it could not open on until a later open succeeds', async () => {
    let answer: ForgePageOpen = 'unknownServer';
    installBridge(async () => answer);
    const wrapper = route(call('ForgeComment', { v: 1, target: GITLAB, tool: 'ForgeComment', on: 'issue', number: 12 }));
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    const notice = wrapper.get('[role="status"] [data-testid="forge-tool-unknown-server"]');
    expect(notice.text()).toBe('This computer has no account on gitlab.com, so nothing opened.');
    expect(posted).toEqual([]);
    answer = 'opened';
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="forge-tool-unknown-server"]').exists()).toBe(false);
  });

  it('says the page did not open when main refuses or fails the open, until a later open succeeds', async () => {
    let refuse = true;
    installBridge(async () => {
      if (refuse) throw new Error('refused');
      return 'opened';
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const wrapper = route(call('ForgeMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: CHANGE }));
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(warn).toHaveBeenCalled();
    expect(wrapper.get('[role="status"] [data-testid="forge-tool-open-failed"]').text()).toBe('Could not open the page on gitlab.com.');
    expect(wrapper.find('[data-testid="forge-tool-unknown-server"]').exists()).toBe(false);
    refuse = false;
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="forge-tool-open-failed"]').exists()).toBe(false);
  });

  it('opens the full result in the tool overlay from its header', async () => {
    const wrapper = route(call('ForgeMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: CHANGE }));
    await card(wrapper).get('[role="button"][aria-haspopup="dialog"]').trigger('keydown', { key: 'Enter' });
    expect(useUIStore().expandedToolId).toBe('call-ForgeMergeRequest');
  });

  it('shows a hostile title as text', () => {
    const title = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const wrapper = route(call('ForgeMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: { ...CHANGE, title } }));
    expect(wrapper.get('[data-testid="forge-tool-row-title"]').element.textContent).toBe(title);
    expect(wrapper.find('[data-testid="forge-tool-card"] script').exists()).toBe(false);
    expect(wrapper.find('[data-testid="forge-tool-card"] img').exists()).toBe(false);
  });

  it('gives details holding a bidi control no card', () => {
    const wrapper = route(call('ForgeMergeRequest', { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: { ...CHANGE, title: 'Fix \u202Egnp.exe' } }, { input: { number: 45 } }));
    expect(wrapper.find('[data-testid="forge-tool-card"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-card"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('gnp.exe');
    const comment = route(call('ForgeComment', { v: 1, target: GITLAB, tool: 'ForgeComment', on: 'issue', number: 12, body: 'Fix \u202Egnp.exe' }, { input: { on: 'issue', number: 12 } }));
    expect(comment.find('[data-testid="forge-tool-card"]').exists()).toBe(false);
  });
});

const PIPELINES: ForgePipelineRow[] = [
  { id: 99_001, number: 4312, state: 'failed', ref: 'feature/forge-accounts', sha: '4e1a9c2', durationSeconds: 252 },
  { id: 99_000, state: 'running', ref: 'main' },
];
const UNIT: ForgeJobRow = { id: 9102, name: 'unit', stage: 'test', state: 'running', durationSeconds: 150 };
const JOBS: ForgeJobRow[] = [UNIT, { id: 9103, name: 'e2e', stage: 'test', state: 'passed', durationSeconds: 38 }];
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';
const LOG = {
  v: 1, target: GITLAB, tool: 'ForgeJobLog', job: { ...UNIT, state: 'failed', pipelineId: 99_001 }, shown: 200, total: 4812,
  sections: ['prepare_executor', 'step_script'],
  rows: [
    { spans: [{ text: '$ npm ci', fg: { palette: 2 }, bold: true }] },
    { spans: [{ text: 'boom', fg: { rgb: [255, 0, 0] } }, { text: ' tail', inverse: true }], level: 'error' },
    { spans: [{ text: HOSTILE }] },
  ],
};

const logRows = (wrapper: VueWrapper) => wrapper.findAll('[data-testid="forge-tool-log-row"]');

describe('the forge CI cards', () => {
  it('lists pipelines with an icon and a state word, number, branch, commit and duration', () => {
    const wrapper = route(call('ForgePipelines', { v: 1, target: GITLAB, tool: 'ForgePipelines', ref: 'main', pipelines: PIPELINES }));
    expect(arg(wrapper)).toBe('pipelines · main · group/proj on gitlab.com');
    expect(rows(wrapper).map((row) => row.attributes('aria-label'))).toEqual(['Open pipeline #4312 on gitlab.com', 'Open pipeline #99000 on gitlab.com']);
    const [failed, running] = rows(wrapper);
    expect(failed!.get('[data-testid="forge-tool-row-icon"]').attributes()).toMatchObject({ 'data-icon': 'failed', 'aria-hidden': 'true' });
    // the Button's [&_svg]:size-4 outranks a size on the icon; the ring sits inside the row, which the scrolling list clips
    expect(failed!.classes()).toEqual(expect.arrayContaining(['[&_svg]:size-3.5', 'focus-visible:ring-inset', 'focus-visible:ring-offset-0', 'text-start']));
    expect(failed!.classes()).not.toContain('[&_svg]:size-4');
    expect(failed!.get('[data-state]').text()).toBe('failed');
    expect(failed!.get('[data-testid="forge-tool-row-detail"]').element.tagName).toBe('BDI');
    expect(failed!.get('[data-testid="forge-tool-row-detail"]').text()).toBe('feature/forge-accounts');
    expect(failed!.get('[data-testid="forge-tool-row-sha"]').text()).toBe('4e1a9c2');
    expect(failed!.get('[data-testid="forge-tool-row-duration"]').text()).toBe('4m 12s');
    // the state word is in the row's description, not only its colour
    expect(document.getElementById(failed!.attributes('aria-describedby')!)?.textContent).toContain('failed');
    expect(running!.get('[data-state]').text()).toBe('running');
    expect(running!.get('[data-testid="forge-tool-row-icon"]').attributes('data-icon')).toBe('running');
    expect(running!.find('[data-testid="forge-tool-row-duration"]').exists()).toBe(false);
  });

  it('names GitHub runs as workflow runs and says when there are none', () => {
    const one = route(call('ForgePipelines', { v: 1, target: GITHUB, tool: 'ForgePipelines', pipelines: [{ id: 7, number: 12, state: 'passed', name: 'CI' }] }));
    expect(arg(one)).toBe('pipelines · owner/repo on github.com');
    expect(rows(one)[0]!.attributes('aria-label')).toBe('Open workflow run #12 on github.com');
    expect(rows(one)[0]!.get('[data-testid="forge-tool-row-title"]').text()).toBe('CI');
    const none = route(call('ForgePipelines', { v: 1, target: GITLAB, tool: 'ForgePipelines', pipelines: [] }));
    expect(none.get('[data-testid="forge-tool-empty"]').text()).toBe('No pipelines.');
  });

  it('opens a pipeline row with its id', async () => {
    const open = installBridge(async () => 'opened');
    const wrapper = route(call('ForgePipelines', { v: 1, target: GITLAB, tool: 'ForgePipelines', pipelines: PIPELINES }));
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(open.mock.calls).toStrictEqual([[{ serverId: 'gitlab.com', repoPath: 'group/proj', page: 'pipeline', id: 99_001 }]]);
  });

  it('lists jobs with their stage, state and duration, and says a cut list is cut', () => {
    const wrapper = route(call('ForgeJobs', { v: 1, target: GITLAB, tool: 'ForgeJobs', pipelineId: 99_001, jobs: JOBS, truncated: true }));
    expect(arg(wrapper)).toBe('pipeline 99001 · group/proj on gitlab.com');
    const [unit, e2e] = rows(wrapper);
    expect(unit!.get('[data-testid="forge-tool-row-title"]').text()).toBe('unit');
    expect(unit!.get('[data-testid="forge-tool-row-detail"]').text()).toBe('test');
    expect(unit!.get('[data-state]').text()).toBe('running');
    expect(unit!.get('[data-testid="forge-tool-row-icon"]').attributes('data-icon')).toBe('running');
    expect(unit!.get('[data-testid="forge-tool-row-duration"]').text()).toBe('2m 30s');
    expect(e2e!.get('[data-state]').text()).toBe('passed');
    expect(e2e!.get('[data-testid="forge-tool-row-duration"]').text()).toBe('38s');
    expect(wrapper.get('[data-testid="forge-tool-truncated"]').text()).toBe('gitlab.com lists more jobs than this card shows.');
    const whole = route(call('ForgeJobs', { v: 1, target: GITLAB, tool: 'ForgeJobs', pipelineId: 99_001, jobs: [], truncated: false }));
    expect(whole.find('[data-testid="forge-tool-truncated"]').exists()).toBe(false);
    expect(whole.get('[data-testid="forge-tool-empty"]').text()).toBe('No jobs.');
  });

  it('names a job row in words true whether its log tab or its server page opens', () => {
    const details = { v: 1, target: GITLAB, tool: 'ForgeJobs', pipelineId: 99_001, jobs: JOBS, truncated: false };
    const [unit] = rows(route(call('ForgeJobs', details)));
    expect(unit!.attributes('aria-label')).toBe('Open job unit');
    // the description adds the stage, duration and state, not the name again
    expect(document.getElementById(unit!.attributes('aria-describedby')!)?.textContent).toBe('test2m 30srunning');
  });

  it('puts one tab stop in the transcript for a list, moved by the arrow keys, Home and End', async () => {
    const jobs = [...JOBS, { id: 9104, name: 'lint', stage: 'build', state: 'passed' }];
    const wrapper = route(call('ForgeJobs', { v: 1, target: GITLAB, tool: 'ForgeJobs', pipelineId: 99_001, jobs, truncated: false }));
    const list = wrapper.get('ul[data-testid="forge-tool-rows"]');
    const stops = () => [list.element as HTMLElement, ...list.element.querySelectorAll('button')].filter((element) => element.tabIndex >= 0);
    await flushPromises();
    expect(stops()).toEqual([list.element]);
    // Tab into the list lands on its first row
    (list.element as HTMLElement).focus();
    await flushPromises();
    const buttons = rows(wrapper).map((row) => row.element);
    expect(document.activeElement).toBe(buttons[0]);
    const press = async (key: string) => {
      await wrapper.get('button:focus').trigger('keydown', { key });
      await flushPromises();
    };
    await press('ArrowDown');
    expect(document.activeElement).toBe(buttons[1]);
    await press('End');
    expect(document.activeElement).toBe(buttons[2]);
    await press('ArrowUp');
    expect(document.activeElement).toBe(buttons[1]);
    await press('Home');
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons.map((button) => button.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
  });

  it("opens a job row with the list's pipeline and nothing else", async () => {
    const open = installBridge(async () => 'opened');
    const wrapper = route(call('ForgeJobs', { v: 1, target: GITHUB, tool: 'ForgeJobs', pipelineId: 7, jobs: JOBS, truncated: false }));
    await rows(wrapper)[1]!.trigger('click');
    await flushPromises();
    expect(open.mock.calls).toStrictEqual([[{ serverId: 'github.com', repoPath: 'owner/repo', page: 'job', id: 9103, pipelineId: 7 }]]);
    expect(useUIStore().expandedToolId).toBeNull();
  });

  it("opens a job log's job with its pipeline", async () => {
    const open = installBridge(async () => 'opened');
    const wrapper = route(call('ForgeJobLog', LOG));
    await rows(wrapper)[0]!.trigger('click');
    await flushPromises();
    expect(open.mock.calls).toStrictEqual([[{ serverId: 'gitlab.com', repoPath: 'group/proj', page: 'job', id: 9102, pipelineId: 99_001 }]]);
    expect(posted).toEqual([]);
  });

  it('sums up a job log, and expands to its last lines coloured as the log viewer colours them', async () => {
    const wrapper = route(call('ForgeJobLog', LOG));
    expect(arg(wrapper)).toBe('job 9102 · group/proj on gitlab.com');
    expect(rows(wrapper)[0]!.get('[data-state]').text()).toBe('failed');
    expect(wrapper.get('[data-testid="forge-tool-log-summary"]').text()).toBe('Last 200 of 4,812 lines · sections prepare_executor, step_script');
    // one isolate per name, so two right-to-left names never merge into one run
    expect(wrapper.findAll('[data-testid="forge-tool-log-section"]').map((name) => [name.element.tagName, name.text()])).toEqual([['BDI', 'prepare_executor'], ['BDI', 'step_script']]);
    expect(wrapper.find('[data-testid="forge-tool-log-unpublished"]').exists()).toBe(false);
    expect(logRows(wrapper)).toHaveLength(0);

    const toggle = wrapper.get('[data-testid="forge-tool-log-toggle"]');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(useUIStore().expandedToolId).toBeNull();
    expect(wrapper.get('[data-testid="forge-tool-log-rows"]').attributes('aria-label')).toBe('Last lines of unit');
    expect(logRows(wrapper)).toHaveLength(3);
    const [npm, error] = logRows(wrapper);
    const ci = npm!.get('span');
    expect(ci.text()).toBe('$ npm ci');
    expect(ci.attributes('style')).toContain('color: var(--d-ansi-2)');
    expect(ci.classes()).toContain('font-semibold');
    expect(error!.attributes('data-level')).toBe('error');
    expect(error!.text()).toBe('Error:boom tail');
    const [, boom, tail] = error!.findAll('span');
    expect(boom!.attributes('style')).toContain('color: rgb(255 0 0)');
    expect(tail!.attributes('style')).toContain('color: var(--d-bg)');
    expect(tail!.attributes('style')).toContain('background-color: var(--d-text)');
  });

  it('shows a hostile log line as text', async () => {
    const wrapper = route(call('ForgeJobLog', LOG));
    await wrapper.get('[data-testid="forge-tool-log-toggle"]').trigger('click');
    expect(logRows(wrapper)[2]!.element.textContent).toBe(HOSTILE);
    expect(wrapper.find('[data-testid="forge-tool-card"] script').exists()).toBe(false);
    expect(wrapper.find('[data-testid="forge-tool-card"] img').exists()).toBe(false);
  });

  it("names the section a log was read from, counts in the reader's language, and says a long log was cut", async () => {
    await applyLocale('el');
    const wrapper = route(call('ForgeJobLog', { ...LOG, section: 'step_script', partial: true }));
    expect(wrapper.get('[data-testid="forge-tool-log-summary"]').text()).toBe('Τελευταίες 200 από 4.812 γραμμές · ενότητα step_script');
    expect(wrapper.get('[data-testid="forge-tool-log-partial"]').text()).toContain('Damocles');
  });

  it('says a running GitHub job publishes its log when it finishes, and offers no lines', () => {
    const wrapper = route(call('ForgeJobLog', { v: 1, target: GITHUB, tool: 'ForgeJobLog', job: { id: 31, name: 'build', state: 'running', pipelineId: 7 }, shown: 0, total: 0, sections: [], rows: [], unpublished: true }));
    expect(wrapper.get('[data-testid="forge-tool-log-unpublished"]').text()).toBe("github.com publishes this job's log once the job finishes.");
    expect(wrapper.get('[data-testid="forge-tool-log-summary"]').text()).toBe('No lines');
    expect(wrapper.find('[data-testid="forge-tool-log-toggle"]').exists()).toBe(false);
  });

  it("shows a job action and the job's new state", async () => {
    const open = installBridge(async () => 'opened');
    const retried = route(call('ForgeJobAction', { v: 1, target: GITLAB, tool: 'ForgeJobAction', jobId: 9102, action: 'retry', job: { id: 9110, name: 'unit', stage: 'test', state: 'pending', pipelineId: 99_001 } }));
    expect(arg(retried)).toBe('retry job 9102 · group/proj on gitlab.com');
    expect(retried.get('[data-testid="forge-tool-action"]').text()).toBe('Retried job 9102.');
    expect(rows(retried)[0]!.attributes('aria-label')).toBe('Open job unit');
    expect(rows(retried)[0]!.get('[data-state]').text()).toBe('pending');
    await rows(retried)[0]!.trigger('click');
    await flushPromises();
    expect(open.mock.calls).toStrictEqual([[{ serverId: 'gitlab.com', repoPath: 'group/proj', page: 'job', id: 9110, pipelineId: 99_001 }]]);

    const canceled = route(call('ForgeJobAction', { v: 1, target: GITLAB, tool: 'ForgeJobAction', jobId: 9102, action: 'cancel', job: { ...UNIT, state: 'canceled' } }));
    expect(arg(canceled)).toBe('cancel job 9102 · group/proj on gitlab.com');
    expect(canceled.get('[data-testid="forge-tool-action"]').text()).toBe('Cancelled job 9102.');
    expect(rows(canceled)[0]!.get('[data-state]').text()).toBe('canceled');
  });

  it('says a GitHub cancel cancelled the whole workflow run', () => {
    const wrapper = route(call('ForgeJobAction', { v: 1, target: GITHUB, tool: 'ForgeJobAction', jobId: 31, action: 'cancel', job: { id: 31, name: 'build', state: 'canceled', pipelineId: 7 } }));
    expect(arg(wrapper)).toBe('cancel the workflow run of job 31 · owner/repo on github.com');
    expect(wrapper.get('[data-testid="forge-tool-action"]').text()).toBe('Cancelled the workflow run of job 31.');
  });

  it('says a GitHub rerun is not listed yet', () => {
    const wrapper = route(call('ForgeJobAction', { v: 1, target: GITHUB, tool: 'ForgeJobAction', jobId: 31, action: 'retry', rerunPending: true }));
    expect(wrapper.get('[data-testid="forge-tool-rerun-pending"]').text()).toBe('github.com does not list the new attempt yet.');
    expect(rows(wrapper)[0]!.attributes('aria-label')).toBe('Open job #31');
    expect(rows(wrapper)[0]!.text()).toBe('Job 31');
    expect(rows(wrapper)[0]!.find('[data-state]').exists()).toBe(false);
  });
});

describe('forge calls without a card', () => {
  const DETAILS = { v: 1, target: GITLAB, tool: 'ForgeMergeRequest', change: CHANGE };
  const CI_DETAILS = { v: 1, target: GITLAB, tool: 'ForgePipelines', pipelines: PIPELINES };

  it.each<[string, ToolCall]>([
    ['a failed call', call('ForgeMergeRequest', DETAILS, { status: 'failed', isError: true, errorMessage: 'gone' })],
    ['a running call', running('ForgeMergeRequest', { number: 45 })],
    ['a call recorded before details', call('ForgeMergeRequest', undefined)],
    ['a call whose details name another tool', call('ForgeIssue', DETAILS)],
    ['a CI call whose result is an error', call('ForgePipelines', CI_DETAILS, { isError: true })],
    ...(['cancelled', 'denied', 'blocked', 'abandoned', 'unrecorded'] as const).map((status): [string, ToolCall] => [`a call with status ${status}`, call('ForgePipelines', CI_DETAILS, { status })]),
  ])('%s keeps ToolCallCard', (_name, toolCall) => {
    const wrapper = route(toolCall);
    expect(wrapper.find('[data-testid="forge-tool-card"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-card"]').exists()).toBe(true);
  });

  // The server's kind is not known before a result, so a merge request's number has no sigil.
  it.each([
    ['ForgeMergeRequest', { number: 45 }, '45'],
    ['ForgeIssue', { number: 12 }, '#12'],
    ['ForgeComment', { on: 'issue', number: 12, body: 'x' }, '#12'],
    ['ForgeComment', { number: 45, body: 'x' }, '45'],
    ['ForgeMergeRequests', { state: 'merged' }, 'merge requests · merged'],
    ['ForgeIssues', {}, 'issues · open'],
    ['ForgeIssues', { state: { open: true } }, 'issues ·'],
    ['ForgePipelines', { branch: 'main' }, 'pipelines · main'],
    ['ForgeJobs', { pipeline: 4312 }, 'pipeline 4312'],
    ['ForgeJobLog', { job: 9102, section: 'test' }, 'job 9102 · test'],
    ['ForgeJobAction', { job: 9102, action: 'cancel' }, 'cancel job 9102'],
    ['ForgeJobAction', { job: 9102, action: 'retry' }, 'retry job 9102'],
    ['ForgeJobAction', { job: 9102 }, 'job 9102'],
    ['ForgeJobAction', { job: 9102, action: 'delete' }, 'job 9102'],
    ['ForgeOpenMergeRequest', { title: 'Refresh once' }, 'Refresh once'],
  ])('%s %o reads as %s and opens the overlay', async (name, input, summary) => {
    const wrapper = route(running(name, input));
    expect(arg(wrapper)).toBe(summary);
    await wrapper.get('[role="button"][aria-haspopup="dialog"]').trigger('keydown', { key: 'Enter' });
    expect(useUIStore().expandedToolId).toBe(`call-${name}`);
  });

  it.each([
    ['ForgeIssue', { number: 12 }, { v: 1, target: GITLAB, tool: 'ForgeIssue', issue: { number: 12, title: 'Crash', state: 'open', author: 'a' } }, 'lucide-circle-dot-icon'],
    ['ForgeJobAction', { job: 9102, action: 'cancel' }, { v: 1, target: GITLAB, tool: 'ForgeJobAction', jobId: 9102, action: 'cancel' }, 'lucide-circle-stop-icon'],
  ])('shows a running %s with the icon its card keeps once it completes', (name, input, details, icon) => {
    const icons = (wrapper: VueWrapper) => wrapper.get('[data-part="tile"] svg').classes();
    expect(icons(route(running(name, input)))).toContain(icon);
    expect(icons(route(call(name, details, { input })))).toContain(icon);
  });
});
