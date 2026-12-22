// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import PermissionPrompt from '../PermissionPrompt.vue';
import { useDiffStore } from '@/stores/useDiffStore';
import { useEditorStore } from '@/stores/useEditorStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useOverlayEscape } from '@/composables/useOverlayEscape';
import type { ControlFileKind, ControlFilePrompt, PermissionUpdate, PromptOwner } from '@shared/types/permissions';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { createPermissionHandlers } from '@/composables/message-handler/handlers/permission-handlers';
import type { HandlerContext } from '@/composables/message-handler/types';
import { focusDockPrompt } from '@/composables/useDockPrompt';
import { applyLocale, i18n } from '@/i18n';

/**
 * Keys 1..n answer the shown permission card from anywhere in the panel, but a digit typed into the composer
 * or the card's own feedback box is text, never a decision.
 */

const mounted: VueWrapper[] = [];

/** Line 1 kept and two lines added after it: the patch an approval of that change carries. */
const PATCH = '--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,3 @@\n a\n+b\n+c\n';

const SUGGESTION: PermissionUpdate = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }] };

function card(props: Record<string, unknown> = {}): VueWrapper {
  // its gate takes an answer only for the request the queue shows
  const store = usePermissionStore();
  for (const id of Object.keys(store.pendingPermissions)) store.removePermission(id);
  store.addPermission(String(props['toolUseId'] ?? 'p-1'), { owner: { kind: 'main' }, toolName: 'Edit' });
  const wrapper = mount(PermissionPrompt, {
    props: { visible: true, toolUseId: 'p-1', toolName: 'Edit', filePath: 'src/a.ts', patch: PATCH, ...props },
    global: { plugins: [i18n], stubs: { PermissionDestinationPicker: true } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

function press(key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => setActivePinia(createPinia()));

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  document.body.innerHTML = '';
});

describe('the numbered permission card', () => {
  it.each([['1', [true]], ['2', [true, { acceptAll: true }]], ['3', [false]]] as const)('answers with %s from anywhere outside an editable field: Yes, Yes and accept all, and No', (key, answer) => {
    const wrapper = card();

    press(key);

    expect(wrapper.emitted('approve')).toEqual([answer]);
  });

  it('answers a request once, so a second press before the page shows the next request answers nothing', async () => {
    // the dock settles an answer at once and draws the next prompt a flush later
    const wrapper = card({ onApprove: (approved: boolean) => usePermissionStore().settleAnswer('p-1', approved, false) });

    press('1');
    press('3');
    await wrapper.get('[data-testid="permission-option-no"]').trigger('click');
    press('Escape', wrapper.get('[data-testid="permission-options"]').element);

    expect(wrapper.emitted('approve')).toEqual([[true]]);
  });

  it('numbers the options in order, so a suggested rule shifts No to 3 on a shell prompt', async () => {
    const wrapper = card({ toolName: 'Bash', command: 'ls', patch: undefined, suggestions: [SUGGESTION] });

    press('3');

    expect(wrapper.emitted('approve')).toEqual([[false]]);
    expect(wrapper.get('[data-testid="permission-option-always-allow"]').text()).toContain('2');
    expect(wrapper.get('[data-testid="permission-option-always-deny"]').text()).toContain('4');
  });

  it('ignores digits typed into the composer', () => {
    const wrapper = card();
    const composer = document.createElement('textarea');
    document.body.appendChild(composer);

    press('1', composer);
    press('3', composer);

    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it('ignores digits typed into its own feedback box', () => {
    const wrapper = card();

    press('2', wrapper.get('[data-testid="permission-feedback"]').element);

    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it('answers while its own options hold focus', () => {
    const wrapper = card();
    const options = wrapper.get('[data-testid="permission-options"]').element as HTMLElement;

    press('1', options);

    expect(wrapper.emitted('approve')).toEqual([[true]]);
  });

  it('leaves a modified digit alone, so shortcuts such as Ctrl+1 keep working', () => {
    const wrapper = card();

    press('1', document.body, { ctrlKey: true });

    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it('ignores a held digit, so auto-repeat never answers the next queued card', () => {
    const wrapper = card();

    press('1', document.body, { repeat: true });

    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it.each([
    ['an open menu', 'role', 'menu'],
    ['an open popover', 'data-dismissable-layer', ''],
    ['a listbox such as the prompt navigator', 'role', 'listbox'],
  ])('leaves a digit typed in %s to that widget', (_name, attribute, value) => {
    const wrapper = card();
    const widget = document.createElement('div');
    widget.setAttribute(attribute, value);
    const item = document.createElement('div');
    item.tabIndex = 0;
    widget.appendChild(item);
    document.body.appendChild(widget);

    press('1', item);

    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it('stays quiet while an overlay covers it', () => {
    const wrapper = card();
    const overlay = mount(defineComponent({ setup() { useOverlayEscape(() => undefined); return () => h('div'); } }), { attachTo: document.body });
    mounted.push(overlay);

    press('1');

    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it('never answers on Shift+Tab, which keeps moving focus backwards, and offers no hint for it', () => {
    const wrapper = card();
    const options = wrapper.get('[data-testid="permission-options"]').element as HTMLElement;

    const event = press('Tab', options, { shiftKey: true });

    expect(wrapper.emitted('approve')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.text()).not.toContain('Shift+Tab');
  });

  it('takes Escape as No while the options hold focus, and keeps Escape from interrupting the run', () => {
    const wrapper = card();
    const options = wrapper.get('[data-testid="permission-options"]').element as HTMLElement;
    const reachedWindow: string[] = [];
    const onWindow = (e: KeyboardEvent) => { reachedWindow.push(e.key); };
    window.addEventListener('keydown', onWindow);

    press('Escape', options);
    window.removeEventListener('keydown', onWindow);

    expect(wrapper.emitted('approve')).toEqual([[false]]);
    expect(reachedWindow).not.toContain('Escape');
  });

  it('sends Escape in the feedback box back to the options, answering nothing and never reaching the run', () => {
    const wrapper = card();
    const feedback = wrapper.get('[data-testid="permission-feedback"]').element as HTMLInputElement;
    feedback.focus();
    const reachedWindow: string[] = [];
    const onWindow = (e: KeyboardEvent) => { reachedWindow.push(e.key); };
    window.addEventListener('keydown', onWindow);

    press('Escape', feedback);
    window.removeEventListener('keydown', onWindow);

    expect(wrapper.emitted('approve')).toBeUndefined();
    expect(reachedWindow).not.toContain('Escape');
    expect(wrapper.get('[data-testid="permission-options"]').element.contains(document.activeElement)).toBe(true);
  });

  it('sends what the user typed as the reason to do something else', async () => {
    const wrapper = card();
    const input = wrapper.get('[data-testid="permission-feedback"]');

    await input.setValue('use a branch');
    await input.trigger('keydown', { key: 'Enter' });

    expect(wrapper.emitted('approve')).toEqual([[false, { customMessage: 'use a branch' }]]);
  });
});

describe('Yes, and accept all edits in this chat', () => {
  const TEAM: PromptOwner = { kind: 'team', teamId: 'team-1', agentId: 'agent-1', teamTitle: 'Lockout', agentName: 'Mira' };
  const SUBAGENT: PromptOwner = { kind: 'subagent', agentId: 'sub-1' };
  const optionValues = (wrapper: VueWrapper) => wrapper.findAll('[role="option"]').map((o) => o.attributes('data-testid')!.replace('permission-option-', ''));

  it.each(['Edit', 'Write', 'GenerateImage'])('is offered on a %s prompt from the chat, a subagent or a team agent in default mode, as option 2', (toolName) => {
    for (const owner of [{ kind: 'main' } as const, SUBAGENT, TEAM]) {
      expect(optionValues(card({ toolName, owner }))).toEqual(['yes', 'yes-accept-all', 'no']);
    }
  });

  it.each(['Bash', 'PowerShell'])('is never offered on a %s prompt, whose 2 then answers No', (toolName) => {
    const wrapper = card({ toolName, command: 'ls', patch: undefined, owner: TEAM });

    expect(optionValues(wrapper)).toEqual(['yes', 'no']);
    expect(wrapper.get('[data-testid="permission-option-no"]').attributes('aria-keyshortcuts')).toBe('2 Escape');
    press('2');
    expect(wrapper.emitted('approve')).toEqual([[false]]);
  });

  it('is never offered on a tool with no view of its own, which acceptEdits never approves', () => {
    expect(optionValues(card({ toolName: 'Read', toolInput: { file_path: '.env' }, patch: undefined }))).toEqual(['yes', 'no']);
  });

  it.each(['plan', 'acceptEdits'] as const)("is not offered on any agent's edit in %s mode, where switching the chat to acceptEdits would leave plan mode or change nothing", (mode) => {
    useSettingsStore().setPermissionMode(mode);

    for (const owner of [{ kind: 'main' } as const, SUBAGENT, TEAM]) {
      expect(optionValues(card({ owner }))).toEqual(['yes', 'no']);
    }
  });
});

describe('what the card says about the change', () => {
  it('asks to allow the edit and names the file with the lines it adds', () => {
    const wrapper = card();

    expect(wrapper.get('[data-testid="permission-title"]').text()).toBe('Allow this edit?');
    expect(wrapper.get('[data-testid="permission-subtitle"]').text()).toBe('src/a.ts · +2 lines');
  });

  it('names a file inside the chat folder by its relative path, with the full path in the tooltip', () => {
    useSettingsStore().setWorkspaceFolders([{ key: 'k', name: 'proj', label: 'proj', path: '/home/a/proj' }], 'k', 'k');
    const wrapper = card({ filePath: '/home/a/proj/src/a.ts' });

    const subtitle = wrapper.get('[data-testid="permission-subtitle"]');
    expect(subtitle.text()).toBe('src/a.ts · +2 lines');
    expect(subtitle.attributes('title')).toBe('/home/a/proj/src/a.ts · +2 lines');
  });

  it('asks to allow creating a new file and counts its lines', () => {
    const wrapper = card({ toolName: 'Write', toolInput: { file_path: 'src/a.ts', content: 'x\ny\n' }, patch: undefined });

    expect(wrapper.get('[data-testid="permission-title"]').text()).toBe('Allow creating this file?');
    expect(wrapper.get('[data-testid="permission-subtitle"]').text()).toContain('src/a.ts');
  });

  it('asks to allow editing, not creating, a file the approval could not diff', () => {
    const wrapper = card({ toolName: 'Write', toolInput: { file_path: 'src/a.bin', content: 'x\n' }, filePath: 'src/a.bin', patch: undefined, patchOmitted: 'binary' });

    expect(wrapper.get('[data-testid="permission-title"]').text()).toBe(i18n.global.t('prompts.permission.allowEdit'));
    expect(wrapper.get('[data-testid="permission-subtitle"]').text()).toBe('src/a.bin');
  });

  it.each([
    ['unreadable', 'File could not be read'],
    ['notAFile', 'Not a regular file'],
  ])('asks to allow editing a file whose approval has no diff (%s), never creating it, and has words for why', (reason, words) => {
    const wrapper = card({ toolName: 'Write', toolInput: { file_path: 'src/a.txt', content: 'x\n' }, filePath: 'src/a.txt', patch: undefined, patchOmitted: reason });

    expect(wrapper.get('[data-testid="permission-title"]').text()).toBe(i18n.global.t('prompts.permission.allowEdit'));
    expect(i18n.global.t(`diffView.omitted.${reason}`)).toBe(words);
  });

  it('notes unsaved editor changes on an Edit or Write card, and only when there are some', () => {
    const dirty = card({ unsavedChanges: true });
    expect(dirty.get('[data-testid="permission-unsaved-changes"]').text()).toBe('Has unsaved changes; this diff shows the file on disk.');
    const clean = card();
    expect(clean.find('[data-testid="permission-unsaved-changes"]').exists()).toBe(false);
  });

  it('keeps the unsaved changes the request names for the card', () => {
    const store = usePermissionStore();
    const ctx = { stores: { permissionStore: store, streamingStore: { addToolCall: () => {}, updateToolStatus: () => {} }, subagentStore: {} } } as unknown as HandlerContext;
    const request = (toolUseId: string, unsaved: boolean): Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }> => ({
      type: 'requestPermission', toolUseId, toolName: 'Edit', toolInput: {}, filePath: 'src/a.ts', patch: PATCH, owner: { kind: 'main' }, ...(unsaved ? { unsavedChanges: true as const } : {}),
    });
    createPermissionHandlers().requestPermission!(request('t-1', true), ctx);
    createPermissionHandlers().requestPermission!(request('t-2', false), ctx);
    expect(store.pendingPermissions['t-1']!.unsavedChanges).toBe(true);
    expect(store.pendingPermissions['t-2']).not.toHaveProperty('unsavedChanges');
  });

  it('still shows the card when the approval\'s patch does not parse, with the change unnumbered', () => {
    const wrapper = card({ toolName: 'Write', toolInput: { file_path: 'src/a\nb.ts', content: 'x\n' }, patch: '--- src/a\nb.ts\n+++ src/a\nb.ts\n@@ -1,1 +1,1 @@\n-y\n+x\n' });

    expect(wrapper.get('[data-testid="permission-title"]').text()).toBe(i18n.global.t('prompts.permission.allowEdit'));
    expect(wrapper.get('[data-testid="permission-subtitle"]').text()).toContain('+1 line');
  });

  it('keeps the digit and hint out of the option names and announces them as key shortcuts', () => {
    const wrapper = card();
    const yes = wrapper.get('[data-testid="permission-option-yes"]');

    expect(yes.attributes('aria-keyshortcuts')).toBe('1 Enter');
    expect(wrapper.get('[data-testid="permission-option-yes-accept-all"]').attributes('aria-keyshortcuts')).toBe('2');
    expect(wrapper.get('[data-testid="permission-option-no"]').attributes('aria-keyshortcuts')).toBe('3 Escape');
    for (const hidden of yes.findAll('[aria-hidden="true"]')) expect(['1', 'Enter']).toContain(hidden.text());
  });

  it('opens the Monaco proposal the host sent for this card on desktop', async () => {
    const settingsStore = useSettingsStore();
    settingsStore.setHostCapabilities({ ...settingsStore.hostCapabilities, monaco: true });
    const editorStore = useEditorStore();
    const doc = (content: string) => ({ name: 'a.ts', body: { kind: 'text' as const, content, languageId: 'typescript' } });
    editorStore.showDiff({ type: 'editorShowDiff', viewId: 'v1', title: { message: 'a.ts' }, purpose: 'proposal', approvalId: 'p-1', original: doc('a'), modified: doc('b') });
    expect(editorStore.view).toBeNull();
    const wrapper = card();

    await wrapper.get('[data-testid="permission-open-diff"]').trigger('click');

    expect(editorStore.view).toMatchObject({ viewId: 'v1', purpose: 'proposal', approvalId: 'p-1' });
    expect(useDiffStore().expandedDiff).toBeNull();
  });

  it('opens the diff in the panel without a message', async () => {
    const wrapper = card();

    await wrapper.get('[data-testid="permission-open-diff"]').trigger('click');

    expect(useDiffStore().expandedDiff).toEqual({ filePath: 'src/a.ts', tool: 'Edit', source: { kind: 'patch', patch: PATCH } });
  });

  it('shows the command for a shell call and offers no diff', () => {
    const wrapper = card({ toolName: 'Bash', command: 'rm -rf build', patch: undefined });

    expect(wrapper.get('[data-testid="permission-title"]').text()).toBe(i18n.global.t('permission.runCommand'));
    expect(wrapper.text()).toContain('rm -rf build');
    expect(wrapper.find('[data-testid="permission-open-diff"]').exists()).toBe(false);
  });
});

// A write to an authority file asks in every mode, says why, and offers only Yes and No.
describe('a control-file prompt', () => {
  const ALWAYS = 'Damocles always asks before changing it, in every permission mode.';
  const FILE_REASONS: ReadonlyArray<[ControlFileKind, string, string]> = [
    ['permissionRules', 'Permission rules', 'This file decides what the agent may do without asking you.'],
    ['hooks', 'Hooks', 'This file holds commands that run on their own each time the agent uses a tool.'],
    ['mcp', 'MCP servers', 'Each entry in this file is a program that starts on this computer and gives the agent new tools.'],
    ['piSettings', 'pi settings', "This file holds pi's settings, including a command that runs before every shell command and the packages pi loads."],
    ['piExtensions', 'pi extensions', 'Files in this folder are code that pi loads and runs each time it starts.'],
  ];
  const HOOKS_PATH = '/home/a/.damocles/hooks.json';
  const SHELL_HOOKS: ControlFilePrompt = { kind: 'hooks', path: HOOKS_PATH, reason: { message: 'This command writes to a file of commands that run on their own each time the agent uses a tool.' } };
  const SETTINGS: ControlFilePrompt = { kind: 'permissionRules', path: '/home/a/.damocles/settings.json', reason: { message: FILE_REASONS[0]![2] } };
  const optionValues = (wrapper: VueWrapper) => wrapper.findAll('[role="option"]').map((o) => o.attributes('data-testid')!.replace('permission-option-', ''));
  const region = (wrapper: VueWrapper) => wrapper.get('[role="region"][aria-label="Permission request"]');

  it.each(FILE_REASONS)('names a %s file on the Edit card, says what it does, and that Damocles always asks', (kind, label, reason) => {
    const wrapper = card({ filePath: '/home/a/x', controlFile: { kind, path: '/home/a/x', reason: { message: reason } } });

    expect(wrapper.get('[data-testid="permission-control-file-kind"]').text()).toBe(label);
    expect(wrapper.get('[data-testid="permission-control-file-reason"]').text()).toBe(reason);
    expect(region(wrapper).text()).toContain(ALWAYS);
  });

  it('renders the reason in Greek from the core catalog, which holds every reason', async () => {
    await applyLocale('el');
    try {
      const wrapper = card({ controlFile: { kind: 'piExtensions', path: '/x', reason: { message: FILE_REASONS[4]![2] } } });
      expect(wrapper.get('[data-testid="permission-control-file-reason"]').text()).toBe('Τα αρχεία σε αυτόν τον φάκελο είναι κώδικας που το pi φορτώνει και εκτελεί κάθε φορά που ξεκινά.');
      expect(wrapper.get('[data-testid="permission-control-file-kind"]').text()).toBe('Επεκτάσεις pi');
    } finally {
      await applyLocale('en');
    }
  });

  it('puts the reason first in the Edit card body, before the agent line', () => {
    const wrapper = card({ controlFile: SETTINGS, agentDescription: 'Tidy rules' });
    const body = wrapper.get('[data-testid="permission-control-file"]').element.parentElement!;

    expect(body.firstElementChild).toBe(wrapper.get('[data-testid="permission-control-file"]').element);
  });

  it('shows the command and then the reason on the shell card, whose first line names the kind and the path', () => {
    const wrapper = card({ toolName: 'Bash', command: `node add-hook.mjs >> ${HOOKS_PATH}`, patch: undefined, controlFile: SHELL_HOOKS });
    const command = wrapper.get('[data-testid="permission-command"]').element;
    const reason = wrapper.get('[data-testid="permission-control-file"]').element;

    expect(command.nextElementSibling).toBe(reason);
    expect(wrapper.get('[data-testid="permission-control-file-kind"]').text()).toBe(`Hooks · ${HOOKS_PATH}`);
    expect(wrapper.get('[data-testid="permission-control-file-reason"]').text()).toBe(SHELL_HOOKS.reason.message);
    expect(region(wrapper).text()).toContain(ALWAYS);
  });

  it('describes its options by the reason block', () => {
    const wrapper = card({ controlFile: SETTINGS });
    const reasonId = wrapper.get('[data-testid="permission-control-file"]').attributes('id');

    expect(reasonId).toBeTruthy();
    expect(wrapper.get('[role="listbox"]').attributes('aria-describedby')).toBe(reasonId);
    expect(card().get('[role="listbox"]').attributes('aria-describedby')).toBeUndefined();
  });

  it('offers only Yes and No, even with a suggested rule, a rule label and default mode, and opens no destination picker', () => {
    useSettingsStore().setPermissionMode('default');
    const wrapper = card({ controlFile: SETTINGS, suggestions: [SUGGESTION], alwaysAllowLabel: { message: 'Yes, and allow this file' } });

    expect(optionValues(wrapper)).toEqual(['yes', 'no']);
    expect(wrapper.get('[data-testid="permission-option-yes"]').attributes('aria-keyshortcuts')).toBe('1 Enter');
    expect(wrapper.get('[data-testid="permission-option-no"]').attributes('aria-keyshortcuts')).toBe('2 Escape');
    expect(wrapper.text()).not.toContain('accept all edits');
    press('3');
    press('4');
    expect(wrapper.emitted('approve')).toBeUndefined();
  });

  it.each([['1', [true]], ['2', [false]]] as const)('answers %s with its option', (key, answer) => {
    const wrapper = card({ toolName: 'Bash', command: 'x', patch: undefined, controlFile: SHELL_HOOKS });

    press(key);

    expect(wrapper.emitted('approve')).toEqual([answer]);
  });

  it('takes Enter as Yes on the focused options', async () => {
    const wrapper = card({ controlFile: SETTINGS });
    focusDockPrompt(wrapper.get('[data-testid="permission-card"]').element as HTMLElement);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wrapper.get('[data-testid="permission-option-yes"]').attributes()).toHaveProperty('data-highlighted');

    press('Enter', wrapper.get('[role="listbox"]').element);

    expect(wrapper.emitted('approve')).toEqual([[true]]);
  });

  it('takes Escape as No and clicking No as No', async () => {
    const escaped = card({ controlFile: SETTINGS });
    press('Escape', escaped.get('[data-testid="permission-options"]').element);
    expect(escaped.emitted('approve')).toEqual([[false]]);

    const clicked = card({ controlFile: SETTINGS, toolUseId: 'p-2' });
    await clicked.get('[data-testid="permission-option-no"]').trigger('click');
    expect(clicked.emitted('approve')).toEqual([[false]]);
  });

  it('sends feedback text as a rejection', async () => {
    const wrapper = card({ controlFile: SETTINGS });
    const input = wrapper.get('[data-testid="permission-feedback"]');

    expect(input.attributes('placeholder')).toBe('Or tell Damocles what to do instead…');
    await input.setValue('only add the ask rule');
    await input.trigger('keydown', { key: 'Enter' });

    expect(wrapper.emitted('approve')).toEqual([[false, { customMessage: 'only add the ask rule' }]]);
  });

  it('opens the diff as any card does and also scrolls the waiting tool card into view and rings it once', async () => {
    const toolCard = document.createElement('div');
    toolCard.dataset['toolCallId'] = 'p-1';
    const scrolled: ScrollIntoViewOptions[] = [];
    toolCard.scrollIntoView = (options?: boolean | ScrollIntoViewOptions) => { scrolled.push(options as ScrollIntoViewOptions); };
    document.body.appendChild(toolCard);
    const wrapper = card({ controlFile: SETTINGS });

    await wrapper.get('[data-testid="permission-open-diff"]').trigger('click');

    expect(useDiffStore().expandedDiff).toEqual({ filePath: 'src/a.ts', tool: 'Edit', source: { kind: 'patch', patch: PATCH } });
    expect(scrolled).toHaveLength(1);
    // only the transcript scrolls: the page under the card stays put, so the card stays whole in view
    expect(scrolled[0]).toMatchObject({ block: 'center', container: 'nearest' });
    expect(toolCard.classList.contains('d-attention')).toBe(true);
  });

  it('leaves the transcript where it is when an ordinary card opens its diff', async () => {
    const toolCard = document.createElement('div');
    toolCard.dataset['toolCallId'] = 'p-1';
    let scrolled = false;
    toolCard.scrollIntoView = () => { scrolled = true; };
    document.body.appendChild(toolCard);

    await card().get('[data-testid="permission-open-diff"]').trigger('click');

    expect(scrolled).toBe(false);
    expect(toolCard.classList.contains('d-attention')).toBe(false);
  });

  it('keeps the control-file data the request carries for the card', () => {
    const store = usePermissionStore();
    const ctx = { stores: { permissionStore: store, streamingStore: { addToolCall: () => {}, updateToolStatus: () => {} }, subagentStore: {} } } as unknown as HandlerContext;
    createPermissionHandlers().requestPermission!({
      type: 'requestPermission', toolUseId: 't-1', toolName: 'Bash', toolInput: {}, command: 'x', owner: { kind: 'main' }, controlFile: SHELL_HOOKS,
      approvedStatus: { message: 'You allowed this command. The next change to this file asks again.' },
    }, ctx);

    expect(store.pendingPermissions['t-1']!.controlFile).toEqual(SHELL_HOOKS);
  });
});

describe('after a control-file prompt is answered', () => {
  const APPROVED = { message: 'You allowed this edit. The next change to this file asks again.' };
  function pending(store: ReturnType<typeof usePermissionStore>, controlFile = true) {
    store.addPermission('t-1', {
      owner: { kind: 'main' }, toolName: 'Edit', approvedStatus: APPROVED,
      ...(controlFile ? { controlFile: { kind: 'hooks' as const, path: '/h', reason: { message: 'r' } } } : {}),
    });
  }

  it('shows the approvedStatus line core sent after Yes and remembers the answer for the tool card', () => {
    const store = usePermissionStore();
    pending(store);

    store.settleAnswer('t-1', true, false);

    expect(store.pendingPermissions).toEqual({});
    expect(store.approvedStatus).toEqual(APPROVED);
    expect(store.controlFileAnswers).toEqual({ 't-1': 'allowed' });
  });

  it('shows Rejected. after No, feedback included, and remembers the answer', () => {
    const store = usePermissionStore();
    pending(store);

    store.settleAnswer('t-1', false, false);

    expect(store.approvedStatus).toEqual({ key: 'permission.controlFile.rejected' });
    expect(i18n.global.t('permission.controlFile.rejected')).toBe('Rejected.');
    expect(store.controlFileAnswers).toEqual({ 't-1': 'rejected' });
  });

  it('remembers nothing for an ordinary prompt and shows nothing after its No', () => {
    const store = usePermissionStore();
    pending(store, false);

    store.settleAnswer('t-1', false, false);

    expect(store.approvedStatus).toBeNull();
    expect(store.controlFileAnswers).toEqual({});
  });
});
