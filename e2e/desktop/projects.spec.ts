import * as fs from 'node:fs';
import * as path from 'node:path';
import { activeChat, expect, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { selectedProjectKey, shellState } from './support/shell';
import { addProject, answerDialogs, answerOpenDialog, chatInput, askedDialogs, clickMenu, TRUST_PROMPT } from './support/ui';
import { chatRow, clickSectionAction, listChats, projectKeyOf, projectRow, projectsList, readyShell } from './support/shell-ui';
import { chooseMenuItem, confirmDialog, readyOverlay } from './support/overlay';

test('projects: the sidebar adds, trusts, selects and removes projects, shows their activity, and refuses removal while a chat runs', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const beta = path.join(path.dirname(home.project), 'beta');
    fs.mkdirSync(beta, { recursive: true });

    const desktop = await launch();
    const { app } = desktop;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    const shell = await readyShell(app);

    // Adding asks once; declining leaves the project listed, selected and untrusted.
    await addProject(app, home.project, false);
    await expect.poll(async () => (await shellState(app)).projects.map((p) => p.name)).toEqual(['alpha']);
    expect((await askedDialogs(app)).filter((b) => b.message.startsWith(TRUST_PROMPT))).toHaveLength(1);
    const alphaKey = await projectKeyOf(app, 'alpha');
    const alphaRow = projectRow(shell, alphaKey);
    await expect(alphaRow).toHaveAttribute('aria-selected', 'true');
    await expect(shell.getByTestId('breadcrumb-project')).toHaveText('alpha');
    const header = shell.getByTestId('project-header');
    await expect(header.getByTestId('project-header-name')).toHaveText('alpha');
    await expect(header.getByTestId('untrusted-badge')).toHaveText('Untrusted');

    // The project header's Untrusted badge asks the same trust question.
    await answerDialogs(app, { [TRUST_PROMPT]: 'Trust Folder' });
    await header.getByTestId('untrusted-badge').click();
    await expect.poll(async () => (await shellState(app)).projects[0]?.trusted).toBe(true);
    await expect(header.getByTestId('untrusted-badge')).toHaveCount(0);

    // Add project's Local folder... (a menu beside Remote folder...) opens the folder picker; the new project is selected.
    await answerOpenDialog(app, beta);
    await answerDialogs(app, { [TRUST_PROMPT]: 'Trust Folder' });
    await clickSectionAction(shell, 'add-project');
    await chooseMenuItem(app, 'local');
    await expect.poll(async () => (await shellState(app)).projects.map((p) => p.name)).toEqual(['alpha', 'beta']);
    const betaKey = await projectKeyOf(app, 'beta');
    await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(betaKey);
    await expect(shell.getByTestId('breadcrumb-project')).toHaveText('beta');

    // Selecting alpha in the sidebar brings back its chat.
    await alphaRow.click();
    await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(alphaKey);
    const alpha = await activeChat(app);
    await expect(chatInput(alpha)).toBeVisible();

    // A running turn shows as alpha's pip and blocks its removal with a reason.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    stub.replies.push({ chunks: ['Echo: ', 'long turn'], holdAfterFirst: held });
    await chatInput(alpha).fill('long turn');
    await chatInput(alpha).press('Enter');
    await expect(alphaRow.getByTestId('activity-pip')).toHaveAttribute('data-pip', 'running');
    await expect(alphaRow).toHaveAccessibleDescription(/^1 running, /);
    expect((await shellState(app)).projects.find((p) => p.key === alphaKey)).toMatchObject({ running: 1, waiting: 0 });
    await alphaRow.click({ button: 'right' });
    await chooseMenuItem(app, 'remove');
    await expect(shell.getByTestId('sidebar-notices').getByTestId('projects-refusal')).toContainText('alpha');
    expect((await shellState(app)).projects.map((p) => p.name)).toEqual(['alpha', 'beta']);
    release();
    await expect(alpha.getByText('Echo: long turn', { exact: true })).toBeVisible();
    await expect(alphaRow.getByTestId('activity-pip')).toHaveCount(0);

    // Idle: removal from the context menu releases alpha's folder runtime.
    await alphaRow.click({ button: 'right' });
    await chooseMenuItem(app, 'remove');
    await expect.poll(() => desktop.output()).toContain(`[FolderRuntime] disposed (cwd=${home.project})`);
    await expect.poll(async () => (await shellState(app)).projects.map((p) => p.name)).toEqual(['beta']);
    await expect(projectRow(shell, alphaKey)).toHaveCount(0);
    expect(JSON.parse(fs.readFileSync(path.join(home.userData, 'projects.json'), 'utf8'))).toMatchObject({ projects: [beta] });
  } finally {
    await stub.close();
  }
});

type LaunchHold = typeof globalThis & { __damoclesE2e?: { launchRestore?: { readonly reached: boolean; release(): void }; defaultProjectKey(): string | undefined } };

test('a project added while core still sets the home chat up takes that chat at once, as core will, and its chat list loads', async ({ home, launch }) => {
  // The launch's chat restore waits on the hold, so core has not registered the home chat when the project is added.
  const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1', DAMOCLES_E2E_HOLD_CHAT_RESTORE: '1' } });
  await expect.poll(() => app.evaluate(() => (globalThis as LaunchHold).__damoclesE2e?.launchRestore?.reached ?? false)).toBe(true);
  const overlay = await readyOverlay(app);
  const shell = await readyShell(app);
  const homeKey = await selectedProjectKey(app);
  const homeChatId = (await shellState(app)).selected.chatId;
  expect(homeChatId).toBeDefined();

  // The shell asks for the home folder's chats by the state it holds, and main adds the project before the request arrives:
  // the shell's page is paused in the debugger between reading its state and asking.
  const debug = await app.context().newCDPSession(shell);
  await debug.send('Debugger.enable');
  const paused = new Promise<void>((resolve) => debug.once('Debugger.paused', () => resolve()));
  const crossed = shell.evaluate(async (key) => {
    const { revision } = await window.damoclesShell!.getState();
    // eslint-disable-next-line no-debugger
    debugger;
    return window.damoclesShell!.listChats(key, revision);
  }, homeKey);
  await paused;
  await answerOpenDialog(app, home.project);
  await clickMenu(app, 'damocles.addProject');
  // the trust question comes before the folder joins the project list
  const question = confirmDialog(overlay);
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: 'Trust Folder' }).click();
  await expect(question).toHaveCount(0);
  // main's state names the home folder until core's folder targets, which it mirrors, take the added project
  await expect.poll(() => app.evaluate((_electron, before) => {
    const key = (globalThis as LaunchHold).__damoclesE2e!.defaultProjectKey();
    return key !== undefined && key !== before;
  }, homeKey)).toBe(true);
  await debug.send('Debugger.resume');
  expect(await crossed).toBeNull();
  await debug.detach();

  // While core's restore is held, the added project's chat list loads and holds the home chat.
  const alphaKey = await projectKeyOf(app, 'alpha');
  const listed = await listChats(app, alphaKey);
  expect(listed.chats.map((chat) => chat.id)).toContain(homeChatId);
  await expect(chatRow(shell, homeChatId!)).toBeVisible();
  await expect(shell.getByTestId('chats-load-failed')).toHaveCount(0);

  // Add Project's new chat, opened in the added project, loads once core's restore goes on
  await app.evaluate(() => (globalThis as LaunchHold).__damoclesE2e!.launchRestore!.release());
  const added = await activeChat(app);
  await expect(chatInput(added)).toBeVisible();
  await expect.poll(() => added.evaluate(() => (window.damoclesBridge?.getState() as { workspaceFolderKey?: string } | null | undefined)?.workspaceFolderKey)).toBe(alphaKey);
  const selected = (await shellState(app)).selected;
  expect(selected.projectKey).toBe(alphaKey);
  expect(selected.chatId).not.toBe(homeChatId);
});

test('a rail tooltip holds a long folder path inside its box, wrapping even a segment with no break opportunity', async ({ home, launch }) => {
  // the middle segment alone is wider than the tooltip's max width
  const folder = path.join(path.dirname(home.project), 'Frameworks', 'AI4CAPACITYPLATFORMWORKSPACESHAREDFRAMEWORKSADMINISTRATOR', 'ai4capacity-platform');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(home.userData, 'projects.json'), JSON.stringify({ version: 1, projects: [folder] }));
  const { app } = await launch();
  const shell = await readyShell(app);
  const key = await projectKeyOf(app, 'ai4capacity-platform');
  // the tooltip follows the keyboard's position in the rail, which End moves to its last avatar
  await projectsList(shell).focus();
  await shell.keyboard.press('End');
  await expect(projectsList(shell)).toHaveAttribute('aria-activedescendant', (await projectRow(shell, key).getAttribute('id'))!);
  const tooltip = shell.getByTestId('rail-tooltip').filter({ hasText: 'ai4capacity-platform' }).filter({ visible: true });
  await expect(tooltip).toContainText('AI4CAPACITYPLATFORM');

  // A child's own box stays inside even when its text overflows, so its text's extent is measured too.
  const overflowing = (): Promise<string[]> => tooltip.evaluate((box) => {
    const outer = box.getBoundingClientRect();
    // reka's role=tooltip child is the screen readers' copy, laid out in a 1 px box
    return [...box.children].filter((child) => child.getAttribute('role') !== 'tooltip').flatMap((child) => {
      const text = document.createRange();
      text.selectNodeContents(child);
      const rects = [child.getBoundingClientRect(), text.getBoundingClientRect()];
      const outside = rects.some((rect) => rect.left < outer.left - 0.5 || rect.right > outer.right + 0.5);
      return outside || child.scrollWidth > child.clientWidth ? [child.textContent ?? ''] : [];
    });
  });
  await expect.poll(overflowing).toEqual([]);
  const pathLine = tooltip.locator('span[dir="ltr"]');
  await expect(pathLine).toContainText('ai4capacity-platform');
  expect(await pathLine.evaluate((line) => line.scrollWidth <= line.clientWidth)).toBe(true);
});
