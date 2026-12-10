// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { CharacterFrameView, ShownCharacters } from '@shared/themes/characters';
import type { ShellHost, ShellProject, ShellProjectGroups } from '../../preload/shell-channels';
import ProjectRail from '../components/ProjectRail.vue';
import ProjectHeader from '../components/ProjectHeader.vue';
import { createPageCharacters, PAGE_CHARACTERS } from '../characters';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, STATE, fakeShellApi, type FakeShellApi } from './fakes';
import { RailWithNotices } from './rail-with-notices';
import { createWslReopens } from '../components/wsl-reopen';

// The project rail: avatars with pips and tooltips under host caps, the rail foot, and the work column's header.

const page = createPageCharacters();
const global = { plugins: [shellI18n], provide: { [PAGE_CHARACTERS as symbol]: page.characters }, stubs: { transition: false, 'transition-group': false } };
const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  page.set(undefined);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const LOCAL = { kind: 'local', key: 'local', name: 'This computer' } as const;
const PROD = { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' } as const;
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
const PROJECTS = [project('api', LOCAL, { running: 1 }), project('web', LOCAL, { waiting: 2, running: 1 }), project('relay', PROD)];
const GROUPS: ShellProjectGroups = { order: ['local', 'ssh+h1'], collapsed: [] };

function mountRail(props: Partial<{ projects: readonly ShellProject[]; selectedKey: string; hosts: readonly ShellHost[]; view: 'flat' | 'grouped'; groups: ShellProjectGroups }> = {}, api: FakeShellApi = fakeShellApi()) {
  const wrapper = mount(ProjectRail, {
    props: { api, projects: PROJECTS, selectedKey: 'api', hosts: [], view: 'grouped', groups: GROUPS, platform: 'win32', wslReopens: createWslReopens(api), ...props },
    global,
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return { wrapper, api };
}

const avatar = (wrapper: VueWrapper, key: string) => wrapper.get(`[role="option"][data-project-key="${key}"]`);

describe('a rail avatar', () => {
  it('is named "{project}, {host}", and its running and waiting chats and its folder describe it', () => {
    const { wrapper } = mountRail();
    expect(avatar(wrapper, 'api').attributes('aria-label')).toBe('api, This computer');
    expect(avatar(wrapper, 'relay').attributes('aria-label')).toBe('relay, prod-1');
    const described = (key: string) => document.getElementById(avatar(wrapper, key).attributes('aria-describedby') ?? '')?.textContent;
    expect(described('api')).toBe('1 running, /srv/api');
    expect(described('web')).toBe('2 waiting · 1 running, /srv/web');
    expect(described('relay')).toBe('/srv/relay');
  });

  it("adds its host's connection and update state to its name in the list view, where no cap names the host", () => {
    const update = { source: 'otherProtocol', phase: 'offer', serverVersion: '3.7.0', targetVersion: '3.9.0', runningAgents: 0, runningTerminals: 0, terminalsSurvive: true, waitingSince: 0 } as const;
    const host: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'offline', signInNeeded: false, latency: { latencyMs: 38, slow: false, history: [38], measurements: 1 }, update };
    const offline = [...PROJECTS.slice(0, 2), project('relay', PROD, { connection: 'offline' })];
    const flat = mountRail({ view: 'flat', projects: offline, hosts: [host] }).wrapper;
    expect(avatar(flat, 'relay').attributes('aria-label')).toBe('relay, prod-1, Not connected, update pending');
    expect(avatar(flat, 'api').attributes('aria-label')).toBe('api, This computer');
    expect(avatar(mountRail({ projects: offline, hosts: [host] }).wrapper, 'relay').attributes('aria-label')).toBe('relay, prod-1');
  });

  it('names an adopted worktree opened as its own project in its name and tooltip', async () => {
    const { wrapper } = mountRail({ view: 'flat', projects: [project('api', LOCAL), project('api-fix', LOCAL, { worktreeOf: 'api' })] });
    expect(avatar(wrapper, 'api-fix').attributes('aria-label')).toBe('api-fix, This computer, A worktree of api, opened as its own project');
    const list = wrapper.get('[role="listbox"]');
    (list.element as HTMLElement).focus();
    await list.trigger('keydown', { key: 'End' });
    await flushPromises();
    expect(document.querySelector('[data-testid="rail-tooltip-worktree"]')?.textContent).toBe('A worktree of api, opened as its own project');
  });

  const openTips = (): Array<string | undefined> => [...document.querySelectorAll<HTMLElement>('[data-testid="rail-tooltip"]')]
    .filter((tip) => tip.dataset['state'] !== 'closed')
    .map((tip) => tip.querySelector('.font-semibold')?.textContent ?? undefined);

  it('closes its keyboard tooltip on Escape with focus kept on the rail, and leaves Escape alone once none shows (WCAG 1.4.13)', async () => {
    const { wrapper } = mountRail();
    const list = wrapper.get('[role="listbox"]');
    (list.element as HTMLElement).focus();
    await list.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(openTips()).toEqual(['web']);
    const escape = (): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      list.element.dispatchEvent(event);
      return event;
    };
    expect(escape().defaultPrevented).toBe(true);
    await flushPromises();
    expect(openTips()).toEqual([]);
    expect(document.activeElement).toBe(list.element);
    expect(escape().defaultPrevented).toBe(false);
    await list.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(openTips()).toEqual(['prod-1']);
  });

  it('opens one tooltip at a time: the pointer\'s takes the keyboard\'s place', async () => {
    const { wrapper } = mountRail({ view: 'flat' });
    const list = wrapper.get('[role="listbox"]');
    (list.element as HTMLElement).focus();
    await list.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(openTips()).toEqual(['web']);
    avatar(wrapper, 'relay').element.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
    await new Promise((resolve) => setTimeout(resolve, 350));
    await flushPromises();
    expect(openTips()).toEqual(['relay']);
  });

  it('shows the waiting count as its pip, else a breathing dot while a chat runs', () => {
    const { wrapper } = mountRail();
    const pip = (key: string) => avatar(wrapper, key).find('[data-testid="activity-pip"]');
    expect([pip('web').attributes('data-pip'), pip('web').text(), pip('web').attributes('aria-hidden')]).toEqual(['waiting', '2', 'true']);
    expect([pip('api').attributes('data-pip'), pip('api').find('.d-pulsing').exists()]).toEqual(['running', true]);
    expect(pip('relay').exists()).toBe(false);
  });

  it('marks the selected project, and dims a remote one whose host is not connected', () => {
    const { wrapper } = mountRail({ projects: [...PROJECTS.slice(0, 2), project('relay', PROD, { connection: 'offline' })] });
    expect(avatar(wrapper, 'api').attributes('aria-selected')).toBe('true');
    expect(avatar(wrapper, 'api').find('[data-testid="rail-selected-mark"]').exists()).toBe(true);
    expect(avatar(wrapper, 'web').find('[data-testid="rail-selected-mark"]').exists()).toBe(false);
    expect(avatar(wrapper, 'relay').attributes('data-offline')).toBe('');
    expect(avatar(wrapper, 'api').attributes('data-offline')).toBeUndefined();
  });

  it('dims a project whose folder is not there, puts an amber folder mark in its pip\'s place, spinning only while its chats move, and says the state in its name and tooltip', async () => {
    const paused = { state: 'paused', step: 'sessions', done: 1, total: 3, reason: { code: 'conflict', text: 'Paused.' }, to: '/srv/new' } as const;
    const { wrapper } = mountRail({
      view: 'flat',
      projects: [
        project('api', LOCAL, { presence: 'missing', running: 1 }),
        project('web', LOCAL, { presence: 'unavailable', waiting: 2 }),
        project('relay', PROD, { presence: 'missing', relocation: { state: 'running', step: 'sessions', done: 1, total: 3, to: '/srv/new' } }),
        project('docs', LOCAL, { presence: 'missing', relocation: paused }),
        project('site', LOCAL),
      ],
    });
    const pip = (key: string) => avatar(wrapper, key).find('[data-testid="activity-pip"]');
    expect(['api', 'web', 'relay', 'docs', 'site'].map((key) => avatar(wrapper, key).attributes('aria-label'))).toEqual([
      'api, This computer, Folder not found',
      'web, This computer, Not available',
      'relay, prod-1, Connected, Moving its chats',
      'docs, This computer, Move paused',
      'site, This computer',
    ]);
    // the folder mark itself spins during a move, on a wrapper inside the pip, which is a Transition's child
    expect(['api', 'web', 'relay', 'docs'].map((key) => [avatar(wrapper, key).attributes('data-absent'), pip(key).attributes('data-pip'), pip(key).findAll('.lucide-folder-x').length, pip(key).find('.d-spinning .lucide-folder-x').exists()])).toEqual([
      ['', 'folder', 1, false],
      ['', 'folder', 1, false],
      ['', 'folder', 1, true],
      ['', 'folder', 1, false],
    ]);
    expect(pip('relay').classes()).not.toContain('d-spinning');
    expect(pip('relay').find('.lucide-loader-circle').exists()).toBe(false);
    expect(avatar(wrapper, 'site').attributes('data-absent')).toBeUndefined();
    expect(avatar(wrapper, 'api').get('[data-avatar]').classes()).toContain('group-data-absent/avatar:opacity-50');

    const list = wrapper.get('[role="listbox"]');
    (list.element as HTMLElement).focus();
    await list.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(document.querySelector('[data-testid="rail-tooltip-folder"]')?.textContent).toBe('Not available');
  });

  it('draws the project\'s character in its state, which still moves while a chat runs', () => {
    const strip: CharacterFrameView = { url: 'app://damocles/theme-blob/strip', strip: { frameWidth: 10, frameHeight: 10, frames: 4, fps: 4 }, moves: true, playable: true };
    const shown: ShownCharacters = { characters: [{ name: 'Pip', states: { idle: { url: 'app://damocles/theme-blob/idle', moves: false, playable: false }, running: strip, waiting: strip } }], pins: {}, motion: 'always', selection: 'outline' };
    page.set({ shown });
    const { wrapper } = mountRail();
    const sprite = (key: string) => avatar(wrapper, key).get('[data-avatar="character"]');
    expect([sprite('api').attributes('data-character-state'), sprite('api').attributes('data-character-moving')]).toEqual(['running', 'true']);
    expect(sprite('api').find('img.d-sprite').exists()).toBe(true);
    expect(sprite('web').attributes('data-character-state')).toBe('waiting');
    expect(sprite('relay').attributes('data-character-state')).toBe('idle');
    // the option carries the name, so the character says nothing more
    expect(sprite('api').attributes('aria-hidden')).toBe('true');
    expect(avatar(wrapper, 'api').attributes('data-character-host')).toBe('');
  });

  it('opens its tooltip with the name, folder and host when the keyboard reaches it, and closes it when the rail loses focus', async () => {
    const { wrapper } = mountRail();
    const list = wrapper.get('[role="listbox"]');
    (list.element as HTMLElement).focus();
    expect(document.querySelector('[data-testid="rail-tooltip"]')).toBeNull();
    await list.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    const tip = document.querySelector('[data-testid="rail-tooltip"]');
    expect(tip?.textContent).toContain('web');
    expect(tip?.textContent).toContain('/srv/web');
    expect(tip?.textContent).toContain('This computer · 2 waiting · 1 running');
    await list.trigger('blur');
    await flushPromises();
    expect(document.querySelector('[data-testid="rail-tooltip"][data-state="delayed-open"], [data-testid="rail-tooltip"][data-state="instant-open"]')).toBeNull();
  });

  // the rail mirrors in a right-to-left page, its avatar and cap tooltips opening on its inline end
  it.each([['ltr', 'right'], ['rtl', 'left']] as const)('opens its tooltip and its host cap\'s on the inline end of a %s rail', async (direction, side) => {
    const host = document.createElement('div');
    host.style.direction = direction;
    document.body.append(host);
    const api = fakeShellApi();
    const wrapper = mount(ProjectRail, { props: { api, projects: PROJECTS, selectedKey: 'api', hosts: [], view: 'grouped', groups: GROUPS, platform: 'win32', wslReopens: createWslReopens(api) }, global, attachTo: host });
    mounted.push(wrapper);
    const list = wrapper.get('[role="listbox"]');
    (list.element as HTMLElement).focus();
    const shown = (): Array<[string | undefined, string | null]> => [...document.querySelectorAll<HTMLElement>('[data-testid="rail-tooltip"]')]
      .filter((tip) => tip.dataset['state'] !== 'closed')
      .map((tip) => [tip.querySelector('.font-semibold')?.textContent ?? undefined, tip.getAttribute('data-side')]);
    await list.trigger('keydown', { key: 'Home' });
    await flushPromises();
    expect(shown()).toEqual([['This computer', side]]);
    await list.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(shown()).toEqual([['api', side]]);
  });

  it('scrolls into view when it is selected from outside the rail, or its folded group\'s cap does', async () => {
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this);
    });
    const { wrapper } = mountRail({ groups: { order: GROUPS.order, collapsed: ['ssh+h1'] } });
    await wrapper.setProps({ selectedKey: 'web' });
    await flushPromises();
    expect(scrolled.at(-1)).toBe(avatar(wrapper, 'web').element);
    await wrapper.setProps({ selectedKey: 'relay' });
    await flushPromises();
    expect(scrolled.at(-1)).toBe(wrapper.get('[data-testid="project-group-header"][data-group="ssh+h1"]').element);
  });
});

describe('a rail drag', () => {
  // happy-dom lays nothing out, so each test gives the elements it drags over their boxes.
  function layout(boxes: ReadonlyMap<Element, { top: number; height: number }>): void {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = boxes.get(this) ?? { top: 0, height: 0 };
      return new DOMRect(0, box.top, 36, box.height);
    });
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
  }
  const pointer = (type: string, clientY: number): PointerEvent => new PointerEvent(type, { bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientY });
  const dropLine = (wrapper: VueWrapper) => wrapper.find('[data-testid="projects-drop-line"]');

  it('marks the slot with one line hidden from assistive tech, the other avatars staying put, and announces the drop', async () => {
    const { wrapper, api } = mountRail({ view: 'flat' });
    const avatars = ['api', 'web', 'relay'].map((key) => avatar(wrapper, key).element as HTMLElement);
    layout(new Map(avatars.map((element, index) => [element, { top: index * 42, height: 36 }])));

    avatars[2]!.dispatchEvent(pointer('pointerdown', 100));
    window.dispatchEvent(pointer('pointermove', 50));
    await flushPromises();
    const line = dropLine(wrapper);
    // midway between api (0 to 36) and web (42 to 78)
    expect([line.attributes('aria-hidden'), (line.element as HTMLElement).style.insetBlockStart]).toEqual(['true', '39px']);
    expect(avatars.slice(0, 2).map((element) => [element.style.transform, element.classList.contains('t-row-move')])).toEqual([['', false], ['', false]]);

    window.dispatchEvent(pointer('pointerup', 50));
    await flushPromises();
    expect(api.reorderProjects).toHaveBeenCalledWith(['api', 'relay', 'web']);
    expect(dropLine(wrapper).exists()).toBe(false);
    expect(wrapper.get('[data-testid="projects-announcement"]').text()).toBe('Moved relay up');
  });

  it('draws no line where the drop moves nothing, once cancelled, or over another host\'s group', async () => {
    const { wrapper } = mountRail();
    const local = wrapper.get('[data-testid="project-group"][data-group="local"]').element;
    const prod = wrapper.get('[data-testid="project-group"][data-group="ssh+h1"]').element;
    const api = avatar(wrapper, 'api').element;
    layout(new Map([[local, { top: 0, height: 90 }], [api, { top: 10, height: 36 }], [avatar(wrapper, 'web').element, { top: 52, height: 36 }], [prod, { top: 96, height: 50 }]]));

    api.dispatchEvent(pointer('pointerdown', 20));
    window.dispatchEvent(pointer('pointermove', 30));
    await flushPromises();
    expect(dropLine(wrapper).exists()).toBe(false);
    window.dispatchEvent(pointer('pointermove', 80));
    await flushPromises();
    expect(dropLine(wrapper).exists()).toBe(true);
    window.dispatchEvent(pointer('pointermove', 120));
    await flushPromises();
    expect(prod.getAttribute('data-refuse')).toBe('true');
    expect(dropLine(wrapper).exists()).toBe(false);
    window.dispatchEvent(pointer('pointermove', 80));
    await flushPromises();
    expect(dropLine(wrapper).exists()).toBe(true);
    window.dispatchEvent(pointer('pointercancel', 80));
    await flushPromises();
    expect(dropLine(wrapper).exists()).toBe(false);
  });
});

describe('a rail group', () => {
  const capOf = (wrapper: VueWrapper, key: string) => wrapper.get(`[data-testid="project-group-header"][data-group="${key}"]`);
  const ended = (element: Element, animationName: string): boolean => element.dispatchEvent(new AnimationEvent('animationend', { animationName }));

  it('tucks its avatars away as it folds and reveals them one after another as it unfolds, with no Vue warning', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { wrapper } = mountRail();
    await wrapper.setProps({ groups: { order: GROUPS.order, collapsed: ['local'] } });
    const leaving = ['api', 'web'].map((key) => avatar(wrapper, key));
    expect(leaving.map((option) => [option.classes('t-tuck-leave-active'), option.attributes('aria-hidden')])).toEqual([[true, 'true'], [true, 'true']]);
    ended(leaving[0]!.element, 'd-tuck-out');
    await flushPromises();
    expect(wrapper.find('[data-project-key="api"]').exists()).toBe(false);
    expect(wrapper.find('[data-project-key="web"]').exists()).toBe(false);

    await wrapper.setProps({ groups: GROUPS });
    const revealed = ['api', 'web'].map((key) => avatar(wrapper, key));
    expect(revealed.map((option) => [option.classes('d-row-reveal'), (option.element as HTMLElement).style.getPropertyValue('--reveal-index')])).toEqual([[true, '0'], [true, '1']]);
    ended(revealed[0]!.element, 'd-tuck-in');
    await flushPromises();
    expect([avatar(wrapper, 'api').classes('d-row-reveal'), avatar(wrapper, 'web').classes('d-row-reveal')]).toEqual([false, true]);
    expect(warned).not.toHaveBeenCalled();
  });

  it('shows the folder mark as a folded cap\'s pip, before its waiting count, and says it in the cap\'s name', () => {
    const { wrapper } = mountRail({ projects: [project('api', LOCAL, { presence: 'missing' }), project('web', LOCAL, { waiting: 2 }), project('relay', PROD)], groups: { order: GROUPS.order, collapsed: ['local'] } });
    const cap = capOf(wrapper, 'local');
    expect(cap.get('[data-testid="group-activity-pip"]').attributes('data-pip')).toBe('folder');
    expect(cap.attributes('aria-label')).toBe('This computer, 2 projects, collapsed, 1 folder not there, 2 chats working or waiting');
  });
});

describe('the rail foot and its empty state', () => {
  it('holds Add project, Connect to host and the view toggle', async () => {
    const { wrapper, api } = mountRail();
    await wrapper.get('[data-testid="connect-host"]').trigger('click');
    expect(api.openConnect).toHaveBeenCalledOnce();
    api.answerNext({ kind: 'menu', itemId: 'local' });
    await wrapper.get('[data-testid="add-project"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'menu', label: 'Open a project' });
    expect(api.addProject).toHaveBeenCalledOnce();
    expect(wrapper.find('[data-testid="projects-view"]').exists()).toBe(true);
  });

  it('shows only Add project and Connect to host with no projects', () => {
    const { wrapper } = mountRail({ projects: [] });
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
    expect(wrapper.findAll('button').map((button) => button.attributes('data-testid'))).toEqual(['add-project', 'connect-host']);
  });

  it('hands focus to Add project once no project is left to focus', () => {
    const { wrapper } = mountRail({ projects: [] });
    expect((wrapper.vm as unknown as { focus: () => boolean }).focus()).toBe(true);
    expect(document.activeElement).toBe(wrapper.get('[data-testid="add-project"]').element);
  });

  it("says main's refusal or pause of a Locate… or Retry of a project that is not selected in the notices card, whose Show project selects it", async () => {
    const api = fakeShellApi();
    const wrapper = mount(RailWithNotices, { props: { api, projects: PROJECTS, selectedKey: 'api', hosts: [], view: 'grouped', groups: GROUPS, platform: 'win32' }, global, attachTo: document.body });
    mounted.push(wrapper);
    await wrapper.setProps({ relocationNotice: { id: 1, projectKey: 'web', name: 'web', state: 'refused', reason: { code: 'sameFolder', text: "You picked the project's own folder." } } });
    await flushPromises();
    const refusal = () => wrapper.get('[data-testid="notice-card"] [data-testid="projects-refusal"]');
    expect(refusal().attributes('data-code')).toBe('sameFolder');
    expect(refusal().get('[data-notice-text]').text()).toBe("web was not located: You picked the project's own folder.");
    expect(document.querySelector('[role="alert"][data-testid="notice-alert"]')?.textContent?.trim()).toBe("web was not located: You picked the project's own folder.");
    expect(api.selectProject).not.toHaveBeenCalled();
    const show = refusal().get('[data-testid="projects-refusal-action"]');
    expect(show.text()).toBe('Show project');
    await show.trigger('click');
    expect(api.selectProject).toHaveBeenCalledWith('web');
    // main drops its notice once the project is selected, and the folder card says it from then on
    await wrapper.setProps({ relocationNotice: undefined });
    expect(wrapper.findComponent(ProjectRail).emitted('notices')?.at(-1)?.[0]).toMatchObject({ refusal: undefined });
    await wrapper.setProps({ relocationNotice: { id: 2, projectKey: 'web', name: 'web', state: 'paused', reason: { code: 'conflict', text: 'The move paused.' } } });
    expect(refusal().get('[data-notice-text]').text()).toBe("Moving web's chats paused: The move paused.");
  });

  it('reports its refusals to the work column\'s notices card and draws none itself', async () => {
    const api = fakeShellApi();
    vi.mocked(api.reorderProjects).mockResolvedValue(false);
    const { wrapper } = mountRail({ view: 'flat' }, api);
    await flushPromises();
    await wrapper.get('[role="listbox"]').trigger('keydown', { key: 'ArrowDown', altKey: true });
    await flushPromises();
    expect(wrapper.emitted('notices')?.at(-1)?.[0]).toMatchObject({ refusal: { text: 'The order could not be saved. Try again.' }, lookSaved: '' });
    expect(wrapper.find('[data-testid="projects-refusal"]').exists()).toBe(false);
  });
});

describe('the project header', () => {
  function mountHeader(props: Partial<{ project: ShellProject | undefined; host: ShellHost; projectKey: string | undefined }>, api: FakeShellApi = fakeShellApi()) {
    const wrapper = mount(ProjectHeader, {
      props: { api, project: PROJECTS[0], projectKey: PROJECTS[0]!.key, newChatShortcut: 'Ctrl+N', ...props },
      global,
      attachTo: document.body,
    });
    mounted.push(wrapper);
    return { wrapper, api };
  }

  it('shows a local project\'s name and folder, truncated from the start with the whole path in its title, and never its branch', () => {
    const { wrapper } = mountHeader({ project: project('api', LOCAL, { fsPath: 'C:\\work\\clients\\acme\\api', branch: 'feat/rail' }) });
    expect(wrapper.get('[data-testid="project-header-name"]').text()).toBe('api');
    const path = wrapper.get('[data-testid="project-header-path"]');
    expect([path.text(), path.attributes('title'), path.attributes('dir'), path.get('span').attributes('dir')]).toEqual(['C:\\work\\clients\\acme\\api', 'C:\\work\\clients\\acme\\api', 'rtl', 'ltr']);
    expect(wrapper.find('[data-testid="host-badge"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('feat/rail');
    expect(wrapper.findAll('button').map((button) => button.attributes('data-testid'))).toEqual(['new-chat', 'new-chat-options']);
  });

  it('shows a remote project\'s host badge before its path, which opens the host\'s card', async () => {
    const { wrapper, api } = mountHeader({ project: PROJECTS[2] });
    const badge = wrapper.get('[data-testid="host-badge"]');
    expect(badge.attributes('aria-label')).toBe('Details for prod-1');
    expect(badge.text()).toContain('prod-1');
    expect(wrapper.get('[data-testid="project-header-path"]').text()).toBe('/srv/relay');
    await badge.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledWith('h1', expect.anything());
  });

  it('shows the home folder with no project, and New chat asks no worktree until a project is known', async () => {
    const { wrapper, api } = mountHeader({ project: undefined, projectKey: undefined });
    expect(wrapper.get('[data-testid="project-header-name"]').text()).toBe('Home folder');
    expect(wrapper.find('[data-testid="project-header-where"]').exists()).toBe(false);
    await wrapper.get('[data-testid="new-chat"]').trigger('click');
    expect(api.newChat).toHaveBeenCalledWith();
    const options = wrapper.get('[data-testid="new-chat-options"]');
    expect(options.attributes('aria-disabled')).toBe('true');
    await options.trigger('click');
    expect(api.overlayRequests).toEqual([]);
  });

  it('opens the New chat menu from its chevron and starts the chat it answers', async () => {
    const { wrapper, api } = mountHeader({});
    api.answerNext({ kind: 'newChatMenu', choice: 'plain' });
    await wrapper.get('[data-testid="new-chat-options"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'newChatMenu', projectKey: 'api', projectName: 'api', shortcut: 'Ctrl+N' });
    expect(api.newChat).toHaveBeenCalledWith('api');
  });

  it('puts the folder\'s state word before its path while the folder is not there, spinning only while its chats move', () => {
    const word = (extra: Partial<ShellProject>) => {
      const { wrapper } = mountHeader({ project: project('api', LOCAL, { trusted: false, ...extra }) });
      const where = wrapper.get('[data-testid="project-header-where"]');
      const folder = where.find('[data-testid="project-header-folder"]');
      if (!folder.exists()) return undefined;
      // the word comes first, then the path, whose title is the whole path
      expect(folder.element.compareDocumentPosition(where.get('[data-testid="project-header-path"]').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(where.get('[data-testid="project-header-path"]').attributes('title')).toBe('/srv/api');
      expect(wrapper.find('[data-testid="untrusted-badge"]').exists()).toBe(false);
      return [folder.text(), folder.find('.d-spinning').exists()];
    };
    expect(word({})).toBeUndefined();
    expect(word({ presence: 'missing' })).toEqual(['Folder not found', false]);
    expect(word({ presence: 'unavailable' })).toEqual(['Not available', false]);
    expect(word({ presence: 'missing', relocation: { state: 'running', step: 'memory', done: 0, total: 0, to: '/srv/new' } })).toEqual(['Moving its chats', true]);
    expect(word({ presence: 'missing', relocation: { state: 'paused', step: 'memory', done: 0, total: 0, reason: { code: 'x', text: 'x' }, to: '/srv/new' } })).toEqual(['Move paused', false]);
    expect(word({ presence: 'missing', relocation: { state: 'refused', reason: { code: 'sameFolder', text: 'x' } } })).toEqual(['Folder not found', false]);
  });

  it("marks a project with its own look by its palette, named for the look, and an adopted worktree by its main project", () => {
    const marks = (extra: Partial<ShellProject>) => {
      const { wrapper } = mountHeader({ project: project('api', LOCAL, extra) });
      const mark = (id: string) => {
        const found = wrapper.find(`[data-testid="${id}"]`);
        return found.exists() ? [found.attributes('role'), found.attributes('aria-label'), found.attributes('title')] : undefined;
      };
      return { look: mark('project-look-mark'), worktree: mark('project-worktree') };
    };
    expect(marks({})).toEqual({ look: undefined, worktree: undefined });
    expect(marks({ look: 'full' }).look).toEqual(['img', 'Has its own theme', 'Has its own theme']);
    expect(marks({ look: 'touches' }).look).toEqual(['img', 'Has touches on its theme', 'Has touches on its theme']);
    expect(marks({ worktreeOf: 'web' }).worktree).toEqual(['img', 'A worktree of web, opened as its own project', 'A worktree of web, opened as its own project']);
  });

  it('asks the trust question from the Untrusted badge, a safety mark', async () => {
    const { wrapper, api } = mountHeader({ project: project('api', LOCAL, { trusted: false }) });
    const badge = wrapper.get('[data-testid="untrusted-badge"]');
    expect([badge.attributes('data-trusted-mark'), badge.attributes('data-mark-action'), badge.text()]).toEqual(['', '', 'Untrusted']);
    await badge.trigger('click');
    expect(api.grantTrust).toHaveBeenCalledWith('api');
  });
});
