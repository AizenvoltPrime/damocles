import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatActivity, PendingPrompt } from '../../../core/pi-session/session-state';
import type { UsageThresholdCrossing } from '../../../core/pi-session/usage-thresholds';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import { OVERLAY_CHANNELS, type OverlayToast } from '../../preload/overlay-channels';
import { KIND_LIFE_MS, TOAST_OPEN_ACTION } from '../../preload/notifications';
import {
  handleCenterChannels,
  MAX_ENTRIES,
  NOTICE_LIFE_MS,
  NotificationCenter,
  runEntryAction,
  type ChatKey,
  type ChatRef,
  type EntryAction,
  type EntryActionDeps,
  type NotificationCenterDeps,
} from '../notification-center';
import { fakeHandleWhileOpen } from './fake-popup-channels';
import { englishText } from '../../../shared/localized-text';

const CHAT: ChatRef = { panelId: 'view-1', sessionId: 's1', project: { key: 'acme', name: 'acme' }, title: 'Fix login' };

// What the popup window's page was sent; it is the only place a toast shows.
let shown: OverlayToast[];
let dismissed: string[];
let popupReady: boolean;
let chimes: string[];
let ran: EntryAction[];
let dnd: boolean;
let popups: boolean;
let focused: boolean;
let selected: string | undefined;
let viewed: ChatKey | undefined;
let flashes: boolean[];
let changes: number;
let copied: string[];

function center(overrides: Partial<NotificationCenterDeps> = {}): NotificationCenter {
  return new NotificationCenter({
    render: englishText,
    doNotDisturb: () => dnd,
    setDoNotDisturb: async (on) => {
      dnd = on;
    },
    popupsEnabled: () => popups,
    windowFocused: () => focused,
    chatSelected: (corePanelId) => corePanelId === selected,
    viewedChat: () => viewed,
    flash: (on) => flashes.push(on),
    chatHeld: () => true,
    describeChat: async () => CHAT,
    copyText: (text) => copied.push(text),
    popups: () => (popupReady ? { show: (toast) => shown.push(toast), dismiss: (id) => dismissed.push(id) } : undefined),
    chime: (tone) => chimes.push(tone),
    usageWarningShown: () => false,
    recordUsageWarning: () => undefined,
    run: (action) => ran.push(action),
    changed: () => {
      changes++;
    },
    log: () => undefined,
    ...overrides,
  });
}

function prompt(id: string, kind: PendingPrompt['kind'], owner: PendingPrompt['owner'] = { kind: 'main' }, summary?: string): PendingPrompt {
  return { id, kind, owner, ...(summary ? { summary: { message: summary } } : {}) };
}

function activity(...prompts: PendingPrompt[]): ChatActivity {
  return {
    state: prompts.length > 0 ? 'requires_action' : 'running',
    pendingKinds: [...new Set(prompts.map((p) => p.kind))].sort(),
    pendingPrompts: prompts,
    background: false,
  };
}

// describeChat resolves on a microtask; entries for prompts and outcomes land after it.
const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  shown = [];
  dismissed = [];
  popupReady = true;
  chimes = [];
  ran = [];
  dnd = false;
  popups = true;
  focused = true;
  selected = undefined;
  viewed = undefined;
  flashes = [];
  changes = 0;
  copied = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('notification center: prompts', () => {
  it('raises one entry per new pending prompt id, a team prompt as team and an input prompt as a question', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('t1', 'approval', { kind: 'main' }, 'edit src/a.ts (+7 lines)')));
    notifications.activity('host-1', activity(prompt('t1', 'approval', { kind: 'main' }, 'edit src/a.ts (+7 lines)')));
    await settle();
    notifications.activity('host-1', activity(
      prompt('t1', 'approval', { kind: 'main' }, 'edit src/a.ts (+7 lines)'),
      prompt('t2', 'approval', { kind: 'team', teamId: 'team-9', agentId: 'agent-1', agentName: 'Mira' }),
      prompt('ui:3', 'input'),
    ));
    await settle();

    expect(notifications.state().entries.map((entry) => entry.body.kind)).toEqual(['question', 'team', 'approval']);
    expect(notifications.state().entries.at(-1)!.body).toEqual({ kind: 'approval', chat: { project: CHAT.project, title: 'Fix login' }, summary: 'edit src/a.ts (+7 lines)' });
    expect(shown.map((toast) => toast.body.kind)).toEqual(['approval', 'team', 'question']);
    expect(shown[0]).toMatchObject({ lifeMs: KIND_LIFE_MS.approval, remainingMs: KIND_LIFE_MS.approval });

    notifications.resolveToast(shown[1]!.id, TOAST_OPEN_ACTION);
    notifications.resolveToast(shown[2]!.id, TOAST_OPEN_ACTION);
    expect(ran).toEqual([{ kind: 'team', chat: CHAT, teamId: 'team-9' }, { kind: 'attention', chat: CHAT, attention: 'question' }]);
  });

  it('raises a design version prompt as a question whose action focuses the chat\'s question card', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('design-version:1', 'designVersion')));
    await settle();

    expect(notifications.state().entries.map((entry) => entry.body.kind)).toEqual(['question']);
    notifications.resolveToast(shown[0]!.id, TOAST_OPEN_ACTION);
    expect(ran).toEqual([{ kind: 'attention', chat: CHAT, attention: 'question' }]);
  });

  it('raises a design approval prompt as an approval whose action focuses the chat\'s approval card', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('designapproval-1', 'designApproval')));
    await settle();

    expect(notifications.state().entries.map((entry) => entry.body.kind)).toEqual(['approval']);
    notifications.resolveToast(shown[0]!.id, TOAST_OPEN_ACTION);
    expect(ran).toEqual([{ kind: 'attention', chat: CHAT, attention: 'approval' }]);
  });

  it("raises an artifact page's access ask as an approval whose action only selects its host chat, where the tab's bar asks", async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('artifactaccess-1', 'artifactAccess')));
    await settle();

    expect(notifications.state().entries.map((entry) => entry.body.kind)).toEqual(['approval']);
    notifications.resolveToast(shown[0]!.id, TOAST_OPEN_ACTION);
    expect(ran).toEqual([{ kind: 'chat', chat: CHAT }]);
  });

  it('gives a remote host\'s entries and showing toasts its new name and color once it was renamed or recolored', async () => {
    const remote: ChatRef = { ...CHAT, host: 'prod-1' };
    const notifications = center({ describeChat: async () => remote });
    notifications.activity('host-1', activity(prompt('t1', 'approval')));
    await settle();
    void notifications.notice('info', 'prod-1\'s Damocles server restarted', [], { name: 'prod-1' });
    void notifications.notice('info', 'another host', [], { name: 'dev-1', color: 'success' });
    notifications.relabelHost('prod-1', { name: 'PROD', color: 'danger' });
    const bodies = notifications.state().entries.map((entry) => entry.body);
    expect(bodies).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'approval', chat: expect.objectContaining({ host: 'PROD', hostColor: 'danger' }) }),
      expect.objectContaining({ kind: 'notice', message: 'prod-1\'s Damocles server restarted', host: 'PROD', hostColor: 'danger' }),
      expect.objectContaining({ kind: 'notice', message: 'another host', host: 'dev-1', hostColor: 'success' }),
    ]));
    // the showing toasts are sent again with the host as it is now
    expect(shown.filter((toast) => JSON.stringify(toast).includes('"hostColor":"danger"')).length).toBeGreaterThanOrEqual(2);
    // a recolor back to no color drops the field
    notifications.relabelHost('PROD', { name: 'PROD' });
    expect(notifications.state().entries.some((entry) => JSON.stringify(entry.body).includes('hostColor":"danger'))).toBe(false);
  });

  it('withdraws a resolved prompt\'s popup and keeps its entry', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('p1', 'plan')));
    await settle();
    expect(shown).toHaveLength(1);
    notifications.activity('host-1', activity());
    expect(dismissed).toEqual([shown[0]!.id]);
    expect(notifications.state().entries).toHaveLength(1);
    // It never notifies again for the same prompt.
    notifications.activity('host-1', activity(prompt('p1', 'plan')));
    await settle();
    expect(notifications.state().entries).toHaveLength(1);
  });

  it('logs a prompt answered before main described its chat without a toast', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('p1', 'question', { kind: 'main' }, 'Retry?')));
    notifications.activity('host-1', activity());
    await settle();
    expect(notifications.state().entries).toHaveLength(1);
    expect(shown).toEqual([]);
  });

  // a remote host reports every chat's activity when main attaches, before main rejoins the chats it shows
  it('raises a prompt of a chat main does not hold once it holds the chat', async () => {
    let held = false;
    const notifications = center({ chatHeld: () => held });
    notifications.activity('host-1', activity(prompt('p1', 'question')));
    await settle();
    expect(notifications.state().entries).toEqual([]);

    held = true;
    notifications.activity('host-1', activity(prompt('p1', 'question')));
    await settle();
    expect(notifications.state().entries).toHaveLength(1);
    expect(shown).toHaveLength(1);
  });

  it('withdraws a closed chat\'s prompt popups and their flash, keeps their entries and forgets the chat\'s prompt ids', async () => {
    focused = false;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    notifications.activity('host-2', activity(prompt('b', 'question')));
    await settle();
    expect(flashes).toEqual([true, true]);

    notifications.panelClosed('host-1');
    expect(dismissed).toEqual([shown[0]!.id]);
    // The other chat's prompt still waits, so the button keeps flashing.
    expect(flashes).toEqual([true, true]);
    notifications.panelClosed('host-2');
    expect(dismissed).toEqual([shown[0]!.id, shown[1]!.id]);
    expect(flashes).toEqual([true, true, false]);
    expect(notifications.state().entries).toHaveLength(2);

    // Nothing of a closed core panel is kept; its id is never reused, so a report under it would be a new prompt.
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    expect(notifications.state().entries).toHaveLength(3);
  });
});

describe('notification center: settled turns and usage', () => {
  it('raises done only for a chat that is not selected or a window that is not focused', async () => {
    const notifications = center();
    selected = 'host-1';
    notifications.turnSettled('host-1', { kind: 'completed', durationMs: 1000 });
    await settle();
    expect(notifications.state().entries).toEqual([]);

    focused = false;
    notifications.turnSettled('host-1', { kind: 'completed' });
    await settle();
    focused = true;
    notifications.turnSettled('host-2', { kind: 'completed', durationMs: 252_000 });
    await settle();
    expect(notifications.state().entries.map((entry) => entry.body)).toEqual([
      { kind: 'done', chat: { project: CHAT.project, title: 'Fix login' }, durationMs: 252_000 },
      { kind: 'done', chat: { project: CHAT.project, title: 'Fix login' } },
    ]);
    expect(shown[0]).toMatchObject({ lifeMs: KIND_LIFE_MS.done });
  });

  it('maps an error and a rate limit to error, a budget stop to limit, and ignores a cancel', async () => {
    const notifications = center();
    selected = 'host-1';
    notifications.turnSettled('host-1', { kind: 'error', message: { message: 'Overloaded' } });
    notifications.turnSettled('host-1', { kind: 'rateLimit', resetsAt: 1_700_000_000_000 });
    notifications.turnSettled('host-1', { kind: 'budget' });
    notifications.turnSettled('host-1', { kind: 'cancelled' });
    await settle();
    expect(notifications.state().entries.map((entry) => entry.body).reverse()).toEqual([
      { kind: 'error', chat: { project: CHAT.project, title: 'Fix login' }, reason: 'error', message: 'Overloaded' },
      { kind: 'error', chat: { project: CHAT.project, title: 'Fix login' }, reason: 'rateLimit', resetsAt: 1_700_000_000_000 },
      { kind: 'limit', chat: { project: CHAT.project, title: 'Fix login' }, reason: 'budget' },
    ]);
    expect(shown.map((toast) => toast.lifeMs)).toEqual([KIND_LIFE_MS.error, KIND_LIFE_MS.error, KIND_LIFE_MS.limit]);
    notifications.resolveToast(shown[2]!.id, TOAST_OPEN_ACTION);
    expect(ran).toEqual([{ kind: 'usage', chat: CHAT }]);
  });

  it('names the full window a rate limit waits on and its reset, and no window when core found none (D55)', async () => {
    const notifications = center();
    notifications.turnSettled('host-1', { kind: 'rateLimit', windowId: 'seven_day', windowLabel: { message: '  Weekly  ' }, resetsAt: 1_700_000_000_000 });
    notifications.turnSettled('host-1', { kind: 'rateLimit', windowId: 'five_hour', windowLabel: { message: ' ' } });
    await settle();
    expect(notifications.state().entries.map((entry) => entry.body).reverse()).toEqual([
      { kind: 'error', chat: { project: CHAT.project, title: 'Fix login' }, reason: 'rateLimit', windowLabel: 'Weekly', resetsAt: 1_700_000_000_000 },
      { kind: 'error', chat: { project: CHAT.project, title: 'Fix login' }, reason: 'rateLimit' },
    ]);
  });

  it('skips a usage warning shown before and records each one it accepts, even while its popup is silenced (D54)', () => {
    const recorded: UsageThresholdCrossing[] = [];
    const notifications = center({
      usageWarningShown: (crossing) => crossing.windowId === 'five_hour',
      recordUsageWarning: (crossing) => recorded.push(crossing),
    });
    const fiveHour: UsageThresholdCrossing = { provider: 'anthropic', windowId: 'five_hour', windowLabel: { message: 'Session (5hr)' }, threshold: 80, utilization: 82, resetsAt: 1_700_000_000_000 };
    const weekly: UsageThresholdCrossing = { provider: 'anthropic', windowId: 'seven_day', windowLabel: { message: 'Weekly' }, threshold: 95, utilization: 96, resetsAt: 1_700_500_000_000 };
    notifications.usageThreshold(fiveHour);
    expect(notifications.state().entries).toEqual([]);
    expect(shown).toEqual([]);
    expect(recorded).toEqual([]);

    dnd = true;
    notifications.usageThreshold(weekly);
    expect(notifications.state().entries.map((entry) => entry.body)).toEqual([expect.objectContaining({ kind: 'limit', windowLabel: 'Weekly' })]);
    expect(shown).toEqual([]);
    expect(recorded).toEqual([weekly]);
  });

  it('raises a usage crossing as limit for the selected chat\'s usage', () => {
    const notifications = center();
    notifications.usageThreshold({ provider: 'anthropic', windowId: 'five_hour', windowLabel: { message: '5-hour window' }, threshold: 80, utilization: 85.4, resetsAt: 1_700_000_000_000, planName: 'Max 20x' });
    expect(notifications.state().entries[0]!.body).toEqual({ kind: 'limit', reason: 'usage', windowLabel: '5-hour window', threshold: 80, utilization: 85, resetsAt: 1_700_000_000_000, planName: 'Max 20x' });
    notifications.open(notifications.state().entries[0]!.id);
    expect(ran).toEqual([{ kind: 'usage' }]);
  });
});

describe('notification center: lives, overflow and the log', () => {
  it('times each kind out after its life, keeping the entry', () => {
    const notifications = center();
    notifications.usageThreshold({ provider: 'anthropic', windowId: 'seven_day', windowLabel: { message: 'Weekly' }, threshold: 95, utilization: 96 });
    vi.advanceTimersByTime(KIND_LIFE_MS.limit - 1);
    expect(dismissed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(dismissed).toEqual([shown[0]!.id]);
    expect(notifications.state().entries).toHaveLength(1);
  });

  it('pauses a held toast\'s life and resumes it with what was left', () => {
    const notifications = center();
    notifications.usageThreshold({ provider: 'anthropic', windowId: 'seven_day', windowLabel: { message: 'Weekly' }, threshold: 80, utilization: 81 });
    const id = shown[0]!.id;
    vi.advanceTimersByTime(4000);
    notifications.holdToast(id, true);
    vi.advanceTimersByTime(60_000);
    expect(dismissed).toEqual([]);
    notifications.holdToast(id, false);
    vi.advanceTimersByTime(KIND_LIFE_MS.limit - 4000 - 1);
    expect(dismissed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(dismissed).toEqual([id]);
  });

  it('restarts a held toast\'s life when its popup page reloads, since the new page holds nothing', () => {
    const notifications = center();
    notifications.usageThreshold({ provider: 'anthropic', windowId: 'seven_day', windowLabel: { message: 'Weekly' }, threshold: 80, utilization: 81 });
    const id = shown[0]!.id;
    vi.advanceTimersByTime(4000);
    notifications.holdToast(id, true);
    vi.advanceTimersByTime(60_000);
    // The page crashed or reloaded under the pointer and replays what still shows.
    expect(notifications.pendingToasts()).toEqual([expect.objectContaining({ id, remainingMs: KIND_LIFE_MS.limit - 4000 })]);
    vi.advanceTimersByTime(KIND_LIFE_MS.limit - 4000 - 1);
    expect(dismissed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(dismissed).toEqual([id]);
  });

  it(`keeps the newest ${MAX_ENTRIES} entries of the run`, () => {
    const notifications = center();
    for (let index = 0; index <= MAX_ENTRIES; index++) notifications.usageThreshold({ provider: 'openai', windowId: `w${index}`, windowLabel: { message: `w${index}` }, threshold: 80, utilization: 80 });
    const entries = notifications.state().entries;
    expect(entries).toHaveLength(MAX_ENTRIES);
    expect(entries[0]!.body).toMatchObject({ windowLabel: `w${MAX_ENTRIES}` });
    expect(entries.at(-1)!.body).toMatchObject({ windowLabel: 'w1' });
  });

  it('counts unseen entries for the bell until the center opens, and marks a chosen entry read', () => {
    const notifications = center();
    notifications.usageThreshold({ provider: 'openai', windowId: 'codex_secondary', windowLabel: { message: 'Weekly' }, threshold: 80, utilization: 80 });
    notifications.usageThreshold({ provider: 'openai', windowId: 'codex_secondary', windowLabel: { message: 'Weekly' }, threshold: 95, utilization: 95 });
    expect(notifications.bell()).toMatchObject({ unseen: 2 });
    notifications.markSeen();
    expect(notifications.bell()).toMatchObject({ unseen: 0 });
    expect(notifications.state().entries.map((entry) => entry.read)).toEqual([false, false]);
    notifications.open(notifications.state().entries[1]!.id);
    expect(notifications.state().entries.map((entry) => entry.read)).toEqual([false, true]);
    // Opening from the center withdraws the entry's toast.
    expect(dismissed).toEqual([shown[0]!.id]);
    notifications.clear();
    expect(notifications.state().entries).toEqual([]);
    expect(changes).toBeGreaterThan(0);
  });

  it('rings the bell only for an entry that asks for the user while pop-ups are on', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    notifications.turnSettled('host-1', { kind: 'error' });
    await settle();
    expect(notifications.bell().attention).toBe(1);
    dnd = true;
    notifications.activity('host-1', activity(prompt('b', 'question')));
    await settle();
    expect(notifications.bell().attention).toBe(1);
  });
});

describe('notification center: Do not disturb and the popup policy', () => {
  it('silences the seven kinds\' popups under Do not disturb, and still collects entries', async () => {
    dnd = true;
    focused = false;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    notifications.turnSettled('host-2', { kind: 'completed' });
    await settle();
    expect(notifications.state().entries).toHaveLength(2);
    expect(shown).toEqual([]);
    // A core notice still pops up, without a sound; it is the answer to something the user did.
    void notifications.notice('info', 'Saved', []);
    expect(shown.map((toast) => toast.body.kind)).toEqual(['notice']);
    expect(chimes).toEqual([]);
  });

  it('treats Notify me off like Do not disturb for the seven kinds', async () => {
    popups = false;
    focused = false;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    expect(shown).toEqual([]);
    expect(notifications.state()).toMatchObject({ popupsOff: true });
  });

  it('drops the kinds\' toasts and the flash, not a notice\'s, when Notify me turns off, as Do not disturb does', async () => {
    focused = false;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    void notifications.notice('warning', 'Reload?', ['Reload']);
    popups = false;
    notifications.popupPolicyChanged();
    expect(dismissed).toEqual([shown[0]!.id]);
    expect(flashes).toEqual([true, false]);
    expect(notifications.pendingToasts().map((toast) => toast.body.kind)).toEqual(['notice']);
    expect(notifications.bell()).toMatchObject({ popupsOff: true });
  });

  it('drops the kinds\' toasts, not a notice\'s, when Do not disturb turns on', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    void notifications.notice('warning', 'Reload?', ['Reload']);
    await notifications.setDoNotDisturb(true);
    expect(dnd).toBe(true);
    expect(dismissed).toEqual([shown[0]!.id]);
    expect(notifications.pendingToasts().map((toast) => toast.body.kind)).toEqual(['notice']);
  });

  it('shows every toast in the popup window while the main window is focused; its action runs the entry and reads it', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval', { kind: 'main' }, 'run `npm test`')));
    notifications.turnSettled('host-2', { kind: 'error', message: { message: 'Overloaded' } });
    void notifications.notice('info', 'Saved', []);
    await settle();
    expect(shown.map((toast) => toast.body.kind)).toEqual(['notice', 'approval', 'error']);
    const approval = shown.find((toast) => toast.body.kind === 'approval')!;
    expect(approval).toMatchObject({ lifeMs: KIND_LIFE_MS.approval, body: { kind: 'approval', summary: 'run `npm test`' } });
    notifications.resolveToast(approval.id, TOAST_OPEN_ACTION);
    expect(ran).toEqual([{ kind: 'attention', chat: CHAT, attention: 'approval' }]);
    // The popup page dropped the card it answered; main sends it nothing more.
    expect(dismissed).toEqual([]);
    expect(notifications.state().entries.find((entry) => entry.id === approval.id)).toMatchObject({ read: true });
  });

  it('plays every popup\'s sound, focused or not, in the tone of what it says, and none under Do not disturb', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    expect(chimes).toEqual(['attention']);
    focused = false;
    notifications.activity('host-1', activity(prompt('a', 'approval'), prompt('b', 'question')));
    notifications.turnSettled('host-2', { kind: 'completed' });
    notifications.turnSettled('host-2', { kind: 'budget' });
    void notifications.notice('info', 'Saved', []);
    void notifications.notice('error', 'Failed', []);
    await settle();
    expect(chimes).toEqual(['attention', 'done', 'warning', 'attention', 'done', 'warning']);
    dnd = true;
    notifications.turnSettled('host-2', { kind: 'completed' });
    void notifications.notice('error', 'Failed again', []);
    await settle();
    expect(chimes).toHaveLength(6);
  });

  it('leaves a showing popup in place when the main window gains focus, until its life ends', async () => {
    focused = false;
    const notifications = center();
    notifications.turnSettled('host-2', { kind: 'completed' });
    await settle();
    expect(shown.map((toast) => toast.body.kind)).toEqual(['done']);
    focused = true;
    notifications.windowFocused();
    notifications.chatViewed({ panelId: 'view-1', sessionId: 's1' });
    expect(dismissed).toEqual([]);
    expect(notifications.pendingToasts().map((toast) => toast.id)).toEqual([shown[0]!.id]);
    vi.advanceTimersByTime(KIND_LIFE_MS.done);
    expect(dismissed).toEqual([shown[0]!.id]);
  });

  it('keeps a toast raised while no main window exists waiting, and sends it to the popup window once the window opens', async () => {
    popupReady = false;
    const notifications = center();
    const answer = notifications.notice('info', 'Damocles 9.9.9 is ready.', ['Restart Now']);
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    notifications.windowOpened();
    vi.advanceTimersByTime(NOTICE_LIFE_MS.withActions * 2);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(shown).toEqual([]);
    popupReady = true;
    notifications.windowOpened();
    expect(shown).toEqual([expect.objectContaining({ body: expect.objectContaining({ kind: 'notice' }), remainingMs: NOTICE_LIFE_MS.withActions })]);
    notifications.resolveToast(shown[0]!.id, 0);
    await expect(answer).resolves.toBe(0);
  });

  it('replays the toasts still showing to a popup page that loads, and starts their lives then', async () => {
    popupReady = false;
    const notifications = center();
    notifications.turnSettled('host-2', { kind: 'completed' });
    notifications.activity('host-1', activity(prompt('a', 'question')));
    await settle();
    expect(shown).toEqual([]);
    vi.advanceTimersByTime(KIND_LIFE_MS.question * 2);
    popupReady = true;
    expect(notifications.pendingToasts().map((toast) => [toast.body.kind, toast.remainingMs])).toEqual([['done', KIND_LIFE_MS.done], ['question', KIND_LIFE_MS.question]]);
  });
});

describe('notification center: read rules, flash (D52)', () => {
  it('reads the entries of a chat once it is viewed, and leaves other chats\' and usage entries', async () => {
    focused = false;
    const other: ChatRef = { ...CHAT, panelId: 'view-2', sessionId: 's2', title: 'Other' };
    const notifications = center({ describeChat: async (id) => (id === 'host-2' ? other : CHAT) });
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    notifications.turnSettled('host-2', { kind: 'completed' });
    notifications.usageThreshold({ provider: 'openai', windowId: 'codex_secondary', windowLabel: { message: 'Weekly' }, threshold: 80, utilization: 80 });
    await settle();
    expect(notifications.bell().unseen).toBe(3);

    // A reloaded chat has a new panel id and keeps its session id.
    notifications.chatViewed({ panelId: 'view-9', sessionId: 's1' });
    expect(notifications.bell().unseen).toBe(2);
    const approval = notifications.state().entries.find((entry) => entry.body.kind === 'approval')!;
    expect(approval.read).toBe(true);
  });

  it('raises an entry about the chat the user is looking at as read, and one about another chat or while unfocused as unread', async () => {
    const notifications = center();
    viewed = { panelId: 'view-1' };
    notifications.activity('host-1', activity(prompt('a', 'question')));
    await settle();
    expect(notifications.state().entries[0]!.read).toBe(true);
    expect(notifications.bell().unseen).toBe(0);
    viewed = { panelId: 'view-2', sessionId: 's2' };
    notifications.activity('host-1', activity(prompt('a', 'question'), prompt('b', 'question')));
    await settle();
    viewed = undefined;
    notifications.activity('host-1', activity(prompt('a', 'question'), prompt('b', 'question'), prompt('c', 'question')));
    await settle();
    expect(notifications.state().entries.map((entry) => entry.read)).toEqual([false, false, true]);
    expect(notifications.bell().unseen).toBe(2);
  });

  it('flashes only for an entry that waits on the user while the window is unfocused, and stops on focus', async () => {
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    expect(flashes).toEqual([]);
    focused = false;
    notifications.turnSettled('host-2', { kind: 'completed' });
    notifications.turnSettled('host-2', { kind: 'error' });
    notifications.usageThreshold({ provider: 'openai', windowId: 'codex_secondary', windowLabel: { message: 'Weekly' }, threshold: 80, utilization: 80 });
    void notifications.notice('error', 'Failed', []);
    await settle();
    expect(flashes).toEqual([]);
    notifications.activity('host-1', activity(prompt('a', 'approval'), prompt('p', 'plan'), prompt('q', 'input'), prompt('t', 'approval', { kind: 'team', teamId: 'x', agentId: 'agent-1' })));
    await settle();
    expect(flashes).toEqual([true, true, true]);
    notifications.windowFocused();
    expect(flashes.at(-1)).toBe(false);
  });

  it('has nothing to stop when the window gains focus while nothing flashes', () => {
    const notifications = center();
    notifications.windowFocused();
    expect(flashes).toEqual([]);
  });

  it('stops the flash once every prompt that flashed is answered', async () => {
    focused = false;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval'), prompt('b', 'question')));
    await settle();
    notifications.activity('host-1', activity(prompt('b', 'question')));
    expect(flashes).toEqual([true, true]);
    notifications.activity('host-1', activity());
    expect(flashes).toEqual([true, true, false]);
  });

  it('neither pops up nor flashes under Do not disturb or Notify me off, and still counts', async () => {
    focused = false;
    dnd = true;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    dnd = false;
    popups = false;
    notifications.activity('host-1', activity(prompt('a', 'approval'), prompt('b', 'question')));
    await settle();
    expect(shown).toEqual([]);
    expect(flashes).toEqual([]);
    expect(notifications.bell().unseen).toBe(2);
  });

  it('stops a flash when Do not disturb turns on', async () => {
    focused = false;
    const notifications = center();
    notifications.activity('host-1', activity(prompt('a', 'approval')));
    await settle();
    await notifications.setDoNotDisturb(true);
    expect(flashes).toEqual([true, false]);
  });
});

describe('notification center: core notices', () => {
  it('resolves a notice with the chosen action\'s index, undefined on dismissal, and ignores an action it never offered', async () => {
    const notifications = center();
    const answer = notifications.notice('error', 'Failed', ['Retry']);
    notifications.resolveToast(shown[0]!.id, 1);
    notifications.resolveToast(shown[0]!.id, -1);
    notifications.resolveToast(shown[0]!.id, 0.5);
    notifications.resolveToast(shown[0]!.id, TOAST_OPEN_ACTION);
    expect(notifications.pendingToasts()).toHaveLength(1);
    notifications.resolveToast(shown[0]!.id, 0);
    await expect(answer).resolves.toBe(0);
    const dismissedAnswer = notifications.notice('info', 'Saved', []);
    notifications.resolveToast(shown[1]!.id, undefined);
    await expect(dismissedAnswer).resolves.toBeUndefined();
    expect(notifications.state().entries.map((entry) => entry.body.kind)).toEqual(['notice', 'notice']);
  });

  it('tells apart two actions that read alike, since the answer names the action by its index', async () => {
    const notifications = center();
    const answer = notifications.notice('warning', 'Open which chat?', ['Fix tests', 'Fix tests']);
    notifications.resolveToast(shown[0]!.id, 1);
    await expect(answer).resolves.toBe(1);
  });

  it('times a notice out in main, longer when it asks for a choice', async () => {
    const notifications = center();
    const plain = notifications.notice('info', 'Saved', []);
    const asking = notifications.notice('info', 'Open?', ['Open']);
    vi.advanceTimersByTime(NOTICE_LIFE_MS.info);
    await expect(plain).resolves.toBeUndefined();
    expect(dismissed).toEqual([shown[0]!.id]);
    vi.advanceTimersByTime(NOTICE_LIFE_MS.withActions - NOTICE_LIFE_MS.info);
    await expect(asking).resolves.toBeUndefined();
  });

  it('holds a toast raised before the popup page can show it, and starts its life once it does', async () => {
    popupReady = false;
    const notifications = center();
    const answer = notifications.notice('warning', 'Could not decrypt 1 saved secret', []);
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    vi.advanceTimersByTime(NOTICE_LIFE_MS.warning * 2);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(notifications.pendingToasts()).toEqual([expect.objectContaining({ remainingMs: NOTICE_LIFE_MS.warning })]);
    vi.advanceTimersByTime(NOTICE_LIFE_MS.warning);
    await expect(answer).resolves.toBeUndefined();
  });
});

describe('notification center: sticky notices', () => {
  const outcome = async (answer: Promise<number | undefined>): Promise<number | undefined | 'pending'> => {
    let settled: number | undefined | 'pending' = 'pending';
    void answer.then((value) => {
      settled = value;
    });
    await settle();
    return settled;
  };

  it('never times out, keeps its Restart in its row once its toast is dismissed, and answers from the row', async () => {
    const notifications = center();
    const notice = notifications.stickyNotice('error', 'The engine stopped.', ['Restart']);
    expect(shown).toEqual([expect.objectContaining({ sticky: true, body: { kind: 'notice', severity: 'error', message: 'The engine stopped.', actions: ['Restart'] } })]);
    const id = shown[0]!.id;
    vi.advanceTimersByTime(NOTICE_LIFE_MS.withActions * 10);
    expect(dismissed).toEqual([]);
    expect(notifications.pendingToasts()).toEqual([expect.objectContaining({ id, sticky: true })]);

    notifications.resolveToast(id, undefined);
    expect(notifications.pendingToasts()).toEqual([]);
    expect(await outcome(notice.answer)).toBe('pending');
    expect(notifications.state().entries).toEqual([expect.objectContaining({ id, awaitingAnswer: true })]);

    notifications.answer(id, 1);
    expect(await outcome(notice.answer)).toBe('pending');
    notifications.answer(id, 0);
    await expect(notice.answer).resolves.toBe(0);
    expect(notifications.state().entries).toEqual([expect.objectContaining({ id, read: true })]);
    expect(notifications.state().entries[0]).not.toHaveProperty('awaitingAnswer');
  });

  it('answers from its toast, which also stops its row offering the action', async () => {
    const notifications = center();
    const notice = notifications.stickyNotice('error', 'The engine stopped.', ['Restart']);
    notifications.resolveToast(shown[0]!.id, 0);
    await expect(notice.answer).resolves.toBe(0);
    expect(notifications.state().entries[0]).not.toHaveProperty('awaitingAnswer');
    notifications.answer(shown[0]!.id, 0);
  });

  it('withdraws: its toast goes, its entry stays without its actions, and its answer is undefined', async () => {
    const notifications = center();
    const notice = notifications.stickyNotice('error', 'The engine stopped.', ['Restart']);
    const id = shown[0]!.id;
    notice.withdraw();
    await expect(notice.answer).resolves.toBeUndefined();
    expect(dismissed).toEqual([id]);
    expect(notifications.state().entries).toEqual([expect.objectContaining({ id })]);
    expect(notifications.state().entries[0]).not.toHaveProperty('awaitingAnswer');
  });

  it('pops up under Do not disturb, and keeps its row through Clear all while it waits', async () => {
    dnd = true;
    const notifications = center();
    notifications.notice('info', 'Saved', []);
    const notice = notifications.stickyNotice('error', 'The engine stopped.', ['Restart']);
    expect(shown).toHaveLength(2);
    notifications.clear();
    expect(notifications.state().entries).toEqual([expect.objectContaining({ id: shown[1]!.id, awaitingAnswer: true })]);
    notice.withdraw();
    notifications.clear();
    expect(notifications.state().entries).toEqual([]);
  });

  it('answers undefined when the center is disposed', async () => {
    const notifications = center();
    const notice = notifications.stickyNotice('error', 'The engine stopped.', ['Restart']);
    notifications.dispose();
    await expect(notice.answer).resolves.toBeUndefined();
  });
});

describe('notification center: host update notices', () => {
  const HOST = { name: 'prod-1', color: 'danger' as const };
  const REMINDER = { kind: 'hostUpdate', severity: 'info', title: 'prod-1 still runs Damocles 3.7.0', message: 'Damocles 3.9.0 waits for 2 agents to finish.', actions: ['Switch now', 'Show host'], host: 'prod-1', hostColor: 'danger' };

  it('a reminder pops up with its actions, lives as a notice that asks does, and answers with the chosen action\'s index', async () => {
    const notifications = center();
    const answer = notifications.hostUpdate(HOST, 'info', REMINDER.title, REMINDER.message, REMINDER.actions);
    expect(shown).toEqual([expect.objectContaining({ lifeMs: NOTICE_LIFE_MS.withActions, body: REMINDER })]);
    expect(chimes).toEqual(['done']);
    notifications.resolveToast(shown[0]!.id, TOAST_OPEN_ACTION);
    notifications.resolveToast(shown[0]!.id, 2);
    notifications.resolveToast(shown[0]!.id, 1);
    await expect(answer).resolves.toBe(1);
  });

  it('a reminder follows Do not disturb and Notify me: no popup, chime or flash, its entry kept, its answer undefined', async () => {
    focused = false;
    for (const silence of [() => { dnd = true; }, () => { dnd = false; popups = false; }]) {
      silence();
      const notifications = center();
      await expect(notifications.hostUpdate(HOST, 'warning', REMINDER.title, REMINDER.message, REMINDER.actions)).resolves.toBeUndefined();
      expect(shown).toEqual([]);
      expect(notifications.state().entries).toEqual([expect.objectContaining({ read: false, body: { ...REMINDER, severity: 'warning' } })]);
    }
    expect(chimes).toEqual([]);
    expect(flashes).toEqual([]);
  });

  it('a reminder showing when Do not disturb turns on goes, and never flashes the taskbar button', async () => {
    focused = false;
    const notifications = center();
    const answer = notifications.hostUpdate(HOST, 'info', REMINDER.title, REMINDER.message, REMINDER.actions);
    expect(flashes).toEqual([]);
    await notifications.setDoNotDisturb(true);
    expect(dismissed).toEqual([shown[0]!.id]);
    await expect(answer).resolves.toBeUndefined();
  });

  it('a renamed host relabels its reminder', () => {
    const notifications = center();
    void notifications.hostUpdate(HOST, 'info', REMINDER.title, REMINDER.message, []);
    notifications.relabelHost('prod-1', { name: 'prod-eu' });
    expect(notifications.state().entries[0]!.body).toEqual({ ...REMINDER, actions: [], host: 'prod-eu', hostColor: undefined });
  });

  it('the sticky countdown names its host and its deadline, breaks through Do not disturb and flashes until the window is focused', async () => {
    dnd = true;
    focused = false;
    const notifications = center();
    const sticky = notifications.stickyNotice('error', 'Damocles 3.9.0 is required.', ['Switch now'], HOST, { title: 'prod-1 switches in', countdownTo: 900_000, timeSensitive: true });
    expect(shown).toEqual([expect.objectContaining({ sticky: true, body: { kind: 'notice', severity: 'error', title: 'prod-1 switches in', message: 'Damocles 3.9.0 is required.', actions: ['Switch now'], host: 'prod-1', hostColor: 'danger', countdownTo: 900_000 } })]);
    expect(flashes).toEqual([true]);
    // Do not disturb changing leaves a time-sensitive flash alone
    notifications.popupPolicyChanged();
    expect(flashes).toEqual([true]);
    expect(dismissed).toEqual([]);
    notifications.windowFocused();
    expect(flashes).toEqual([true, false]);
    sticky.withdraw();
    await expect(sticky.answer).resolves.toBeUndefined();
    expect(dismissed).toEqual([shown[0]!.id]);
  });

  it('a withdrawn time-sensitive notice stops its flash, and one raised with the window focused never flashes', async () => {
    focused = false;
    const notifications = center();
    const sticky = notifications.stickyNotice('error', 'Damocles 3.9.0 is required.', ['Switch now'], HOST, { timeSensitive: true });
    sticky.withdraw();
    expect(flashes).toEqual([true, false]);
    focused = true;
    notifications.stickyNotice('error', 'Damocles 3.9.0 is required.', [], HOST, { timeSensitive: true });
    expect(flashes).toEqual([true, false]);
  });

  it('a time-sensitive notice, the forced after-switch one, pops up and flashes under Do not disturb; a plain notice never flashes', async () => {
    dnd = true;
    focused = false;
    const notifications = center();
    void notifications.notice('info', 'Saved', []);
    expect(flashes).toEqual([]);
    void notifications.notice('warning', 'The required update ran at 16:30. 2 agents stopped; their chats are kept.', [], HOST, 'prod-1 now runs Damocles 3.9.0', { timeSensitive: true });
    expect(shown).toHaveLength(2);
    expect(shown[1]!.body).toMatchObject({ kind: 'notice', severity: 'warning', title: 'prod-1 now runs Damocles 3.9.0', host: 'prod-1' });
    expect(flashes).toEqual([true]);
    // its life ending leaves the taskbar button flashing until the window is focused
    vi.advanceTimersByTime(NOTICE_LIFE_MS.warning);
    expect(dismissed).toContain(shown[1]!.id);
    expect(flashes).toEqual([true]);
    notifications.windowFocused();
    expect(flashes).toEqual([true, false]);
  });
});

describe('notification center channels', () => {
  it('read the entries, clear them and set Do not disturb only while the center is open, and answer closed as a value otherwise', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let open = false;
    const notifications = center();
    handleCenterChannels({
      handleWhileOpen: fakeHandleWhileOpen(handlers),
      isOpen: (kind) => open && kind === 'notifications',
    }, notifications);
    const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => handlers.get(channel)!(...args);
    void notifications.notice('info', 'Saved', []);

    const closed = { ok: false, reason: 'closed' };
    await expect(invoke(OVERLAY_CHANNELS.notificationsGet)).resolves.toEqual(closed);
    await expect(invoke(OVERLAY_CHANNELS.notificationsClear)).resolves.toEqual(closed);
    await expect(invoke(OVERLAY_CHANNELS.notificationsDnd, true)).resolves.toEqual(closed);
    expect(dnd).toBe(false);
    expect(notifications.state().entries).toHaveLength(1);

    open = true;
    await expect(invoke(OVERLAY_CHANNELS.notificationsGet)).resolves.toMatchObject({ ok: true, value: { entries: [expect.objectContaining({ body: expect.objectContaining({ message: 'Saved' }) })] } });
    await expect(invoke(OVERLAY_CHANNELS.notificationsDnd, 'on')).rejects.toThrow('Malformed Do not disturb value');
    await invoke(OVERLAY_CHANNELS.notificationsDnd, true);
    expect(dnd).toBe(true);
    await invoke(OVERLAY_CHANNELS.notificationsClear);
    expect(notifications.state().entries).toEqual([]);
  });
});

describe('notification actions', () => {
  // Chat views by panel id; the user's selection moves through `selection`.
  let selection: string | undefined;
  let posts: Array<[string, ExtensionToWebviewMessage]>;

  function actionDeps(overrides: Partial<EntryActionDeps<string>> = {}): EntryActionDeps<string> {
    return {
      selected: () => selection,
      select: async (chat) => {
        selection = chat.panelId;
        return chat.panelId;
      },
      whenReady: async () => true,
      post: (panel, message) => posts.push([panel, message]),
      ...overrides,
    };
  }

  beforeEach(() => {
    selection = 'view-2';
    posts = [];
  });

  it('selects the entry\'s chat and posts what its kind asks for to that chat once its view is ready', async () => {
    await runEntryAction({ kind: 'attention', chat: CHAT, attention: 'approval' }, actionDeps());
    await runEntryAction({ kind: 'team', chat: CHAT, teamId: 'team-9' }, actionDeps());
    await runEntryAction({ kind: 'usage', chat: CHAT }, actionDeps());
    expect(posts).toEqual([
      ['view-1', { type: 'focusAttention', kind: 'approval' }],
      ['view-1', { type: 'openTeamOverlay', teamId: 'team-9' }],
      ['view-1', { type: 'runChatCommand', command: 'subscriptionUsage' }],
    ]);
    // A finished chat's action only selects it; a usage warning opens the selected chat's usage.
    selection = 'view-2';
    await runEntryAction({ kind: 'chat', chat: CHAT }, actionDeps());
    expect(selection).toBe('view-1');
    selection = 'view-3';
    await runEntryAction({ kind: 'usage' }, actionDeps());
    expect(posts.at(-1)).toEqual(['view-3', { type: 'runChatCommand', command: 'subscriptionUsage' }]);
  });

  it('posts nothing when the user selects another chat while the entry\'s chat loads', async () => {
    const deps = actionDeps({
      select: async (chat) => {
        // The unloaded chat restores; meanwhile the user picks a chat with a prompt of its own.
        selection = 'view-2';
        return chat.panelId;
      },
    });
    await runEntryAction({ kind: 'attention', chat: CHAT, attention: 'approval' }, deps);
    expect(posts).toEqual([]);
  });

  it('posts nothing when the selection moves before the chat\'s view is ready, or the chat closes first', async () => {
    await runEntryAction({ kind: 'attention', chat: CHAT, attention: 'question' }, actionDeps({
      whenReady: async () => {
        selection = 'view-2';
        return true;
      },
    }));
    await runEntryAction({ kind: 'team', chat: CHAT, teamId: 'team-9' }, actionDeps({ whenReady: async () => false }));
    await runEntryAction({ kind: 'attention', chat: CHAT, attention: 'question' }, actionDeps({ select: async () => undefined }));
    expect(posts).toEqual([]);
  });
});

describe('notification center: link requests', () => {
  const URL_TEXT = 'https://github.com/login/device';
  const PROD = { name: 'prod-1', color: 'danger' as const };
  const toastOf = (): OverlayToast => shown.at(-1)!;

  it('shows a sticky link toast whatever silences popups, and answers open only for its Open', async () => {
    dnd = true;
    const notifications = center();
    const { answer } = notifications.linkRequest(PROD, URL_TEXT);
    expect(toastOf()).toMatchObject({ body: { kind: 'link', host: 'prod-1', hostColor: 'danger', url: URL_TEXT }, sticky: true });
    expect(notifications.isLinkRequest(toastOf().id)).toBe(true);
    vi.advanceTimersByTime(NOTICE_LIFE_MS.withActions * 10);
    expect(dismissed).toEqual([]);
    notifications.resolveToast(toastOf().id, TOAST_OPEN_ACTION);
    await expect(answer).resolves.toBe('open');
    expect(ran).toEqual([]);
    expect(notifications.state().entries[0]).toMatchObject({ read: true, body: { kind: 'link', url: URL_TEXT } });
  });

  it('never opens on a dismissal, an index answer, Dismiss all, a center row or the center going away', async () => {
    const notifications = center();
    const { answer: dismissedByX } = notifications.linkRequest(PROD, URL_TEXT);
    notifications.resolveToast(toastOf().id, undefined);
    await expect(dismissedByX).resolves.toBe('dismissed');

    const { answer: byIndex } = notifications.linkRequest(PROD, URL_TEXT);
    const indexed = toastOf().id;
    notifications.resolveToast(indexed, 0);
    notifications.open(indexed);
    expect(notifications.isLinkRequest(indexed)).toBe(true);
    notifications.dispose();
    await expect(byIndex).resolves.toBe('dismissed');
  });

  it('copies the URL main holds and keeps the toast, for a link toast only', async () => {
    const notifications = center();
    const { answer } = notifications.linkRequest(PROD, URL_TEXT);
    const id = toastOf().id;
    notifications.copyLink(id);
    notifications.copyLink(id);
    expect(copied).toEqual([URL_TEXT, URL_TEXT]);
    expect(dismissed).toEqual([]);
    void notifications.notice('info', 'Saved', []);
    notifications.copyLink(toastOf().id);
    expect(copied).toHaveLength(2);
    notifications.resolveToast(id, undefined);
    await expect(answer).resolves.toBe('dismissed');
  });

  it('refuses a URL that is not exactly the canonical href it would open', async () => {
    const notifications = center();
    expect(() => notifications.linkRequest(PROD, 'HTTPS://GitHub.com/login')).toThrow('canonical');
    expect(() => notifications.linkRequest(PROD, 'not a url')).toThrow('canonical');
    expect(shown).toEqual([]);
  });

  it('withdraws its toast as dismissed and keeps its entry, once its link no longer opens what it shows', async () => {
    const notifications = center();
    const request = notifications.linkRequest(PROD, URL_TEXT);
    const id = toastOf().id;
    request.withdraw();
    await expect(request.answer).resolves.toBe('dismissed');
    expect(dismissed).toEqual([id]);
    expect(notifications.isLinkRequest(id)).toBe(false);
    expect(notifications.state().entries.map((entry) => entry.body)).toEqual([{ kind: 'link', host: 'prod-1', hostColor: 'danger', url: URL_TEXT }]);
    notifications.resolveToast(id, TOAST_OPEN_ACTION);
    await expect(request.answer).resolves.toBe('dismissed');
  });

  it('follows a host rename on the showing toast', () => {
    const notifications = center();
    void notifications.linkRequest(PROD, URL_TEXT);
    notifications.relabelHost('prod-1', { name: 'billing' });
    expect(toastOf().body).toEqual({ kind: 'link', host: 'billing', url: URL_TEXT });
  });
});
