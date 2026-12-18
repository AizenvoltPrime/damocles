// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { computed, shallowRef } from 'vue';
import { KEEP_CHANGES_MS } from '@shared/themes/agent';
import { canonicalHostColor } from '@shared/host-colors';
import { BUILTIN_PALETTES } from '@shared/themes/builtin';
import { AA, checkPalette, contrastPairs } from '@shared/themes/contrast';
import type { ShellWallpaper } from '@shared/themes/wallpapers';
import type { ShellEditorTab, ShellHost, ShellProject, ShellStarredChat, ShellState } from '../../preload/shell-channels';
import type { TerminalGroupInfo, TerminalInfo } from '../../preload/terminal-channels';
import App from '../App.vue';
import Breadcrumbs from '../editor/Breadcrumbs.vue';
import EditorTabs from '../editor/EditorTabs.vue';
import TerminalList from '../terminal/TerminalList.vue';
import TerminalPane from '../layout/TerminalPane.vue';
import { createEditorStore, EDITOR_STORE } from '../editor/editor-store';
import { createScmStore, SCM_STORE } from '../scm/scm-store';
import { createTerminalStore, TERMINAL_STORE, type TerminalStore } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { EDITOR_STATE, FakeResizeObserver, STATE, TERMINAL_STATE, fakeShellApi } from './fakes';
import { installVisibilityObserver, type FakeVisibility } from '../../../webview/__tests__/visibility-observer';

// Theme CSS reaches only [data-theme-scope] roots and stops at [data-trusted] and [data-trusted-mark]; a trusted part of
// the shell under a scope root, or a scope root inside one, would let a theme restyle or hide it.

const mounted: VueWrapper[] = [];
let visibility: FakeVisibility;
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  visibility = installVisibilityObserver();
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function crossings(root: ParentNode): string[] {
  const found: string[] = [];
  for (const trusted of root.querySelectorAll('[data-trusted]')) {
    if (trusted.parentElement?.closest('[data-theme-scope]')) found.push(`trusted under scope: ${trusted.outerHTML.slice(0, 120)}`);
  }
  for (const scope of root.querySelectorAll('[data-theme-scope]')) {
    if (scope.closest('[data-trusted]')) found.push(`scope inside trusted: ${scope.outerHTML.slice(0, 120)}`);
  }
  return found;
}

const PROD = { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1', color: 'danger' } as const;
const HOST: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', color: 'danger', connection: 'connected', signInNeeded: false };
const REMOTE: ShellProject = { ...STATE.projects[0]!, key: 'r1', name: 'api', fsPath: '/srv/api', authority: PROD, platform: 'linux', trusted: false };

// The window with everything trusted it can show at once: a remote project's stripe and host chip, the window controls,
// the three theme banners, the screenshot notice and the editor dock's peek bar, beside grouped projects with a host dot and an Untrusted badge.
const { selectedChat: _noChat, ...WITHOUT_CHAT } = STATE;
const SHOWN: ShellState = {
  ...WITHOUT_CHAT,
  projects: [...STATE.projects, REMOTE],
  hosts: [HOST],
  selected: { projectKey: 'r1' },
  chatViewShown: false,
  projectsView: 'grouped',
  projectGroups: { order: ['local', 'ssh+h1'], collapsed: [] },
  safeStart: { reason: 'launch' },
  keepChanges: { phase: 'counting', endsAt: Date.now() + KEEP_CHANGES_MS, durationMs: KEEP_CHANGES_MS, chatTitle: 'Warmer', change: { kind: 'create', theme: 'Amber', picked: ['dark'] }, previousName: 'Bleach', changeCount: 1 },
  themeProposal: { promptId: 'tc-1', chatTitle: 'Warmer' },
  screenshotNotice: { id: 'sn-1', chat: 'Warmer', origin: 'local' },
  dockPeek: true,
};

describe('the shell window', () => {
  it('keeps the title bar\'s trusted parts, the banners and the peek bar out of every scope root', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const trusted = ['title-bar-stripe', 'title-bar-host', 'window-controls', 'safe-start-banner', 'keep-changes-banner', 'show-in-window-strip', 'screenshot-notice', 'theme-dock-peek'];
    for (const testId of trusted) {
      expect(document.querySelector(`[data-testid="${testId}"]`)?.hasAttribute('data-trusted'), testId).toBe(true);
    }
    expect(crossings(document)).toEqual([]);
  });

  // IntersectionObserver v2 calls an element covered when anything paints over it, a later sibling's shadow included, and a
  // fade never shows on a root whose opacity is pinned; the runtime check cannot run here, so the classes are held to the rule.
  it('gives no strip whose visibility is checked a shadow, and no trusted root a fade', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { transition: false } }, attachTo: document.body }));
    await flushPromises();

    const checked = visibility.observed().map((element) => element.getAttribute('data-testid'));
    expect(checked).toEqual(expect.arrayContaining(['safe-start-banner', 'keep-changes-banner', 'show-in-window-strip', 'screenshot-notice', 'theme-dock-peek']));
    for (const element of visibility.observed()) expect(element.className, element.getAttribute('data-testid') ?? '').not.toMatch(/(^|[\s:])shadow-/);
    for (const trusted of document.querySelectorAll('[data-trusted]')) expect(trusted.className, trusted.getAttribute('data-testid') ?? '').not.toMatch(/d-fade|o-fade-out|opacity-/);
    expect(document.querySelector('[data-testid="window-close"]')!.className).not.toMatch(/opacity-/);
  });

  // A gated strip must fit the window whole, so the one part of it with no fixed size scrolls inside a bounded box.
  it('bounds the text of every banner, so each fits the window however long a name is', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    for (const testId of ['safe-start-banner', 'keep-changes-banner', 'show-in-window-strip', 'screenshot-notice']) {
      const text = document.querySelector(`[data-testid="${testId}"] > div > p`)!;
      expect(text.classList.contains('max-h-18'), testId).toBe(true);
      expect(text.classList.contains('overflow-y-auto'), testId).toBe(true);
    }
  });

  // In flow the note added a row to a one-row strip, which moved its controls and every strip under it.
  it('holds each strip\'s checking note in a live region from the start, laid over the strip\'s text so that it moves no control', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    const strips = ['safe-start-banner', 'keep-changes-banner', 'show-in-window-strip', 'screenshot-notice', 'theme-dock-peek'];
    const region = (testId: string): HTMLElement => {
      const regions = [...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"] p[role="status"]`)].filter((candidate) => candidate.classList.contains('absolute'));
      expect(regions, testId).toHaveLength(1);
      return regions[0]!;
    };

    const held = strips.map(region);
    for (const [index, note] of held.entries()) {
      const testId = strips[index]!;
      expect(note.textContent, testId).toBe('');
      expect([...note.classList], testId).toEqual(expect.arrayContaining(['pointer-events-none', 'absolute', 'inset-0']));
      const cell = note.parentElement!;
      expect(cell.classList.contains('relative'), testId).toBe(true);
      expect(cell.parentElement?.dataset.testid, testId).toBe(testId);
      expect(cell.querySelector('button'), testId).toBeNull();
    }

    visibility.report(false);
    await new Promise((resolve) => setTimeout(resolve, 550));
    await flushPromises();
    for (const [index, testId] of strips.entries()) {
      expect(region(testId), testId).toBe(held[index]);
      expect(region(testId).querySelector('[data-testid="trusted-checking"]')?.textContent, testId).toBe('This card must be fully visible before you can answer. Scroll it into view or move what covers it.');
    }
  });

  it('sends each banner\'s button to its own request, and none while the banner is covered', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    const click = (selector: string): void => document.querySelector<HTMLElement>(selector)!.click();
    const presses = ['[data-testid="safe-start-use-mine"]', '[data-testid="safe-start-banner"] button:nth-of-type(2)', '[data-testid="keep-changes-keep"]', '[data-testid="keep-changes-revert"]', '[data-testid="show-in-window-stop"]', '[data-testid="screenshot-notice-revoke"]', '[data-testid="theme-dock-peek"] button'];
    const requests = [api.useMyTheme, api.openSettings, api.keepThemeChanges, api.revertThemeChanges, api.stopShowingProposal, api.revokeScreenshotGrant, api.endThemeDockPeek];

    visibility.report(false);
    await flushPromises();
    for (const selector of presses) click(selector);
    for (const request of requests) expect(request).not.toHaveBeenCalled();

    visibility.report(true);
    await flushPromises();
    for (const selector of presses) click(selector);
    for (const request of requests) expect(request).toHaveBeenCalledTimes(1);
    expect(api.openSettings).toHaveBeenCalledWith('appearance');
    expect(api.revokeScreenshotGrant).toHaveBeenCalledWith('sn-1');
  });

  // Dismiss decides nothing, so it acts while the notice is covered; Revoke names the notice main published.
  it('dismisses the screenshot notice by its id while it is covered', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    visibility.report(false);
    await flushPromises();
    document.querySelector<HTMLElement>('[data-testid="screenshot-notice-dismiss"]')!.click();
    expect(api.dismissScreenshotNotice).toHaveBeenCalledWith('sn-1');
    expect(api.revokeScreenshotGrant).not.toHaveBeenCalled();
  });

  it('ends the dock\'s peek on Escape pressed on its bar only, and not while the bar is covered', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    const escape = (target: Element): boolean => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const back = document.querySelector('[data-testid="theme-dock-peek"] button')!;
    expect(back.hasAttribute('aria-pressed')).toBe(false);

    escape(document.querySelector('[data-testid="quick-open-box"]')!);
    escape(document.body);
    expect(api.endThemeDockPeek).not.toHaveBeenCalled();

    visibility.report(false);
    await flushPromises();
    escape(back);
    expect(api.endThemeDockPeek).not.toHaveBeenCalled();

    visibility.report(true);
    await flushPromises();
    expect(escape(back)).toBe(false);
    expect(api.endThemeDockPeek).toHaveBeenCalledTimes(1);
  });

  it('paints nothing on the theme dock\'s slot, which main\'s own view covers', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...STATE, dockInset: 26 })) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    const slot = document.querySelector('[data-testid="theme-dock-slot"]')!;
    expect([...slot.classList].filter((name) => /(^|:)bg-/.test(name))).toEqual([]);
    expect(slot.classList.contains('absolute')).toBe(true);
  });

  it('fades the breadcrumb\'s chat crumb in through a motion.css class, never an arbitrary animation', async () => {
    const source = await import('../components/TitleBar.vue?raw');
    expect(source.default).toContain('enter-active-class="d-fade-in"');
    expect(source.default).not.toMatch(/animate-\[/);
  });

  // The title bar is a wallpaper panel whose own background is see-through under a wallpaper; trusted text there needs an
  // opaque trusted surface of its own. A pane override must be opaque and its text is checked, so the trusted one always is.
  it('paints each trusted title bar control on the trusted --d-pane-titlebar, opaque without a title bar wallpaper', async () => {
    const { color: _hostColor, ...plainHost } = HOST;
    const { color: _authorityColor, ...plainAuthority } = PROD;
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...SHOWN, hosts: [plainHost], projects: [...STATE.projects, { ...REMOTE, authority: plainAuthority }] })) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const titleBar = document.querySelector('[data-testid="title-bar"]')!;
    expect(titleBar.getAttribute('data-wallpaper-panel')).toBe('titlebar');
    const host = titleBar.querySelector('[data-testid="title-bar-host"]')!;
    const controls = titleBar.querySelector<HTMLElement>('[data-testid="window-controls"]')!;
    expect(host.hasAttribute('data-trusted')).toBe(true);
    expect(host.classList.contains('bg-(--d-pane-titlebar)')).toBe(true);
    expect(controls.hasAttribute('data-trusted')).toBe(true);
    expect(controls.classList.contains('bg-[rgb(from_var(--d-pane-titlebar)_r_g_b/var(--backdrop-alpha))]')).toBe(true);
    expect(controls.style.getPropertyValue('--backdrop-alpha')).toBe('1');
    // the host name is --d-text, the glyphs --d-muted, an offline dot --d-faint and the update tag --d-warning-text, each held at AA there
    expect(titleBar.querySelector('[data-testid="title-bar-host-name"]')!.classList.contains('text-(--d-text)')).toBe(true);
    const onTitleBar = contrastPairs('dark').filter((pair) => 'token' in pair.bg && pair.bg.token === '--d-pane-titlebar' && pair.min === AA).map((pair) => pair.fg);
    expect(onTitleBar).toEqual(expect.arrayContaining(['--d-text', '--d-muted', '--d-faint', '--d-warning-text']));
    expect(checkPalette(BUILTIN_PALETTES.dark, 'dark').filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(checkPalette({ ...BUILTIN_PALETTES.dark, '--d-pane-titlebar': `${BUILTIN_PALETTES.dark['--d-panel']!.slice(0, 7)}00` }, 'dark')).toContainEqual(expect.objectContaining({ rule: 'format', fg: '--d-pane-titlebar', severity: 'error' }));
  });

  it('paints the window controls\' backdrop at the alpha main gives the title bar region; the host chip stays opaque', async () => {
    const region = { panel: 'titlebar', asset: 'a'.repeat(64), fit: 'fill', dim: 0.4, blur: 0, url: 'app://damocles/theme-blob/a', width: 2400, height: 1600 } as const;
    const backdrops = async (wallpapers: readonly ShellWallpaper[]): Promise<{ controls: string; host: boolean }> => {
      const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...SHOWN, hosts: [HOST], projects: [...STATE.projects, REMOTE], wallpapers })) });
      const wrapper = mount(App, { props: { api }, global: { plugins: [shellI18n], stubs: { WallpaperLayer: true } }, attachTo: document.body });
      mounted.push(wrapper);
      await flushPromises();
      return {
        controls: wrapper.get<HTMLElement>('[data-testid="window-controls"]').element.style.getPropertyValue('--backdrop-alpha'),
        host: wrapper.get('[data-testid="title-bar-host"]').classes().includes('bg-(--d-pane-titlebar)'),
      };
    };
    expect(await backdrops([region])).toEqual({ controls: '1', host: true });
    expect(await backdrops([{ ...region, panel: 'sidebar', trustedBackdrop: 0.2 }])).toEqual({ controls: '1', host: true });
    expect(await backdrops([{ ...region, trustedBackdrop: 0.37 }])).toEqual({ controls: '0.37', host: true });
  });

  it('presses a window control onto an opaque --d-pane-titlebar, whatever the backdrop\'s alpha', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    const wrapper = mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();
    for (const testId of ['window-minimize', 'window-maximize']) {
      expect(wrapper.get(`[data-testid="${testId}"]`).classes(), testId).toContain('active:[background:linear-gradient(var(--d-border2),var(--d-border2))_var(--d-pane-titlebar)]');
    }
    expect(wrapper.get('[data-testid="window-close"]').classes()).toContain('active:bg-(--d-danger-press)');
  });

  it('scopes the title bar\'s brand and breadcrumb, the rail\'s list, the chat list and every tool pane body, never their chrome', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const titleBar = document.querySelector('[data-testid="title-bar"]')!;
    const titleScopes = [...titleBar.querySelectorAll('[data-theme-scope]')];
    expect(titleScopes.map((scope) => scope.getAttribute('data-theme-scope'))).toEqual(['titlebar', 'titlebar']);
    expect(titleScopes[0]!.querySelector('[data-testid="app-menu"]')).not.toBeNull();
    expect(titleScopes[1]!.getAttribute('data-testid')).toBe('breadcrumb');
    // each sits in an unscoped box that clips it to the bar, and nothing a theme can resize is exempt from window dragging
    for (const scope of titleScopes) {
      expect(scope.parentElement!.classList.contains('overflow-clip')).toBe(true);
      expect(scope.parentElement!.closest('[data-theme-scope]')).toBeNull();
      expect(scope.classList.contains('title-bar-control')).toBe(false);
      expect(scope.querySelector('.title-bar-control')).toBeNull();
    }
    const brand = titleBar.querySelector('[data-testid="title-bar-brand"]')!;
    expect(brand).toBe(titleScopes[0]!.parentElement);
    expect(brand.classList.contains('title-bar-control')).toBe(true);
    expect(brand.classList.contains('max-w-40')).toBe(true);

    // the rail's list and the chat list's body, one scope each, never the rail foot, the project header or the list bar
    for (const part of ['sidebar-projects', 'sidebar-chats']) {
      const scopes = [...document.querySelectorAll(`[data-testid="${part}"] [data-theme-scope]`)];
      expect(scopes.map((scope) => scope.getAttribute('data-theme-scope')), part).toEqual(['sidebar']);
      expect(scopes[0]!.querySelector('[role="listbox"]'), part).not.toBeNull();
    }
    for (const chrome of ['add-project', 'connect-host', 'project-header', 'chats-list-bar']) expect(document.querySelector(`[data-testid="${chrome}"]`)!.closest('[data-theme-scope]'), chrome).toBeNull();
    // every tool pane in the dock, the ones it does not show included
    const panes = [...document.querySelectorAll('section.tool-pane')];
    expect(panes.map((pane) => pane.getAttribute('data-dock-tool'))).toEqual(['files', 'scm', 'graph', 'repos', 'search']);
    for (const pane of panes) {
      const scopes = [...pane.querySelectorAll('[data-theme-scope]')];
      expect(scopes.map((scope) => scope.getAttribute('data-theme-scope')), pane.getAttribute('data-dock-tool') ?? '').toEqual(['sidebar']);
      expect(pane.querySelector('[data-testid="sidebar-section-header"]')!.closest('[data-theme-scope]')).toBeNull();
    }
    // the dock's tab strip is chrome, outside every scope
    expect(document.querySelector('[data-testid="tools-dock-tabs"]')!.closest('[data-theme-scope]')).toBeNull();
  });

  // the strip shares the chat pane with no trusted UI, and chatChrome paints only, so nothing themed in it moves the chat view
  it('scopes the starred strip as one chatChrome root, holding no safety mark or trusted UI, under no other root', async () => {
    const starred: ShellStarredChat[] = [{ id: 'c1', projectKey: 'p1', title: 'Fix login' }, { id: 'c2', projectKey: 'p2', title: 'Deploy', offline: true }];
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...STATE, starred })) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const strip = document.querySelector('[data-testid="starred-tabs"]')!;
    expect(strip.getAttribute('data-theme-scope')).toBe('chatChrome');
    expect(strip.hasAttribute('data-theme-scope-paint')).toBe(false);
    expect(strip.parentElement!.closest('[data-theme-scope]')).toBeNull();
    expect(strip.querySelectorAll('[data-theme-scope], [data-trusted], [data-trusted-mark]')).toHaveLength(0);
    expect(strip.querySelectorAll('[data-starred-tab]')).toHaveLength(2);
    expect(crossings(document)).toEqual([]);
  });

  it('marks a rail cap\'s host tint inside the sidebar\'s scope, and the project header\'s Untrusted badge, as safety marks', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => ({ ...SHOWN, hosts: [{ ...HOST, color: canonicalHostColor('#ff8000ff')! }] })) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const tint = document.querySelector('[data-testid="project-group-header"] .d-tone-custom')!;
    expect(tint.hasAttribute('data-trusted-mark')).toBe(true);
    expect(tint.closest('[data-theme-scope="sidebar"]')).not.toBeNull();
    const untrusted = document.querySelector('[data-testid="untrusted-badge"]')!;
    expect(untrusted.hasAttribute('data-trusted-mark')).toBe(true);
    expect(untrusted.closest('[data-testid="project-header"]')).not.toBeNull();
    expect(untrusted.closest('[data-theme-scope]')).toBeNull();
  });

  // A themed margin or padding in the 48px rail pushed a cap's host mark out of the rail's clip, under the work column.
  it('paints only theme paint in every scope root that holds a safety mark, so no themed size moves the mark', async () => {
    const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
    mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();

    const holding = [...document.querySelectorAll('[data-theme-scope]')].filter((root) => root.querySelector('[data-trusted-mark]') !== null);
    expect(holding.map((root) => root.closest('[data-testid]')?.getAttribute('data-testid'))).toEqual(['sidebar-projects']);
    for (const root of holding) expect(root.hasAttribute('data-theme-scope-paint')).toBe(true);
    // only the sidebar's CSS paints a paint-only root apart (sanitizeThemeCss)
    for (const root of document.querySelectorAll('[data-theme-scope-paint]')) expect(root.getAttribute('data-theme-scope')).toBe('sidebar');
  });

  // A mark paints at z-index 1 in its root; a themeable element stacked above that could cover it with a themed shadow.
  describe('stacks nothing a theme reaches above a safety mark', () => {
    // happy-dom lays nothing out, so a drag gets the boxes it moves over
    function layout(boxes: ReadonlyMap<Element, { top: number; height: number }>): void {
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const box = boxes.get(this) ?? { top: 0, height: 0 };
        return new DOMRect(0, box.top, 36, box.height);
      });
      vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    }
    const pointer = (type: string, clientY: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: 1, pointerId: 1, clientY });

    async function mountShown(): Promise<void> {
      const api = fakeShellApi([], { getState: vi.fn(async () => SHOWN) });
      mounted.push(mount(App, { props: { api }, global: { plugins: [shellI18n] }, attachTo: document.body }));
      await flushPromises();
    }

    it('in the rail at rest', async () => {
      await mountShown();
      expect(document.querySelectorAll('[data-testid="project-group-header"] [data-trusted-mark]')).toHaveLength(2);
      expect(raisedOverMarks()).toEqual([]);
    });

    it('while a group is dragged, whose root is a theme stop and whose neighbour slides aside', async () => {
      await mountShown();
      const group = (key: string) => document.querySelector(`[data-testid="project-group"][data-group="${key}"]`)!;
      layout(new Map([[group('local'), { top: 0, height: 120 }], [group('ssh+h1'), { top: 126, height: 80 }]]));
      document.querySelector('[data-testid="project-group-header"][data-group="ssh+h1"]')!.dispatchEvent(pointer('pointerdown', 140));
      window.dispatchEvent(pointer('pointermove', 20));
      await flushPromises();

      expect(group('ssh+h1').getAttribute('data-dragging')).toBe('true');
      expect(group('ssh+h1').hasAttribute('data-theme-stop')).toBe(true);
      expect(group('local').hasAttribute('data-theme-stop')).toBe(false);
      expect((group('local') as HTMLElement).style.transform).toBe('translateY(86px)');
      expect(raisedOverMarks()).toEqual([]);
    });

    it('while a project is dragged, which is a theme stop', async () => {
      await mountShown();
      const avatar = (key: string) => document.querySelector(`[data-project-key="${key}"]`)!;
      layout(new Map([[avatar('p1'), { top: 40, height: 36 }], [avatar('p2'), { top: 82, height: 36 }]]));
      avatar('p2').dispatchEvent(pointer('pointerdown', 100));
      window.dispatchEvent(pointer('pointermove', 45));
      await flushPromises();

      expect(avatar('p2').getAttribute('data-dragging')).toBe('true');
      expect(avatar('p2').hasAttribute('data-theme-stop')).toBe(true);
      expect((avatar('p1') as HTMLElement).style.transform).toBe('translateY(42px)');
      expect(raisedOverMarks()).toEqual([]);
    });
  });
});

/**
 * Each element of a scope root that holds a safety mark, outside every mark and theme stop, with a z-index class above the
 * mark's 1; a class whose variants include data-theme-stop applies only to a stop.
 */
function raisedOverMarks(): string[] {
  const holding = [...document.querySelectorAll('[data-theme-scope]')].filter((root) => root.querySelector('[data-trusted-mark]') !== null);
  return holding.flatMap((root) => [...root.querySelectorAll('*')].flatMap((element) => {
    const stop = element.closest('[data-trusted-mark], [data-theme-stop]');
    if (stop !== null && root.contains(stop)) return [];
    const raised = [...element.classList].filter((name) => {
      const parts = name.split(':');
      const level = /^z-(?:(\d+)|\[(\d+)\])$/.exec(parts.at(-1)!);
      return level !== null && Number(level[1] ?? level[2]) > 1 && !parts.slice(0, -1).includes('data-theme-stop');
    });
    return raised.length === 0 ? [] : [`${raised.join(' ')}: ${element.outerHTML.slice(0, 120)}`];
  }));
}

describe('the editor and terminal chrome', () => {
  it('scopes the editor tab strip and the breadcrumbs as editorChrome', async () => {
    const tab: ShellEditorTab = { id: 'a', kind: 'code', documentId: 'd-a', title: 'a.ts', projectKey: 'p1', relativePath: 'src/a.ts', displayPath: '/w/alpha/src/a.ts', dirty: false, readOnly: false, conflict: false };
    const api = fakeShellApi([], { getEditorState: vi.fn(async () => ({ ...EDITOR_STATE, tabs: [tab], activeTabId: tab.id })) });
    const store = createEditorStore(api);
    await store.start();
    const scm = createScmStore(api.scm);
    await scm.start();
    const tabs = mount(EditorTabs, { props: { api, closeShortcut: 'Ctrl+W', projects: [], hosts: [] }, global: { plugins: [shellI18n], provide: { [EDITOR_STORE]: store, [SCM_STORE]: scm, [TERMINAL_STORE as symbol]: createTerminalStore(api) } }, attachTo: document.body });
    mounted.push(tabs);
    const crumbs = mount(Breadcrumbs, { props: { tab, projectName: 'alpha' }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(crumbs);
    await flushPromises();

    expect(tabs.element.getAttribute('data-theme-scope')).toBe('editorChrome');
    expect(tabs.element.querySelector('[role="tablist"]')).not.toBeNull();
    expect(crumbs.element.getAttribute('data-theme-scope')).toBe('editorChrome');
    expect(crossings(document)).toEqual([]);
  });

  it('scopes the terminal list as terminalChrome, leaving its resize sash outside', () => {
    const info = (id: string): TerminalInfo => ({
      id, title: id, name: null, profileId: 'cmd', icon: 'cmd', customIcon: null, color: null, projectKey: 'p1', projectName: 'alpha', status: 'running', exitCode: null, description: null, running: null, integrated: false, restoring: false, windowsBuild: null, pathFlavor: 'posix', placement: 'panel',
    });
    const group = (id: string, paneIds: string[]): TerminalGroupInfo => ({ id, paneIds, activePaneId: paneIds[0]!, sizes: paneIds.map(() => 1 / paneIds.length) });
    const terminals = [info('t1'), info('t2')];
    const groups = [group('g1', ['t1']), group('g2', ['t2'])];
    const store = { renaming: shallowRef(null), startRename: vi.fn(), state: shallowRef({ ...TERMINAL_STATE, terminals, groups, activeId: 't1' }), moved: shallowRef(null), move: vi.fn() } as unknown as TerminalStore;
    const list = mount(TerminalList, {
      props: { api: fakeShellApi(), platform: 'win32', terminals, groups, activeId: 't1', splitShortcut: 'Ctrl+Shift+5', widthRem: 12, panelWidth: 1200 },
      global: { plugins: [shellI18n], provide: { [TERMINAL_STORE as symbol]: store } },
      attachTo: document.body,
    });
    mounted.push(list);

    const scope = list.get('[data-theme-scope]');
    expect(scope.attributes('data-theme-scope')).toBe('terminalChrome');
    expect(scope.attributes('role')).toBe('tablist');
    expect(list.get('[data-testid="terminal-list-sash"]').element.closest('[data-theme-scope]')).toBeNull();
  });

  // The header sizes the root, so nothing inside it changes the header's height or moves the actions.
  it('scopes the terminal header\'s heading and tab as terminalChrome, leaving the header, its grip and its actions outside', () => {
    const terminal: TerminalInfo = {
      id: 't1', title: 't1', name: null, profileId: 'cmd', icon: 'cmd', customIcon: null, color: null, projectKey: 'p1', projectName: 'alpha', status: 'running', exitCode: null, description: null, running: null, integrated: false, restoring: false, windowsBuild: null, pathFlavor: 'posix', placement: 'panel',
    };
    const state = shallowRef({ ...TERMINAL_STATE, terminals: [terminal], groups: [{ id: 'g1', paneIds: ['t1'], activePaneId: 't1', sizes: [1] }], activeId: 't1' });
    const store = { renaming: shallowRef(null), state, active: computed(() => terminal), requestFocus: vi.fn(), moved: shallowRef(null), move: vi.fn() } as unknown as TerminalStore;
    const pane = mount(TerminalPane, {
      props: { api: fakeShellApi(), state: STATE, maximized: false, hideShortcut: 'Ctrl+`' },
      global: { plugins: [shellI18n], provide: { [TERMINAL_STORE as symbol]: store }, stubs: { transition: true, TerminalPanel: true, PaneGrip: true } },
      attachTo: document.body,
    });
    mounted.push(pane);

    const header = pane.get('[data-testid="terminal-header"]').element;
    const scopes = [...header.querySelectorAll('[data-theme-scope]')];
    expect(scopes.map((scope) => scope.getAttribute('data-theme-scope'))).toEqual(['terminalChrome']);
    expect(header.hasAttribute('data-theme-scope')).toBe(false);
    expect(scopes[0]!.parentElement).toBe(header);
    expect(scopes[0]!.classList).toContain('flex-1');
    expect(scopes[0]!.classList).toContain('min-w-0');
    expect(header.classList).toContain('h-11.5');
    expect(scopes[0]!.querySelector('[data-testid="terminal-tab"]')).not.toBeNull();
    expect(header.querySelector('pane-grip-stub')!.closest('[data-theme-scope]')).toBeNull();
    for (const outside of ['terminal-new', 'terminal-split', 'terminal-maximize', 'terminal-hide']) {
      expect(pane.get(`[data-testid="${outside}"]`).element.closest('[data-theme-scope]'), outside).toBeNull();
    }
    expect(crossings(document)).toEqual([]);
  });
});
