import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { PDFDocument } from '@cantoo/pdf-lib';
import { activeTab, editorShows, openInEditor, quickOpen, quickPick } from '../desktop/support/editor';
import { fixture, inViewer, mediaEvent, VIEWER_SCHEME, viewerPage, viewerViews } from '../desktop/support/media';
import { formPdf, largePdf, TENANT_FIELD } from '../desktop/support/pdf-fixtures';
import { toolbarAction } from '../desktop/support/pdf-view';
import { popupPage, popupToasts, shellPage } from '../desktop/support/shell';
import { answerSaveDialogs, saveDialogDefaults } from '../desktop/support/ui';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { test as flakyTest, type ProxiedHost } from './support/flaky';
import { CURRENT_PACKAGE, daemonFeatures, daemonVersions, installOlderServer, OLD } from './support/older-server';
import { addHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { TARGET_HOME, type SshdFixture } from './support/sshd';

// An SSH host's video plays in a media tab from the host, read in byte ranges: a project's over files.readFileRange, one
// outside every project over files.readOutsideRange. A host whose server reads no such ranges asks for a server update in the tab.
// A PDF's Save a copy writes to this computer only, streamed from the host.

const APP = '/srv/app';
const OUTSIDE = `${TARGET_HOME}/outside`;
const OUTSIDE_CLIP = `${OUTSIDE}/clip.mp4`;
// remote-workspace.ts RANGED_READS_FEATURE: the host answers files.readFileRange with what a viewer pins
const RANGED_READS = 'files.readFileRange.resolvedPath';
// remote-workspace.ts OUTSIDE_RANGED_READS_FEATURE
const OUTSIDE_RANGED_READS = 'files.readOutsideRange';

async function writeClip(fixtureHost: SshdFixture): Promise<void> {
  await fixtureHost.sh(`mkdir -p ${APP}/media && base64 -d > ${APP}/media/clip.mp4`, 'dev', fixture('landscape.mp4').toString('base64'));
}

async function writeOutsideClip(fixtureHost: SshdFixture): Promise<void> {
  await fixtureHost.sh(`mkdir -p ${OUTSIDE} && base64 -d > ${OUTSIDE_CLIP}`, 'dev', fixture('landscape.mp4').toString('base64'));
}

// Quick Open resolves a typed absolute path on the selected project's host; its first row is that file, which Enter opens.
async function openTypedPath(app: ElectronApplication, target: string): Promise<void> {
  const overlay = await quickOpen(app, target);
  await expect(quickPick(overlay).getByTestId('quick-pick-item').first()).toContainText(target.split('/').at(-1)!);
  await overlay.getByTestId('quick-pick-input').press('Enter');
}

test('an SSH project\'s video plays and seeks from the host', { tag: SSH_TAG }, async ({ foreground: _foreground, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const host = await sshd('prod-1');
  await writeClip(host);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  const projectKey = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const shell = await shellPage(app);

  expect(await openInEditor(app, { projectKey, relativePath: 'media/clip.mp4' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('ready');
  expect((await activeTab(app))?.viewer).toMatchObject({ media: 'video', width: 320, height: 180, durationMs: 10_000, hostName: 'prod-1' });
  await expect(shell.getByTestId('media-viewer-meta')).toHaveText(/^320 × 180 · 00:00:10 · /);
  await expect((await viewerPage(app)).getByLabel('Video: clip.mp4', { exact: true })).toBeVisible();
  await mediaEvent(app, 'playing', 'await document.querySelector("video").play();');
  await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 9;');
  expect(await inViewer<number>(app, 'document.querySelector("video").currentTime')).toBeCloseTo(9, 0);

  await shutdownHostDaemon(app, hostId, host);
});

test('a video outside every project of a host opens from its typed path and plays and seeks from the host', { tag: SSH_TAG }, async ({ foreground: _foreground, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const host = await sshd('prod-1');
  await writeOutsideClip(host);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const shell = await shellPage(app);

  await openTypedPath(app, OUTSIDE_CLIP);
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('ready');
  expect(await activeTab(app)).toMatchObject({ kind: 'media', title: 'clip.mp4', host: `ssh+${hostId}` });
  expect((await activeTab(app))?.viewer).toMatchObject({ media: 'video', width: 320, height: 180, durationMs: 10_000, hostName: 'prod-1' });
  await expect(shell.getByTestId('media-viewer-meta')).toHaveText(/^320 × 180 · 00:00:10 · /);
  await expect(shell.getByTestId('editor-open-anyway')).toHaveCount(0);
  await expect((await viewerPage(app)).getByLabel('Video: clip.mp4', { exact: true })).toBeVisible();
  await mediaEvent(app, 'playing', 'await document.querySelector("video").play();');
  await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 9;');
  expect(await inViewer<number>(app, 'document.querySelector("video").currentTime')).toBeCloseTo(9, 0);

  await shutdownHostDaemon(app, hostId, host);
});

test('a video outside every project of a host whose server reads no outside ranges asks for a server update, while its text files outside still open', { tag: SSH_TAG }, async ({ foreground: _foreground, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const host = await sshd('prod-1');
  // this tree's package as an older build whose daemon does not list outside ranged reads
  await installOlderServer(host, CURRENT_PACKAGE, { version: OLD, withoutFeature: OUTSIDE_RANGED_READS });
  await writeOutsideClip(host);
  await host.sh(`printf 'outside notes\\n' > ${OUTSIDE}/notes.txt`, 'dev');
  const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_APP_VERSION: OLD } });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  expect(await daemonVersions(host)).toEqual([OLD]);
  expect(await daemonFeatures(host, OLD)).not.toContain(OUTSIDE_RANGED_READS);
  const shell = await shellPage(app);

  await openTypedPath(app, OUTSIDE_CLIP);
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('oldServer');
  expect(await activeTab(app)).toMatchObject({ kind: 'media', title: 'clip.mp4' });
  await expect(shell.getByTestId('editor-offline')).toHaveText('Update the Damocles server on prod-1 to preview media.');
  await expect(shell.getByTestId('editor-reconnect')).toHaveCount(0);
  await expect(shell.getByTestId('editor-open-anyway')).toHaveCount(0);
  expect((await viewerViews(app)).filter((view) => view.visible)).toEqual([]);

  // the server still opens a text file outside its projects, which reads whole
  await openTypedPath(app, `${OUTSIDE}/notes.txt`);
  await expect.poll(async () => (await activeTab(app))?.kind, { timeout: 60_000 }).toBe('code');
  await editorShows(shell, 'outside notes');

  await shutdownHostDaemon(app, hostId, host);
});

test('a video and a PDF on a host whose server reads no ranges ask for a server update, with nothing to retry', { tag: SSH_TAG }, async ({ foreground: _foreground, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const host = await sshd('prod-1');
  // this tree's package as an older build whose daemon does not list ranged reads
  await installOlderServer(host, CURRENT_PACKAGE, { version: OLD, withoutFeature: RANGED_READS });
  await writeClip(host);
  await host.sh(`mkdir -p ${APP}/docs && base64 -d > ${APP}/docs/form.pdf`, 'dev', (await formPdf()).toString('base64'));
  const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_APP_VERSION: OLD } });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  const projectKey = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  expect(await daemonVersions(host)).toEqual([OLD]);
  expect(await daemonFeatures(host, OLD)).not.toContain(RANGED_READS);
  const shell = await shellPage(app);

  expect(await openInEditor(app, { projectKey, relativePath: 'media/clip.mp4' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('oldServer');
  await expect(shell.getByTestId('editor-offline')).toHaveText('Update the Damocles server on prod-1 to preview media.');
  await expect(shell.getByTestId('editor-reconnect')).toHaveCount(0);
  await expect(shell.getByTestId('editor-open-anyway')).toHaveCount(0);
  expect((await viewerViews(app)).filter((view) => view.visible)).toEqual([]);

  expect(await openInEditor(app, { projectKey, relativePath: 'docs/form.pdf' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('oldServer');
  expect(await activeTab(app)).toMatchObject({ kind: 'pdf', title: 'form.pdf' });
  await expect(shell.getByTestId('editor-offline')).toHaveText('Update the Damocles server on prod-1 to preview PDFs.');
  await expect(shell.getByTestId('editor-reconnect')).toHaveCount(0);
  await expect(shell.getByTestId('pdf-toolbar')).toHaveCount(0);
  expect((await viewerViews(app)).filter((view) => view.visible)).toEqual([]);

  await shutdownHostDaemon(app, hostId, host);
});

// The bytes each viewer view asked /file for, summed from the Range of each request, as the view's own DevTools sees them.
async function countViewerReads(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ app: electronApp }, scheme) => {
    const g = globalThis as unknown as { __e2eViewerBytes: number };
    g.__e2eViewerBytes = 0;
    electronApp.on('web-contents-created', (_event, contents) => {
      // the page's first navigation, before its script can ask for /file
      contents.on('did-start-navigation', (details) => {
        if (!details.url.startsWith(scheme) || contents.debugger.isAttached()) return;
        contents.debugger.attach('1.3');
        contents.debugger.on('message', (_message, method, params: { request?: { url: string; headers: Record<string, string> } }) => {
          if (method !== 'Network.requestWillBeSent' || !params.request?.url.endsWith('/file')) return;
          const range = /^bytes=(\d+)-(\d+)$/.exec(params.request.headers['Range'] ?? '');
          if (range) g.__e2eViewerBytes += Number(range[2]) - Number(range[1]) + 1;
        });
        void contents.debugger.sendCommand('Network.enable');
      });
    });
  }, VIEWER_SCHEME);
}

test('the first page of a large PDF on an SSH host shows after reading under a tenth of its bytes', { tag: SSH_TAG }, async ({ foreground: _foreground, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const host = await sshd('prod-1');
  const large = await largePdf(80, 250_000);
  await host.sh(`mkdir -p ${APP}/docs && base64 -d > ${APP}/docs/large.pdf`, 'dev', large.toString('base64'));
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await countViewerReads(app);
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  const projectKey = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);

  expect(await openInEditor(app, { projectKey, relativePath: 'docs/large.pdf' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('ready');
  expect((await activeTab(app))?.viewer).toMatchObject({ kind: 'pdf', page: 1, pages: 80, hostName: 'prod-1' });
  await expect.poll(() => inViewer<boolean>(app, 'document.querySelector(\'.page[data-page-number="1"] canvas\') !== null && document.querySelector(\'.page[data-page-number="1"]\').dataset.loaded === "true"'), { timeout: 60_000 }).toBe(true);
  const read = await app.evaluate(() => (globalThis as unknown as { __e2eViewerBytes: number }).__e2eViewerBytes);
  expect(read).toBeGreaterThan(0);
  expect(read).toBeLessThan(large.length / 10);

  await shutdownHostDaemon(app, hostId, host);
});

flakyTest('a remote PDF\'s Save a copy on this computer… shows the band counting MB copied from the host, Cancel leaves no file, and a host lost mid-copy ends in the danger toast whose Try Again saves it', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  flakyTest.setTimeout(900_000);
  const host: ProxiedHost = await proxied('prod-1');
  const large = await largePdf(80, 250_000);
  await host.fixture.sh(`mkdir -p ${APP}/docs && base64 -d > ${APP}/docs/large.pdf`, 'dev', large.toString('base64'));
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  const projectKey = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey, relativePath: 'docs/large.pdf' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('ready');

  // The copy goes to a folder on this computer, never beside the original on the host.
  const copies = path.join(home.root, 'copies');
  fs.mkdirSync(copies);
  const target = path.join(copies, 'large copy.pdf');
  const band = shell.getByTestId('pdf-viewer-band');
  const left = (): string[] => fs.readdirSync(copies);

  // slow every chunk, so the copy still runs when it is cancelled
  host.proxy.delay(40);
  await answerSaveDialogs(app, [target]);
  await toolbarAction(app, shell, 'Save a copy on this computer…');
  await expect(band).toBeVisible({ timeout: 60_000 });
  await expect(band).toContainText('Saving a copy to this computer…');
  await expect(shell.getByTestId('pdf-viewer-band-count')).toHaveText(/^\d+ of \d+\u00a0MB copied from prod-1$/);
  await expect(shell.getByTestId('pdf-save-copy')).toHaveAttribute('aria-disabled', 'true');
  expect((await saveDialogDefaults(app)).map((file) => path.basename(file))).toEqual(['large copy.pdf']);
  await band.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(band).toBeHidden();
  await expect.poll(async () => (await activeTab(app))?.viewer).not.toHaveProperty('copy');
  expect(left()).toEqual([]);

  // the host goes away while the copy runs: the danger toast, no file, and Try Again once it is back
  await answerSaveDialogs(app, [target, target]);
  await toolbarAction(app, shell, 'Save a copy on this computer…');
  await expect(band).toBeVisible({ timeout: 60_000 });
  host.proxy.refuse();
  const popup = await popupPage(app, 120_000);
  const failed = popupToasts(popup).filter({ hasText: 'Couldn\'t save a copy of large.pdf' });
  await expect(failed).toBeVisible({ timeout: 240_000 });
  await expect(failed).toContainText('prod-1 went offline before large.pdf was copied, so no copy was saved.');
  expect(left()).toEqual([]);
  host.proxy.restore();
  host.proxy.delay(0);
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 240_000 }).toBe('ready');
  await failed.getByRole('button', { name: 'Try Again', exact: true }).click();
  await expect(popupToasts(popup).filter({ hasText: 'Saved a copy of large.pdf' })).toBeVisible({ timeout: 240_000 });
  expect(fs.readFileSync(target).equals(large)).toBe(true);
  expect(left()).toEqual(['large copy.pdf']);
  fs.rmSync(target);

  await shutdownHostDaemon(app, hostId, host.fixture);
});

flakyTest('a remote filled PDF whose host drops while its copy loads keeps its fields, says why in the danger toast, and Try Again saves the copy once the host is back', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  flakyTest.setTimeout(900_000);
  const host: ProxiedHost = await proxied('prod-1');
  const large = await largePdf(80, 250_000, { form: true });
  await host.fixture.sh(`mkdir -p ${APP}/docs && base64 -d > ${APP}/docs/lease.pdf`, 'dev', large.toString('base64'));
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  const projectKey = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey, relativePath: 'docs/lease.pdf' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('ready');
  await expect.poll(() => inViewer<boolean>(app, 'document.querySelector(\'.page[data-page-number="1"] .annotationLayer:not([hidden])\') !== null'), { timeout: 60_000 }).toBe(true);

  // slow every chunk, so the original is still being kept and the copy still loading when the host goes
  host.proxy.delay(40);
  await (await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true }).fill('Maria Papadopoulou');
  await expect(shell.getByText('Filled fields are kept only in a copy.', { exact: true })).toBeVisible();
  await expect(shell.getByText('The copy is saved on this computer; the original on prod-1 never changes.', { exact: true })).toBeVisible();
  const copies = path.join(home.root, 'copies');
  fs.mkdirSync(copies);
  const target = path.join(copies, 'lease (filled).pdf');
  await answerSaveDialogs(app, [target, target]);
  await shell.getByRole('button', { name: 'Save a Copy…', exact: true }).click();
  const band = shell.getByTestId('pdf-viewer-band');
  await expect(band).toHaveAttribute('data-phase', 'loading', { timeout: 60_000 });
  await expect(shell.getByTestId('pdf-viewer-band-count')).toHaveText(/^\d+ of \d+\u00a0MB loaded from prod-1$/);
  expect((await saveDialogDefaults(app)).map((file) => path.basename(file))).toEqual(['lease (filled).pdf']);

  host.proxy.refuse();
  const popup = await popupPage(app, 120_000);
  const failed = popupToasts(popup).filter({ hasText: 'Couldn\'t save a copy of lease.pdf' });
  await expect(failed).toBeVisible({ timeout: 240_000 });
  await expect(failed).toContainText('prod-1 went offline before the rest of lease.pdf loaded, so no copy was saved.');
  expect(fs.existsSync(target)).toBe(false);
  expect((await activeTab(app))?.viewer).toMatchObject({ filled: true });

  host.proxy.restore();
  host.proxy.delay(0);
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 240_000 }).toBe('ready');
  await expect((await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true })).toHaveValue('Maria Papadopoulou');
  await failed.getByRole('button', { name: 'Try Again', exact: true }).click();
  await expect(popupToasts(popup).filter({ hasText: 'Saved a copy of lease.pdf' })).toBeVisible({ timeout: 240_000 });
  expect((await PDFDocument.load(fs.readFileSync(target))).getForm().getTextField(TENANT_FIELD).getText()).toBe('Maria Papadopoulou');
  await expect.poll(async () => (await activeTab(app))?.viewer).toMatchObject({ filled: false });
  fs.rmSync(target);

  await shutdownHostDaemon(app, hostId, host.fixture);
});

flakyTest('a remote PDF\'s Print loads the rest of it from the host first, the band counting MB loaded from the host; Cancel prints nothing, and the next Print reaches the print host', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  flakyTest.setTimeout(900_000);
  const host: ProxiedHost = await proxied('prod-1');
  const large = await largePdf(80, 250_000);
  await host.fixture.sh(`mkdir -p ${APP}/docs && base64 -d > ${APP}/docs/large.pdf`, 'dev', large.toString('base64'));
  const printed = path.join(home.root, 'printed.pdf');
  const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_PRINT_TO: printed } });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  const projectKey = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey, relativePath: 'docs/large.pdf' })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 120_000 }).toBe('ready');

  // slow every chunk, so the print still loads the file when it is cancelled
  host.proxy.delay(40);
  await toolbarAction(app, shell, 'Print…');
  const band = shell.getByTestId('pdf-viewer-band');
  await expect(band).toHaveAttribute('data-kind', 'print', { timeout: 60_000 });
  await expect(band).toHaveAttribute('data-phase', 'loading');
  await expect(band).toContainText('Preparing to print…');
  await expect(shell.getByTestId('pdf-viewer-band-count')).toHaveText(/^\d+ of \d+\u00a0MB loaded from prod-1$/);
  for (const id of ['pdf-print', 'pdf-save-copy']) await expect(shell.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
  await band.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(band).toBeHidden();
  // Print, or More actions where the pane is too narrow to show it
  expect(await shell.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toMatch(/^pdf-(print|more-actions)$/);
  await expect.poll(async () => (await activeTab(app))?.viewer).not.toHaveProperty('print');
  expect(fs.existsSync(printed)).toBe(false);

  host.proxy.delay(0);
  await toolbarAction(app, shell, 'Print…');
  await expect.poll(() => fs.existsSync(printed), { timeout: 240_000 }).toBe(true);
  await expect.poll(async () => (await activeTab(app))?.viewer, { timeout: 60_000 }).not.toHaveProperty('print');
  expect((await PDFDocument.load(fs.readFileSync(printed))).getPageCount()).toBe(80);

  await shutdownHostDaemon(app, hostId, host.fixture);
});
