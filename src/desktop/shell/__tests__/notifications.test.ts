// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import type { OverlayRequest, OverlayToast } from '../../preload/overlay-channels';
import type { NotificationBody, NotificationEntry } from '../../preload/notifications';
import NotifierApp from '../overlay/NotifierApp.vue';
import OverlayApp from '../overlay/OverlayApp.vue';
import TitleBar from '../components/TitleBar.vue';
import { shellI18n } from '../i18n';
import el from '../locales/el.json' with { type: 'json' };
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { FakeResizeObserver, PAGE_PROVIDE, fakeOverlayApi, fakeShellApi, STATE, type FakeOverlayApi } from './fakes';

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;

function mountOverlay(): VueWrapper {
  const wrapper = mount(OverlayApp, {
    props: { api, settingsBridge: createOverlaySettingsBridge(api) },
    global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

// The desktop popup window's page, the only one that renders toasts.
function mountNotifier(): VueWrapper {
  const wrapper = mount(NotifierApp, {
    props: { api },
    global: { plugins: [shellI18n], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

async function open(wrapper: VueWrapper, id: string, request: OverlayRequest): Promise<void> {
  api.request(id, request);
  await flushPromises();
  await wrapper.vm.$nextTick();
}

// The text an aria-labelledby or aria-describedby list of ids reads out, in order.
function referenced(wrapper: VueWrapper, ids: string | undefined): string {
  return (ids ?? '').split(' ').filter(Boolean).map((id) => wrapper.get(`#${id}`).text()).join(' ');
}

const press = (key: string, init: KeyboardEventInit = {}): void => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
};

const CHAT = { project: { key: 'p1', name: 'acme' }, title: 'Rate-limit the /login route' };
const APPROVAL: NotificationBody = { kind: 'approval', chat: CHAT, summary: 'edit src/routes/auth.ts (+7 lines).' };

function toast(id: string, body: NotificationBody, remainingMs = 12_000): OverlayToast {
  return { id, at: Date.now(), lifeMs: 12_000, remainingMs, body };
}

function entry(id: string, body: NotificationBody, read = false): NotificationEntry {
  return { id, at: Date.now() - 5 * 60_000, read, body };
}

const CENTER: OverlayRequest = { kind: 'notifications', anchor: { x: 900, y: 6, width: 30, height: 28 } };

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  api = fakeOverlayApi();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('notification toasts', () => {
  it('render a kind as the reference does: project avatar, header, title, coloured lead and action pill', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('a1', APPROVAL));
    await flushPromises();

    const card = wrapper.get('[data-toast-id="a1"]');
    expect(card.attributes('data-kind')).toBe('approval');
    expect(card.text()).toContain('Damocles');
    expect(card.text()).toContain('acme');
    expect(card.text()).toContain('Rate-limit the /login route');
    expect(card.get('.line-clamp-2').text()).toBe('Needs your approval to edit src/routes/auth.ts (+7 lines).');
    expect(card.get('.line-clamp-2 span').classes()).toContain('text-(--d-warning)');
    expect(card.find('.project-avatar').text()).toBe('A');
    const primary = card.get('[data-toast-primary]');
    expect(primary.text()).toBe('Review');
    expect(primary.classes()).toEqual(expect.arrayContaining(['bg-(--d-warning-fill)/16', 'text-(--d-warning-text)']));
    expect(wrapper.get('[data-testid="overlay-toasts-assertive"]').text()).toContain('Needs your approval to');

    await primary.trigger('click');
    expect(api.resolveToast).toHaveBeenCalledWith('a1', 'open');
  });

  it('starts the life bar at the share of life main says is left, and holds the life while hovered or focused', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('d1', { kind: 'done', chat: CHAT, durationMs: 252_000 }, 6_000));
    await flushPromises();

    const card = wrapper.get('[data-toast-id="d1"]');
    expect(card.text()).toContain('Finished in 4m 12s.');
    const life = card.get('[data-testid="overlay-toast-life"]');
    const style = (life.element as HTMLElement).style;
    expect(Number(style.getPropertyValue('--life-from'))).toBeCloseTo(0.5, 1);
    expect(Number.parseFloat(style.animationDuration)).toBeGreaterThan(5_500);
    expect(Number.parseFloat(style.animationDuration)).toBeLessThanOrEqual(6_000);
    expect(life.classes()).toContain('bg-(--d-success-fill)');

    await card.trigger('mouseenter');
    expect(api.holdToast).toHaveBeenLastCalledWith('d1', true);
    (card.get('[data-toast-primary]').element as HTMLElement).focus();
    await card.trigger('focusin');
    await card.trigger('mouseleave');
    // Focus still holds it.
    expect(api.holdToast).toHaveBeenCalledTimes(1);
    await card.trigger('focusout');
    expect(api.holdToast).toHaveBeenLastCalledWith('d1', false);
  });

  it('shows no life bar on a toast main never times out', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast({ ...toast('s1', { kind: 'notice', severity: 'error', message: 'The engine stopped.', actions: ['Restart'] }), sticky: true });
    api.toast(toast('i1', { kind: 'notice', severity: 'info', message: 'Saved.', actions: [] }));
    await flushPromises();
    expect(wrapper.find('[data-toast-id="s1"] [data-testid="overlay-toast-life"]').exists()).toBe(false);
    expect(wrapper.find('[data-toast-id="i1"] [data-testid="overlay-toast-life"]').exists()).toBe(true);
  });

  it('dismisses with the close button, never opening, and opens from a click on the card', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 0, 2, 9, 0));
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('e1', { kind: 'error', chat: CHAT, reason: 'rateLimit', windowLabel: 'Session (5hr)', resetsAt: new Date(2026, 0, 2, 14, 5).getTime() }));
    api.toast(toast('e2', { kind: 'error', chat: CHAT, reason: 'error', message: 'Overloaded' }));
    await flushPromises();

    expect(wrapper.get('[data-toast-id="e1"]').text()).toContain('Paused: The Session (5hr) limit was reached. Resets at 14:05.');
    expect(wrapper.get('[data-toast-id="e2"]').text()).toContain('Paused: Overloaded');
    await wrapper.get('[data-toast-id="e1"] [data-testid="overlay-toast-dismiss"]').trigger('click');
    expect(api.resolveToast).toHaveBeenLastCalledWith('e1', undefined);
    await wrapper.get('[data-toast-id="e2"] .line-clamp-2').trigger('click');
    expect(api.resolveToast).toHaveBeenLastCalledWith('e2', 'open');
  });

  it('shows a usage crossing under Usage with the app\'s avatar, the plan and window, and a later day\'s reset with its weekday', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2025, 11, 31, 9, 0));
    const wrapper = mountNotifier();
    await flushPromises();
    const resetsAt = new Date(2026, 0, 2, 18, 0).getTime();
    api.toast(toast('u1', { kind: 'limit', reason: 'usage', windowLabel: '5-hour window', threshold: 80, utilization: 85, resetsAt, planName: 'Max 20x' }, 9000));
    await flushPromises();

    const card = wrapper.get('[data-toast-id="u1"]');
    expect(card.attributes('data-kind')).toBe('limit');
    expect(card.text()).toContain('Damocles·Usage');
    expect(card.text()).toContain('Max 20x · 5-hour window');
    expect(card.get('.line-clamp-2').text()).toBe('Heads up: 85% used. Resets Friday 18:00.');
    expect(card.find('.project-avatar').exists()).toBe(false);
    expect(card.get('[data-toast-primary]').text()).toBe('View usage');
  });

  it('names the full window a rate limit paused the chat on and its reset, today by the clock and a later day with its weekday, and gives no time without a window (D55)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // A Friday.
    vi.setSystemTime(new Date(2026, 0, 2, 9, 0));
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('today', { kind: 'error', chat: CHAT, reason: 'rateLimit', windowLabel: 'Session (5hr)', resetsAt: new Date(2026, 0, 2, 14, 5).getTime() }));
    api.toast(toast('later', { kind: 'error', chat: CHAT, reason: 'rateLimit', windowLabel: 'Weekly', resetsAt: new Date(2026, 0, 5, 18, 0).getTime() }));
    api.toast(toast('none', { kind: 'error', chat: CHAT, reason: 'rateLimit', resetsAt: new Date(2026, 0, 2, 14, 5).getTime() }));
    await flushPromises();

    const message = (id: string): string => wrapper.get(`[data-toast-id="${id}"] .line-clamp-2`).text();
    expect(message('today')).toBe('Paused: The Session (5hr) limit was reached. Resets at 14:05.');
    expect(message('later')).toBe('Paused: The Weekly limit was reached. Resets Monday 18:00.');
    expect(message('none')).toBe('Paused: The rate limit was reached.');

    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(message('today')).toBe('Σε παύση: Συμπληρώθηκε το όριο «Session (5hr)». Επαναφέρεται στις 14:05.');
    expect(message('later')).toBe('Σε παύση: Συμπληρώθηκε το όριο «Weekly». Επαναφέρεται Δευτέρα στις 18:00.');
  });
});

describe('host badge tone', () => {
  const ON_PROD = { ...CHAT, host: 'prod-1', hostColor: 'danger' as const };
  const badge = (root: Element): Element => root.querySelector('[data-testid="host-name-badge"]')!;

  it("tints a toast's host badge with its tone, keeps a host without one muted, and recolors a showing toast in place", async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('a1', { ...APPROVAL, chat: ON_PROD }));
    api.toast(toast('n1', { kind: 'notice', severity: 'info', message: 'Reconnected', actions: [], host: 'lab' }));
    await flushPromises();
    expect(badge(wrapper.get('[data-toast-id="a1"]').element).classList.contains('d-hue-red')).toBe(true);
    expect(badge(wrapper.get('[data-toast-id="n1"]').element).classList.contains('d-tone-muted')).toBe(true);
    api.toast(toast('a1', { ...APPROVAL, chat: { ...ON_PROD, host: 'prod-eu', hostColor: 'info' } }));
    await flushPromises();
    expect(wrapper.findAll('[data-toast-id="a1"]')).toHaveLength(1);
    const recolored = badge(wrapper.get('[data-toast-id="a1"]').element);
    expect(recolored.classList.contains('d-hue-indigo')).toBe(true);
    // the badge swaps the old name for the new one
    await vi.waitFor(() => expect(recolored.textContent).toContain('prod-eu'));
  });

  it("tints a center row's host badge and follows main's push after a recolor", async () => {
    api.center.state = { entries: [entry('e1', { ...APPROVAL, chat: ON_PROD })], doNotDisturb: false, popupsOff: false };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();
    const row = (): Element => wrapper.get('[data-testid="notification-row"]').element;
    expect(badge(row()).classList.contains('d-hue-red')).toBe(true);
    api.pushNotifications({ entries: [entry('e1', { ...APPROVAL, chat: { ...ON_PROD, hostColor: 'success' } })], doNotDisturb: false, popupsOff: false });
    await flushPromises();
    expect(badge(row()).classList.contains('d-hue-green')).toBe(true);
    api.pushNotifications({ entries: [entry('e1', { ...APPROVAL, chat: { ...CHAT, host: 'prod-1' } })], doNotDisturb: false, popupsOff: false });
    await flushPromises();
    expect(badge(row()).classList.contains('d-tone-muted')).toBe(true);
  });
});

describe('popup sound', () => {
  it('plays main\'s chimes on the popup page and closes its audio context with the page', async () => {
    const contexts: Array<{ closed: number; gains: number }> = [];
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      currentTime = 0;
      destination = {};
      readonly record = { closed: 0, gains: 0 };
      constructor() {
        contexts.push(this.record);
      }
      createGain() {
        this.record.gains++;
        return { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (node: unknown) => node, disconnect() {} };
      }
      createOscillator() {
        return { type: '', frequency: { value: 0 }, onended: null, connect: (node: unknown) => node, disconnect() {}, start() {}, stop() {} };
      }
      async close() {
        this.record.closed++;
      }
    });
    const wrapper = mountNotifier();
    await flushPromises();
    expect(contexts).toHaveLength(0);

    api.chime('attention');
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.gains).toBeGreaterThan(1);
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    expect(contexts[0]!.closed).toBe(1);
    // Unsubscribed with the page.
    api.chime('attention');
    expect(contexts).toHaveLength(1);
  });
});

describe('message dialog', () => {
  const SWITCH: OverlayRequest = {
    kind: 'message',
    severity: 'warning',
    message: 'Switch this panel to beta?',
    detail: 'This starts a new conversation.',
    actions: ['Start new conversation'],
    cancelLabel: 'Cancel',
    defaultAction: 0,
  };

  it('is an alertdialog on the modal layer that focuses its default action and answers its index', async () => {
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'm1', SWITCH);

    const dialog = wrapper.get('[role="alertdialog"]');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(dialog.attributes('data-severity')).toBe('warning');
    // The severity is part of the name, so a screen reader says it.
    expect(referenced(wrapper, dialog.attributes('aria-labelledby'))).toBe('Warning Switch this panel to beta?');
    expect(referenced(wrapper, dialog.attributes('aria-describedby'))).toContain('This starts a new conversation.');
    expect((dialog.element.parentElement as HTMLElement).style.zIndex).toBe('60');
    const action = wrapper.get('[data-testid="overlay-message-action-0"]');
    expect(document.activeElement).toBe(action.element);

    await action.trigger('click');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m1', { kind: 'message', action: 0 }));
  });

  it('focuses Cancel without a default action, and Escape answers Cancel', async () => {
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'm2', { kind: 'message', severity: 'danger', message: 'Reload?', actions: ['Reload Window'], cancelLabel: 'Cancel' });

    expect(document.activeElement).toBe(wrapper.get('[data-testid="overlay-message-cancel"]').element);
    expect(wrapper.get('[role="alertdialog"]').attributes('data-severity')).toBe('danger');
    press('Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m2', { kind: 'message', action: null }));
  });

  it('shows a link\'s address whole in the scrolling part, as part of its description, with Cancel filled and focused', async () => {
    const wrapper = mountOverlay();
    await flushPromises();
    const address = `https://example.com/${'a'.repeat(2048 - 'https://example.com/'.length)}`;
    await open(wrapper, 'm7', { kind: 'message', severity: 'info', message: 'Open this address from lease-agreement.pdf?', address, actions: ['Open'], cancelLabel: 'Cancel' });

    const shown = wrapper.get('[data-testid="overlay-message-address"]');
    expect(shown.text()).toBe(address);
    expect(shown.attributes('dir')).toBe('ltr');
    expect(shown.attributes('translate')).toBe('no');
    // A long address scrolls between the title and the buttons, so neither is ever cut off.
    expect(wrapper.get('[data-testid="overlay-dialog-scroll"]').element.contains(shown.element)).toBe(true);
    const dialog = wrapper.get('[role="alertdialog"]');
    expect(dialog.attributes('aria-describedby')?.split(' ')).toContain(shown.attributes('id'));
    // The question names the dialog as the design does, with no severity word before it.
    expect(referenced(wrapper, dialog.attributes('aria-labelledby'))).toBe('Open this address from lease-agreement.pdf?');
    const cancel = wrapper.get('[data-testid="overlay-message-cancel"]');
    expect(document.activeElement).toBe(cancel.element);
    expect(cancel.classes()).toContain('font-semibold');
    expect(wrapper.get('[data-testid="overlay-message-action-0"]').classes()).not.toContain('font-semibold');
    press('Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m7', { kind: 'message', action: null }));
  });

  it('shows only its actions when it has no cancel label, and Escape still cancels it', async () => {
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'm3', { kind: 'message', severity: 'warning', message: 'Save the changes to a.ts?', actions: ['Save', "Don't Save"], defaultAction: 0 });

    expect(wrapper.find('[data-testid="overlay-message-cancel"]').exists()).toBe(false);
    expect(wrapper.findAll('[role="alertdialog"] button').map((button) => button.text())).toEqual(['Save', "Don't Save"]);
    expect(document.activeElement).toBe(wrapper.get('[data-testid="overlay-message-action-0"]').element);
    await wrapper.get('[data-testid="overlay-message-action-1"]').trigger('click');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m3', { kind: 'message', action: 1 }));

    await open(wrapper, 'm4', { kind: 'message', severity: 'warning', message: 'Save?', actions: ['Save', "Don't Save"], defaultAction: 0 });
    press('Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m4', { kind: 'message', action: null }));
  });

  it('shows a checkbox above the buttons, keeps focus on the default action, ignores Enter on the box and answers its state', async () => {
    const CONFLICT: OverlayRequest = {
      kind: 'message',
      severity: 'warning',
      message: '"app.ts" already exists in src',
      detail: 'Replace it with the one you are copying, keep both, or skip it.',
      actions: ['Skip', 'Keep both', 'Replace'],
      cancelLabel: 'Cancel',
      defaultAction: 1,
      checkbox: { label: 'Apply to all remaining conflicts (2)', checked: false },
    };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'm5', CONFLICT);

    const box = wrapper.get('[data-testid="overlay-message-checkbox"]');
    expect(box.attributes('role')).toBe('checkbox');
    expect(box.attributes('aria-checked')).toBe('false');
    expect(wrapper.get(`label[for="${box.attributes('id')}"]`).text()).toBe('Apply to all remaining conflicts (2)');
    expect(document.activeElement).toBe(wrapper.get('[data-testid="overlay-message-action-1"]').element);
    // Tab order: the box comes before the buttons
    const order = [...wrapper.get('[role="alertdialog"]').element.querySelectorAll('button')];
    expect(order.indexOf(box.element as HTMLButtonElement)).toBe(0);

    await box.trigger('click');
    expect(box.attributes('aria-checked')).toBe('true');
    (box.element as HTMLElement).focus();
    await box.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(api.answer).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="overlay-message-action-2"]').trigger('click');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m5', { kind: 'message', action: 2, checked: true }));

    await open(wrapper, 'm6', { ...CONFLICT, checkbox: { label: "Don't ask again", checked: true } });
    expect(wrapper.get('[data-testid="overlay-message-checkbox"]').attributes('aria-checked')).toBe('true');
    press('Escape');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('m6', { kind: 'message', action: null, checked: true }));
  });

  // The control that asked disables itself while the question is up and focus falls to the body. Each step awaits the
  // answer or the mutation itself, and the tests fake setTimeout, so the 5 s give-up runs only when a test advances it.
  async function askAndAnswer(wrapper: VueWrapper, id: string, control: HTMLButtonElement): Promise<void> {
    control.disabled = true;
    (document.activeElement as HTMLElement | null)?.blur();
    const answered = new Promise<void>((resolve) => {
      vi.mocked(api.answer).mockImplementation(() => resolve());
    });
    await open(wrapper, id, { kind: 'message', severity: 'warning', message: 'Switch?', actions: ['Switch'], cancelLabel: 'Cancel', defaultAction: 0 });
    press('Escape');
    await answered;
    await flushPromises();
    expect(api.answer).toHaveBeenCalledWith(id, { kind: 'message', action: null });
    expect(document.activeElement).not.toBe(control);
  }

  it('returns focus to the select that asked, once its row is enabled again, though it dropped focus while asking', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const wrapper = mountOverlay();
    await flushPromises();
    const trigger = document.createElement('button');
    trigger.setAttribute('aria-controls', 'listbox-1');
    const listbox = document.createElement('div');
    listbox.id = 'listbox-1';
    listbox.setAttribute('role', 'listbox');
    const option = document.createElement('button');
    listbox.append(option);
    document.body.append(trigger, listbox);
    // The user picks an option, and the listbox closes.
    option.focus();
    listbox.remove();

    await askAndAnswer(wrapper, 'm3', trigger);
    trigger.disabled = false;
    await flushPromises();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('returns focus to a switch in a panel another control merely controls, and finds a popup\'s opener among several ids', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const wrapper = mountOverlay();
    await flushPromises();
    // The settings search box controls the section panel every row sits in; it never asked anything.
    const search = document.createElement('input');
    search.setAttribute('aria-controls', 'panel-1');
    const panel = document.createElement('section');
    panel.id = 'panel-1';
    panel.setAttribute('role', 'tabpanel');
    const toggle = document.createElement('button');
    toggle.setAttribute('role', 'switch');
    panel.append(toggle);
    document.body.append(search, panel);
    toggle.focus();

    await askAndAnswer(wrapper, 'm4', toggle);
    toggle.disabled = false;
    await flushPromises();
    expect(document.activeElement).toBe(toggle);

    // A combobox naming its listbox among other ids.
    const combobox = document.createElement('button');
    combobox.setAttribute('aria-controls', 'hint-1 listbox-2');
    const listbox = document.createElement('div');
    listbox.id = 'listbox-2';
    listbox.setAttribute('role', 'listbox');
    const option = document.createElement('div');
    option.tabIndex = -1;
    listbox.append(option);
    panel.append(combobox, listbox);
    option.focus();
    listbox.remove();

    await askAndAnswer(wrapper, 'm5', combobox);
    combobox.disabled = false;
    await flushPromises();
    expect(document.activeElement).toBe(combobox);

    // Past the wait, a control enabled again no longer takes focus.
    await askAndAnswer(wrapper, 'm6', combobox);
    vi.advanceTimersByTime(5000);
    combobox.disabled = false;
    await flushPromises();
    expect(document.activeElement).not.toBe(combobox);
    search.remove();
    panel.remove();
  });
});

describe('notification center', () => {
  it('lists the entries newest first with unread dots, and opening a row answers it', async () => {
    api.center.state = {
      entries: [
        entry('n2', { kind: 'question', chat: CHAT, summary: 'Retry on 5xx too?' }),
        entry('n1', { kind: 'limit', reason: 'usage', windowLabel: '5-hour window', threshold: 80, utilization: 85, planName: 'Max 20x' }, true),
      ],
      doNotDisturb: false,
      popupsOff: false,
    };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();

    expect(wrapper.get('[data-testid="notification-count"]').text()).toBe('2');
    const rows = wrapper.findAll('[data-testid="notification-row"]');
    expect(rows.map((row) => row.attributes('data-entry-id'))).toEqual(['n2', 'n1']);
    expect(rows[0]!.text()).toContain('Asks: Retry on 5xx too?');
    expect(rows[0]!.text()).toContain('5m ago');
    expect(rows[0]!.text()).toContain('Unread');
    expect(rows[1]!.text()).toContain('Max 20x · 5-hour window');
    expect(rows[1]!.text()).not.toContain('Unread');
    expect(document.activeElement).toBe(rows[0]!.element);

    press('ArrowDown');
    expect(document.activeElement).toBe(rows[1]!.element);
    press('ArrowDown');
    expect(document.activeElement).toBe(rows[0]!.element);

    await rows[1]!.trigger('click');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'notifications', action: 'open', entryId: 'n1' }));
  });

  it('turns Do not disturb on, clears the log and says when the log is empty, with only its caption in the footer', async () => {
    api.center.state = { entries: [entry('n1', APPROVAL)], doNotDisturb: false, popupsOff: false };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();

    expect(wrapper.get('[data-testid="notification-dnd-subtitle"]').text()).toBe('Pop-ups show when a chat needs you');
    // Named by its heading alone, with the subtitle as its description rather than also in its name.
    const dnd = wrapper.get('[data-testid="notification-dnd"]');
    expect(referenced(wrapper, dnd.attributes('aria-labelledby'))).toBe('Do not disturb');
    expect(referenced(wrapper, dnd.attributes('aria-describedby'))).toBe('Pop-ups show when a chat needs you');
    await dnd.trigger('click');
    expect(api.setDoNotDisturb).toHaveBeenCalledWith(true);
    api.pushNotifications({ entries: [entry('n1', APPROVAL)], doNotDisturb: true, popupsOff: false });
    await flushPromises();
    expect(wrapper.get('[data-testid="notification-dnd-subtitle"]').text()).toBe('No pop-ups. They still collect here');
    expect(wrapper.get('[data-testid="notification-dnd"]').attributes('aria-checked')).toBe('true');

    const clear = wrapper.get('[data-testid="notification-clear"]');
    (clear.element as HTMLElement).focus();
    await clear.trigger('click');
    expect(api.clearNotifications).toHaveBeenCalled();
    api.pushNotifications({ entries: [], doNotDisturb: true, popupsOff: true });
    await flushPromises();
    expect(wrapper.get('[data-testid="notification-empty"]').text()).toBe('You’re all caught up');
    expect(wrapper.find('[data-testid="notification-clear"]').exists()).toBe(false);
    // Clear all went with the log while it had focus; focus stays in the center, on the switch.
    expect(document.activeElement).toBe(wrapper.get('[data-testid="notification-dnd"]').element);
    expect(wrapper.get('[data-testid="notification-dnd-subtitle"]').text()).toBe('Pop-ups are turned off in Settings');

    const footer = wrapper.get('[data-testid="notification-footer"]');
    expect(footer.text()).toBe('Approvals, plans, questions and finished chats');
    expect(footer.find('button').exists()).toBe(false);
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('keeps main\'s state when Clear all or Do not disturb answers closed or fails, says which failed, and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      api.center.state = { entries: [entry('n1', APPROVAL)], doNotDisturb: false, popupsOff: false };
      // Plain functions: a vi.fn would itself handle the promise it returns.
      const asked: string[] = [];
      let fail = false;
      const answer = async (): Promise<{ ok: false; reason: 'closed' }> => {
        if (fail) throw new Error('the log could not be written');
        return { ok: false, reason: 'closed' };
      };
      api.clearNotifications = () => {
        asked.push('clear');
        return answer();
      };
      api.setDoNotDisturb = (on: boolean) => {
        asked.push(`dnd ${on}`);
        return answer();
      };
      const wrapper = mountOverlay();
      await flushPromises();
      await open(wrapper, 'c1', CENTER);
      await flushPromises();

      const failure = (): string | undefined => {
        const notice = wrapper.find('[data-testid="notification-action-failed"]');
        return notice.exists() ? notice.text() : undefined;
      };
      const settle = async (): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await flushPromises();
      };
      for (const failing of [false, true]) {
        fail = failing;
        await wrapper.get('[data-testid="notification-clear"]').trigger('click');
        await settle();
        expect(failure()).toBe(failing ? 'Damocles could not clear the notifications.' : undefined);
        await wrapper.get('[data-testid="notification-dnd"]').trigger('click');
        await settle();
        expect(failure()).toBe(failing ? 'Damocles could not change Do not disturb.' : undefined);
        expect(wrapper.findAll('[data-testid="notification-row"]')).toHaveLength(1);
        expect(wrapper.get('[data-testid="notification-dnd"]').attributes('aria-checked')).toBe('false');
      }
      expect(wrapper.get('[data-testid="notification-action-failed"]').attributes('role')).toBe('alert');
      expect(asked).toEqual(['clear', 'dnd true', 'clear', 'dnd true']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('says the notifications could not load, never that the log is empty, when its first read fails, until main pushes its state', async () => {
    api.center.state = { entries: [entry('n1', APPROVAL)], doNotDisturb: false, popupsOff: false };
    vi.mocked(api.getNotifications).mockRejectedValueOnce(new Error('the center could not be read'));
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();
    expect(wrapper.find('[data-testid="notification-empty"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="notification-load-failed"]').text()).toBe('The notifications could not load.');
    api.pushNotifications({ entries: [entry('n1', APPROVAL)], doNotDisturb: false, popupsOff: false });
    await flushPromises();
    expect(wrapper.find('[data-testid="notification-load-failed"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="notification-row"]')).toHaveLength(1);
  });

  it('shows an empty center, with no failure, when its first read answers closed', async () => {
    api.center.state = { entries: [entry('n1', APPROVAL)], doNotDisturb: true, popupsOff: false };
    vi.mocked(api.getNotifications).mockResolvedValueOnce({ ok: false, reason: 'closed' });
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();
    expect(wrapper.findAll('[data-testid="notification-row"]')).toHaveLength(0);
    expect(wrapper.get('[data-testid="notification-dnd"]').attributes('aria-checked')).toBe('false');
    // A push is the newer state and still lands.
    api.pushNotifications({ entries: [entry('n1', APPROVAL)], doNotDisturb: true, popupsOff: false });
    await flushPromises();
    expect(wrapper.findAll('[data-testid="notification-row"]')).toHaveLength(1);
  });

  it('colours a row\'s lead in its tone\'s text shade, which keeps AA on the hovered or focused row (D48), and names a rate limit\'s full window (D55)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 0, 2, 9, 0));
    api.center.state = {
      entries: [
        entry('n3', { kind: 'error', chat: CHAT, reason: 'rateLimit', windowLabel: 'Weekly' }),
        entry('n2', { kind: 'question', chat: CHAT, summary: 'Retry on 5xx too?' }),
        entry('n1', APPROVAL),
      ],
      doNotDisturb: false,
      popupsOff: false,
    };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();

    const leads = wrapper.findAll('[data-testid="notification-row"] .line-clamp-2 > span');
    expect(leads.map((lead) => lead.classes().find((name) => name.startsWith('text-')))).toEqual([
      'text-(--d-danger-text)',
      'text-(--d-info-text)',
      'text-(--d-warning-text)',
    ]);
    expect(wrapper.findAll('[data-testid="notification-row"]')[0]!.text()).toContain('Paused: The Weekly limit was reached.');
    expect(wrapper.findAll('[data-testid="notification-row"]')[0]!.text()).not.toContain('Resets');
  });

  it('offers the actions of a notice awaiting its answer under its row, and answers with the chosen one', async () => {
    const halted: NotificationBody = { kind: 'notice', severity: 'error', message: 'The Damocles engine stopped unexpectedly 4 times in 5 minutes, so it was not restarted.', actions: ['Restart'] };
    api.center.state = {
      entries: [{ ...entry('n2', halted), awaitingAnswer: true }, entry('n1', { kind: 'notice', severity: 'info', message: 'Done', actions: ['Open'] })],
      doNotDisturb: false,
      popupsOff: false,
    };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();

    const actions = wrapper.findAll('[data-testid="notification-row-action"]');
    expect(actions.map((action) => action.text())).toEqual(['Restart']);
    expect(actions[0]!.classes()).toEqual(expect.arrayContaining(['bg-(--d-danger-fill)/16', 'text-(--d-danger-text)']));
    await actions[0]!.trigger('click');
    await vi.waitFor(() => expect(api.answer).toHaveBeenCalledWith('c1', { kind: 'notifications', action: 'answer', entryId: 'n2', index: 0 }));
  });

  it('virtualizes a log past 200 entries', async () => {
    api.center.state = {
      entries: Array.from({ length: 250 }, (_, index) => entry(`n${index}`, { kind: 'done', chat: CHAT })),
      doNotDisturb: false,
      popupsOff: false,
    };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();

    expect(wrapper.get('[data-testid="notification-count"]').text()).toBe('250');
    const rendered = wrapper.findAll('[data-testid="notification-row"]').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(250);
  });
});

describe('title bar bell', () => {
  it('shows the unseen count on a badge, rings for a new attention entry, keeps the pop-up state in its label and opens the center under the bell', async () => {
    const shell = fakeShellApi();
    const wrapper = mount(TitleBar, { props: { api: shell, state: STATE }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    const bell = wrapper.get('[data-testid="notification-bell"]');
    expect(bell.attributes('title')).toBe('Notifications');
    expect(wrapper.find('[data-testid="notification-badge"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="notification-bell-icon"]').classes()).not.toContain('bell-ring');

    await wrapper.setProps({ state: { ...STATE, notifications: { unseen: 3, doNotDisturb: false, popupsOff: false, attention: 1 } } });
    const badge = wrapper.get('[data-testid="notification-badge"]');
    expect(badge.text()).toBe('3');
    expect(badge.classes()).toEqual(expect.arrayContaining(['bg-(--d-warning-fill)', 'text-(--d-on-warning)', 'bell-badge-pop']));
    expect(wrapper.get('[data-testid="notification-bell-icon"]').classes()).toContain('bell-ring');
    expect(bell.attributes('aria-label')).toBe('Notifications, 3 new');

    // The label keeps the state the title shows.
    await wrapper.setProps({ state: { ...STATE, notifications: { unseen: 3, doNotDisturb: true, popupsOff: false, attention: 1 } } });
    expect(bell.attributes('title')).toBe('Notifications · Do not disturb is on');
    expect(bell.attributes('aria-label')).toBe('Notifications, 3 new · Do not disturb is on');
    await wrapper.setProps({ state: { ...STATE, notifications: { unseen: 1, doNotDisturb: false, popupsOff: true, attention: 1 } } });
    expect(bell.attributes('title')).toBe('Notifications · Pop-ups are turned off in Settings');
    expect(bell.attributes('aria-label')).toBe('Notifications, 1 new · Pop-ups are turned off in Settings');

    vi.spyOn(bell.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(912, 6, 30, 28));
    await bell.trigger('click');
    expect(shell.overlayRequests).toEqual([{ kind: 'notifications', anchor: { x: 912, y: 6, width: 30, height: 28 } }]);
  });

  it('shows the engine pill only while the engine is halted, and its click restarts the engine', async () => {
    const shell = fakeShellApi();
    const wrapper = mount(TitleBar, { props: { api: shell, state: STATE }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    expect(wrapper.find('[data-testid="engine-pill"]').exists()).toBe(false);

    await wrapper.setProps({ state: { ...STATE, engineHalted: true } });
    const pill = wrapper.get('[data-testid="engine-pill"]');
    expect(pill.text()).toBe('Engine stopped');
    expect(pill.attributes('aria-label')).toBe('Engine stopped. Restart Engine');
    expect(pill.attributes('title')).toBe('The Damocles engine stopped unexpectedly and was not restarted. Click to restart it.');
    await pill.trigger('click');
    expect(shell.restartEngine).toHaveBeenCalledOnce();

    shellI18n.global.locale.value = 'el';
    await flushPromises();
    expect(wrapper.get('[data-testid="engine-pill"]').text()).toBe('Η μηχανή σταμάτησε');
    await wrapper.setProps({ state: { ...STATE, engineHalted: false } });
    expect(wrapper.find('[data-testid="engine-pill"]').exists()).toBe(false);
  });

  it('counts new entries in Greek in the singular and the plural', async () => {
    shellI18n.global.locale.value = 'el';
    const wrapper = mount(TitleBar, {
      props: { api: fakeShellApi(), state: { ...STATE, notifications: { unseen: 1, doNotDisturb: false, popupsOff: false, attention: 0 } } },
      global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
    });
    mounted.push(wrapper);
    const bell = wrapper.get('[data-testid="notification-bell"]');
    expect(bell.attributes('aria-label')).toBe('Ειδοποιήσεις, 1 νέα');
    await wrapper.setProps({ state: { ...STATE, notifications: { unseen: 3, doNotDisturb: true, popupsOff: false, attention: 0 } } });
    expect(bell.attributes('aria-label')).toBe('Ειδοποιήσεις, 3 νέες · Η λειτουργία «Μην ενοχλείτε» είναι ενεργή');
  });
});

describe('a link request toast', () => {
  const LINK: NotificationBody = { kind: 'link', host: 'prod-1', hostColor: 'danger', url: 'https://github.com.evil.example:8443/login/device?next=%2F' };
  const show = async (id = 'l1', body: NotificationBody = LINK): Promise<VueWrapper> => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast({ ...toast(id, body), sticky: true });
    await flushPromises();
    return wrapper;
  };
  const card = (wrapper: VueWrapper, id = 'l1') => wrapper.get(`[data-toast-id="${id}"]`);

  it('reads "<host> wants to open <url>" with the whole URL in mono, its host and port standing out, then Open and Copy', async () => {
    const wrapper = await show();
    const title = card(wrapper).get('[data-testid="link-title"]');
    expect(title.text()).toBe('prod-1 wants to open');
    expect(title.get('[data-testid="host-name-badge"]').classes()).toContain('d-hue-red');
    const url = card(wrapper).get('[data-testid="link-url"]');
    expect(url.text()).toBe(LINK.kind === 'link' ? LINK.url : '');
    expect(url.classes()).toContain('font-mono');
    expect(url.classes()).toContain('break-all');
    expect(url.findAll('[data-role="host"]').map((part) => part.text())).toEqual(['github.com.evil.example:8443']);
    expect(card(wrapper).findAll('button').map((button) => button.text())).toEqual(['', 'Open', 'Copy']);
    expect(card(wrapper).find('[data-testid="overlay-toast-life"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="overlay-toasts-assertive"]').text()).toBe(`prod-1 wants to open ${LINK.kind === 'link' ? LINK.url : ''}`);
  });

  it('focuses Open when F6 reaches the popups, and Open is the one control that answers open', async () => {
    const wrapper = await show();
    api.focusToasts();
    await flushPromises();
    expect(document.activeElement).toBe(card(wrapper).get('[data-testid="link-open"]').element);
    await card(wrapper).trigger('click');
    expect(api.resolveToast).not.toHaveBeenCalled();
    await card(wrapper).get('[data-testid="link-open"]').trigger('click');
    expect(api.resolveToast).toHaveBeenCalledExactlyOnceWith('l1', 'open');
  });

  it('never moves focus onto Open on its own: a card that collapses under a new link request hands focus to its Copy', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast({ ...toast('a', { kind: 'notice', severity: 'info', message: 'First.', actions: ['Retry'] }), sticky: true });
    api.toast(toast('b', { kind: 'notice', severity: 'info', message: 'Second.', actions: [] }));
    api.toast(toast('c', { kind: 'notice', severity: 'info', message: 'Third.', actions: [] }));
    await flushPromises();
    (card(wrapper, 'a').get('[data-toast-primary]').element as HTMLElement).focus();
    api.toast({ ...toast('l1', LINK), sticky: true });
    await flushPromises();
    expect(wrapper.get('[data-testid="overlay-toasts-more"]').text()).toBe('1 more · Dismiss all');
    expect(document.activeElement).not.toBe(card(wrapper).get('[data-testid="link-open"]').element);
    expect(document.activeElement).toBe(card(wrapper).get('[data-testid="link-copy"]').element);
    press('Enter');
    expect(api.resolveToast).not.toHaveBeenCalled();
  });

  it('copies through main and stays, its button saying Copied, and never answers', async () => {
    const wrapper = await show();
    await card(wrapper).get('[data-testid="link-copy"]').trigger('click');
    await flushPromises();
    expect(api.copyToast).toHaveBeenCalledExactlyOnceWith('l1');
    expect(api.resolveToast).not.toHaveBeenCalled();
    expect(card(wrapper).get('[data-testid="link-copy"]').attributes('data-copied')).toBe('true');
    expect(card(wrapper).get('[role="status"]').text()).toBe('The link is copied.');
  });

  it('dismisses on Escape without opening, while Escape on another toast only hands focus back', async () => {
    const wrapper = await show();
    api.toast(toast('n1', { kind: 'notice', severity: 'info', message: 'Saved.', actions: [] }));
    await flushPromises();
    (card(wrapper, 'n1').get('button').element as HTMLElement).focus();
    press('Escape');
    expect(api.leaveToasts).toHaveBeenCalledOnce();
    expect(api.resolveToast).not.toHaveBeenCalled();
    (card(wrapper).get('[data-testid="link-copy"]').element as HTMLElement).focus();
    press('Escape');
    expect(api.resolveToast).toHaveBeenCalledExactlyOnceWith('l1', undefined);
  });
});

describe('a host update\'s notices', () => {
  const REMINDER: NotificationBody = { kind: 'hostUpdate', severity: 'warning', title: 'prod-1 still runs Damocles 3.7.0', message: 'It must switch to Damocles 3.9.0 by 16:30, in 3 h.', actions: ['Switch now', 'Show host'], host: 'prod-1', hostColor: 'danger' };
  const card = (wrapper: VueWrapper, id: string) => wrapper.get(`[data-toast-id="${id}"]`);

  it('shows a reminder as a notice whose actions answer by index, and a click on its card sends nothing', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('u1', REMINDER));
    await flushPromises();
    const reminder = card(wrapper, 'u1');
    expect(reminder.attributes()).toMatchObject({ 'data-kind': 'notice', 'data-severity': 'warning' });
    expect(reminder.classes()).not.toContain('cursor-pointer');
    expect(reminder.get('[data-testid="host-name-badge"]').text()).toBe('prod-1');
    expect(reminder.get('[data-testid="overlay-toast-title"]').text()).toBe('prod-1 still runs Damocles 3.7.0');
    expect(reminder.get('[data-testid="overlay-toast-message"]').text()).toBe('It must switch to Damocles 3.9.0 by 16:30, in 3 h.');
    expect(reminder.find('[data-testid="overlay-toast-life"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="overlay-toasts-polite"]').text()).toBe('Warning: prod-1: prod-1 still runs Damocles 3.7.0: It must switch to Damocles 3.9.0 by 16:30, in 3 h.');
    const actions = reminder.findAll('.mt-2 button');
    expect(actions.map((action) => action.text())).toEqual(['Switch now', 'Show host']);
    expect(actions[0]!.classes()).toEqual(expect.arrayContaining(['bg-(--d-warning-fill)/16', 'text-(--d-warning-text)']));

    await reminder.get('[data-testid="overlay-toast-message"]').trigger('click');
    await reminder.trigger('click');
    expect(api.resolveToast).not.toHaveBeenCalled();
    await actions[1]!.trigger('click');
    expect(api.resolveToast).toHaveBeenCalledExactlyOnceWith('u1', 1);
  });

  it('shows what a chosen switch stopped with no actions', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    api.toast(toast('u2', { kind: 'hostUpdate', severity: 'info', title: 'prod-1 now runs Damocles 3.9.0', message: '2 agents stopped; their chats are kept.', actions: [], host: 'prod-1' }));
    await flushPromises();
    expect(card(wrapper, 'u2').attributes('data-severity')).toBe('info');
    expect(card(wrapper, 'u2').findAll('button').map((button) => button.attributes('aria-label'))).toEqual(['Dismiss notification']);
    await card(wrapper, 'u2').trigger('click');
    expect(api.resolveToast).not.toHaveBeenCalled();
  });

  it('ticks the sticky countdown\'s title each second, and a screen reader hears it once, with the minutes left rounded up', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 13, 30));
    const wrapper = mountNotifier();
    await flushPromises();
    const countdown: NotificationBody = { kind: 'notice', severity: 'error', title: 'prod-1 switches in', message: 'Damocles 3.9.0 is required. 2 agents stop then; their chats are kept.', actions: ['Switch now'], host: 'prod-1', countdownTo: Date.now() + (12 * 60 + 41) * 1000 };
    api.toast({ ...toast('k1', countdown), sticky: true });
    await flushPromises();
    const sticky = card(wrapper, 'k1');
    const title = sticky.get('[data-testid="overlay-toast-title"]');
    const clock = title.get('[data-testid="countdown-clock"]');
    const spoken = title.get('[data-testid="countdown-spoken"]');
    expect(sticky.attributes('data-severity')).toBe('error');
    expect(sticky.find('[data-testid="overlay-toast-life"]').exists()).toBe(false);
    expect(title.element.textContent).toBe('prod-1 switches in 12:4113 minutes');
    expect(clock.attributes('aria-hidden')).toBe('true');
    expect(spoken.classes()).toContain('sr-only');
    // the toast is heard once, through the stack's live region, so its minutes are no live region of their own
    expect(spoken.attributes('aria-live')).toBeUndefined();
    const announced = 'Error: prod-1: prod-1 switches in 13 minutes: Damocles 3.9.0 is required. 2 agents stop then; their chats are kept.';
    expect(wrapper.get('[data-testid="overlay-toasts-assertive"]').text()).toBe(announced);

    const heard: Array<[string, string]> = [[clock.text(), spoken.text()]];
    let last = clock.text();
    for (let second = 0; second < 12 * 60 + 41; second++) {
      vi.advanceTimersByTime(1000);
      await wrapper.vm.$nextTick();
      expect(clock.text()).not.toBe(last);
      last = clock.text();
      if (spoken.text() !== heard.at(-1)![1]) heard.push([clock.text(), spoken.text()]);
    }
    expect(heard).toEqual([['12:41', '13 minutes'], ...Array.from({ length: 12 }, (_, index) => 12 - index).map((left) => [`${String(left).padStart(2, '0')}:00`, left === 1 ? '1 minute' : `${left} minutes`]), ['00:00', 'less than a minute']]);
    expect(clock.text()).toBe('00:00');
    expect(wrapper.get('[data-testid="overlay-toasts-assertive"]').text()).toBe(announced);
    expect(wrapper.get('[data-testid="overlay-toasts-assertive"]').findAll('p')).toHaveLength(1);

    await sticky.trigger('click');
    expect(api.resolveToast).not.toHaveBeenCalled();
    await sticky.get('[data-toast-primary]').trigger('click');
    expect(api.resolveToast).toHaveBeenCalledExactlyOnceWith('k1', 0);
  });

  it('says the countdown\'s minutes in Greek', async () => {
    const wrapper = mountNotifier();
    await flushPromises();
    // after the page took main's language
    shellI18n.global.setLocaleMessage('el', el);
    shellI18n.global.locale.value = 'el';
    api.toast({ ...toast('k2', { kind: 'notice', severity: 'error', title: 'Το prod-1 μεταβαίνει σε', message: 'Το Damocles 3.9.0 είναι υποχρεωτικό.', actions: ['Μετάβαση τώρα'], host: 'prod-1', countdownTo: Date.now() + 30_000 }), sticky: true });
    await flushPromises();
    expect(card(wrapper, 'k2').get('[data-testid="overlay-toast-title"]').element.textContent).toBe('Το prod-1 μεταβαίνει σε 00:301 λεπτό');
  });

  it('keeps the countdown ticking on its center row, with its action under it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 13, 30));
    const countdown: NotificationBody = { kind: 'notice', severity: 'error', title: 'prod-1 switches in', message: 'Damocles 3.9.0 is required.', actions: ['Switch now'], host: 'prod-1', countdownTo: Date.now() + 90_000 };
    api.center.state = { entries: [{ ...entry('k1', countdown), awaitingAnswer: true }, entry('u1', REMINDER)], doNotDisturb: false, popupsOff: false };
    const wrapper = mountOverlay();
    await flushPromises();
    await open(wrapper, 'c1', CENTER);
    await flushPromises();
    const row = wrapper.get('[data-entry-id="k1"]');
    expect(row.text()).toContain('prod-1 switches in 01:302 minutes');
    vi.advanceTimersByTime(31_000);
    await wrapper.vm.$nextTick();
    expect(row.text()).toContain('prod-1 switches in 00:591 minute');
    expect(wrapper.get('[data-entry-id="u1"]').text()).toContain('prod-1 still runs Damocles 3.7.0');
    expect(wrapper.findAll('[data-testid="notification-row-action"]').map((action) => action.text())).toEqual(['Switch now']);
  });
});
