import * as fs from 'node:fs';
import * as path from 'node:path';
import { PANEL_CHANNELS } from '../../../src/desktop/preload/panel-channels';
import { activeChat, expect, IPC_HANDLER_ERROR_ANNOTATION, test } from '../support/fixtures';
import type { HermeticHome } from '../support/hermetic';
import { seedStubModel } from '../support/hermetic';
import { saveScreenshot, settled, showTheme } from '../support/screenshots';
import { setContentSize } from '../support/settings';
import { shellPage } from '../support/shell';
import { chatInput } from '../support/ui';

const GPU = 'h-gpu-box';
const LONG_NAME = 'Qwen3 Coder 480B A35B Instruct FP8';

// A user model beside the stub, two located on a saved host that is not connected, and one whose API no route carries.
function seed(home: HermeticHome): void {
  seedStubModel(home, 'http://127.0.0.1:9/v1');
  const file = path.join(home.agentDir, 'models.json');
  const models = JSON.parse(fs.readFileSync(file, 'utf8')) as { providers: Record<string, unknown> };
  const model = (id: string, name: string) => ({ id, name, input: ['text'], contextWindow: 32768, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  models.providers['lmstudio'] = { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', apiKey: 'lm-studio', models: [model('qwen3-32b', 'Qwen3 32B')] };
  models.providers['vllm-gpu'] = { name: 'vLLM on gpu-box', baseUrl: 'http://10.0.0.7:8000/v1', api: 'openai-completions', apiKey: 'none', models: [model('qwen3-235b', 'Qwen3 235B'), model('qwen3-coder-480b', LONG_NAME)] };
  models.providers['vertex-gpu'] = { name: 'Vertex through gpu-box', baseUrl: 'http://10.0.0.8:8080', api: 'google-generative-ai', apiKey: 'none', models: [model('gemini-3-pro', 'Gemini 3 Pro')] };
  fs.writeFileSync(file, JSON.stringify(models, null, 2));
  const entry = (baseUrl: string) => ({ location: { kind: 'host', hostId: GPU }, baseUrlAtWrite: baseUrl, preset: 'other', secretHeaderNames: [], keyless: true, toolCalling: {} });
  fs.writeFileSync(path.join(home.agentDir, 'models.damocles.json'), JSON.stringify({
    providers: { 'vllm-gpu': entry('http://10.0.0.7:8000/v1'), 'vertex-gpu': entry('http://10.0.0.8:8080') },
    shown: {},
    routes: {},
  }));
  const host = { id: GPU, kind: 'ssh', destination: { kind: 'alias', alias: 'gpu-box.invalid' }, name: 'gpu-box', recentFolders: [], settings: {} };
  fs.writeFileSync(path.join(home.userData, 'remote-hosts.json'), JSON.stringify({ version: 1, authorities: {}, order: [], hosts: { [GPU]: host }, groupOrder: [] }));
}

test('the chat model picker: a user model, models on a host that is not connected with Connect, a refused Connect, and a failed attempt with its reason', async ({ home, launch }, testInfo) => {
  seed(home);
  const { app } = await launch();
  const chat = await activeChat(app);
  await expect(chatInput(chat)).toBeVisible();
  await setContentSize(app, 1280, 800);
  await showTheme(app, await shellPage(app), 'dark');

  // opened from the keyboard: a click main observed in the page would let the Enter below connect
  await chat.getByTestId('composer-model').focus();
  await chat.keyboard.press('Enter');
  const menu = chat.getByTestId('composer-model-menu');
  const row = (name: string) => menu.locator('[data-testid="composer-model-option"]').filter({ hasText: name }).locator('..');
  await expect(row('Qwen3 235B').getByTestId('composer-model-reason')).toHaveText('gpu-box is not connected');
  const connect = row('Qwen3 235B').getByTestId('composer-model-connect');
  await expect(connect).toHaveAttribute('aria-label', 'Connect to gpu-box for Qwen3 235B');
  // the menu's rows are too narrow for a Connect beside a long name: it goes under the name, which keeps a readable width and
  // shows whole on hover
  const longName = row(LONG_NAME).getByTestId('composer-model-name');
  await expect(longName).toHaveAttribute('title', LONG_NAME);
  const nameBox = (await longName.boundingBox())!;
  expect(nameBox.width).toBeGreaterThan(100);
  expect((await row(LONG_NAME).getByTestId('composer-model-connect').boundingBox())!.y).toBeGreaterThan(nameBox.y + nameBox.height);
  await connect.focus();
  await settled(chat);
  await saveScreenshot(chat, testInfo, 'picker-user-and-host-models', menu);

  // Playwright's keys never reach main's input hooks, so main refuses this Enter as it refuses a page script's call
  testInfo.annotations.push({ type: IPC_HANDLER_ERROR_ANNOTATION, description: PANEL_CHANNELS.connectHost });
  await chat.keyboard.press('Enter');
  await expect(row('Qwen3 235B').getByTestId('composer-model-connect-failed')).toHaveText("Couldn't start connecting to gpu-box.");
  await expect(connect).not.toHaveAttribute('aria-busy', 'true');
  await expect(connect).toBeFocused();
  await expect(row('Gemini 3 Pro').getByTestId('composer-model-reason')).toContainText("can't be reached through another machine");
  await settled(chat);
  await saveScreenshot(chat, testInfo, 'picker-connect-refused', menu);

  // a click main observed starts the connect, and the action waits for the attempt: a build without a server package fails
  // its handshake at once, one with a package finds no address for gpu-box.invalid
  await connect.click();
  const failed = /^(The Damocles server on gpu-box did not answer as expected\.|The address of gpu-box could not be found\.)$/;
  await expect(row('Qwen3 235B').getByTestId('composer-model-connect-failed')).toHaveText(failed, { timeout: 30_000 });
  await expect(connect).not.toHaveAttribute('aria-busy', 'true');
  await expect(row(LONG_NAME).getByTestId('composer-model-connect-failed')).toHaveText(failed);
  await settled(chat);
  await saveScreenshot(chat, testInfo, 'picker-connect-failed', menu);
});
