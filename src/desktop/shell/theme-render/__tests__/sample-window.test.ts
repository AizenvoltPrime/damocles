// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { RenderAppearance } from '@shared/themes/agent';
import type { CharacterView, ShownCharacters } from '@shared/themes/characters';
import { CSS_REGIONS, type Arrangement } from '@shared/themes/schema';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import { installPlatformBridge, usePlatformBridge } from '@/composables/usePlatformBridge';
import { CODE_HIGHLIGHTER } from '@/composables/code-highlighter';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { shellI18n } from '../../i18n';
import { FakeResizeObserver } from '../../__tests__/fakes';
import { chatRowsByDate } from '../../chat-list';
import SampleWindow from '../SampleWindow.vue';
import SampleTranscript from '../SampleTranscript.vue';
import { createRenderBridge, inertTitleBarApi } from '../render-bridge';
import { RENDER_HIGHLIGHTER } from '../render-highlighter';
import { SAMPLE_DRAFT, SAMPLE_SELECTED_CHAT, SAMPLE_SELECTED_NAME, SAMPLE_SELECTED_PROJECT, SAMPLE_SELECTED_TITLE, sampleChats, sampleMessages } from '../sample-window';

// The theme render page's sample window: the shell's and the chat view's own components with sample content, mounted with no
// preload and no host bridge, laid out in the job's arrangement, its code block highlighted with nothing loaded lazily.

const ARRANGEMENT: Required<Arrangement> = {
  grid: { slots: { main: 'chat', side: 'editor', bottom: 'terminal' }, visible: { editor: true, terminal: true }, sideWidth: 420, bottomHeight: 200 },
  sidebarWidth: 280,
  sectionOrder: ['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search'],
  sections: {
    projects: { collapsed: false, size: 180 },
    chats: { collapsed: false },
    files: { collapsed: true, size: 200 },
    scm: { collapsed: true, size: 200 },
    graph: { collapsed: true, size: 200 },
    repos: { collapsed: true, size: 200 },
    search: { collapsed: true, size: 200 },
  },
  dock: { order: ['files', 'scm', 'graph', 'repos', 'search', 'ports'], open: 'files', folded: true, splits: [], hidden: [], height: 200 },
};
const still = (name: string) => ({ url: `app://damocles/theme-blob/${name}`, moves: false, playable: false });
const PIP: CharacterView = { name: 'Pip', states: { idle: still('idle'), running: still('running'), waiting: still('waiting') } };
const CHARACTERS: ShownCharacters = { characters: [PIP], pins: {}, motion: 'still', selection: 'outline' };
const appearance = (overrides: Partial<RenderAppearance> = {}): RenderAppearance => ({
  kind: 'dark', css: '', trustedCss: '', arrangement: ARRANGEMENT, platform: 'win32', characters: CHARACTERS, ...overrides,
});

const mounted: VueWrapper[] = [];
beforeAll(() => {
  // what the page installs: no preload put a bridge on window
  installPlatformBridge(createRenderBridge());
});
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function sampleWindow(overrides: Partial<RenderAppearance> = {}): Promise<VueWrapper> {
  const shell = mount(SampleWindow, { props: { appearance: appearance(overrides), now: Date.now() }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(shell);
  const slot = shell.find<HTMLElement>('[data-testid="sample-chat-slot"]').element;
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore(pinia).setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, damoclesTheme: true });
  mounted.push(mount(SampleTranscript, { props: { messages: sampleMessages(Date.now()) }, global: { plugins: [pinia, i18n], provide: { [CODE_HIGHLIGHTER as symbol]: RENDER_HIGHLIGHTER } }, attachTo: slot }));
  await flushPromises();
  return shell;
}

describe('the sample window', () => {
  it('mounts with no preload and no host bridge, and sends nothing', async () => {
    expect((window as { damoclesShell?: unknown }).damoclesShell).toBeUndefined();
    expect(window.damoclesBridge).toBeUndefined();
    await sampleWindow();
    expect(document.querySelector('[data-testid="title-bar"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="sample-sidebar"] [data-project-row]')).toHaveLength(4);
    expect(document.querySelectorAll('[data-testid="sample-sidebar"] [data-chat-row]')).toHaveLength(3);
    expect(document.querySelector('[data-testid="sample-transcript"] [data-tool-card][data-tool="Read"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="sample-transcript"] [data-thinking="done"] [data-effort="high"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="sample-transcript"] [data-theme-scope] [data-block="user"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="sample-transcript"] [data-theme-scope] [data-block="reply"][data-reply="done"]')).not.toBeNull();
    // a click is the only way a sample component sends, and the page takes none
    expect(() => usePlatformBridge().postMessage({ type: 'log', message: 'x' })).toThrow('sends no messages');
  });

  it("answers the title bar's update pill with the appearance's platform and nothing to show", async () => {
    expect(await inertTitleBarApi('win32').getUpdate()).toEqual({ state: { kind: 'disabled' }, lastCheckedAt: null, platform: 'win32' });
    expect((await inertTitleBarApi('darwin').getUpdate()).platform).toBe('darwin');
  });

  it('carries every region\'s scope root', async () => {
    await sampleWindow();
    for (const region of CSS_REGIONS) expect(document.querySelector(`[data-theme-scope~="${region}"]`), region).not.toBeNull();
    // the rail's list, which holds the caps' host marks, takes paint only, as ProjectRail.vue's does
    const marked = [...document.querySelectorAll('[data-theme-scope]')].filter((root) => root.querySelector('[data-trusted-mark]') !== null && !root.matches('[data-theme-scope~="chatChrome"]'));
    expect(marked.map((root) => [root.closest('[data-testid]')?.getAttribute('data-testid'), root.hasAttribute('data-theme-scope-paint')])).toEqual([['sample-rail', true]]);
    // the terminal pane's header as the shell draws it for one terminal, which shows no list: the heading and the one tab
    const terminalRoots = document.querySelectorAll('[data-testid="sample-pane-terminal"] [data-theme-scope="terminalChrome"]');
    expect(terminalRoots).toHaveLength(1);
    expect(terminalRoots[0]!.querySelector('[data-part="title"]')?.textContent?.trim()).toBe('Terminal');
    const tab = terminalRoots[0]!.querySelector('[data-terminal-tab]')!;
    expect([tab.hasAttribute('data-active'), tab.getAttribute('data-status'), tab.textContent]).toEqual([true, 'running', expect.stringContaining('pwsh')]);
    expect(tab.classList).toContain('bg-(--surface-terminal)');
    // the starred strip above the sample chat, its own chatChrome root as LayoutGrid.vue draws it: under no root, holding no
    // trusted UI, mark or root
    const [strip, chrome, ...buttons] = document.querySelectorAll('[data-theme-scope~="chatChrome"]');
    expect(strip!.getAttribute('data-testid')).toBe('starred-tabs');
    expect(strip!.closest('[data-testid="sample-pane-chat"]')).not.toBeNull();
    expect(strip!.compareDocumentPosition(document.querySelector('[data-testid="sample-chat-slot"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([strip!.parentElement!.closest('[data-theme-scope]'), strip!.querySelectorAll('[data-theme-scope], [data-trusted], [data-trusted-mark]').length]).toEqual([null, 0]);
    // the chat header's root, in its clip box of ChatHeader.vue's class, with the title's hooks; its place line is a safety mark
    expect([...chrome!.parentElement!.classList]).toEqual(expect.arrayContaining(['header-box', 'overflow-clip']));
    expect(chrome!.querySelector('[data-chat-state="idle"] [data-part="title"]')?.textContent?.trim()).toBe(SAMPLE_SELECTED_TITLE);
    const place = chrome!.querySelector('[data-testid="sample-chat-place"]')!;
    expect([place.parentElement, place.hasAttribute('data-trusted-mark'), place.textContent]).toEqual([chrome, true, expect.stringContaining(SAMPLE_SELECTED_NAME)]);
    // and the message box's mention and attach buttons, each alone in its root and its box; the send button, a run control, has
    // a box and no root
    expect(buttons.map((root) => [root.parentElement!.classList.contains('control-box'), root.querySelectorAll('button').length, root.querySelector('button')!.getAttribute('data-part')]))
      .toEqual([[true, 1, 'mention'], [true, 1, 'attach']]);
    const send = document.querySelector('[data-testid="sample-send-box"]')!;
    expect([send.classList.contains('control-box'), send.querySelectorAll('button').length, send.querySelector('[data-theme-scope], [data-part]'), send.closest('[data-theme-scope]')]).toEqual([true, 1, null, null]);
    expect(document.querySelector('[data-testid="sample-composer"]')?.textContent).toContain(SAMPLE_DRAFT);
    // the sidebar crop's region
    expect(document.querySelector('[data-render-region="sidebar"]')?.getAttribute('data-wallpaper-panel')).toBe('sidebar');
  });

  it('draws a starred strip of sample stars: the open chat raised in its group, a loose tab and a collapsed group', async () => {
    await sampleWindow();
    const strip = document.querySelector('[data-testid="sample-pane-chat"] [data-testid="starred-tabs"]')!;
    const tabs = [...strip.querySelectorAll<HTMLElement>('[data-starred-tab]')];
    expect(tabs.map((tab) => tab.dataset['chatId'])).toEqual([SAMPLE_SELECTED_CHAT, 'sample-chat-docs', 'sample-chat-tests']);
    // the open one is raised, its contour edged in its group's tone
    const open = tabs[0]!;
    expect([open.hasAttribute('data-current'), open.getAttribute('aria-selected'), open.querySelector('[data-testid="tab-contour"]') !== null]).toEqual([true, 'true', true]);
    expect(open.closest('[data-starred-group]')?.getAttribute('data-group-id')).toBe('sample-group-theme');
    expect(tabs.filter((tab) => tab.querySelector('[data-testid="tab-contour"]'))).toEqual([open]);
    // the release group, collapsed: its chip with its count and the badge of the chat that needs the user
    const collapsed = strip.querySelector('[data-starred-group][data-collapsed]')!;
    expect(collapsed.querySelector('[data-testid="starred-group-chip"]')?.getAttribute('aria-label')).toBe('Release, group, 2 chats, 1 needs you');
    expect(collapsed.querySelector('[data-testid="starred-group-count"]')?.textContent?.trim()).toBe('2');
    expect(collapsed.querySelector('[data-testid="starred-group-badge"]')).not.toBeNull();
  });

  it('marks the selected project and chat, and outlines the selected project\'s character', async () => {
    await sampleWindow();
    const selected = document.querySelectorAll('[data-project-row][data-selected]');
    expect([...selected].map((row) => row.getAttribute('data-project-key'))).toEqual([SAMPLE_SELECTED_PROJECT]);
    expect(selected[0]!.querySelector('[data-avatar="character"]')?.hasAttribute('data-selected')).toBe(true);
    expect(selected[0]!.querySelector('[data-avatar="character"]')?.getAttribute('data-selection')).toBe('outline');
    expect([...document.querySelectorAll('[data-chat-row][data-selected]')].map((row) => row.getAttribute('data-chat-id'))).toEqual([SAMPLE_SELECTED_CHAT]);
    // idle, running and waiting characters, under a cap per host as the rail groups them by default
    const states = [...document.querySelectorAll('[data-project-row] [data-character-state]')].map((avatar) => avatar.getAttribute('data-character-state'));
    expect(new Set(states)).toEqual(new Set(['idle', 'running', 'waiting']));
    expect([...document.querySelectorAll('[data-testid="project-group-header"]')].map((cap) => cap.getAttribute('data-kind'))).toEqual(['local', 'ssh']);
    // the work column's header names the selected project and its folder
    expect(document.querySelector('[data-testid="project-header-name"]')?.textContent?.trim()).toBe(SAMPLE_SELECTED_NAME);
  });

  it('places the panes, the sidebar width and the sections in the arrangement it is given', async () => {
    const arrangement: Required<Arrangement> = {
      ...ARRANGEMENT,
      grid: { slots: { main: 'editor', side: 'terminal', bottom: 'chat' }, visible: { editor: true, terminal: true }, sideWidth: 360, bottomHeight: 240 },
      sidebarWidth: 312,
      sectionOrder: ['chats', 'projects', 'files', 'scm', 'graph', 'repos', 'search'],
    };
    await sampleWindow({ arrangement });
    const pane = (name: string) => document.querySelector<HTMLElement>(`[data-testid="sample-pane-${name}"]`)!;
    expect([pane('editor').dataset['slot'], pane('terminal').dataset['slot'], pane('chat').dataset['slot']]).toEqual(['main', 'side', 'bottom']);
    expect(pane('chat').style.gridArea).toBe('bottom');
    const grid = document.querySelector<HTMLElement>('[data-testid="sample-grid"]')!;
    expect(grid.style.gridTemplateColumns).toBe('minmax(0, 1fr) 0.3125rem 360px');
    expect(grid.style.gridTemplateRows).toBe('minmax(0, 1fr) 0.3125rem 240px');
    expect(document.querySelector<HTMLElement>('[data-render-region="sidebar"]')!.style.width).toBe('312px');
    // the rail, then the chats above the tools dock, wherever the arrangement put Projects and Chats
    expect(document.querySelector('[data-testid="sample-rail"] + * [data-testid="sample-section-chats"] + [data-testid="sample-dock"]')).not.toBeNull();

    // a hidden pane's slot collapses, and its neighbour takes the room
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    document.body.innerHTML = '';
    await sampleWindow({ arrangement: { ...arrangement, grid: { ...arrangement.grid, visible: { editor: true, terminal: false } } } });
    expect(document.querySelector<HTMLElement>('[data-testid="sample-pane-terminal"]')!.style.display).toBe('none');
    expect(document.querySelector<HTMLElement>('[data-testid="sample-grid"]')!.style.gridTemplateColumns).toBe('minmax(0, 1fr) 0rem 0px');
  });

  const shownPanes = (dock: HTMLElement): HTMLElement[] => [...dock.querySelectorAll<HTMLElement>('section[data-dock-tool]')].filter((pane) => pane.style.display !== 'none');

  it('draws the arrangement\'s tools dock: its tabs, the open pane and the splits below it', async () => {
    // the open tool comes after its split in the tab order, which stacked sections could not say
    const arrangement: Required<Arrangement> = {
      ...ARRANGEMENT,
      sectionOrder: ['projects', 'chats', 'graph', 'files', 'scm', 'repos', 'search'],
      sections: { ...ARRANGEMENT.sections, files: { collapsed: false, size: 120 }, scm: { collapsed: false, size: 200 } },
      dock: { order: ['graph', 'files', 'scm', 'repos', 'search', 'ports'], open: 'scm', folded: false, splits: [{ tool: 'files', size: 120 }], hidden: [], height: 320 },
    };
    await sampleWindow({ arrangement });
    const dock = document.querySelector<HTMLElement>('[data-testid="sample-dock"]')!;
    expect(dock.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Tools');
    // the sample project is local, so Ports is no tab
    expect([...dock.querySelectorAll('[role="tab"]')].map((tab) => tab.getAttribute('data-dock-tool'))).toEqual(['graph', 'files', 'scm', 'repos', 'search']);
    expect(dock.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-dock-tool')).toBe('scm');
    const panes = shownPanes(dock);
    expect(panes.map((pane) => [pane.dataset['dockTool'], pane.dataset['pane']])).toEqual([['files', 'split'], ['scm', 'open']]);
    for (const pane of panes) expect(pane.querySelector('[data-theme-scope="sidebar"]'), pane.dataset['dockTool']).not.toBeNull();
  });

  it('draws a folded dock when the arrangement\'s dock is folded', async () => {
    await sampleWindow();
    const dock = document.querySelector<HTMLElement>('[data-testid="sample-dock"]')!;
    expect(dock.dataset['folded']).toBe('true');
    expect(shownPanes(dock)).toEqual([]);
  });

  it('lists its chats under Today alone, just after midnight too', () => {
    for (const now of [new Date(2026, 0, 15, 0, 10), new Date(2026, 0, 15, 14, 0)]) {
      const rows = chatRowsByDate(sampleChats(now.getTime()), now);
      expect(rows.flatMap((row) => (row.kind === 'group' ? [row.group] : [])), now.toTimeString()).toEqual(['today']);
      expect(rows.filter((row) => row.kind === 'chat')).toHaveLength(3);
    }
  });

  it('highlights the reply\'s code block with the bundled grammar, in the desktop\'s token theme', async () => {
    await sampleWindow();
    const code = document.querySelector('.code-block-content pre.shiki');
    expect(code).not.toBeNull();
    expect(code!.textContent).toContain('export function readable');
    // a keyword in the Damocles theme's syntax token, not the escaped fallback's plain text
    expect([...code!.querySelectorAll('span')].some((span) => span.getAttribute('style')?.includes('var(--s-kw)'))).toBe(true);
  });
});
