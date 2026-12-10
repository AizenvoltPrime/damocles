import { describe, expect, it } from 'vitest';
import { PROJECT_GROUP_KEY, type ShellChatList, type ShellWorktreeGroup } from '../../preload/shell-channels';
import { chatListRowRem, chatListRows, orderedWorktreeGroups, type ChatListRow, type ChatListView } from '../chat-list';
import { chat } from './fakes';

const NOW = new Date(2026, 4, 12, 15, 0);
const TODAY = NOW.getTime() - 60_000;
const YESTERDAY = new Date(2026, 4, 11, 9, 0).getTime();
const LONG_AGO = new Date(2020, 0, 2).getTime();
const NO_COUNTS = { needsYou: 0, running: 0 };

const group = (key: string, createdAt: number, overrides: Partial<ShellWorktreeGroup> = {}): ShellWorktreeGroup => ({
  key,
  worktreeId: key,
  branch: `damocles/${key}`,
  status: 'live',
  baseBranch: 'main',
  finish: { busy: false, hasRemote: true, detachedTarget: false },
  newChatIn: { projectKey: 'p1', worktreeId: key },
  createdAt,
  counts: NO_COUNTS,
  ...overrides,
});

const LIST: Pick<ShellChatList, 'worktrees' | 'projectFolder'> = {
  worktrees: [group('w1', 100, { counts: { needsYou: 1, running: 2 } }), group('w2', 200), group('w3', 300)],
  projectFolder: { branch: 'main', counts: { needsYou: 0, running: 1 } },
};
const BY_WORKTREE: ChatListView = { grouping: 'worktree', order: [], folded: [], filtering: false };

// Headers by their key, chats by id, nested ones marked, so an expectation reads as the list does.
const shape = (rows: readonly ChatListRow[]): string[] => rows.map((row) => {
  switch (row.kind) {
    case 'group': return `day:${row.group}`;
    case 'projectGroup': return `project${row.folded ? ' (folded)' : ''}`;
    case 'worktreeGroup': return `wt:${row.group.key}${row.folded ? ' (folded)' : ''}${row.movable ? '' : ' (fixed)'}`;
    case 'chat': return row.nested ? `  ${row.chat.id}` : row.chat.id;
  }
  return '';
});

describe('chatListRows by worktree', () => {
  const CHATS = [
    chat({ id: 'a', timestamp: TODAY, groupKey: 'w1' }),
    chat({ id: 'b', timestamp: TODAY - 1 }),
    chat({ id: 'c', timestamp: LONG_AGO, groupKey: 'w2' }),
    chat({ id: 'd', timestamp: LONG_AGO - 1, groupKey: 'w1' }),
  ];

  it('lists the Project folder group first, then the worktree groups newest first, each chat under the group main names', () => {
    expect(shape(chatListRows(CHATS, LIST, NOW, BY_WORKTREE))).toEqual(['project', 'b', 'wt:w3', 'wt:w2', 'c', 'wt:w1', 'a', 'd']);
  });

  it('keeps an empty worktree group, and leaves the Project folder group out while no chat lists under it', () => {
    const rows = chatListRows(CHATS.filter((each) => each.groupKey !== undefined), LIST, NOW, BY_WORKTREE);
    expect(shape(rows)).toEqual(['wt:w3', 'wt:w2', 'c', 'wt:w1', 'a', 'd']);
  });

  it('carries main\'s branch and counts on the headers, never counting the rows', () => {
    const rows = chatListRows(CHATS, LIST, NOW, BY_WORKTREE);
    expect(rows[0]).toEqual({ kind: 'projectGroup', branch: 'main', counts: { needsYou: 0, running: 1 }, folded: false });
    expect(rows.find((row) => row.kind === 'worktreeGroup' && row.group.key === 'w1')).toMatchObject({ group: { counts: { needsYou: 1, running: 2 } } });
  });

  it('names no branch on a detached Project folder', () => {
    const rows = chatListRows(CHATS, { ...LIST, projectFolder: { counts: NO_COUNTS } }, NOW, BY_WORKTREE);
    expect(rows[0]).toEqual({ kind: 'projectGroup', counts: NO_COUNTS, folded: false });
  });

  it('follows the saved order, groups it does not name leading newest first, and an id of no group changes nothing', () => {
    const rows = chatListRows(CHATS, LIST, NOW, { ...BY_WORKTREE, order: ['w1', 'gone', 'w3'] });
    expect(shape(rows)).toEqual(['project', 'b', 'wt:w2', 'c', 'wt:w1', 'a', 'd', 'wt:w3']);
  });

  it('leads with a pending worktree, which never moves', () => {
    const pending: ShellWorktreeGroup = { key: 'pending:p', branch: 'feat/a', status: 'pending', baseBranch: 'feat/a', createdAt: 50, counts: NO_COUNTS };
    const rows = chatListRows([...CHATS, chat({ id: 'p', groupKey: 'pending:p' })], { ...LIST, worktrees: [...LIST.worktrees, pending] }, NOW, { ...BY_WORKTREE, order: ['w1', 'w2', 'w3'] });
    expect(shape(rows)).toEqual(['project', 'b', 'wt:pending:p (fixed)', 'p', 'wt:w1', 'a', 'd', 'wt:w2', 'c', 'wt:w3']);
  });

  it('lists only the header of a folded group, the Project folder included', () => {
    const rows = chatListRows(CHATS, LIST, NOW, { ...BY_WORKTREE, folded: ['w1', PROJECT_GROUP_KEY] });
    expect(shape(rows)).toEqual(['project (folded)', 'wt:w3', 'wt:w2', 'c', 'wt:w1 (folded)']);
  });

  it('under a filter hides the groups without a match and lists a folded group\'s matches, counts still main\'s', () => {
    const matches = CHATS.filter((each) => each.id === 'd');
    const rows = chatListRows(matches, LIST, NOW, { ...BY_WORKTREE, folded: ['w1'], filtering: true });
    expect(shape(rows)).toEqual(['wt:w1', 'd']);
    expect(rows[0]).toMatchObject({ group: { counts: { needsYou: 1, running: 2 } } });
    expect(chatListRows([], LIST, NOW, { ...BY_WORKTREE, filtering: true })).toEqual([]);
  });

  it('nests a design chat under its parent, whatever group main gives it, and under its own group once its parent is not listed', () => {
    const parent = chat({ id: 'parent', timestamp: TODAY, groupKey: 'w2' });
    const design = chat({ id: 'design', timestamp: TODAY + 1, groupKey: 'w1', design: { parentId: 'parent' } });
    const old = chat({ id: 'old', timestamp: TODAY + 2, groupKey: 'w2', design: { parentId: 'parent', superseded: true } });
    expect(shape(chatListRows([old, design, parent], LIST, NOW, BY_WORKTREE))).toEqual(['wt:w3', 'wt:w2', 'parent', '  design', '  old', 'wt:w1']);
    const rows = chatListRows([design], LIST, NOW, { ...BY_WORKTREE, filtering: true });
    expect(shape(rows)).toEqual(['wt:w1', 'design']);
    expect(rows.flatMap((row) => (row.kind === 'chat' ? [row.nested] : []))).toEqual([undefined]);
  });

  it('marks the tree line of each nested chat: continuing to the next child, ending at the last', () => {
    const parent = chat({ id: 'parent', groupKey: 'w1' });
    const rows = chatListRows([parent, chat({ id: 'd1', design: { parentId: 'parent' } }), chat({ id: 'd2', design: { parentId: 'parent' } })], LIST, NOW, BY_WORKTREE);
    expect(rows.flatMap((row) => (row.kind === 'chat' && row.nested ? [`${row.chat.id}:${row.nested}`] : []))).toEqual(['d1:continues', 'd2:ends']);
  });
});

describe('chatListRows by date', () => {
  it('ignores the groups, their order and folds: Today, Yesterday, Earlier, empty days left out', () => {
    const chats = [
      chat({ id: 'a', timestamp: TODAY, groupKey: 'w1' }),
      chat({ id: 'b', timestamp: LONG_AGO }),
      chat({ id: 'c', timestamp: TODAY - 1, groupKey: 'w2' }),
    ];
    const view: ChatListView = { grouping: 'date', order: ['w2', 'w1'], folded: ['w1', 'w2', PROJECT_GROUP_KEY], filtering: false };
    expect(shape(chatListRows(chats, LIST, NOW, view))).toEqual(['day:today', 'a', 'c', 'day:earlier', 'b']);
    expect(shape(chatListRows([chat({ id: 'y', timestamp: YESTERDAY })], LIST, NOW, view))).toEqual(['day:yesterday', 'y']);
  });

  it('puts a chat from 23:50 yesterday under Yesterday and nests a design chat under its parent whatever its date', () => {
    const lateYesterday = new Date(2026, 4, 11, 23, 50).getTime();
    const rows = chatListRows([chat({ id: 'design', timestamp: TODAY, design: { parentId: 'late' } }), chat({ id: 'late', timestamp: lateYesterday })], LIST, NOW, { ...BY_WORKTREE, grouping: 'date' });
    expect(shape(rows)).toEqual(['day:yesterday', 'late', '  design']);
  });
});

describe('orderedWorktreeGroups', () => {
  it('puts the groups the order does not name first, newest first, then the order\'s', () => {
    expect(orderedWorktreeGroups(LIST.worktrees, ['w2']).map((each) => each.key)).toEqual(['w3', 'w1', 'w2']);
  });
});

describe('chatListRowRem', () => {
  it('gives the headers one height, apart from the day labels, chats and nested chats', () => {
    const header = chatListRowRem({ kind: 'projectGroup', counts: NO_COUNTS, folded: false });
    expect(chatListRowRem({ kind: 'worktreeGroup', group: LIST.worktrees[0]!, folded: false, movable: true })).toBe(header);
    expect(new Set([header, chatListRowRem({ kind: 'group', group: 'today' }), chatListRowRem({ kind: 'chat', chat: chat({ id: 'x' }) }), chatListRowRem({ kind: 'chat', chat: chat({ id: 'y' }), nested: 'ends' })]).size).toBe(4);
  });

  it('makes room for the merged line under a live merged worktree header only', () => {
    const header = chatListRowRem({ kind: 'projectGroup', counts: NO_COUNTS, folded: false });
    const merged = { into: 'main', via: 'squash' } as const;
    expect(chatListRowRem({ kind: 'worktreeGroup', group: group('w1', 1, { merged }), folded: true, movable: true })).toBe(header + 1.25);
    expect(chatListRowRem({ kind: 'worktreeGroup', group: group('w1', 1, { status: 'inProjectFolder', merged }), folded: false, movable: true })).toBe(header);
  });
});
