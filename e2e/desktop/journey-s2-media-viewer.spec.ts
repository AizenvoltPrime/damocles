import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, test } from './support/fixtures';
import { activeTab, openInEditor } from './support/editor';
import { fitViewport, JOURNEY_VIEWPORTS, seedViewport } from './support/journeys';
import { buttonsBelowMessage, fixture, padMp4, viewerPage } from './support/media';
import { openProjectChat } from './support/screenshots';
import { selectedProjectKey, shellPage } from './support/shell';

// Journey S2 of the media viewer design (state changed) on a real file: the 1920 × 1080, 141 s fixture padded to the sizes the
// design's meta lines print. The video is found in the isolated view, the strip and the meta line in the window.
// docs/development.md, Journey specs, names the specs that cover its other items.

const NAME = 'demo-walkthrough.mp4';
// 48.2 MB and 50.7 MB, as the meta line counts megabytes in 1024s
const OPENED_BYTES = 50_541_000;
const CHANGED_BYTES = 53_163_000;

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S2 journey at ${viewport.name}: a video changed on disk shows the strip, and Reload plays the new version with its meta line`, async ({ home, launch }) => {
    test.setTimeout(240_000);
    const file = path.join(home.project, 'docs', 'demo', NAME);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, padMp4(fixture(NAME), OPENED_BYTES));
    seedViewport(home, viewport);
    const { app } = await launch();
    await fitViewport(app, viewport);
    await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: `docs/demo/${NAME}` })).toMatchObject({ ok: true });
    await expect.poll(async () => (await activeTab(app))?.viewer?.status, { timeout: 60_000 }).toBe('ready');
    await expect(shell.getByText('1920 × 1080 · 00:02:21 · 48.2 MB', { exact: true })).toBeVisible();
    fs.writeFileSync(file, padMp4(fixture(NAME), CHANGED_BYTES));

    await expect((await viewerPage(app)).getByLabel('Video: demo-walkthrough.mp4', { exact: true })).toBeVisible();
    await expect(shell.getByText('Reload to play the new version.', { exact: false })).toBeVisible();
    // a narrow pane wraps Reload below the message rather than squeezing the message to a word per line
    await expect.poll(() => buttonsBelowMessage(shell.getByTestId('media-viewer-changed'))).toBe(viewport.width === 'minimum');
    await shell.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(shell.getByText('Reload to play the new version.', { exact: false })).toBeHidden();
    await expect((await viewerPage(app)).getByLabel('Video: demo-walkthrough.mp4', { exact: true })).toBeVisible();
    await expect(shell.getByText('1920 × 1080 · 00:02:21 · 50.7 MB', { exact: true })).toBeVisible();
  });
}
