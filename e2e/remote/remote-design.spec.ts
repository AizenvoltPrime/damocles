import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { approveDesign, designChatPage, designTabs, recordOpenExternal, startDesignChat } from '../desktop/support/design';
import { chatIdOf, selectChatPage } from '../desktop/support/fixtures';
import type { HermeticHome } from '../desktop/support/hermetic';
import { call, type OpenAIStub } from '../desktop/support/openai-stub';
import { menuItem, readyOverlay } from '../desktop/support/overlay';
import { popupPage, popupToasts, shellPage } from '../desktop/support/shell';
import { clickRowAction } from '../desktop/support/shell-ui';
import { sendPrompt } from '../desktop/support/loopback-agent';
import { answerSaveDialog, awaitTurnEnd, sendAndAwaitEcho } from '../desktop/support/ui';
import type { PortsView } from '../../src/desktop/preload/ports-channels';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { CURRENT_PACKAGE, daemonFeatures, daemonVersions, installOlderServer, OLD } from './support/older-server';
import { addHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import type { SshdFixture } from './support/sshd';
import { newRemoteChat, startTargetStub } from './support/target-agent';

// PD-10, PD-11 through an SSH target: the design lives on the target, the preview tab reads it through the remote chat's own
// core over the wire, and Open in browser serves it from this computer's main, with no listener on the target and no forward.

const APP = '/srv/app';
const DESIGNS = '/home/dev/.damocles/designs';

const DESIGN_MD = ['---', 'app: Vue 3', 'viewports:', '  primary: 1280', '  checked: [1280]', '  journey: []', '---', '# Contacts', ''].join('\n');
const SCREEN = [
  '<!doctype html>',
  '<html lang="en" data-ds-screen="S1" data-ds-states="default empty">',
  '<head><meta charset="utf-8"><title>Contacts</title></head>',
  '<body><main><h1>Contacts on the target</h1><p id="empty" data-ds-state-only="empty">No contacts yet</p></main></body></html>',
  '',
].join('\n');

// 3.5 MiB: under the 4 MiB a design reference may hold.
const REFERENCE_BYTES = 3_670_016;

// The FEATURES name that covers a design's page exports.
const EXPORT_PAGES = 'design.exportPages';

// The target's listening TCP sockets (local address:port, hex), as `ss -ltn` lists them; the image has no `ss`.
const LISTENERS = `cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == "0A" { print $2 }' | sort -u`;

function get(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    }).on('error', reject);
  });
}

/** The host's forwarded ports, as its Ports section lists them. */
async function forwards(shell: Page, hostId: string): Promise<string[]> {
  const view = await shell.evaluate((id) => window.damoclesShell!.ports.get(id), hostId) as PortsView | null;
  return (view?.rows ?? []).filter((row) => row.state === 'forwarded').map((row) => `${row.remoteHost}:${row.remotePort} -> ${row.localPort}`);
}

test('a remote design chat\'s screen previews through its core, and Open in browser serves it from this computer', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const opened = await recordOpenExternal(app);
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const parent = await newRemoteChat(app, key);

    const { design, folder } = await startDesignChat(app, parent, stub, home, {
      fidelity: 'Static mockup',
      script: (designFolder) => [
        call('write', { path: `${designFolder}/design.md`, content: DESIGN_MD }),
        call('write', { path: `${designFolder}/screens/S1-contacts.html`, content: SCREEN }),
        { chunks: ['Drafted the screen.'] },
      ],
      findFolder: async () => {
        // `<parent chat id>/design`; the chat's `.state` is core's
        const relative = (await fixture.sh(`find ${DESIGNS} -mindepth 2 -maxdepth 2 -type d ! -name '.*' -printf '%P\\n'`, 'dev')).trim();
        expect(relative).toMatch(/^[A-Za-z0-9_-]+\/design$/);
        return `${DESIGNS}/${relative}`;
      },
    });
    await expect(design.getByText('Drafted the screen.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(design);
    await selectChatPage(app, design);

    // The tab names the target's file and host, and its view loads the screen read through the remote core.
    await expect.poll(async () => (await designTabs(app))[0]?.designPreview.status, { timeout: 60_000 }).toBe('ready');
    const [tab] = await designTabs(app);
    expect(tab!.title).toBe('S1 · Contacts');
    expect(tab!.designPreview).toMatchObject({ relPath: 'screens/S1-contacts.html', path: `${folder}/screens/S1-contacts.html`, hostName: 'prod-1', width: 1280 });
    await expect.poll(() => app.evaluate(({ webContents }) => Promise.all(webContents.getAllWebContents()
      .filter((contents) => contents.getURL().startsWith('damocles-design:'))
      .map((contents) => contents.executeJavaScript('document.querySelector("h1")?.textContent ?? ""', true) as Promise<string>))), { timeout: 60_000 }).toEqual(['Contacts on the target']);

    // A designer edit on the target reloads the view.
    stub.replies.push(call('write', { path: `${folder}/screens/S1-contacts.html`, content: SCREEN.replace('Contacts on the target', 'Edited on the target') }), { chunks: ['Edited.'] });
    await sendPrompt(design, 'Change the heading');
    await expect(design.getByText('Edited.')).toBeVisible({ timeout: 120_000 });
    await expect.poll(() => app.evaluate(({ webContents }) => Promise.all(webContents.getAllWebContents()
      .filter((contents) => contents.getURL().startsWith('damocles-design:'))
      .map((contents) => contents.executeJavaScript('document.querySelector("h1")?.textContent ?? ""', true) as Promise<string>))), { timeout: 60_000 }).toEqual(['Edited on the target']);

    // Open in browser: this computer's loopback serves the target's file with the served headers, through no forward and
    // with no new listener on the target.
    const shell = await shellPage(app);
    const forwardsBefore = await forwards(shell, hostId);
    const listenersBefore = await fixture.sh(LISTENERS, 'dev');
    await shell.getByTestId('design-preview-browser').click();
    await expect.poll(opened).toHaveLength(1);
    const [url] = await opened();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/d\/[A-Za-z0-9_-]{43}\/screens\/S1-contacts\.html$/);
    const served = await get(url!);
    expect(served.status).toBe(200);
    expect(served.body).toContain('Edited on the target');
    expect(served.headers['content-security-policy']).toContain("script-src 'none'");
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(await forwards(shell, hostId)).toEqual(forwardsBefore);
    expect(forwardsBefore.some((row) => row.endsWith(` -> ${new URL(url!).port}`))).toBe(false);
    expect(await fixture.sh(LISTENERS, 'dev')).toBe(listenersBefore);

    // Closed, the preview opens again from the target screen's code tab, from the main chat too, through the remote core.
    const previewTab = shell.locator('[data-testid="editor-tab"][data-kind="designPreview"]');
    await previewTab.click({ button: 'right' });
    await menuItem(await readyOverlay(app), 'close').click();
    await expect(previewTab).toHaveCount(0);
    await design.getByTestId('design-header-folder').click();
    await design.locator('[data-testid="design-file"]', { hasText: 'screens/S1-contacts.html' }).click();
    const codeTab = shell.locator('[data-testid="editor-tab"][data-kind="code"]', { hasText: 'S1-contacts.html' });
    await expect(codeTab).toHaveCount(1);
    await selectChatPage(app, parent);
    await codeTab.click({ button: 'right' });
    await menuItem(await readyOverlay(app), 'openPreview').click();
    await expect(previewTab.getByTestId('editor-tab-title')).toHaveText('S1 · Contacts');
    await expect.poll(async () => (await designTabs(app))[0]?.designPreview.status, { timeout: 60_000 }).toBe('ready');

    // The design lives on the target: this computer's home holds no design.
    const localDesigns = path.join(home.damoclesDir, 'designs');
    expect(fs.existsSync(localDesigns) ? fs.readdirSync(localDesigns) : []).toEqual([]);

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test('a remote design exports to this computer and its bundle imports into another remote chat as a nested design chat, both in chunks', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const shell = await shellPage(app);
    const parent = await newRemoteChat(app, key);

    const { design, folder } = await startDesignChat(app, parent, stub, home, {
      fidelity: 'Static mockup',
      title: 'Dashboard redesign',
      script: (designFolder) => [
        call('write', { path: `${designFolder}/design.md`, content: DESIGN_MD }),
        call('write', { path: `${designFolder}/screens/S1-contacts.html`, content: SCREEN }),
        call('FinishDesign', { summary: 'The contacts screen.' }),
        { chunks: ['Read design v1.'] },
      ],
      findFolder: async () => {
        const relative = (await fixture.sh(`find ${DESIGNS} -mindepth 2 -maxdepth 2 -type d ! -name '.*' -printf '%P\\n'`, 'dev')).trim();
        expect(relative).toMatch(/^[A-Za-z0-9_-]+\/design$/);
        return `${DESIGNS}/${relative}`;
      },
    });
    await approveDesign(design);
    await expect(design.getByTestId('design-header-version')).toHaveText('v1');
    await awaitTurnEnd(design);
    await expect(parent.getByText('Read design v1.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(parent);
    const parentId = await chatIdOf(app, parent);
    const designChatId = await chatIdOf(app, design);
    // Three references as the target's core saves them, each under the 4 MiB reference cap, whose incompressible bytes
    // together pass one 8 MiB chunk, so the bundle crosses the wire in more than one chunk each way.
    for (const n of [1, 2, 3]) {
      await fixture.sh(`mkdir -p ${folder}/references && head -c ${REFERENCE_BYTES} /dev/urandom > ${folder}/references/R${n}.png && printf '{"schemaVersion":1,"image":"references/R${n}.png","userEntryId":"e2e","sha256":"0"}' > ${folder}/references/R${n}.json`, 'dev');
    }
    stub.replies.push(
      call('write', { path: `${folder}/screens/S1-contacts.html`, content: SCREEN.replace('Contacts on the target', 'Contacts v2') }),
      call('FinishDesign', { summary: 'The contacts screen, retitled.' }),
      { chunks: ['Read design v2.'] },
    );
    await sendPrompt(design, 'Retitle the screen');
    await approveDesign(design);
    await expect(design.getByTestId('design-header-version')).toHaveText('v2');
    await awaitTurnEnd(design);
    await expect(parent.getByText('Read design v2.')).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(parent);

    // Export from the design chat row: the target's core builds the bundle, main pulls it in chunks and writes it here.
    const file = path.join(home.root, 'dashboard-redesign-v2.damocles-design');
    await app.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: target })) as typeof dialog.showSaveDialog;
      dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [target] })) as typeof dialog.showOpenDialog;
    }, file);
    const overlay = await readyOverlay(app);
    await clickRowAction(shell, designChatId, 'menu');
    await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
    const exporting = overlay.getByRole('dialog', { name: 'Export Dashboard redesign', exact: true });
    await expect(exporting).toBeVisible({ timeout: 60_000 });
    await expect(exporting.getByLabel('Version', { exact: true })).toHaveValue('2');
    await exporting.getByRole('checkbox', { name: 'Include reference images and markup feedback', exact: true }).click();
    await exporting.getByRole('button', { name: 'Export bundle…', exact: true }).click();
    const popup = await popupPage(app, 60_000);
    await expect(popupToasts(popup).getByText('Exported Dashboard redesign v2 to dashboard-redesign-v2.damocles-design', { exact: true })).toBeVisible({ timeout: 120_000 });
    expect(fs.statSync(file).size).toBeGreaterThan(8 * 1024 * 1024);
    const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
    expect(JSON.parse(Buffer.from(entries['bundle.json']!).toString('utf8'))).toMatchObject({ kind: 'design', schemaVersion: 1, title: 'Dashboard redesign', version: 2, originalDesignId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(Buffer.from(entries['bundle.json']!).toString('utf8')).not.toContain(parentId);
    for (const n of [1, 2, 3]) expect(Buffer.from(entries[`files/references/R${n}.png`]!).length).toBe(REFERENCE_BYTES);
    expect(Buffer.from(entries['files/screens/S1-contacts.html']!).toString('utf8')).toContain('Contacts v2');

    // Import into another remote chat: main sends the file in chunks, the target's core prepares and commits it there.
    const target = await newRemoteChat(app, key);
    await sendAndAwaitEcho(target, 'Start planning');
    const targetId = await chatIdOf(app, target);
    expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [targetId, 'Release planning'] as const)).toEqual({ ok: true });
    await target.getByRole('button', { name: /^Artifacts/ }).click();
    await target.getByRole('button', { name: 'Import', exact: true }).click();
    const summary = overlay.getByRole('dialog', { name: 'Import design', exact: true });
    await expect(summary).toBeVisible({ timeout: 120_000 });
    await expect(summary.getByText('Version history: v1 to v2', { exact: true })).toBeVisible();
    await expect(summary.getByText('Creates a design chat under Release planning.', { exact: true })).toBeVisible();
    await summary.getByRole('button', { name: 'Import design', exact: true }).click();
    const imported = await designChatPage(app, [parent, design, target]);
    await expect(imported.getByTestId('design-header-version')).toHaveText('v2');
    await expect(imported.getByTestId('design-decisions').locator('[data-decision-id="D1"]')).toContainText('Static mockup');
    await expect(shell.locator(`[data-chat-id][data-nested="true"][data-design-of="${targetId}"]`)).toHaveCount(1);

    // The design lands on the target under the importing chat, marked imported, with its references.
    const landed = (await fixture.sh(`ls ${DESIGNS}/${targetId}`, 'dev')).trim();
    expect(landed).toMatch(/^dashboard-redesign-i[0-9a-f]{8}$/);
    expect(await fixture.sh(`cat ${DESIGNS}/${targetId}/${landed}/screens/S1-contacts.html`, 'dev')).toContain('Contacts v2');
    expect((await fixture.sh(`wc -c < ${DESIGNS}/${targetId}/${landed}/references/R3.png`, 'dev')).trim()).toBe(String(REFERENCE_BYTES));
    const link = JSON.parse(await fixture.sh(`cat ${DESIGNS}/${targetId}/.state/${landed}/link.json`, 'dev')) as { imported?: { file: string; originalDesignId: string } };
    expect(link.imported).toEqual({ file: 'dashboard-redesign-v2.damocles-design', originalDesignId: (JSON.parse(Buffer.from(entries['bundle.json']!).toString('utf8')) as { originalDesignId: string }).originalDesignId });
    // This computer's home holds no design.
    const localDesigns = path.join(home.damoclesDir, 'designs');
    expect(fs.existsSync(localDesigns) ? fs.readdirSync(localDesigns) : []).toEqual([]);

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

/** A remote chat on prod-1 whose static design chat titled "Dashboard redesign" finished v1 with SCREEN; resolves its row's id. */
async function remoteDesignV1(app: ElectronApplication, stub: OpenAIStub, home: HermeticHome, fixture: Pick<SshdFixture, 'sh'>, hostId: string): Promise<string> {
  await openRemoteFolder(app, hostId, APP);
  const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const parent = await newRemoteChat(app, key);
  const { design } = await startDesignChat(app, parent, stub, home, {
    fidelity: 'Static mockup',
    title: 'Dashboard redesign',
    script: (designFolder) => [
      call('write', { path: `${designFolder}/design.md`, content: DESIGN_MD }),
      call('write', { path: `${designFolder}/screens/S1-contacts.html`, content: SCREEN }),
      call('FinishDesign', { summary: 'The contacts screen.' }),
      { chunks: ['Read design v1.'] },
    ],
    findFolder: async () => {
      const relative = (await fixture.sh(`find ${DESIGNS} -mindepth 2 -maxdepth 2 -type d ! -name '.*' -printf '%P\\n'`, 'dev')).trim();
      expect(relative).toMatch(/^[A-Za-z0-9_-]+\/design$/);
      return `${DESIGNS}/${relative}`;
    },
  });
  await approveDesign(design);
  await expect(design.getByTestId('design-header-version')).toHaveText('v1');
  await awaitTurnEnd(design);
  await expect(parent.getByText('Read design v1.')).toBeVisible({ timeout: 120_000 });
  await awaitTurnEnd(parent);
  return chatIdOf(app, design);
}

/** The design chat row's Actions, then Export design…; resolves the open dialog. */
async function openExport(app: ElectronApplication, designChatId: string): Promise<Locator> {
  const overlay = await readyOverlay(app);
  await clickRowAction(await shellPage(app), designChatId, 'menu');
  await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
  const dialog = overlay.getByRole('dialog', { name: 'Export Dashboard redesign', exact: true });
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  return dialog;
}

test('a remote design exports as standalone HTML built on the host', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const designChatId = await remoteDesignV1(app, stub, home, fixture, hostId);

    const file = path.join(home.root, 'dashboard-redesign-v1-html.zip');
    await answerSaveDialog(app, file);
    const dialog = await openExport(app, designChatId);
    await dialog.getByRole('radio', { name: 'Standalone HTML', exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: 'Contacts', exact: true })).toBeChecked();
    await expect(dialog.getByText('1 page, saved as an HTML file', { exact: true })).toBeVisible();
    await dialog.getByRole('checkbox', { name: 'Include every state', exact: true }).click();
    await expect(dialog.getByText('2 pages and an index, saved as a .zip', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Export HTML…', exact: true }).click();
    const popup = await popupPage(app, 60_000);
    await expect(popupToasts(popup).getByText('Exported Dashboard redesign v1 to dashboard-redesign-v1-html.zip', { exact: true })).toBeVisible({ timeout: 120_000 });

    const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
    expect(Object.keys(entries).sort()).toEqual(['dashboard-redesign-v1/index.html', 'dashboard-redesign-v1/screens/S1-contacts.empty.html', 'dashboard-redesign-v1/screens/S1-contacts.html']);
    const page = Buffer.from(entries['dashboard-redesign-v1/screens/S1-contacts.html']!).toString('utf8');
    expect(page).toContain('Contacts on the target');
    expect(page).toContain("connect-src 'none'");
    expect(page).toContain('data-damocles-state="default"');
    expect(Buffer.from(entries['dashboard-redesign-v1/screens/S1-contacts.empty.html']!).toString('utf8')).toContain('data-damocles-state="empty"');
    // The design lives on the target: this computer's home holds no design.
    const localDesigns = path.join(home.damoclesDir, 'designs');
    expect(fs.existsSync(localDesigns) ? fs.readdirSync(localDesigns) : []).toEqual([]);

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test('a design on a host whose server predates design.exportPages offers only the bundle, which still exports', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  // this tree's package as an older build whose daemon does not list the feature
  await installOlderServer(fixture, CURRENT_PACKAGE, { version: OLD, withoutFeature: EXPORT_PAGES });
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_APP_VERSION: OLD } });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const designChatId = await remoteDesignV1(app, stub, home, fixture, hostId);
    expect(await daemonVersions(fixture)).toEqual([OLD]);
    expect(await daemonFeatures(fixture, OLD)).not.toContain(EXPORT_PAGES);

    const dialog = await openExport(app, designChatId);
    const notice = 'Update the Damocles server on prod-1 to export HTML, PDF and Image.';
    await expect(dialog.getByText(notice, { exact: true })).toBeVisible();
    for (const name of ['Standalone HTML', 'PDF', 'Image']) {
      const radio = dialog.getByRole('radio', { name, exact: true });
      await expect(radio).toBeDisabled();
      await expect(radio).toHaveAccessibleDescription(new RegExp(`${notice.replaceAll('.', '\\.')}$`));
    }
    await expect(dialog.getByRole('radio', { name: 'Damocles bundle', exact: true })).toBeChecked();

    const file = path.join(home.root, 'dashboard-redesign-v1.damocles-design');
    await answerSaveDialog(app, file);
    await dialog.getByRole('button', { name: 'Export bundle…', exact: true }).click();
    const popup = await popupPage(app, 60_000);
    await expect(popupToasts(popup).getByText('Exported Dashboard redesign v1 to dashboard-redesign-v1.damocles-design', { exact: true })).toBeVisible({ timeout: 120_000 });
    const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
    expect(Buffer.from(entries['files/screens/S1-contacts.html']!).toString('utf8')).toContain('Contacts on the target');

    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});
