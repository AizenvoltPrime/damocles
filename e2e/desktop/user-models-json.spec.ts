import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { mainLog } from './support/app';
import { activeChat, expect, nextChat, test } from './support/fixtures';
import { seedStubModel, writeUserSettings, type HermeticHome } from './support/hermetic';
import { replaceText } from './support/editor';
import { agentRequests, startOpenAIStub } from './support/openai-stub';
import { backToAccounts, closeSettingsModal, openBuiltinAccount, openSettingsModal, settingsModal, settingsRow } from './support/settings';
import { awaitTurnEnd, chatInput, clickMenu, hostMessages, recordHostMessages } from './support/ui';
import { answerOpenDialog, answerSaveDialog, modelsJsonPath, moreAction, openRawEditor, QWEN, readModelsFile, snapshotPath } from './support/user-models';

// The raw models.json editor, import and export, and a built-in provider's extra models, changed models and gateway route.

const DEEPSEEK_KEY = 'sk-e2e-deepseek-gateway';
const PRO = { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' };

async function pickModel(tab: Page, name: string): Promise<void> {
  await tab.getByTestId('composer-model').click();
  const menu = tab.getByTestId('composer-model-menu');
  await menu.locator('[data-testid="composer-model-option"]').filter({ hasText: name }).first().click();
  await expect(menu).toBeHidden();
  await expect(tab.getByTestId('composer-model')).toContainText(name);
  // the closed menu focuses its trigger after it unmounts; an Enter sent before then reopens the menu
  await expect.poll(() => tab.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('composer-model');
}

async function sendAndAwait(tab: Page, text: string): Promise<void> {
  await chatInput(tab).fill(text);
  await chatInput(tab).press('Enter');
  await expect(tab.getByText(`Echo: ${text}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
}

/** The picker's group header of `provider`, read with the menu open. */
async function pickerGroup(tab: Page, provider: string): Promise<Locator> {
  await tab.getByTestId('composer-model').click();
  return tab.getByTestId('composer-model-menu').getByTestId('composer-model-group').filter({ hasText: provider });
}

/** Saves the DeepSeek key on its Settings page, as a user does, and leaves that page open. */
async function saveDeepseekKey(overlay: Page): Promise<Locator> {
  const { page, panel, status } = await openBuiltinAccount(overlay, 'deepseek', /Add key/);
  const input = panel.getByLabel('API Key', { exact: true });
  await input.fill(DEEPSEEK_KEY);
  await input.press('Enter');
  await expect(status).toHaveText('Key saved');
  return page;
}

function withProvider(home: HermeticHome, id: string, entry: Record<string, unknown>): void {
  const models = readModelsFile(modelsJsonPath(home));
  models.providers[id] = entry;
  fs.writeFileSync(modelsJsonPath(home), JSON.stringify(models, null, 2));
}

test('the raw editor lists the problems of a bad edit and holds Save, Revert restores it, and a valid edit saves into the picker', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub({ models: [{ id: QWEN.id }] });
  try {
    seedStubModel(home, stub.baseUrl);
    const onDisk = fs.readFileSync(modelsJsonPath(home), 'utf8');
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await openRawEditor(app);
    const editor = overlay.getByTestId('models-json-editor');
    const save = overlay.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeDisabled();

    // a comma dropped between two properties, as a hand edit leaves it
    const broken = onDisk.replace('"api": "openai-completions",', '"api": "openai-completions"');
    expect(broken).not.toBe(onDisk);
    await replaceText(editor, broken);
    await expect(overlay.getByTestId('models-json-status')).toHaveText(/^\d+ problems?$/);
    await expect(overlay.getByRole('button', { name: /^Line \d+: / }).first()).toBeVisible();
    await expect(overlay.getByText('Fix the problems to save.', { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    expect(fs.readFileSync(modelsJsonPath(home), 'utf8')).toBe(onDisk);

    await overlay.getByRole('button', { name: 'Revert', exact: true }).click();
    await expect(overlay.getByTestId('models-json-status')).toHaveText('Valid');
    await expect(overlay.getByRole('button', { name: /^Line \d+: / })).toHaveCount(0);

    const models = JSON.parse(onDisk) as { providers: Record<string, unknown> };
    models.providers['lmstudio'] = { name: 'LM Studio', baseUrl: stub.baseUrl, api: 'openai-completions', apiKey: 'lm-studio', models: [{ ...QWEN, contextWindow: 32768, maxTokens: 4096, input: ['text'] }] };
    const valid = JSON.stringify(models, null, 2);
    await replaceText(editor, valid);
    await expect(save).toBeEnabled();
    await save.click();
    await expect(overlay.getByTestId('models-json-saved')).toHaveText(/^Saved\. \d+ models? (is|are) in the picker\.$/);
    expect(readModelsFile(modelsJsonPath(home)).providers['lmstudio']).toMatchObject({ baseUrl: stub.baseUrl });
    expect(readModelsFile(snapshotPath(home)).providers['lmstudio']).toMatchObject({ baseUrl: stub.baseUrl });
    await closeSettingsModal(overlay);

    await tab.getByTestId('composer-model').click();
    await expect(tab.getByTestId('composer-model-menu').locator('[data-testid="composer-model-option"]').filter({ hasText: QWEN.name })).toHaveCount(1);
    await tab.keyboard.press('Escape');
  } finally {
    await stub.close();
  }
});

test('an import previews a command with its danger callout and changes nothing until Import; a file that is not a models file shows the banner; an export leaves out keys', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const onDisk = fs.readFileSync(modelsJsonPath(home), 'utf8');
    const shared = path.join(home.root, 'team-models.json');
    fs.writeFileSync(shared, JSON.stringify({
      providers: {
        'team-proxy': { name: 'Team Proxy', baseUrl: 'https://proxy.example.com/v1', api: 'openai-completions', apiKey: '!echo e2e-never-run', models: [{ id: 'proxy-large' }] },
        'groq-proxy': { name: 'Groq Proxy', baseUrl: 'https://groq.example.com/openai/v1', api: 'openai-completions', apiKey: '$GROQ_E2E_KEY', models: [{ id: 'llama-3.3-70b' }, { id: 'llama-3.1-8b' }] },
      },
    }, null, 2));
    const notes = path.join(home.root, 'notes.txt');
    fs.writeFileSync(notes, 'Buy milk.\n');
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await openSettingsModal(app, 'accounts');
    await answerOpenDialog(app, notes);
    await moreAction(overlay, /^Import a file/);
    await expect(overlay.getByRole('alert').filter({ hasText: "This file isn't a models file: " })).toBeVisible();
    expect(fs.readFileSync(modelsJsonPath(home), 'utf8')).toBe(onDisk);

    await answerOpenDialog(app, shared);
    await moreAction(overlay, /^Import a file/);
    await expect(overlay.getByRole('heading', { name: 'Import models', exact: true })).toBeVisible();
    await expect(overlay.getByText('Nothing changes until you choose Import.', { exact: true })).toBeVisible();
    const proxy = overlay.locator('[data-provider="team-proxy"]');
    await expect(proxy.locator('[data-tone="danger"]')).toContainText('Runs this command on this computer: echo e2e-never-run');
    await expect(overlay.locator('[data-provider="groq-proxy"]')).toContainText('Reads the environment variable GROQ_E2E_KEY on this computer.');
    await expect(overlay.getByLabel('Import Team Proxy', { exact: true })).toHaveAttribute('aria-checked', 'false');
    await expect(overlay.getByLabel('Import Groq Proxy', { exact: true })).toHaveAttribute('aria-checked', 'true');
    await expect(overlay.getByRole('button', { name: 'Import 1 provider', exact: true })).toBeVisible();
    expect(fs.readFileSync(modelsJsonPath(home), 'utf8')).toBe(onDisk);

    await overlay.getByLabel('Import Team Proxy', { exact: true }).click();
    await overlay.getByRole('button', { name: 'Import 2 providers', exact: true }).click();
    await expect(overlay.getByText('Imported 2 providers.', { exact: true })).toBeVisible();
    const imported = readModelsFile(modelsJsonPath(home)).providers;
    expect(imported['team-proxy']?.['apiKey']).toBe('!echo e2e-never-run');
    expect(imported['groq-proxy']?.['apiKey']).toBe('$GROQ_E2E_KEY');

    const exported = path.join(home.root, 'damocles-models.json');
    await answerSaveDialog(app, exported);
    await moreAction(overlay, /^Export models file/);
    await expect(overlay.getByText('Exported 2 providers. Keys and secret header values were left out.', { exact: true })).toBeVisible();
    const file = fs.readFileSync(exported, 'utf8');
    for (const leak of ['e2e-never-run', 'GROQ_E2E_KEY', 'apiKey']) expect(file).not.toContain(leak);
    expect(Object.keys((JSON.parse(file) as { providers: object }).providers).sort()).toEqual(['groq-proxy', 'team-proxy']);
  } finally {
    await stub.close();
  }
});

test('a gateway route sends DeepSeek\'s own request to the gateway, shows the gateway in all three places, and Stop routing restores the direct address', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  const gateway = await startOpenAIStub();
  const GATEWAY = `http://127.0.0.1:${gateway.port}/deepseek-gw`;
  const HOST_PORT = `127.0.0.1:${gateway.port}`;
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await openSettingsModal(app, 'accounts');
    const page = await saveDeepseekKey(overlay);
    await page.getByLabel('Gateway address', { exact: true }).fill(GATEWAY);
    await page.getByRole('button', { name: 'Route', exact: true }).click();
    const dialog = overlay.getByRole('alertdialog', { name: `Route DeepSeek through ${HOST_PORT}?`, exact: true });
    await expect(dialog).toContainText(`Every DeepSeek chat request, with your DeepSeek API key, goes to ${GATEWAY} instead of DeepSeek. Only continue if you run or trust this gateway.`);
    await dialog.getByRole('button', { name: 'Route through gateway', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Stop routing', exact: true })).toBeVisible();
    await expect(page.getByTestId('builtin-routed')).toContainText(`Routed through ${HOST_PORT}`);
    expect(readModelsFile(modelsJsonPath(home)).providers['deepseek']?.['baseUrl']).toBe(GATEWAY);
    expect(readModelsFile(snapshotPath(home)).providers['deepseek']?.['baseUrl']).toBe(GATEWAY);
    for (const file of ['models.json', 'models.applied.json', 'models.damocles.json']) expect(fs.readFileSync(path.join(home.agentDir, file), 'utf8')).not.toContain(DEEPSEEK_KEY);

    await backToAccounts(overlay);
    const row = settingsRow(overlay, 'account-deepseek');
    // the chip also holds its tooltip for screen readers
    await expect(row.getByTestId('routed-chip')).toContainText(`Routed through ${HOST_PORT}`);
    await expect(row.getByTestId('routed-chip')).toHaveAttribute('title', `Chat requests and this provider's credential go to ${GATEWAY}.`);
    await closeSettingsModal(overlay);

    const group = await pickerGroup(tab, 'DeepSeek');
    await expect(group.getByTestId('composer-model-group-routed')).toHaveText(HOST_PORT);
    await tab.keyboard.press('Escape');
    await pickModel(tab, PRO.name);
    const trigger = tab.getByTestId('composer-model');
    await expect(trigger).toHaveAttribute('aria-label', new RegExp(`^Model for this chat: ${PRO.name}.*, routed through ${HOST_PORT.replaceAll('.', '\\.')}$`));
    // a tooltip opened by pointer stays shut after a press on its trigger until the pointer leaves it
    await tab.mouse.move(0, 0);
    await trigger.hover();
    const tooltip = tab.getByTestId('composer-model-routed-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(`Routed through ${HOST_PORT}`);

    await sendAndAwait(tab, 'Through the gateway');
    const sent = agentRequests(gateway).find((request) => JSON.stringify(request.body).includes('Through the gateway'));
    expect(sent).toBeDefined();
    expect(sent!.url).toBe('/deepseek-gw/chat/completions');
    expect((sent!.body as { model?: string }).model).toBe(PRO.id);
    expect(sent!.authorization).toBe(`Bearer ${DEEPSEEK_KEY}`);
    expect(agentRequests(stub).some((request) => JSON.stringify(request.body).includes('Through the gateway'))).toBe(false);

    const again = await openSettingsModal(app, 'accounts');
    const { page: deepseek } = await openBuiltinAccount(again, 'deepseek');
    await deepseek.getByRole('button', { name: 'Stop routing', exact: true }).click();
    await expect(deepseek.getByText('Requests go to DeepSeek directly again.', { exact: true })).toBeVisible();
    expect(readModelsFile(modelsJsonPath(home)).providers['deepseek'] ?? {}).not.toHaveProperty('baseUrl');
    expect(readModelsFile(snapshotPath(home)).providers['deepseek'] ?? {}).not.toHaveProperty('baseUrl');
    await backToAccounts(again);
    await expect(settingsRow(again, 'account-deepseek').getByTestId('routed-chip')).toHaveCount(0);
    await closeSettingsModal(again);
    await expect(trigger).not.toHaveAttribute('aria-label', /routed through/);
    await expect(trigger.getByTestId('composer-model-routed')).toHaveCount(0);
  } finally {
    await stub.close();
    await gateway.close();
  }
});

test('a changed listed model publishes its context window to the picker and a new chat\'s context meter, and Reset to default restores it', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();
    await recordHostMessages(tab);
    // an empty chat closes once a new one opens, so the newest chat's host messages are read
    let watched = tab;
    const published = async (): Promise<number | undefined> => {
      const models = (await hostMessages(watched, 'availableModels')).at(-1)?.['models'] as { value: string; contextWindow?: number }[] | undefined;
      return models?.find((model) => model.value === PRO.id)?.contextWindow;
    };
    // the picker shows no context window; the composer's context meter is where a chat reads it
    const meter = (chat: Page): Locator => chat.getByTestId('composer-context');
    // an open chat keeps the model it resolved; a models.json change reaches a chat when it next resolves its model
    const known = [tab];
    const freshChatOn = async (): Promise<Page> => {
      await clickMenu(app, 'damocles.newChat');
      const fresh = await nextChat(app, [...known, ...app.windows()]);
      known.push(fresh);
      await expect(chatInput(fresh)).toBeVisible();
      await recordHostMessages(fresh);
      watched = fresh;
      await pickModel(fresh, PRO.name);
      return fresh;
    };

    const keyed = await openSettingsModal(app, 'accounts');
    await saveDeepseekKey(keyed);
    await closeSettingsModal(keyed);
    await pickModel(tab, PRO.name);
    await expect(meter(tab)).toHaveText(/\/ 1\.0M · /);

    const overlay = await openSettingsModal(app, 'accounts');
    const { page } = await openBuiltinAccount(overlay, 'deepseek');
    await page.getByRole('button', { name: 'Change a listed model', exact: true }).click();
    await expect(overlay.getByRole('heading', { name: 'Change a listed model', exact: true })).toBeVisible();
    await overlay.getByLabel('Context window', { exact: true }).fill('64000');
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    const changed = overlay.getByRole('list', { name: 'Changed models', exact: true });
    await expect(changed).toContainText(PRO.name);
    await expect(changed).toContainText('64K');
    expect(readModelsFile(modelsJsonPath(home)).providers['deepseek']?.['modelOverrides']).toEqual({ [PRO.id]: { contextWindow: 64000 } });
    await expect.poll(published).toBe(64000);
    await closeSettingsModal(overlay);
    await expect(meter(await freshChatOn())).toHaveText(/\/ 64\.0K · /);

    const again = await openSettingsModal(app, 'accounts');
    await openBuiltinAccount(again, 'deepseek');
    await again.getByRole('button', { name: `Reset to default: ${PRO.name}`, exact: true }).click();
    await expect(again.getByRole('list', { name: 'Changed models', exact: true })).not.toContainText(PRO.name);
    await expect.poll(published).toBe(1_000_000);
    expect((readModelsFile(modelsJsonPath(home)).providers['deepseek']?.['modelOverrides'] as Record<string, unknown> | undefined)?.[PRO.id]).toBeUndefined();
    await closeSettingsModal(again);
    await expect(meter(await freshChatOn())).toHaveText(/\/ 1\.0M · /);
  } finally {
    await stub.close();
  }
});

test('the raw editor marks no trailing comma, and asks before Settings close over unsaved text: Keep editing stays, Discard closes and writes nothing', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub({ models: [{ id: QWEN.id }] });
  try {
    seedStubModel(home, stub.baseUrl);
    const onDisk = fs.readFileSync(modelsJsonPath(home), 'utf8');
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await openRawEditor(app);
    const editor = overlay.getByTestId('models-json-editor');
    await overlay.screenshot({ path: test.info().outputPath('models-json-editor.png'), animations: 'disabled' });

    // Monaco's own check runs: a dropped comma is marked, and a trailing comma, which core accepts, is not
    await replaceText(editor, onDisk.replace('"api": "openai-completions",', '"api": "openai-completions"'));
    // the paste leaves the view at the end; the dropped comma is near the top, and Monaco draws marks only in view
    await overlay.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
    await expect(editor.locator('.squiggly-error').first()).toBeVisible();
    // the trailing comma is on the last lines, which the paste leaves in view
    await replaceText(editor, onDisk.replace(/\n}\s*$/, ',\n}\n'));
    await expect(overlay.getByTestId('models-json-status')).toHaveText('Valid');
    // replacing the text drops the old marks at once; Monaco's worker marks the new text about 500 ms later
    await overlay.waitForTimeout(1_500);
    await expect(editor.locator('.squiggly-error')).toHaveCount(0);
    await overlay.screenshot({ path: test.info().outputPath('models-json-trailing-comma.png'), animations: 'disabled' });

    await overlay.keyboard.press('Escape');
    const question = overlay.getByRole('alertdialog');
    await expect(question).toContainText('Save your changes to models.json?');
    await expect(question.getByRole('button', { name: 'Keep editing', exact: true })).toBeFocused();
    await overlay.screenshot({ path: test.info().outputPath('models-json-leave-question.png'), animations: 'disabled' });
    await overlay.keyboard.press('Escape');
    await expect(question).toHaveCount(0);
    await expect(settingsModal(overlay)).toBeVisible();
    await expect(overlay.getByTestId('models-json-status')).toHaveText('Valid');

    await overlay.getByRole('button', { name: 'Close (Esc)' }).first().click();
    await question.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(settingsModal(overlay)).toHaveCount(0);
    expect(fs.readFileSync(modelsJsonPath(home), 'utf8')).toBe(onDisk);
  } finally {
    await stub.close();
  }
});

test('a route written into models.json by hand shows the indicator and "Set in models.json"', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  const HAND = 'http://127.0.0.1:9/hand-gw';
  try {
    seedStubModel(home, stub.baseUrl);
    withProvider(home, 'deepseek', { baseUrl: HAND });
    writeUserSettings(home, { 'damocles.modelPicker.providers': { deepseek: true } });
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await openSettingsModal(app, 'accounts');
    await expect(settingsRow(overlay, 'account-deepseek').getByTestId('routed-chip')).toContainText('Routed through 127.0.0.1:9');
    const { page } = await openBuiltinAccount(overlay, 'deepseek');
    const routed = page.getByTestId('builtin-routed');
    await expect(routed).toContainText('Routed through 127.0.0.1:9');
    await expect(routed).toContainText('Set in models.json');
    await expect(routed.getByRole('button', { name: 'Open models.json', exact: true })).toBeVisible();
    await expect(routed.getByRole('button', { name: 'Stop routing', exact: true })).toHaveCount(0);
    await closeSettingsModal(overlay);

    const group = await pickerGroup(tab, 'DeepSeek');
    await expect(group.getByTestId('composer-model-group-routed')).toHaveText('127.0.0.1:9');
    await tab.keyboard.press('Escape');
  } finally {
    await stub.close();
  }
});

test('closing the window over unsaved models.json text asks first: Keep editing keeps the window, Discard closes it and writes nothing', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const onDisk = fs.readFileSync(modelsJsonPath(home), 'utf8');
    const desktop = await launch();
    const { app } = desktop;
    await expect(chatInput(await activeChat(app))).toBeVisible();

    const overlay = await openRawEditor(app);
    await replaceText(overlay.getByTestId('models-json-editor'), `${onDisk.trimEnd()}\n\n`);
    // Save takes the checked edit: the page has told main it holds unsaved text
    await expect(overlay.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    const closeWindow = (): Promise<void> => app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((window) => window.isVisible())?.close();
    });
    const windows = (): Promise<number> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length);
    const question = overlay.getByRole('alertdialog');

    await closeWindow();
    await expect(question).toContainText('Save your changes to models.json?');
    await expect(question.getByRole('button', { name: 'Keep editing', exact: true })).toBeFocused();
    await overlay.screenshot({ path: test.info().outputPath('models-json-close-question.png'), animations: 'disabled' });
    await question.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(question).toBeHidden();
    await expect(overlay.getByRole('heading', { name: 'models.json', exact: true })).toBeVisible();
    expect(await windows()).toBe(1);
    await expect(overlay.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();

    const proc = app.process();
    await closeWindow();
    await question.getByRole('button', { name: 'Discard', exact: true }).click();
    if (process.platform === 'darwin') await expect.poll(windows).toBe(0);
    else await expect.poll(() => proc.exitCode !== null || proc.signalCode !== null, { timeout: 15_000 }).toBe(true);
    expect(fs.readFileSync(modelsJsonPath(home), 'utf8')).toBe(onDisk);
    expect(mainLog(home)).not.toContain('did not take the question about its unsaved edits');
  } finally {
    await stub.close();
  }
});

test('a popup main opens over Settings asks about unsaved models.json text first: Keep editing keeps it, Discard lets the popup in', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const onDisk = fs.readFileSync(modelsJsonPath(home), 'utf8');
    const { app } = await launch();
    await expect(chatInput(await activeChat(app))).toBeVisible();

    const overlay = await openRawEditor(app);
    const editor = overlay.getByTestId('models-json-editor');
    await replaceText(editor, `${onDisk.trimEnd()}\n\n`);
    // Save takes the checked edit: the page has told main it holds unsaved text
    await expect(overlay.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    const question = overlay.getByRole('alertdialog');
    await clickMenu(app, 'damocles.showCommands');
    await expect(question).toContainText('Save your changes to models.json?');
    await question.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(question).toBeHidden();
    await expect(overlay.getByRole('heading', { name: 'models.json', exact: true })).toBeVisible();

    await clickMenu(app, 'damocles.showCommands');
    await question.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(settingsModal(overlay)).toBeHidden();
    expect(fs.readFileSync(modelsJsonPath(home), 'utf8')).toBe(onDisk);
  } finally {
    await stub.close();
  }
});
