import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { manifestTree, versionsOnDisk } from './support/artifact-versions';
import { artifactTabs, artifactViews, chatWithSession, send } from './support/artifacts';
import { expect, test } from './support/fixtures';
import { seedStubModel, writeAuth, writeUserSettings, type HermeticHome } from './support/hermetic';
import { agentRequests, call, startOpenAIStub, STUB_IMAGE_COST, STUB_IMAGE_PNG, type OpenAIStub, type RecordedRequest, type StubReply } from './support/openai-stub';
import { shellPage } from './support/shell';
import { awaitCheckedTurnEnd, awaitTurnEnd, postFromWebview, promptReady } from './support/ui';

// A subagent and a team member load the artifact tools with ToolSearch and work on an artifact of the parent chat: their
// imports land in its assets/, its run's version and its end-of-turn check, and the tab they open shows beside the parent chat.
// A subagent's GenerateImage asks on its card, lands in the artifact's assets/ and bills the parent chat's budget.

test.describe.configure({ timeout: 300_000 });

const NAME = 'release-dashboard';
const TITLE = 'Release dashboard';
// another chat's artifact with no meta.json, which no chat but its own writes
const OTHER_CHAT = '0190a0b1-0000-7000-8000-00000000e2e1';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);
const BOOM = 'console.error("nested-boom");\n';
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${TITLE}</title></head><body><main><h1>${TITLE}</h1></main><script src="assets/boom.js"></script></body></html>\n`;
const CHECK_1 = 'Damocles loaded the artifact pages this run changed, as check 1 of 2.';

interface Setup {
  readonly app: ElectronApplication;
  readonly tab: Page;
  readonly chatId: string;
  /** The parent chat's artifact folder, which holds its page before the run. */
  readonly folder: string;
  readonly other: string;
}

/** A chat whose artifact holds its page, the project's logo and script, and another chat's artifact; `prepare` runs before the launch. */
async function setup(home: HermeticHome, launch: () => Promise<{ app: ElectronApplication }>, stub: OpenAIStub, prepare?: () => void): Promise<Setup> {
  // ArtifactScreenshot needs a model that reads images
  seedStubModel(home, stub.baseUrl, ['text', 'image']);
  prepare?.();
  const { app } = await launch();
  const { tab, folder: chatFolder } = await chatWithSession(app, home);
  const folder = path.join(chatFolder, NAME);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'index.html'), PAGE);
  const other = path.join(path.dirname(chatFolder), OTHER_CHAT, 'theirs');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'index.html'), PAGE);
  fs.writeFileSync(path.join(home.project, 'logo.png'), PNG);
  fs.writeFileSync(path.join(home.project, 'boom.js'), BOOM);
  return { app, tab, chatId: path.basename(chatFolder), folder, other };
}

/** What the nested agent does: load the group, import the logo and the script, screenshot, open, and try another chat's folder. */
const nestedWork = (chatId: string): StubReply[] => [
  call('ToolSearch', { tools: ['artifacts'] }),
  call('ImportAsset', { path: 'logo.png', artifact: NAME }),
  call('ImportAsset', { path: 'boom.js', artifact: NAME }),
  call('ArtifactScreenshot', { artifact: `${chatId}.${NAME}`, widths: [1280] }),
  call('OpenArtifact', { artifact: `${chatId}.${NAME}` }),
  call('ImportAsset', { path: 'logo.png', artifact: `${OTHER_CHAT}.theirs` }),
];

const firstUser = (request: RecordedRequest): string => {
  const user = ((request.body as { messages?: { role: string; content: unknown }[] }).messages ?? []).find((message) => message.role === 'user');
  return typeof user?.content === 'string' ? user.content : Array.isArray(user?.content) ? (user.content as { text?: string }[]).map((part) => part.text ?? '').join('') : '';
};

/** Every tool result the agents' requests carried back, as text. */
const toolResults = (stub: OpenAIStub): string => JSON.stringify(agentRequests(stub).flatMap((request) => ((request.body as { messages?: { role: string }[] }).messages ?? []).filter((message) => message.role === 'tool')));

/** What both variants show: the files, the version, the check, the refusal and the one tab beside the parent chat. */
async function expectNestedWork(app: ElectronApplication, stub: OpenAIStub, s: Setup): Promise<void> {
  const results = toolResults(stub);
  expect(results).toContain('to assets/logo.png of the artifact');
  expect(results).toContain('to assets/boom.js of the artifact');
  expect(results).toContain('at 1280 px: the top');
  expect(results).toContain('in a tab beside the chat.');
  expect(results).toContain("another chat's artifact folder");
  // the nested agent's screenshot reached it as an image
  expect(agentRequests(stub).some((request) => JSON.stringify(request.body).includes('data:image/jpeg;base64,'))).toBe(true);

  expect(fs.readFileSync(path.join(s.folder, 'assets', 'logo.png'))).toEqual(PNG);
  expect(fs.readFileSync(path.join(s.folder, 'assets', 'boom.js'), 'utf8')).toBe(BOOM);
  expect(fs.existsSync(path.join(s.other, 'assets'))).toBe(false);
  await expect.poll(() => versionsOnDisk(s.folder), { timeout: 30_000 }).toEqual([1]);
  expect(Object.keys(manifestTree(s.folder, 1)).sort()).toEqual(['assets/boom.js', 'assets/logo.png', 'index.html']);

  // The parent's end-of-turn check loaded the page the nested agent changed and sent its error to the parent's agent.
  const check = agentRequests(stub).find((request) => JSON.stringify(request.body).includes(CHECK_1));
  expect(check, 'the parent run checked the page').toBeDefined();
  expect(JSON.stringify(check!.body)).toContain('nested-boom');

  const shell = await shellPage(app);
  await expect(artifactTabs(shell)).toHaveCount(1);
  await expect.poll(() => artifactViews(app)).toBe(1);
  await expect(shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: /^Host chat: / })).toBeVisible();
}

test("a subagent imports, screenshots and opens the parent chat's artifact; the run's version and check take its work", async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const task = 'Put the logo and the chart script into the release dashboard artifact.';
    const subagent: StubReply[] = [...nestedWork(s.chatId), { chunks: ['Subagent finished.'] }];
    const parent: StubReply[] = [
      call('Agent', { description: 'Dashboard assets', prompt: task, subagent_type: 'general-purpose' }),
      { chunks: ['Parent finished.'] },
      { chunks: ['Saw the page error.'] },
    ];
    stub.route = (request) => (firstUser(request).includes(task) ? subagent.shift() ?? { chunks: ['Nothing left.'] } : parent.shift());
    await send(s.tab, 'Have a subagent finish the dashboard');
    await expect(s.tab.getByText('Saw the page error.', { exact: true })).toBeVisible({ timeout: 120_000 });
    await awaitCheckedTurnEnd(s.tab);
    expect(subagent).toEqual([]);
    await expectNestedWork(s.app, stub, s);
  } finally {
    await stub.close();
  }
});

test("a team lead imports, screenshots and opens the parent chat's artifact; the run's version and check take its work", async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    writeUserSettings(home, { 'damocles.team.enabled': true });
    const s = await setup(home, launch, stub);
    const brief = 'Put the logo and the chart script into the release dashboard artifact.';
    const lead: StubReply[] = [...nestedWork(s.chatId), { chunks: ['Lead finished.'] }];
    const parent: StubReply[] = [
      call('create_team', { title: 'Dashboard', brief, agents: [{ name: 'Atlas', role: 'lead' }, { name: 'Mira', role: 'specialist' }] }),
      { chunks: ['Parent finished.'] },
      { chunks: ['Saw the page error.'] },
    ];
    // only the lead is offered the lead's tools; its later turns (a nudge for the specialist it never started) end at once
    const isLead = (request: RecordedRequest): boolean => ((request.body as { tools?: { function?: { name?: string } }[] }).tools ?? []).some((tool) => tool.function?.name === 'team_synthesize_result');
    stub.route = (request) => (isLead(request) ? lead.shift() ?? { chunks: ['Lead finished.'] } : parent.shift());
    await send(s.tab, 'Have a team finish the dashboard');
    await expect(s.tab.getByText('Saw the page error.', { exact: true })).toBeVisible({ timeout: 180_000 });
    await awaitCheckedTurnEnd(s.tab);
    expect(lead).toEqual([]);
    await expectNestedWork(s.app, stub, s);
  } finally {
    await stub.close();
  }
});

const IMAGE_MODEL = 'openrouter/openai/gpt-image-2';

/** GenerateImage on OpenRouter's catalog model, whose image API the provider-level address sends to the stub. */
function seedStubImageModel(home: HermeticHome, stub: OpenAIStub): void {
  const file = path.join(home.agentDir, 'models.json');
  const models = JSON.parse(fs.readFileSync(file, 'utf8')) as { providers: Record<string, unknown> };
  models.providers.openrouter = { baseUrl: `http://127.0.0.1:${stub.port}/api/v1` };
  fs.writeFileSync(file, JSON.stringify(models, null, 2));
  // pi reads the OpenRouter key from auth.json; the marker keeps Damocles' one-time sweep of old plain-text keys from removing it
  writeAuth(home, { openai: { type: 'api_key', key: 'stub-key' }, openrouter: { type: 'api_key', key: 'stub-openrouter-key' } });
  fs.mkdirSync(home.damoclesDir, { recursive: true });
  fs.writeFileSync(path.join(home.damoclesDir, 'provider-key-sweep.json'), `${JSON.stringify({ sweptAt: Date.now() })}\n`);
  writeUserSettings(home, { 'damocles.imageGeneration.enabled': true, 'damocles.imageGeneration.model': IMAGE_MODEL });
}

test("a subagent's GenerateImage asks on its card, lands in the artifact's assets/ and bills the parent chat's budget before its next model call", async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub, () => seedStubImageModel(home, stub));
    const hero = path.join(s.folder, 'assets', 'hero.png');
    const task = 'Draw a hero banner for the release dashboard artifact.';
    const subagent: StubReply[] = [
      call('ToolSearch', { tools: ['image'] }),
      call('GenerateImage', { prompt: 'a calm release banner', file_path: hero }),
      { chunks: ['Subagent finished.'] },
    ];
    const parent: StubReply[] = [call('Agent', { description: 'Dashboard art', prompt: task, subagent_type: 'general-purpose' })];
    stub.route = (request) => (firstUser(request).includes(task) ? subagent.shift() ?? { chunks: ['Nothing left.'] } : parent.shift() ?? { chunks: ['Parent finished.'] });
    // below the image's cost, and the stub model's own calls cost nothing, so the image alone passes it
    await postFromWebview(s.tab, { type: 'setBudgetLimit', budgetUsd: 0.05 });
    await send(s.tab, 'Have a subagent draw the dashboard banner');

    const prompt = s.tab.getByRole('region', { name: 'Permission request' });
    await expect(prompt).toContainText('Dashboard art wants to create this file', { timeout: 120_000 });
    await expect(prompt.getByTestId('image-permission-model')).toContainText(IMAGE_MODEL);
    await expect(prompt.getByTestId('image-permission-prompt')).toHaveText('a calm release banner');
    // the call waits on the agent's own card; the overlay covers the dock, so the prompt is answered with it closed
    await s.tab.getByTestId('subagent-card').click();
    const overlay = s.tab.getByRole('dialog');
    await expect(overlay.getByTestId('tool-card').last()).toContainText('Needs approval');
    await expect(prompt).toHaveAttribute('data-trusted-ready', 'false');
    await overlay.getByTestId('overlay-close').click();
    await promptReady(prompt);
    await prompt.getByRole('option', { name: 'Yes', exact: true }).click();
    await expect(prompt).toBeHidden();

    const banner = s.tab.getByTestId('budget-banner');
    await expect(banner).toContainText('Budget limit exceeded', { timeout: 120_000 });
    // the parent chat's spend is the image's cost, which the subagent's run rolled into it
    await expect(banner).toContainText(`$${STUB_IMAGE_COST.toFixed(2)} / $0.05`);
    await awaitTurnEnd(s.tab);

    // the budget stop came from the image's own result, so the subagent asked the model nothing after it
    expect(agentRequests(stub).filter((request) => firstUser(request).includes(task))).toHaveLength(2);
    expect(subagent).toEqual([{ chunks: ['Subagent finished.'] }]);
    const images = stub.requests.filter((request) => request.url.endsWith('/images'));
    expect(images.map((request) => [request.authorization, (request.body as { model?: string }).model])).toEqual([['Bearer stub-openrouter-key', 'openai/gpt-image-2']]);

    expect(fs.readFileSync(hero)).toEqual(STUB_IMAGE_PNG);
    await expect.poll(() => versionsOnDisk(s.folder), { timeout: 30_000 }).toEqual([1]);
    expect(Object.keys(manifestTree(s.folder, 1)).sort()).toEqual(['assets/hero.png', 'index.html']);
  } finally {
    await stub.close();
  }
});
