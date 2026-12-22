import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { folderKey } from '../../src/core/workspace-folders/folder-key';
import { SHELL_CHANNELS } from '../../src/desktop/preload/shell-channels';
import { holdInvoke, type DesktopApp, type LaunchOptions } from './support/app';
import { artifactMeta, artifactPage, artifactTabs, paneWidth, tabStatus } from './support/artifacts';
import { focusedPage } from './support/browser';
import { designChatPage } from './support/design';
import { editorTab, quickPick } from './support/editor';
import { chatById, expect, nextChat, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { call, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { openProjectChat, setPageSize } from './support/screenshots';
import { applyUserSettings, setContentSize } from './support/settings';
import { popupPage, pressKeys, PRIMARY, shellState } from './support/shell';
import { chatRow, clickRowAction, cssString, readyShell } from './support/shell-ui';
import { awaitCheckedTurnEnd, chatInput, clickMenu, sendAndAwaitEcho } from './support/ui';

// A project's artifacts across its chats: the chat header's gallery panel, the gallery editor tab, the composer's @ picker,
// and deleting a chat with or without its artifacts. Each design journey is ported step for step against the page that owns
// the control (chat webview, shell or overlay), once in a 390 px pane and once at the xl layout.

test.describe.configure({ timeout: 300_000 });

const PROJECT = 'acme-web';
const RELEASE = 'Release planning';
const FLAKY = 'Flaky test triage';
const ONBOARDING = 'Onboarding docs';
// A chat id with no session file: its artifacts are a deleted chat's.
const DELETED_CHAT = '01900000-0000-7000-8000-00000000dead';
// The pane widths each journey runs at: the design's base breakpoint and its xl layout.
const WIDTHS = [390, 1280] as const;
// The design's composer is labelled "Message"; the app's composer has always been "Message Damocles".
const COMPOSER = 'Message Damocles';
const ARTIFACTS_SETTING = 'damocles.desktop.artifacts.enabled';
// The @ picker's listbox, named by `composer.mentionList`.
const MENTION_LIST = 'Mention suggestions';

interface Seed {
  readonly name: string;
  readonly title: string;
  readonly hoursAgo: number;
}

interface ChatSeed {
  readonly title: string;
  readonly artifacts: readonly Seed[];
}

const DASHBOARD: Seed = { name: 'release-dashboard', title: 'Release dashboard', hoursAgo: 0.05 };
const NOTES: Seed = { name: 'release-notes-checklist', title: 'Release notes checklist', hoursAgo: 48 };
const BUNDLE: Seed = { name: 'bundle-size-report', title: 'Bundle size report', hoursAgo: 336 };
const HEATMAP: Seed = { name: 'ci-heatmap', title: 'CI heatmap', hoursAgo: 24 };
const GRAPH: Seed = { name: 'dependency-graph', title: 'Dependency graph', hoursAgo: 96 };
const ONBOARDING_LIST: Seed = { name: 'onboarding-checklist', title: 'Onboarding checklist', hoursAgo: 168 };

// The gallery journeys' project: five artifacts, two of them the release chat's own, one a deleted chat's.
const GALLERY: readonly ChatSeed[] = [
  { title: RELEASE, artifacts: [DASHBOARD, BUNDLE] },
  { title: FLAKY, artifacts: [HEATMAP] },
  { title: ONBOARDING, artifacts: [ONBOARDING_LIST] },
];
// The delete journey's chats: three artifacts, one, and none.
const DELETING: readonly ChatSeed[] = [
  { title: RELEASE, artifacts: [DASHBOARD, BUNDLE, NOTES] },
  { title: FLAKY, artifacts: [HEATMAP] },
  { title: ONBOARDING, artifacts: [] },
];

interface Gallery {
  readonly app: ElectronApplication;
  readonly shell: Page;
  readonly artifacts: string;
  readonly ids: Readonly<Record<string, string>>;
}

type Launch = (options?: LaunchOptions) => Promise<DesktopApp>;

/**
 * Starts each chat of `chats` in the acme-web project with one echo turn and names it, then writes the artifact folders the
 * way core leaves them (each chat's own, and `deleted` under a chat id with no session). Nothing watches the artifacts tree,
 * so the setting goes off and on again: each chat asks for its list again as artifacts come back on.
 */
async function seedGallery(home: HermeticHome, launch: Launch, stub: OpenAIStub, chats: readonly ChatSeed[], deleted: readonly Seed[] = []): Promise<Gallery> {
  seedStubModel(home, stub.baseUrl);
  const dir = path.join(path.dirname(home.project), PROJECT);
  fs.mkdirSync(dir, { recursive: true });
  const { app } = await launch();
  const shell = await readyShell(app);
  let tab = await openProjectChat(app, dir);
  const projectKey = (await shellState(app)).selected.projectKey!;
  const ids: Record<string, string> = {};
  const tabs: Page[] = [];
  for (const [index, chat] of chats.entries()) {
    if (index > 0) {
      const opened = nextChat(app, [tab]);
      await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
      tab = await opened;
    }
    await sendAndAwaitEcho(tab, `Start ${chat.title}`);
    let id: string | undefined;
    await expect.poll(async () => {
      id = (await shellState(app)).selected.chatId;
      return id !== undefined && !id.startsWith('new:');
    }).toBe(true);
    expect(await shell.evaluate(([chatId, title]) => window.damoclesShell!.renameChat(chatId, title), [id!, chat.title] as const)).toEqual({ ok: true });
    ids[chat.title] = id!;
    tabs.push(tab);
  }

  const artifacts = path.join(home.damoclesDir, 'artifacts');
  const project = { key: folderKey(dir), path: dir, name: PROJECT };
  const now = Date.now();
  const write = (chatId: string, seed: Seed): void => {
    const folder = path.join(artifacts, chatId, seed.name);
    const at = new Date(now - seed.hoursAgo * 3_600_000);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), artifactPage(seed.title));
    // a page modified within MTIME_SLACK_MS of a run's start is that run's change, which its end-of-turn check loads
    fs.utimesSync(path.join(folder, 'index.html'), at, at);
    fs.writeFileSync(path.join(folder, 'meta.json'), artifactMeta(project, chatId, seed.title, at));
  };
  for (const chat of chats) for (const seed of chat.artifacts) write(ids[chat.title]!, seed);
  for (const seed of deleted) write(DELETED_CHAT, seed);

  await applyUserSettings(app, home, { [ARTIFACTS_SETTING]: false });
  for (const each of tabs) await expect(each.getByTestId('chat-header-artifacts')).toHaveCount(0);
  await applyUserSettings(app, home, { [ARTIFACTS_SETTING]: true });
  for (const each of tabs) await expect(each.getByTestId('chat-header-artifacts')).toBeVisible();
  return { app, shell, artifacts, ids };
}

/** Selects the chat named `title` as a click on its sidebar row does, and returns its page once its composer shows. */
async function openChat(gallery: Gallery, title: string): Promise<Page> {
  const id = gallery.ids[title]!;
  expect(await gallery.shell.evaluate((chatId) => window.damoclesShell!.selectChat(chatId), id)).toEqual({ ok: true });
  await expect.poll(async () => (await shellState(gallery.app)).selected.chatId).toBe(id);
  const tab = await chatById(gallery.app, id);
  await expect(chatInput(tab)).toBeVisible();
  return tab;
}

const artifactFolder = (gallery: Gallery, chatId: string, seed?: Seed): string => path.join(gallery.artifacts, chatId, ...(seed ? [seed.name] : []));
const galleryTab = (shell: Page): Locator => shell.getByTestId('artifact-gallery');
const galleryTabs = (shell: Page): Locator => shell.locator('[data-testid="editor-tab"][data-kind="artifactGallery"]');
// The More buttons in the order the cards show.
const cardOrder = (shell: Page): Promise<(string | null)[]> => galleryTab(shell).getByRole('button', { name: /^More for / }).evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));

/** Sizes the gallery tab's pane to `width`, in a window wide enough for the xl layout beside the chat. */
async function galleryWidth(app: ElectronApplication, shell: Page, width: number): Promise<void> {
  await setContentSize(app, 1900, 1000);
  await paneWidth(shell, galleryTab(shell), width);
}

/** Clicks a sidebar chat row's mouse-only Delete, which the row shows on hover. */
const deleteFromRow = (gallery: Gallery, title: string): Promise<void> => clickRowAction(gallery.shell, gallery.ids[title]!, 'delete');

for (const width of WIDTHS) {
  test(`the @ picker lists the project's artifacts and attaches the one chosen by click or by keyboard, in a ${width} px pane`, async ({ home, launch }) => {
    const stub = await startOpenAIStub();
    try {
      const gallery = await seedGallery(home, launch, stub, [{ title: RELEASE, artifacts: [DASHBOARD, NOTES] }], [HEATMAP]);
      const tab = await openChat(gallery, RELEASE);
      await setPageSize(tab, width, 900);

      // The chat journey's picker steps and the attached chip.
      await tab.getByLabel(COMPOSER, { exact: true }).fill('@rel');
      await expect(tab.getByRole('option', { name: /^Release dashboard / })).toBeVisible();
      await tab.getByRole('option', { name: /^Release dashboard / }).click();
      await expect(tab.getByRole('button', { name: 'Remove Release dashboard', exact: true })).toBeVisible();
      await tab.getByRole('button', { name: 'Remove Release dashboard', exact: true }).click();
      await expect(tab.getByRole('button', { name: 'Remove Release dashboard', exact: true })).toBeHidden();
      await tab.getByLabel(COMPOSER, { exact: true }).fill('@rel');
      await expect(tab.getByRole('option', { name: /^Release notes checklist / })).toBeVisible();
      await tab.getByLabel(COMPOSER, { exact: true }).press('ArrowDown');
      await expect(tab.getByRole('option', { name: /^Release notes checklist / })).toBeVisible();
      await tab.getByLabel(COMPOSER, { exact: true }).press('Enter');
      await expect(tab.getByRole('button', { name: 'Remove Release notes checklist', exact: true })).toBeVisible();
    } finally {
      await stub.close();
    }
  });

  test(`the gallery panel searches, attaches and opens the gallery tab, which filters by chat and deletes an artifact, in a ${width} px pane`, async ({ foreground: _foreground, home, launch }) => {
    const stub = await startOpenAIStub();
    try {
      const gallery = await seedGallery(home, launch, stub, GALLERY, [GRAPH]);
      const { app, shell } = gallery;
      const tab = await openChat(gallery, RELEASE);
      await setPageSize(tab, width, 900);

      // The gallery panel journey. The prototype starts with the panel open; the app opens it from the chat header.
      const panel = tab.getByRole('dialog', { name: 'Artifacts in acme-web', exact: true });
      await tab.getByRole('button', { name: 'Artifacts 5', exact: true }).click();
      await expect(panel).toBeVisible();
      await tab.getByLabel('Search artifacts', { exact: true }).press('Escape');
      await expect(panel).toBeHidden();
      await tab.getByRole('button', { name: 'Artifacts 5', exact: true }).click();
      await expect(panel).toBeVisible();
      await tab.getByLabel('Search artifacts', { exact: true }).fill('heat');
      await expect(tab.getByRole('button', { name: 'More for CI heatmap', exact: true })).toBeVisible();
      await tab.getByLabel('Search artifacts', { exact: true }).fill('zzz');
      await expect(tab.getByRole('heading', { name: 'No artifacts match “zzz”', exact: true })).toBeVisible();
      await tab.getByRole('button', { name: 'Clear search', exact: true }).click();
      await expect(tab.getByRole('button', { name: 'Attach Release dashboard to chat', exact: true })).toBeVisible();
      await tab.getByRole('button', { name: 'Attach Release dashboard to chat', exact: true }).click();
      await expect(tab.getByRole('button', { name: 'Remove Release dashboard', exact: true })).toBeVisible();
      await tab.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
      await expect(tab.getByText('Opened Artifacts · acme-web in the editor', { exact: true })).toBeVisible();

      // The gallery tab journey, in the tab the panel opened.
      await expect(galleryTabs(shell)).toHaveCount(1);
      await galleryWidth(app, shell, width);
      const grid = galleryTab(shell);
      await grid.getByLabel('Search artifacts', { exact: true }).fill('heat');
      await expect(grid.getByRole('button', { name: 'More for Release dashboard', exact: true })).toBeHidden();
      await grid.getByLabel('Search artifacts', { exact: true }).fill('zzz');
      await expect(grid.getByRole('heading', { name: 'No artifacts match “zzz”', exact: true })).toBeVisible();
      await grid.getByRole('button', { name: 'Clear filters', exact: true }).click();
      await expect(grid.getByRole('button', { name: 'More for Release dashboard', exact: true })).toBeVisible();
      await grid.getByLabel('Chat', { exact: true }).selectOption('Deleted chats');
      await expect(grid.getByRole('button', { name: 'More for Bundle size report', exact: true })).toBeHidden();
      await grid.getByLabel('Chat', { exact: true }).selectOption('All chats');
      await expect(grid.getByRole('button', { name: 'More for Release dashboard', exact: true })).toBeVisible();
      await grid.getByRole('button', { name: 'More for Release dashboard', exact: true }).click();
      const overlay = await readyOverlay(app);
      await expect(overlay.getByRole('menuitem', { name: 'Delete…', exact: true })).toBeVisible();
      await overlay.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
      // The app's confirmation is an alertdialog, its name led by its severity ("Caution").
      await expect(overlay.getByRole('alertdialog', { name: 'Delete Release dashboard?' })).toBeVisible();
      await overlay.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(grid.getByRole('button', { name: 'More for Release dashboard', exact: true })).toBeHidden();

      // The delete removed that artifact's folder and nothing else.
      expect(fs.existsSync(artifactFolder(gallery, gallery.ids[RELEASE]!, DASHBOARD))).toBe(false);
      expect(fs.existsSync(artifactFolder(gallery, gallery.ids[RELEASE]!, BUNDLE))).toBe(true);
      expect(fs.existsSync(artifactFolder(gallery, DELETED_CHAT, GRAPH))).toBe(true);
    } finally {
      await stub.close();
    }
  });

  test(`deleting a chat offers its artifacts in the sidebar confirmation, in a ${width} px pane`, async ({ foreground: _foreground, home, launch }) => {
    const stub = await startOpenAIStub();
    try {
      const gallery = await seedGallery(home, launch, stub, DELETING);
      const { app } = gallery;
      const tab = await openChat(gallery, ONBOARDING);
      await setPageSize(tab, width, 900);
      const overlay = await readyOverlay(app);

      // The delete chat journey: the sidebar row action, the overlay's confirmation and the popup's toast.
      await deleteFromRow(gallery, RELEASE);
      await expect(overlay.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
      await overlay.getByLabel('Also delete its 3 artifacts', { exact: true }).click();
      await expect(overlay.getByRole('button', { name: 'Delete chat and 3 artifacts', exact: true })).toBeVisible();
      await overlay.getByLabel('Also delete its 3 artifacts', { exact: true }).click();
      await expect(overlay.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
      await overlay.getByRole('button', { name: 'Delete', exact: true }).click();
      const popup = await popupPage(app, 30_000);
      await expect(popup.getByText('Deleted Release planning. Its 3 artifacts are in the gallery.', { exact: true })).toBeVisible();

      // Unchecked, the delete kept the chat's folder, and the gallery labels its artifacts as a deleted chat's.
      expect(fs.existsSync(artifactFolder(gallery, gallery.ids[RELEASE]!))).toBe(true);
      await tab.getByRole('button', { name: 'Artifacts 4', exact: true }).click();
      const panel = tab.getByRole('dialog', { name: 'Artifacts in acme-web', exact: true });
      await expect(panel.getByRole('button', { name: 'Release dashboard', exact: true })).toHaveAccessibleDescription(/deleted chat/);
      await expect(panel.getByRole('button', { name: 'CI heatmap', exact: true })).not.toHaveAccessibleDescription(/deleted chat/);
    } finally {
      await stub.close();
    }
  });
}

test('Escape closes the @ picker and keeps the typed text in the composer', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, [{ title: RELEASE, artifacts: [DASHBOARD] }]);
    const tab = await openChat(gallery, RELEASE);
    const composer = tab.getByLabel(COMPOSER, { exact: true });
    await composer.fill('@rel');
    await expect(tab.getByRole('option', { name: /^Release dashboard / })).toBeVisible();
    await composer.press('Escape');
    await expect(tab.getByRole('listbox', { name: MENTION_LIST, exact: true })).toBeHidden();
    await expect(composer).toHaveValue('@rel');
    await expect(composer).toBeFocused();
    await expect(tab.getByRole('button', { name: 'Remove Release dashboard', exact: true })).toHaveCount(0);
  } finally {
    await stub.close();
  }
});

// The prototype's @ button is "Mention": it puts an @ at the caret, after a space when a word ends there, and opens the picker.
test('the composer\'s @ button opens the @ picker at the caret', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, [{ title: RELEASE, artifacts: [DASHBOARD] }]);
    const tab = await openChat(gallery, RELEASE);
    const composer = tab.getByLabel(COMPOSER, { exact: true });
    await composer.fill('Compare');
    await tab.getByRole('button', { name: 'Mention', exact: true }).click();
    await expect(composer).toHaveValue('Compare @');
    await expect(composer).toBeFocused();
    await expect(tab.getByRole('listbox', { name: MENTION_LIST, exact: true })).toBeVisible();
    await composer.pressSequentially('rel');
    await expect(tab.getByRole('option', { name: /^Release dashboard / })).toBeVisible();
  } finally {
    await stub.close();
  }
});

// A design chat outlives its deleted parent and moves up to the top level, as chat-list.ts lists one whose parent is not listed.
test('deleting a chat moves its nested design chat up to the top level', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, DELETING);
    const { app, shell } = gallery;
    const parent = await openChat(gallery, RELEASE);
    stub.replies.push(call('StartDesign', { title: 'Release page', brief: 'Design the release page.' }));
    await chatInput(parent).fill('Design the release page');
    await chatInput(parent).press('Enter');
    await awaitCheckedTurnEnd(parent);
    const design = await designChatPage(app, [parent]);
    await awaitCheckedTurnEnd(design);
    const nested = shell.locator(`[data-chat-id][data-nested="true"][data-design-of=${cssString(gallery.ids[RELEASE]!)}]`);
    await expect(nested).toHaveCount(1);
    const designId = (await nested.getAttribute('data-chat-id'))!;

    const overlay = await readyOverlay(app);
    await deleteFromRow(gallery, RELEASE);
    await overlay.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(chatRow(shell, gallery.ids[RELEASE]!)).toHaveCount(0);
    const moved = chatRow(shell, designId);
    await expect(moved).toBeVisible();
    await expect(moved).not.toHaveAttribute('data-nested', 'true');
    await expect(moved.getByTestId('chat-tree-elbow')).toHaveCount(0);
    await expect(moved.getByTestId('chat-design-icon')).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('the panel\'s row menu attaches, deletes and opens; arrow keys move between rows and back to the search', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, GALLERY, [GRAPH]);
    const tab = await openChat(gallery, RELEASE);
    const panel = tab.getByRole('dialog', { name: 'Artifacts in acme-web', exact: true });
    const search = panel.getByLabel('Search artifacts', { exact: true });
    await tab.getByRole('button', { name: 'Artifacts 5', exact: true }).click();
    await expect(panel).toBeVisible();

    // This chat's rows come first, then the other chats' rows, newest first; the arrows move focus row by row.
    await search.press('ArrowDown');
    await expect(panel.getByRole('button', { name: 'Release dashboard', exact: true })).toBeFocused();
    await tab.keyboard.press('ArrowDown');
    await expect(panel.getByRole('button', { name: 'Bundle size report', exact: true })).toBeFocused();
    await tab.keyboard.press('ArrowDown');
    await expect(panel.getByRole('button', { name: 'CI heatmap', exact: true })).toBeFocused();
    await tab.keyboard.press('ArrowUp');
    await tab.keyboard.press('ArrowUp');
    await expect(panel.getByRole('button', { name: 'Release dashboard', exact: true })).toBeFocused();
    await tab.keyboard.press('ArrowUp');
    await expect(search).toBeFocused();

    // Clear search empties the query and shows every row again.
    await search.fill('zzz');
    await panel.getByRole('button', { name: 'Clear search', exact: true }).click();
    await expect(search).toHaveValue('');
    await expect(panel.getByRole('button', { name: /^More for / })).toHaveCount(5);

    // Once a hovered row's fades end, its buttons take the pointer, not the faded age sharing their cell.
    const more = panel.getByRole('button', { name: 'More for Onboarding checklist', exact: true });
    await more.hover();
    for (const button of [more, panel.getByRole('button', { name: 'Attach Onboarding checklist to chat', exact: true })]) {
      expect(await button.evaluate(async (element) => {
        await Promise.all(element.closest('li')!.getAnimations({ subtree: true }).map((animation) => animation.finished));
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }

    // More > Attach to chat adds the chip and keeps the panel open.
    await panel.getByRole('button', { name: 'More for Onboarding checklist', exact: true }).click();
    await tab.getByRole('menuitem', { name: 'Attach to chat', exact: true }).click();
    await expect(tab.getByRole('button', { name: 'Remove Onboarding checklist', exact: true })).toBeVisible();
    await expect(panel).toBeVisible();

    // More > Delete… asks, then the row leaves and only that artifact's folder goes.
    await panel.getByRole('button', { name: 'More for Dependency graph', exact: true }).click();
    await tab.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
    await expect(tab.getByRole('alertdialog', { name: 'Delete Dependency graph?' })).toBeVisible();
    await tab.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'More for Dependency graph', exact: true })).toBeHidden();
    await expect(panel.getByRole('button', { name: /^More for / })).toHaveCount(4);
    expect(fs.existsSync(artifactFolder(gallery, DELETED_CHAT, GRAPH))).toBe(false);
    expect(fs.existsSync(artifactFolder(gallery, gallery.ids[FLAKY]!, HEATMAP))).toBe(true);

    // More > Open opens another chat's artifact in a tab beside this chat and closes the panel.
    await panel.getByRole('button', { name: 'More for CI heatmap', exact: true }).click();
    await tab.getByRole('menuitem', { name: 'Open', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(artifactTabs(gallery.shell)).toHaveCount(1);
    await expect(tabStatus(gallery.shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect(gallery.shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('heading', { level: 1, name: 'CI heatmap' })).toBeAttached();
  } finally {
    await stub.close();
  }
});

test('below 15rem the Artifacts button folds into More, whose item opens the panel under More by click or keyboard and gives focus back to More', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, GALLERY, [GRAPH]);
    const tab = await openChat(gallery, RELEASE);
    // 15rem is 240px at the default 13px font
    await setPageSize(tab, 230, 900);
    await expect(tab.getByTestId('chat-header-artifacts')).toHaveCount(0);
    const more = tab.getByTestId('chat-header-more');
    const panel = tab.getByRole('dialog', { name: 'Artifacts in acme-web', exact: true });
    const search = panel.getByLabel('Search artifacts', { exact: true });

    await more.click();
    await tab.getByRole('menuitem', { name: 'Artifacts 5', exact: true }).click();
    await expect(panel).toBeVisible();
    await expect(search).toBeFocused();
    await panel.evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    const trigger = (await more.boundingBox())!;
    const box = (await panel.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(230);
    await search.fill('heat');
    await expect(panel.getByRole('button', { name: /^More for / })).toHaveCount(1);
    await search.press('Escape');
    await expect(panel).toBeHidden();
    await expect(more).toBeFocused();

    await more.press('Enter');
    await tab.getByRole('menuitem', { name: 'Artifacts 5', exact: true }).press('Enter');
    await expect(search).toBeFocused();
    await panel.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(tab.getByText('Opened Artifacts · acme-web in the editor', { exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('a project without artifacts shows the empty panel, whose suggestion fills the composer, and the empty gallery tab', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const shell = await readyShell(app);
    const tab = await openProjectChat(app, home.project);
    const panel = tab.getByRole('dialog', { name: 'Artifacts in alpha', exact: true });
    await tab.getByRole('button', { name: 'Artifacts 0', exact: true }).click();
    await expect(panel.getByRole('heading', { name: 'No artifacts yet', exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Ask for a dashboard', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(tab.getByLabel(COMPOSER, { exact: true })).toHaveValue('Make a dashboard of ');
    await expect(tab.getByLabel(COMPOSER, { exact: true })).toBeFocused();

    // The command palette opens the gallery tab of the selected chat's project.
    const overlay = await readyOverlay(app);
    await pressKeys(app, '/shell/', 'P', [PRIMARY, 'shift']);
    const input = overlay.getByTestId('quick-pick-input');
    await input.fill('>Artifacts: Open Gallery');
    await expect(quickPick(overlay).getByTestId('quick-pick-item').first()).toContainText('Artifacts: Open Gallery');
    await input.press('Enter');
    await expect(galleryTabs(shell)).toHaveCount(1);
    await expect(galleryTab(shell).getByRole('heading', { name: 'No artifacts in alpha yet', exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('the gallery tab shows skeletons while it loads, sorts by title, opens and attaches in the selected chat, and Cancel returns focus to More', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, GALLERY, [GRAPH]);
    const { app, shell } = gallery;
    const tab = await openChat(gallery, RELEASE);
    // a thumbnail as a tab's capture leaves it, which the card must show under the shell's CSP
    const jpeg = await app.evaluate(({ nativeImage }) => [...nativeImage.createFromBitmap(Buffer.alloc(32 * 20 * 4, 0x80), { width: 32, height: 20 }).toJPEG(80)]);
    fs.writeFileSync(path.join(artifactFolder(gallery, gallery.ids[RELEASE]!, DASHBOARD), 'thumbnail.jpg'), Buffer.from(jpeg));

    // Main answers the tab's list only once the test lets it, so the loading state stays up to be seen.
    const releaseList = await holdInvoke(app, SHELL_CHANNELS.artifactGalleryList);
    await tab.getByRole('button', { name: 'Artifacts 5', exact: true }).click();
    await tab.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
    const grid = galleryTab(shell);
    const loading = grid.getByRole('list', { name: 'Loading artifacts', exact: true });
    await expect(loading).toBeVisible();
    await expect(loading).toHaveAttribute('aria-busy', 'true');
    await releaseList();
    await expect(loading).toBeHidden();

    // Cards come newest first; sorting by title reorders them.
    await expect.poll(() => cardOrder(shell)).toEqual(['More for Release dashboard', 'More for CI heatmap', 'More for Dependency graph', 'More for Onboarding checklist', 'More for Bundle size report']);
    const thumbnail = grid.locator(`[data-testid="artifact-gallery-card"][data-artifact-id="${gallery.ids[RELEASE]!}.${DASHBOARD.name}"] [data-testid="artifact-gallery-thumbnail"]`);
    await expect.poll(() => thumbnail.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await grid.getByLabel('Sort', { exact: true }).selectOption('Title');
    await expect.poll(() => cardOrder(shell)).toEqual(['More for Bundle size report', 'More for CI heatmap', 'More for Dependency graph', 'More for Onboarding checklist', 'More for Release dashboard']);

    // Attach to chat adds the chip in the chat selected now.
    const overlay = await readyOverlay(app);
    await grid.getByRole('button', { name: 'More for CI heatmap', exact: true }).click();
    await overlay.getByRole('menuitem', { name: 'Attach to chat', exact: true }).click();
    await expect(tab.getByRole('button', { name: 'Remove CI heatmap', exact: true })).toBeVisible();

    // Cancel in the delete confirmation keeps the artifact and gives focus back to its More button.
    const more = grid.getByRole('button', { name: 'More for Bundle size report', exact: true });
    await more.click();
    await overlay.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
    await expect(overlay.getByRole('alertdialog', { name: 'Delete Bundle size report?' })).toBeVisible();
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(more).toBeFocused();
    expect(fs.existsSync(artifactFolder(gallery, gallery.ids[RELEASE]!, BUNDLE))).toBe(true);

    // Open shows the artifact in a tab beside the chat selected now.
    await grid.getByRole('button', { name: 'More for Onboarding checklist', exact: true }).click();
    await overlay.getByRole('menuitem', { name: 'Open', exact: true }).click();
    await expect(artifactTabs(shell)).toHaveCount(1);
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect(shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('heading', { level: 1, name: 'Onboarding checklist' })).toBeAttached();
    await expect(editorTab(shell, 'Onboarding checklist')).toBeFocused();
    expect(await focusedPage(app)).toBe('shell');
  } finally {
    await stub.close();
  }
});

test('a gallery card opened by keyboard beside another project\'s chat shows a chat of the gallery\'s project, its hidden editor pane too, and focuses the artifact\'s tab in the strip', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, [{ title: RELEASE, artifacts: [DASHBOARD] }]);
    const { app, shell } = gallery;
    const tab = await openChat(gallery, RELEASE);
    await tab.getByRole('button', { name: 'Artifacts 1', exact: true }).click();
    await tab.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
    const card = galleryTab(shell).getByRole('button', { name: 'Release dashboard', exact: true });
    await expect(card).toBeVisible();
    // this chat's own layout hides the editor, the other project's shows it
    await clickMenu(app, 'damocles.toggleEditor');
    await expect(galleryTab(shell)).toBeHidden();
    await openProjectChat(app, home.project);
    if (!(await galleryTab(shell).isVisible())) await clickMenu(app, 'damocles.toggleEditor');
    await expect(card).toBeVisible();
    await card.focus();
    await shell.keyboard.press('Enter');
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(gallery.ids[RELEASE]);
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect(editorTab(shell, 'Release dashboard')).toHaveAttribute('aria-selected', 'true');
    await expect(editorTab(shell, 'Release dashboard')).toBeFocused();
    expect(await focusedPage(app)).toBe('shell');
  } finally {
    await stub.close();
  }
});

test('a checked delete removes only that chat\'s artifacts; the confirmation closes on Escape and the scrim; a chat without artifacts gets no checkbox', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const gallery = await seedGallery(home, launch, stub, DELETING, [GRAPH]);
    const { app } = gallery;
    await openChat(gallery, ONBOARDING);
    const overlay = await readyOverlay(app);
    const confirm = overlay.getByRole('alertdialog');

    // Escape and a click on the scrim cancel the sidebar confirmation.
    await deleteFromRow(gallery, RELEASE);
    await expect(overlay.getByLabel('Also delete its 3 artifacts', { exact: true })).not.toBeChecked();
    for (const title of [DASHBOARD, BUNDLE, NOTES].map((seed) => seed.title)) await expect(confirm.getByText(title, { exact: true })).toBeVisible();
    await overlay.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await deleteFromRow(gallery, RELEASE);
    await expect(confirm).toBeVisible();
    // The scrim of the dialog shown now; the one before may still be playing its exit, inert.
    await overlay.locator('.overlay-dialog:not([inert])').click({ position: { x: 4, y: 4 } });
    await expect(confirm).toBeHidden();
    await expect(chatRow(gallery.shell, gallery.ids[RELEASE]!)).toBeVisible();

    // A chat with no artifacts is asked about without a checkbox.
    await deleteFromRow(gallery, ONBOARDING);
    await expect(overlay.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
    await expect(confirm.getByRole('checkbox')).toHaveCount(0);
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirm).toBeHidden();

    // Checked in the sidebar, the toast says the artifacts went too, and only artifacts/<that chat>/ is removed.
    await deleteFromRow(gallery, RELEASE);
    await overlay.getByLabel('Also delete its 3 artifacts', { exact: true }).click();
    await overlay.getByRole('button', { name: 'Delete chat and 3 artifacts', exact: true }).click();
    const popup = await popupPage(app, 30_000);
    await expect(popup.getByText('Deleted Release planning and its 3 artifacts.', { exact: true })).toBeVisible();
    await expect(chatRow(gallery.shell, gallery.ids[RELEASE]!)).toHaveCount(0);
    await expect.poll(() => fs.existsSync(artifactFolder(gallery, gallery.ids[RELEASE]!))).toBe(false);
    expect(fs.existsSync(artifactFolder(gallery, gallery.ids[FLAKY]!))).toBe(true);
    expect(fs.existsSync(artifactFolder(gallery, DELETED_CHAT, GRAPH))).toBe(true);
  } finally {
    await stub.close();
  }
});
