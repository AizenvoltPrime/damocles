import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect } from './fixtures';
import type { HermeticHome } from './hermetic';
import { openSettingsModal } from './settings';

export type ModelsFile = { providers: Record<string, Record<string, unknown>> };

export const modelsJsonPath = (home: HermeticHome): string => path.join(home.agentDir, 'models.json');
export const snapshotPath = (home: HermeticHome): string => path.join(home.agentDir, 'models.applied.json');

/** models.json, or the snapshot pi loads; the specs write neither with comments. */
export function readModelsFile(file: string): ModelsFile {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ModelsFile;
}

/** Makes main's next open-file dialogs answer `file`, as the user picking it does. */
export async function answerOpenDialog(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
  }, file);
}

/** Makes main's next save dialogs answer `file`. */
export async function answerSaveDialog(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: picked })) as typeof dialog.showSaveDialog;
  }, file);
}

/** Opens one of the Models & accounts list's "More actions" items: Edit models.json, Import a file…, Export models file…. */
export async function moreAction(overlay: Page, name: RegExp): Promise<void> {
  await expect(overlay.getByTestId('user-models-loading')).toHaveCount(0);
  await overlay.getByRole('button', { name: 'More actions', exact: true }).click();
  await overlay.getByRole('menuitem', { name }).click();
}

/** Opens the raw models.json editor from Settings and waits until core has loaded and checked the file. */
export async function openRawEditor(app: ElectronApplication): Promise<Page> {
  const overlay = await openSettingsModal(app, 'accounts');
  await moreAction(overlay, /^Edit models\.json/);
  await expect(overlay.getByRole('heading', { name: 'models.json', exact: true })).toBeVisible();
  await expect(overlay.getByTestId('models-json-editor').locator('.monaco-editor .view-line').first()).toBeVisible();
  await expect(overlay.getByTestId('models-json-status')).toHaveText('Valid');
  return overlay;
}

/** Adds a llama.cpp router at `serverUrl` through the chooser's router card and returns on its page, which watches it. */
export async function addRouterThroughSettings(app: ElectronApplication, serverUrl: string, name: string, apiKey?: string): Promise<Page> {
  const overlay = await openSettingsModal(app, 'accounts');
  await expect(overlay.getByTestId('user-models-loading')).toHaveCount(0);
  await overlay.getByTestId('user-models-add').click();
  await overlay.getByTestId('add-model-llama-router-card').click();
  await expect(overlay.getByRole('heading', { name: 'llama.cpp router', exact: true })).toBeFocused();
  const form = overlay.getByTestId('llama-router-form');
  await form.getByLabel('Display name', { exact: true }).fill(name);
  await form.getByLabel('Base URL', { exact: true }).fill(serverUrl);
  if (apiKey !== undefined) await form.getByTestId('endpoint-api-key').fill(apiKey);
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(overlay.getByRole('heading', { name, exact: true })).toBeVisible({ timeout: 30_000 });
  return overlay;
}

/** The model an LM Studio stub lists. */
export const QWEN = { id: 'qwen3-32b', name: 'Qwen3 32B' };

/** Adds an LM Studio server at `baseUrl` through Settings, as a user does, and returns once its row has landed. */
export async function addThroughSettings(app: ElectronApplication, baseUrl: string, apiKey?: string): Promise<Page> {
  const overlay = await openSettingsModal(app, 'accounts');
  await expect(overlay.getByTestId('user-models-loading')).toHaveCount(0);
  await overlay.getByTestId('user-models-add').click();
  await expect(overlay.getByRole('heading', { name: 'Add a model', exact: true })).toBeVisible();
  await overlay.getByTestId('add-model-preset-lmstudio').click();
  await expect(overlay.getByRole('heading', { name: 'Add a server', exact: true })).toBeFocused();

  const form = overlay.getByTestId('endpoint-form');
  await form.locator('[data-field="baseUrl"]').fill(baseUrl);
  if (apiKey !== undefined) await form.getByTestId('endpoint-api-key').fill(apiKey);
  await form.getByTestId('endpoint-test').click();
  await expect(form.getByTestId('endpoint-test-result')).toHaveAttribute('data-outcome', 'connected');
  await expect(form.getByTestId('endpoint-test-result')).toContainText('Connected. The server lists 1 model.');

  await form.getByTestId('endpoint-fetch').click();
  const fetched = form.getByTestId('endpoint-fetched');
  await expect(fetched).toBeVisible();
  // LM Studio reports no capabilities, so the list carries no capability chip and no chat-only note
  await expect(fetched).not.toContainText('Tools');
  await expect(form.getByTestId('endpoint-fetched-chat-only')).toHaveCount(0);
  await fetched.locator(`[data-model="${QWEN.id}"]`).getByRole('checkbox').click();

  const row = form.locator(`[data-testid="endpoint-model-row"][data-model="${QWEN.id}"]`);
  await row.locator('button[aria-expanded]').first().click();
  await form.locator('[data-field="models.0.name"]').fill(QWEN.name);
  await form.getByTestId('endpoint-save').click();

  const landed = overlay.getByTestId('user-provider-row-lmstudio');
  await expect(landed).toBeVisible();
  await expect(landed).toHaveAttribute('data-arrived', '');
  await expect(overlay.getByTestId('user-models-saved')).toHaveText('Saved. 1 model is in the picker.');
  return overlay;
}
