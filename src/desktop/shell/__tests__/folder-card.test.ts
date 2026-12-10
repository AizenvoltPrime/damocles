// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { RELOCATION_STEPS } from '../../../core/project-relocation/types';
import type { ShellProject, ShellRelocation } from '../../preload/shell-channels';
import FolderCard from '../components/FolderCard.vue';
import { shellI18n } from '../i18n';
import { STATE, fakeShellApi, type FakeShellApi } from './fakes';

// A project whose folder is not there: one card in the chat list's place (docs/desktop-app.md "Locate").

const mounted: VueWrapper[] = [];
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

const BASE: ShellProject = { ...STATE.projects[0]!, presence: 'missing' };
const TO = '/w/alpha-new';
const RUNNING: ShellRelocation = { state: 'running', step: 'sessions', done: 2, total: 5, to: TO };
const PAUSED: ShellRelocation = { state: 'paused', step: 'sessions', done: 2, total: 5, reason: { code: 'conflict', text: 'The move paused.' }, to: TO, abandonable: true };
const REFUSED: ShellRelocation = { state: 'refused', reason: { code: 'sameFolder', text: "You picked the project's own folder." } };

function mountCard(project: ShellProject, api: FakeShellApi = fakeShellApi()) {
  const wrapper = mount(FolderCard, { props: { api, project }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return { wrapper, api };
}
const buttons = (wrapper: VueWrapper): Array<string | undefined> => wrapper.findAll('button').map((button) => button.attributes('data-testid'));
const shown = (wrapper: VueWrapper, id: string): string | undefined => {
  const found = wrapper.find(`[data-testid="${id}"]`);
  return found.exists() ? found.text() : undefined;
};

describe('the folder card', () => {
  it('says a missing folder is not there: title, why, path, Locate… first, Remove project, and the hint', async () => {
    const { wrapper, api } = mountCard(BASE);
    const card = wrapper.get('[data-testid="project-locate"]');
    expect(card.attributes()).toMatchObject({ 'data-state': 'absent', 'data-presence': 'missing' });
    expect(card.element.tagName).toBe('SECTION');
    expect(card.attributes('aria-labelledby')).toBe(wrapper.get('[data-testid="project-locate-title"]').attributes('id'));
    expect(shown(wrapper, 'project-locate-title')).toBe("Damocles can't find alpha");
    expect(shown(wrapper, 'project-locate-why')).toBe('Its folder may have been moved, renamed or deleted. Its chats open again once the folder is back.');
    expect(shown(wrapper, 'project-locate-path')).toBe('/w/alpha');
    expect(buttons(wrapper)).toEqual(['project-locate-button', 'project-locate-remove']);
    expect(shown(wrapper, 'project-locate-hint')).toBe('Moved or renamed? Locate its folder to keep its chats.');
    expect(wrapper.find('[data-testid="project-locate-bar"]').exists()).toBe(false);
    await wrapper.get('[data-testid="project-locate-button"]').trigger('click');
    expect(api.locateProject).toHaveBeenCalledWith('p1');
  });

  it('says why an unavailable folder is not there', () => {
    const { wrapper } = mountCard({ ...BASE, presence: 'unavailable' });
    expect(wrapper.get('[data-testid="project-locate"]').attributes('data-presence')).toBe('unavailable');
    expect(shown(wrapper, 'project-locate-why')).toBe('Its drive, network share or WSL distro is not connected or did not answer. Its chats open again once it is back.');
  });

  it("shows a running move's step, its chats, a bar with no transition under reduced motion, From and To, and no action", () => {
    const { wrapper } = mountCard({ ...BASE, relocation: RUNNING });
    expect(wrapper.get('[data-testid="project-locate"]').attributes('data-state')).toBe('running');
    expect(shown(wrapper, 'project-locate-title')).toBe("Moving alpha's chats");
    expect(shown(wrapper, 'project-locate-progress')).toBe('Moving chats: 2 of 5 chats');
    const bar = wrapper.get('[data-testid="project-locate-bar"]');
    expect(bar.attributes('role')).toBe('progressbar');
    expect(bar.attributes('aria-label')).toBe('Moving chats: 2 of 5 chats');
    // sessions is the second of eight steps, two fifths through
    expect(bar.attributes('data-percent')).toBe(String(Math.round(((1 + 2 / 5) / 8) * 100)));
    expect(bar.classes()).toContain('motion-reduce:*:transition-none');
    expect(shown(wrapper, 'project-locate-from')).toBe('From/w/alpha');
    expect(shown(wrapper, 'project-locate-to')).toBe(`To${TO}`);
    expect(wrapper.get('[data-testid="project-locate-icon"]').find('.d-spinning').exists()).toBe(true);
    expect(buttons(wrapper)).toEqual([]);
    expect(wrapper.find('[data-testid="project-locate-hint"]').exists()).toBe(false);
  });

  it('counts the bar through the steps in RELOCATION_STEPS order, Updating artifacts included', () => {
    const percent = (step: string): number => Number(mountCard({ ...BASE, relocation: { ...RUNNING, step: step as typeof RUNNING.step, done: 0 } }).wrapper.get('[data-testid="project-locate-bar"]').attributes('data-percent'));
    expect(RELOCATION_STEPS.map(percent)).toEqual(RELOCATION_STEPS.map((_step, index) => Math.round((index / RELOCATION_STEPS.length) * 100)));
    expect(shown(mountCard({ ...BASE, relocation: { ...RUNNING, step: 'artifacts' } }).wrapper, 'project-locate-progress')).toBe('Updating artifacts: 2 of 5 chats');
  });

  it('offers Retry and Stop moving… on a paused move, its reason below them, the bar in the warning tone', async () => {
    const { wrapper, api } = mountCard({ ...BASE, relocation: PAUSED });
    expect(shown(wrapper, 'project-locate-progress')).toBe('Paused. Moving chats: 2 of 5 chats');
    expect(buttons(wrapper)).toEqual(['project-locate-retry', 'project-locate-abandon', 'project-locate-remove']);
    expect(wrapper.get('[data-testid="project-locate-bar"]').classes()).toContain('*:bg-(--d-warning-fill)');
    const reason = wrapper.get('[data-testid="project-locate-reason"]');
    expect(reason.attributes()).toMatchObject({ 'data-code': 'conflict' });
    expect(reason.attributes('role')).toBeUndefined();
    expect(reason.classes()).toContain('text-(--d-danger-text)');
    expect(wrapper.get('[data-testid="project-locate-remove"]').element.compareDocumentPosition(reason.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(wrapper.find('.d-spinning').exists()).toBe(false);

    await wrapper.get('[data-testid="project-locate-retry"]').trigger('click');
    await flushPromises();
    expect(api.retryRelocation).toHaveBeenCalledWith('p1');
    api.answerNext({ kind: 'confirm', confirmed: true });
    await wrapper.get('[data-testid="project-locate-abandon"]').trigger('click');
    await flushPromises();
    expect(api.overlayRequests.at(-1)).toMatchObject({ kind: 'confirm', danger: true, detail: { label: 'New folder', text: TO } });
    expect(api.abandonRelocation).toHaveBeenCalledWith('p1');

    const { abandonable: _abandonable, ...kept } = PAUSED as Extract<ShellRelocation, { state: 'paused' }>;
    await wrapper.setProps({ project: { ...BASE, relocation: kept } });
    expect(buttons(wrapper)).toEqual(['project-locate-retry', 'project-locate-remove']);
  });

  it("shows a refusal's reason under Locate…, which stays offered, and the hint", () => {
    const { wrapper } = mountCard({ ...BASE, relocation: REFUSED });
    expect(buttons(wrapper)).toEqual(['project-locate-button', 'project-locate-remove']);
    const reason = wrapper.get('[data-testid="project-locate-reason"]');
    expect(reason.text()).toBe("You picked the project's own folder.");
    expect(wrapper.get('[data-testid="project-locate-button"]').element.compareDocumentPosition(reason.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(shown(wrapper, 'project-locate-hint')).toBe('Moved or renamed? Locate its folder to keep its chats.');
  });

  it('offers no Locate… for a folder in a chat worktree, saying why, with Remove project', () => {
    const { wrapper } = mountCard({ ...BASE, relocation: { state: 'notLocatable', reason: { code: 'chatWorktree', text: 'A chat worktree.' } } });
    expect(buttons(wrapper)).toEqual(['project-locate-remove']);
    expect(shown(wrapper, 'project-locate-reason')).toBe('A chat worktree.');
    expect(wrapper.find('[data-testid="project-locate-hint"]').exists()).toBe(false);
  });

  it('turns Locate… off naming the update a host whose server cannot move folders needs, in place of the hint', async () => {
    const remote: ShellProject = { ...BASE, key: 'ssh+h1|/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, locateUnsupported: true };
    const { wrapper, api } = mountCard(remote);
    const locate = wrapper.get('[data-testid="project-locate-button"]');
    expect(locate.attributes('disabled')).toBeDefined();
    await locate.trigger('click');
    expect(api.locateProject).not.toHaveBeenCalled();
    expect(shown(wrapper, 'project-locate-unsupported')).toBe('Update Damocles on prod-1 to locate this folder.');
    expect(wrapper.find('[data-testid="project-locate-hint"]').exists()).toBe(false);
  });

  it('speaks a refusal or a pause from an alert region mounted empty, and nothing for a running move', async () => {
    const { wrapper } = mountCard(BASE);
    const alert = () => document.querySelector('[role="alert"][data-testid="project-locate-alert"][data-project-key="p1"]');
    expect(alert()?.textContent?.trim()).toBe('');
    await wrapper.setProps({ project: { ...BASE, relocation: REFUSED } });
    expect(alert()?.textContent?.trim()).toBe("You picked the project's own folder.");
    await wrapper.setProps({ project: { ...BASE, relocation: PAUSED } });
    expect(alert()?.textContent?.trim()).toBe('The move paused.');
    await wrapper.setProps({ project: { ...BASE, relocation: { ...RUNNING, reason: { code: 'memoryReadOnly', text: 'Memories wait.' } } } });
    expect(alert()?.textContent?.trim()).toBe('');
    // a running move's waiting reason is progress, not an error
    expect(wrapper.get('[data-testid="project-locate-reason"]').classes()).not.toContain('text-(--d-danger-text)');
  });

  it('keeps Locate… focused and busy while main answers, then hands focus to the title as the move starts', async () => {
    let answer!: () => void;
    const api = fakeShellApi([], { locateProject: vi.fn(() => new Promise<void>((resolve) => { answer = resolve; })) });
    const { wrapper } = mountCard(BASE, api);
    const locate = wrapper.get('[data-testid="project-locate-button"]');
    (locate.element as HTMLElement).focus();
    await locate.trigger('click');
    expect([locate.attributes('aria-disabled'), locate.attributes('aria-busy'), locate.attributes('disabled')]).toEqual(['true', 'true', undefined]);
    await locate.trigger('click');
    expect(api.locateProject).toHaveBeenCalledOnce();
    answer();
    await flushPromises();
    await wrapper.setProps({ project: { ...BASE, relocation: RUNNING } });
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-testid="project-locate-title"]').element);
  });

  it('says a refused removal from an alert region mounted empty, and Remove project asks main', async () => {
    const api = fakeShellApi([], { removeProject: vi.fn(async () => ({ ok: false as const, reason: 'a terminal is running' })) });
    const { wrapper } = mountCard(BASE, api);
    const refusal = wrapper.get('[data-testid="project-locate-remove-refusal"]');
    expect([refusal.attributes('role'), refusal.text()]).toEqual(['alert', '']);
    await wrapper.get('[data-testid="project-locate-remove"]').trigger('click');
    await flushPromises();
    expect(api.removeProject).toHaveBeenCalledWith('p1');
    expect(wrapper.get('[data-testid="project-locate-remove-refusal"]').element).toBe(refusal.element);
    expect(refusal.text()).toBe('Could not remove project alpha: a terminal is running');
  });

  it('asks main once while a removal is under way, busy and still focusable, and logs one that failed', async () => {
    let answer!: () => void;
    const api = fakeShellApi([], { removeProject: vi.fn(() => new Promise<never>((_resolve, reject) => { answer = () => reject(new Error('ipc')); })) });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { wrapper } = mountCard(BASE, api);
    const remove = wrapper.get('[data-testid="project-locate-remove"]');
    await remove.trigger('click');
    await remove.trigger('click');
    expect(api.removeProject).toHaveBeenCalledOnce();
    expect([remove.attributes('aria-busy'), remove.attributes('aria-disabled'), remove.attributes('disabled')]).toEqual(['true', 'true', undefined]);
    answer();
    await flushPromises();
    expect(logged).toHaveBeenCalledWith('[projects] removing the project failed', expect.any(Error));
    expect(remove.attributes('aria-busy')).toBeUndefined();
  });

  it("keeps each path's end, the folder's name, cutting it from the start", () => {
    const paths = (project: ShellProject) => {
      const { wrapper } = mountCard(project);
      return ['project-locate-path', 'project-locate-from', 'project-locate-to'].flatMap((id) => {
        const found = wrapper.find(`[data-testid="${id}"] [dir="rtl"]`);
        return found.exists() ? [[id, found.attributes('title'), found.get('[dir="ltr"]').text()]] : [];
      });
    };
    expect(paths(BASE)).toEqual([['project-locate-path', '/w/alpha', '/w/alpha']]);
    expect(paths({ ...BASE, relocation: RUNNING })).toEqual([['project-locate-from', '/w/alpha', '/w/alpha'], ['project-locate-to', TO, TO]]);
  });

  it('shows an indeterminate bar for a step this app does not know, never 0 or the last step\'s share', async () => {
    const { wrapper } = mountCard({ ...BASE, relocation: RUNNING });
    const bar = () => wrapper.get('[data-testid="project-locate-bar"]');
    expect(bar().attributes('aria-valuenow')).toBe(String(Math.round(((1 + 2 / 5) / 8) * 100)));
    await wrapper.setProps({ project: { ...BASE, relocation: { ...RUNNING, step: 'newerStep' as typeof RUNNING.step } } });
    expect([bar().attributes('aria-valuenow'), bar().attributes('data-state'), bar().attributes('data-percent')]).toEqual([undefined, 'indeterminate', undefined]);
    expect(bar().classes()).toContain('d-sweep-bar');
    expect(shown(wrapper, 'project-locate-progress')).toBe('Moving: 2 of 5 chats');
  });

  it('has no fixed width, so a long Greek word wraps', async () => {
    shellI18n.global.locale.value = 'el';
    const { wrapper } = mountCard({ ...BASE, name: 'Αντικειμενοστραφήςπρογραμματισμός', relocation: PAUSED });
    const card = wrapper.get('[data-testid="project-locate"]');
    const fixed = /^(w|min-w|max-w)-(?!0$|full$|none$).+|^truncate$/;
    expect(card.classes().filter((name) => fixed.test(name))).toEqual([]);
    expect(wrapper.get('[data-testid="project-locate-title"]').classes()).toContain('wrap-anywhere');
    expect(shown(wrapper, 'project-locate-title')).toBe('Μετακίνηση των συνομιλιών του Αντικειμενοστραφήςπρογραμματισμός');
    expect(shown(wrapper, 'project-locate-retry')).toBe('Επανάληψη');
    expect(wrapper.get('[data-testid="project-locate-reason"]').classes()).toContain('wrap-anywhere');
  });
});
