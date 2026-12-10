// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { setActivePinia, createPinia } from 'pinia';
import ChatHeader from '../chat-header/ChatHeader.vue';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useArtifactsStore } from '@/stores/useArtifactsStore';
import { useSessionStore } from '@/stores/useSessionStore';
import { i18n } from '@/i18n';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import type { WorkspaceFolderInfo } from '@shared/types/workspace-folders';
import type { HeaderAction } from '../chat-header/headerActions';

const APP: WorkspaceFolderInfo = { key: 'c:\\work\\app', name: 'app', label: 'app', path: 'C:\\work\\app', branch: 'main' };
const API: WorkspaceFolderInfo = { key: 'c:\\work\\api', name: 'api', label: 'api', path: 'C:\\work\\api' };
const DESKTOP = { ...VSCODE_HOST_CAPABILITIES, historyInPanel: false, folderPickerInPanel: false, settingsInPanel: false };

let resize: ((width: number) => void) | null = null;

class FakeResizeObserver {
  private readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(): void {
    resize = (width) => this.callback([{ borderBoxSize: [{ inlineSize: width, blockSize: 46 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  disconnect(): void {
    resize = null;
  }
  unobserve(): void {}
}

const mounted: VueWrapper[] = [];

async function mountHeader(width: number): Promise<VueWrapper> {
  const wrapper = mount(ChatHeader, {
    attachTo: document.body,
    global: { plugins: [i18n] },
    slots: { history: '<button data-testid="history-slot">history</button>' },
  });
  mounted.push(wrapper);
  await setWidth(width);
  return wrapper;
}

async function setWidth(width: number): Promise<void> {
  if (!resize) throw new Error('the header observes no element');
  resize(width);
  await nextTick();
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const byTestId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** Reka opens a menu on Enter and portals its content to `document.body`. */
async function openMore(): Promise<string[]> {
  const trigger = byTestId('chat-header-more');
  if (!trigger) throw new Error('no More button');
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  return [...document.body.querySelectorAll<HTMLElement>('[data-testid="chat-header-more-menu"] [role="menuitem"]')].map((item) => item.dataset.action ?? '');
}

const ALWAYS = ['rewind', 'sideQuestion', 'context', 'usage', 'stats'];
const ROOMY_FOLD = ['viewPlan', 'bindPlan', 'memory', 'browser', 'mcp', 'tools'];

beforeEach(() => {
  setActivePinia(createPinia());
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});
afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('ChatHeader width folding', () => {
  it('shows every control in the header at 720px and wider, leaving only the fixed items in More', async () => {
    await mountHeader(820);

    for (const id of ['navigator', 'consolidation', 'plan', 'memory', 'browser', 'mcp', 'tools']) {
      expect(byTestId(`chat-header-${id}`), id).not.toBeNull();
    }
    expect(await openMore()).toEqual(ALWAYS);
  });

  it('folds Memory consolidation into More between 560 and 719px', async () => {
    await mountHeader(640);

    expect(byTestId('chat-header-consolidation')).toBeNull();
    expect(byTestId('chat-header-plan')).not.toBeNull();
    expect(byTestId('chat-header-mcp')).not.toBeNull();
    expect(await openMore()).toEqual(['consolidation', ...ALWAYS]);
  });

  it('folds the plan, memory, browser, MCP and tools controls into More below 560px', async () => {
    await mountHeader(480);

    for (const id of ['consolidation', 'plan', 'memory', 'browser', 'mcp', 'tools']) {
      expect(byTestId(`chat-header-${id}`), id).toBeNull();
    }
    expect(byTestId('chat-header-navigator')).not.toBeNull();
    expect(await openMore()).toEqual(['consolidation', ...ROOMY_FOLD, ...ALWAYS]);
  });

  it('folds the desktop terminal toggle into More below 560px, so a narrow panel never scrolls sideways', async () => {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, windowLayout: true });
    const wrapper = await mountHeader(820);
    expect(byTestId('chat-header-terminal')).not.toBeNull();

    await setWidth(480);
    expect(byTestId('chat-header-terminal')).toBeNull();
    expect(await openMore()).toEqual(['consolidation', ...ROOMY_FOLD, 'terminal', ...ALWAYS]);
    document.body.querySelector<HTMLElement>('[data-action="terminal"]')!.click();
    await flush();
    expect(wrapper.emitted('action')).toEqual([['terminal' satisfies HeaderAction]]);
  });

  it('follows the panel as it is resized', async () => {
    await mountHeader(480);
    expect(byTestId('chat-header-tools')).toBeNull();

    await setWidth(900);

    expect(byTestId('chat-header-tools')).not.toBeNull();
    expect(byTestId('chat-header')?.dataset.width).toBe('wide');
  });

  it('runs the folded item the user picks', async () => {
    const wrapper = await mountHeader(480);
    await openMore();

    document.body.querySelector<HTMLElement>('[data-action="memory"]')!.click();
    await flush();

    expect(wrapper.emitted('action')).toEqual([['memory' satisfies HeaderAction]]);
  });

  it('keeps MCP and Tools closed while a turn runs, in the header and in More', async () => {
    useUIStore().setProcessing(true);
    await mountHeader(820);
    expect((byTestId('chat-header-mcp') as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId('chat-header-tools') as HTMLButtonElement).disabled).toBe(true);

    await setWidth(480);
    await openMore();
    expect(document.body.querySelector('[data-action="mcp"]')?.hasAttribute('data-disabled')).toBe(true);
  });

  it('names every icon button', async () => {
    await mountHeader(820);

    const unnamed = [...document.body.querySelectorAll<HTMLElement>('[data-testid="chat-header"] button')].filter(
      (button) => !button.getAttribute('aria-label') && !button.textContent?.trim(),
    );
    expect(unnamed).toEqual([]);
  });
});

describe('ChatHeader per host', () => {
  it('offers session history and the gear in VS Code', async () => {
    useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES });
    const wrapper = await mountHeader(820);

    expect(byTestId('history-slot')).not.toBeNull();
    byTestId('chat-settings-button')!.click();
    expect(wrapper.emitted('action')).toEqual([['settings']]);
  });

  it('leaves the gear to the desktop title bar', async () => {
    useSettingsStore().setHostCapabilities(DESKTOP);
    await mountHeader(820);

    expect(byTestId('chat-settings-button')).toBeNull();
  });
});

describe('ChatHeader folder and branch', () => {
  it('shows the panel folder branch in mono, left to right', async () => {
    useSettingsStore().setWorkspaceFolders([APP], APP.key, APP.key);
    await mountHeader(820);

    const branch = byTestId('chat-header-branch');
    expect(branch?.textContent?.trim()).toBe('main');
    expect(branch?.getAttribute('dir')).toBe('ltr');
    expect(branch?.className).toContain('font-mono');
    expect(byTestId('chat-header-folder')?.textContent?.trim()).toBe('app');
  });

  it('hides the branch for a folder outside git', async () => {
    useSettingsStore().setWorkspaceFolders([API], API.key, API.key);
    await mountHeader(820);

    expect(byTestId('chat-header-folder')?.textContent?.trim()).toBe('api');
    expect(byTestId('chat-header-branch')).toBeNull();
  });

  it('follows a checkout without a reload', async () => {
    const settings = useSettingsStore();
    settings.setWorkspaceFolders([APP], APP.key, APP.key);
    await mountHeader(820);

    settings.setWorkspaceFolders([{ ...APP, branch: 'feature/x' }], APP.key, APP.key);
    await nextTick();

    expect(byTestId('chat-header-branch')?.textContent?.trim()).toBe('feature/x');
  });

  it('makes the folder a picker with two folders in VS Code, at every width', async () => {
    useSettingsStore().setWorkspaceFolders([APP, API], APP.key, APP.key);
    await mountHeader(480);

    expect(byTestId('workspace-folder-chip')?.getAttribute('aria-haspopup')).toBe('menu');
    expect(byTestId('chat-header-folder')).toBeNull();
  });

  it('keeps the folder plain text on desktop with two projects open', async () => {
    const settings = useSettingsStore();
    settings.setHostCapabilities(DESKTOP);
    settings.setWorkspaceFolders([APP, API], APP.key, APP.key);
    await mountHeader(820);

    expect(byTestId('workspace-folder-chip')).toBeNull();
    expect(byTestId('chat-header-folder')?.textContent?.trim()).toBe('app');
  });
});

describe('ChatHeader star', () => {
  // the desktop panel preload's star relay: main's state, heard at once, and the button's toggle
  function stubStarBridge(initial: { starred: boolean } | null): { publish: (star: { starred: boolean } | null) => void; toggles: () => number } {
    let listener: ((star: { starred: boolean } | null) => void) | undefined;
    let toggles = 0;
    vi.stubGlobal('damoclesBridge', {
      getOffline: () => undefined,
      onStar: (next: (star: { starred: boolean } | null) => void) => {
        listener = next;
        next(initial);
        return () => {
          listener = undefined;
        };
      },
      toggleStar: () => {
        toggles++;
      },
    });
    return { publish: (star) => listener?.(star), toggles: () => toggles };
  }

  it('shows no star without the desktop bridge, as in VS Code', async () => {
    await mountHeader(820);

    expect(byTestId('chat-header-star')).toBeNull();
  });

  it('shows the star main publishes at the row end, pressed while starred, and asks main to toggle it', async () => {
    useSettingsStore().setHostCapabilities(DESKTOP);
    const bridge = stubStarBridge({ starred: false });
    await mountHeader(820);

    const star = byTestId('chat-header-star')!;
    expect(star.getAttribute('aria-pressed')).toBe('false');
    expect(star.getAttribute('aria-label')).toBe('Star chat');
    expect(star.parentElement?.lastElementChild).toBe(star);
    star.click();
    expect(bridge.toggles()).toBe(1);
    // main is the publisher: the click alone never presses it
    await nextTick();
    expect(star.getAttribute('aria-pressed')).toBe('false');

    bridge.publish({ starred: true });
    await nextTick();
    expect(byTestId('chat-header-star')?.getAttribute('aria-pressed')).toBe('true');
    // WAI-ARIA APG toggle button: the name stays while the pressed state changes; only the tooltip names the action
    expect(byTestId('chat-header-star')?.getAttribute('aria-label')).toBe('Star chat');
    expect(byTestId('chat-header-star')?.getAttribute('title')).toBe('Unstar chat');
  });

  it('hides the star for a chat main cannot star yet', async () => {
    useSettingsStore().setHostCapabilities(DESKTOP);
    const bridge = stubStarBridge(null);
    await mountHeader(820);
    expect(byTestId('chat-header-star')).toBeNull();

    bridge.publish({ starred: false });
    await nextTick();
    expect(byTestId('chat-header-star')).not.toBeNull();
  });
});

describe('ChatHeader branch line (D21)', () => {
  it('shows a worktree chat\'s branch as a quiet line under the title, keeping its menu', async () => {
    useSettingsStore().setHostCapabilities(DESKTOP);
    useUIStore().worktree = { phase: 'ready', place: 'worktree', canHandOff: true, branch: 'damocles/fix-login', baseBranch: 'main', projectName: 'app' };
    await mountHeader(820);

    const line = byTestId('chat-header-worktree')!;
    expect(byTestId('chat-header-place')?.contains(line)).toBe(true);
    expect(byTestId('chat-header-worktree-label')?.textContent).toBe('fix-login');
    expect(line.className).toContain('font-mono');
    expect(line.className).not.toMatch(/\bbg-|rounded-full/);
    expect(line.getAttribute('aria-haspopup')).toBe('menu');
  });
});

describe('the chat review counter (D60)', () => {
  const changes = { added: 12, removed: 3, files: 2 };

  it('shows +N −M only where the host can open the review tab, and only once the chat changed a file', async () => {
    useUIStore().chatChanges = changes;
    await mountHeader(800);
    expect(byTestId('chat-header-changes')).toBeNull();

    useSettingsStore().setHostCapabilities({ ...DESKTOP, chatReview: true });
    await nextTick();
    expect(byTestId('chat-header-changes-added')?.textContent).toBe('12');
    expect(byTestId('chat-header-changes-removed')?.textContent).toBe('3');
    expect(byTestId('chat-header-changes')?.getAttribute('title')).toBe("Review this chat's changes (2 files)");

    useUIStore().chatChanges = { added: 0, removed: 0, files: 0 };
    await nextTick();
    await flush();
    expect(byTestId('chat-header-changes')).toBeNull();
  });

  it('folds into More below 560px and asks the host to open the tab', async () => {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, chatReview: true });
    useUIStore().chatChanges = changes;
    const wrapper = await mountHeader(500);
    expect(byTestId('chat-header-changes')).toBeNull();
    expect(await openMore()).toContain('reviewChanges');
    const item = document.body.querySelector<HTMLElement>('[data-action="reviewChanges"]')!;
    expect(item.textContent).toContain('+12 −3');
    item.click();
    await flush();
    expect(wrapper.emitted('action')?.at(-1)).toEqual(['reviewChanges' satisfies HeaderAction]);
  });
});

describe('ChatHeader Hand off (D61)', () => {
  it('keeps Hand off as an icon down to 400px and folds it into More below, so the narrowest header still fits', async () => {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, worktrees: true });
    useUIStore().worktree = { phase: 'none', place: 'project', canHandOff: true };
    await mountHeader(480);
    expect(byTestId('chat-header-hand-off')).not.toBeNull();

    await setWidth(360);
    await flush();
    expect(byTestId('chat-header-hand-off')).toBeNull();
    expect(await openMore()).toContain('handOff');
    expect(document.body.querySelector('[data-action="handOff"]')?.textContent).toContain('Move to a worktree');
  });

  it('says in the folded item why Hand off is unavailable, since a disabled item shows no tooltip', async () => {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, worktrees: true });
    useUIStore().worktree = { phase: 'none', place: 'project', canHandOff: false };
    await mountHeader(360);
    await openMore();
    const item = document.body.querySelector<HTMLElement>('[data-action="handOff"]')!;

    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.querySelector('[data-testid="hand-off-disabled-reason"]')?.textContent).toBe('Hand off is available while the chat is idle');
    expect(item.hasAttribute('title')).toBe(false);
  });

  it('dims an unavailable move\'s label and icon but never its reason, in the folded item and the Hand off menu, so the reason keeps its contrast', async () => {
    // Every class from the reason up to its menu item: none may lower the opacity the reason is drawn at.
    const dimmingAbove = (reason: Element): string[] => {
      const found: string[] = [];
      for (let node: Element | null = reason; node && node.getAttribute('role') !== 'menu'; node = node.parentElement) {
        found.push(...[...node.classList].filter((name) => /^(data-disabled:)?opacity-(?!100\b)/.test(name)));
      }
      return found;
    };
    useSettingsStore().setHostCapabilities({ ...DESKTOP, worktrees: true });
    useUIStore().worktree = { phase: 'none', place: 'project', canHandOff: false };
    await mountHeader(360);
    await openMore();
    const folded = document.body.querySelector<HTMLElement>('[data-action="handOff"]')!;
    expect(dimmingAbove(folded.querySelector('[data-testid="hand-off-disabled-reason"]')!)).toEqual([]);
    expect(folded.querySelector('span.truncate')?.classList.contains('opacity-50')).toBe(true);

    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    await mountHeader(800);
    const trigger = byTestId('chat-header-hand-off')!;
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    const move = byTestId('hand-off-move')!;
    expect(dimmingAbove(move.querySelector('[data-testid="hand-off-disabled-reason"]')!)).toEqual([]);
    expect(move.querySelector('svg')?.classList.contains('opacity-50')).toBe(true);
  });

  it('shows no reason on the folded item while Hand off is available', async () => {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, worktrees: true });
    useUIStore().worktree = { phase: 'none', place: 'project', canHandOff: true };
    await mountHeader(360);
    await openMore();

    expect(document.body.querySelector('[data-testid="hand-off-disabled-reason"]')).toBeNull();
  });

  it('labels a group with where the chat works now, holding the move, so the menu has only menu roles', async () => {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, worktrees: true });
    useUIStore().worktree = { phase: 'ready', place: 'worktree', canHandOff: true, branch: 'damocles/fix-login', projectName: 'app' };
    await mountHeader(800);
    const trigger = byTestId('chat-header-hand-off')!;
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    const menu = byTestId('hand-off-menu')!;
    const group = menu.querySelector<HTMLElement>('[role="group"]')!;
    const label = document.getElementById(group.getAttribute('aria-labelledby') ?? '');

    expect(label?.textContent?.replace(/\s+/g, ' ')).toContain('This chat works in');
    expect(label?.querySelector('[data-testid="hand-off-current"]')?.textContent).toContain('damocles/fix-login');
    expect(group.querySelector('[role="menuitem"][data-testid="hand-off-move"]')).not.toBeNull();
    expect([...menu.children].map((child) => child.getAttribute('role'))).toEqual(['group']);
  });
});

describe('the pinned prompt kept hidden', () => {
  const PINNED = { id: 'u1', role: 'user' as const, content: 'Rate-limit the login route', timestamp: 0 };

  it('offers it in the header row, so nothing covers a message, with its preview in a tooltip the keyboard reaches', async () => {
    const wrapper = mount(ChatHeader, { attachTo: document.body, global: { plugins: [i18n] }, props: { pinnedPrompt: PINNED } });
    mounted.push(wrapper);
    await setWidth(800);
    const button = byTestId('chat-header-pinned')!;
    expect(button.getAttribute('aria-label')).toBe('Show pinned user-message header');
    button.focus();
    button.dispatchEvent(new FocusEvent('focus'));
    await flush();
    await flush();
    const tooltip = byTestId('chat-header-pinned-tooltip');
    expect(tooltip?.textContent).toContain('Show pinned header');
    expect(tooltip?.textContent).toContain('Rate-limit the login route');
    button.click();
    expect(wrapper.emitted('restorePin')).toHaveLength(1);
    await wrapper.setProps({ pinnedPrompt: null });
    await flush();
    expect(byTestId('chat-header-pinned')).toBeNull();
  });
});

describe('the Artifacts button', () => {
  function artifacts(enabled: boolean): void {
    useSettingsStore().setHostCapabilities({ ...DESKTOP, artifacts: true });
    useSettingsStore().setToolsSnapshot({ groups: [{ group: 'artifacts', enabled, available: true }], tools: [] });
    useArtifactsStore().setList({ projectName: 'acme-web', rows: [{ artifactId: 'c.a', title: 'A', chatId: 'c', createdAt: 0, updatedAt: 0 }] });
  }

  it('shows "Artifacts <count>" at every width, its word only where the header is roomy', async () => {
    artifacts(true);
    await mountHeader(800);
    expect(byTestId('chat-header-artifacts')?.getAttribute('aria-label')).toBe('Artifacts 1');
    expect(byTestId('chat-header-artifacts')?.textContent).toContain('Artifacts');
    await setWidth(390);
    expect(byTestId('chat-header-artifacts')?.getAttribute('aria-label')).toBe('Artifacts 1');
    expect(byTestId('chat-header-artifacts')?.textContent?.trim()).toBe('1');
  });

  it('folds into More below 15rem, where its item opens the same panel and Escape gives focus back to More', async () => {
    artifacts(true);
    await mountHeader(250);
    expect(byTestId('chat-header-artifacts')).not.toBeNull();

    await setWidth(230);
    expect(byTestId('chat-header-artifacts')).toBeNull();
    expect(await openMore()).toContain('artifacts');
    const item = document.body.querySelector<HTMLElement>('[data-action="artifacts"]')!;
    expect(item.getAttribute('aria-label')).toBe('Artifacts 1');
    expect([...item.querySelectorAll('span')].map((span) => span.textContent?.trim())).toEqual(['Artifacts', '1']);
    expect(item.getAttribute('aria-haspopup')).toBe('dialog');
    item.click();
    await flush();
    await flush();

    const panel = byTestId('artifact-gallery-panel')!;
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-label')).toBe('Artifacts in acme-web');
    expect(document.activeElement).toBe(byTestId('artifact-gallery-search'));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    expect(byTestId('artifact-gallery-panel')).toBeNull();
    expect(document.activeElement).toBe(byTestId('chat-header-more'));
  });

  it('asks core for the list when the setting turns on and on each chat switch, and never while off', async () => {
    const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();
    const posted: { type: string }[] = [];
    vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as { type: string }));
    const asks = () => posted.filter((message) => message.type === 'requestArtifactList').length;
    artifacts(false);
    await mountHeader(800);
    useSessionStore().setSelectedSession('chat-1');
    await nextTick();
    expect(asks()).toBe(0);
    useSettingsStore().setToolsSnapshot({ groups: [{ group: 'artifacts', enabled: true, available: true }], tools: [] });
    await nextTick();
    expect(asks()).toBe(1);
    useSessionStore().setSelectedSession('chat-2');
    await nextTick();
    expect(asks()).toBe(2);
    vi.restoreAllMocks();
  });

  it('hides while the setting is off or the host has no artifacts', async () => {
    artifacts(false);
    await mountHeader(800);
    expect(byTestId('chat-header-artifacts')).toBeNull();
    useSettingsStore().setHostCapabilities(DESKTOP);
    useSettingsStore().setToolsSnapshot({ groups: [{ group: 'artifacts', enabled: true, available: true }], tools: [] });
    await nextTick();
    expect(byTestId('chat-header-artifacts')).toBeNull();
  });
});
