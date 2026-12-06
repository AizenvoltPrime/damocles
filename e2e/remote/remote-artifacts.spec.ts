import * as dns from 'node:dns/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { actionCallsRefilled, actionPage, artifactMeta, artifactPage, clickedCall, inArtifactPage, pastAllowProtection, settledCall } from '../desktop/support/artifacts';
import { createTestPki } from '../desktop/support/certs';
import { inAccounts, tokenSignIn } from '../desktop/support/forge';
import { CI_FIXTURES, secretsIn, startForgeStub } from '../desktop/support/forge-stub';
import { chatIdOf, selectChatPage } from '../desktop/support/fixtures';
import { sendPrompt } from '../desktop/support/loopback-agent';
import { agentRequests, call } from '../desktop/support/openai-stub';
import { readyOverlay } from '../desktop/support/overlay';
import { popupPage, popupToasts, shellPage } from '../desktop/support/shell';
import { chatRow, clickRowAction } from '../desktop/support/shell-ui';
import { awaitTurnEnd, sendAndAwaitEcho } from '../desktop/support/ui';
import { trustCa } from './support/credentials';
import { daemonPids, shutdownHostDaemon } from './support/daemon-teardown';
import { addHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { targetCoreLog, targetSessions } from './support/remote-runs';
import { HOST_FROM_CONTAINER, TARGET_USER } from './support/sshd';
import { newRemoteChat, startTargetStub } from './support/target-agent';

// A remote chat's artifact lives on the target: its core writes and watches the folder there, main reads the page over the
// wire, and while the connection is down the tab keeps the view's last frame under "Reconnecting to <host>…".

const APP = '/srv/app';
const ARTIFACTS = '/home/dev/.damocles/artifacts';
const PAGE = (heading: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Release dashboard</title></head><body><h1 id="heading">${heading}</h1></body></html>`;

interface ConnectionHooks {
  __damoclesE2e: { remote: { dropConnection(hostId: string): void; cutTransport(hostId: string, options: { hold: boolean }): void; releaseTransport(hostId: string): void; reconnectNow(authorityKey: string): void } };
}

// Closes the host's connection and fails every reconnect until releaseHost; one evaluate, so no attempt runs in between.
const dropHost = (app: ElectronApplication, hostId: string): Promise<void> => app.evaluate((_electron, id) => {
  const remote = (globalThis as unknown as ConnectionHooks).__damoclesE2e.remote;
  remote.dropConnection(id);
  remote.cutTransport(id, { hold: true });
}, hostId);
const releaseHost = (app: ElectronApplication, hostId: string): Promise<void> => app.evaluate((_electron, id) => {
  const remote = (globalThis as unknown as ConnectionHooks).__damoclesE2e.remote;
  remote.releaseTransport(id);
  remote.reconnectNow(`ssh+${id}`);
}, hostId);

const inPages = <T>(app: ElectronApplication, code: string): Promise<T[]> => app.evaluate(({ webContents }, script) => Promise.all(webContents.getAllWebContents()
  .filter((contents) => !contents.isDestroyed() && contents.getURL().startsWith('damocles-artifact:'))
  .map((contents) => contents.executeJavaScript(script, true) as Promise<T>)), code);
const heading = (app: ElectronApplication): Promise<string[]> => inPages<string>(app, 'document.getElementById("heading")?.textContent ?? ""');

test('a remote chat\'s artifact opens from the target, reloads after a change there, and keeps its last frame while reconnecting', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const tab = await newRemoteChat(app, key);
    await sendAndAwaitEcho(tab, 'hello');
    const chatId = await chatIdOf(app, tab);
    const folder = `${ARTIFACTS}/${chatId}/release-dashboard`;

    stub.replies.push(call('write', { path: `${folder}/index.html`, content: PAGE('On the target') }), { chunks: ['Made the dashboard.'] });
    await sendPrompt(tab, 'Show the release as a dashboard');
    await expect(tab.getByText('Made the dashboard.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(tab);
    await selectChatPage(app, tab);

    // One tab in the writing chat, naming the target's file; the page is read through the remote chat's core.
    const shell = await shellPage(app);
    const status = shell.getByTestId('artifact-tab');
    await expect(shell.locator('[data-testid="editor-tab"][data-kind="artifact"]')).toHaveCount(1);
    await expect(status).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect.poll(() => heading(app), { timeout: 60_000 }).toEqual(['On the target']);
    expect(await fixture.sh(`cat ${folder}/meta.json`, 'dev')).toContain('Release dashboard');
    await expect(shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('heading', { level: 1, name: 'Release dashboard' })).toBeAttached();

    // The run's version is recorded on the target, and the history's footer names the host it uses disk on.
    await expect.poll(() => fixture.sh(`ls ${folder}/versions`, 'dev'), { timeout: 30_000 }).toContain('v1.json');
    const overlay = await readyOverlay(app);
    await shell.getByRole('button', { name: 'v1, version history', exact: true }).click();
    const history = overlay.getByRole('dialog', { name: 'Version history', exact: true });
    await expect(history).toBeVisible();
    await expect(overlay.getByTestId('artifact-history-size')).toHaveText(/^History uses \d+(\.\d)? (bytes|KB|MB) on prod-1$/);
    await history.press('Escape');
    await expect(history).toBeHidden();

    // A change made on the target by another writer reloads the tab through the target core's watch.
    await fixture.sh(`cat > ${folder}/index.html`, 'dev', PAGE('Changed on the target'));
    await expect.poll(() => heading(app), { timeout: 60_000 }).toEqual(['Changed on the target']);

    // The page's saved state round-trips through the target's core into the target's state.json, and the size shows.
    expect(await inPages<unknown>(app, 'damocles.state.set("done", true).then(() => damocles.state.get("done"))')).toEqual([true]);
    await expect.poll(() => fixture.sh(`cat ${folder}/state.json 2>/dev/null || true`, 'dev'), { timeout: 30_000 }).toMatch(/"done":\s*true/);
    await expect(shell.getByTestId('artifact-state-size-value')).toHaveText('8 bytes');

    // The connection drops: the tab keeps the view's last frame, dimmed, under the reconnecting card.
    await dropHost(app, hostId);
    const [pid] = await daemonPids(fixture);
    await fixture.sh(`kill -KILL ${pid}`);
    await expect(status).toHaveAttribute('data-status', 'reconnecting', { timeout: 60_000 });
    await expect(shell.getByTestId('artifact-status').getByText('Reconnecting to prod-1…')).toBeVisible();
    await expect(shell.getByTestId('artifact-last-frame')).toBeVisible({ timeout: 30_000 });

    // Back, the page loads again from the target.
    await releaseHost(app, hostId);
    await expect(status).toHaveAttribute('data-status', 'ready', { timeout: 120_000 });
    await expect.poll(() => heading(app), { timeout: 60_000 }).toEqual(['Changed on the target']);
    // A daemon restarted on the target reads the state its predecessor wrote.
    expect(await inPages<unknown>(app, 'damocles.state.get("done")')).toEqual([true]);

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

// A chat id with no session file on the target: its artifact is a deleted chat's.
const DELETED_CHAT = '01900000-0000-7000-8000-00000000dead';
const onTarget = (folder: string): string => `test -d ${folder} && echo kept || echo gone`;

test('a remote project\'s gallery lists the target\'s artifacts; deleting a remote chat keeps or removes its folder there', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const shell = await shellPage(app);
    const ids: Record<string, string> = {};
    const startChat = async (title: string): Promise<Page> => {
      const tab = await newRemoteChat(app, key);
      await sendAndAwaitEcho(tab, `Start ${title}`);
      ids[title] = await chatIdOf(app, tab);
      expect(await shell.evaluate(([chatId, name]) => window.damoclesShell!.renameChat(chatId, name), [ids[title]!, title] as const)).toEqual({ ok: true });
      return tab;
    };
    await startChat('Release planning');
    await startChat('Flaky test triage');

    // The artifacts live on the target, written there as its core leaves them.
    const project = { key: APP, path: APP, name: 'app' };
    const seeds = [
      { chatId: ids['Release planning']!, name: 'release-dashboard', title: 'Release dashboard' },
      { chatId: ids['Release planning']!, name: 'bundle-size-report', title: 'Bundle size report' },
      { chatId: ids['Flaky test triage']!, name: 'ci-heatmap', title: 'CI heatmap' },
      { chatId: DELETED_CHAT, name: 'dependency-graph', title: 'Dependency graph' },
    ];
    for (const [index, seed] of seeds.entries()) {
      const folder = `${ARTIFACTS}/${seed.chatId}/${seed.name}`;
      await fixture.sh(`mkdir -p ${folder} && cat > ${folder}/index.html`, 'dev', artifactPage(seed.title));
      await fixture.sh(`cat > ${folder}/meta.json`, 'dev', artifactMeta(project, seed.chatId, seed.title, new Date(Date.now() - index * 3_600_000)));
    }

    // A chat started after them lists all four through the remote core, in the panel and in the gallery tab.
    const tab = await startChat('Onboarding docs');
    await tab.getByRole('button', { name: 'Artifacts 4', exact: true }).click();
    const panel = tab.getByRole('dialog', { name: 'Artifacts in app', exact: true });
    for (const title of ['Release dashboard', 'Bundle size report', 'CI heatmap']) await expect(panel.getByRole('button', { name: `More for ${title}`, exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Dependency graph', exact: true })).toHaveAccessibleDescription(/deleted chat/);
    await panel.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
    const grid = shell.getByTestId('artifact-gallery');
    await expect(grid.getByRole('button', { name: /^More for / })).toHaveCount(4, { timeout: 60_000 });

    // Unchecked, the chat goes and its folder stays on the target, shown as a deleted chat's.
    const overlay = await readyOverlay(app);
    const deleteRow = async (title: string): Promise<void> => {
      await clickRowAction(shell, ids[title]!, 'delete');
    };
    await deleteRow('Release planning');
    await expect(overlay.getByLabel('Also delete its 2 artifacts', { exact: true })).not.toBeChecked();
    await overlay.getByRole('button', { name: 'Delete', exact: true }).click();
    const popup = await popupPage(app, 60_000);
    await expect(popup.getByText('Deleted Release planning. Its 2 artifacts are in the gallery.', { exact: true })).toBeVisible();
    await expect(chatRow(shell, ids['Release planning']!)).toHaveCount(0);
    expect(await fixture.sh(onTarget(`${ARTIFACTS}/${ids['Release planning']}`), 'dev')).toContain('kept');
    // Nothing changed under artifacts/, so no list event follows; the panel reads the list again as it opens.
    await tab.getByRole('button', { name: 'Artifacts 4', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'Release dashboard', exact: true })).toHaveAccessibleDescription(/deleted chat/);
    await panel.getByLabel('Search artifacts', { exact: true }).press('Escape');
    await expect(panel).toBeHidden();

    // Checked, only that chat's folder goes from the target.
    await deleteRow('Flaky test triage');
    await overlay.getByLabel('Also delete its artifact', { exact: true }).click();
    await overlay.getByRole('button', { name: 'Delete chat and 1 artifact', exact: true }).click();
    await expect(popup.getByText('Deleted Flaky test triage and its artifact.', { exact: true })).toBeVisible();
    await expect.poll(() => fixture.sh(onTarget(`${ARTIFACTS}/${ids['Flaky test triage']}`), 'dev'), { timeout: 60_000 }).toContain('gone');
    expect(await fixture.sh(onTarget(`${ARTIFACTS}/${ids['Release planning']}`), 'dev')).toContain('kept');
    expect(await fixture.sh(onTarget(`${ARTIFACTS}/${DELETED_CHAT}`), 'dev')).toContain('kept');
    await expect(grid.getByRole('button', { name: 'More for CI heatmap', exact: true })).toBeHidden();

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test('a remote chat\'s artifact exports to this computer and a bundle from this computer imports into a remote chat, both in chunks', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const shell = await shellPage(app);
    const source = await newRemoteChat(app, key);
    await sendAndAwaitEcho(source, 'hello');
    const sourceId = await chatIdOf(app, source);
    const folder = `${ARTIFACTS}/${sourceId}/release-dashboard`;

    // An asset of incompressible bytes past one 8 MiB chunk, so the bundle crosses the wire in more than one chunk each way.
    await fixture.sh(`mkdir -p ${folder}/assets && head -c 9437184 /dev/urandom > ${folder}/assets/noise.bin`, 'dev');
    stub.replies.push(call('write', { path: `${folder}/index.html`, content: PAGE('On the target') }), { chunks: ['Made the dashboard.'] });
    await sendPrompt(source, 'Show the release as a dashboard');
    await expect(source.getByText('Made the dashboard.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(source);
    await selectChatPage(app, source);
    await expect.poll(() => fixture.sh(`ls ${folder}/versions`, 'dev'), { timeout: 30_000 }).toContain('v1.json');
    const status = shell.getByTestId('artifact-tab');
    await expect(status).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });

    // Export: the target's core builds the bundle, main pulls it in chunks and writes it here after the Save dialog's answer.
    const file = path.join(home.root, 'release-dashboard.damocles-artifact');
    await app.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: target })) as typeof dialog.showSaveDialog;
      dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [target] })) as typeof dialog.showOpenDialog;
    }, file);
    const overlay = await readyOverlay(app);
    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Export', exact: true }).click();
    const exporting = overlay.getByRole('dialog', { name: 'Export Release dashboard', exact: true });
    await expect(exporting).toBeVisible();
    await exporting.getByRole('button', { name: 'Export bundle…', exact: true }).click();
    const popup = await popupPage(app, 60_000);
    await expect(popupToasts(popup).getByText('Exported Release dashboard to release-dashboard.damocles-artifact.', { exact: true })).toBeVisible({ timeout: 120_000 });
    expect(fs.statSync(file).size).toBeGreaterThan(8 * 1024 * 1024);
    const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
    expect(Buffer.from(entries['files/assets/noise.bin']!).length).toBe(9437184);

    // Import into another remote chat: main sends the file in chunks, the target's core prepares and commits it there.
    const target = await newRemoteChat(app, key);
    await sendAndAwaitEcho(target, 'Start planning');
    const targetId = await chatIdOf(app, target);
    expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [targetId, 'Release planning'] as const)).toEqual({ ok: true });
    await target.getByRole('button', { name: /^Artifacts/ }).click();
    await target.getByRole('button', { name: 'Import', exact: true }).click();
    const summary = overlay.getByRole('dialog', { name: 'Import artifact', exact: true });
    await expect(summary).toBeVisible({ timeout: 120_000 });
    await expect(summary.getByText(new RegExp(`^Saved to artifacts/${targetId.slice(0, 8)}…/release-dashboard-[0-9a-f]{8}/$`))).toBeVisible();
    await summary.getByRole('button', { name: 'Import into Release planning', exact: true }).click();
    await expect(popupToasts(popup).getByText('Imported Release dashboard into Release planning.', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    const landed = (await fixture.sh(`ls ${ARTIFACTS}/${targetId}`, 'dev')).trim();
    expect(landed).toMatch(/^release-dashboard-[0-9a-f]{8}$/);
    const meta = JSON.parse(await fixture.sh(`cat ${ARTIFACTS}/${targetId}/${landed}/meta.json`, 'dev')) as { imported?: { file: string }; grants: unknown[] };
    expect(meta.imported?.file).toBe('release-dashboard.damocles-artifact');
    expect(meta.grants).toEqual([]);
    expect((await fixture.sh(`wc -c < ${ARTIFACTS}/${targetId}/${landed}/assets/noise.bin`, 'dev')).trim()).toBe('9437184');
    expect((await fixture.sh(`ls ${ARTIFACTS}/${targetId}/${landed}/versions`, 'dev')).split(/\s+/).filter((name) => name.endsWith('.json')).sort()).toEqual(['v1.json', 'v2.json']);

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

const THROWING = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Release dashboard</title></head><body><main><h1 id="heading">Rows</h1></main><script>console.error("remote-logged"); throw new Error("remote-thrown");</script></body></html>';

test('a remote chat\'s pages are checked in this app at the end of its run, and Fix with agent sends a later error to the target\'s chat', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const tab = await newRemoteChat(app, key);
    await sendAndAwaitEcho(tab, 'hello');
    const chatId = await chatIdOf(app, tab);
    const index = `${ARTIFACTS}/${chatId}/release-dashboard/index.html`;

    // The target's core asks this app, its work client, to load the page; the lines reach the agent on the target as check 1.
    stub.replies.push(
      call('write', { path: index, content: THROWING }),
      { chunks: ['Made the dashboard.'] },
      call('write', { path: index, content: PAGE('Fixed') }),
      { chunks: ['Fixed the dashboard.'] },
    );
    await sendPrompt(tab, 'Show the release as a dashboard');
    await expect(tab.getByText('Fixed the dashboard.')).toBeVisible({ timeout: 180_000 });
    await awaitTurnEnd(tab);
    const bodies = agentRequests(stub).map((request) => JSON.stringify(request.body));
    const draft = bodies.find((body) => body.includes('as check 1 of 2'));
    expect(draft).toContain('remote-logged');
    expect(draft).toContain('remote-thrown');
    expect(bodies.some((body) => body.includes('as check 2 of 2'))).toBe(false);
    await expect(tab.getByText('2 console errors sent back to the agent (check 1 of 2)', { exact: true })).toBeVisible();
    await expect(tab.getByText('Release dashboard loaded with no console errors', { exact: true })).toBeVisible();

    // A later error in the open tab goes to the target's chat as its own user message.
    await selectChatPage(app, tab);
    const shell = await shellPage(app);
    await expect(shell.getByTestId('artifact-tab')).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await inPages<string>(app, 'setTimeout(() => { throw new Error("remote-late"); }); "thrown"');
    await expect(shell.getByTestId('artifact-errors')).toBeVisible({ timeout: 30_000 });
    stub.replies.push({ chunks: ['Looking at the error.'] });
    await shell.getByRole('button', { name: 'Fix with agent', exact: true }).click();
    await expect(tab.getByText('Looking at the error.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(tab);
    const prompt = JSON.stringify(agentRequests(stub).at(-1)!.body);
    expect(prompt).toContain('remote-late');
    expect(prompt).toContain('threw these errors in its tab after it loaded');
    await expect(shell.getByTestId('artifact-errors')).toBeHidden();

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test('a remote chat\'s page sends to the target\'s chat after a click, and its model call asks here, runs on the target and bills there', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  // A page's model call carries core's system prompt for page calls and no tools.
  stub.route = (request) => (JSON.stringify(request.body).includes('You answer one request from an HTML page the user opened in Damocles.') ? { chunks: ['Three ', 'releases ', 'shipped.'] } : undefined);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const tab = await newRemoteChat(app, key);
    await sendAndAwaitEcho(tab, 'hello');
    const chatId = await chatIdOf(app, tab);
    const folder = `${ARTIFACTS}/${chatId}/release-dashboard`;

    stub.replies.push(call('write', { path: `${folder}/index.html`, content: actionPage('Release dashboard') }), { chunks: ['Made the dashboard.'] });
    await sendPrompt(tab, 'Show the release as a dashboard');
    await expect(tab.getByText('Made the dashboard.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(tab);
    await selectChatPage(app, tab);
    const shell = await shellPage(app);
    await expect(shell.getByTestId('artifact-tab')).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect.poll(() => inArtifactPage<string>(app, 'Release dashboard', 'document.getElementById("heading")?.textContent ?? ""'), { timeout: 60_000 }).toBe('Release dashboard');

    // Send to chat: the target's chat gets the text as its own user message under core's first line.
    stub.replies.push({ chunks: ['Added the chart.'] });
    await clickedCall(app, 'Release dashboard', 'send', 'damocles.chat.send("Add a burndown chart")');
    expect(await settledCall(app, 'Release dashboard', 'send')).toEqual({ value: null });
    await expect(tab.getByText('Added the chart.', { exact: true })).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(tab);
    const prompt = JSON.stringify(agentRequests(stub).at(-1)!.body);
    expect(prompt).toContain('From the artifact \\"Release dashboard\\" (');
    expect(prompt).toContain('Add a burndown chart');

    // A model call asks in this app's tab; Allow runs it on the target, which writes the grant and the ledger line there.
    const bar = shell.getByRole('alertdialog', { name: 'This page wants to ask the model.', exact: true });
    await actionCallsRefilled();
    await clickedCall(app, 'Release dashboard', 'model', 'damocles.model.complete({ prompt: "How many releases shipped?" })');
    await expect(bar).toBeVisible({ timeout: 60_000 });
    await expect(bar.getByRole('button', { name: 'Deny', exact: true })).toBeFocused();
    await pastAllowProtection();
    await bar.getByRole('button', { name: 'Allow', exact: true }).click();
    expect(await settledCall(app, 'Release dashboard', 'model', 120_000)).toEqual({ value: 'Three releases shipped.' });
    await expect(bar).toBeHidden();
    await expect(tab.getByText('Allowed model calls for Release dashboard · from the artifact tab', { exact: true })).toBeVisible();
    expect(JSON.parse(await fixture.sh(`cat ${folder}/meta.json`, 'dev'))).toMatchObject({ grants: [{ kind: 'model' }] });
    await expect.poll(async () => (await fixture.sh('cat /home/dev/.damocles/usage/subcalls.jsonl 2>/dev/null || true', 'dev')).split('\n').filter((line) => line.includes('"purpose":"artifact-model"')).length, { timeout: 30_000 }).toBe(1);

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

const BOARD = 'Issue board';
// A page that reads the project's issues as it loads, into window.__results.load as actionPage's slots hold outcomes.
const BOARD_PAGE = [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${BOARD}</title></head>`,
  `<body><h1 id="heading">${BOARD}</h1>`,
  '<script>',
  'window.__results = { load: "pending" };',
  'Promise.resolve().then(() => damocles.tools.call("ForgeIssues", {})).then((value) => { window.__results.load = { value: value ?? null }; }, (error) => { window.__results.load = { error: String(error && error.message) }; });',
  '</script>',
  '</body></html>',
  '',
].join('\n');
const GITLAB_TOKEN = 'glpat-stubAlexiosSApi000000008';
const WORK_TOKEN = 'glpat-stubWorkAlexiosApi000001';

// as forge-tools-remote.spec.ts: where this computer's core and the target both reach the forge stub
async function forgeStubAddress(): Promise<string> {
  if (process.platform !== 'linux') return '0.0.0.0';
  return (await dns.lookup(HOST_FROM_CONTAINER)).address;
}

test('a remote chat\'s page reads GitLab issues through this computer\'s account after the bar here, again on reload, a refused read raises no notice here, and no token reaches the target', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  const pki = createTestPki([HOST_FROM_CONTAINER, 'localhost']);
  const caFile = path.join(home.root, 'forge-test-ca.pem');
  fs.writeFileSync(caFile, pki.caCertPem);
  const forge = await startForgeStub({ cert: pki.leafCertPem, key: pki.leafKeyPem, ca: pki.caCertPem, listenAddress: await forgeStubAddress(), publicHost: HOST_FROM_CONTAINER });
  try {
    await trustCa(fixture, pki.caCertPem);
    await fixture.sh([
      `git init -q -b main ${APP}`,
      `git -C ${APP} remote add origin '${forge.gitlab.webUrl}/alexios-s/damocles.git'`,
    ].join(' && '), TARGET_USER);
    const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_HOOKS: '1', DAMOCLES_E2E_FORGE_SERVERS: forge.e2eServersEnv(), NODE_EXTRA_CA_CERTS: caFile } });
    // one account on the server, so the read resolves it without asking
    await inAccounts(app, (overlay) => tokenSignIn(overlay, 'gitlab.com', GITLAB_TOKEN, 'alexios-s'));
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const tab = await newRemoteChat(app, key);
    await sendAndAwaitEcho(tab, 'hello');
    const chatId = await chatIdOf(app, tab);
    const folder = `${ARTIFACTS}/${chatId}/issue-board`;

    stub.replies.push(call('write', { path: `${folder}/index.html`, content: BOARD_PAGE }), { chunks: ['Made the board.'] });
    await sendPrompt(tab, 'Show the open issues as a board');
    await expect(tab.getByText('Made the board.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(tab);
    await selectChatPage(app, tab);
    const shell = await shellPage(app);

    // The bar asks in this app's tab; Allow reads through user.forge with this computer's token and stores the grant there.
    const issueReads = (): number => forge.gitlab.requests.filter((request) => request.authorized && request.path.endsWith('/issues')).length;
    const ask = shell.getByRole('alertdialog', { name: 'This page wants to read GitLab issues (ForgeIssues).', exact: true });
    await expect(ask).toBeVisible({ timeout: 60_000 });
    await expect(ask.getByRole('button', { name: 'Deny', exact: true })).toBeFocused();
    expect(issueReads()).toBe(0);
    await pastAllowProtection();
    await ask.getByRole('button', { name: 'Allow', exact: true }).click();
    expect(JSON.stringify(await settledCall(app, BOARD, 'load', 120_000))).toContain(CI_FIXTURES.issue.title);
    await expect(ask).toBeHidden();
    expect(issueReads()).toBeGreaterThan(0);
    expect(forge.gitlab.requests.filter((request) => request.authorized && request.path.endsWith('/issues')).every((request) => request.credential === GITLAB_TOKEN)).toBe(true);
    expect(JSON.parse(await fixture.sh(`cat ${folder}/meta.json`, 'dev'))).toMatchObject({ grants: [{ kind: 'tool', name: 'ForgeIssues' }] });

    // Reload: the page reads again with no bar.
    const reads = issueReads();
    const before = await inArtifactPage<number>(app, BOARD, 'performance.timeOrigin');
    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Reload', exact: true }).click();
    await expect.poll(() => inArtifactPage<number>(app, BOARD, 'performance.timeOrigin'), { timeout: 60_000 }).not.toBe(before);
    expect(JSON.stringify(await settledCall(app, BOARD, 'load', 120_000))).toContain(CI_FIXTURES.issue.title);
    await expect(ask).toBeHidden();
    expect(issueReads()).toBeGreaterThan(reads);

    // A second account that can reach the project leaves the read without one: the page gets the refusal as its answer, and
    // this computer, which relayed it, shows no refused notice in the chat.
    // Settings opens on the remote chat's host scope; sign-ins live on the User tab.
    await inAccounts(app, async (overlay) => {
      await overlay.getByTestId('settings-scope-user').click();
      await tokenSignIn(overlay, 'gitlab.com', WORK_TOKEN, 'work-alexios');
    });
    const refusedReads = issueReads();
    const signedIn = await inArtifactPage<number>(app, BOARD, 'performance.timeOrigin');
    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Reload', exact: true }).click();
    await expect.poll(() => inArtifactPage<number>(app, BOARD, 'performance.timeOrigin'), { timeout: 60_000 }).not.toBe(signedIn);
    expect(await settledCall(app, BOARD, 'load', 120_000)).toEqual({ error: expect.stringContaining('could not tell which gitlab.com account') as unknown as string });
    // the daemon's core would post a notice before the page's answer; the wait lets one that arrives late show
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await expect(tab.getByTestId('forge-refused-notice')).toHaveCount(0);
    await expect(ask).toBeHidden();
    expect(issueReads()).toBe(refusedReads);

    // No token on the target: its sessions, its core's log and the meta.json core wrote.
    const secrets = [GITLAB_TOKEN, WORK_TOKEN, ...forge.gitlab.issuedSecrets()];
    for (const [where, text] of Object.entries({ sessions: await targetSessions(fixture), core: await targetCoreLog(fixture), meta: await fixture.sh(`cat ${folder}/meta.json`, 'dev') })) {
      expect(secretsIn(text, secrets), where).toEqual([]);
    }

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await forge.close();
    await stub.close();
  }
});
