import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { expect, panelIdOf, test } from './support/fixtures';
import { readUserSettings, seedStubModel } from './support/hermetic';
import { sendPrompt } from './support/loopback-agent';
import { agentRequests, startOpenAIStub, STUB_MODEL_ID } from './support/openai-stub';
import { openProjectChat } from './support/screenshots';
import { closeSettingsModal, openSettingsModal, setContentSize, settingsRow } from './support/settings';
import { shellPage, shellState } from './support/shell';
import { clickSectionAction } from './support/shell-ui';
import { awaitTurnEnd, hostMessages, recordHostMessages } from './support/ui';
import { modelsJsonPath, readModelsFile } from './support/user-models';
import { withStub } from './support/worktree-chat';
import { worktreeRepo } from './support/worktree-repo';

// New Chat on an empty new chat focuses it instead of opening another, also in a trusted git project, where core reports every
// chat's worktree state, and gives it what a fresh chat would get.

// Hand off stays a header button only while the chat is at least 25rem wide.
const DEFAULT_WINDOW = [1280, 820] as const;

const chatPageCount = (app: ElectronApplication): Promise<number> =>
  app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((contents) => !contents.isDestroyed() && contents.getURL().includes('/panel/')).length);

test('New Chat on the empty new chat of a trusted git project keeps that chat and opens no page', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async () => {
    const { app } = await launch();
    const tab = await openProjectChat(app, repo.project);
    await setContentSize(app, ...DEFAULT_WINDOW);
    // Hand off shows once core reported the chat's worktree state (none, in the project folder)
    await expect(tab.getByTestId('chat-header-hand-off')).toBeVisible();
    const chatId = `new:${panelIdOf(tab)}`;
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(chatId);
    const pages = await chatPageCount(app);

    const shell = await shellPage(app);
    await clickSectionAction(shell, 'new-chat');
    const projectKey = (await shellState(app)).selected.projectKey;
    await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);

    expect((await shellState(app)).selected.chatId).toBe(chatId);
    expect(await chatPageCount(app)).toBe(pages);
  });
});

test('New Chat on an empty new chat after the default model changed gives it the new default, which its send runs on', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    // both models served by the stub, GPT-6 Luna the default
    const model = (id: string) => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 272000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    fs.writeFileSync(path.join(home.agentDir, 'models.json'), JSON.stringify({ providers: { openai: { baseUrl: stub.baseUrl, api: 'openai-completions', models: [model(STUB_MODEL_ID), model('gpt-6.2-sol')] } } }, null, 2));
    const { app } = await launch();
    const tab = await openProjectChat(app, home.project);
    const chatId = `new:${panelIdOf(tab)}`;
    const picker = tab.getByTestId('composer-model');
    await expect(picker).toContainText('GPT-6 Luna');
    await recordHostMessages(tab);

    const overlay = await openSettingsModal(app, 'defaults');
    await settingsRow(overlay, 'damocles.model').getByRole('combobox').click();
    await overlay.getByRole('option', { name: /^GPT-6\.2 Sol(?! \()/ }).click();
    await expect.poll(() => readUserSettings(home)['damocles.model']).toBe('gpt-6.2-sol');
    await closeSettingsModal(overlay);
    // core tells the chat the new default with the model it runs, in one message: the chat the user sits in keeps its model
    const toldDefault = async () => (await hostMessages(tab, 'modelUpdate')).filter((message) => String(message.defaultModel).endsWith('gpt-6.2-sol'));
    await expect.poll(async () => (await toldDefault()).length).toBeGreaterThan(0);
    expect(String((await toldDefault()).at(-1)?.activeModel)).not.toContain('gpt-6.2-sol');
    expect(await picker.textContent()).toContain('GPT-6 Luna');

    const pages = await chatPageCount(app);
    const shell = await shellPage(app);
    await shell.evaluate((key) => window.damoclesShell!.newChat(key), (await shellState(app)).selected.projectKey);
    await expect(picker).toContainText('GPT-6.2 Sol');
    expect((await shellState(app)).selected.chatId).toBe(chatId);
    expect(await chatPageCount(app)).toBe(pages);

    await sendPrompt(tab, 'Which model answers?');
    await awaitTurnEnd(tab);
    expect((agentRequests(stub).at(-1)?.body as { model?: string } | undefined)?.model).toBe('gpt-6.2-sol');
  } finally {
    await stub.close();
  }
});

test('New Chat on an empty new chat after models.json changed gives it the definition as the file is then, which its send reaches', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const tab = await openProjectChat(app, home.project);
    const chatId = `new:${panelIdOf(tab)}`;
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(chatId);
    // the chat's session started on the definition models.json first held
    await expect(tab.getByTestId('composer-model')).toContainText('GPT-6 Luna');

    // the same model, served at another address of the stub
    const models = readModelsFile(modelsJsonPath(home));
    const openai = models.providers.openai!;
    openai.baseUrl = stub.baseUrl.replace(/\/v1$/, '/v2');
    fs.writeFileSync(modelsJsonPath(home), JSON.stringify(models, null, 2));

    const pages = await chatPageCount(app);
    const shell = await shellPage(app);
    await shell.evaluate((key) => window.damoclesShell!.newChat(key), (await shellState(app)).selected.projectKey);
    expect((await shellState(app)).selected.chatId).toBe(chatId);
    expect(await chatPageCount(app)).toBe(pages);

    await sendPrompt(tab, 'Which address answers?');
    await awaitTurnEnd(tab);
    expect(agentRequests(stub).at(-1)?.url).toBe('/v2/chat/completions');
  } finally {
    await stub.close();
  }
});
