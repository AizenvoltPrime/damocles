import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';
import { activeChat, expect, test } from './support/fixtures';
import { chatRequests, startOpenAIStub } from './support/openai-stub';
import { closeSettingsModal, openSettingsModal } from './support/settings';
import { awaitTurnEnd, chatInput } from './support/ui';

// One of pi's other providers, added through the chooser with a key, its chosen model run by a chat.

/** One of pi 1.10.0's groq models, which all speak openai-completions. */
const GROQ_MODEL = { id: 'openai/gpt-oss-120b', name: 'GPT OSS 120B' };

async function pickModel(tab: Page, name: string): Promise<void> {
  await tab.getByTestId('composer-model').click();
  const menu = tab.getByTestId('composer-model-menu');
  await menu.locator('[data-testid="composer-model-option"]').filter({ hasText: name }).click();
  await expect(menu).toBeHidden();
  await expect(tab.getByTestId('composer-model')).toContainText(name);
}

test('a pi provider added in Settings with a key runs a chat on the model chosen from its catalog', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const KEY = 'gsk-e2e-not-real';
  const stub = await startOpenAIStub({ models: [{ id: GROQ_MODEL.id }], requireKey: KEY });
  try {
    // a provider-level baseUrl only re-addresses pi's own groq models, so groq stays one of pi's providers
    fs.writeFileSync(path.join(home.agentDir, 'models.json'), JSON.stringify({ providers: { groq: { baseUrl: stub.baseUrl } } }, null, 2));
    const { app } = await launch();
    const tab = await activeChat(app);
    await expect(chatInput(tab)).toBeVisible();

    const overlay = await openSettingsModal(app, 'accounts');
    // the list renders its head and its loading rows together, so once the head shows the counts below read the list
    await expect(overlay.getByTestId('user-models-add')).toBeVisible();
    await expect(overlay.getByTestId('user-models-loading')).toHaveCount(0);
    await expect(overlay.getByTestId('pi-provider-row-groq')).toHaveCount(0);
    await overlay.getByTestId('user-models-add').click();
    await overlay.getByTestId('add-model-pi-provider-card').click();
    await expect(overlay.getByRole('heading', { name: 'Add a pi provider', exact: true })).toBeFocused();

    await overlay.getByLabel('Search providers', { exact: true }).fill('zzz');
    await expect(overlay.getByText('No provider matches "zzz".', { exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: 'Clear search', exact: true }).click();
    await overlay.getByRole('button', { name: 'Groq', exact: true }).click();
    await expect(overlay.getByRole('heading', { name: 'Groq', exact: true })).toBeFocused();
    await expect(overlay.getByTestId('pi-provider-status')).toHaveText('Not set up');

    await overlay.getByLabel('API key', { exact: true }).fill(KEY);
    await overlay.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(overlay.getByText('API key saved', { exact: true })).toBeVisible();
    await expect(overlay.getByTestId('pi-provider-status')).toHaveText('Key saved');
    expect(await overlay.content()).not.toContain(KEY);

    await overlay.getByLabel(/^Search \d+ models$/).fill(GROQ_MODEL.id);
    const groqModel = overlay.getByRole('checkbox', { name: GROQ_MODEL.name, exact: true });
    await groqModel.click();
    await expect(groqModel).toBeChecked();
    await expect(overlay.getByText('1 selected', { exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: 'Save selection', exact: true }).click();
    await expect(overlay.getByTestId('provider-models-saved')).toHaveText('Saved. 1 model is in the picker.');

    // the page stays on a save (WCAG 3.2.5); its back link now leads to the list, where the provider lands as a new row
    await expect(overlay.getByRole('heading', { name: 'Groq', exact: true })).toBeVisible();
    const back = overlay.getByTestId('accounts-sub-page-back');
    await expect(back).toHaveAccessibleName('Back to Models & accounts');
    await back.click();
    const row = overlay.getByTestId('pi-provider-row-groq');
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute('data-arrived', '');
    await expect(row.getByTestId('pi-provider-manage')).toBeFocused();
    await expect(overlay.getByTestId('user-models-saved')).toHaveText('Saved. 1 model is in the picker.');
    // the row slides in, then its ground flashes once the slide has ended
    const motion = await row.evaluate((element) => {
      const own = getComputedStyle(element);
      const ground = getComputedStyle(element, '::after');
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches || element.closest('[data-reduced-motion]') !== null;
      return { slide: own.animationName, flash: ground.animationName, flashDelay: Number.parseFloat(ground.animationDelay), reduced };
    });
    expect(motion.slide).toBe('d-slide');
    expect(motion.flash).toBe('d-flash');
    // reduced motion zeroes every delay
    if (!motion.reduced) expect(motion.flashDelay).toBeGreaterThanOrEqual(0.28);
    await expect(row.getByTestId('pi-provider-origin')).toHaveText('From pi');
    await expect(row.getByTestId('pi-provider-meta')).toHaveText(/^1 of \d+ models shown$/);
    await expect(row.getByTestId('pi-provider-status')).toHaveText('Key saved');
    await closeSettingsModal(overlay);
    for (const file of ['models.json', 'models.applied.json', 'models.damocles.json']) {
      const written = path.join(home.agentDir, file);
      if (fs.existsSync(written)) expect(fs.readFileSync(written, 'utf8')).not.toContain(KEY);
    }

    await pickModel(tab, GROQ_MODEL.name);
    await chatInput(tab).fill('Hello from Groq');
    await chatInput(tab).press('Enter');
    await expect(tab.getByText('Echo: Hello from Groq', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(tab);
    const sent = chatRequests(stub).find((request) => JSON.stringify(request.body).includes('Hello from Groq'));
    expect(sent?.authorization).toBe(`Bearer ${KEY}`);
    expect((sent?.body as { model?: string } | undefined)?.model).toBe(GROQ_MODEL.id);
  } finally {
    await stub.close();
  }
});
