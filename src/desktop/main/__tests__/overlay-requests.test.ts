import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ WebContentsView: vi.fn(), nativeTheme: { shouldUseDarkColors: true, on: vi.fn(), off: vi.fn() }, protocol: {} }));

import { MAX_COMMIT_FLYOUT_PATH_BYTES, MAX_COMMIT_FLYOUT_REFS, MAX_CONFIRM_OPTION_LINES, MAX_MENU_ITEMS, OVERLAY_CHANNELS, OVERLAY_REQUEST_PUSHES, MAX_MESSAGE_PREVIEW_LINES, MAX_OVERLAY_ITEMS, MAX_OVERLAY_LABEL_LENGTH, MAX_OVERLAY_TEXT_LENGTH, MAX_QUICK_PICK_BYTES, MAX_QUICK_PICK_ITEMS, parseInputRequest, quickPickItemBytes, tidyMenu } from '../../preload/overlay-channels';
import { MAX_INPUT_VALUE_LENGTH } from '../../../shared/input-validation';
import { createInputAsker, createQuickPickAsker, parseBrowseCall, parseCommitFlyoutRequest, parseConnectRequest, parseMessageRequest, parseOverlayAnswer, parseOverlayRequest, parseQuickPickRequest, registerDesignExportChannels, type InputBrowseHandler, type InputOverlay } from '../overlay';
import { designExportRequest } from '../artifacts/bundle-overlays';
import type { DesignVersionList } from '../../../shared/types/bundles';
import { moreActionsMenu, toOverlayMenu } from '../../shell/scm/scm-menus';
import type { CommitFlyoutRequest, OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';
import { MAX_COMMIT_MESSAGE_CHARS, MAX_SCM_COMMIT_FILES, type ScmCommitDetails } from '../../preload/scm-channels';

const grid = { x: 0, y: 40, width: 1000, height: 700 };
const slots = { main: 'chat', side: 'editor', bottom: 'terminal' } as const;

describe('the confirm option', () => {
  const base = { kind: 'confirm', title: 'Delete chat?', message: 'Its conversation and checkpoints are deleted. This cannot be undone.', confirmLabel: 'Delete', cancelLabel: 'Cancel', danger: true } as const;
  const option = { label: 'Also delete its 2 artifacts', checkedConfirmLabel: 'Delete chat and 2 artifacts', lines: ['Release dashboard', 'CI heatmap'], uncheckedNote: 'They stay in the gallery as from a deleted chat.' };

  it('keeps a well-formed option and refuses one with a missing label, a line too long or too many lines', () => {
    expect(parseOverlayRequest({ ...base, option })).toEqual({ ...base, option });
    expect(parseOverlayRequest(base)).toEqual(base);
    expect(parseOverlayRequest({ ...base, option: { ...option, label: '' } })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, option: { ...option, checkedConfirmLabel: 7 } })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, option: { ...option, lines: Array.from({ length: MAX_CONFIRM_OPTION_LINES + 1 }, () => 'a') } })).toBeUndefined();
    expect(parseOverlayRequest({ ...base, option: { ...option, lines: 'a' } })).toBeUndefined();
  });

  // Titles and lines embed artifact and chat titles, which run past the bound in emoji or visibleText escapes.
  it('cuts an over-long title or option line to the bound, keeping its head, between code points and escapes, before "…"', () => {
    const emoji = `Delete “${'😀'.repeat(120)}”?`;
    const escapes = `Delete ${'a'.repeat(MAX_OVERLAY_LABEL_LENGTH - 12)}\\u{200B}\\u{200B}?`;
    const parsed = parseOverlayRequest({ ...base, title: emoji, option: { ...option, lines: ['Release dashboard', escapes] } }) as Extract<OverlayRequest, { kind: 'confirm' }>;
    expect(parsed.title).toBe(`Delete “${'😀'.repeat(95)}…`);
    expect(parsed.title.length).toBeLessThanOrEqual(MAX_OVERLAY_LABEL_LENGTH);
    expect(parsed.option!.lines).toEqual(['Release dashboard', `Delete ${'a'.repeat(MAX_OVERLAY_LABEL_LENGTH - 12)}…`]);
    const exact = 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH);
    expect((parseOverlayRequest({ ...base, title: exact }) as Extract<OverlayRequest, { kind: 'confirm' }>).title).toBe(exact);
  });

  // An answer carries checked only for a request that had an option.
  it('answers checked exactly when the request had an option', () => {
    const withOption = parseOverlayRequest({ ...base, option }) as OverlayRequest;
    const plain = parseOverlayRequest(base) as OverlayRequest;
    expect(parseOverlayAnswer({ kind: 'confirm', confirmed: true, checked: true }, withOption)).toEqual({ kind: 'confirm', confirmed: true, checked: true });
    expect(parseOverlayAnswer({ kind: 'confirm', confirmed: false, checked: false }, withOption)).toEqual({ kind: 'confirm', confirmed: false, checked: false });
    expect(parseOverlayAnswer({ kind: 'confirm', confirmed: true }, withOption)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'confirm', confirmed: true, checked: true }, plain)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'confirm', confirmed: true }, plain)).toEqual({ kind: 'confirm', confirmed: true });
  });
});

describe('the answer to Make private and start fresh', () => {
  // it moves the user's whole ~/.damocles aside, so nothing but the button's own answer confirms it
  it('is confirmed or not, with exactly its own fields', () => {
    const request: OverlayRequest = { kind: 'startFresh', folder: '/home/ada/.damocles', sshKeys: 1, terminals: 0 };
    for (const confirmed of [true, false]) expect(parseOverlayAnswer({ kind: 'startFresh', confirmed }, request)).toEqual({ kind: 'startFresh', confirmed });
    for (const bad of [{ kind: 'startFresh' }, { kind: 'startFresh', confirmed: 'true' }, { kind: 'startFresh', confirmed: 1 }, { kind: 'startFresh', confirmed: true, folder: '/' }, { kind: 'confirm', confirmed: true }]) {
      expect(parseOverlayAnswer(bad, request), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe('drop zones and Quick Open requests', () => {
  it('takes a drop zones request from the shell only with a pane, a permutation of slots, a grid and a pointer', () => {
    expect(parseOverlayRequest({ kind: 'dropZones', pane: 'terminal', slots, grid, pointer: { x: 10, y: 50 }, extra: 1 })).toEqual({ kind: 'dropZones', pane: 'terminal', slots, grid, pointer: { x: 10, y: 50 } });
    expect(parseOverlayRequest({ kind: 'dropZones', pane: 'sidebar', slots, grid, pointer: { x: 1, y: 1 } })).toBeUndefined();
    expect(parseOverlayRequest({ kind: 'dropZones', pane: 'chat', slots: { ...slots, side: 'chat' }, grid, pointer: { x: 1, y: 1 } })).toBeUndefined();
    expect(parseOverlayRequest({ kind: 'dropZones', pane: 'chat', slots, grid, pointer: { x: -1, y: 1 } })).toBeUndefined();
  });

  it('accepts the fullest Source control More Actions menu, whose Pull, Push items are scoped apart from the top-level ones', () => {
    const full = moreActionsMenu({
      viewMode: 'list',
      sortKey: 'name',
      untrackedChanges: 'separate',
      openRepos: 2,
      closedCount: 1,
      commit: { operation: null, hasCommit: true, hasTemplate: true, allowNoVerifyCommit: true, amending: false },
      remote: { hasRemotes: true, allowForcePush: true, operation: null },
      refs: { head: 'branch', stashStaged: true, stashes: 1 },
    });
    const items = toOverlayMenu(full, (key) => key);
    const parsed = parseOverlayRequest({ kind: 'menu', label: 'More Actions', anchor: grid, items });
    expect(parsed).toBeDefined();
    const ids = JSON.stringify(parsed);
    for (const id of ['"pull"', '"push"', '"fetch"', '"clone"', '"pullPush:pushForce"', '"pullPush:pushToForce"', '"addRemote"', '"removeRemote"']) expect(ids).toContain(id);
  });

  it('never lets the shell open Quick Open, which only main asks for', () => {
    expect(parseOverlayRequest({ kind: 'quickOpen' })).toBeUndefined();
  });

  it('keeps the tail of an over-long caption, menu label or item label behind an ellipsis, so a path keeps its file name', () => {
    const menu = { kind: 'menu', label: 'File', anchor: grid, items: [{ kind: 'item', id: 'open', label: 'Open' }] };
    expect(parseOverlayRequest({ ...menu, caption: 'src/a.ts' })).toMatchObject({ caption: 'src/a.ts' });
    const long = `${'deep/'.repeat(60)}name.ts`;
    const clamped = `…${long.slice(long.length - MAX_OVERLAY_LABEL_LENGTH + 1)}`;
    const parsed = parseOverlayRequest({
      ...menu,
      label: long,
      caption: long,
      items: [{ kind: 'item', id: 'open', label: long }, { kind: 'submenu', id: 'more', label: long, items: [{ kind: 'item', id: 'leaf', label: long }] }],
    });
    expect(parsed).toMatchObject({ label: clamped, caption: clamped, items: [{ id: 'open', label: clamped }, { id: 'more', label: clamped, items: [{ id: 'leaf', label: clamped }] }] });
    expect(clamped).toHaveLength(MAX_OVERLAY_LABEL_LENGTH);
    expect(clamped.endsWith('/name.ts')).toBe(true);
    const emoji = parseOverlayRequest({ ...menu, caption: `${'x'.repeat(10)}${'😀'.repeat(MAX_OVERLAY_LABEL_LENGTH)}` }) as { caption: string };
    expect(emoji.caption.charCodeAt(1)).not.toBeGreaterThanOrEqual(0xdc00);
    expect(parseOverlayRequest({ ...menu, items: [{ kind: 'item', id: 'x'.repeat(201), label: 'Open' }] })).toBeUndefined();
    expect(parseOverlayRequest({ ...menu, caption: 7 })).toBeUndefined();
  });

  describe('menus with one level of submenus', () => {
    const item = (id: string, extra: object = {}) => ({ kind: 'item', id, label: id, ...extra });
    const submenu = (id: string, items: unknown[]) => ({ kind: 'submenu', id, label: id, icon: 'files', items });
    const menu = (items: unknown[]) => parseOverlayRequest({ kind: 'menu', label: 'More', anchor: grid, items });

    it('keeps a submenu of items and separators, and refuses one inside another or an empty one', () => {
      expect(menu([submenu('changes', [item('stage'), { kind: 'separator' }, item('discard')])]))
        .toMatchObject({ items: [{ kind: 'submenu', id: 'changes', items: [{ id: 'stage' }, { kind: 'separator' }, { id: 'discard' }] }] });
      expect(menu([submenu('outer', [submenu('inner', [item('a')])])])).toBeUndefined();
      expect(menu([submenu('empty', [])])).toBeUndefined();
      expect(menu([submenu('bad', 'nope' as unknown as unknown[])])).toBeUndefined();
    });

    it('counts every item at both levels against MAX_MENU_ITEMS, and each list against MAX_OVERLAY_ITEMS, before walking a nested list', () => {
      const children = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => item(`${prefix}${index}`));
      expect(menu([submenu('s', children('c', MAX_OVERLAY_ITEMS))])).toBeDefined();
      expect(menu([submenu('s', children('c', MAX_OVERLAY_ITEMS + 1))])).toBeUndefined();
      // 2 submenu rows and 158 items: exactly MAX_MENU_ITEMS
      expect(menu([submenu('s', children('a', 79)), submenu('t', children('b', MAX_MENU_ITEMS - 81))])).toBeDefined();
      expect(menu([submenu('s', children('a', 79)), submenu('t', children('b', MAX_MENU_ITEMS - 80))])).toBeUndefined();
    });

    it('refuses an id used twice across levels, the submenu id included, and a clipboard item in a submenu', () => {
      expect(menu([item('a'), submenu('s', [item('a')])])).toBeUndefined();
      expect(menu([submenu('s', [item('s')])])).toBeUndefined();
      expect(menu([submenu('s', [item('cut', { clipboard: 'cut' })])])).toBeUndefined();
    });

    it('tidies a submenu and drops one left empty', () => {
      expect(tidyMenu([{ kind: 'submenu', id: 's', label: 's', items: [{ kind: 'separator' }] }, { kind: 'separator' }, { kind: 'item', id: 'a', label: 'a' }]))
        .toEqual([{ kind: 'item', id: 'a', label: 'a' }]);
    });

    it('answers only an enabled leaf at either level, never a submenu id', () => {
      const request = menu([item('top'), submenu('s', [item('leaf'), item('off', { disabled: true })])])!;
      expect(parseOverlayAnswer({ kind: 'menu', itemId: 'leaf' }, request)).toEqual({ kind: 'menu', itemId: 'leaf' });
      expect(parseOverlayAnswer({ kind: 'menu', itemId: 'top' }, request)).toEqual({ kind: 'menu', itemId: 'top' });
      expect(parseOverlayAnswer({ kind: 'menu', itemId: 's' }, request)).toBeUndefined();
      expect(parseOverlayAnswer({ kind: 'menu', itemId: 'off' }, request)).toBeUndefined();
    });
  });

  it('accepts a drop zone answer naming a slot or none, and a Quick Open pick a renderer may name', () => {
    const dropZones = { kind: 'dropZones', pane: 'terminal', slots, grid, pointer: { x: 1, y: 1 } } as const;
    expect(parseOverlayAnswer({ kind: 'dropZones', slot: 'side' }, dropZones)).toEqual({ kind: 'dropZones', slot: 'side' });
    expect(parseOverlayAnswer({ kind: 'dropZones', slot: null }, dropZones)).toEqual({ kind: 'dropZones', slot: null });
    expect(parseOverlayAnswer({ kind: 'dropZones', slot: 'top' }, dropZones)).toBeUndefined();

    const quickOpen = { kind: 'quickOpen', mode: 'files' } as const;
    expect(parseOverlayAnswer({ kind: 'quickOpen', pick: { kind: 'project', projectKey: 'p', relativePath: 'src/a.ts', line: 4, column: 2, mention: false } }, quickOpen))
      .toEqual({ kind: 'quickOpen', pick: { kind: 'project', projectKey: 'p', relativePath: 'src/a.ts', line: 4, column: 2, mention: false } });
    expect(parseOverlayAnswer({ kind: 'quickOpen', pick: null }, quickOpen)).toEqual({ kind: 'quickOpen', pick: null });
    for (const relativePath of ['../x', '/etc/passwd', 'C:\\x', '']) {
      expect(parseOverlayAnswer({ kind: 'quickOpen', pick: { kind: 'project', projectKey: 'p', relativePath, mention: false } }, quickOpen)).toBeUndefined();
    }
    for (const position of [{ line: 0 }, { line: 1.5 }, { line: 10_000_001 }, { line: 3, column: 0 }, { column: 3 }]) {
      expect(parseOverlayAnswer({ kind: 'quickOpen', pick: { kind: 'project', projectKey: 'p', relativePath: 'a', mention: false, ...position } }, quickOpen), JSON.stringify(position)).toBeUndefined();
    }
    // a pick names its kind
    expect(parseOverlayAnswer({ kind: 'quickOpen', pick: { projectKey: 'p', relativePath: 'a', mention: false } }, quickOpen)).toBeUndefined();
  });

  it('bounds a typed path pick, whose authority and path main then checks against the paths its queries returned', () => {
    const quickOpen = { kind: 'quickOpen', mode: 'files' } as const;
    const pick = (fields: Record<string, unknown>): unknown => parseOverlayAnswer({ kind: 'quickOpen', pick: { kind: 'path', authority: 'local', path: 'C:\\x\\a.ts', mention: false, ...fields } }, quickOpen);
    expect(pick({ line: 12, column: 4 })).toEqual({ kind: 'quickOpen', pick: { kind: 'path', authority: 'local', path: 'C:\\x\\a.ts', line: 12, column: 4, mention: false } });
    expect(pick({ authority: 'ssh+h', path: '/home/u/a.txt' })).toEqual({ kind: 'quickOpen', pick: { kind: 'path', authority: 'ssh+h', path: '/home/u/a.txt', mention: false } });
    for (const filePath of ['a.ts', 'src/a.ts', '~/a.txt', 'C:a.ts', '\\a.ts', '\\\\server\\share\\a.ts', '\\\\?\\C:\\a.ts', '//server/share/a.ts', 'C:\\x\\a\0.ts', `C:\\${'x'.repeat(4096)}`, '', 7]) {
      expect(pick({ path: filePath }), String(filePath).slice(0, 40)).toBeUndefined();
    }
    for (const authority of ['', 'x'.repeat(201), 3, undefined]) expect(pick({ authority }), String(authority)).toBeUndefined();
    // a typed path is opened, never mentioned
    expect(pick({ mention: true })).toBeUndefined();
    expect(pick({ mention: undefined })).toBeUndefined();
    expect(pick({ line: 0 })).toBeUndefined();
    expect(pick({ column: 2 })).toBeUndefined();
  });
});

describe('the quick picks main asks', () => {
  it('keeps icon, hint, group and current, and cuts a long label, description or hint to its tail', () => {
    const long = `${'x'.repeat(300)}/name`;
    const request = parseQuickPickRequest('Select a branch or tag to checkout', [
      { id: '0', label: 'Create new branch...', icon: 'add' },
      { id: '1', label: 'main', icon: 'branch', group: 'branches', hint: '0\u2193 1\u2191', current: true, description: 'abc1234 \u2022 subject' },
      { id: '2', label: long, icon: 'branch', group: 'branches', hint: long },
      { id: '3', label: 'v1', icon: 'tag', group: 'tags' },
    ]);
    expect(request?.items[1]).toEqual({ id: '1', label: 'main', icon: 'branch', group: 'branches', hint: '0\u2193 1\u2191', current: true, description: 'abc1234 \u2022 subject' });
    expect(request?.items[2]!.label).toHaveLength(MAX_OVERLAY_LABEL_LENGTH);
    expect(request?.items[2]!.label.endsWith('/name')).toBe(true);
    expect(request?.items[2]!.hint!.startsWith('\u2026')).toBe(true);
  });

  it('refuses an unknown icon, a duplicate id, a group split in two runs, no items, and more than MAX_QUICK_PICK_ITEMS or MAX_QUICK_PICK_BYTES', () => {
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', icon: 'rocket' }])).toBeUndefined();
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a' }, { id: '0', label: 'b' }])).toBeUndefined();
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', group: 'g' }, { id: '1', label: 'b', group: 'h' }, { id: '2', label: 'c', group: 'g' }])).toBeUndefined();
    expect(parseQuickPickRequest('p', [])).toBeUndefined();
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', alwaysShow: true }])?.items[0]).toEqual({ id: '0', label: 'a', alwaysShow: true });
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', alwaysShow: false }])).toBeUndefined();
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', alwaysShow: true, group: 'g' }])).toBeUndefined();
    // an echoing item shows whatever the filter, so it needs alwaysShow
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', alwaysShow: true, echoQuery: true }])?.items[0]).toEqual({ id: '0', label: 'a', alwaysShow: true, echoQuery: true });
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', echoQuery: true }])).toBeUndefined();
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', alwaysShow: true, echoQuery: 'yes' }])).toBeUndefined();
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', alwaysShow: true, echoQuery: false }])).toBeUndefined();
    // past the 10,000 items a ref picker once could not show
    expect(MAX_QUICK_PICK_ITEMS).toBeGreaterThan(10_000);
    const many = Array.from({ length: MAX_QUICK_PICK_ITEMS }, (_, index) => ({ id: `${index}`, label: `b${index}` }));
    expect(parseQuickPickRequest('p', many)?.items).toHaveLength(MAX_QUICK_PICK_ITEMS);
    expect(parseQuickPickRequest('p', [...many, { id: 'x', label: 'x' }])).toBeUndefined();
    // a long label is cut once shown, so the budget counts the items as sent
    const wide = { id: '0', label: 'x'.repeat(4096) };
    const fit = Math.floor(MAX_QUICK_PICK_BYTES / quickPickItemBytes(wide));
    const heavy = Array.from({ length: fit + 1 }, (_, index) => ({ ...wide, id: `${index}` }));
    expect(parseQuickPickRequest('p', heavy)).toBeUndefined();
    expect(parseQuickPickRequest('p', heavy.slice(0, fit - 10))).toBeDefined();
  });

  it("shows a repository's control and bidi characters as escapes in every text, so a ref cannot read as another", () => {
    const request = parseQuickPickRequest('Select a branch or tag to checkout', [
      { id: '0', label: 'main\u202Exe.nigol', icon: 'branch', group: 'branches\u200B', hint: 'lo\u2066cal', description: 'abc1234 \u2022 fix\u0007' },
      { id: '1', label: `${'\u202E'.repeat(150)}tail`, icon: 'branch', group: 'branches\u200B' },
    ])!;
    expect(request.items[0]).toEqual({ id: '0', label: 'main\\u{202E}xe.nigol', icon: 'branch', group: 'branches\\u{200B}', hint: 'lo\\u{2066}cal', description: 'abc1234 \u2022 fix\\u{7}' });
    // escaped before the cut, so the label shown stays within its bound and keeps its tail
    expect(request.items[1]!.label).toHaveLength(MAX_OVERLAY_LABEL_LENGTH);
    expect(request.items[1]!.label.endsWith('\\u{202E}tail')).toBe(true);
    // the bytes budget counts the escapes the overlay receives
    expect(quickPickItemBytes({ id: '0', label: '\u202E' })).toBe(quickPickItemBytes({ id: '0', label: '\\u{202E}' }));
  });

  it('shows an info row, which no answer may name', () => {
    const request = parseQuickPickRequest('p', [{ id: '0', label: 'main' }, { id: '1', label: '3 more refs not shown', alwaysShow: true, info: true }])!;
    expect(request.items[1]).toEqual({ id: '1', label: '3 more refs not shown', alwaysShow: true, info: true });
    expect(parseQuickPickRequest('p', [{ id: '0', label: 'a', info: false }])).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: '0', query: '' }, request)).toEqual({ kind: 'quickPick', itemId: '0', query: '' });
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: '1', query: '' }, request)).toBeUndefined();
  });

  function picker(answer: (request: OverlayRequest) => OverlayAnswer | Error, overlay = true) {
    const requests: OverlayRequest[] = [];
    const lines: string[] = [];
    const told: string[] = [];
    const host: InputOverlay = {
      dismiss: () => undefined,
      request: (request) => {
        requests.push(request);
        const value = answer(request);
        return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
      },
    };
    const ask = createQuickPickAsker({ overlay: () => (overlay ? host : undefined), focused: () => undefined, unavailable: () => told.push('unavailable'), tooLarge: () => told.push('tooLarge'), log: (line) => lines.push(line) });
    return { ask, requests, lines, told };
  }

  it('asks a clean quick pick and resolves the picked id and the query; Escape tells nothing', async () => {
    const fake = picker(() => ({ kind: 'quickPick', itemId: '1', query: 'ma' }));
    expect(await fake.ask('Pick', [{ id: '0', label: 'a' }, { id: '1', label: 'main', extra: 1 }])).toEqual({ id: '1', query: 'ma' });
    expect(fake.requests).toEqual([{ kind: 'quickPick', placeholder: 'Pick', items: [{ id: '0', label: 'a' }, { id: '1', label: 'main' }] }]);
    const dismissed = picker(() => ({ kind: 'dismissed' }));
    expect(await dismissed.ask('Pick', [{ id: '0', label: 'a' }])).toBeUndefined();
    expect(dismissed.told).toEqual([]);
  });

  it('settles a rejected request, a missing overlay or a malformed list as could not be shown, and a list past the bounds as too large', async () => {
    const rejected = picker(() => new Error('the overlay page crashed'));
    expect(await rejected.ask('Pick', [{ id: '0', label: 'a' }])).toBeUndefined();
    expect(rejected.told).toEqual(['unavailable']);
    expect(rejected.lines).toEqual(['[quick pick] the overlay could not ask (the overlay page crashed)']);
    const none = picker(() => ({ kind: 'dismissed' }), false);
    expect(await none.ask('Pick', [{ id: '0', label: 'a' }])).toBeUndefined();
    expect(none.told).toEqual(['unavailable']);
    const malformed = picker(() => ({ kind: 'dismissed' }));
    expect(await malformed.ask('Pick', [{ id: '0', label: 'a', icon: 'rocket' }])).toBeUndefined();
    expect(malformed.told).toEqual(['unavailable']);
    const large = picker(() => ({ kind: 'dismissed' }));
    expect(await large.ask('Pick', Array.from({ length: MAX_QUICK_PICK_ITEMS + 1 }, (_, index) => ({ id: `${index}`, label: 'x' })))).toBeUndefined();
    expect(large.told).toEqual(['tooLarge']);
    expect(large.requests).toEqual([]);
  });
});

describe('terminal quick picks, menu glyphs and the paste preview', () => {
  const quickPick = {
    kind: 'quickPick',
    placeholder: 'Select a color for the terminal',
    items: [{ id: 'default', label: 'No color' }, { id: 'red', label: 'Red', glyph: 'powershell', color: 'red' }],
  } as const;

  it('never lets a renderer open a quick pick, which only main asks for', () => {
    expect(parseOverlayRequest(quickPick)).toBeUndefined();
  });

  it('accepts a quick pick answer only for an item the request offered', () => {
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'red', query: 're' }, quickPick)).toEqual({ kind: 'quickPick', itemId: 'red', query: 're' });
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'blue', query: '' }, quickPick)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 7, query: '' }, quickPick)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'quickPick' }, quickPick)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'dismissed' }, quickPick)).toEqual({ kind: 'dismissed' });
  });

  it('carries the filter text in a quick pick answer only as a string within MAX_INPUT_VALUE_LENGTH', () => {
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'red', query: ' fix login ' }, quickPick)).toEqual({ kind: 'quickPick', itemId: 'red', query: ' fix login ' });
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'red', query: 'x'.repeat(MAX_INPUT_VALUE_LENGTH) }, quickPick)).toMatchObject({ itemId: 'red' });
    expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'red', query: 'x'.repeat(MAX_INPUT_VALUE_LENGTH + 1) }, quickPick)).toBeUndefined();
    for (const query of [undefined, null, 3, ['x'], { value: 'x' }]) expect(parseOverlayAnswer({ kind: 'quickPick', itemId: 'red', query }, quickPick), String(query)).toBeUndefined();
  });

  it('lets a menu item carry a hint line, shown as its label is, and refuses one that is no text', () => {
    const menu = (item: Record<string, unknown>) => parseOverlayRequest({ kind: 'menu', label: 'Reopen in WSL', anchor: grid, items: [{ kind: 'item', id: 'distro:Ubuntu', label: 'Ubuntu', ...item }] });
    expect(menu({ hint: 'Running · Default' })).toMatchObject({ items: [{ hint: 'Running · Default' }] });
    expect(menu({ hint: 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH + 5) })).toMatchObject({ items: [{ hint: `…${'x'.repeat(MAX_OVERLAY_LABEL_LENGTH - 1)}` }] });
    for (const hint of ['', 3, ['x']]) expect(menu({ hint }), JSON.stringify(hint)).toBeUndefined();
  });

  it('lets a menu item carry a disabled reason only while disabled, as non-empty text within MAX_OVERLAY_LABEL_LENGTH', () => {
    const menu = (item: Record<string, unknown>) => parseOverlayRequest({ kind: 'menu', label: 'Stash', anchor: grid, items: [{ kind: 'item', id: 'stashPopLatest', label: 'Pop Latest Stash', ...item }] });
    expect(menu({ disabled: true, disabledReason: 'No stashes' })).toMatchObject({ items: [{ disabled: true, disabledReason: 'No stashes' }] });
    expect(menu({ disabled: true, disabledReason: 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH) })).toBeDefined();
    expect(menu({ disabled: true })).toEqual(expect.objectContaining({ items: [expect.not.objectContaining({ disabledReason: expect.anything() })] }));
    for (const item of [{ disabledReason: 'No stashes' }, { disabled: false, disabledReason: 'No stashes' }, { disabled: true, disabledReason: '' }, { disabled: true, disabledReason: 3 }, { disabled: true, disabledReason: 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH + 1) }]) {
      expect(menu(item), JSON.stringify(item).slice(0, 60)).toBeUndefined();
    }
    // a submenu's items are checked the same way
    const nested = parseOverlayRequest({ kind: 'menu', label: 'More', anchor: grid, items: [{ kind: 'submenu', id: 'submenu:stash', label: 'Stash', items: [{ kind: 'item', id: 'stashPop', label: 'Pop Stash...', disabledReason: 'No stashes' }] }] });
    expect(nested).toBeUndefined();
  });

  it('lets a menu item carry a shell or custom terminal glyph, and nothing else', () => {
    const menu = (glyph: unknown) => parseOverlayRequest({ kind: 'menu', label: 'New Terminal', anchor: grid, items: [{ kind: 'item', id: 'pwsh', label: 'PowerShell', glyph }] });
    expect(menu('powershell')).toMatchObject({ items: [{ glyph: 'powershell' }] });
    expect(menu('rocket')).toMatchObject({ items: [{ glyph: 'rocket' }] });
    for (const glyph of ['trash-2', '../x', 3, null]) expect(menu(glyph), String(glyph)).toBeUndefined();
    const tinted = (color: unknown) => parseOverlayRequest({ kind: 'menu', label: 'New Terminal', anchor: grid, items: [{ kind: 'item', id: 'user:Dev', label: 'Dev', glyph: 'code', color }] });
    expect(tinted('magenta')).toMatchObject({ items: [{ glyph: 'code', color: 'magenta' }] });
    for (const color of ['#ff00ff', 'Magenta', 5, null]) expect(tinted(color), String(color)).toBeUndefined();
  });

  it('lets a menu item, a submenu\'s too, carry a tag color dot, and nothing else', () => {
    const menu = (dot: unknown) => parseOverlayRequest({ kind: 'menu', label: 'Starred tab', anchor: grid, items: [{ kind: 'submenu', id: 'addToGroup', label: 'Add to group', items: [{ kind: 'item', id: 'addToGroup:g1', label: 'Auth', dot }] }] });
    expect(menu('success')).toMatchObject({ items: [{ items: [{ dot: 'success' }] }] });
    expect(menu('#e0569cff')).toMatchObject({ items: [{ items: [{ dot: '#e0569cff' }] }] });
    for (const dot of ['green', '#e0569c00', 'url(x)', 3, null]) expect(menu(dot), String(dot)).toBeUndefined();
  });

  it('marks a checked item as one of exclusive choices only beside checked, and only with a boolean', () => {
    const menu = (item: Record<string, unknown>) => parseOverlayRequest({ kind: 'menu', label: 'Views', anchor: grid, items: [{ kind: 'item', id: 'tree', label: 'View as Tree', ...item }] });
    expect(menu({ checked: true, radio: true })).toMatchObject({ items: [{ checked: true, radio: true }] });
    expect(menu({ checked: false })).toEqual(expect.objectContaining({ items: [expect.not.objectContaining({ radio: expect.anything() })] }));
    expect(menu({ radio: true })).toBeUndefined();
    expect(menu({ checked: true, radio: 'yes' })).toBeUndefined();
  });

  it('keeps a message preview within its line count and width', () => {
    const message = { kind: 'message', severity: 'warning', message: 'Paste 2 lines?', actions: ['Paste'], cancelLabel: 'Cancel' } as const;
    expect(parseMessageRequest({ ...message, preview: ['a', 'b'] })).toMatchObject({ preview: ['a', 'b'] });
    expect(parseMessageRequest({ ...message, preview: Array.from({ length: MAX_MESSAGE_PREVIEW_LINES + 1 }, () => 'a') })).toBeUndefined();
    expect(parseMessageRequest({ ...message, preview: ['a'.repeat(MAX_OVERLAY_LABEL_LENGTH + 1)] })).toBeUndefined();
    expect(parseMessageRequest({ ...message, preview: 'a' })).toBeUndefined();
  });

  it('bounds a wrapping message preview by its characters together, not by its lines', () => {
    const message = { kind: 'message', severity: 'info', message: '20 stayed.', actions: ['OK'], defaultAction: 0, wrapPreview: true } as const;
    const lines = Array.from({ length: MAX_MESSAGE_PREVIEW_LINES * 2 }, () => 'a: permission denied');
    expect(parseMessageRequest({ ...message, preview: lines })).toMatchObject({ preview: lines });
    const longest = 'a'.repeat(MAX_OVERLAY_TEXT_LENGTH - 1);
    expect(parseMessageRequest({ ...message, preview: [longest] })).toMatchObject({ preview: [longest] });
    expect(parseMessageRequest({ ...message, preview: [longest, ''] })).toBeUndefined();
    expect(parseMessageRequest({ ...message, preview: Array.from({ length: MAX_OVERLAY_TEXT_LENGTH + 1 }, () => '') })).toBeUndefined();
    expect(parseMessageRequest({ ...message, preview: ['a', 7] })).toBeUndefined();
  });
});

describe('the QuickInput asker', () => {
  const branch = { title: 'Commit to a New Branch', prompt: 'Please provide a new branch name', value: 'me/', valueSelection: [3, 3], validation: 'branchName' } as const;

  function asker(answer: (request: OverlayRequest) => OverlayAnswer | Error, overlay = true) {
    const requests: OverlayRequest[] = [];
    const lines: string[] = [];
    let unavailable = 0;
    const host: InputOverlay = {
      dismiss: () => undefined,
      request: (request) => {
        requests.push(request);
        const value = answer(request);
        return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
      },
    };
    const ask = createInputAsker({ overlay: () => (overlay ? host : undefined), focused: () => undefined, unavailable: () => unavailable++, log: (line) => lines.push(line) });
    return { ask, requests, lines, unavailable: () => unavailable };
  }

  it('never lets a renderer open an input box, which only main asks for', () => {
    expect(parseOverlayRequest({ kind: 'input', prompt: 'Name' })).toBeUndefined();
  });

  it('asks with a clean request and resolves the typed value', async () => {
    const fake = asker(() => ({ kind: 'input', value: 'me/fix' }));
    expect(await fake.ask({ ...branch, extra: 1 } as never)).toBe('me/fix');
    expect(fake.requests).toEqual([{ kind: 'input', ...branch }]);
    expect(fake.unavailable()).toBe(0);
  });

  it('resolves undefined for Escape without telling the user anything', async () => {
    const fake = asker(() => ({ kind: 'dismissed' }));
    expect(await fake.ask(branch)).toBeUndefined();
    expect(fake.unavailable()).toBe(0);
  });

  it('checks the answer again in main: a value the validation kind refuses is no answer', () => {
    const request = { kind: 'input', ...branch } as const;
    expect(parseOverlayAnswer({ kind: 'input', value: 'me/fix' }, request)).toEqual({ kind: 'input', value: 'me/fix' });
    expect(parseOverlayAnswer({ kind: 'input', value: 'me/fix..x' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'input', value: 'HEAD' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'input', value: ['x'] }, request)).toBeUndefined();
  });

  it('checks a path answer against the rules of the platform main runs on', () => {
    const request = { kind: 'input', prompt: 'Rename', validation: 'path' } as const;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      expect(parseOverlayAnswer({ kind: 'input', value: 'src/con.ts' }, request)).toBeUndefined();
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      expect(parseOverlayAnswer({ kind: 'input', value: 'src/con.ts' }, request)).toEqual({ kind: 'input', value: 'src/con.ts' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('sends a browse button as its tooltip alone and keeps its handler in main, never beside a password', async () => {
    const handlers: Array<InputBrowseHandler | undefined> = [];
    const requests: OverlayRequest[] = [];
    const host: InputOverlay = {
      dismiss: () => undefined,
      request: (request, _focus, _shown, browse) => {
        requests.push(request);
        handlers.push(browse);
        return Promise.resolve({ kind: 'dismissed' });
      },
    };
    const ask = createInputAsker({ overlay: () => host, focused: () => undefined, unavailable: () => undefined, log: () => undefined });
    const pick: InputBrowseHandler = async () => ({ value: '/x/y', valueSelection: [3, 4] });
    await ask({ prompt: 'Please provide a worktree path', value: '/a/b', browse: { tooltip: 'Select Worktree Destination', pick } });
    expect(requests[0]).toEqual({ kind: 'input', prompt: 'Please provide a worktree path', value: '/a/b', browse: { tooltip: 'Select Worktree Destination' } });
    expect(handlers[0]).toBe(pick);
    expect(parseInputRequest({ kind: 'input', prompt: 'p', password: true, browse: { tooltip: 't' } })).toBeUndefined();
    for (const browse of [{ tooltip: '' }, { tooltip: 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH + 1) }, { tooltip: 't', pick: 'x' }, 't', null]) {
      expect(parseInputRequest({ kind: 'input', prompt: 'p', browse }), JSON.stringify(browse)).toBeUndefined();
    }
  });

  it('takes an input browse call only as exactly { value } within MAX_INPUT_VALUE_LENGTH', () => {
    expect(parseBrowseCall({ value: '/a/b' })).toBe('/a/b');
    expect(parseBrowseCall({ value: '' })).toBe('');
    for (const raw of [{ value: 3 }, { value: '/a', extra: 1 }, {}, null, '/a', { value: 'x'.repeat(MAX_INPUT_VALUE_LENGTH + 1) }]) expect(() => parseBrowseCall(raw), JSON.stringify(raw)).toThrow('Malformed');
  });

  describe('withdrawn by its signal', () => {
    function withdrawable() {
      const dismissed: string[] = [];
      const requests: OverlayRequest[] = [];
      let answer!: (value: OverlayAnswer) => void;
      const host: InputOverlay = {
        dismiss: (kind) => {
          dismissed.push(kind);
          answer({ kind: 'dismissed' });
        },
        request: (request) => {
          requests.push(request);
          return new Promise((resolve) => (answer = resolve));
        },
      };
      const ask = createInputAsker({ overlay: () => host, focused: () => undefined, unavailable: () => undefined, log: () => undefined });
      return { ask, dismissed, requests, answer: (value: OverlayAnswer) => answer(value) };
    }

    it('asks nothing once already withdrawn', async () => {
      const fake = withdrawable();
      const gone = new AbortController();
      gone.abort();
      expect(await fake.ask(branch, gone.signal)).toBeUndefined();
      expect(fake.requests).toEqual([]);
    });

    it('closes the open box once and resolves undefined', async () => {
      const fake = withdrawable();
      const withdrawn = new AbortController();
      const asked = fake.ask(branch, withdrawn.signal);
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
      withdrawn.abort();
      expect(await asked).toBeUndefined();
      expect(fake.dismissed).toEqual(['input']);
    });

    it('drops a value that arrives after the withdrawal', async () => {
      const withdrawn = new AbortController();
      const host: InputOverlay = { dismiss: () => undefined, request: () => new Promise((resolve) => queueMicrotask(() => { withdrawn.abort(); resolve({ kind: 'input', value: 'secret' }); })) };
      const ask = createInputAsker({ overlay: () => host, focused: () => undefined, unavailable: () => undefined, log: () => undefined });
      expect(await ask(branch, withdrawn.signal)).toBeUndefined();
    });

    it('stops listening once answered, so a later abort closes nothing', async () => {
      const fake = withdrawable();
      const withdrawn = new AbortController();
      const asked = fake.ask(branch, withdrawn.signal);
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
      fake.answer({ kind: 'input', value: 'me/fix' });
      expect(await asked).toBe('me/fix');
      withdrawn.abort();
      expect(fake.dismissed).toEqual([]);
    });
  });

  it('reports a box it cannot show, so the caller can say so', async () => {
    const hung = asker(() => new Error('The overlay did not respond'));
    expect(await hung.ask(branch)).toBeUndefined();
    expect(hung.unavailable()).toBe(1);
    const none = asker(() => ({ kind: 'dismissed' }), false);
    expect(await none.ask(branch)).toBeUndefined();
    expect(none.unavailable()).toBe(1);
    const unbounded = asker(() => ({ kind: 'dismissed' }));
    expect(await unbounded.ask({ prompt: '' })).toBeUndefined();
    expect(unbounded.requests).toEqual([]);
    expect(unbounded.unavailable()).toBe(1);
  });
});

describe('the Connect dialog request', () => {
  const card = {
    hostId: 'h1', kind: 'ssh', name: 'prod-1', destinationLabel: 'prod-1', connection: 'offline', signInNeeded: false, recentFolders: ['/srv/app'], projectFolders: [],
    notices: [{ code: 'noLinger', params: { user: 'u' } }], allowBypass: false, passwordless: false, keyInstalledByDamocles: false, lingerEnabledByDamocles: false,
  };
  const request = { kind: 'connect', hosts: [card], distros: [], sshConfigAliases: ['staging'] };

  it('takes what main builds within the bounds, and only main opens it', () => {
    expect(parseConnectRequest(request)).toEqual(request);
    expect(parseConnectRequest({ ...request, sshConfigAliases: [...Array.from({ length: 999 }, (_, index) => `h${index}`), 'a'.repeat(255)] })).toBeDefined();
    expect(parseConnectRequest({ ...request, hostId: 'h1', attempt: { attemptId: 'a', hostId: 'h1', transport: 'ssh', step: 'installing', visited: ['connecting', 'installing'], progress: 0.5, notices: [] } })).toBeDefined();
    expect(parseOverlayRequest(request)).toBeUndefined();
  });

  it('takes a filled-in host search only on the host list, bounded and without control characters', () => {
    expect(parseConnectRequest({ ...request, query: 'deploy@10.0.7.12' })).toEqual({ ...request, query: 'deploy@10.0.7.12' });
    expect(parseConnectRequest({ ...request, query: 'a'.repeat(1024) })).toBeDefined();
    for (const query of ['', 'a'.repeat(1025), 'deploy@host\n-oProxyCommand=x', 'host\u202E', 7]) expect(parseConnectRequest({ ...request, query })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hostId: 'h1', query: 'prod-1' })).toBeUndefined();
  });

  it('takes a sign-in purpose only with a host and neither a card nor a picker', () => {
    expect(parseConnectRequest({ ...request, hostId: 'h1', purpose: 'signIn' })).toEqual({ ...request, hostId: 'h1', purpose: 'signIn' });
    const pick = { mode: 'folder', roots: ['/srv'], label: 'Open' };
    for (const bad of [{ purpose: 'signIn' }, { hostId: 'h1', purpose: 'open' }, { hostId: 'h1', card: 'show', purpose: 'signIn' }, { hostId: 'h1', pick, purpose: 'signIn' }]) {
      expect(parseConnectRequest({ ...request, ...bad })).toBeUndefined();
    }
  });

  it('takes a chip\'s anchor only for a host card opened to show it without an attempt, and only a rect within the bounds', () => {
    const anchor = { x: 120, y: 6, width: 90, height: 28 };
    const attempt = { attemptId: 'a', hostId: 'h1', transport: 'ssh', step: 'connecting', visited: ['connecting'], notices: [] };
    expect(parseConnectRequest({ ...request, hostId: 'h1', card: 'show', anchor })).toEqual({ ...request, hostId: 'h1', card: 'show', anchor });
    expect(parseConnectRequest({ ...request, hostId: 'h1', card: 'show', attempt })).toBeDefined();
    for (const bad of [{ hostId: 'h1', anchor }, { hostId: 'h1', card: 'rename', anchor }, { hostId: 'h1', card: 'show', anchor: { ...anchor, y: -2 } }, { hostId: 'h1', card: 'show', anchor: 'top' }, { hostId: 'h1', card: 'show', anchor, attempt }]) {
      expect(parseConnectRequest({ ...request, ...bad })).toBeUndefined();
    }
  });

  it('takes WSL distros, a WSL card and a WSL attempt, which never authenticates or asks', () => {
    const distro = { distro: 'Ubuntu-24.04', state: 'running', version: 2, isDefault: true, hostId: 'h2' };
    const wslCard = { ...card, hostId: 'h2', kind: 'wsl', destinationLabel: 'Ubuntu-24.04', wsl: { distro: 'Ubuntu-24.04', version: 2, state: 'running', isDefault: true } };
    expect(parseConnectRequest({ ...request, hosts: [wslCard], distros: [distro, { distro: 'Alpine', state: 'other', version: 1, isDefault: false }] })).toEqual({ ...request, hosts: [wslCard], distros: [distro, { distro: 'Alpine', state: 'other', version: 1, isDefault: false }] });
    for (const bad of [{ distro: '-d' }, { state: 'paused' }, { version: 3 }, { isDefault: 'yes' }, { hostId: '' }]) {
      expect(parseConnectRequest({ ...request, distros: [{ ...distro, ...bad }] })).toBeUndefined();
    }
    expect(parseConnectRequest({ ...request, distros: undefined })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, wsl: wslCard.wsl }] })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, kind: 'docker' }] })).toBeUndefined();
    const attempt = { attemptId: 'a', hostId: 'h2', transport: 'wsl', step: 'installing', visited: ['connecting', 'checking', 'installing'], notices: [] };
    expect(parseConnectRequest({ ...request, hostId: 'h2', attempt })).toBeDefined();
    expect(parseConnectRequest({ ...request, hostId: 'h2', attempt: { ...attempt, visited: ['connecting', 'authenticating'] } })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hostId: 'h2', attempt: { ...attempt, prompt: { promptId: 'p', kind: 'secret', secretKind: 'password', text: 'Password:' } } })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hostId: 'h2', attempt: { ...attempt, transport: undefined } })).toBeUndefined();
  });

  it('refuses one past the bounds or malformed', () => {
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, name: 'x'.repeat(500) }] })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, notices: [{ code: 'x', params: { a: {} } }] }] })).toBeUndefined();
    expect(parseConnectRequest({ ...request, sshConfigAliases: [''] })).toBeUndefined();
    expect(parseConnectRequest({ ...request, sshConfigAliases: ['a'.repeat(256)] })).toBeUndefined();
    expect(parseConnectRequest({ ...request, sshConfigAliases: Array.from({ length: 1001 }, (_, index) => `h${index}`) })).toBeUndefined();
    expect(parseConnectRequest({ ...request, attempt: { attemptId: 'a', hostId: 'h1', step: 'flying', visited: [], notices: [] } })).toBeUndefined();
  });

  it('rebuilds the request field by field, dropping what main never sends', () => {
    const full = {
      ...card, color: 'danger', os: 'win32', lastUsed: 5, clockSkewMs: -180000, installFolder: 'D:\\damocles', defaultPermissionMode: 'plan',
      failure: { code: 'timedOut', params: {} }, reconnect: { phase: 'waiting', since: 1, retryAt: 2 }, devices: [{ deviceName: 'laptop', self: true }],
      removed: { by: 'Laptop B' },
      update: {
        source: 'otherProtocol', phase: 'appOutdated', outdated: 'runs', serverVersion: '3.9.0', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 1,
        cliWaits: 2, modelRequests: 3, terminalsSurvive: false, otherDevices: 1, drainEndsAt: 9, waitingSince: 3, required: { deadline: 10, countdown: false },
      },
      canCheckForUpdates: true,
    };
    const attempt = { attemptId: 'a', hostId: 'h1', transport: 'ssh', step: 'authenticating', visited: ['connecting', 'authenticating'], prompt: { promptId: 'p', kind: 'secret', secretKind: 'password', text: 'Password:', offerRemember: true }, notices: [] };
    const parsed = parseConnectRequest({ ...request, hostId: 'h1', hosts: [{ ...full, extra: 'x' }], attempt: { ...attempt, extra: 'x' }, extra: 'x' });
    expect(parsed).toEqual({ ...request, hostId: 'h1', hosts: [full], attempt });
    expect(parsed!.hosts[0]).not.toBe(full);
  });

  it('refuses a card or attempt field outside what main builds', () => {
    for (const bad of [
      { color: '#ff0000' }, { os: 'freebsd' }, { installFolder: '' }, { installFolder: 'x'.repeat(4097) }, { clockSkewMs: 1.5 }, { lastUsed: -1 },
      { defaultPermissionMode: 'yolo' }, { allowBypass: undefined }, { passwordless: 'yes' }, { connection: 'up' },
      { failure: { code: 'notACode', params: {} } }, { reconnect: { phase: 'failed', since: 1, code: 'timedOut' } }, { devices: [{ deviceName: '', self: true }] },
      { removed: true }, { removed: { by: '' } }, { removed: { by: 'x'.repeat(65) } }, { removed: { by: 'Laptop B', at: 1 } },
      { canCheckForUpdates: false }, { update: { source: 'compatible', phase: 'waiting', serverVersion: '3.6.9', targetVersion: '3.7.0', runningAgents: -1, runningTerminals: 0, terminalsSurvive: false, waitingSince: 1 } },
      { update: { source: 'compatible', phase: 'pending', serverVersion: '3.6.9', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 0, terminalsSurvive: false, waitingSince: 1 } },
      { update: { source: 'compatible', phase: 'waiting', serverVersion: '3.6.9', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 0, cliWaits: 0.5, terminalsSurvive: true, waitingSince: 1 } },
      { update: { source: 'compatible', phase: 'waiting', serverVersion: '3.6.9', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 0, modelRequests: -1, terminalsSurvive: true, waitingSince: 1 } },
      // outdated says why this app is too old, so it comes with appOutdated and only with it
      { update: { source: 'otherProtocol', phase: 'appOutdated', serverVersion: '3.9.0', targetVersion: '3.7.0', runningAgents: 0, runningTerminals: 0, terminalsSurvive: true, waitingSince: 1 } },
      { update: { source: 'otherProtocol', phase: 'offer', outdated: 'runs', serverVersion: '3.6.9', targetVersion: '3.7.0', runningAgents: 1, runningTerminals: 0, terminalsSurvive: true, waitingSince: 1 } },
    ]) expect(parseConnectRequest({ ...request, hosts: [{ ...card, ...bad }] })).toBeUndefined();
    const attempt = { attemptId: 'a', hostId: 'h1', transport: 'ssh', step: 'installing', visited: ['connecting'], notices: [] };
    for (const bad of [
      { progress: 1.5 }, { progress: Number.NaN }, { visited: ['flying'] }, { failure: { code: 'nope', params: {} } },
      { prompt: { promptId: 'p', kind: 'secret', secretKind: 'pin', text: 'x'.repeat(2001) } }, { prompt: { promptId: 'p', kind: 'secret', secretKind: 'mind', text: 'PIN:' } },
      { prompt: { promptId: 'p', kind: 'hostKey', host: 'h', keyType: 'ED25519' } }, { prompt: { kind: 'secret', secretKind: 'pin', text: 'PIN:' } },
    ]) expect(parseConnectRequest({ ...request, hostId: 'h1', attempt: { ...attempt, ...bad } })).toBeUndefined();
  });

  it('takes a host\'s latency only with its measurement count', () => {
    const latency = { latencyMs: 38, slow: false, history: [38], measurements: 1 };
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, latency }] })).toBeDefined();
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, latency: { ...latency, measurements: undefined } }] })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, latency: { ...latency, measurements: 0 } }] })).toBeUndefined();
  });

  it('takes the ids of the host\'s not-responding terminals this window shows, as terminal ids within the item bound', () => {
    const ids = ['term-1', 'term-22'];
    expect(parseConnectRequest({ ...request, hosts: [{ ...card, notRespondingTerminals: ids }] })).toEqual({ ...request, hosts: [{ ...card, notRespondingTerminals: ids }] });
    for (const bad of [[], ['term-1', 'term-1'], [''], ['term 1'], [7], 'term-1', Array.from({ length: MAX_OVERLAY_ITEMS + 1 }, (_, index) => `term-${index}`)]) {
      expect(parseConnectRequest({ ...request, hosts: [{ ...card, notRespondingTerminals: bad }] })).toBeUndefined();
    }
  });

  it('opens a host\'s card for a rename only with that host named', () => {
    expect(parseConnectRequest({ ...request, hostId: 'h1', card: 'rename' })).toEqual({ ...request, hostId: 'h1', card: 'rename' });
    expect(parseConnectRequest({ ...request, card: 'rename' })).toBeUndefined();
    expect(parseConnectRequest({ ...request, hostId: 'h1', card: 'kill' })).toBeUndefined();
  });

  it('answers only dismissed', () => {
    const parsed = parseConnectRequest(request)!;
    expect(parseOverlayAnswer({ kind: 'dismissed' }, parsed)).toEqual({ kind: 'dismissed' });
    expect(parseOverlayAnswer({ kind: 'connect', closed: true }, parsed)).toBeUndefined();
  });
});

describe('the commit card request', () => {
  const HASH = 'c'.repeat(40);
  const PARENT = 'd'.repeat(64);
  const details = {
    hash: HASH,
    parents: [PARENT],
    message: 'Fix login\n\nCloses #12.',
    messageTruncated: false,
    author: 'Ada',
    email: 'ada@example.com',
    authorDate: 1_700_000_000_000,
    stat: { files: 2, insertions: 3, deletions: 1 },
    files: [{ path: 'src/login.ts', status: 'M', insertions: 3, deletions: 1 }, { path: 'logo.png', oldPath: 'old/logo.png', status: 'R' }],
    filesTruncated: false,
  };
  const request: CommitFlyoutRequest = {
    repoId: 'repo-1',
    hash: HASH,
    anchor: { sidebar: { x: 0, y: 40, width: 300, height: 600 }, row: { x: 0, y: 200, width: 300, height: 26 }, dock: { x: 0, y: 400, width: 300, height: 240 }, top: 40, viewport: { width: 960, height: 640 } },
    view: {
      commit: { hash: HASH, parents: [PARENT], author: 'Ada', email: 'ada@example.com', authorDate: 1_700_000_000_000, subject: 'Fix login', refs: [{ id: 'refs/heads/main', name: 'main', kind: 'branch', current: true }, { id: 'HEAD', name: 'HEAD', kind: 'head', current: true }] },
      details: { state: 'ready', details: details as ScmCommitDetails },
      status: { status: 'ready', pipeline: { id: 77, number: 12, state: 'passed', serverName: 'GitLab', kind: 'gitlab' } },
      merged: { kind: 'mergeRequest', number: 4, serverName: 'GitLab' },
      forgeKind: 'gitlab',
    },
  };
  const withView = (view: Record<string, unknown>): unknown => ({ ...request, view: { ...request.view, ...view } });

  it('keeps a well-formed card, rebuilt with no field the shell added', () => {
    expect(parseCommitFlyoutRequest(request)).toEqual(request);
    expect(parseCommitFlyoutRequest({ ...request, extra: 1, view: { ...request.view, avatar: 'x' } })).toEqual(request);
    for (const state of ['loading', 'failed'] as const) expect(parseCommitFlyoutRequest(withView({ details: { state }, status: { status: 'loading' }, merged: null, forgeKind: undefined }))).toEqual({ ...request, view: { ...request.view, details: { state }, status: { status: 'loading' }, merged: null, forgeKind: undefined } });
  });

  it('shows control and bidi characters of every text but a path as escapes, cut to their bounds', () => {
    const parsed = parseCommitFlyoutRequest(withView({
      commit: { ...request.view.commit, subject: `Fix\u202Elogin${'x'.repeat(MAX_OVERLAY_TEXT_LENGTH)}`, author: 'A\u200Bda' },
      details: { state: 'ready', details: { ...details, message: 'Fix\u202E login\r\n\nBody', files: [{ path: 'odd\u202Ename.ts', status: 'A' }] } },
    }))!;
    expect(parsed.view.commit.subject.startsWith('Fix\\u{202E}login')).toBe(true);
    expect(parsed.view.commit.subject).toHaveLength(MAX_OVERLAY_TEXT_LENGTH);
    expect(parsed.view.commit.author).toBe('A\\u{200B}da');
    const ready = parsed.view.details as Extract<typeof parsed.view.details, { state: 'ready' }>;
    expect(ready.details.message).toBe('Fix\\u{202E} login\n\nBody');
    // an action names the file by the path git wrote
    expect(ready.details.files[0]!.path).toBe('odd\u202Ename.ts');
  });

  it('refuses a card whose commit is not the request\'s, or whose anchor lies outside its viewport', () => {
    expect(parseCommitFlyoutRequest({ ...request, hash: 'c'.repeat(39) })).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ commit: { ...request.view.commit, hash: PARENT } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ details: { state: 'ready', details: { ...details, hash: PARENT } } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest({ ...request, repoId: '' })).toBeUndefined();
    expect(parseCommitFlyoutRequest({ ...request, anchor: { ...request.anchor, row: { x: 0, y: 630, width: 300, height: 26 } } })).toBeUndefined();
    expect(parseCommitFlyoutRequest({ ...request, anchor: { ...request.anchor, row: { x: 0, y: 614.5, width: 300.5, height: 26 } } })).toBeDefined();
    expect(parseCommitFlyoutRequest({ ...request, anchor: { ...request.anchor, top: 641 } })).toBeUndefined();
    expect(parseCommitFlyoutRequest({ ...request, anchor: { ...request.anchor, viewport: { width: Number.POSITIVE_INFINITY, height: 640 } } })).toBeUndefined();
  });

  it('refuses a malformed ref, file, count, CI state or merge request, and more files than main lists', () => {
    expect(parseCommitFlyoutRequest(withView({ commit: { ...request.view.commit, refs: [{ id: 'refs/heads/../x', name: 'x', kind: 'branch', current: false }] } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ commit: { ...request.view.commit, refs: [{ id: 'refs/heads/x', name: 'x', kind: 'stash', current: false }] } }))).toBeUndefined();
    const withDetails = (patch: Record<string, unknown>): unknown => withView({ details: { state: 'ready', details: { ...details, ...patch } } });
    expect(parseCommitFlyoutRequest(withDetails({ files: [{ path: 'a.ts', status: 'X' }] }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withDetails({ files: [{ path: '', status: 'A' }] }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withDetails({ files: [{ path: 'a.ts', status: 'A', insertions: -1 }] }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withDetails({ files: [{ path: 'a.ts', status: 'A', deletions: 1.5 }] }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withDetails({ stat: { files: 1, insertions: 1 } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withDetails({ files: Array.from({ length: MAX_SCM_COMMIT_FILES + 1 }, (_, index) => ({ path: `f${index}`, status: 'A' })) }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ status: { status: 'ready', pipeline: { id: 1, number: 1, state: 'exploded', serverName: 'GitLab', kind: 'gitlab' } } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ status: { status: 'none' } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ merged: { kind: 'mergeRequest', number: 0, serverName: 'GitLab' } }))).toBeUndefined();
    expect(parseCommitFlyoutRequest(withView({ forgeKind: 'bitbucket' }))).toBeUndefined();
  });

  // history's %s and %aN reach the shell unbounded, and a commit under "All" can carry hundreds of branches
  it('cuts a text past its bound and keeps the first refs with a count of the rest, rather than refusing the card', () => {
    const long = 'y'.repeat(MAX_COMMIT_MESSAGE_CHARS + 10);
    const refs = Array.from({ length: MAX_COMMIT_FLYOUT_REFS + 3 }, (_, index) => ({ id: `refs/heads/b${index}`, name: `b${index}`, kind: 'branch', current: false }));
    const parsed = parseCommitFlyoutRequest(withView({
      commit: { ...request.view.commit, subject: long, author: long, email: long, refs: [{ id: `refs/heads/${'r'.repeat(2000)}`, name: 'r'.repeat(2000), kind: 'branch', current: false }, ...refs] },
      details: { state: 'ready', details: { ...details, author: long, message: long } },
    }))!;
    expect(parsed).toBeDefined();
    expect(parsed.view.commit.subject).toHaveLength(MAX_OVERLAY_TEXT_LENGTH);
    expect(parsed.view.commit.refs).toHaveLength(MAX_COMMIT_FLYOUT_REFS);
    expect(parsed.view.commit.refs[0]!.id).toBe('refs/heads/b0');
    expect(parsed.view.refsOmitted).toBe(4);
    const ready = parsed.view.details as Extract<typeof parsed.view.details, { state: 'ready' }>;
    expect(ready.details.message).toHaveLength(MAX_COMMIT_MESSAGE_CHARS);
    expect(ready.details.messageTruncated).toBe(true);
    expect(parseCommitFlyoutRequest(withView({ commit: { ...request.view.commit, refs: [{ id: 'refs/heads/main', name: 'n'.repeat(500), kind: 'branch', current: true }] } }))!.view.commit.refs[0]!.name).toHaveLength(MAX_OVERLAY_LABEL_LENGTH);
    expect(parseCommitFlyoutRequest(request)!.view.refsOmitted).toBeUndefined();
  });

  it('keeps only the files whose paths fit the card\'s bound, and says the list is cut', () => {
    const files = Array.from({ length: 5000 }, (_, index) => ({ path: `${'p'.repeat(1000)}/${index}`, status: 'A' }));
    const parsed = parseCommitFlyoutRequest(withView({ details: { state: 'ready', details: { ...details, files } } }))!;
    const ready = parsed.view.details as Extract<typeof parsed.view.details, { state: 'ready' }>;
    expect(ready.details.files.length).toBeGreaterThan(0);
    expect(ready.details.files.length).toBeLessThan(files.length);
    expect(ready.details.files.reduce((bytes, file) => bytes + Buffer.byteLength(file.path), 0)).toBeLessThanOrEqual(MAX_COMMIT_FLYOUT_PATH_BYTES);
    expect(ready.details.filesTruncated).toBe(true);
  });

  it('opens only through its own channel, and the page answers only Escape or ×', () => {
    expect(parseOverlayRequest({ kind: 'commitFlyout', ...request })).toBeUndefined();
    const open: OverlayRequest = { kind: 'commitFlyout', ...request };
    expect(parseOverlayAnswer({ kind: 'commitFlyout', reason: 'escape' }, open)).toEqual({ kind: 'commitFlyout', reason: 'escape' });
    expect(parseOverlayAnswer({ kind: 'commitFlyout', reason: 'close' }, open)).toEqual({ kind: 'commitFlyout', reason: 'close' });
    expect(parseOverlayAnswer({ kind: 'commitFlyout', reason: 'replaced' }, open)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'commitFlyout', reason: 'escape' }, MENU_REQUEST)).toBeUndefined();
  });
});

const MENU_REQUEST: OverlayRequest = { kind: 'menu', label: 'Actions', anchor: { x: 0, y: 0, width: 1, height: 1 }, items: [{ kind: 'item', id: 'open', label: 'Open' }] };

describe('the design export dialog', () => {
  const HOME = 'S1-home:0123456789ab';
  const list: DesignVersionList = {
    title: 'Shop',
    versions: [{ version: 3, finishedAt: 1, size: 10, decisions: 1, screens: 1, referencesSize: 0, references: 0, feedback: 0, pages: { screens: [HOME], sizes: [{ name: '', width: 1280 }], mainSize: 1280 } }],
    screens: [{ id: HOME, stem: 'S1-home', title: 'Home', states: ['empty'] }],
  };
  const request = designExportRequest(list, (text) => text.message, 'request-1', { available: true })!;
  type Handler = (...args: unknown[]) => unknown;

  function channels(open: Extract<OverlayRequest, { kind: 'designExport' }> | undefined): { readonly call: (channel: string, payload: unknown) => Promise<unknown>; readonly actions: { start: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> } } {
    const handlers = new Map<string, { isOpen: (raw: unknown) => boolean; handler: Handler }>();
    const actions = { start: vi.fn(async () => 'started' as const), cancel: vi.fn() };
    registerDesignExportChannels({ handleWhileOpen: (channel, isOpen, handler) => void handlers.set(channel, { isOpen, handler }), openRequestOf: () => open }, actions);
    return {
      actions,
      call: async (channel, payload) => {
        const entry = handlers.get(channel)!;
        return entry.isOpen(payload) ? { ok: true, value: await entry.handler(payload) } : { ok: false, reason: 'closed' };
      },
    };
  }

  it('starts exactly the export the open dialog may run, and cancels only that dialog\'s', async () => {
    const { call, actions } = channels(request);
    const start = { requestId: 'request-1', format: 'html', version: 3, screens: [HOME], includeStates: true };
    expect(await call(OVERLAY_CHANNELS.designExportStart, start)).toEqual({ ok: true, value: 'started' });
    expect(actions.start).toHaveBeenCalledWith(start);
    await expect(call(OVERLAY_CHANNELS.designExportStart, { ...start, format: 'pdf' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.designExportStart, { ...start, requestId: 7 })).rejects.toThrow('Malformed');
    expect(await call(OVERLAY_CHANNELS.designExportCancel, { requestId: 'request-1' })).toEqual({ ok: true, value: undefined });
    expect(actions.cancel).toHaveBeenCalledWith('request-1');
    await expect(call(OVERLAY_CHANNELS.designExportCancel, { requestId: 'request-1', path: '/tmp' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.designExportCancel, Object.create({ requestId: 'request-1' }))).rejects.toThrow('Malformed');
    expect(actions.start).toHaveBeenCalledTimes(1);
    expect(actions.cancel).toHaveBeenCalledTimes(1);
  });

  it('answers closed to a call naming a dialog another has replaced', async () => {
    const { call, actions } = channels(request);
    const start = { requestId: 'request-2', format: 'html', version: 3, screens: [HOME], includeStates: true };
    expect(await call(OVERLAY_CHANNELS.designExportStart, start)).toEqual({ ok: false, reason: 'closed' });
    expect(await call(OVERLAY_CHANNELS.designExportCancel, { requestId: 'request-2' })).toEqual({ ok: false, reason: 'closed' });
    expect(actions.start).not.toHaveBeenCalled();
    expect(actions.cancel).not.toHaveBeenCalled();
  });

  it('answers closed while no dialog is open, and holds only the newest state for the dialog', async () => {
    const { call, actions } = channels(undefined);
    expect(await call(OVERLAY_CHANNELS.designExportCancel, { requestId: 'request-1' })).toEqual({ ok: false, reason: 'closed' });
    expect(actions.cancel).not.toHaveBeenCalled();
    expect(OVERLAY_REQUEST_PUSHES.get(OVERLAY_CHANNELS.designExportState)).toEqual({ kinds: ['designExport'], latest: true });
  });

  it('answers only dismissed, which main reads as Cancel', () => {
    expect(parseOverlayAnswer({ kind: 'designExport', version: 3, includeReferences: false }, request)).toBeUndefined();
  });
});
