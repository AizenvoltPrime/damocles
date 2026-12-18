import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import type { TagColor } from '../../../src/shared/tag-colors';
import { chatById } from './fixtures';
import type { HermeticHome } from './hermetic';
import { seedStoredChat } from './journeys';
import type { OpenAIStub, StubReply } from './openai-stub';
import { PORTABLE_CONTENT_SIZE, setContentSize } from './settings';
import { shellState } from './shell';
import { chatInput } from './ui';

// S1's default strip but for Perf sweep, an offline host's chat the remote suite reaches:
// its groups, its tabs in strip order with their runs, and the chat left open.

type GroupKey = 'auth' | 'amber' | 'infra' | 'docs';
type Status = 'running' | 'waiting';

export const STRIP_GROUPS: Record<GroupKey, { readonly name: string; readonly color: TagColor; readonly collapsed: boolean }> = {
  auth: { name: 'Auth', color: 'success', collapsed: false },
  amber: { name: '', color: 'warning', collapsed: false },
  infra: { name: 'Infra', color: 'danger', collapsed: true },
  docs: { name: 'Docs', color: 'design', collapsed: false },
};
export const STRIP_TABS: ReadonlyArray<{ readonly title: string; readonly group?: GroupKey; readonly status?: Status }> = [
  { title: 'Release notes' },
  { title: 'Fix token refresh', group: 'auth' },
  { title: 'OAuth scopes', group: 'auth', status: 'waiting' },
  { title: 'Flaky e2e retries', group: 'amber' },
  { title: 'CI cache keys', group: 'amber', status: 'running' },
  { title: 'Docker base image', group: 'infra' },
  { title: 'Helm chart', group: 'infra', status: 'running' },
  { title: 'Terraform state', group: 'infra', status: 'waiting' },
  { title: 'API reference', group: 'docs' },
  { title: 'Changelog', group: 'docs' },
];
export const STRIP_OPEN = 'Fix token refresh';

const statusPrompt = (title: string): string => `Keep ${title} busy`;

/**
 * Sizes the window as wide as a launch on the Linux runners' screens makes it, and waits until the strip shows every tab: on
 * the 1024 px screens of the macOS and Windows runners the default layout leaves it scrolled, and a drag near its edges or a
 * focus moving inside it then scrolls the tabs from under the pointer.
 */
export async function showWholeStrip(app: ElectronApplication, shell: Page): Promise<void> {
  await setContentSize(app, PORTABLE_CONTENT_SIZE.width, PORTABLE_CONTENT_SIZE.height);
  await expect.poll(() => shell.getByTestId('starred-tab-strip').evaluate((strip) => strip.scrollWidth - strip.clientWidth)).toBe(0);
}

/** Before a launch: a stored chat per STRIP_TABS entry, oldest first, by id in strip order. */
export function seedStripChats(home: HermeticHome): string[] {
  const now = Date.now();
  return STRIP_TABS.map((tab, index) => seedStoredChat(home, home.project, { title: tab.title, at: new Date(now - (STRIP_TABS.length - index) * 60_000) }));
}

/**
 * Routes each status chat's first turn to its run: a reply the stub holds until `held` settles (running), or an Edit whose diff
 * card waits for an answer (waiting).
 */
export function routeStripRuns(stub: OpenAIStub, home: HermeticHome, held: Promise<void>): void {
  const editFile = (title: string): StubReply => {
    const file = path.join(home.project, `${title.replace(/\W+/g, '-')}.txt`);
    fs.writeFileSync(file, 'state = old\n');
    return { chunks: [], toolCalls: [{ name: 'Edit', arguments: { file_path: file, old_string: 'state = old', new_string: 'state = new' } }] };
  };
  const replies = new Map(STRIP_TABS.flatMap((tab): Array<[string, StubReply]> => {
    if (tab.status === 'running') return [[statusPrompt(tab.title), { chunks: ['Working on it.', ' Done.'], holds: [{ before: 1, until: held }] }]];
    return tab.status === 'waiting' ? [[statusPrompt(tab.title), editFile(tab.title)]] : [];
  }));
  stub.route = (request) => {
    const body = JSON.stringify(request.body);
    const prompt = [...replies.keys()].find((each) => body.includes(each));
    if (prompt === undefined) return undefined;
    const reply = replies.get(prompt)!;
    replies.delete(prompt);
    return reply;
  };
}

/**
 * Stars the chats in STRIP_TABS order and groups them through the strip's own edits, then starts each status chat's run, which
 * routeStripRuns answers. Leaves STRIP_OPEN selected.
 */
export async function seedStrip(app: ElectronApplication, shell: Page, ids: readonly string[]): Promise<void> {
  for (const id of ids) await shell.evaluate((chatId) => window.damoclesShell!.setStarred(chatId, true), id);
  await expect.poll(async () => (await shellState(app)).starred.map((star) => star.id)).toEqual(ids);
  for (const [key, look] of Object.entries(STRIP_GROUPS) as Array<[GroupKey, (typeof STRIP_GROUPS)[GroupKey]]>) {
    const members = STRIP_TABS.flatMap((tab, index) => (tab.group === key ? [ids[index]!] : []));
    const { groupId } = await shell.evaluate((edit) => window.damoclesShell!.editStarred(edit), { kind: 'newGroup' as const, chatId: members[0]!, with: members[1]! });
    for (const chatId of members.slice(2)) await shell.evaluate((edit) => window.damoclesShell!.editStarred(edit), { kind: 'addToGroup' as const, chatId, groupId: groupId! });
    await shell.evaluate((edit) => window.damoclesShell!.editStarred(edit), { kind: 'editGroup' as const, groupId: groupId!, name: look.name, color: look.color });
    if (look.collapsed) await shell.evaluate((edit) => window.damoclesShell!.editStarred(edit), { kind: 'setCollapsed' as const, groupId: groupId!, collapsed: true });
  }
  await expect.poll(async () => (await shellState(app)).starred.map((star) => star.id)).toEqual(ids);

  for (const [index, tab] of STRIP_TABS.entries()) {
    if (tab.status === undefined) continue;
    const id = ids[index]!;
    await shell.evaluate((chatId) => window.damoclesShell!.selectChat(chatId), id);
    const page = await chatById(app, id);
    await expect(chatInput(page)).toBeVisible();
    await chatInput(page).fill(statusPrompt(tab.title));
    await chatInput(page).press('Enter');
    await expect.poll(async () => (await shellState(app)).starred.find((star) => star.id === id)?.status).toBe(tab.status);
  }
  const open = ids[STRIP_TABS.findIndex((tab) => tab.title === STRIP_OPEN)]!;
  await shell.evaluate((chatId) => window.damoclesShell!.selectChat(chatId), open);
  await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(open);
}
