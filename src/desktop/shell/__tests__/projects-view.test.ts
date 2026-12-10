// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { canonicalHostColor, HOST_TINT } from '@shared/host-colors';
import type { HostUpdate } from '@shared/host-update';
import type { ProjectsView, ShellHost, ShellProject, ShellProjectGroups } from '../../preload/shell-channels';
import { RailWithNotices } from './rail-with-notices';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, PAGE_PROVIDE, STATE, fakeShellApi, type FakeShellApi } from './fakes';

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const LOCAL = { kind: 'local', key: 'local', name: 'This computer' } as const;
const PROD = { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' } as const;
const STAGING = { kind: 'ssh', key: 'ssh+h2', hostId: 'h2', name: 'staging' } as const;

const project = (key: string, authority: ShellProject['authority'], extra: Partial<ShellProject> = {}): ShellProject => ({
  ...STATE.projects[0]!,
  key,
  name: key,
  fsPath: `/srv/${key}`,
  authority,
  connection: 'connected',
  running: 0,
  waiting: 0,
  ...extra,
});

// local and prod-1 projects interleaved in the one sidebar order
const PROJECTS = [project('a', LOCAL), project('x', PROD), project('b', LOCAL), project('y', PROD)];
const GROUPS: ShellProjectGroups = { order: ['local', 'ssh+h1'], collapsed: [] };

interface Options {
  view?: ProjectsView;
  projects?: readonly ShellProject[];
  groups?: ShellProjectGroups;
  hosts?: readonly ShellHost[];
  api?: FakeShellApi;
}

function mountRail(options: Options = {}): { wrapper: VueWrapper; api: FakeShellApi } {
  const api = options.api ?? fakeShellApi();
  const wrapper = mount(RailWithNotices, {
    props: {
      api,
      projects: options.projects ?? PROJECTS,
      selectedKey: 'a',
      hosts: options.hosts ?? [],
      view: options.view ?? 'grouped',
      groups: options.groups ?? GROUPS,
      platform: 'win32',
    },
    global: { provide: PAGE_PROVIDE, plugins: [shellI18n], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return { wrapper, api };
}

const list = (wrapper: VueWrapper) => wrapper.get('[role="listbox"]');
const activeOf = (wrapper: VueWrapper): Element | null => document.getElementById(list(wrapper).attributes('aria-activedescendant')!);
const cap = (wrapper: VueWrapper, group: string) => wrapper.get(`[data-testid="project-group-header"][data-group="${group}"]`);
const press = async (wrapper: VueWrapper, key: string, init: KeyboardEventInit = {}) => {
  await list(wrapper).trigger('keydown', { key, ...init });
  await flushPromises();
};
const menuLabels = (api: FakeShellApi): string[] => {
  const request = api.overlayRequests.at(-1);
  return request?.kind === 'menu' ? request.items.map((item) => (item.kind === 'item' ? `${item.label}${item.disabled ? ' (disabled)' : ''}` : '-')) : [];
};

describe('the rail view toggle', () => {
  it('is one button in the rail foot named for the other view, and a click sets the view main stores', async () => {
    const { wrapper, api } = mountRail({ view: 'flat' });
    const toggle = () => wrapper.get('[data-testid="projects-view"]');
    expect(wrapper.findAll('[data-testid="projects-view"]')).toHaveLength(1);
    expect(toggle().attributes('data-view')).toBe('flat');
    expect(toggle().attributes('aria-label')).toBe('View by Host');
    expect(toggle().attributes('title')).toBe('View by Host');
    expect(toggle().attributes('aria-pressed')).toBeUndefined();

    await toggle().trigger('click');
    expect(api.setProjectsView).toHaveBeenCalledWith('grouped');

    await wrapper.setProps({ view: 'grouped' });
    expect(toggle().attributes('data-view')).toBe('grouped');
    expect(toggle().attributes('aria-label')).toBe('View as List');
    await toggle().trigger('click');
    expect(api.setProjectsView).toHaveBeenLastCalledWith('flat');
  });

  it('names the action in Greek', () => {
    shellI18n.global.locale.value = 'el';
    const toggle = (view: ProjectsView) => mountRail({ view }).wrapper.get('[data-testid="projects-view"]');
    expect(toggle('flat').attributes('aria-label')).toBe('Προβολή ανά υπολογιστή');
    expect(toggle('grouped').attributes('aria-label')).toBe('Προβολή ως λίστα');
  });

  it('draws avatars with no caps in flat view, a remote avatar with its host\'s connection dot', () => {
    const { wrapper } = mountRail({ view: 'flat', projects: [...PROJECTS.slice(0, 3), project('y', PROD, { connection: 'offline' })] });
    expect(wrapper.find('[data-testid="project-group"]').exists()).toBe(false);
    expect(wrapper.findAll('[role="option"]').map((option) => option.attributes('data-project-key'))).toEqual(['a', 'x', 'b', 'y']);
    expect(wrapper.get('[data-project-key="x"] [data-testid="host-status-dot"]').attributes('data-connection')).toBe('connected');
    expect(wrapper.get('[data-project-key="y"] [data-testid="host-status-dot"]').attributes('data-connection')).toBe('offline');
    expect(wrapper.find('[data-project-key="a"] [data-testid="host-status-dot"]').exists()).toBe(false);
  });
});

describe('the grouped rail', () => {
  it('is one listbox of groups, each labelled by its name and holding its projects in the one order', () => {
    const { wrapper } = mountRail();
    const groups = wrapper.findAll('[role="listbox"] > [role="group"]');
    expect(groups.map((group) => group.attributes('data-group'))).toEqual(['local', 'ssh+h1']);
    for (const group of groups) {
      expect(document.getElementById(group.attributes('aria-labelledby')!)?.textContent?.trim()).toBe(group.attributes('data-group') === 'local' ? 'This computer' : 'prod-1');
      const options = group.findAll('[role="option"]');
      expect(options[0]!.attributes('data-testid')).toBe('project-group-header');
      expect(options[0]!.attributes('aria-expanded')).toBeUndefined();
    }
    expect(groups[0]!.findAll('[data-project-key]').map((row) => row.attributes('data-project-key'))).toEqual(['a', 'b']);
    expect(groups[1]!.findAll('[data-project-key]').map((row) => row.attributes('data-project-key'))).toEqual(['x', 'y']);
    expect(cap(wrapper, 'local').attributes('aria-label')).toBe('This computer, 2 projects, expanded');
    expect(cap(wrapper, 'ssh+h1').attributes('aria-label')).toBe('prod-1, Connected, 2 projects, expanded');
    // the cap names the host, so an avatar carries no dot of its own
    expect(wrapper.find('[data-project-key="x"] [data-testid="host-status-dot"]').exists()).toBe(false);
  });

  it('moves the active descendant across caps and avatars', async () => {
    const { wrapper } = mountRail();
    const seen: string[] = [];
    const name = (element: Element | null): string => element?.getAttribute('data-project-key') ?? `[${element?.getAttribute('data-group')}]`;
    seen.push(name(activeOf(wrapper)));
    for (let step = 0; step < 5; step++) {
      await press(wrapper, 'ArrowDown');
      seen.push(name(activeOf(wrapper)));
    }
    expect(seen).toEqual(['a', 'b', '[ssh+h1]', 'x', 'y', 'y']);
    await press(wrapper, 'Home');
    expect(name(activeOf(wrapper))).toBe('[local]');
    await press(wrapper, 'End');
    expect(name(activeOf(wrapper))).toBe('y');
  });

  it('folds a cap with Enter and Space, unfolds it with Right and folds it with Left', async () => {
    const { wrapper, api } = mountRail();
    await press(wrapper, 'Home');
    await press(wrapper, 'Enter');
    expect(api.setProjectGroupCollapsed).toHaveBeenLastCalledWith('local', true);
    await press(wrapper, ' ');
    expect(api.setProjectGroupCollapsed).toHaveBeenLastCalledWith('local', true);
    await press(wrapper, 'ArrowLeft');
    expect(api.setProjectGroupCollapsed).toHaveBeenLastCalledWith('local', true);
    await press(wrapper, 'ArrowRight');
    expect(api.setProjectGroupCollapsed).toHaveBeenCalledTimes(3);
    expect(api.selectProject).not.toHaveBeenCalled();

    await wrapper.setProps({ groups: { ...GROUPS, collapsed: ['local'] } });
    await press(wrapper, 'ArrowRight');
    expect(api.setProjectGroupCollapsed).toHaveBeenLastCalledWith('local', false);
    await press(wrapper, 'ArrowLeft');
    expect(api.setProjectGroupCollapsed).toHaveBeenCalledTimes(4);
  });

  it('selects a project with Enter and a click', async () => {
    const { wrapper, api } = mountRail();
    await press(wrapper, 'ArrowDown');
    await press(wrapper, 'Enter');
    expect(api.selectProject).toHaveBeenLastCalledWith('b');
    await wrapper.get('[data-project-key="y"]').trigger('click');
    expect(api.selectProject).toHaveBeenLastCalledWith('y');
  });

  it('draws a folded group with its cap alone and the group\'s most urgent pip', async () => {
    const projects = [project('a', LOCAL, { running: 2 }), project('x', PROD, { running: 1 }), project('y', PROD, { waiting: 2, connection: 'offline' })];
    const { wrapper } = mountRail({ projects, groups: { order: GROUPS.order, collapsed: ['local', 'ssh+h1'] } });
    const group = wrapper.get('[data-group="ssh+h1"][data-testid="project-group"]');
    expect(group.attributes('data-collapsed')).toBe('true');
    expect(group.findAll('[data-project-key]')).toHaveLength(0);
    const pip = group.get('[data-testid="group-activity-pip"]');
    expect([pip.attributes('data-pip'), pip.text(), pip.attributes('aria-hidden')]).toEqual(['waiting', '2', 'true']);
    expect(cap(wrapper, 'ssh+h1').attributes('aria-label')).toBe('prod-1, Connected, 2 projects, collapsed, 3 chats working or waiting');
    // running alone breathes, with no count
    const local = wrapper.get('[data-group="local"] [data-testid="group-activity-pip"]');
    expect([local.attributes('data-pip'), local.text()]).toEqual(['running', '']);

    await wrapper.setProps({ groups: { order: GROUPS.order, collapsed: [] } });
    expect(wrapper.findAll('[data-testid="group-activity-pip"]').filter((pip) => !pip.classes().includes('t-badge-leave-active'))).toEqual([]);
    expect(wrapper.get('[data-group="ssh+h1"] [data-testid="host-status-dot"]').attributes('data-connection')).toBe('connected');
  });

  it('shows each host kind\'s glyph on its cap', () => {
    const projects = [
      project('a', LOCAL),
      project('x', PROD),
      project('w', { kind: 'wsl', key: 'wsl+Ubuntu', hostId: 'w1', name: 'Ubuntu' }),
      project('c', { kind: 'container', key: 'container+c1', hostId: 'c1', name: 'api-dev' }),
    ];
    const { wrapper } = mountRail({ projects, groups: { order: ['local', 'ssh+h1', 'wsl+Ubuntu', 'container+c1'], collapsed: [] } });
    const kinds = wrapper.findAll('[data-testid="project-group-header"]').map((header) => [header.attributes('data-kind'), header.get('[data-testid="project-group-icon"]').classes().find((name) => name.startsWith('lucide-'))]);
    expect(kinds).toEqual([['local', 'lucide-monitor-icon'], ['ssh', 'lucide-server-icon'], ['wsl', 'lucide-square-terminal-icon'], ['container', 'lucide-box-icon']]);
  });

  describe('a cap\'s safety mark', () => {
    const HOSTS: ShellHost[] = [
      { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', color: 'danger', connection: 'connected', signInNeeded: false },
      { hostId: 'h2', kind: 'ssh', authorityKey: 'ssh+h2', name: 'staging', color: canonicalHostColor('#ffff8080')!, connection: 'connected', signInNeeded: false },
    ];
    const ORDER = [...GROUPS.order, 'ssh+h2'];
    const RING = ['ring-1', 'ring-inset', 'ring-(--d-border2)'];
    const mountMarks = (collapsed: readonly string[], projects = [...PROJECTS, project('z', STAGING)]) => mountRail({ projects, hosts: HOSTS, groups: { order: ORDER, collapsed } }).wrapper;
    const markOf = (wrapper: VueWrapper, group: string) => cap(wrapper, group).get<HTMLElement>('[data-trusted-mark]');
    const tintOf = (wrapper: VueWrapper, group: string) => markOf(wrapper, group).get<HTMLElement>('[data-testid="project-group-tint"]');

    // A theme paints the cap and its neighbours' shadows, which a translucent tint would let through (themes-css-safety.spec.ts).
    it('paints every mark on the rail\'s opaque ground, hovered too, and nothing on the themed cap around it', () => {
      for (const collapsed of [[], ORDER]) {
        const wrapper = mountMarks(collapsed);
        for (const group of ORDER) {
          const classes = markOf(wrapper, group).classes();
          expect(classes.filter((name) => /^bg-/.test(name)), group).toEqual(['bg-(--rail-mark-ground)']);
          expect(classes, group).toEqual(expect.arrayContaining(['hover:bg-linear-to-b', 'hover:from-(--d-hover)', 'hover:to-(--d-hover)']));
          expect(cap(wrapper, group).classes().filter((name) => /(^|:)(bg|from|to)-/.test(name)), group).toEqual([]);
          // the tint layer is the mark's first child, so the glyph and the badges after it paint above it
          expect(markOf(wrapper, group).element.firstElementChild, group).toBe(tintOf(wrapper, group).element);
          expect(cap(wrapper, group).get('[data-testid="project-group-icon"]').classes(), group).toContain('relative');
        }
      }
    });

    it('tints an open cap only for a custom color, a tone\'s glyph taking its text shade', () => {
      const wrapper = mountMarks([]);
      const mark = (group: string) => markOf(wrapper, group);
      const tint = (group: string) => tintOf(wrapper, group);
      expect(mark('ssh+h1').classes()).toEqual(expect.arrayContaining(['d-hue-red', 'd-safety']));
      // a utility color would beat the tone's text shade, which sits in an earlier layer
      expect(mark('ssh+h1').classes().filter((name) => name.startsWith('text-'))).toEqual([]);
      expect(tint('ssh+h1').classes().filter((name) => name.startsWith('bg-'))).toEqual([]);
      // safety-colors.test.ts proves --d-text on HOST_TINT, which HostBadge.vue takes too
      expect(mark('ssh+h2').classes()).toContain('d-tone-custom');
      expect(tint('ssh+h2').classes()).toContain(HOST_TINT);
      expect(mark('ssh+h2').element.style.getPropertyValue('--host-rgb')).toBe('255 255 128');
      expect(cap(wrapper, 'ssh+h2').get('[data-testid="project-group-icon"]').attributes('style')).toBeUndefined();
      // the cap's own muted tone, whose --tone a folded cap's tint mixes from
      expect(mark('local').classes().filter((name) => name.startsWith('d-tone-'))).toEqual(['d-tone-muted']);
      expect(tint('local').classes().filter((name) => name.startsWith('bg-'))).toEqual([]);
      for (const group of ORDER) expect(tint(group).classes().filter((name) => name.startsWith('ring-')), group).toEqual([]);
    });

    it('rings every folded cap inside, and tints it at HOST_TINT whatever its color', () => {
      const wrapper = mountMarks(ORDER);
      for (const group of ORDER) {
        const classes = tintOf(wrapper, group).classes();
        expect(classes, group).toEqual(expect.arrayContaining([HOST_TINT, ...RING]));
        expect(classes.filter((name) => name.startsWith('bg-')), group).toEqual([HOST_TINT]);
      }
      expect(markOf(wrapper, 'ssh+h1').classes()).toEqual(expect.arrayContaining(['d-hue-red', 'd-safety']));
      expect(markOf(wrapper, 'ssh+h2').classes()).toContain('d-tone-custom');
      expect(markOf(wrapper, 'local').classes()).toContain('d-tone-muted');
    });

    // Theme CSS stops at the mark, and a positioned child of the mark paints above its tint; a badge outside the mark was
    // themeable and, raised above it, could cover the tint with a shadow.
    it('holds every corner badge inside the mark, which fills the cap and is the cap\'s only child', () => {
      const update: HostUpdate = { phase: 'offer', source: 'compatible', serverVersion: '1.0.0', targetVersion: '1.1.0', runningAgents: 0, runningTerminals: 0, terminalsSurvive: true, waitingSince: 0, required: { deadline: Date.now() + 3_600_000, countdown: false } };
      const hosts: ShellHost[] = [{ ...HOSTS[0]!, update }, HOSTS[1]!];
      const projects = [...PROJECTS, project('z', STAGING, { waiting: 1 })];
      const wrapper = mountRail({ projects, hosts, groups: { order: ORDER, collapsed: ['ssh+h2'] } }).wrapper;
      for (const group of ORDER) {
        const mark = markOf(wrapper, group);
        expect([...cap(wrapper, group).element.children], group).toEqual([mark.element]);
        // the protected layer makes a mark position: relative; the class keeps the badges' containing block without it
        expect(mark.classes(), group).toEqual(expect.arrayContaining(['relative', 'size-full']));
        expect(mark.classes(), group).not.toContain('absolute');
        for (const element of mark.element.querySelectorAll('*')) expect([...element.classList].filter((name) => /(^|:)z-/.test(name)), group).toEqual([]);
      }
      const inMark = (group: string, testId: string) => cap(wrapper, group).get(`[data-testid="${testId}"]`).element.closest('[data-trusted-mark]');
      expect(inMark('ssh+h1', 'project-group-update')).toBe(markOf(wrapper, 'ssh+h1').element);
      expect(inMark('ssh+h1', 'host-update-tag')).toBe(markOf(wrapper, 'ssh+h1').element);
      expect(inMark('ssh+h1', 'project-group-host-details')).toBe(markOf(wrapper, 'ssh+h1').element);
      expect(inMark('ssh+h2', 'group-activity-pip')).toBe(markOf(wrapper, 'ssh+h2').element);
    });

    // The protected layer gives a mark the default cursor, and the mark fills the cap, which toggles its fold on a click.
    it('is a mark that acts, so the protected layer gives it the pointer', () => {
      const wrapper = mountMarks(['local']);
      for (const group of ORDER) expect(markOf(wrapper, group).attributes('data-mark-action'), group).toBe('');
    });

    it('draws the active cap\'s focus ring in the mark, above its tint, and eases the tint, the glyph\'s color and the ring together', async () => {
      const wrapper = mountMarks(['ssh+h2']);
      await press(wrapper, 'Home');
      const ring = ['group-focus-visible/list:outline-2', 'group-focus-visible/list:-outline-offset-2', 'group-focus-visible/list:outline-(--d-accent-fill)'];
      // a positioned layer paints its outline with itself, so the tint layer's ring sits above its tint and under the glyph
      expect(tintOf(wrapper, 'local').classes()).toEqual(expect.arrayContaining(ring));
      expect(cap(wrapper, 'local').classes().filter((name) => name.includes('outline'))).toEqual([]);
      expect(markOf(wrapper, 'local').classes().filter((name) => name.includes('outline'))).toEqual([]);
      expect(tintOf(wrapper, 'ssh+h2').classes().filter((name) => name.includes('outline'))).toEqual([]);
      for (const group of ORDER) {
        expect(markOf(wrapper, group).classes(), group).toEqual(expect.arrayContaining(['transition-[color]', 'duration-300', 'ease-out']));
        expect(tintOf(wrapper, group).classes(), group).toEqual(expect.arrayContaining(['transition-[background-color,box-shadow]', 'duration-300', 'ease-out']));
      }
    });
  });

  it('opens the cap menu with Shift+F10 and the Menu key, and with a right click', async () => {
    const { wrapper, api } = mountRail();
    await press(wrapper, 'End');
    await press(wrapper, 'ArrowUp');
    await press(wrapper, 'ArrowUp');
    expect(activeOf(wrapper)?.getAttribute('data-group')).toBe('ssh+h1');
    await press(wrapper, 'F10', { shiftKey: true });
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'Actions for prod-1' });
    expect(menuLabels(api)).toEqual(['Details for prod-1', 'Open folder on prod-1...', 'Rename...', '-', 'Move up', 'Move down (disabled)']);
    await press(wrapper, 'ContextMenu');
    expect(api.overlayRequests).toHaveLength(2);
    await cap(wrapper, 'local').trigger('contextmenu', { clientX: 5, clientY: 6 });
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ label: 'Actions for This computer', anchor: { x: 5, y: 6 } });
    expect(menuLabels(api)).toEqual(['Move up (disabled)', 'Move down']);
  });

  it('opens another folder on the host from the cap and the project menus', async () => {
    const { wrapper, api } = mountRail();
    api.answerNext({ kind: 'menu', itemId: 'openFolder' });
    await cap(wrapper, 'ssh+h1').trigger('contextmenu');
    await flushPromises();
    expect(api.openHostFolder).toHaveBeenLastCalledWith('h1');
    api.answerNext({ kind: 'menu', itemId: 'openFolder' });
    await wrapper.get('[data-project-key="y"]').trigger('contextmenu');
    await flushPromises();
    expect(menuLabels(api)).toEqual(['Details for prod-1', 'Open another folder on prod-1...', 'Rename prod-1...', '-', 'Move up', 'Move down (disabled)', '-', 'Project look…', '-', 'Remove project']);
    expect(api.openHostFolder).toHaveBeenCalledTimes(2);
    expect(api.openConnect).not.toHaveBeenCalled();
  });

  it('renames a host on its card, from the cap menu and from a project menu in either view', async () => {
    const { wrapper, api } = mountRail();
    api.answerNext({ kind: 'menu', itemId: 'rename' });
    await cap(wrapper, 'ssh+h1').trigger('contextmenu');
    await flushPromises();
    api.answerNext({ kind: 'menu', itemId: 'rename' });
    await wrapper.get('[data-project-key="x"]').trigger('contextmenu');
    await flushPromises();
    await wrapper.setProps({ view: 'flat' });
    api.answerNext({ kind: 'menu', itemId: 'rename' });
    await wrapper.get('[data-project-key="y"]').trigger('contextmenu');
    await flushPromises();
    expect(vi.mocked(api.renameHostOnCard).mock.calls).toEqual([['h1'], ['h1'], ['h1']]);
    expect(api.renameHost).not.toHaveBeenCalled();
  });
});

describe('reordering by keyboard and menu', () => {
  it('moves a project one place in the whole rail in flat view with Alt+Up and Alt+Down', async () => {
    const { wrapper, api } = mountRail({ view: 'flat' });
    await wrapper.get('[data-project-key="x"]').trigger('click');
    await press(wrapper, 'ArrowDown', { altKey: true });
    expect(api.reorderProjects).toHaveBeenLastCalledWith(['a', 'b', 'x', 'y']);
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(api.reorderProjects).toHaveBeenLastCalledWith(['x', 'a', 'b', 'y']);
    expect(wrapper.get('[data-testid="projects-announcement"]').text()).toBe('Moved x up');
    expect(activeOf(wrapper)?.getAttribute('data-project-key')).toBe('x');
  });

  it('moves a project among its group\'s positions in grouped view, other avatars staying where they are', async () => {
    const { wrapper, api } = mountRail();
    await wrapper.get('[data-project-key="x"]').trigger('click');
    await press(wrapper, 'ArrowDown', { altKey: true });
    expect(api.reorderProjects).toHaveBeenLastCalledWith(['a', 'y', 'b', 'x']);
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(api.reorderProjects).toHaveBeenCalledOnce();
  });

  it('moves a group with Alt+Up on its cap, keeping a group with no project shown in its place', async () => {
    const { wrapper, api } = mountRail({ groups: { order: ['local', 'loopback', 'ssh+h1'], collapsed: [] } });
    await press(wrapper, 'End');
    await press(wrapper, 'ArrowUp');
    await press(wrapper, 'ArrowUp');
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(api.reorderProjectGroups).toHaveBeenLastCalledWith(['ssh+h1', 'loopback', 'local']);
    expect(api.reorderProjects).not.toHaveBeenCalled();
  });

  it('runs Move up and Move down from the project and cap menus', async () => {
    const { wrapper, api } = mountRail();
    api.answerNext({ kind: 'menu', itemId: 'moveUp' });
    await wrapper.get('[data-project-key="b"]').trigger('contextmenu');
    await flushPromises();
    expect(api.reorderProjects).toHaveBeenLastCalledWith(['b', 'x', 'a', 'y']);
    api.answerNext({ kind: 'menu', itemId: 'moveDown' });
    await cap(wrapper, 'local').trigger('contextmenu');
    await flushPromises();
    expect(api.reorderProjectGroups).toHaveBeenLastCalledWith(['ssh+h1', 'local']);
  });

  it('announces each move, a repeated one too, and nothing main refused', async () => {
    const { wrapper, api } = mountRail({ view: 'flat' });
    const region = wrapper.get('[data-testid="projects-announcement"]');
    const texts: string[] = [];
    new MutationObserver(() => texts.push(region.text())).observe(region.element, { childList: true, characterData: true, subtree: true });
    await wrapper.get('[data-project-key="y"]').trigger('click');
    await press(wrapper, 'ArrowUp', { altKey: true });
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(texts.filter((text) => text === 'Moved y up')).toHaveLength(2);
    vi.mocked(api.reorderProjects).mockResolvedValue(false);
    texts.length = 0;
    await press(wrapper, 'ArrowUp', { altKey: true });
    expect(texts).toEqual([]);
    // the notices card is the one report of a refused order
    expect(wrapper.get('[data-testid="projects-refusal"]').text()).toBe('The order could not be saved. Try again.');
    await flushPromises();
    expect(wrapper.get('[role="alert"][data-testid="notice-alert"]').text()).toBe('The order could not be saved. Try again.');
  });
});

describe('reordering by drag', () => {
  // happy-dom lays nothing out, so each test gives the elements it drags over their boxes.
  function layout(boxes: ReadonlyMap<Element, { top: number; height: number }>): void {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = boxes.get(this) ?? { top: 0, height: 0 };
      return new DOMRect(0, box.top, 36, box.height);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
  }
  const pointer = (type: string, clientY: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientY });

  it('drops an avatar on another place in flat view, and a short press still selects', async () => {
    const { wrapper, api } = mountRail({ view: 'flat' });
    const avatars = ['a', 'x', 'b', 'y'].map((key) => wrapper.get(`[data-project-key="${key}"]`).element);
    layout(new Map(avatars.map((avatar, index) => [avatar, { top: index * 42, height: 36 }])));

    // 2px is under the 0.25rem threshold
    avatars[0]!.dispatchEvent(pointer('pointerdown', 10));
    window.dispatchEvent(pointer('pointermove', 12));
    await flushPromises();
    expect(avatars[0]!.hasAttribute('data-dragging')).toBe(false);
    window.dispatchEvent(pointer('pointerup', 12));
    avatars[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(api.selectProject).toHaveBeenCalledWith('a');
    expect(api.reorderProjects).not.toHaveBeenCalled();

    avatars[3]!.dispatchEvent(pointer('pointerdown', 140));
    window.dispatchEvent(pointer('pointermove', 70));
    window.dispatchEvent(pointer('pointermove', 40));
    await flushPromises();
    expect(avatars[3]!.getAttribute('data-dragging')).toBe('true');
    window.dispatchEvent(pointer('pointerup', 40));
    list(wrapper).element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(api.reorderProjects).toHaveBeenCalledWith(['a', 'y', 'x', 'b']);
    expect(api.selectProject).toHaveBeenCalledTimes(1);
  });

  it('slides a project dropped on another host\'s group back and says why in the notices card', async () => {
    const projects = [project('app', PROD), project('billing', PROD), project('web', STAGING)];
    const { wrapper, api } = mountRail({ projects, groups: { order: ['local', 'ssh+h1', 'ssh+h2'], collapsed: [] } });
    const prod = wrapper.get('[data-testid="project-group"][data-group="ssh+h1"]').element;
    const staging = wrapper.get('[data-testid="project-group"][data-group="ssh+h2"]').element;
    const app = wrapper.get('[data-project-key="app"]').element;
    const billing = wrapper.get('[data-project-key="billing"]').element;
    layout(new Map([[prod, { top: 0, height: 120 }], [app, { top: 40, height: 36 }], [billing, { top: 82, height: 36 }], [staging, { top: 120, height: 80 }]]));

    app.dispatchEvent(pointer('pointerdown', 50));
    window.dispatchEvent(pointer('pointermove', 160));
    await flushPromises();
    expect(staging.getAttribute('data-refuse')).toBe('true');
    window.dispatchEvent(pointer('pointerup', 160));
    await flushPromises();

    expect(api.reorderProjects).not.toHaveBeenCalled();
    expect(app.hasAttribute('data-dragging')).toBe(false);
    expect(staging.hasAttribute('data-refuse')).toBe(false);
    const refusal = wrapper.get('[data-testid="projects-refusal"]');
    expect(refusal.text()).toContain('app is on prod-1. Open a folder on staging instead?');
    expect(wrapper.get('[role="alert"][data-testid="notice-alert"]').text()).toBe(refusal.get('[data-notice-text]').text());
    await wrapper.get('[data-testid="projects-refusal-action"]').trigger('click');
    expect(api.openHostFolder).toHaveBeenCalledWith('h2');
  });

  it('drops a project among the positions of its group in grouped view, other avatars staying where they are', async () => {
    const { wrapper, api } = mountRail();
    const x = wrapper.get('[data-project-key="x"]').element;
    const y = wrapper.get('[data-project-key="y"]').element;
    layout(new Map([[x, { top: 140, height: 36 }], [y, { top: 182, height: 36 }]]));

    y.dispatchEvent(pointer('pointerdown', 200));
    window.dispatchEvent(pointer('pointermove', 145));
    window.dispatchEvent(pointer('pointerup', 145));
    await flushPromises();
    expect(api.reorderProjects).toHaveBeenCalledWith(['a', 'y', 'b', 'x']);
  });

  it('lets a dropped avatar go when the state after a saved write keeps the old order, so the next drag starts', async () => {
    const { wrapper, api } = mountRail({ view: 'flat' });
    const avatars = ['a', 'x', 'b', 'y'].map((key) => wrapper.get(`[data-project-key="${key}"]`).element);
    layout(new Map(avatars.map((avatar, index) => [avatar, { top: index * 42, height: 36 }])));
    avatars[3]!.dispatchEvent(pointer('pointerdown', 140));
    window.dispatchEvent(pointer('pointermove', 40));
    window.dispatchEvent(pointer('pointerup', 40));
    await flushPromises();
    expect(api.reorderProjects).toHaveBeenCalledWith(['a', 'y', 'x', 'b']);
    expect(avatars[3]!.getAttribute('data-dragging')).toBe('true');
    // a write that raced this one: main's next state lists the avatars as they were
    await wrapper.setProps({ projects: [...PROJECTS] });
    await flushPromises();
    expect(avatars[3]!.hasAttribute('data-dragging')).toBe(false);
    avatars[3]!.dispatchEvent(new TransitionEvent('transitionend', { bubbles: true, propertyName: 'transform' }));
    await flushPromises();
    avatars[0]!.dispatchEvent(pointer('pointerdown', 10));
    window.dispatchEvent(pointer('pointermove', 140));
    await flushPromises();
    expect(avatars[0]!.getAttribute('data-dragging')).toBe('true');
  });

  it('drops a group above another by its cap', async () => {
    const { wrapper, api } = mountRail();
    const local = wrapper.get('[data-testid="project-group"][data-group="local"]').element;
    const prod = wrapper.get('[data-testid="project-group"][data-group="ssh+h1"]').element;
    layout(new Map([[local, { top: 0, height: 120 }], [prod, { top: 126, height: 120 }]]));

    cap(wrapper, 'ssh+h1').element.dispatchEvent(pointer('pointerdown', 140));
    window.dispatchEvent(pointer('pointermove', 20));
    await flushPromises();
    expect(prod.getAttribute('data-dragging')).toBe('true');
    window.dispatchEvent(pointer('pointerup', 20));
    await flushPromises();
    expect(api.reorderProjectGroups).toHaveBeenCalledWith(['ssh+h1', 'local']);
    expect(api.setProjectGroupCollapsed).not.toHaveBeenCalled();
  });
});

describe('a project added to the rail', () => {
  it('drops into place, then plays the attention ring once', async () => {
    const { wrapper } = mountRail({ view: 'flat' });
    expect(wrapper.find('.d-row-drop').exists()).toBe(false);
    await wrapper.setProps({ projects: [...PROJECTS, project('api', PROD)] });
    const avatar = wrapper.get('[data-project-key="api"]');
    expect(avatar.classes()).toContain('d-row-drop');
    avatar.element.dispatchEvent(new AnimationEvent('animationend', { animationName: 'd-tuck-in' }));
    await flushPromises();
    expect(avatar.classes()).not.toContain('d-row-drop');
    expect(avatar.classes()).toContain('d-attention');
  });

  it('unfolds its folded group in grouped view', async () => {
    const { wrapper, api } = mountRail({ groups: { order: GROUPS.order, collapsed: ['ssh+h1'] } });
    await wrapper.setProps({ projects: [...PROJECTS, project('api', PROD)] });
    expect(api.setProjectGroupCollapsed).toHaveBeenCalledWith('ssh+h1', false);
  });
});
