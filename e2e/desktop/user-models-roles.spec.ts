import type { ElectronApplication, Page } from '@playwright/test';
import { activeChat, expect, nextChat, test } from './support/fixtures';
import { readUserSettings, seedStubModel, type HermeticHome } from './support/hermetic';
import { agentRequests, call, chatRequests, isSubCall, startOpenAIStub, type RecordedRequest } from './support/openai-stub';
import { closeSettingsModal, settingsRow } from './support/settings';
import { shellState } from './support/shell';
import { addProject, awaitTurnEnd, chatInput } from './support/ui';
import { addThroughSettings, QWEN } from './support/user-models';

// A model the user added, pinned for Explore and Background in Settings, is listed in both selects and runs both roles.

const TITLE_TOOL = 'set_session_title';
const LOCAL_TITLE = 'Titled On The Local Model';
const EXPLORE_PROMPT = 'Find where the parser reads its input.';
const MAIN_DONE = 'The survey is in.';
const USER_VALUE = `lmstudio/${QWEN.id}`;

async function openProject(app: ElectronApplication, h: HermeticHome): Promise<Page> {
  const first = await activeChat(app);
  await expect(chatInput(first)).toBeVisible();
  const opened = nextChat(app, [first]);
  await addProject(app, h.project, true);
  const tab = await opened;
  await expect(chatInput(tab)).toBeVisible();
  return tab;
}

const titleCall = (request: RecordedRequest): boolean => isSubCall(request) && JSON.stringify(request.body).includes(TITLE_TOOL);

test('a server added in Settings is listed under its heading in the Explore and Background selects, and runs both once pinned', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  const local = await startOpenAIStub({ models: [{ id: QWEN.id }] });
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const tab = await openProject(app, home);

    const overlay = await addThroughSettings(app, local.baseUrl);

    const explore = settingsRow(overlay, 'damocles.explore.model');
    await explore.getByRole('combobox', { name: 'Explore model', exact: true }).click();
    const exploreOption = overlay.getByRole('group', { name: 'LM Studio', exact: true }).getByRole('option', { name: QWEN.name, exact: true });
    await expect(exploreOption).toContainText('Unpriced');
    await exploreOption.click();
    await expect.poll(() => readUserSettings(home)['damocles.explore.model']).toBe(USER_VALUE);
    await expect(explore.getByRole('combobox', { name: 'Explore model', exact: true })).toContainText(QWEN.name);

    const background = settingsRow(overlay, 'damocles.background.model');
    await expect(background).toContainText('Automatic never picks a model you added.');
    await expect(background.getByTestId('user-model-role-note')).toHaveCount(0);
    await background.getByRole('combobox', { name: 'Background model', exact: true }).click();
    await overlay.getByRole('group', { name: 'LM Studio', exact: true }).getByRole('option', { name: QWEN.name, exact: true }).click();
    await expect.poll(() => readUserSettings(home)['damocles.background.model']).toBe(USER_VALUE);
    await expect(background.getByTestId('user-model-role-note')).toHaveText('Background jobs write titles and summaries with this model. A small local model can make them worse.');
    await expect(settingsRow(overlay, 'damocles.memory.judge')).toContainText('Automatic never picks a model you added.');
    await closeSettingsModal(overlay);

    local.subCallReplies.set(TITLE_TOOL, [call(TITLE_TOOL, { title: LOCAL_TITLE })]);
    stub.replies.push(
      call('Agent', { description: 'Find the parser input', prompt: EXPLORE_PROMPT, subagent_type: 'Explore' }),
      { chunks: [MAIN_DONE] },
    );
    await chatInput(tab).fill('Survey the parser');
    await chatInput(tab).press('Enter');
    await expect(tab.getByText(MAIN_DONE, { exact: true })).toBeVisible({ timeout: 90_000 });
    await awaitTurnEnd(tab);

    // the Explore subagent's own turn reached the local server with the pinned model
    const explored = agentRequests(local).map((request) => request.body as { model?: string; messages?: unknown }).find((body) => JSON.stringify(body.messages).includes(EXPLORE_PROMPT));
    expect(explored?.model).toBe(QWEN.id);

    await expect.poll(() => chatRequests(local).some(titleCall), { timeout: 60_000 }).toBe(true);
    expect((chatRequests(local).find(titleCall)!.body as { model?: string }).model).toBe(QWEN.id);
    await expect.poll(async () => (await shellState(app)).selectedChat?.title, { timeout: 30_000 }).toBe(LOCAL_TITLE);
    expect(chatRequests(stub).some(titleCall)).toBe(false);
  } finally {
    await stub.close();
    await local.close();
  }
});
