import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import type { DesktopApp, LaunchOptions } from './support/app';
import { manifestText, manifestTree, noise, objectSize, readManifest, seedVersions, sha256, storedObject, versionsOnDisk, type SeedVersion } from './support/artifact-versions';
import { artifactTabs, chatWithSession, inArtifactView, loadedAt, paneWidth, send, tabStatus } from './support/artifacts';
import { codeEditor, editorShows, editorTab, replaceText, saveWithKeyboard } from './support/editor';
import { expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { agentRequests, call, lastToolResult, startOpenAIStub, type OpenAIStub, type RecordedRequest, type StubReply } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { setContentSize } from './support/settings';
import { popupPage, popupToasts, shellPage } from './support/shell';
import { awaitCheckedTurnEnd } from './support/ui';

// Each run that changes an artifact records one version as it ends; the tab's version pill opens the history in the overlay,
// where a version is restored (saved state kept) and older ones deleted; Edit source opens index.html and a save records "Your edit".

test.describe.configure({ timeout: 300_000 });

const TITLE = 'Release dashboard';
const NAME = 'release-dashboard';
const RELEASE = 'Release planning';
// A chat id this app never stored: its rows show the title the manifest kept.
const FLAKY_CHAT = '01900000-0000-7000-8000-000000000f1a';
const FLAKY = 'Flaky test triage';
// The pane widths the history journey runs at: the design's base breakpoint and its xl layout.
const WIDTHS = [390, 1280] as const;
// "750 kB" as the footer formats it (fileSize): bytes / 1024, at most one fraction digit.
const FOOTER_BYTES = 750 * 1024;

// The page reads its saved state as it loads, so a reload shows whether the state survived.
const PAGE = (heading: string, extra = ''): string => [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${TITLE}</title></head>`,
  `<body><h1 id="heading">${heading}</h1>${extra}`,
  '<script>window.damocles?.state.get("done").then((value) => { document.body.dataset.done = JSON.stringify(value ?? null); });</script>',
  '</body></html>',
  '',
].join('\n');

type Launch = (options?: LaunchOptions) => Promise<DesktopApp>;

interface Chat {
  readonly app: ElectronApplication;
  readonly tab: Page;
  readonly shell: Page;
  readonly chatId: string;
  /** The artifact's folder, `artifacts/<chat id>/release-dashboard`. */
  readonly folder: string;
  readonly index: string;
}

async function startChat(home: HermeticHome, launch: Launch, stub: OpenAIStub): Promise<Chat> {
  seedStubModel(home, stub.baseUrl);
  const { app } = await launch();
  const { tab, folder } = await chatWithSession(app, home);
  const shell = await shellPage(app);
  const chatId = path.basename(folder);
  expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [chatId, RELEASE] as const)).toEqual({ ok: true });
  const artifact = path.join(folder, NAME);
  return { app, tab, shell, chatId, folder: artifact, index: path.join(artifact, 'index.html') };
}

/** Sends `prompt` with `replies` queued and waits for `done`, the last reply's text, and the end of the run. */
async function runTurn(chat: Chat, stub: OpenAIStub, prompt: string, replies: readonly StubReply[], done: string): Promise<void> {
  stub.replies.push(...replies);
  await send(chat.tab, prompt);
  await expect(chat.tab.getByText(done, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitCheckedTurnEnd(chat.tab);
}

// The app's name, not the design journey's "Version 12, history": the visible "v12" must start the accessible name (WCAG 2.5.3).
const pill = (shell: Page, version: number): Locator => shell.getByRole('button', { name: `v${version}, version history`, exact: true });
const historyDialog = (overlay: Page): Locator => overlay.getByRole('dialog', { name: 'Version history', exact: true });
const historyRow = (overlay: Page, version: number): Locator => overlay.locator(`[data-testid="artifact-history-row"][data-version="${version}"]`);
const heading = (app: ElectronApplication): Promise<string> => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""');
const done = (app: ElectronApplication): Promise<string> => inArtifactView<string>(app, 'document.body.dataset.done ?? ""');

async function openHistory(chat: Chat, version: number): Promise<Page> {
  const overlay = await readyOverlay(chat.app);
  await pill(chat.shell, version).click();
  await expect(historyDialog(overlay)).toBeVisible();
  return overlay;
}

/** Escape closes the popover; the pill takes a click again only once main has answered its request, when it reads collapsed. */
async function closeHistory(chat: Chat, overlay: Page): Promise<void> {
  await historyDialog(overlay).press('Escape');
  await expect(historyDialog(overlay)).toBeHidden();
  await expect(chat.shell.getByTestId('artifact-version')).toHaveAttribute('aria-expanded', 'false');
}

/**
 * The design's twelve versions: v10 restored v7, v9 came from another chat and carries a large asset, and v12 is the page on
 * disk. The asset and v11's page are sized so that once v1 to v8 are deleted, v9 to v12 and the v13 that restoring v9 records
 * take exactly `FOOTER_BYTES` on disk.
 */
function journeySeeds(chatId: string): { seeds: SeedVersion[]; current: Buffer } {
  const now = Date.now();
  const minutesAgo = [3, 20, 60, 120, 3 * 1440, 3 * 1440 + 60, 3 * 1440 + 120, 4 * 1440, 4 * 1440 + 60, 4 * 1440 + 120, 5 * 1440, 5 * 1440 + 60];
  const page = (version: number, extra = ''): Buffer => Buffer.from(PAGE(`v${version}`, extra));
  const build = (asset: Buffer, filler: string): SeedVersion[] => Array.from({ length: 12 }, (_, index) => {
    const version = index + 1;
    const base = { version, createdAt: now - minutesAgo[12 - version]! * 60_000, chatId, chatTitle: RELEASE };
    if (version === 9) return { ...base, chatId: FLAKY_CHAT, chatTitle: FLAKY, source: 'agent', tree: { 'index.html': page(9), 'assets/data.bin': asset } };
    if (version === 10) return { ...base, source: 'restore', restoredFrom: 7, tree: { 'index.html': page(7) } };
    const source = [3, 7, 11].includes(version) ? 'user' : 'agent';
    return { ...base, source, tree: { 'index.html': page(version, version === 11 ? `<!-- ${filler} -->` : '') } };
  });
  // What stays after pruning: the manifests of v9 to v12, core's v13 (v9's tree, restored by this chat), and their objects.
  const sizes = new WeakMap<Buffer, number>();
  const sizeOf = (raw: Buffer): number => sizes.get(raw) ?? sizes.set(raw, objectSize(raw)).get(raw)!;
  const remaining = (seeds: SeedVersion[]): number => {
    const kept = seeds.filter((seed) => seed.version >= 9);
    const restored = manifestText({ ...kept[0]!, version: 13, createdAt: now, chatId, chatTitle: RELEASE, source: 'restore', restoredFrom: 9 });
    const objects = new Map(kept.flatMap((seed) => Object.values(seed.tree)).map((raw) => [sha256(raw), sizeOf(raw)]));
    return kept.reduce((sum, seed) => sum + Buffer.byteLength(manifestText(seed)), Buffer.byteLength(restored)) + [...objects.values()].reduce((sum, size) => sum + size, 0);
  };
  const filler = noise(400, 'filler').toString('hex');
  // The asset sets the size to within the filler's reach; each hex character of v11's filler then adds at most a byte or two.
  let length = FOOTER_BYTES;
  for (let attempt = 0; attempt < 10; attempt++) {
    const asset = noise(length, 'asset');
    const gap = FOOTER_BYTES - remaining(build(asset, ''));
    if (gap < 0 || gap > 300) {
      length += gap - 150;
      continue;
    }
    for (let chars = 1; chars <= filler.length; chars++) {
      const seeds = build(asset, filler.slice(0, chars));
      const size = remaining(seeds);
      if (size === FOOTER_BYTES) return { seeds, current: page(12) };
      if (size > FOOTER_BYTES) break;
    }
    length -= 40;
  }
  throw new Error('no asset size gives the footer its size');
}

for (const width of WIDTHS) {
  test(`the history journey restores v9 as v13, deletes the 8 older versions and shows the history's size, in a ${width} px pane`, async ({ foreground: _foreground, home, launch }) => {
    const stub = await startOpenAIStub();
    try {
      const chat = await startChat(home, launch, stub);
      const { app, shell } = chat;
      await setContentSize(app, 1900, 1000);
      const { seeds, current } = journeySeeds(chat.chatId);
      fs.mkdirSync(chat.folder, { recursive: true });
      fs.writeFileSync(chat.index, current);
      seedVersions(chat.folder, seeds);
      // The prototype starts with the tab open; the app opens it at the chat's first write, which equals v12 and records nothing.
      await runTurn(chat, stub, 'Show the dashboard', [call('write', { path: chat.index, content: current.toString() }), { chunks: ['Opened the dashboard.'] }], 'Opened the dashboard.');
      await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
      await paneWidth(shell, tabStatus(shell), width);
      expect(versionsOnDisk(chat.folder)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
      const overlay = await readyOverlay(app);

      await shell.getByRole('button', { name: 'v12, version history', exact: true }).click();
      await expect(overlay.getByRole('dialog', { name: 'Version history', exact: true })).toBeVisible();
      await expect(overlay.getByTestId('artifact-history-count')).toHaveText('12 versions');
      await expect(historyRow(overlay, 9)).toContainText(FLAKY);
      await overlay.getByRole('button', { name: 'Restore v9', exact: true }).click();
      await expect(overlay.getByText('Restored v9', { exact: true })).toBeVisible();
      // Main shows its toasts in the popup window, whose live region repeats each one for screen readers.
      const popup = await popupPage(app, 30_000);
      await expect(popupToasts(popup).getByText('Restored v9 as v13', { exact: false })).toBeVisible();
      // The app's confirmation leaves out the prototype's "Frees …": only core's sweep knows what a prune frees.
      await overlay.getByRole('button', { name: 'Delete versions older than v9', exact: true }).click();
      await expect(overlay.getByRole('alertdialog', { name: 'Delete 8 versions older than v9', exact: false })).toBeVisible();
      await overlay.getByRole('button', { name: 'Delete versions', exact: true }).click();
      await expect(overlay.getByText('History uses 750 kB on this computer', { exact: true })).toBeVisible();
      await overlay.getByRole('dialog', { name: 'Version history', exact: true }).press('Escape');
      await expect(shell.getByRole('button', { name: 'v13, version history', exact: true })).toBeVisible();

      // On disk: v9's tree is back, v13 records it, and only v9 to v13 remain.
      expect(versionsOnDisk(chat.folder)).toEqual([9, 10, 11, 12, 13]);
      expect(manifestTree(chat.folder, 13)).toEqual(manifestTree(chat.folder, 9));
      expect(readManifest(chat.folder, 13)).toMatchObject({ source: 'restore', restoredFrom: 9, chatId: chat.chatId });
      expect(fs.readFileSync(chat.index).equals(seeds[8]!.tree['index.html']!)).toBe(true);
      expect(fs.readFileSync(path.join(chat.folder, 'assets', 'data.bin')).equals(seeds[8]!.tree['assets/data.bin']!)).toBe(true);
      await expect.poll(() => heading(app)).toBe('v9');
    } finally {
      await stub.close();
    }
  });
}

test('a run with two end-of-turn rounds records one version holding the subagent\'s write and both rounds\' edits', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const chat = await startChat(home, launch, stub);
    const chart = path.join(chat.folder, 'assets', 'chart.js');
    const task = 'Write the chart module for the dashboard.';
    const firstUser = (request: RecordedRequest): string => {
      const user = ((request.body as { messages?: { role: string; content: unknown }[] }).messages ?? []).find((message) => message.role === 'user');
      return typeof user?.content === 'string' ? user.content : Array.isArray(user?.content) ? (user.content as { text?: string }[]).map((part) => part.text ?? '').join('') : '';
    };
    // The background subagent's requests run beside the chat's own, so each agent gets its replies by its first message.
    let waiting!: () => void;
    const parentWaiting = new Promise<void>((resolve) => { waiting = resolve; });
    const subagent: StubReply[] = [
      { chunks: ['Writing the chart.'], holdAfterFirst: parentWaiting, toolCalls: [{ name: 'write', arguments: { path: chart, content: 'export const chart = 1;\n' } }] },
      { chunks: ['Chart written.'] },
    ];
    const parent: StubReply[] = [
      call('write', { path: chat.index, content: PAGE('draft') }),
      call('Agent', { description: 'Chart module', prompt: task, subagent_type: 'general-purpose', run_in_background: true }),
      { chunks: ['Waiting for the chart.'] },
      // pi re-enters the settle boundary after the keep-alive's round, which carries the subagent's result.
      call('Edit', { file_path: chat.index, old_string: '>draft<', new_string: '>final<' }),
      { chunks: ['Dashboard and chart done.'] },
    ];
    stub.route = (request) => {
      if (firstUser(request).includes(task)) return subagent.shift() ?? { chunks: ['Nothing left.'] };
      const reply = parent.shift();
      if (reply?.chunks[0] === 'Waiting for the chart.') waiting();
      return reply;
    };
    await send(chat.tab, 'Make the dashboard with a chart');
    await expect(chat.tab.getByText('Dashboard and chart done.', { exact: true })).toBeVisible({ timeout: 120_000 });
    await awaitCheckedTurnEnd(chat.tab);
    expect(agentRequests(stub).some((request) => JSON.stringify(request.body).includes('you launched is no longer running'))).toBe(true);

    await expect.poll(() => versionsOnDisk(chat.folder), { timeout: 30_000 }).toEqual([1]);
    expect(manifestTree(chat.folder, 1)).toEqual({ 'assets/chart.js': sha256('export const chart = 1;\n'), 'index.html': sha256(PAGE('final')) });
    expect(readManifest(chat.folder, 1)).toMatchObject({ source: 'agent', chatId: chat.chatId });
    await expect(pill(chat.shell, 1)).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('a stopped run records what it wrote before the stop', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const chat = await startChat(home, launch, stub);
    stub.replies.push(call('write', { path: chat.index, content: PAGE('partial') }), { chunks: ['Still working'], holdAfterFirst: new Promise<void>(() => {}) });
    await send(chat.tab, 'Make the dashboard');
    await expect(chat.tab.getByText('Still working')).toBeVisible({ timeout: 60_000 });
    await expect(tabStatus(chat.shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    expect(versionsOnDisk(chat.folder)).toEqual([]);
    // With an empty composer the send button is Stop while the run streams.
    await chat.tab.getByTestId('composer-send').click();
    await awaitCheckedTurnEnd(chat.tab);

    await expect.poll(() => versionsOnDisk(chat.folder), { timeout: 30_000 }).toEqual([1]);
    expect(manifestTree(chat.folder, 1)).toEqual({ 'index.html': sha256(PAGE('partial')) });
    await expect(pill(chat.shell, 1)).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('a shell command\'s write to the chat\'s own artifact is refused under YOLO, naming the tools that write it', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const chat = await startChat(home, launch, stub);
    await runTurn(chat, stub, 'Make the dashboard', [call('write', { path: chat.index, content: PAGE('v1') }), { chunks: ['Made it.'] }], 'Made it.');
    await expect.poll(() => versionsOnDisk(chat.folder), { timeout: 30_000 }).toEqual([1]);

    const source = path.join(os.tmpdir(), `damocles-e2e-shell-page-${process.pid}-${Date.now()}.html`);
    fs.writeFileSync(source, PAGE('from the shell'));
    try {
      // Forward slashes: the path reaches node's string literal through whichever shell runs the command.
      const command = `node -e "require('fs').copyFileSync('${source.replaceAll('\\', '/')}', '${chat.index.replaceAll('\\', '/')}')"`;
      await chat.tab.getByTestId('composer-yolo').click();
      await expect(chat.tab.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');
      await runTurn(chat, stub, 'Copy the page in with the shell', [call('bash', { command }), { chunks: ['Tried it.'] }], 'Tried it.');
    } finally {
      fs.rmSync(source, { force: true });
    }
    expect(lastToolResult(stub)).toContain("Only Write and Edit write an artifact's page, and only Write, Edit, GenerateImage and ImportAsset its assets");
    expect(fs.readFileSync(chat.index, 'utf8')).toBe(PAGE('v1'));
    expect(versionsOnDisk(chat.folder)).toEqual([1]);
  } finally {
    await stub.close();
  }
});

test('the cards show their versions; restore records unrecorded changes first, keeps state.json byte for byte and loses nothing', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const chat = await startChat(home, launch, stub);
    const { app, shell, tab } = chat;
    await setContentSize(app, 1900, 1000);
    await runTurn(chat, stub, 'Make the dashboard', [call('write', { path: chat.index, content: PAGE('v1') }), { chunks: ['Made it.'] }], 'Made it.');
    await expect(tab.getByText('Created artifact · v1', { exact: true })).toBeVisible();
    await runTurn(chat, stub, 'Bump the heading', [call('Edit', { file_path: chat.index, old_string: '>v1<', new_string: '>v2<' }), { chunks: ['Bumped it.'] }], 'Bumped it.');
    await expect(tab.getByText('Updated artifact', { exact: true })).toBeVisible();
    await expect(tab.getByTestId('artifact-card-version')).toHaveText('v2');
    await expect(tab.getByRole('button', { name: `Open ${TITLE} v2`, exact: true })).toBeVisible();
    await expect(pill(shell, 2)).toBeVisible();
    await expect.poll(() => heading(app)).toBe('v2');

    const stateFile = path.join(chat.folder, 'state.json');
    expect(await inArtifactView<string>(app, 'damocles.state.set("done", true).then(() => "saved")')).toBe('saved');
    await expect.poll(() => fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).done === true).toBe(true);
    const state = fs.readFileSync(stateFile);

    // A change no run recorded: another writer's edit between runs.
    const local = PAGE('local change');
    fs.writeFileSync(chat.index, local);
    await expect.poll(() => heading(app), { timeout: 15_000 }).toBe('local change');

    let before = await loadedAt(app);
    let overlay = await openHistory(chat, 2);
    await overlay.getByRole('button', { name: 'Restore v1', exact: true }).click();
    await expect(historyRow(overlay, 3)).toContainText('Changes before restore');
    await expect(historyRow(overlay, 4)).toContainText('Restored v1');
    await expect(pill(shell, 4)).toBeVisible();
    const popup = await popupPage(app, 30_000);
    await expect(popupToasts(popup).getByText('Restored v1 as v4', { exact: false })).toBeVisible();
    await closeHistory(chat, overlay);

    // The page reloaded with v1 and the state it saved; state.json did not change by a byte.
    await expect.poll(() => heading(app)).toBe('v1');
    expect(await loadedAt(app)).not.toBe(before);
    await expect.poll(() => done(app)).toBe('true');
    expect(fs.readFileSync(stateFile).equals(state)).toBe(true);
    expect(readManifest(chat.folder, 3)).toMatchObject({ source: 'unrecorded' });
    expect(readManifest(chat.folder, 4)).toMatchObject({ source: 'restore', restoredFrom: 1 });
    expect(manifestTree(chat.folder, 3)).toEqual({ 'index.html': sha256(local) });
    expect(storedObject(chat.folder, sha256(local)).toString()).toBe(local);

    // The unrecorded change comes back by restoring it.
    before = await loadedAt(app);
    overlay = await openHistory(chat, 4);
    await overlay.getByRole('button', { name: 'Restore v3', exact: true }).click();
    await expect(pill(shell, 5)).toBeVisible();
    await closeHistory(chat, overlay);
    expect(fs.readFileSync(chat.index, 'utf8')).toBe(local);
    await expect.poll(() => heading(app)).toBe('local change');
    expect(await loadedAt(app)).not.toBe(before);
    await expect.poll(() => done(app)).toBe('true');
    expect(fs.readFileSync(stateFile).equals(state)).toBe(true);
  } finally {
    await stub.close();
  }
});

test('Edit source opens index.html in a code tab; a save records "Your edit" and reloads the page', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const chat = await startChat(home, launch, stub);
    const { app, shell } = chat;
    await setContentSize(app, 1900, 1000);
    await runTurn(chat, stub, 'Make the dashboard', [call('write', { path: chat.index, content: PAGE('v1') }), { chunks: ['Made it.'] }], 'Made it.');
    await expect(pill(shell, 1)).toBeVisible();
    const before = await loadedAt(app);

    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Edit source', exact: true }).click();
    await expect(editorTab(shell, 'index.html')).toBeVisible();
    await editorShows(shell, '>v1</h1>');
    await replaceText(codeEditor(shell), PAGE('edited by hand'));
    await saveWithKeyboard(app);
    await expect.poll(() => fs.readFileSync(chat.index, 'utf8')).toBe(PAGE('edited by hand'));

    await expect.poll(() => versionsOnDisk(chat.folder), { timeout: 30_000 }).toEqual([1, 2]);
    expect(readManifest(chat.folder, 2)).toMatchObject({ source: 'user' });
    expect(manifestTree(chat.folder, 2)).toEqual({ 'index.html': sha256(PAGE('edited by hand')) });
    await artifactTabs(shell).click();
    await expect.poll(() => heading(app)).toBe('edited by hand');
    expect(await loadedAt(app)).not.toBe(before);
    const overlay = await openHistory(chat, 2);
    await expect(historyRow(overlay, 2)).toContainText('Your edit');
    await closeHistory(chat, overlay);
  } finally {
    await stub.close();
  }
});
