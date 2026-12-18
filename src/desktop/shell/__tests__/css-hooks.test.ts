// @vitest-environment happy-dom
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { computed, h, shallowRef } from 'vue';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';
import { Wrench } from 'lucide-vue-next';
import ToolCallCard from '@/components/ToolCallCard.vue';
import ToolCallRouter from '@/components/ToolCallRouter.vue';
import ToolCardFrame from '@/components/ToolCardFrame.vue';
import StatusBar from '@/components/StatusBar.vue';
import VirtualItemWrapper from '@/components/VirtualItemWrapper.vue';
import type { VirtualItem } from '@/composables/useVirtualizedMessages';
import { CHAT_VIEW_PROVIDE } from '@/__tests__/code-highlighter';
import { IN_TRANSCRIPT, type TranscriptNoticeKind, type TranscriptNoticeTone } from '@/composables/transcript-scope';
import EmptyState from '@/components/EmptyState.vue';
import { useForgeRefusalStore } from '@/stores/useForgeRefusalStore';
import { i18n } from '@/i18n';
import { useTeamStore } from '@/stores/useTeamStore';
import { useCompassStore } from '@/stores/useCompassStore';
import { useBackgroundTaskStore } from '@/stores/useBackgroundTaskStore';
import { CHARACTER_STATES, type CharacterState, type CharacterView, type ShownCharacters } from '@shared/themes/characters';
import { EFFORT_BADGE_LEVELS } from '@shared/effort-badge';
import { CONTEXT_BANDS, CSS_HOOKS, type ContextBand, type CssHook } from '@shared/themes/css-hooks';
import ComposerStatusStrip from '@/components/composer/ComposerStatusStrip.vue';
import ChatHeader from '@/components/chat-header/ChatHeader.vue';
import ChatInput from '@/components/ChatInput.vue';
import { useSessionStore } from '@/stores/useSessionStore';
import { useUIStore } from '@/stores/useUIStore';
import { useArtifactsStore } from '@/stores/useArtifactsStore';
import { useBtwStore } from '@/stores/useBtwStore';
import SessionHistoryDropdown from '@/components/chat-header/SessionHistoryDropdown.vue';
import { VSCODE_HOST_CAPABILITIES, type WorktreeStateData } from '@shared/types/messages';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { contextWarningBands } from '@/utils/contextBands';
import { CHARACTER_SELECTIONS, CSS_REGIONS, type CharacterSelection, type CssRegion } from '@shared/themes/schema';
import type { ChatMessage, ChatStatus, SessionStats, ToolCall } from '@shared/types/session';
import type { SubagentState } from '@shared/types/subagents';
import type { ShellEditorTab, ShellProject, ShellStarredChat, ShellStarredGroup, ShellState } from '../../preload/shell-channels';
import type { TerminalGroupInfo, TerminalInfo, TerminalStatus } from '../../preload/terminal-channels';
import App from '../App.vue';
import ChatRow from '../components/ChatRow.vue';
import StarredTabs from '../components/StarredTabs.vue';
import Breadcrumbs from '../editor/Breadcrumbs.vue';
import EditorTabs from '../editor/EditorTabs.vue';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import TerminalList from '../terminal/TerminalList.vue';
import TerminalPane from '../layout/TerminalPane.vue';
import { createTerminalStore, TERMINAL_STORE, type TerminalStore } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { EDITOR_STATE, FakeResizeObserver, STATE, TERMINAL_STATE, chat, fakeShellApi } from './fakes';

vi.mock('@/utils/highlightDiff', () => ({
  highlightDiffLines: vi.fn(async (lines: Array<{ content: string }>) => lines.map((line) => ({ ...line, highlightedContent: line.content }))),
}));

// docs/themes.md "Hooks" promises theme authors the attributes of CSS_HOOKS in each region; a theme reaches only a scope root's
// strict descendants, so each hook is pinned here inside its region's root, with every value it lists and no other.

// Each union a hook publishes, as a map that must name every member: a new member fails typecheck here until it is added, and
// then the registry comparison below until CSS_HOOKS and docs/themes.md list it.
const CHAT_STATUSES = { idle: true, running: true, waiting: true } satisfies Record<ChatStatus, true>;
const TERMINAL_STATUSES = { starting: true, running: true, exited: true, reconnecting: true, notResponding: true } satisfies Record<TerminalStatus, true>;
const NOTICE_KINDS = {
  'cache-miss': true, 'compaction-aborted': true, 'thinking-dropped': true, 'cache-warming': true, 'forge-refused': true, error: true, 'auth-failure': true, refusal: true, 'design-brief': true,
} satisfies Record<TranscriptNoticeKind, true>;
const NOTICE_TONES = { info: true, warning: true, danger: true, design: true } satisfies Record<TranscriptNoticeTone, true>;
// the chat counts that put a project in each state
const PROJECT_COUNTS = { idle: [0, 0], running: [1, 0], waiting: [1, 1] } satisfies Record<CharacterState, readonly [running: number, waiting: number]>;
const keysOf = <K extends string>(map: Readonly<Record<K, unknown>>): K[] => Object.keys(map) as K[];

const mounted: VueWrapper[] = [];
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const attributeOf = (hook: CssHook): string => /^\[([a-z-]+)\]$/.exec(hook.selector)![1]!;

// region → selector → the values seen on hooked elements strictly inside the region's scope roots
type Seen = Map<string, Set<string>>;
function collect(region: CssRegion, seen: Seen): void {
  for (const root of document.querySelectorAll(`[data-theme-scope~="${region}"]`)) {
    for (const hook of CSS_HOOKS[region]) {
      for (const element of root.querySelectorAll(hook.selector)) {
        const values = seen.get(hook.selector) ?? new Set<string>();
        values.add(element.getAttribute(attributeOf(hook))!);
        seen.set(hook.selector, values);
      }
    }
  }
}

// selectors: the hooks one surface of the region carries, when others carry the rest
function expectHooks(region: CssRegion, seen: Seen, selectors?: readonly string[]): void {
  for (const hook of CSS_HOOKS[region].filter((each) => selectors === undefined || selectors.includes(each.selector))) {
    const values = seen.get(hook.selector);
    expect(values, `${region} ${hook.selector}`).toBeDefined();
    if (hook.values === null) expect([...values!].every((value) => value.trim() !== ''), `${region} ${hook.selector}`).toBe(true);
    else if (hook.values.length > 0) expect([...values!].sort(), `${region} ${hook.selector}`).toEqual([...hook.values].sort());
  }
}

// An attribute only Damocles' hooks use sits nowhere outside the roots of the regions that list it; a generic one (data-part,
// data-active, data-selected, data-status, data-dirty, data-current, data-offline, data-collapsed) may mean something else elsewhere on the page.
const GENERIC = new Set(['[data-part]', '[data-active]', '[data-selected]', '[data-status]', '[data-dirty]', '[data-current]', '[data-offline]', '[data-collapsed]']);
function expectNoneOutside(regions: readonly CssRegion[]): void {
  for (const region of regions) {
    for (const hook of CSS_HOOKS[region]) {
      if (GENERIC.has(hook.selector)) continue;
      const listing = CSS_REGIONS.filter((other) => CSS_HOOKS[other].some((candidate) => candidate.selector === hook.selector));
      for (const element of document.querySelectorAll(hook.selector)) {
        expect(listing.some((other) => element.parentElement?.closest(`[data-theme-scope~="${other}"]`)), `${hook.selector} outside ${listing.join(', ')}`).toBe(true);
      }
    }
  }
}

describe('the hook registry', () => {
  it('lists every region and only them', () => {
    expect(Object.keys(CSS_HOOKS).sort()).toEqual([...CSS_REGIONS].sort());
    for (const region of CSS_REGIONS) {
      const selectors = CSS_HOOKS[region].map((hook) => hook.selector);
      expect(new Set(selectors).size, region).toBe(selectors.length);
      for (const hook of CSS_HOOKS[region]) expect(hook.selector).toMatch(/^\[data-[a-z-]+\]$/);
    }
  });

  it('lists every member of the unions its hooks publish', () => {
    const values = (region: CssRegion, selector: string): string[] => [...CSS_HOOKS[region].find((hook) => hook.selector === selector)!.values!].sort();
    expect(keysOf(PROJECT_COUNTS).sort()).toEqual([...CHARACTER_STATES].sort());
    expect(values('sidebar', '[data-project-state]')).toEqual([...CHARACTER_STATES].sort());
    expect(values('sidebar', '[data-chat-state]')).toEqual(keysOf(CHAT_STATUSES).sort());
    expect(values('chatChrome', '[data-chat-state]')).toEqual(keysOf(CHAT_STATUSES).sort());
    for (const region of ['sidebar', 'titlebar'] as const) {
      expect(values(region, '[data-character-state]'), region).toEqual([...CHARACTER_STATES].sort());
      expect(values(region, '[data-selection]'), region).toEqual([...CHARACTER_SELECTIONS].sort());
    }
    expect(values('terminalChrome', '[data-status]')).toEqual(keysOf(TERMINAL_STATUSES).sort());
    expect(values('transcript', '[data-effort]')).toEqual([...EFFORT_BADGE_LEVELS].sort());
    expect(values('transcript', '[data-notice]')).toEqual(keysOf(NOTICE_KINDS).sort());
    expect(values('transcript', '[data-notice-tone]')).toEqual(keysOf(NOTICE_TONES).sort());
  });

  // docs/themes.md "Hooks" holds one table per region, written from the registry: selector, values, meaning.
  it('matches the Hooks tables of docs/themes.md', () => {
    const doc = fs.readFileSync(path.resolve(__dirname, '../../../../docs/themes.md'), 'utf8').split(/\r?\n/);
    const start = doc.indexOf('### Hooks');
    const end = doc.findIndex((line, at) => at > start && line.startsWith('### '));
    const tables: Record<string, string[]> = {};
    let region: string | undefined;
    for (const line of doc.slice(start, end)) {
      const heading = /^#### `([A-Za-z]+)`$/.exec(line);
      if (heading) region = heading[1]!;
      else if (region && line.startsWith('| `[')) (tables[region] ??= []).push(line);
    }
    const cell = (hook: CssHook): string => (hook.values === null ? 'A name' : hook.values.length === 0 ? 'Present or absent' : hook.values.map((value) => `\`${value}\``).join(', '));
    const expected = Object.fromEntries(CSS_REGIONS.map((name) => [name, CSS_HOOKS[name].map((hook) => `| \`${hook.selector}\` | ${cell(hook)} | ${hook.meaning} |`)]));
    expect(tables).toEqual(expected);
  });
});

describe('transcript hooks', () => {
  const STATUSES: ReadonlyArray<ToolCall['status']> = ['running', 'completed', 'failed', 'cancelled', 'blocked'];
  const inTranscript = { plugins: [i18n], provide: { [IN_TRANSCRIPT as symbol]: true, ...CHAT_VIEW_PROVIDE }, stubs: { transition: false } };
  const MESSAGE: ChatMessage = { id: 'a1', role: 'assistant', content: '', timestamp: 1 };
  const USAGE = { totalInputTokens: 4000, totalOutputTokens: 1000, cacheReadTokens: 15000, cacheCreationTokens: 0, costUsd: 1.5 };
  const PATCH = createTwoFilesPatch('src/a.ts', 'src/a.ts', 'one\ntwo\n', 'one\n2\n', undefined, undefined, { headerOptions: FILE_HEADERS_ONLY })!;
  const AGENT: SubagentState = { id: 'c2', description: 'Scan', prompt: 'scan', status: 'completed', startTime: 1, messages: [], toolCalls: [], messagesSealed: true, usage: USAGE, dollarBilled: true };
  const route = (call: ToolCall, subagents?: Record<string, SubagentState>): void => {
    mounted.push(mount(ToolCallRouter, { props: { toolCall: call, toolUseId: call.id, toolName: call.name, message: MESSAGE, subagents }, global: inTranscript, attachTo: document.body }));
  };

  const row = (type: VirtualItem['type'], extra: Partial<VirtualItem> = {}): void => {
    const item: VirtualItem = { id: `${type}-${mounted.length}`, type, message: MESSAGE, originalMessageIndex: 0, sourceMessageId: MESSAGE.id, spacingLevel: 1, ...extra };
    mounted.push(mount(VirtualItemWrapper, { props: { item, top: 0, arriving: false, canRewind: false, promptIndex: 0 }, global: inTranscript, attachTo: document.body }));
  };
  // A streaming thinking block opens on its text; each finished one carries one effort level.
  const thinking = (id: string, message: Partial<ChatMessage>, effort?: VirtualItem['effort']): void => row('thinking-block', { id, message: { ...MESSAGE, id, ...message }, ...(effort && { effort }) });

  // One row of every other block kind, each notice kind among them; a forge refusal's notice sits under its tool card's row.
  const blocks = (): void => {
    useForgeRefusalStore().add({ type: 'forgeShellRefused', toolCallId: 'c-git', serverId: 'github.com', serverLabel: 'github.com', project: 'alpha', canBind: true, account: { id: 'github.com|7', login: 'octo' }, reason: 'agentShellsOff' });
    const placed = { afterMessageId: MESSAGE.id, afterTimestamp: 1, live: false } as const;
    row('user-message', { message: { id: 'u1', role: 'user', content: 'hi', timestamp: 1 } });
    row('text-block', { text: '**done**', effort: 'high' });
    row('streaming-text', { text: 'typing' });
    row('compact-marker', { marker: { id: 'm1', timestamp: 1, trigger: 'manual', preTokens: 100 } });
    row('cache-miss-notice', { notice: { id: 'n1', missedTokens: 10, missedCost: 0.1, idleMs: 400_000, modelChanged: false, timestamp: 1 } });
    row('compaction-aborted-notice', { compactionAborted: { id: 'n2', trigger: 'threshold', willRetry: true, timestamp: 1 } });
    row('thinking-dropped-notice', { thinkingDropped: { id: 'n3', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 1 } });
    row('cache-warming-notice', { cacheWarming: { id: 'n4', cost: 0.002, timestamp: 1, afterMessageId: null } });
    row('tool-call', { toolCall: { id: 'c-git', name: 'Bash', input: { command: 'git push' }, status: 'failed' } });
    row('error-message', { message: { ...MESSAGE, role: 'error', content: 'broke' } });
    row('error-message', { message: { ...MESSAGE, role: 'error', content: '401', authFailure: { account: 'deepseek', reason: 'rejected' } } });
    row('refusal-message', { message: { ...MESSAGE, role: 'refusal', refusalExplanation: 'no' } });
    row('design-result', {
      designCard: { kind: 'result', entryId: 'e1', ...placed, result: { designId: 'contacts-1a2b3c4d', version: 1, folder: '/designs/contacts-1a2b3c4d', title: 'Contacts', screens: ['S1'], decisions: [], check: { errors: 0, warnings: [] }, journeys: [], previousVersion: null, changes: [] } },
    });
    row('design-brief', { designCard: { kind: 'brief', entryId: 'e2', ...placed, brief: { briefId: 'b1', text: 'Design the contacts page', reopened: false } } });
    row('artifact-check', { message: { ...MESSAGE, artifactCheck: { round: 1, rounds: 2, pages: [{ artifactId: 'chat-1.page', title: 'Page', errors: [], violations: [] }] } } });
    row('artifact-access', { message: { ...MESSAGE, artifactAccess: { artifactId: 'chat-1.page', title: 'Page', access: { kind: 'model' }, allowed: true } } });
    row('background-label', { text: 'Task result' });
    mounted.push(mount(EmptyState, { global: { plugins: [i18n] }, attachTo: document.body }));
  };

  // A diff body and the agent and team cards carry attributes of their own beside the hooks, and data-part takes none of them.
  it('puts each tool card, thinking block, effort badge and block hook, with each value, inside a transcript scope root', async () => {
    setActivePinia(createPinia());
    for (const status of STATUSES) {
      mounted.push(mount(ToolCardFrame, {
        props: { tool: 'Bash', icon: Wrench, name: 'Run command', arg: 'ls', status },
        slots: { default: '<pre>output</pre>' },
        global: inTranscript,
        attachTo: document.body,
      }));
    }
    mounted.push(mount(ToolCallCard, {
      props: { toolCall: { id: 't-edit', name: 'Edit', input: { file_path: '/w/src/a.ts', old_string: 'two', new_string: '2' }, status: 'completed', metadata: { patch: PATCH } }, source: 'session' },
      global: inTranscript,
      attachTo: document.body,
    }));
    route({ id: 'c2', name: 'Agent', input: { description: 'Scan' }, status: 'completed' }, { c2: AGENT });
    useTeamStore().restoreTeamFromHistory({
      teamId: 't1', toolUseId: 'c3', title: 'Lockout', status: 'completed', phase: 'working', messages: [], scratchpad: [], result: null, startTime: 0, endTime: null, totalToolCount: 0,
      agents: [{
        agentId: 'a1', name: 'Atlas', role: 'lead', description: null, task: null, model: 'm', profileId: null, attempt: 0, status: 'completed', activeMs: 0, runningSince: null,
        toolCount: 0, lastToolName: null, ...USAGE, dollarBilled: true, effort: null, progressSummary: null, result: null, logFilePath: null,
      }],
      runs: [{ toolUseId: 'c3', status: 'completed', startTime: 0, endTime: null, toolCount: 0, usage: USAGE, legacyTokens: 1200 }],
    });
    route({ id: 'c3', name: 'create_team', input: { title: 'Lockout' }, status: 'completed' });
    thinking('k-live', { thinking: 'Reading the palette', isThinkingPhase: true });
    for (const level of EFFORT_BADGE_LEVELS) thinking(`k-${level}`, { thinking: 'Done', thinkingDuration: 2 }, level);
    blocks();
    await flushPromises();

    const inRoot = (selector: string): number => document.querySelectorAll(`[data-theme-scope~="transcript"] ${selector}`).length;
    expect(inRoot('[data-testid="diff-view"] [data-diff-line]')).toBeGreaterThan(0);
    expect(inRoot('[data-testid="subagent-card"] [data-usage]')).toBe(3);
    expect(inRoot('[data-testid="team-card"] [data-usage]')).toBe(4);

    const seen: Seen = new Map();
    collect('transcript', seen);
    expectHooks('transcript', seen);
    expectNoneOutside(['transcript']);
    // a reply's state and a notice's kind and tone sit on the block hook's own element
    const blockOf = (selector: string): Array<string | null> => [...document.querySelectorAll(selector)].map((element) => element.getAttribute('data-block'));
    expect(blockOf('[data-reply]')).toEqual(['reply', 'reply']);
    expect(new Set([...blockOf('[data-notice]'), ...blockOf('[data-notice-tone]')])).toEqual(new Set(['notice']));
    expect(document.querySelector('[data-block="reply"][data-reply="done"] [data-effort="high"]')).not.toBeNull();
  });
});

describe('sidebar and title bar hooks', () => {
  const still = { url: 'app://damocles/theme-blob/idle', moves: false, playable: false };
  const PIP: CharacterView = { name: 'Pip', states: { idle: still, running: { url: 'app://damocles/theme-blob/run', strip: { frameWidth: 10, frameHeight: 10, frames: 4, fps: 4 }, moves: true, playable: true } } };
  const project = (key: string, running: number, waiting: number): ShellProject => ({ ...STATE.projects[0]!, key, name: key, fsPath: `/w/${key}`, trusted: true, running, waiting });
  // one project with a character per state, and one with no pin, which keeps its letter since the set has no characters of its own
  const PINNED = keysOf(PROJECT_COUNTS).map((state) => project(state, ...PROJECT_COUNTS[state]));
  const PROJECTS = [...PINNED, project('letter', 0, 0)];
  const CHATS = keysOf(CHAT_STATUSES).map((status) => chat({ id: `c-${status}`, status }));
  const SELECTED_CHAT = CHATS[0]!.id;
  const characters = (selection: CharacterSelection): ShownCharacters => ({ characters: [], pins: Object.fromEntries(PINNED.map(({ key }) => [key, PIP])), motion: 'always', selection });
  const attributes = (selector: string, attribute: string): Array<string | null> => [...document.querySelectorAll(`[data-theme-scope~="sidebar"] ${selector}`)].map((element) => element.getAttribute(attribute));

  // The title bar shows only the selected project, so each state and kind of its avatar takes a window of its own.
  it('puts each hook, with each value, inside its region\'s scope roots', async () => {
    const seen = { sidebar: new Map() as Seen, titlebar: new Map() as Seen };
    for (const { key: selected } of PROJECTS) {
      for (const selection of CHARACTER_SELECTIONS) {
        const state: ShellState = { ...STATE, projects: PROJECTS, selected: { projectKey: selected, chatId: SELECTED_CHAT }, selectedChat: { id: SELECTED_CHAT, title: 'Fix login', status: 'idle' }, characters: characters(selection) };
        const wrapper = mount(App, { props: { api: fakeShellApi(CHATS, { getState: vi.fn(async () => state) }) }, global: { plugins: [shellI18n] }, attachTo: document.body });
        await flushPromises();
        collect('sidebar', seen.sidebar);
        collect('titlebar', seen.titlebar);
        // every region's hooks: a shell attribute that reuses another region's hook name would collide with it
        expect(document.querySelectorAll('[data-testid="tools-dock"] [role="tab"]').length, selected).toBeGreaterThan(0);
        expectNoneOutside(CSS_REGIONS);
        // data-selected has three carriers and is listed once, so each is pinned on its own
        expect(attributes('[data-project-row][data-selected]', 'data-project-key'), selected).toEqual([selected]);
        expect(attributes('[data-chat-row][data-selected]', 'data-chat-id'), selected).toEqual([SELECTED_CHAT]);
        expect(attributes('[data-project-row][data-selected] [data-avatar][data-selected]', 'data-avatar'), selected).toEqual([selected === 'letter' ? 'letter' : 'character']);
        expect(attributes('[data-avatar][data-selected]', 'data-avatar'), selected).toHaveLength(1);
        wrapper.unmount();
        document.body.innerHTML = '';
      }
    }
    expectHooks('sidebar', seen.sidebar);
    expectHooks('titlebar', seen.titlebar);
  });

  it('keeps a chat row\'s hooks on it while it is renamed', () => {
    const wrapper = mount(ChatRow, { props: { chat: chat({ id: 'c1', status: 'running' }), optionId: 'o1', selected: true, active: true, renaming: true }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    const row = wrapper.get('[data-testid="chat-rename"]');
    expect(row.attributes('data-chat-row')).toBe('');
    expect(row.attributes('data-selected')).toBe('');
    expect(row.attributes('data-chat-state')).toBe('running');
  });
});

describe('composer status hooks', () => {
  const STATS: SessionStats = {
    totalInputTokens: 30, totalOutputTokens: 1500, cacheReadTokens: 9000, cacheCreationTokens: 970, costUsd: 0.75, numTurns: 3,
    contextInputTokens: 2, contextCacheReadTokens: 3000, contextCacheWriteTokens: 100, contextWindowSize: 200_000,
  };

  it('puts each hook, with each context band and run status, inside the composerStatus scope roots, its indicators showing', () => {
    setActivePinia(createPinia());
    // the Compass, background-task and team indicators render inside the root, so their markup is checked too
    useCompassStore().updateStatus({ state: 'ready', fileCount: 12, nodeCount: 340, edgeCount: 900, communityCount: 4, flowCount: 0, lastIndexedAt: null });
    useBackgroundTaskStore().handleTaskStarted({ taskId: 'b1', toolUseId: 'u1', description: 'npm test', status: 'running' });
    useTeamStore().$patch({ teams: { t1: { teamId: 't1', status: 'running' } } });
    const { warning, soft, hard } = contextWarningBands(useSettingsStore().currentSettings.autoCompact.triggerPercent);
    const percents = { ok: 0, warning, soft, critical: hard } satisfies Record<ContextBand, number>;
    expect(keysOf(percents).sort()).toEqual([...CONTEXT_BANDS].sort());
    for (const contextPercentage of Object.values(percents)) {
      mounted.push(mount(ComposerStatusStrip, { props: { stats: { ...STATS, contextPercentage } }, global: { plugins: [i18n] }, attachTo: document.body }));
    }
    // the run status row working, waiting for an answer and winding down a stop
    const runs: ReadonlyArray<{ isProcessing: boolean; awaitingUserAction: boolean; windDown?: string }> = [
      { isProcessing: true, awaitingUserAction: false }, { isProcessing: true, awaitingUserAction: true }, { isProcessing: true, awaitingUserAction: false, windDown: 'Stopping the shell' },
    ];
    for (const props of runs) {
      mounted.push(mount(StatusBar, { props, global: { plugins: [i18n], stubs: { transition: false } }, attachTo: document.body }));
    }

    const seen: Seen = new Map();
    collect('composerStatus', seen);
    expectHooks('composerStatus', seen);
    expectNoneOutside(['composerStatus']);
    expect([...document.querySelectorAll('[data-theme-scope~="composerStatus"] [data-context-band]')].map((part) => part.getAttribute('data-part'))).toEqual(['context', 'context', 'context', 'context']);
    for (const indicator of ['composer-compass', 'composer-background', 'composer-team']) {
      expect(document.querySelectorAll(`[data-theme-scope~="composerStatus"] [data-testid="${indicator}"]`), indicator).toHaveLength(4);
    }
  });
});

// the chatChrome hooks only the shell's starred strip carries; it carries [data-chat-state] too
const STRIP_ONLY: readonly string[] = ['[data-starred-tab]', '[data-current]', '[data-offline]', '[data-starred-group]', '[data-collapsed]'];

describe('chat chrome hooks', () => {
  const PINNED: ChatMessage = { id: 'u1', role: 'user', content: 'pin me', timestamp: 1 };
  // a header per chat state, showing the live worktree chip with Hand off, the deleted one and the project's folder and branch
  const HEADERS = {
    idle: { worktree: { phase: 'ready', place: 'worktree', canHandOff: true, branch: 'damocles/fix-login', baseBranch: 'main', behind: 2 }, set: () => undefined },
    running: { worktree: { phase: 'deleted', place: 'worktree', canHandOff: false }, set: () => useUIStore().setProcessing(true) },
    waiting: { worktree: null, set: () => useSessionStore().setSessionState('requires_action', []) },
  } satisfies Record<ChatStatus, { worktree: WorktreeStateData | null; set: () => void }>;
  const withPinia = (): Pinia => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, historyInPanel: true, settingsInPanel: true, worktrees: true, windowLayout: true, artifacts: true, chatReview: true });
    useSettingsStore().setToolsSnapshot({ groups: [{ group: 'artifacts', enabled: true, available: true }], tools: [] });
    useArtifactsStore().setList({ projectName: 'alpha', rows: [{ artifactId: 'c.a', title: 'A', chatId: 'c', createdAt: 0, updatedAt: 0 }] });
    useUIStore().chatChanges = { added: 3, removed: 1, files: 2 };
    useBtwStore().addAside('b1', 'why?');
    return pinia;
  };

  it('puts each hook, with each chat state, inside the chatChrome scope roots of the chat header and the message box', async () => {
    for (const { worktree, set } of Object.values(HEADERS)) {
      const pinia = withPinia();
      useUIStore().worktree = worktree;
      set();
      mounted.push(mount(ChatHeader, {
        props: { pinnedPrompt: PINNED },
        // App.vue fills the slot while historyInPanel is on
        slots: { history: () => h(SessionHistoryDropdown, { sessions: [], selectedSessionId: null, selectedSessionName: null, hasMore: false, loading: false }) },
        global: { plugins: [pinia, i18n], stubs: { transition: false } },
        attachTo: document.body,
      }));
    }
    // the send button stops a run while one works; a run control either way, it takes no hook and no root
    for (const isProcessing of [false, true]) {
      const pinia = withPinia();
      mounted.push(mount(ChatInput, {
        props: { isProcessing, permissionMode: 'default', dangerouslySkipPermissions: false },
        global: { plugins: [pinia, i18n], stubs: { ElementAttachmentStrip: true, ImageThumbnailStrip: true } },
        attachTo: document.body,
      }));
    }
    await flushPromises();
    const sends = [...document.querySelectorAll('[data-testid="composer-send"]')];
    expect(sends.map((button) => [button.getAttribute('aria-label'), button.hasAttribute('data-part'), button.closest('[data-theme-scope]')])).toEqual([['Send (Enter)', false, null], ['Stop (Esc)', false, null]]);

    const seen: Seen = new Map();
    collect('chatChrome', seen);
    expectHooks('chatChrome', seen, CSS_HOOKS.chatChrome.map((hook) => hook.selector).filter((selector) => !STRIP_ONLY.includes(selector)));
    // the registry says these mean the strip, so the chat page's roots carry none of them, the generic ones included
    for (const selector of STRIP_ONLY) expect(document.querySelectorAll(`[data-theme-scope~="chatChrome"] ${selector}`), selector).toHaveLength(0);
    expectNoneOutside(['chatChrome']);
    // every button of the header's toolbar is an action, each control it can show among them; the place line is a safety mark and takes none
    const headers = [...document.querySelectorAll('[data-testid="chat-header-content"]')];
    expect(headers).toHaveLength(3);
    for (const header of headers) {
      const toolbar = [...header.querySelectorAll('button')].filter((button) => !button.closest('[data-trusted-mark]'));
      expect(toolbar.length).toBeGreaterThan(5);
      expect(toolbar.filter((button) => button.getAttribute('data-part') !== 'action').map((button) => button.dataset.testid)).toEqual([]);
    }
    const shown = (testId: string): number => document.querySelectorAll(`[data-theme-scope~="chatChrome"] [data-testid="${testId}"][data-part="action"]`).length;
    for (const testId of ['chat-header-pinned', 'chat-header-navigator', 'chat-header-consolidation', 'chat-header-aside', 'chat-header-artifacts', 'chat-header-plan', 'chat-header-memory', 'chat-header-browser', 'chat-header-mcp', 'chat-header-tools', 'chat-header-changes', 'chat-header-history', 'chat-header-terminal', 'chat-header-more', 'chat-settings-button']) expect(shown(testId), testId).toBe(3);
    expect(shown('chat-header-hand-off'), 'hand off').toBe(1);
    expect(document.querySelectorAll('[data-theme-scope~="chatChrome"] [data-testid="chat-header-place"] [data-part]')).toHaveLength(0);
    expect([...document.querySelectorAll('[data-part="status"]')].map((dot) => dot.closest('[data-chat-state]')?.getAttribute('data-chat-state'))).toEqual(['running', 'waiting']);
  });
});

describe('starred strip hooks', () => {
  it('puts each tab and group hook, with each chat state, inside the chatChrome scope root of the starred strip', () => {
    const starred: ShellStarredChat[] = [
      ...keysOf(CHAT_STATUSES).map((status) => ({ id: `s-${status}`, projectKey: 'p1', title: status, status })),
      { id: 's-offline', projectKey: 'p1', title: 'Deploy', offline: true },
      { id: 's-open', projectKey: 'p1', title: 'Open group', groupId: 'g-open' },
      { id: 's-shut', projectKey: 'p1', title: 'Collapsed group', groupId: 'g-shut' },
    ];
    const groups: ShellStarredGroup[] = [{ id: 'g-open', name: 'Open', color: 'success', collapsed: false }, { id: 'g-shut', color: 'danger', collapsed: true }];
    mounted.push(mount(StarredTabs, {
      props: { api: fakeShellApi(), starred, groups, nextGroupTone: 'accent', projectKey: 'p1', selectedChatId: 's-idle', places: new Map([['p1', { project: 'alpha' }]]) },
      global: { plugins: [shellI18n] },
      attachTo: document.body,
    }));

    const seen: Seen = new Map();
    collect('chatChrome', seen);
    expectHooks('chatChrome', seen, [...STRIP_ONLY, '[data-chat-state]']);
    expectNoneOutside(['chatChrome']);
    const tabs = [...document.querySelectorAll('[data-theme-scope~="chatChrome"] [data-starred-tab]')];
    // the collapsed group's tab is hidden
    expect(tabs).toHaveLength(starred.length - 1);
    const boxes = [...document.querySelectorAll('[data-theme-scope~="chatChrome"] [data-starred-group]')];
    expect(boxes.map((box) => [box.getAttribute('data-group-id'), box.hasAttribute('data-collapsed')])).toEqual([['g-open', false], ['g-shut', true]]);
    expect(tabs.filter((tab) => tab.hasAttribute('data-current')).map((tab) => tab.getAttribute('data-chat-id'))).toEqual(['s-idle']);
    expect(tabs.filter((tab) => tab.hasAttribute('data-offline')).map((tab) => tab.getAttribute('data-chat-id'))).toEqual(['s-offline']);
    // no hook a chat header part takes, so a theme styling the header leaves the strip as it was
    expect(document.querySelectorAll('[data-testid="starred-tabs"] [data-part]')).toHaveLength(0);
  });
});

describe('editor and terminal chrome hooks', () => {
  it('puts each editor chrome hook inside an editorChrome scope root', async () => {
    const tab = (id: string, dirty: boolean): ShellEditorTab => ({ id, kind: 'code', documentId: `d-${id}`, title: `${id}.ts`, projectKey: 'p1', relativePath: `src/${id}.ts`, displayPath: `/w/alpha/src/${id}.ts`, dirty, readOnly: false, conflict: false });
    const tabs = [tab('a', true), tab('b', false)];
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs, activeTabId: 'a' })) });
    const store = createEditorStore(api);
    await store.start();
    const scm = createScmStore(api.scm);
    await scm.start();
    const global = { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: scm, [TERMINAL_STORE as symbol]: createTerminalStore(api) } };
    mounted.push(mount(EditorTabs, { props: { api, closeShortcut: 'Ctrl+W', projects: [], hosts: [] }, global, attachTo: document.body }));
    mounted.push(mount(Breadcrumbs, { props: { tab: tabs[0]!, projectName: 'alpha', place: { kind: 'project' } }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const seen: Seen = new Map();
    collect('editorChrome', seen);
    expectHooks('editorChrome', seen);
    expectNoneOutside(['editorChrome']);
    expect(document.querySelector('[data-editor-tab][data-active]')?.getAttribute('data-tab-id')).toBe('a');
    expect([...document.querySelectorAll('[data-editor-tab][data-dirty]')].map((element) => element.getAttribute('data-tab-id'))).toEqual(['a']);
  });

  it('puts each terminal chrome hook inside the terminalChrome scope root', () => {
    const info = (id: string, status: TerminalStatus): TerminalInfo => ({
      id, title: id, name: null, profileId: 'cmd', icon: 'cmd', customIcon: null, color: null, projectKey: 'p1', projectName: 'alpha', status, exitCode: status === 'exited' ? 1 : null, description: null, running: null, integrated: false, restoring: false, windowsBuild: null, pathFlavor: 'posix', placement: 'panel',
    });
    const terminals = keysOf(TERMINAL_STATUSES).map((status) => info(`t-${status}`, status));
    const activeId = terminals[0]!.id;
    const groups: TerminalGroupInfo[] = terminals.map((terminal) => ({ id: `g-${terminal.id}`, paneIds: [terminal.id], activePaneId: terminal.id, sizes: [1] }));
    const store = { renaming: shallowRef(null), startRename: vi.fn(), state: shallowRef({ ...TERMINAL_STATE, terminals, groups, activeId }), moved: shallowRef(null), move: vi.fn() } as unknown as TerminalStore;
    mounted.push(mount(TerminalList, {
      props: { api: fakeShellApi(), platform: 'win32', terminals, groups, activeId, splitShortcut: 'Ctrl+Shift+5', widthRem: 12, panelWidth: 1200 },
      global: { plugins: [shellI18n], provide: { [TERMINAL_STORE as symbol]: store } },
      attachTo: document.body,
    }));
    // the header shows the one terminal's tab, or the summary while the panel holds several
    const exited = terminals.find((terminal) => terminal.status === 'exited')!;
    for (const shown of [[exited], terminals]) {
      const state = shallowRef({ ...TERMINAL_STATE, terminals: shown, groups: groups.filter((group) => shown.some((terminal) => terminal.id === group.activePaneId)), activeId: shown[0]!.id });
      const paneStore = { renaming: shallowRef(null), state, active: computed(() => shown[0]!), requestFocus: vi.fn(), moved: shallowRef(null), move: vi.fn() } as unknown as TerminalStore;
      mounted.push(mount(TerminalPane, {
        props: { api: fakeShellApi(), state: STATE, maximized: false, hideShortcut: 'Ctrl+`' },
        global: { plugins: [shellI18n], provide: { [TERMINAL_STORE as symbol]: paneStore }, stubs: { transition: true, TerminalPanel: true, PaneGrip: true } },
        attachTo: document.body,
      }));
    }

    const seen: Seen = new Map();
    collect('terminalChrome', seen);
    expectHooks('terminalChrome', seen);
    expectNoneOutside(['terminalChrome']);
    expect([...document.querySelectorAll('[data-terminal-row][data-active]')].map((element) => element.getAttribute('data-terminal-id'))).toEqual([activeId]);
    const tabs = [...document.querySelectorAll('[data-terminal-tab]')];
    expect(tabs.map((tab) => [tab.getAttribute('data-terminal-id'), tab.hasAttribute('data-active'), tab.getAttribute('data-status')])).toEqual([[exited.id, true, 'exited']]);
    expect([...document.querySelectorAll('[data-part]')].map((part) => part.getAttribute('data-part'))).toEqual(['title', 'title', 'summary']);
  });
});
