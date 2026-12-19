import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { activeChat, expect, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { dragAlongStrip, seedStoredChat } from './support/journeys';
import { startOpenAIStub } from './support/openai-stub';
import { confirmDialog, overlayViewState, readyOverlay } from './support/overlay';
import { SHELL_URL, shellState, viewFocused } from './support/shell';
import { chatList, clickRowAction, readyShell } from './support/shell-ui';
import { showWholeStrip } from './support/starred-strip';
import { addProject, chatInput, settledBox } from './support/ui';

// Starred tabs grouped from the tab menu, named and colored live in the group editor, with the chip that
// collapses them, kept in chat-lists.json, and unstarred together after a confirm.

const tabIn = (shell: Page, id: string) => shell.locator(`[data-testid="starred-tabs"] [data-testid="starred-tab"][data-chat-id="${id}"]`);
const chipNamed = (shell: Page, name: string) => shell.getByTestId('starred-tabs').getByRole('tab', { name, exact: true });

const HOLD_CHAT_SELECTION = path.join(import.meta.dirname, 'support', 'hold-chat-selection.cjs');

async function chatSelection(app: ElectronApplication, call: 'hold' | 'held' | 'release'): Promise<number | undefined> {
  return app.evaluate((_electron, name) => (globalThis as unknown as { __e2eChatSelection: Record<typeof name, () => number | undefined> }).__e2eChatSelection[name](), call);
}

const savedLists = (userData: string): { starred: Array<Record<string, unknown>>; groups?: unknown[] } => JSON.parse(fs.readFileSync(path.join(userData, 'chat-lists.json'), 'utf8'));

async function groupsOf(app: ElectronApplication): Promise<{ groups: Array<{ id: string; collapsed: boolean }>; members: Array<string | null> }> {
  const state = await shellState(app);
  return { groups: state.starredGroups.map((group) => ({ id: group.id, collapsed: group.collapsed })), members: state.starred.map((star) => star.groupId ?? null) };
}

test('starred groups: two chats grouped from the tab menu and collapsed from the chip come back collapsed with both after a relaunch', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const now = Date.now();
    const first = seedStoredChat(home, home.project, { title: 'Fix token refresh', at: new Date(now - 3000) });
    const second = seedStoredChat(home, home.project, { title: 'OAuth scopes', at: new Date(now - 2000) });
    const loose = seedStoredChat(home, home.project, { title: 'Release notes', at: new Date(now - 1000) });
    let groupId: string;
    {
      const { app, close } = await launch();
      await expect(chatInput(await activeChat(app))).toBeVisible();
      await addProject(app, home.project, true);
      const shell = await readyShell(app);
      await expect(chatList(shell)).toBeVisible();
      for (const id of [first, second, loose]) await clickRowAction(shell, id, 'star');
      await expect.poll(async () => (await shellState(app)).starred.map((star) => star.id)).toEqual([first, second, loose]);

      // Add to new group makes an unnamed group of the tab, in the first tone no group uses, and opens its editor
      await tabIn(shell, first).click({ button: 'right' });
      let overlay = await readyOverlay(app);
      await overlay.locator('[data-menu-item][data-item-id="newGroup"]').click();
      await expect.poll(async () => (await shellState(app)).starredGroups.map((group) => [group.color, group.name ?? null, group.collapsed])).toEqual([['accent', null, false]]);
      groupId = (await shellState(app)).starredGroups[0]!.id;
      await expect(chipNamed(shell, 'Unnamed blue group, group, 1 chat')).toBeVisible();
      const editor = overlay.getByRole('dialog', { name: 'Edit group', exact: true });
      const name = overlay.getByLabel('Group name', { exact: true });
      await expect(editor).toBeVisible();
      await expect(name).toHaveValue('');
      await expect(name).toBeFocused();

      // Typing renames the chip and a swatch recolors it live, which main shows before anything is saved
      await name.fill('Release');
      await expect(chipNamed(shell, 'Release, group, 1 chat')).toBeVisible();
      await editor.getByRole('radio', { name: 'Green', exact: true }).click();
      await expect.poll(async () => (await shellState(app)).starredGroups.map((group) => [group.color, group.name ?? null])).toEqual([['success', 'Release']]);
      await expect(editor.getByRole('radio', { name: 'Green', exact: true })).toHaveAttribute('aria-checked', 'true');
      expect(savedLists(home.userData).groups).toEqual([{ id: groupId, color: 'accent', collapsed: false }]);

      // Escape keeps the group with its edits, saved, and focus goes back to the chip
      await name.press('Escape');
      await expect(editor).toBeHidden();
      await expect.poll(() => savedLists(home.userData).groups).toEqual([{ id: groupId, name: 'Release', color: 'success', collapsed: false }]);
      await expect(chipNamed(shell, 'Release, group, 1 chat')).toBeVisible();
      await expect(chipNamed(shell, 'Release, group, 1 chat')).toBeFocused();

      // Add to group lists the group by its dot and name
      await tabIn(shell, second).click({ button: 'right' });
      overlay = await readyOverlay(app);
      await overlay.locator('[data-menu-item][data-item-id="addToGroup"]').click();
      const item = overlay.locator(`[data-submenu-item][data-item-id="addToGroup:${groupId}"]`);
      await expect(item).toContainText('Release');
      await expect(item.getByTestId('tag-dot')).toHaveAttribute('data-tag-color', 'success');
      await item.click();
      await expect.poll(() => groupsOf(app)).toEqual({ groups: [{ id: groupId, collapsed: false }], members: [groupId, groupId, null] });
      await expect(chipNamed(shell, 'Release, group, 2 chats')).toBeVisible();
      await expect(shell.getByTestId('starred-tab-announcement')).toContainText('OAuth scopes moved to group Release');
      await expect(tabIn(shell, first)).toHaveAccessibleDescription('In group Release');

      // With the open chat outside it, a click on the chip collapses the group to the chip and its count
      await tabIn(shell, loose).click();
      await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(loose);
      await chipNamed(shell, 'Release, group, 2 chats').click();
      await expect.poll(() => groupsOf(app)).toEqual({ groups: [{ id: groupId, collapsed: true }], members: [groupId, groupId, null] });
      await expect(tabIn(shell, first)).toHaveCount(0);
      await expect(tabIn(shell, second)).toHaveCount(0);
      const chip = shell.locator(`[data-testid="starred-group-chip"][data-group-id="${groupId}"]`);
      await expect(chip).toHaveAttribute('aria-expanded', 'false');
      await expect(chip.getByTestId('starred-group-count')).toHaveText('2');
      await close();
    }

    // An older build reads starred as one flat list of stars, each its own entry, so it keeps every one.
    const saved = savedLists(home.userData);
    expect(saved.starred.map((star) => [star['chatId'], star['groupId'] ?? null])).toEqual([[first, groupId], [second, groupId], [loose, null]]);
    expect(saved.starred.every((star) => typeof star['projectKey'] === 'string')).toBe(true);
    expect(saved.groups).toEqual([{ id: groupId, name: 'Release', color: 'success', collapsed: true }]);

    const { app, close } = await launch();
    const shell = await readyShell(app);
    await expect.poll(() => groupsOf(app)).toEqual({ groups: [{ id: groupId, collapsed: true }], members: [groupId, groupId, null] });
    const chip = shell.locator(`[data-testid="starred-group-chip"][data-group-id="${groupId}"]`);
    await expect(chip).toHaveAccessibleName('Release, group, 2 chats');
    await expect(chip).toHaveAttribute('aria-expanded', 'false');
    // Enter on the chip expands it again
    await chip.focus();
    await shell.keyboard.press('Enter');
    await expect.poll(() => groupsOf(app)).toEqual({ groups: [{ id: groupId, collapsed: false }], members: [groupId, groupId, null] });
    await expect(tabIn(shell, first)).toBeVisible();
    await expect(tabIn(shell, second)).toBeVisible();

    // The group line stops where the open member's contour fill starts, as a wallpaper's translucent header color would let it
    // show through the fill. The first member is open, so the line draws on both sides of it.
    await tabIn(shell, first).click();
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(first);
    // each piece's end less the fill's, in px
    const lineDrift = (): Promise<{ readonly before: number; readonly after: number }> => tabIn(shell, first).evaluate((tab) => {
      const group = tab.parentElement!;
      const box = group.getBoundingClientRect();
      const fill = tab.querySelector('[data-testid="tab-contour-fill"]')!.getBoundingClientRect();
      return {
        before: box.right - Number.parseFloat(getComputedStyle(group, '::before').right) - fill.left,
        after: box.left + Number.parseFloat(getComputedStyle(group, '::after').left) - fill.right,
      };
    });
    await expect.poll(lineDrift).toEqual({ before: expect.closeTo(0, 0), after: expect.closeTo(0, 0) });
    const pieceWidths = await tabIn(shell, first).evaluate((tab) => ['::before', '::after'].map((piece) => Number.parseFloat(getComputedStyle(tab.parentElement!, piece).width)));
    for (const width of pieceWidths) expect(width).toBeGreaterThan(0);
    await tabIn(shell, loose).click();
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(loose);

    // F2 on the chip opens the editor with the name selected; a rename shows live and Escape keeps it
    await chip.focus();
    await shell.keyboard.press('F2');
    const overlay = await readyOverlay(app);
    const editor = overlay.getByRole('dialog', { name: 'Edit group', exact: true });
    const name = overlay.getByLabel('Group name', { exact: true });
    await expect(name).toHaveValue('Release');
    await expect(name).toBeFocused();
    await overlay.keyboard.type('Auth');
    await expect(chip).toHaveAccessibleName('Auth, group, 2 chats');
    await name.press('Escape');
    await expect(editor).toBeHidden();
    await expect.poll(() => savedLists(home.userData).groups).toEqual([{ id: groupId, name: 'Auth', color: 'success', collapsed: false }]);

    // Unstar group asks first, listing the chats, with Cancel focused; its danger action unstars both and removes the group
    await chip.click({ button: 'right' });
    await (await readyOverlay(app)).locator('[data-menu-item][data-item-id="unstarGroup"]').click();
    const dialog = confirmDialog(await readyOverlay(app));
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Unstar the 2 chats in Auth?');
    await expect(dialog).toContainText('They leave the starred strip and the group is removed.');
    await expect(dialog.getByTestId('overlay-confirm-detail-lines').getByRole('listitem')).toHaveText(['Fix token refresh', 'OAuth scopes']);
    await expect(dialog.getByTestId('overlay-confirm-cancel')).toBeFocused();
    await expect(dialog.getByTestId('overlay-confirm-accept')).toHaveText('Unstar 2 chats');
    await dialog.getByTestId('overlay-confirm-accept').click();
    await expect.poll(() => groupsOf(app)).toEqual({ groups: [], members: [null] });
    expect((await shellState(app)).starred.map((star) => star.id)).toEqual([loose]);
    await expect(chip).toHaveCount(0);
    await close();
  } finally {
    await stub.close();
  }
});

// A hold makes a group and opens its editor, a tab drags into a group's span and out of it, a chip drags its
// whole group without opening a chat, and a collapsed chip takes the tab dropped on it.
test('starred groups by drag: hold to group, into and out of a group, a whole group by its chip, and onto a collapsed chip', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const now = Date.now();
    const a = seedStoredChat(home, home.project, { title: 'Release notes', at: new Date(now - 4000) });
    const b = seedStoredChat(home, home.project, { title: 'Fix token refresh', at: new Date(now - 3000) });
    const c = seedStoredChat(home, home.project, { title: 'OAuth scopes', at: new Date(now - 2000) });
    const d = seedStoredChat(home, home.project, { title: 'Perf sweep', at: new Date(now - 1000) });
    const { app, close } = await launch({ require: HOLD_CHAT_SELECTION });
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const shell = await readyShell(app);
    await expect(chatList(shell)).toBeVisible();
    for (const id of [a, b, c, d]) await clickRowAction(shell, id, 'star');
    const order = async (): Promise<string[]> => (await shellState(app)).starred.map((star) => star.id);
    await expect.poll(order).toEqual([a, b, c, d]);
    await showWholeStrip(app, shell);
    const announcement = shell.getByTestId('starred-tab-announcement');

    // Fix token refresh held over most of Release notes arms a group of the two, said in the live region; the drop makes
    // it, the target first, and opens its editor. The chat the drag opens shows only after the drop, as behind a busy core.
    await chatSelection(app, 'hold');
    await dragAlongStrip(shell, tabIn(shell, b), tabIn(shell, a), 'end', {
      beforeDrop: async () => {
        await expect.poll(() => chatSelection(app, 'held')).toBe(1);
        await expect(announcement).toHaveText('Release to make a group with Release notes');
        await expect(tabIn(shell, a)).toHaveAttribute('data-hold-target', 'true');
        await expect(tabIn(shell, a).getByTestId('tab-contour-edge')).toHaveAttribute('stroke-width', '1');
      },
    });
    await expect.poll(() => groupsOf(app)).toMatchObject({ members: [expect.any(String), expect.any(String), null, null] });
    const groupId = (await shellState(app)).starredGroups[0]!.id;
    const chip = shell.locator(`[data-testid="starred-group-chip"][data-group-id="${groupId}"]`);
    expect(await order()).toEqual([a, b, c, d]);
    expect((await groupsOf(app)).members).toEqual([groupId, groupId, null, null]);
    const overlay = await readyOverlay(app);
    await expect(overlay.getByRole('dialog', { name: 'Edit group', exact: true })).toBeVisible();
    await expect(overlay.getByLabel('Group name', { exact: true })).toBeFocused();
    // the opened chat showing and loading under the editor takes neither the editor nor its focus
    await chatSelection(app, 'release');
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(b);
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await expect(overlay.getByRole('dialog', { name: 'Edit group', exact: true })).toBeVisible();
    await expect(overlay.getByLabel('Group name', { exact: true })).toBeFocused();
    expect((await overlayViewState(app)).focused).toBe(true);
    await overlay.getByLabel('Group name', { exact: true }).press('Escape');
    // the closed editor hands focus back to its chip
    await expect.poll(() => chip.evaluate((element) => element === document.activeElement)).toBe(true);

    // Into a group: OAuth scopes dropped on Fix token refresh's start lands between the group's tabs
    await dragAlongStrip(shell, tabIn(shell, c), tabIn(shell, b), 'start');
    await expect.poll(order).toEqual([a, c, b, d]);
    expect((await groupsOf(app)).members).toEqual([groupId, groupId, groupId, null]);
    await expect(announcement).toContainText('OAuth scopes moved to group');

    // Out of it: Release notes dropped past Perf sweep's end leaves the group
    await dragAlongStrip(shell, tabIn(shell, a), tabIn(shell, d), 'end');
    await expect.poll(order).toEqual([c, b, d, a]);
    expect((await groupsOf(app)).members).toEqual([groupId, groupId, null, null]);
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(a);

    // A chip drags its whole group and opens nothing, a selection main has not run yet included
    await chatSelection(app, 'hold');
    await dragAlongStrip(shell, chip, tabIn(shell, a), 'end');
    await expect.poll(order).toEqual([d, a, c, b]);
    expect((await groupsOf(app)).members).toEqual([null, null, groupId, groupId]);
    expect(await chatSelection(app, 'held')).toBe(0);
    await chatSelection(app, 'release');
    expect((await shellState(app)).selected.chatId).toBe(a);

    // A tab dropped on a collapsed chip joins its group at the end, the chip ringed while the pointer is on it. Pressed at its
    // leading edge, past its ×, so the pointer reaches the chip before the tab covers half the group, which then slides past.
    await chip.click();
    await expect.poll(() => groupsOf(app)).toEqual({ groups: [{ id: groupId, collapsed: true }], members: [null, null, groupId, groupId] });
    await dragAlongStrip(shell, tabIn(shell, d), chip, 'start', { grab: 0.98, beforeDrop: () => expect(chip).toHaveAttribute('data-drop-target', 'true') });
    await expect.poll(order).toEqual([a, c, b, d]);
    expect(await groupsOf(app)).toEqual({ groups: [{ id: groupId, collapsed: true }], members: [null, groupId, groupId, groupId] });
    await close();
  } finally {
    await stub.close();
  }
});

// The chat a drag opens takes no keyboard focus, so a key still reaches the strip: Escape slides the tab back, and the
// opened chat stays selected.
test('starred tabs: Escape cancels a drag whose chat opened, which stays selected with keyboard focus left in the shell', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(120_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const now = Date.now();
    const a = seedStoredChat(home, home.project, { title: 'Release notes', at: new Date(now - 2000) });
    const b = seedStoredChat(home, home.project, { title: 'Fix token refresh', at: new Date(now - 1000) });
    const { app, close } = await launch();
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const shell = await readyShell(app);
    await expect(chatList(shell)).toBeVisible();
    for (const id of [a, b]) await clickRowAction(shell, id, 'star');
    const order = async (): Promise<string[]> => (await shellState(app)).starred.map((star) => star.id);
    await expect.poll(order).toEqual([a, b]);
    const selected = async (): Promise<string | undefined> => (await shellState(app)).selected.chatId;
    expect(await selected()).not.toBe(a);

    // the pointer press a user makes on the strip gives the shell's view keyboard focus; Playwright's does not
    await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.focus(), SHELL_URL);
    await expect.poll(() => viewFocused(app, shell)).toBe(true);
    const tab = tabIn(shell, a);
    const box = await settledBox(tab);
    const y = box.y + box.height / 2;
    await shell.mouse.move(box.x + box.width / 2, y);
    await shell.mouse.down();
    await shell.mouse.move(box.x + box.width / 2 + 8, y, { steps: 4 });
    await expect(tab).toHaveAttribute('data-dragging', 'true');
    await shell.mouse.move(box.x + box.width * 1.25, y, { steps: 8 });
    await expect.poll(selected).toBe(a);
    const opened = await activeChat(app);
    await expect(chatInput(opened)).toBeVisible();
    await expect(tab).toHaveAttribute('data-dragging', 'true');

    // a key goes to whichever view holds keyboard focus, as the OS sends it
    await app.evaluate(({ webContents }) => {
      const target = webContents.getFocusedWebContents();
      if (!target) throw new Error('no view holds keyboard focus');
      target.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      target.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    });
    await expect(tab).not.toHaveAttribute('data-dragging', 'true');
    expect(await viewFocused(app, shell)).toBe(true);
    expect(await viewFocused(app, opened)).toBe(false);
    await shell.mouse.up();
    // within the px the raised tab's semibold title widened it by
    await expect.poll(async () => Math.abs((await settledBox(tab)).x - box.x)).toBeLessThanOrEqual(3);
    expect(await order()).toEqual([a, b]);
    expect(await selected()).toBe(a);
    expect(await viewFocused(app, shell)).toBe(true);
    expect(await viewFocused(app, opened)).toBe(false);
    await expect(tab).toBeFocused();
    await close();
  } finally {
    await stub.close();
  }
});
