import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { activeChat, expect, nextChat, test } from './support/fixtures';
import { seedStubModel, writeUserSettings, type HermeticHome } from './support/hermetic';
import { agentRequests, chatRequests, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { closeSettingsModal, openSettingsModal } from './support/settings';
import { awaitTurnEnd, chatInput, clickMenu } from './support/ui';
import { addThroughSettings, QWEN } from './support/user-models';

// A compatible endpoint on this computer, added through Settings and used by the chat.

interface ChatMessage {
  role: string;
  content: unknown;
}

/** A hand-written LM Studio provider at `baseUrl`, as a user writes it into models.json; the literal key is LM Studio's own. */
function lmstudioProvider(baseUrl: string): Record<string, unknown> {
  return { name: 'LM Studio', baseUrl, api: 'openai-completions', apiKey: 'lm-studio', models: [{ ...QWEN, contextWindow: 32768, maxTokens: 4096, input: ['text'] }] };
}

function modelsPath(home: HermeticHome): string {
  return path.join(home.agentDir, 'models.json');
}

/** The stub model as the default model, plus `lmstudio` beside it in models.json. */
function seedWithLmStudio(home: HermeticHome, stub: OpenAIStub, lmstudioUrl: string = stub.baseUrl): void {
  seedStubModel(home, stub.baseUrl);
  const models = JSON.parse(fs.readFileSync(modelsPath(home), 'utf8')) as { providers: Record<string, unknown> };
  models.providers['lmstudio'] = lmstudioProvider(lmstudioUrl);
  fs.writeFileSync(modelsPath(home), JSON.stringify(models, null, 2));
}

async function pickModel(tab: Page, name: string): Promise<void> {
  await tab.getByTestId('composer-model').click();
  const menu = tab.getByTestId('composer-model-menu');
  await menu.locator('[data-testid="composer-model-option"]').filter({ hasText: name }).click();
  await expect(menu).toBeHidden();
  await expect(tab.getByTestId('composer-model')).toContainText(name);
}

async function pickerOptions(tab: Page): Promise<Locator> {
  await tab.getByTestId('composer-model').click();
  return tab.getByTestId('composer-model-menu').locator('[data-testid="composer-model-option"]');
}

async function sendAndAwait(tab: Page, text: string): Promise<void> {
  await chatInput(tab).fill(text);
  await chatInput(tab).press('Enter');
  await expect(tab.getByText(`Echo: ${text}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
}

/** The agent request that carried `text`. */
function requestCarrying(stub: OpenAIStub, text: string): { model?: string; messages?: ChatMessage[] } | undefined {
  return agentRequests(stub).map((r) => r.body as { model?: string; messages?: ChatMessage[] }).find((body) => JSON.stringify(body.messages).includes(text));
}

async function savedSessionId(tab: Page): Promise<string | undefined> {
  return tab.evaluate(() => (window.damoclesBridge!.getState() as { sessionId?: string } | undefined)?.sessionId);
}

function sessionEntries(home: HermeticHome, sessionId: string): Record<string, unknown>[] {
  const files = (fs.readdirSync(home.agentDir, { recursive: true }) as string[]).filter((entry) => entry.endsWith(`_${sessionId}.jsonl`));
  expect(files).toHaveLength(1);
  return fs.readFileSync(path.join(home.agentDir, files[0]!), 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('a server added in Settings lands in the list, runs a chat on its model, and the chat keeps it after a reload', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub({ models: [{ id: QWEN.id, contextLength: 32768 }] });
  try {
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await addThroughSettings(app, stub.baseUrl);
    await expect(overlay.getByTestId('user-provider-row-lmstudio').getByTestId('user-provider-status')).toHaveText('No key needed');
    await closeSettingsModal(overlay);
    // Settings never writes a key into models.json; a keyless server gets none at all
    expect(fs.readFileSync(modelsPath(home), 'utf8')).not.toContain('apiKey');

    await pickModel(tab, QWEN.name);
    await sendAndAwait(tab, 'Hello from the local server');
    const body = requestCarrying(stub, 'Hello from the local server');
    expect(body?.model).toBe(QWEN.id);
    expect(JSON.stringify(body?.messages)).toContain(`You are powered by the model named ${QWEN.name}.`);
    // Damocles' model section replaces pi's own, so the prompt names the model once
    expect(JSON.stringify(body?.messages)).not.toContain('provider: lmstudio');
    expect(JSON.stringify(body?.messages).match(/You are powered by the model/g)).toHaveLength(1);

    const sessionId = await savedSessionId(tab);
    expect(sessionId).toBeTruthy();
    const entries = sessionEntries(home, sessionId!);
    const recorded = entries.some((entry) => (entry['type'] === 'model_change' && entry['provider'] === 'lmstudio' && entry['modelId'] === QWEN.id)
      || (entry['type'] === 'message' && (entry['message'] as { role?: string; provider?: string; model?: string } | undefined)?.role === 'assistant'
        && (entry['message'] as { provider?: string }).provider === 'lmstudio' && (entry['message'] as { model?: string }).model === QWEN.id));
    expect(recorded).toBe(true);

    await tab.reload();
    await expect(chatInput(tab)).toBeVisible();
    await expect(tab.getByTestId('composer-model')).toContainText(QWEN.name);
    await sendAndAwait(tab, 'Still local after the reload');
    expect(requestCarrying(stub, 'Still local after the reload')?.model).toBe(QWEN.id);
  } finally {
    await stub.close();
  }
});

test('a server that needs a key gets the key saved in Settings, which never reaches models.json', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const KEY = 'sk-e2e-local-not-real';
  const stub = await startOpenAIStub({ models: [{ id: QWEN.id }], requireKey: KEY });
  try {
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await addThroughSettings(app, stub.baseUrl, KEY);
    await expect(overlay.getByTestId('user-provider-row-lmstudio').getByTestId('user-provider-status')).toHaveText('Key saved');
    // content() serializes attributes, never what a field holds, so each field's value is read too
    const fieldsHoldingKey = async (): Promise<string[]> => (await overlay.locator('input, textarea').evaluateAll((fields) => fields.map((field) => (field as HTMLInputElement).value))).filter((value) => value.includes(KEY));
    expect(await overlay.content()).not.toContain(KEY);
    expect(await fieldsHoldingKey()).toEqual([]);
    await overlay.getByTestId('user-provider-row-lmstudio').getByTestId('user-provider-edit').click();
    await expect(overlay.getByTestId('endpoint-api-key')).toHaveValue('');
    expect(await fieldsHoldingKey()).toEqual([]);
    await closeSettingsModal(overlay);
    for (const file of ['models.json', 'models.applied.json', 'models.damocles.json']) expect(fs.readFileSync(path.join(home.agentDir, file), 'utf8')).not.toContain(KEY);

    await pickModel(tab, QWEN.name);
    await sendAndAwait(tab, 'Hello with a key');
    const sent = chatRequests(stub).find((request) => JSON.stringify(request.body).includes('Hello with a key'));
    expect(sent?.authorization).toBe(`Bearer ${KEY}`);
  } finally {
    await stub.close();
  }
});

test('a syntax error typed into models.json keeps the model working and shows the error with its line and column', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedWithLmStudio(home, stub);
    writeUserSettings(home, { 'damocles.model': `lmstudio/${QWEN.id}` });
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(tab.getByTestId('composer-model')).toContainText(QWEN.name);
    await sendAndAwait(tab, 'Before the bad edit');

    const valid = fs.readFileSync(modelsPath(home), 'utf8');
    // a comma dropped between two properties, as a hand edit leaves it
    fs.writeFileSync(modelsPath(home), valid.replace('"api": "openai-completions",\n      "apiKey"', '"api": "openai-completions"\n      "apiKey"'));
    expect(fs.readFileSync(modelsPath(home), 'utf8')).not.toBe(valid);

    const overlay = await openSettingsModal(app, 'accounts');
    const banner = overlay.getByTestId('user-models-file-error');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('models.json has an error');
    await expect(overlay.getByTestId('user-models-file-error-detail')).toHaveText(/^Line \d+, column \d+: .+/);
    await expect(overlay.getByTestId('user-models-open-file')).toHaveText('Open models.json');
    await expect(overlay.getByTestId('user-models-copy-error')).toHaveText('Copy error');
    await expect(overlay.getByTestId('user-provider-row-lmstudio')).toBeVisible();
    await closeSettingsModal(overlay);

    await sendAndAwait(tab, 'After the bad edit');
    expect(requestCarrying(stub, 'After the bad edit')?.model).toBe(QWEN.id);

    // a chat starts on the last valid snapshot while the file stays broken
    const known = [tab, ...app.windows()];
    await clickMenu(app, 'damocles.newChat');
    const fresh = await nextChat(app, known);
    await expect(fresh.getByTestId('composer-model')).toContainText(QWEN.name);
    await sendAndAwait(fresh, 'A new chat on the kept snapshot');
    expect(requestCarrying(stub, 'A new chat on the kept snapshot')?.model).toBe(QWEN.id);
  } finally {
    await stub.close();
  }
});

test('a chat started right after a valid outside edit of models.json runs on the edited file', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const first = await startOpenAIStub();
  const second = await startOpenAIStub();
  try {
    seedWithLmStudio(home, first);
    writeUserSettings(home, { 'damocles.model': `lmstudio/${QWEN.id}` });
    const { app } = await launch();
    const tab = await activeChat(app);
    await sendAndAwait(tab, 'On the first server');
    expect(requestCarrying(first, 'On the first server')?.model).toBe(QWEN.id);

    const models = JSON.parse(fs.readFileSync(modelsPath(home), 'utf8')) as { providers: Record<string, Record<string, unknown>> };
    models.providers['lmstudio']!['baseUrl'] = second.baseUrl;
    fs.writeFileSync(modelsPath(home), JSON.stringify(models, null, 2));

    // no wait for the file watch: the chat's start applies the file as it then is
    const known = [tab, ...app.windows()];
    await clickMenu(app, 'damocles.newChat');
    const fresh = await nextChat(app, known);
    await sendAndAwait(fresh, 'On the edited server');
    expect(requestCarrying(second, 'On the edited server')?.model).toBe(QWEN.id);
    expect(requestCarrying(first, 'On the edited server')).toBeUndefined();
  } finally {
    await first.close();
    await second.close();
  }
});

test('deleting a provider takes its models out of the picker, and a chat that used one starts on the default model', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedWithLmStudio(home, stub);
    let desktop = await launch();
    let tab = await activeChat(desktop.app);
    await expect(chatInput(tab)).toBeVisible();
    await pickModel(tab, QWEN.name);
    await sendAndAwait(tab, 'On the local model');
    expect(requestCarrying(stub, 'On the local model')?.model).toBe(QWEN.id);

    const overlay = await openSettingsModal(desktop.app, 'accounts');
    await overlay.getByTestId('user-provider-row-lmstudio').getByTestId('user-provider-edit').click();
    await overlay.getByTestId('endpoint-delete').click();
    const dialog = overlay.getByTestId('endpoint-delete-confirm');
    await expect(dialog).toContainText('Delete LM Studio?');
    await expect(dialog).toContainText('Its models leave every picker. Chats that use them switch to your default model.');
    await dialog.getByTestId('confirm-action').click();
    await expect(overlay.getByTestId('endpoint-form')).toHaveCount(0);
    await expect(overlay.getByTestId('user-provider-row-lmstudio')).toHaveCount(0);
    await closeSettingsModal(overlay);
    expect(JSON.parse(fs.readFileSync(modelsPath(home), 'utf8')).providers).not.toHaveProperty('lmstudio');

    const options = await pickerOptions(tab);
    await expect(options.filter({ hasText: 'GPT-6 Luna' }).first()).toBeVisible();
    await expect(options.filter({ hasText: QWEN.name })).toHaveCount(0);
    await tab.keyboard.press('Escape');

    await desktop.close();
    desktop = await launch();
    tab = await activeChat(desktop.app);
    await expect(chatInput(tab)).toBeVisible();
    await expect(tab.getByTestId('composer-model')).not.toContainText(QWEN.name);
    await sendAndAwait(tab, 'Back on the default model');
    expect(requestCarrying(stub, 'Back on the default model')?.model).toBe('gpt-6-luna');
  } finally {
    await stub.close();
  }
});
