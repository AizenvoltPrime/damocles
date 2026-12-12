import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import type { DesktopApp, LaunchOptions } from './support/app';
import { activeChat, expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { startLlamaRouterStub, type LlamaRouterStub, type LlamaRouterStubOptions } from './support/llama-router-stub';
import { startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { closeSettingsModal, openSettingsModal } from './support/settings';
import { openedExternally, recordOpenExternal } from './support/updates';
import { awaitTurnEnd, chatInput } from './support/ui';
import { addRouterThroughSettings } from './support/user-models';

// A llama.cpp router added in Settings, its model states, load and unload, the chat picker's Load and Hugging Face
// downloads, against a stub router that is also the Hugging Face API.

const ROUTER = 'Home llama.cpp';
const HF_TOKEN = 'hf_e2e_not_a_real_token';

const QWEN = 'Qwen3-30B-A3B';
const LLAMA = 'Llama-3.1-8B';
const MISTRAL = 'Mistral-Small-24B';

interface Setup {
  desktop: DesktopApp;
  app: ElectronApplication;
  tab: Page;
  router: LlamaRouterStub;
  chat: OpenAIStub;
}

type Launch = (options?: LaunchOptions) => Promise<DesktopApp>;

/** The app with the stub as Hugging Face and a fake ambient token, so no real token reaches the stub. */
async function launchOn(launch: Launch, router: LlamaRouterStub): Promise<{ desktop: DesktopApp; tab: Page }> {
  const desktop = await launch({ env: { DAMOCLES_E2E_HOOKS: '1', DAMOCLES_E2E_HUGGING_FACE_URL: router.huggingFaceUrl, HF_TOKEN } });
  const tab = await activeChat(desktop.app);
  await expect(chatInput(tab)).toBeVisible();
  return { desktop, tab };
}

async function start(launch: Launch, home: HermeticHome, options: LlamaRouterStubOptions): Promise<Setup> {
  const chat = await startOpenAIStub();
  const router = await startLlamaRouterStub(options);
  seedStubModel(home, chat.baseUrl);
  const { desktop, tab } = await launchOn(launch, router);
  return { desktop, app: desktop.app, tab, router, chat };
}

const modelRow = (overlay: Page, id: string): Locator => overlay.locator(`[data-testid="llama-model-row"][data-model="${id}"]`);
const pickerOption = (tab: Page, name: string): Locator => tab.getByTestId('composer-model-menu').getByTestId('composer-model-option').filter({ hasText: name });

async function openPicker(tab: Page): Promise<void> {
  await tab.getByTestId('composer-model').click();
  await expect(tab.getByTestId('composer-model-menu')).toBeVisible();
}

async function chatOn(tab: Page, router: LlamaRouterStub, model: string, text: string): Promise<void> {
  await pickerOption(tab, model).click();
  // the closing menu hands focus back to its trigger, where Enter would open it again
  await expect(tab.getByTestId('composer-model-menu')).toBeHidden();
  await expect(tab.getByTestId('composer-model')).toContainText(model);
  await chatInput(tab).fill(text);
  await chatInput(tab).press('Enter');
  await expect(tab.getByText(`Echo: ${text}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
  const sent = router.requests.filter((request) => request.path === '/v1/chat/completions').map((request) => request.body as { model?: string; messages?: unknown[] });
  expect(sent.some((body) => body.model === model && JSON.stringify(body.messages).includes(text))).toBe(true);
}

test('the router page shows the states core reports, asks before loading beside a loaded model, and Load and Unload change what the chat can pick', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const { app, tab, router, chat } = await start(launch, home, {
    models: [{ id: QWEN, state: 'loaded' }, { id: LLAMA, state: 'unloaded' }, { id: MISTRAL, state: 'unloaded', failsToLoad: true }],
    loadMs: 3000,
  });
  try {
    const overlay = await addRouterThroughSettings(app, router.serverUrl, ROUTER);
    await expect(overlay.getByTestId('llama-router-meta')).toHaveText(`Router · ${new URL(router.serverUrl).host}`);
    await expect(overlay.getByTestId('llama-router-status')).toHaveText('1 loaded');
    await expect(overlay.getByTestId('llama-models-meta')).toHaveText('1 loaded of 3');
    await expect(modelRow(overlay, QWEN).getByTestId('llama-model-state')).toHaveText('Loaded');
    await expect(modelRow(overlay, LLAMA).getByTestId('llama-model-state')).toHaveText('Not loaded');

    await overlay.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect(overlay.getByTestId('llama-router-test-result')).toHaveText('Connected. The server lists 3 models.');

    // with another model loaded, Load asks first; loading beside it keeps it loaded
    await overlay.getByRole('button', { name: `Load: ${LLAMA}`, exact: true }).click();
    const ask = overlay.getByRole('dialog', { name: 'Unload other models first?', exact: true });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText(QWEN);
    await ask.getByRole('button', { name: 'Load beside them', exact: true }).click();
    await expect(ask).toBeHidden();
    await expect(modelRow(overlay, LLAMA).getByTestId('llama-model-state')).toHaveText(/^Loading…/);
    await expect(overlay.getByRole('button', { name: `Unload: ${LLAMA}`, exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(modelRow(overlay, LLAMA).getByTestId('llama-model-state')).toHaveText('Loaded');
    await expect(overlay.getByTestId('llama-router-status')).toHaveText('2 loaded');
    expect(router.state(QWEN)).toBe('loaded');

    // a load the router fails shows core's reason and Retry
    await overlay.getByRole('button', { name: `Load: ${MISTRAL}`, exact: true }).click();
    await overlay.getByRole('dialog', { name: 'Unload other models first?', exact: true }).getByRole('button', { name: 'Load beside them', exact: true }).click();
    await expect(modelRow(overlay, MISTRAL).getByTestId('llama-model-state')).toHaveText(/^Failed: /, { timeout: 30_000 });
    await expect(overlay.getByRole('button', { name: `Retry: ${MISTRAL}`, exact: true })).toBeVisible();
    await closeSettingsModal(overlay);

    // the loaded model is pickable and runs the chat; the failed one is listed and cannot be picked
    await openPicker(tab);
    await expect(pickerOption(tab, MISTRAL)).toHaveAttribute('data-unavailable', 'router-unloaded');
    await expect(pickerOption(tab, LLAMA)).not.toHaveAttribute('data-unavailable');
    await chatOn(tab, router, LLAMA, 'Hello from the router');

    const again = await openSettingsModal(app, 'accounts');
    await again.getByRole('button', { name: `Manage: ${ROUTER}`, exact: true }).click();
    await again.getByRole('button', { name: `Unload: ${LLAMA}`, exact: true }).click();
    await expect(again.getByRole('button', { name: `Load: ${LLAMA}`, exact: true })).toBeVisible({ timeout: 30_000 });
    expect(router.state(LLAMA)).toBe('unloaded');
    await closeSettingsModal(again);

    await openPicker(tab);
    await expect(pickerOption(tab, LLAMA)).toHaveAttribute('data-unavailable', 'router-unloaded');
    await expect(pickerOption(tab, LLAMA).getByTestId('composer-model-router-state')).toHaveText('Not loaded');
  } finally {
    await router.close();
    await chat.close();
  }
});

test('the chat picker loads a router model without leaving the chat, and the model becomes pickable', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const { app, tab, router, chat } = await start(launch, home, { models: [{ id: LLAMA, state: 'unloaded' }], loadMs: 2500 });
  try {
    const overlay = await addRouterThroughSettings(app, router.serverUrl, ROUTER);
    await expect(modelRow(overlay, LLAMA).getByTestId('llama-model-state')).toHaveText('Not loaded');
    await closeSettingsModal(overlay);

    await openPicker(tab);
    await expect(pickerOption(tab, LLAMA)).toHaveAttribute('data-unavailable', 'router-unloaded');
    await tab.getByRole('menuitem', { name: `Load ${LLAMA}`, exact: true }).click();
    // the menu stays open on the chat and shows the load until core reports the model loaded
    await expect(tab.getByTestId('composer-model-menu')).toBeVisible();
    await expect(pickerOption(tab, LLAMA).getByTestId('composer-model-router-state')).toHaveAttribute('data-state', 'loading');
    await expect(pickerOption(tab, LLAMA).getByTestId('composer-model-router-state')).toHaveAttribute('data-state', 'loaded', { timeout: 30_000 });
    await expect(tab.getByRole('menuitemradio', { name: `${LLAMA} Unpriced Loaded`, exact: true })).toBeVisible();
    await expect(pickerOption(tab, LLAMA)).not.toHaveAttribute('data-unavailable');
    const loads = router.requests.filter((request) => request.path === '/models/load');
    expect(loads.map((request) => request.body)).toEqual([{ model: LLAMA }]);

    await chatOn(tab, router, LLAMA, 'Loaded from the picker');
  } finally {
    await router.close();
    await chat.close();
  }
});

test('the picker lists a router\'s models loaded first, then by kind with its tag, reorders on an unload without writing the files, and keeps the kind order offline', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const PRESET = 'qwen3.8-27b';
  const CACHED = 'bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M';
  const { desktop, app, tab, router, chat } = await start(launch, home, {
    models: [
      { id: PRESET, source: 'preset', state: 'unloaded', args: ['llama', 'serve', '--hf-repo-draft', 'z-lab/Qwen3.8-27B-DFlash2-GGUF', '--alias', PRESET, '--hf-repo', 'unsloth/Qwen3.8-27B-GGUF'] },
      { id: 'my-finetune', source: 'models_dir', state: 'unloaded' },
      { id: 'unsloth/Qwen3.8-27B-GGUF:Q4_K_M', source: 'cache', state: 'unloaded' },
      { id: 'z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M', source: 'cache', state: 'unloaded' },
      { id: CACHED, source: 'cache', state: 'loaded' },
    ],
  });
  const routerRows = (page: Page): Locator => page.getByTestId('composer-model-menu').getByTestId('composer-model-option').filter({ has: page.getByTestId('composer-model-router-state') });
  const files = (): string[] => ['models.json', 'models.damocles.json'].map((file) => fs.readFileSync(path.join(home.agentDir, file), 'utf8'));
  try {
    const overlay = await addRouterThroughSettings(app, router.serverUrl, ROUTER);
    await expect(modelRow(overlay, CACHED).getByTestId('llama-model-state')).toHaveText('Loaded');
    await closeSettingsModal(overlay);

    await openPicker(tab);
    const rows = routerRows(tab);
    await expect(rows.getByTestId('composer-model-name')).toHaveText(['Llama-3.2-3B-Instruct', 'my-finetune', PRESET, 'Qwen3.8-27B', 'Qwen3.8-27B-DFlash2']);
    await expect(rows.getByTestId('composer-model-router-kind')).toHaveText(['hf cache', 'models dir', 'preset', `hf cache · same repo as ${PRESET}`, `hf cache · draft for ${PRESET}`]);
    await expect(rows.nth(3).getByTestId('composer-model-router-kind').locator('bdi')).toHaveText(PRESET);
    await tab.keyboard.press('Escape');
    await expect(tab.getByTestId('composer-model-menu')).toBeHidden();

    // an unload changes no kind and no model entry
    const before = files();
    const again = await openSettingsModal(app, 'accounts');
    await again.getByRole('button', { name: `Manage: ${ROUTER}`, exact: true }).click();
    await modelRow(again, CACHED).getByRole('button', { name: /^Unload/ }).click();
    await expect(modelRow(again, CACHED).getByTestId('llama-model-state')).toHaveText('Not loaded', { timeout: 30_000 });
    await closeSettingsModal(again);
    await openPicker(tab);
    await expect(rows.getByTestId('composer-model-name')).toHaveText(['my-finetune', PRESET, 'Llama-3.2-3B-Instruct', 'Qwen3.8-27B', 'Qwen3.8-27B-DFlash2']);
    expect(files()).toEqual(before);

    // a new run never asks the router on its own: the order comes from the kinds the sidecar keeps
    await desktop.close();
    router.setDown(true);
    const next = await launchOn(launch, router);
    await openPicker(next.tab);
    await expect(routerRows(next.tab)).toHaveCount(0);
    const offline = next.tab.getByTestId('composer-model-menu').getByTestId('composer-model-option').filter({ has: next.tab.getByTestId('composer-model-router-kind') });
    await expect(offline.getByTestId('composer-model-name')).toHaveText(['my-finetune', PRESET, 'Llama-3.2-3B-Instruct', 'Qwen3.8-27B', 'Qwen3.8-27B-DFlash2']);
  } finally {
    await router.close();
    await chat.close();
  }
});

test('a router model whose template reports effort levels offers exactly those, and a level turns thinking on in its request', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const { app, tab, router, chat } = await start(launch, home, { models: [{ id: QWEN, state: 'loaded', effortLevels: ['low', 'medium', 'xhigh'] }] });
  try {
    const overlay = await addRouterThroughSettings(app, router.serverUrl, ROUTER);
    await expect(modelRow(overlay, QWEN).getByTestId('llama-model-state')).toHaveText('Loaded');
    await closeSettingsModal(overlay);

    await openPicker(tab);
    await pickerOption(tab, QWEN).click();
    await expect(tab.getByTestId('composer-model-menu')).toBeHidden();
    await expect(tab.getByTestId('composer-model')).toContainText(QWEN);
    await openPicker(tab);
    const efforts = tab.getByTestId('composer-model-menu').getByTestId('composer-effort-option');
    await expect(efforts).toHaveText(['Low', 'Medium', 'Extra High'], { timeout: 30_000 });
    await efforts.filter({ hasText: 'Extra High' }).click();
    await expect(efforts.filter({ hasText: 'Extra High' })).toHaveAttribute('aria-checked', 'true');
    await tab.keyboard.press('Escape');
    await expect(tab.getByTestId('composer-model-menu')).toBeHidden();

    await chatInput(tab).fill('Think it through');
    await chatInput(tab).press('Enter');
    await expect(tab.getByText('Echo: Think it through', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(tab);
    const sent = router.requests.filter((request) => request.path === '/v1/chat/completions').map((request) => request.body);
    expect(sent.at(-1)).toMatchObject({ model: QWEN, chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'xhigh' } });
  } finally {
    await router.close();
    await chat.close();
  }
});

test('a router started with --api-key shows a wrong key as rejected, then lists, loads, searches and chats with the right one', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const routerKey = 'sk-e2e-router-key';
  const { app, tab, router, chat } = await start(launch, home, {
    models: [{ id: LLAMA, state: 'unloaded' }],
    repos: [{ id: 'Qwen/Qwen3-4B-GGUF', downloads: 182_000, files: [{ name: 'Q4_K_M', size: 2_500_000_000 }] }],
    loadMs: 1500,
    apiKey: routerKey,
  });
  try {
    const overlay = await addRouterThroughSettings(app, router.serverUrl, ROUTER, 'sk-e2e-wrong-key');
    const banner = overlay.getByTestId('llama-router-unreachable');
    await expect(banner).toContainText('The server rejected the key (401).', { timeout: 30_000 });
    await expect(overlay.getByTestId('llama-router-status')).toHaveText('Key rejected');
    await overlay.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect(overlay.getByTestId('llama-router-test-result')).toHaveAttribute('data-outcome', 'keyRejected');
    await expect(overlay.getByTestId('llama-router-test-result')).toHaveText('The server rejected the key (401).');

    // the edit form keeps the key write-only: it shows only that one is saved, and takes a new one
    await overlay.getByTestId('llama-router-edit').click();
    const form = overlay.getByTestId('llama-router-form');
    await expect(form.getByTestId('endpoint-key-state')).toContainText('Key saved');
    await expect(form.getByTestId('endpoint-api-key')).toHaveValue('');
    await form.getByTestId('endpoint-api-key').fill(routerKey);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden({ timeout: 30_000 });
    await expect(banner).toBeHidden({ timeout: 30_000 });
    await expect(modelRow(overlay, LLAMA).getByTestId('llama-model-state')).toHaveText('Not loaded');

    await overlay.getByRole('button', { name: `Load: ${LLAMA}`, exact: true }).click();
    await expect(modelRow(overlay, LLAMA).getByTestId('llama-model-state')).toHaveText('Loaded', { timeout: 30_000 });
    await overlay.getByLabel('Search Hugging Face', { exact: true }).fill('4b');
    await overlay.getByLabel('Search Hugging Face', { exact: true }).press('Enter');
    await expect(overlay.getByRole('button', { name: 'Download: Qwen/Qwen3-4B-GGUF', exact: true })).toBeVisible({ timeout: 30_000 });
    await closeSettingsModal(overlay);

    await openPicker(tab);
    await chatOn(tab, router, LLAMA, 'Hello from a keyed router');

    // every router call carried a key, the right one from the fix on; Hugging Face got only its own token
    const routerCalls = router.requests.filter((request) => !request.path.startsWith('/api/'));
    expect(routerCalls.every((request) => request.authorization === `Bearer ${routerKey}` || request.authorization === 'Bearer sk-e2e-wrong-key')).toBe(true);
    const fixedAt = routerCalls.findIndex((request) => request.authorization === `Bearer ${routerKey}`);
    expect(routerCalls.slice(fixedAt).every((request) => request.authorization === `Bearer ${routerKey}`)).toBe(true);
    expect(routerCalls.filter((request) => request.path === '/models/load').map((request) => request.authorization)).toEqual([`Bearer ${routerKey}`]);
    expect(routerCalls.some((request) => request.path === '/v1/chat/completions' && request.authorization === `Bearer ${routerKey}`)).toBe(true);
    const hf = router.requests.filter((request) => request.path.startsWith('/api/models'));
    expect(hf.length).toBeGreaterThan(0);
    expect(hf.every((request) => request.authorization === `Bearer ${HF_TOKEN}`)).toBe(true);
  } finally {
    await router.close();
    await chat.close();
  }
});

test('the router page shows loading, empty and unreachable states, recovers on Try again, and downloads from Hugging Face with a warning on a gated repository', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const { desktop, app, router, chat } = await start(launch, home, {
    repos: [
      { id: 'Qwen/Qwen3-4B-GGUF', downloads: 182_000, files: [{ name: 'Q4_K_M', size: 2_500_000_000 }, { name: 'Q8_0', size: 4_300_000_000 }] },
      { id: 'google/gemma-3-4b-it-qat-q4_0-gguf', downloads: 96_000, gated: 'manual', files: [{ name: 'Q4_0', size: 3_200_000_000 }] },
    ],
  });
  try {
    await recordOpenExternal(app);
    const overlay = await addRouterThroughSettings(app, router.serverUrl, ROUTER);
    await expect(overlay.getByTestId('llama-models-empty')).toContainText('No models on this router yet. Search Hugging Face to download one.');
    await expect(overlay.getByTestId('llama-router-status')).toHaveText('No model loaded');

    // unreachable: opening the page discovers again; Try again recovers once the router answers
    await overlay.getByTestId('accounts-sub-page-back').click();
    router.setDown(true);
    await overlay.getByRole('button', { name: `Manage: ${ROUTER}`, exact: true }).click();
    const banner = overlay.getByTestId('llama-router-unreachable');
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText(`Can't reach the router at ${router.serverUrl}`);
    await expect(overlay.getByTestId('llama-router-status')).toHaveText('Not reachable');
    router.setDown(false);
    await banner.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(banner).toBeHidden({ timeout: 30_000 });
    await expect(overlay.getByTestId('llama-models-empty')).toBeVisible();

    await overlay.getByTestId('llama-models-empty-search').click();
    const search = overlay.getByLabel('Search Hugging Face', { exact: true });
    await expect(search).toBeFocused();
    await search.fill('4b');
    await search.press('Enter');
    await expect(overlay.getByRole('button', { name: 'Download: Qwen/Qwen3-4B-GGUF', exact: true })).toBeVisible({ timeout: 30_000 });
    const hf = router.requests.filter((request) => request.path.startsWith('/api/models'));
    expect(hf.length).toBeGreaterThan(0);
    expect(hf.every((request) => request.authorization === `Bearer ${HF_TOKEN}`)).toBe(true);

    // a gated repository asks before anything downloads
    const gated = 'google/gemma-3-4b-it-qat-q4_0-gguf';
    await overlay.getByRole('button', { name: `Download: ${gated}`, exact: true }).click();
    const dialog = overlay.getByRole('dialog', { name: `${gated} is gated`, exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Open access page', exact: true }).click();
    // the access page is on the Hugging Face origin, which the e2e hook points at the stub
    await expect.poll(() => openedExternally(app)).toEqual([`${router.huggingFaceUrl}/${gated}`]);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(router.requests.some((request) => request.method === 'POST' && request.path === '/models')).toBe(false);

    await overlay.getByRole('button', { name: 'Download: Qwen/Qwen3-4B-GGUF', exact: true }).click();
    await expect(overlay.getByRole('button', { name: 'Cancel download: Qwen/Qwen3-4B-GGUF', exact: true })).toBeVisible();
    await expect(overlay.getByTestId('llama-hf-downloaded')).toHaveText('Downloaded', { timeout: 30_000 });
    await expect(overlay.getByRole('button', { name: 'Load: Qwen3-4B', exact: true })).toBeVisible({ timeout: 30_000 });
    expect(router.requests.filter((request) => request.method === 'POST' && request.path === '/models').map((request) => request.body)).toEqual([{ model: 'Qwen/Qwen3-4B-GGUF:Q4_K_M' }]);
    await closeSettingsModal(overlay);

    // loading: in a new run the page shows the skeleton until the router's first answer
    await desktop.close();
    const release = router.holdModels();
    const next = await launchOn(launch, router);
    const reopened = await openSettingsModal(next.desktop.app, 'accounts');
    await reopened.getByRole('button', { name: `Manage: ${ROUTER}`, exact: true }).click();
    await expect(reopened.getByTestId('llama-models-loading')).toBeVisible();
    release();
    await expect(reopened.getByRole('button', { name: 'Load: Qwen3-4B', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(reopened.getByTestId('llama-router-status')).toHaveText('No model loaded');
  } finally {
    await router.close();
    await chat.close();
  }
});
