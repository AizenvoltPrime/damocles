import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { forgeEnv, inAccounts, launchReady, startStubOnTestCa, tokenSignIn } from './support/forge';
import { CI_UI_FIXTURES, LOG_TICK_MS, type ForgeStub } from './support/forge-stub';
import { activeChat, expect, test } from './support/fixtures';
import type { LaunchOptions, DesktopApp } from './support/app';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { git, initRepo } from './support/git';
import { menuItem, overlayMenu, overlayViewState, readyOverlay } from './support/overlay';
import { cssToken, glyphButtons, menuItemHeight, useCompactTheme } from './support/themes';
import { openScmProject, scmSection } from './support/scm';
import { openTool } from './support/dock';
import { editorState } from './support/editor';
import { call, startOpenAIStub } from './support/openai-stub';
import { awaitTurnEnd, chatInput } from './support/ui';
import { setReducedMotion } from './support/screenshots';
import { setContentSize } from './support/settings';
import { onMainWindow } from './support/shell';
import { openedExternally, recordOpenExternal } from './support/updates';

// The CI chip and job list, the job log tab and the commit status row, against the forge stub, whose gitlab.com carries the
// sample pipeline #4312. The journeys keep the design's role and name selectors.

const GITLAB = 'gitlab.com';
const TOKEN = 'glpat-stubAlexiosSApi000000008';
// the chip's name keeps the repository on its server
const RUNNING = 'Pipeline #4312 running, 3 of 5 jobs done, alexios-s/damocles';

interface CiRun {
  readonly app: ElectronApplication;
  readonly stub: ForgeStub;
  readonly shell: Page;
  readonly dir: string;
}

const stubs: ForgeStub[] = [];
test.afterEach(async () => {
  while (stubs.length > 0) await stubs.pop()!.close();
});

/** The app signed in as alexios-s on gitlab.com, showing a project on the design's branch, whose origin is on the stub. */
async function launchCi(launch: (options?: LaunchOptions) => Promise<DesktopApp>, home: HermeticHome, width: number): Promise<CiRun> {
  const started = await startStubOnTestCa(home);
  const { stub } = started;
  stubs.push(stub);
  const { app } = await launchReady(launch, forgeEnv(started));
  await setContentSize(app, width, 900);
  await recordOpenExternal(app);
  await inAccounts(app, (overlay) => tokenSignIn(overlay, GITLAB, TOKEN, 'alexios-s'));

  const dir = path.join(home.root, 'projects', 'damocles');
  fs.mkdirSync(dir, { recursive: true });
  await initRepo(home, dir, { 'a.ts': 'export const a = 1;\n' }, { branch: CI_UI_FIXTURES.branch });
  await git(home, dir, 'remote', 'add', 'origin', `${stub.gitlab.webUrl}/alexios-s/damocles.git`);
  await git(home, dir, 'update-ref', `refs/remotes/origin/${CI_UI_FIXTURES.branch}`, 'HEAD');
  await git(home, dir, 'branch', '--set-upstream-to', `origin/${CI_UI_FIXTURES.branch}`, CI_UI_FIXTURES.branch);
  stub.gitlab.ci.reset();
  const shell = await openScmProject(app, dir);
  await expect(ciChip(shell)).toHaveAccessibleName(RUNNING, { timeout: 30_000 });
  return { app, stub, shell, dir };
}

const ciChip = (shell: Page): Locator => scmSection(shell).getByTestId('forge-ci-chip');
const pipelineDialog = (overlay: Page): Locator => overlay.getByRole('dialog', { name: 'Pipeline #4312', exact: true });
const jobLog = (shell: Page, job = 'unit'): Locator => shell.getByRole('log', { name: `${job} log`, exact: true });

async function openJobList(run: CiRun): Promise<Page> {
  const overlay = await readyOverlay(run.app);
  await ciChip(run.shell).click();
  await expect(pipelineDialog(overlay)).toBeVisible();
  return overlay;
}

/** From the CI chip's job list, Open log for unit opens its tab in the editor. */
async function openUnitLog(run: CiRun): Promise<void> {
  const overlay = await openJobList(run);
  await overlay.getByRole('button', { name: 'Open log: unit', exact: true }).click();
  await expect(pipelineDialog(overlay)).toBeHidden();
  await overlayHidden(run.app);
  await expect(jobLog(run.shell)).toBeVisible({ timeout: 30_000 });
}

// main hides the overlay view once the popover's exit played; until then a click lands on the overlay, not the shell
const overlayHidden = (app: ElectronApplication): Promise<void> => expect.poll(async () => (await overlayViewState(app)).visible).toBe(false);

const traceReads = (stub: ForgeStub): number => stub.gitlab.requests.filter((request) => request.path.endsWith(`/jobs/${CI_UI_FIXTURES.gitlabJobs.unit}/trace`)).length;
const pipelineReads = (stub: ForgeStub): number => stub.gitlab.requests.filter((request) => /\/pipelines(\/\d+(\/jobs)?)?$/.test(request.path)).length;

for (const width of [768, 1280]) {
  test(`CI chip, job log tab and CI status link journeys at ${width} px`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(240_000);
    const run = await launchCi(launch, home, width);
    const { shell, app, stub } = run;

    // the CI chip, the job list, Retry e2e ↔ Cancel e2e, Escape back to the chip
    const overlay = await readyOverlay(app);
    await shell.getByRole('button', { name: RUNNING, exact: true }).click();
    await expect(pipelineDialog(overlay)).toBeVisible();
    await overlay.getByRole('button', { name: 'Retry e2e', exact: true }).click();
    await expect(overlay.getByRole('button', { name: 'Cancel e2e', exact: true })).toBeVisible();
    await expect(overlay.getByRole('button', { name: 'Cancel e2e', exact: true })).toBeFocused();
    await overlay.getByRole('button', { name: 'Cancel e2e', exact: true }).press('Escape');
    await expect(pipelineDialog(overlay)).toBeHidden();
    await overlayHidden(app);
    await expect(ciChip(shell)).toBeFocused();

    // the job log tab: content, Fold and Unfold, Timestamps, Cancel job → Retry job
    await openUnitLog(run);
    const log = jobLog(shell);
    await expect(log).toContainText('npm ci');
    await shell.getByRole('button', { name: 'Fold Executing "step_script" stage of the job script', exact: true }).click();
    await expect(shell.getByRole('button', { name: 'Unfold Executing "step_script" stage of the job script', exact: true })).toBeVisible();
    await shell.getByRole('button', { name: 'Timestamps', exact: true }).click();
    await expect(log).toContainText('Preparing the');
    await shell.getByRole('button', { name: 'Cancel job', exact: true }).click();
    await expect(shell.getByRole('button', { name: 'Retry job', exact: true })).toBeVisible();

    // the commit's details card links the pipeline, which opens on its server as a user click
    const sha = (await git(home, run.dir, 'rev-parse', 'HEAD')).trim();
    stub.gitlab.ci.sha = sha;
    stub.gitlab.ci.pipelineState = 'success';
    await openTool(shell, 'graph');
    const graph = shell.getByTestId('graph-section');
    await graph.getByTestId('graph-row').first().click();
    const card = overlay.getByTestId('commit-flyout');
    const link = card.getByRole('link', { name: 'Pipeline #4312 passed', exact: true });
    await expect(link).toBeVisible({ timeout: 30_000 });
    await link.click();
    await expect(card.getByText(`Opened Pipeline #4312 on ${GITLAB} in your browser.`, { exact: true })).toBeVisible();
    await expect.poll(() => openedExternally(app)).toEqual([expect.stringContaining(`/pipelines/${CI_UI_FIXTURES.pipeline.id}`)]);
  });
}

test('the job list updates a job live and opens its log; the job log tab appends every 3 s, follows, and shows New output once scrolled away', async ({ foreground: _foreground, home, launch }) => {
  // a blurred window polls no CI, and another worker's app takes the focus as it opens or closes
  test.setTimeout(240_000);
  const run = await launchCi(launch, home, 1280);
  const { shell, stub } = run;

  // the job list's live job update: unit finishes while the list is open
  const overlay = await openJobList(run);
  const unitRow = overlay.getByTestId('forge-pipeline-job').filter({ hasText: 'unit' });
  await expect(unitRow).toHaveAttribute('data-state', 'running');
  stub.gitlab.ci.finishUnit('success');
  await expect(unitRow).toHaveAttribute('data-state', 'passed', { timeout: 30_000 });
  await expect(overlay.getByTestId('forge-pipeline-status')).toHaveText('unit passed. 4 of 5 jobs done. Pipeline #4312 passed.');
  // a running unit again for the log: Retry runs a new attempt, whose log grows
  await overlay.getByRole('button', { name: 'Retry unit', exact: true }).click();
  await expect(overlay.getByRole('button', { name: 'Cancel unit', exact: true })).toBeVisible();
  stub.gitlab.ci.freezeLog(false);
  await overlay.keyboard.press('Escape');
  await expect(pipelineDialog(overlay)).toBeHidden();
  await overlayHidden(run.app);

  // a short window, so a few appended lines run past the log's viewport
  await setContentSize(run.app, 1280, 560);
  await openUnitLog(run);
  const log = jobLog(shell);
  await expect(shell.getByTestId('job-log-running')).toHaveText('Running. New output appears every few seconds.');
  const rows = log.getByTestId('job-log-row');
  const before = await rows.count();
  await expect.poll(() => rows.count(), { timeout: 4 * LOG_TICK_MS + 10_000 }).toBeGreaterThan(before);
  await expect(shell.getByRole('button', { name: 'Follow', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // grow the log past the window, then scroll away: Follow turns off and later lines show New output
  await expect.poll(async () => log.evaluate((element) => element.scrollHeight > element.clientHeight + 40), { timeout: 120_000, intervals: [LOG_TICK_MS] }).toBe(true);
  await log.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(shell.getByRole('button', { name: 'Follow', exact: true })).toHaveAttribute('aria-pressed', 'false');
  const pill = shell.getByRole('button', { name: 'New output', exact: true });
  await expect(pill).toBeVisible({ timeout: 4 * LOG_TICK_MS + 10_000 });
  await pill.click();
  await expect(shell.getByRole('button', { name: 'Follow', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(pill).toBeHidden();
  await expect.poll(() => log.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(20);
});

// The foreground: another worker's app opening or closing focuses this window for real, which resumes polling mid-blur.
test('polling stops while the window is blurred, an unchanged log answers 304, and reduced motion stops the spinner', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const run = await launchCi(launch, home, 1280);
  const { app, shell, stub } = run;

  // reduced motion: the running chip keeps its spinner's shape and stops turning
  const spinner = ciChip(shell).getByTestId('forge-ci-chip-spinner');
  await expect(spinner).toHaveClass(/d-spinning/);
  const motion = (): Promise<{ readonly turns: string; readonly transform: string }> =>
    spinner.evaluate((element) => ({ turns: getComputedStyle(element).animationIterationCount, transform: getComputedStyle(element).transform }));
  await expect.poll(async () => (await motion()).turns).toBe('infinite');
  await setReducedMotion(app, true);
  // the global reduced-motion rule ends every animation at once, so the icon stands upright
  await expect.poll(motion).toEqual({ turns: '1', transform: 'none' });
  await expect(ciChip(shell).getByTestId('forge-ci-chip-icon')).toHaveAttribute('data-icon', 'running');
  await setReducedMotion(app, false);

  await openUnitLog(run);
  await expect.poll(() => traceReads(stub), { timeout: 2 * LOG_TICK_MS + 10_000 }).toBeGreaterThan(1);

  // an unchanged log: the poll still asks, and the stub answers 304
  stub.gitlab.ci.freezeLog(true);
  await expect.poll(() => stub.gitlab.ci.notModified, { timeout: 3 * LOG_TICK_MS + 10_000 }).toBeGreaterThan(0);
  stub.gitlab.ci.freezeLog(false);

  // blur: neither the log nor the status is polled until the window has focus again
  await onMainWindow(app, ({ window: win }) => win.emit('blur'));
  const traces = traceReads(stub);
  const pipelines = pipelineReads(stub);
  // longer than the 15 s status cadence of a running pipeline, so a status poll during the blur would show
  await new Promise((resolve) => setTimeout(resolve, 18_000));
  expect(traceReads(stub)).toBe(traces);
  expect(pipelineReads(stub)).toBe(pipelines);
  await onMainWindow(app, ({ window: win }) => win.emit('focus'));
  await expect.poll(() => traceReads(stub), { timeout: 2 * LOG_TICK_MS + 10_000 }).toBeGreaterThan(traces);
});

test('in a compact theme the job log\'s fold button keeps its size inside its row, and the row\'s menu folds the section at full size', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  useCompactTheme(home);
  const run = await launchCi(launch, home, 1280);
  const { shell } = run;
  await openUnitLog(run);
  await expect.poll(() => cssToken(shell, '--d-hit-min')).toBe('1.5rem');
  const fold = shell.getByRole('button', { name: 'Fold Executing "step_script" stage of the job script', exact: true });
  const row = jobLog(shell).getByTestId('job-log-row').filter({ has: fold });
  await row.hover();
  await shell.screenshot({ path: test.info().outputPath('compact-job-log.png') });
  // the row is 1.25rem, and so is the button: it opts out of the 1.5rem floor
  expect(await glyphButtons(row)).toEqual([{ size: 1.25, inRow: true }]);
  // what the floor does to a button without the opt-out: taller than its row, over the lines above and below
  await fold.evaluate((button) => button.classList.remove('d-hit-free'));
  expect(await glyphButtons(row)).toEqual([{ size: 1.5, inRow: false }]);

  // the same command in the row's menu, whose item does keep the floor
  const overlay = await readyOverlay(run.app);
  await row.click({ button: 'right', position: { x: 300, y: 8 } });
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect(menuItem(overlay, 'fold')).toHaveText('Fold section');
  expect(await menuItemHeight(overlay)).toBeGreaterThanOrEqual(1.5 - 0.01);
  await menuItem(overlay, 'fold').click();
  await expect(shell.getByRole('button', { name: 'Unfold Executing "step_script" stage of the job script', exact: true })).toHaveAttribute('aria-expanded', 'false');
});

test('the job list copies the pipeline\'s link and adds it to the chat; a job log tab\'s menu copies its log and adds the job to the chat', async ({ clipboard: board, home, launch }) => {
  test.setTimeout(240_000);
  const run = await launchCi(launch, home, 1280);
  const { app, shell } = run;
  const clipboard = (): Promise<string> => board.readText(app);

  // Copy link: main writes the page's address, on the server's web origin, and the list says so
  let overlay = await openJobList(run);
  await overlay.getByRole('button', { name: 'Copy link', exact: true }).click();
  await expect(overlay.getByTestId('forge-pipeline-status')).toHaveText('Copied the link to Pipeline #4312.');
  await expect.poll(clipboard).toContain(`/pipelines/${CI_UI_FIXTURES.pipeline.id}`);
  expect(await clipboard()).toMatch(/^https:\/\//);

  // Add to Chat: the list closes and the chat's composer holds the pipeline with its jobs' states
  await overlay.getByRole('button', { name: 'Add to Chat', exact: true }).click();
  await expect(pipelineDialog(overlay)).toBeHidden();
  const tab = await activeChat(app);
  const chips = tab.getByTestId('composer').getByTestId('ci-attachment-chip');
  await expect(chips).toHaveCount(1, { timeout: 30_000 });
  await expect(chips.first().getByTestId('ci-attachment-name')).toHaveText('Pipeline #4312');
  // the list's close leaves keyboard focus in the composer the add focused, never back on the shell
  await expect(tab.getByRole('textbox', { name: 'Message Damocles' })).toBeFocused();
  await expect.poll(() => tab.evaluate(() => document.hasFocus())).toBe(true);

  // the job log tab's menu: Copy log puts its plain text on the clipboard, Add to Chat adds the job
  await overlayHidden(app);
  await openUnitLog(run);
  await expect(jobLog(shell)).toContainText('npm ci');
  overlay = await readyOverlay(app);
  const unitTab = shell.getByTestId('editor-tab').filter({ hasText: 'unit' });
  await unitTab.click({ button: 'right' });
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect(menuItem(overlay, 'copyLog')).toHaveText('Copy log');
  await menuItem(overlay, 'copyLog').click();
  await expect.poll(clipboard).toContain('npm ci');
  expect(await clipboard()).not.toContain('\u001b[');
  await unitTab.click({ button: 'right' });
  await expect(menuItem(overlay, 'addLogToChat')).toBeEnabled();
  await menuItem(overlay, 'addLogToChat').click();
  await expect(chips).toHaveCount(2, { timeout: 30_000 });
  await expect(tab.getByTestId('composer').locator('[data-testid="ci-attachment-chip"]').filter({ hasText: 'unit' })).toHaveCount(1);
});

test('a ForgeJobs card in the chat shows each job\'s state, and its row opens the job in its log tab', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const openai = await startOpenAIStub();
  try {
    seedStubModel(home, openai.baseUrl);
    const run = await launchCi(launch, home, 1280);
    const { app, shell } = run;
    const tab = await activeChat(app);

    openai.replies.push(call('ToolSearch', { tools: ['forge'] }), call('ForgeJobs', { pipeline: CI_UI_FIXTURES.pipeline.id }), { chunks: ['Listed the jobs.'] });
    await chatInput(tab).fill('Which jobs ran?');
    await chatInput(tab).press('Enter');
    await expect(tab.getByText('Listed the jobs.', { exact: true })).toBeVisible({ timeout: 30_000 });
    await awaitTurnEnd(tab);

    const card = tab.getByTestId('forge-tool-card');
    await expect(card.locator('[data-part="summary"]')).toHaveText(`pipeline ${CI_UI_FIXTURES.pipeline.id} · alexios-s/damocles on ${GITLAB}`);
    // a job row says its state in words, and opens the job's log tab when its repository is open here
    const row = card.getByRole('listitem').getByRole('button', { name: 'Open job unit', exact: true });
    await expect(row).toContainText('running');
    await expect(row).toContainText('test');

    await row.click();
    await expect(jobLog(shell)).toBeVisible({ timeout: 30_000 });
    const opened = (await editorState(app)).tabs.filter((each) => each.kind === 'jobLog');
    expect(opened.map((each) => ({ jobId: each.jobLog?.jobId, jobName: each.jobLog?.jobName }))).toEqual([{ jobId: CI_UI_FIXTURES.gitlabJobs.unit, jobName: 'unit' }]);
    // a repository open in Damocles shows the job here, never on the server
    expect(await openedExternally(app)).toEqual([]);
  } finally {
    await openai.close();
  }
});
