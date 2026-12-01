// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import { FORM_APIS, type UserModelsImportPreview, type UserModelsState } from '@shared/user-models';
import SettingsModal from '../SettingsModal.vue';
import { NO_HOST_SETTINGS } from '../settings-rows';
import { provideModelsJsonEditor } from '../models/models-json-editor';
import { provideAttachmentGeneration } from '../attachment-generation';
import ImportModelsPage from '../models/ImportModelsPage.vue';
import ModelsJsonPage from '../models/ModelsJsonPage.vue';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();

let posted: WebviewToExtensionMessage[] = [];
const mounted: VueWrapper[] = [];
const revealed: [number, number][] = [];

const text = (message: string, ...args: LocalizedText['args'] & unknown[]): LocalizedText => (args.length > 0 ? { message, args } : { message });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const squash = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();

function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) return squash(labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
  const label = element.getAttribute('aria-label');
  if (label) return squash(label);
  if (element.id) {
    const forLabel = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    if (forLabel) return squash(forLabel.textContent);
  }
  return squash(element.textContent);
}

const ROLE_SELECTORS: Record<string, string> = {
  button: 'button, [role="button"]',
  textbox: 'input:not([type="checkbox"]), textarea, [role="textbox"]',
  heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
  checkbox: '[role="checkbox"], input[type="checkbox"]',
  menuitem: '[role="menuitem"]',
  alert: '[role="alert"]',
  status: '[role="status"]',
};

function allByRole(role: string, name: string | RegExp, root: ParentNode = document): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(ROLE_SELECTORS[role]!)].filter((element) => (typeof name === 'string' ? accessibleName(element) === name : name.test(accessibleName(element))));
}

function byRole<T extends HTMLElement = HTMLElement>(role: string, name: string | RegExp, root: ParentNode = document): T {
  const found = allByRole(role, name, root);
  if (found.length !== 1) throw new Error(`expected one ${role} named ${String(name)}, found ${found.length}`);
  return found[0] as T;
}

const isDisabled = (button: HTMLElement): boolean => (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true';

/** Stands in for the Monaco editor the desktop overlay provides: same props, events and exposed calls. */
const EditorStub = defineComponent({
  props: { modelValue: { type: String, required: true }, label: { type: String, required: true } },
  emits: ['update:modelValue'],
  setup(props, { emit, expose }) {
    expose({ reveal: (line: number, column: number) => revealed.push([line, column]), focus: () => undefined });
    return () => h('textarea', { 'aria-label': props.label, value: props.modelValue, onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value) });
  },
});

function state(): UserModelsState {
  return { providers: [], chatApis: [...FORM_APIS], reservedIds: ['anthropic', 'openai'], builtins: [], piProviders: [], extensionProviders: [], scope: 'thisComputer', locations: { hosts: [] } };
}

// The modal's `closed` events, which its host unmounts it on.
let closed = 0;

/** The settings modal on Models & accounts, with the desktop's inline editor unless `vscode`, under `generation` when given. */
async function open(subPage?: string, vscode = false, generation?: Ref<number>): Promise<void> {
  const Host = defineComponent({
    setup() {
      if (!vscode) provideModelsJsonEditor(EditorStub);
      if (generation) provideAttachmentGeneration(generation);
      return () => h(SettingsModal, {
        host: NO_HOST_SETTINGS,
        footer: { kind: 'hostSettings' },
        backdrop: 'blur',
        target: { section: 'accounts', ...(subPage ? { subPage } : {}) },
        onClosed: () => closed++,
      });
    },
  });
  mounted.push(mount(Host, { attachTo: document.body, global: { plugins: [i18n] } }));
  await nextTick();
  await flush();
  useSettingsStore().setUserModels(state());
  await nextTick();
  await flush();
}

async function respond(message: ExtensionToWebviewMessage): Promise<void> {
  window.dispatchEvent(new MessageEvent('message', { data: message }));
  await nextTick();
  await flush();
  await nextTick();
}

async function click(element: HTMLElement): Promise<void> {
  element.click();
  await nextTick();
  await flush();
}

function sent<T extends WebviewToExtensionMessage['type']>(kind: T): Extract<WebviewToExtensionMessage, { type: T }>[] {
  return posted.filter((m): m is Extract<WebviewToExtensionMessage, { type: T }> => m.type === kind);
}

// The bridges post with structured clone, which throws on a Vue reactive proxy, so every posted message must clone.
function last<T extends WebviewToExtensionMessage['type']>(kind: T): Extract<WebviewToExtensionMessage, { type: T }> {
  const found = sent(kind).at(-1);
  if (!found) throw new Error(`nothing posted of type ${kind}`);
  expect(() => structuredClone(found)).not.toThrow();
  return found;
}

const SAVED_TEXT = '{\n  "providers": {}\n}\n';
const EDITED_TEXT = '{\n  "providers": {\n    "lmstudio": { "baseUrl": "http://localhost:1234/v1", "api": "openai-completions", "models": [{ "id": "qwen3-32b" }] }\n  }\n}\n';
const BROKEN_TEXT = '{\n  "providers": {\n    "lmstudio": {\n      "baseUrl": "http://localhost:1234/v1"\n      "api": "openai-completions"\n    }\n  }\n}\n';

/** Opens the raw editor and answers its load and first check with `SAVED_TEXT`, valid. */
async function openEditor(generation?: Ref<number>): Promise<void> {
  await open('json', false, generation);
  await respond({ type: 'userModelsText', requestId: last('requestUserModelsText').requestId, text: SAVED_TEXT, digest: 'base-0' });
  await answerCheck([]);
}

/** Types into the editor and waits for the check core is asked for after typing stops. */
async function edit(next: string): Promise<void> {
  const before = sent('checkUserModelsText').length;
  const editor = byRole<HTMLTextAreaElement>('textbox', 'models.json contents');
  editor.value = next;
  editor.dispatchEvent(new Event('input'));
  await nextTick();
  await vi.waitFor(() => expect(sent('checkUserModelsText').length).toBeGreaterThan(before));
  expect(last('checkUserModelsText').text).toBe(next);
}

async function answerCheck(problems: { line: number; column: number; message: LocalizedText }[], modelCount = 0): Promise<void> {
  await respond({ type: 'userModelsTextCheck', requestId: last('checkUserModelsText').requestId, problems, modelCount });
}

beforeEach(() => {
  setActivePinia(createPinia());
  posted = [];
  closed = 0;
  revealed.length = 0;
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as WebviewToExtensionMessage));
});

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the raw editor', () => {
  it('saves a valid edit once core checked it, and shows core\'s saved line', async () => {
    await openEditor();
    expect(squash(byRole('status', /Valid/).textContent)).toBe('Valid');
    expect(isDisabled(byRole('button', 'Save'))).toBe(true);

    await edit(EDITED_TEXT);
    // Save waits for core's check of the text as it stands
    expect(isDisabled(byRole('button', 'Save'))).toBe(true);
    await answerCheck([], 1);
    const save = byRole('button', 'Save');
    expect(isDisabled(save)).toBe(false);
    await click(save);
    expect(last('saveUserModelsText').text).toBe(EDITED_TEXT);

    await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: true, errors: [], saved: text('Saved. 1 model is in the picker.') });
    expect(squash(document.body.textContent)).toContain('Saved. 1 model is in the picker.');
    expect(isDisabled(byRole('button', 'Save'))).toBe(true);
    expect(isDisabled(byRole('button', 'Revert'))).toBe(true);
  });

  it('lists core\'s problems, blocks Save, jumps to a problem\'s line, and Revert returns to the saved text', async () => {
    await openEditor();
    await edit(BROKEN_TEXT);
    await answerCheck([
      { line: 5, column: 7, message: text('Expected a comma or a closing brace.') },
      { line: 6, column: 1, message: text('"models" is required.') },
    ]);
    expect(squash(byRole('status', /problems/).textContent)).toBe('2 problems');
    expect(isDisabled(byRole('button', 'Save'))).toBe(true);
    expect(squash(document.body.textContent)).toContain('Fix the problems to save.');
    await click(byRole('button', 'Line 5: Expected a comma or a closing brace.'));
    expect(revealed).toEqual([[5, 7]]);

    await click(byRole('button', 'Revert'));
    expect(byRole<HTMLTextAreaElement>('textbox', 'models.json contents').value).toBe(SAVED_TEXT);
    await vi.waitFor(() => expect(last('checkUserModelsText').text).toBe(SAVED_TEXT));
    await answerCheck([]);
    expect(squash(byRole('status', /Valid/).textContent)).toBe('Valid');
    expect(allByRole('button', /^Line \d+:/)).toHaveLength(0);
  });

  // Core refuses a save whose base is not the file as it is, so a change made since the editor opened is never undone.
  it('names the file text it opened as each save\'s base, and the saved text after a save', async () => {
    await openEditor();
    await edit(EDITED_TEXT);
    await answerCheck([]);
    await click(byRole('button', 'Save'));
    expect(last('saveUserModelsText').baseDigest).toBe('base-0');
    await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: true, errors: [], digest: 'base-1' });

    await edit(SAVED_TEXT);
    await answerCheck([]);
    await click(byRole('button', 'Save'));
    expect(last('saveUserModelsText').baseDigest).toBe('base-1');
  });

  it('keeps the base of unsaved text across the import preview, whatever the file holds when the editor opens again', async () => {
    await openEditor();
    await edit(EDITED_TEXT);
    await answerCheck([]);
    await click(byRole('button', 'Import a file…'));
    await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: { token: 't', fileName: 'f.json', providers: [] } } });
    await click(byRole('button', 'Cancel'));
    await respond({ type: 'userModelsText', requestId: last('requestUserModelsText').requestId, text: SAVED_TEXT, digest: 'changed-meanwhile' });
    expect(byRole<HTMLTextAreaElement>('textbox', 'models.json contents').value).toBe(EDITED_TEXT);
    await answerCheck([]);
    await click(byRole('button', 'Save'));
    expect(last('saveUserModelsText').baseDigest).toBe('base-0');
  });

  // Core checks 250 ms after typing stops; a problem the next check still finds keeps its row, so the row does not enter again.
  it('keeps the row of a problem a later check still finds', async () => {
    await openEditor();
    const comma = { line: 5, column: 7, message: text('Expected a comma or a closing brace.') };
    await edit(BROKEN_TEXT);
    await answerCheck([comma]);
    const row = byRole('button', 'Line 5: Expected a comma or a closing brace.');
    await edit(`${BROKEN_TEXT}\n`);
    await answerCheck([comma, { line: 9, column: 1, message: text('"models" is required.') }]);
    expect(byRole('button', 'Line 5: Expected a comma or a closing brace.')).toBe(row);
    expect(allByRole('button', /^Line \d+:/)).toHaveLength(2);
  });

  it('shows core\'s refusal of a save, keeping the edit', async () => {
    await openEditor();
    await edit(EDITED_TEXT);
    await answerCheck([]);
    await click(byRole('button', 'Save'));
    await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: false, errors: [{ message: text('models.json changed while you edited. Try again.') }] });
    expect(squash(byRole('alert', /models\.json changed while you edited/).textContent)).toBe('models.json changed while you edited. Try again.');
    expect(byRole<HTMLTextAreaElement>('textbox', 'models.json contents').value).toBe(EDITED_TEXT);
  });
});

describe('the page that opened it', () => {
  it('is where Back leads, focus on the button that opened the editor', async () => {
    await open('builtin:deepseek');
    useSettingsStore().setUserModels({
      ...state(),
      builtins: [{
        account: 'deepseek',
        provider: 'deepseek',
        providerName: 'DeepSeek',
        supports: { extras: true, overrides: true, route: true },
        extras: [],
        listed: [],
        overrides: [],
        credential: text('DeepSeek API key'),
        route: { baseUrl: 'http://10.0.0.5:4000', hostPort: '10.0.0.5:4000', handWritten: true },
      }],
    });
    await nextTick();
    await flush();
    await click(byRole('button', 'Open models.json'));
    expect(byRole('heading', 'models.json')).toBeTruthy();
    await click(document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]')!);
    expect(byRole('heading', 'DeepSeek')).toBeTruthy();
    expect(document.activeElement).toBe(byRole('button', 'Open models.json'));
  });
});

describe('VS Code', () => {
  it('opens models.json in an editor tab from Edit models.json, with the note that VS Code checks it', async () => {
    await open(undefined, true);
    const more = byRole('button', 'More actions');
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await nextTick();
    await flush();
    const item = byRole('menuitem', /^Edit models\.json/);
    expect(squash(item.textContent)).toContain('VS Code checks the file as you type.');
    await click(item);
    expect(last('openUserModelsFile')).toEqual({ type: 'openUserModelsFile' });
    expect(allByRole('textbox', 'models.json contents')).toHaveLength(0);
  });
});

describe('export', () => {
  it('asks core to export, then says how many providers left and what was left out of each', async () => {
    await openEditor();
    await click(byRole('button', 'Export models file…'));
    const request = last('exportUserModels');
    await respond({
      type: 'exportUserModelsResult',
      requestId: request.requestId,
      outcome: { kind: 'exported', count: 2, leftOut: [{ providerName: 'Team Gateway', apiKey: true, headers: ['X-Org'], location: false }, { providerName: 'GPU box', apiKey: false, headers: [], location: true }] },
    });
    const shown = squash(document.body.textContent);
    expect(shown).toContain('Exported 2 providers. Keys and secret header values were left out.');
    for (const part of ['Team Gateway', 'API key', 'X-Org', 'GPU box', 'location']) expect(shown).toContain(part);
  });

  it('says nothing when the save dialog was cancelled', async () => {
    await openEditor();
    await click(byRole('button', 'Export models file…'));
    await respond({ type: 'exportUserModelsResult', requestId: last('exportUserModels').requestId, outcome: { kind: 'cancelled' } });
    expect(squash(document.body.textContent)).not.toContain('Exported');
  });
});

describe('import', () => {
  const PREVIEW: UserModelsImportPreview = {
    token: 'tok-1',
    fileName: 'team-models.json',
    providers: [
      { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', modelCount: 3, replaces: { name: 'My Groq' }, references: [{ kind: 'env', value: 'GROQ_KEY', field: 'apiKey', line: '"apiKey": "$GROQ_KEY"' }], needsSetup: false, defaultChecked: true },
      { id: 'team-proxy', name: 'Team Proxy', baseUrl: 'https://proxy.example.com/v1', modelCount: 1, references: [{ kind: 'command', value: 'op read op://team/key', field: 'apiKey', line: '"apiKey": "!op read op://team/key"' }], needsSetup: false, defaultChecked: false },
    ],
  };

  it('shows the bad-file banner with core\'s reason for a file that is not a models file', async () => {
    await openEditor();
    await click(byRole('button', 'Import a file…'));
    await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'invalid', fileName: 'notes.txt', reason: text('it is not JSON') } });
    expect(squash(byRole('alert', /This file isn't a models file/).textContent)).toContain("This file isn't a models file: it is not JSON.");
    expect(allByRole('heading', 'Import models')).toHaveLength(0);
  });

  it('previews each provider with its warnings, starts a command\'s provider unticked, and imports only the ticked ones', async () => {
    await openEditor();
    await click(byRole('button', 'Import a file…'));
    await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: PREVIEW } });
    expect(byRole('heading', 'Import models')).toBeTruthy();
    const shown = squash(document.body.textContent);
    expect(shown).toContain('Nothing changes until you choose Import.');
    expect(shown).toContain('Replaces your My Groq');
    expect(shown).toContain('New');
    expect(shown).toContain('https://api.groq.com/openai/v1');
    expect(shown).toContain('Reads the environment variable GROQ_KEY on this computer.');
    const danger = [...document.querySelectorAll<HTMLElement>('[data-provider="team-proxy"] [data-tone="danger"]')];
    expect(document.querySelectorAll('[data-provider="groq"] [data-tone="danger"]')).toHaveLength(0);
    expect(danger.map((callout) => squash(callout.textContent))).toEqual([expect.stringContaining('Runs this command on this computer: op read op://team/key')]);
    expect(squash(danger[0]!.textContent)).toContain('"apiKey": "!op read op://team/key"');

    expect(byRole('checkbox', 'Import Groq').getAttribute('aria-checked')).toBe('true');
    const proxy = byRole('checkbox', 'Import Team Proxy');
    expect(proxy.getAttribute('aria-checked')).toBe('false');
    expect(sent('importUserModels')).toHaveLength(0);

    await click(proxy);
    await click(byRole('button', 'Import 2 providers'));
    expect(last('importUserModels')).toMatchObject({ token: 'tok-1', providerIds: ['groq', 'team-proxy'] });
    await respond({ type: 'importUserModelsAck', requestId: last('importUserModels').requestId, ok: true, errors: [], count: 2 });
    expect(squash(document.body.textContent)).toContain('Imported 2 providers.');
    expect(allByRole('heading', 'Import models')).toHaveLength(0);
  });

  it('sends nothing on Cancel', async () => {
    await openEditor();
    await click(byRole('button', 'Import a file…'));
    await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: PREVIEW } });
    await click(byRole('button', 'Cancel'));
    expect(sent('importUserModels')).toHaveLength(0);
    expect(allByRole('heading', 'Import models')).toHaveLength(0);
  });

  describe('choices made on the preview', () => {
    beforeEach(() => document.documentElement.setAttribute('data-reduced-motion', ''));
    afterEach(() => document.documentElement.removeAttribute('data-reduced-motion'));
    const question = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="settings-leave-question"]');

    async function chosen(): Promise<void> {
      await openEditor();
      await click(byRole('button', 'Import a file…'));
      await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: PREVIEW } });
      await click(byRole('checkbox', 'Import Team Proxy'));
    }

    it('asks before Settings closes with ticks that differ from where core started them, and Save imports them', async () => {
      await chosen();
      await click(byRole('button', 'Close (Esc)'));
      expect(squash(question()!.textContent)).toContain('Save your changes to the import of team-models.json?');
      await click(byRole('button', 'Save', question()!));
      expect(last('importUserModels')).toMatchObject({ token: 'tok-1', providerIds: ['groq', 'team-proxy'] });
      expect(closed).toBe(0);
      await respond({ type: 'importUserModelsAck', requestId: last('importUserModels').requestId, ok: true, errors: [], count: 2 });
      expect(closed).toBe(1);
    });

    it('asks on the back link, and Cancel drops the choices without asking', async () => {
      await chosen();
      await click(document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]')!);
      expect(question()).not.toBeNull();
      await click(byRole('button', 'Keep editing', question()!));
      expect(byRole('heading', 'Import models')).toBeTruthy();
      await click(byRole('button', 'Cancel'));
      expect(question()).toBeNull();
      expect(allByRole('heading', 'Import models')).toHaveLength(0);
      expect(sent('importUserModels')).toHaveLength(0);
    });

    it('asks nothing once the ticks are back where core started them', async () => {
      await chosen();
      await click(byRole('checkbox', 'Import Team Proxy'));
      await click(byRole('button', 'Close (Esc)'));
      expect(question()).toBeNull();
      expect(closed).toBe(1);
    });
  });

  it('dims an unticked provider with the disabled token', async () => {
    await openEditor();
    await click(byRole('button', 'Import a file…'));
    await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: PREVIEW } });
    const unticked = document.querySelector<HTMLElement>('[data-provider="team-proxy"]')!;
    expect(unticked.querySelectorAll('.opacity-\\(--d-opacity-disabled\\)')).toHaveLength(2);
    expect(unticked.innerHTML).not.toContain('opacity-60');
    expect(document.querySelector('[data-provider="groq"]')!.innerHTML).not.toContain('opacity-(--d-opacity-disabled)');
  });
});

describe('two pages in one document', () => {
  it('give the elements they describe and label with ids of their own', async () => {
    const preview: UserModelsImportPreview = {
      token: 't',
      fileName: 'f.json',
      providers: [{ id: 'p', name: 'P', modelCount: 1, references: [{ kind: 'env', value: 'K', field: 'apiKey', line: '"apiKey": "$K"' }], needsSetup: false, defaultChecked: true }],
    };
    const Twice = defineComponent({
      setup: () => () => [0, 1].flatMap(() => [h(ModelsJsonPage, { draft: null, transferBusy: false }), h(ImportModelsPage, { preview, back: undefined, draftErrors: [] })]),
    });
    mounted.push(mount(Twice, { attachTo: document.body, global: { plugins: [i18n] } }));
    await nextTick();
    const described = allByRole('button', 'Save').map((save) => save.getAttribute('aria-describedby')!);
    const labelled = [...document.querySelectorAll('[data-testid="import-summary"]')].map((summary) => summary.getAttribute('aria-labelledby')!);
    for (const ids of [described, labelled]) {
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      for (const id of ids) expect(document.querySelectorAll(`[id="${CSS.escape(id)}"]`)).toHaveLength(1);
    }
    expect(squash(document.getElementById(described[0]!)!.textContent)).toBe('Changes apply when you save. Settings keeps your comments.');
    expect(squash(document.getElementById(labelled[0]!)!.textContent)).toBe('This file uses things on this computer');
  });
});

describe('a re-attach of the settings view', () => {
  const preview: UserModelsImportPreview = {
    token: 'tok-2',
    fileName: 'team-models.json',
    providers: [{ id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', modelCount: 3, references: [], needsSetup: false, defaultChecked: true }],
  };

  async function reattach(generation: Ref<number>): Promise<void> {
    generation.value++;
    await nextTick();
    await flush();
  }

  it('asks for the text again when the load it waited on can no longer be answered', async () => {
    const generation = ref(1);
    await open('json', false, generation);
    const first = last('requestUserModelsText');
    await reattach(generation);
    const again = last('requestUserModelsText');
    expect(again.requestId).not.toBe(first.requestId);
    await respond({ type: 'userModelsText', requestId: first.requestId, text: 'stale', digest: 'old' });
    expect(allByRole('textbox', 'models.json contents')).toHaveLength(0);
    await respond({ type: 'userModelsText', requestId: again.requestId, text: SAVED_TEXT, digest: 'base-0' });
    expect(byRole<HTMLTextAreaElement>('textbox', 'models.json contents').value).toBe(SAVED_TEXT);
  });

  it('ends a save the old attachment would have answered, keeps the unsaved text and its base, and checks it again', async () => {
    const generation = ref(1);
    await openEditor(generation);
    await edit(EDITED_TEXT);
    await answerCheck([]);
    await click(byRole('button', 'Save'));
    const save = last('saveUserModelsText');
    expect(allByRole('button', 'Saving…')).toHaveLength(1);

    await reattach(generation);
    expect(allByRole('button', 'Saving…')).toHaveLength(0);
    await respond({ type: 'userModelsText', requestId: last('requestUserModelsText').requestId, text: SAVED_TEXT, digest: 'base-0' });
    expect(byRole<HTMLTextAreaElement>('textbox', 'models.json contents').value).toBe(EDITED_TEXT);
    expect(last('checkUserModelsText').text).toBe(EDITED_TEXT);
    await answerCheck([]);
    await respond({ type: 'saveUserModelsTextAck', requestId: save.requestId, ok: true, errors: [], saved: text('Saved. 1 model is in the picker.') });
    expect(squash(document.body.textContent)).not.toContain('Saved. 1 model is in the picker.');

    await click(byRole('button', 'Save'));
    expect(last('saveUserModelsText')).toMatchObject({ text: EDITED_TEXT, baseDigest: 'base-0' });
    expect(last('saveUserModelsText').requestId).not.toBe(save.requestId);
  });

  it('ends an export and an import preview the old attachment would have answered', async () => {
    const generation = ref(1);
    await openEditor(generation);
    await click(byRole('button', 'Export models file…'));
    const exported = last('exportUserModels');
    expect(isDisabled(byRole('button', 'Import a file…'))).toBe(true);
    await reattach(generation);
    expect(isDisabled(byRole('button', 'Import a file…'))).toBe(false);
    await respond({ type: 'exportUserModelsResult', requestId: exported.requestId, outcome: { kind: 'exported', count: 2, leftOut: [] } });
    expect(squash(document.body.textContent)).not.toContain('Exported');

    await click(byRole('button', 'Import a file…'));
    const previewed = last('importUserModelsPreview');
    expect(isDisabled(byRole('button', 'Export models file…'))).toBe(true);
    await reattach(generation);
    expect(isDisabled(byRole('button', 'Export models file…'))).toBe(false);
    await respond({ type: 'importUserModelsPreviewResult', requestId: previewed.requestId, outcome: { kind: 'preview', preview } });
    expect(allByRole('heading', 'Import models')).toHaveLength(0);
  });

  it('ends an import the old attachment would have answered', async () => {
    const generation = ref(1);
    await openEditor(generation);
    await click(byRole('button', 'Import a file…'));
    await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview } });
    await click(byRole('button', 'Import 1 provider'));
    const imported = last('importUserModels');
    expect(byRole('button', 'Import 1 provider').getAttribute('aria-disabled')).toBe('true');
    await reattach(generation);
    expect(byRole('button', 'Import 1 provider').getAttribute('aria-disabled')).toBeNull();
    await respond({ type: 'importUserModelsAck', requestId: imported.requestId, ok: true, errors: [], count: 1 });
    expect(byRole('heading', 'Import models')).toBeTruthy();
    expect(squash(document.body.textContent)).not.toContain('Imported 1 provider.');
  });
});

describe('unsaved changes in the editor', () => {
  const question = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const editorText = (): string => byRole<HTMLTextAreaElement>('textbox', 'models.json contents').value;

  async function escape(target: Element): Promise<void> {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await nextTick();
    await flush();
  }

  async function editedEditor(): Promise<void> {
    await openEditor();
    await edit(EDITED_TEXT);
    await answerCheck([]);
  }

  beforeEach(() => document.documentElement.setAttribute('data-reduced-motion', ''));
  afterEach(() => document.documentElement.removeAttribute('data-reduced-motion'));

  it('closes Settings at once when nothing is unsaved', async () => {
    await openEditor();
    await escape(byRole('textbox', 'models.json contents'));
    expect(question()).toBeNull();
    expect(closed).toBe(1);
  });

  it('asks on Escape, and Escape in the question keeps editing rather than closing Settings', async () => {
    await editedEditor();
    await escape(byRole('textbox', 'models.json contents'));
    const asked = question()!;
    expect(squash(asked.textContent)).toContain('Save your changes to models.json?');
    for (const name of ['Save', 'Discard', 'Keep editing']) expect(allByRole('button', name, asked)).toHaveLength(1);
    expect(document.activeElement).toBe(byRole('button', 'Keep editing', asked));
    expect(closed).toBe(0);

    await escape(document.activeElement!);
    expect(question()).toBeNull();
    expect(closed).toBe(0);
    expect(editorText()).toBe(EDITED_TEXT);
    expect(sent('saveUserModelsText')).toHaveLength(0);
  });

  it('Discard from the close button closes Settings and writes nothing', async () => {
    await editedEditor();
    await click(byRole('button', 'Close (Esc)'));
    expect(closed).toBe(0);
    await click(byRole('button', 'Discard', question()!));
    expect(closed).toBe(1);
    expect(sent('saveUserModelsText')).toHaveLength(0);
  });

  it('Save from a click outside saves against the text it opened, then closes Settings', async () => {
    await editedEditor();
    await click(document.querySelector<HTMLElement>('[data-testid="settings-scrim"]')!);
    await click(byRole('button', 'Save', question()!));
    expect(last('saveUserModelsText')).toMatchObject({ text: EDITED_TEXT, baseDigest: 'base-0' });
    expect(byRole('button', 'Saving…', question()!).getAttribute('aria-disabled')).toBe('true');
    expect(closed).toBe(0);
    await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: true, errors: [], digest: 'base-1' });
    expect(closed).toBe(1);
  });

  it('keeps Settings and the editor open with core\'s refusal when the save is refused', async () => {
    await editedEditor();
    await click(byRole('button', 'Close (Esc)'));
    await click(byRole('button', 'Save', question()!));
    await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: false, errors: [{ message: text('models.json changed while you edited. Try again.') }] });
    expect(question()).toBeNull();
    expect(closed).toBe(0);
    expect(squash(byRole('alert', /models\.json changed while you edited/).textContent)).toBe('models.json changed while you edited. Try again.');
    expect(editorText()).toBe(EDITED_TEXT);
  });

  it('saves text typed since the last check only once core checked it', async () => {
    await openEditor();
    await edit(EDITED_TEXT);
    await escape(byRole('textbox', 'models.json contents'));
    await click(byRole('button', 'Save', question()!));
    expect(sent('saveUserModelsText')).toHaveLength(0);
    await answerCheck([]);
    expect(last('saveUserModelsText').text).toBe(EDITED_TEXT);
  });

  it('offers no Save while the text has problems', async () => {
    await openEditor();
    await edit(BROKEN_TEXT);
    await answerCheck([{ line: 5, column: 7, message: text('Expected a comma or a closing brace.') }]);
    await escape(byRole('textbox', 'models.json contents'));
    const asked = question()!;
    expect(squash(asked.textContent)).toContain('Your changes to models.json have problems, so they can\'t be saved.');
    expect(isDisabled(byRole('button', 'Save', asked))).toBe(true);
  });

  it('asks before another section, a search or Back leaves the page, and Discard drops the unsaved text', async () => {
    await editedEditor();
    await click(document.querySelector<HTMLElement>('[data-testid="settings-nav-chat"]')!);
    await click(byRole('button', 'Keep editing', question()!));
    expect(byRole('heading', 'models.json')).toBeTruthy();
    expect(editorText()).toBe(EDITED_TEXT);

    const search = document.querySelector<HTMLInputElement>('[data-testid="settings-search"]')!;
    search.value = 'k';
    search.dispatchEvent(new Event('input'));
    await nextTick();
    await flush();
    expect(question()).not.toBeNull();
    await click(byRole('button', 'Keep editing', question()!));
    expect(search.value).toBe('');
    expect(byRole('heading', 'models.json')).toBeTruthy();

    await click(document.querySelector<HTMLElement>('[data-testid="accounts-sub-page-back"]')!);
    expect(byRole('heading', 'models.json')).toBeTruthy();
    await click(byRole('button', 'Discard', question()!));
    expect(allByRole('heading', 'models.json')).toHaveLength(0);

    const more = byRole('button', 'More actions');
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await nextTick();
    await flush();
    await click(byRole('menuitem', /^Edit models\.json/));
    await respond({ type: 'userModelsText', requestId: last('requestUserModelsText').requestId, text: SAVED_TEXT, digest: 'base-0' });
    expect(editorText()).toBe(SAVED_TEXT);
    expect(closed).toBe(0);
  });

  describe('kept while the import preview is shown', () => {
    const PREVIEW: UserModelsImportPreview = { token: 'tok-kept', fileName: 'team-models.json', providers: [] };

    async function previewOver(edited: string, problems: Parameters<typeof answerCheck>[0] | null = []): Promise<void> {
      await openEditor();
      await edit(edited);
      if (problems) await answerCheck(problems);
      await click(byRole('button', 'Import a file…'));
      await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: PREVIEW } });
      expect(byRole('heading', 'Import models')).toBeTruthy();
    }

    async function backToEditor(): Promise<void> {
      await click(byRole('button', 'Cancel'));
      await respond({ type: 'userModelsText', requestId: last('requestUserModelsText').requestId, text: SAVED_TEXT, digest: 'base-0' });
    }

    it('asks before Settings closes, and Discard closes it and drops the kept text', async () => {
      await previewOver(EDITED_TEXT);
      await click(byRole('button', 'Close (Esc)'));
      const asked = question()!;
      expect(squash(asked.textContent)).toContain('Save your changes to models.json?');
      expect(isDisabled(byRole('button', 'Save', asked))).toBe(false);
      expect(closed).toBe(0);

      await click(byRole('button', 'Discard', asked));
      expect(closed).toBe(1);
      expect(sent('saveUserModelsText')).toHaveLength(0);
      // the test's host keeps the modal mounted, so the editor shows what is left of the draft
      await backToEditor();
      expect(editorText()).toBe(SAVED_TEXT);
    });

    it('Save saves the kept text against the text it was edited from, then closes Settings', async () => {
      await previewOver(EDITED_TEXT);
      await click(byRole('button', 'Close (Esc)'));
      await click(byRole('button', 'Save', question()!));
      expect(last('saveUserModelsText')).toMatchObject({ text: EDITED_TEXT, baseDigest: 'base-0' });
      expect(byRole('button', 'Saving…', question()!).getAttribute('aria-disabled')).toBe('true');
      expect(closed).toBe(0);
      await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: true, errors: [], digest: 'base-1' });
      expect(closed).toBe(1);
    });

    it('keeps Settings, the preview and the kept text with core\'s refusal when the save is refused', async () => {
      await previewOver(EDITED_TEXT);
      await click(byRole('button', 'Close (Esc)'));
      await click(byRole('button', 'Save', question()!));
      await respond({ type: 'saveUserModelsTextAck', requestId: last('saveUserModelsText').requestId, ok: false, errors: [{ message: text('models.json changed while you edited. Try again.') }] });
      expect(question()).toBeNull();
      expect(closed).toBe(0);
      expect(byRole('heading', 'Import models')).toBeTruthy();
      expect(squash(byRole('alert', /models\.json changed while you edited/).textContent)).toContain('models.json changed while you edited. Try again.');

      await backToEditor();
      expect(editorText()).toBe(EDITED_TEXT);
    });

    it('offers no Save for kept text core found problems in, and Save for kept text no check answered', async () => {
      await previewOver(BROKEN_TEXT, [{ line: 5, column: 7, message: text('Expected a comma or a closing brace.') }]);
      await click(byRole('button', 'Close (Esc)'));
      expect(isDisabled(byRole('button', 'Save', question()!))).toBe(true);
      await click(byRole('button', 'Keep editing', question()!));
      await backToEditor();
      await answerCheck([{ line: 5, column: 7, message: text('Expected a comma or a closing brace.') }]);

      await edit(EDITED_TEXT);
      await click(byRole('button', 'Import a file…'));
      await respond({ type: 'importUserModelsPreviewResult', requestId: last('importUserModelsPreview').requestId, outcome: { kind: 'preview', preview: PREVIEW } });
      await click(byRole('button', 'Close (Esc)'));
      expect(isDisabled(byRole('button', 'Save', question()!))).toBe(false);
    });

    it('goes back to the editor without asking, the text restored, and the editor asks from then on', async () => {
      await previewOver(EDITED_TEXT);
      await click(byRole('button', 'Cancel'));
      expect(question()).toBeNull();
      // before the editor's load is answered, the text it waits to show is still asked about
      await click(byRole('button', 'Close (Esc)'));
      expect(squash(question()!.textContent)).toContain('Save your changes to models.json?');
      await click(byRole('button', 'Keep editing', question()!));

      await respond({ type: 'userModelsText', requestId: last('requestUserModelsText').requestId, text: SAVED_TEXT, digest: 'base-0' });
      expect(editorText()).toBe(EDITED_TEXT);
      await answerCheck([]);
      await click(byRole('button', 'Close (Esc)'));
      await click(byRole('button', 'Save', question()!));
      expect(sent('saveUserModelsText')).toHaveLength(1);
      expect(last('saveUserModelsText')).toMatchObject({ text: EDITED_TEXT, baseDigest: 'base-0' });
    });
  });
});
