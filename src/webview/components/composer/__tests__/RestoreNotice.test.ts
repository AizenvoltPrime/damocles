// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { createUIHandlers } from '@/composables/message-handler/handlers/ui-handlers';
import type { HandlerContext } from '@/composables/message-handler/types';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import {
  MAX_PENDING_TERMINAL_ATTACHMENTS,
  type ChatAttachmentInfo,
  type CiAttachmentInfo,
  type McpResourceAttachmentInfo,
  type RestoredAttachmentRefusal,
} from '@shared/types/chat-attachment';
import type { TerminalAttachmentInfo } from '@shared/types/terminal-attachment';
import RestoreNotice from '../RestoreNotice.vue';
import TerminalAttachmentStrip from '../../TerminalAttachmentStrip.vue';

type Update = Extract<ExtensionToWebviewMessage, { type: 'terminalAttachmentsUpdate' }>;

const terminal = (id: string, commandLine: string): TerminalAttachmentInfo => ({
  id, kind: 'terminal', source: 'command', commandLine, exitCode: 0, terminalTitle: 'bash', lineCount: 3, omittedLines: 0, preview: 'ok',
});
const mcp: McpResourceAttachmentInfo = { id: 'r-mcp', kind: 'mcpResource', server: 'docs-server', uri: 'docs://auth-flow.md', name: 'auth-flow.md', mimeType: 'text/markdown' };
const ci: CiAttachmentInfo = { id: 'r-ci', kind: 'ci', provider: 'gitlab', serverName: 'gitlab.com', pipelineNumber: 4182, job: 'build #4182', state: 'failed', lineCount: 3, omittedLines: 0, preview: 'x' };
const CAP_REASON = { message: 'A message holds at most {0} attachments. Remove one to attach another.', args: [MAX_PENDING_TERMINAL_ATTACHMENTS] };
const ARTIFACT_GONE = { message: 'The artifact was deleted.' };
const SERVER_REFUSAL = { message: 'MCP server {0} is not available in this chat.', args: ['docs-server'] };

const REFUSALS: RestoredAttachmentRefusal[] = [
  { id: 'r-mcp', attachment: mcp, retry: 'reattach' },
  { id: 'r-art', attachment: { id: 'r-art', kind: 'artifact', artifactId: 'a1', title: 'Release checklist' }, reason: ARTIFACT_GONE, retry: null },
  { id: 'r-ci', attachment: ci, reason: CAP_REASON, retry: 'retry' },
  { id: 'r-term', attachment: terminal('r-term', 'git diff'), reason: { message: 'The terminal output could not be restored.' }, retry: null },
];
const FULL: ChatAttachmentInfo[] = Array.from({ length: MAX_PENDING_TERMINAL_ATTACHMENTS }, (_, at) => terminal(`t${at}`, `npm test ${at}`));

let posted: { type: string; [key: string]: unknown }[];
let wrapper: VueWrapper | undefined;

// The composer's status region and its attachment chips, both fed from core's terminalAttachmentsUpdate.
const Harness = defineComponent({
  setup() {
    const ui = useUIStore();
    return () => h('div', [
      h(RestoreNotice, {
        refusals: ui.restoreRefusals,
        full: ui.terminalAttachments.length >= MAX_PENDING_TERMINAL_ATTACHMENTS,
        onFocusComposer: () => document.querySelector<HTMLElement>('textarea')?.focus(),
      }),
      h(TerminalAttachmentStrip, { attachments: ui.terminalAttachments }),
      h('textarea', { 'aria-label': 'Message' }),
      // a control outside the notice, as a dialog's would be
      h('button', { type: 'button', 'aria-label': 'Elsewhere' }),
    ]);
  },
});

function publish(attachments: readonly ChatAttachmentInfo[], reattach?: readonly RestoredAttachmentRefusal[]): Promise<void> {
  const update: Update = { type: 'terminalAttachmentsUpdate', attachments: [...attachments], ...(reattach ? { refused: [...reattach] } : {}) };
  const ctx = { stores: { uiStore: useUIStore() }, refs: { chatInputRef: { value: null } } } as unknown as HandlerContext;
  createUIHandlers().terminalAttachmentsUpdate!(update as never, ctx);
  return nextTick();
}

async function mountNotice(attachments: readonly ChatAttachmentInfo[] = FULL, reattach: readonly RestoredAttachmentRefusal[] = REFUSALS): Promise<VueWrapper> {
  await publish(attachments, reattach);
  wrapper = mount(Harness, { global: { plugins: [i18n] }, attachTo: document.body });
  await nextTick();
  return wrapper;
}

const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((each) => each.getAttribute('aria-label') === name);
const describedText = (element: Element): string => (element.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent?.trim() ?? `<missing ${id}>`).join(' | ');
const heading = () => document.querySelector('[data-testid="restore-notice-heading"]')?.textContent?.trim();
const headingDetail = () => document.querySelector('[data-testid="restore-notice-detail"]')?.textContent?.trim();

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  posted = [];
  const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as { type: string }));
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.restoreAllMocks();
});

describe('the restore notice', () => {
  it('shows nothing while core holds no refusal', async () => {
    await mountNotice(FULL, []);
    expect(document.querySelector('[data-testid="restore-notice"]')).toBeNull();
    expect(button('Dismiss notice')).toBeUndefined();
  });

  it('lists each refused attachment as a chip with its kind, name and qualifier, and a Remove on every chip', async () => {
    await mountNotice();
    const list = document.querySelector('[role="list"][aria-label="Attachments that could not be restored"]')!;
    const chips = [...list.querySelectorAll('[role="listitem"]')];
    expect(chips.map((chip) => chip.getAttribute('data-kind'))).toEqual(['mcpResource', 'artifact', 'ci', 'terminal']);
    expect(chips.map((chip) => chip.querySelector('[data-testid="restore-chip-name"]')?.textContent)).toEqual(['auth-flow.md', 'Release checklist', 'build #4182', 'git diff']);
    expect(chips.map((chip) => chip.querySelector('[data-testid="restore-chip-qualifier"]')?.textContent)).toEqual(['docs-server', 'artifact', 'CI job', 'terminal output']);
    for (const name of ['auth-flow.md', 'Release checklist', 'build #4182', 'git diff']) expect(button(`Remove ${name}`), name).toBeDefined();
    for (const chip of chips) expect(chip.querySelector('[data-testid="restore-chip-icon"]')?.getAttribute('aria-hidden')).toBe('true');
    // Remove only: a deleted artifact and refused terminal output
    expect(chips[1]!.querySelectorAll('button')).toHaveLength(1);
    expect(chips[3]!.querySelectorAll('button')).toHaveLength(1);
    expect(button('Dismiss notice')).toBeDefined();
  });

  it('links each chip\'s buttons to core\'s reason under it, in the muted tone', async () => {
    await mountNotice();
    expect(describedText(button('Remove Release checklist')!)).toBe('The artifact was deleted.');
    expect(describedText(button('Remove git diff')!)).toBe('The terminal output could not be restored.');
    expect(describedText(button('Remove build #4182')!)).toBe('A message holds at most 8 attachments. Remove one to attach another.');
    expect(describedText(button('Re-attach auth-flow.md from docs-server')!)).toBe('docs-server restarted after this was attached.');
    const reason = document.getElementById(button('Remove Release checklist')!.getAttribute('aria-describedby')!)!;
    expect(reason.className).toContain('text-(--d-muted)');
  });

  it('heads a mix with the attachment count and its second line, recounting as chips resolve, and an MCP-only list with its own', async () => {
    await mountNotice();
    expect(heading()).toBe('4 attachments could not be restored to this draft.');
    expect(headingDetail()).toBe('The draft kept everything else. Each attachment below says why; re-attach, retry or remove it. Dismiss removes the ones left from the draft.');
    await publish(FULL, REFUSALS.slice(1, 2));
    expect(heading()).toBe('1 attachment could not be restored to this draft.');
    await publish(FULL, [REFUSALS[0]!, { id: 'r-mcp2', attachment: { ...mcp, id: 'r-mcp2', name: 'Sprint 42 board', server: 'linear' }, retry: 'reattach' }]);
    expect(heading()).toBe('2 attached MCP resources need re-attaching.');
    expect(headingDetail()).toBe('The draft kept everything else. Resources are read when the message is sent, so they were not kept.');
    await publish(FULL, REFUSALS.slice(0, 1));
    expect(heading()).toBe('1 attached MCP resource needs re-attaching.');
  });

  it('"Re-attach auth-flow.md from docs-server" sends attachMcpResource; on success the chip leaves and the composer shows "Remove auth-flow.md · docs-server"', async () => {
    await mountNotice([], REFUSALS);
    button('Re-attach auth-flow.md from docs-server')!.click();
    expect(posted).toEqual([{ type: 'attachMcpResource', requestId: expect.any(String), serverName: 'docs-server', uri: 'docs://auth-flow.md', name: 'auth-flow.md', mimeType: 'text/markdown' }]);
    await publish([{ ...mcp, id: 'att-1' }], REFUSALS.slice(1));
    expect(button('Re-attach auth-flow.md from docs-server')).toBeUndefined();
    expect(button('Remove auth-flow.md · docs-server')).toBeDefined();
    expect(button('Remove auth-flow.md · docs-server')!.closest('[data-testid="terminal-attachments"]')).not.toBeNull();
  });

  it('keeps a refused Re-attach\'s chip with a danger border and core\'s refusal text, and tries again on a later click', async () => {
    await mountNotice([], REFUSALS);
    button('Re-attach auth-flow.md from docs-server')!.click();
    await publish([], [{ ...REFUSALS[0]!, reason: SERVER_REFUSAL, failed: true }, ...REFUSALS.slice(1)]);
    const reattach = button('Re-attach auth-flow.md from docs-server')!;
    expect(describedText(reattach)).toBe('MCP server docs-server is not available in this chat.');
    const chip = reattach.closest('[role="listitem"]')!;
    expect(chip.getAttribute('data-failed')).toBe('true');
    expect(chip.querySelector('[data-testid="restore-chip"]')!.className).toContain('border-(--d-danger-fill)/60');
    expect(document.getElementById(reattach.getAttribute('aria-describedby')!)!.className).toContain('text-(--d-danger-text)');
    reattach.click();
    expect(posted.filter((message) => message.type === 'attachMcpResource')).toHaveLength(2);
  });

  it('"Retry build #4182" is aria-disabled while the composer is full, with its tooltip, and retries once a slot frees', async () => {
    await mountNotice();
    const retry = button('Retry build #4182')!;
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect(retry.disabled).toBe(false);
    expect(describedText(retry)).toBe('A message holds at most 8 attachments. Remove one to attach another. | Remove an attachment from the message first.');
    retry.focus();
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent?.trim()).toBe('Remove an attachment from the message first.'));
    retry.click();
    expect(posted).toEqual([]);

    await publish(FULL.slice(1), REFUSALS);
    expect(button('Retry build #4182')!.getAttribute('aria-disabled')).toBeNull();
    expect(describedText(button('Retry build #4182')!)).toBe('A message holds at most 8 attachments. Remove one to attach another.');
    button('Retry build #4182')!.click();
    expect(posted).toEqual([{ type: 'retryRestoredAttachment', id: 'r-ci' }]);
    await publish([...FULL.slice(1), { ...ci, id: 'att-ci' }], REFUSALS.filter((refusal) => refusal.id !== 'r-ci'));
    expect(button('Retry build #4182')).toBeUndefined();
  });

  it('"Remove <name>" asks core to drop the refusal, and focus moves to the next chip\'s first button', async () => {
    await mountNotice();
    const remove = button('Remove Release checklist')!;
    remove.focus();
    remove.click();
    expect(posted).toEqual([{ type: 'removeRestoredAttachment', id: 'r-art' }]);
    await publish(FULL, REFUSALS.filter((refusal) => refusal.id !== 'r-art'));
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Retry build #4182');
  });

  it('moves focus to the previous chip when the last one resolves, and to the message box when none is left', async () => {
    await mountNotice(FULL, REFUSALS.slice(2));
    button('Remove git diff')!.focus();
    button('Remove git diff')!.click();
    await publish(FULL, REFUSALS.slice(2, 3));
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Retry build #4182');
    button('Remove build #4182')!.focus();
    button('Remove build #4182')!.click();
    await publish(FULL);
    await nextTick();
    expect(document.querySelector('[data-testid="restore-notice"]')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Message');
  });

  it('"Dismiss notice" asks core to drop the chips left from the draft, and the notice leaves with focus on the message box', async () => {
    await mountNotice();
    button('Dismiss notice')!.focus();
    button('Dismiss notice')!.click();
    expect(posted).toEqual([{ type: 'dismissRestoreNotice' }]);
    await publish(FULL);
    await nextTick();
    expect(document.querySelector('[data-testid="restore-notice"]')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Message');
  });

  it('"Dismiss notice" pressed while a Remove is pending keeps focus on Dismiss, then gives it to the message box', async () => {
    await mountNotice();
    button('Remove Release checklist')!.focus();
    button('Remove Release checklist')!.click();
    button('Dismiss notice')!.focus();
    button('Dismiss notice')!.click();
    expect(posted).toEqual([{ type: 'removeRestoredAttachment', id: 'r-art' }, { type: 'dismissRestoreNotice' }]);
    await publish(FULL, REFUSALS.filter((refusal) => refusal.id !== 'r-art'));
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Dismiss notice');
    await publish(FULL);
    await nextTick();
    expect(document.querySelector('[data-testid="restore-notice"]')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Message');
  });

  it('leaves focus where it is when a chip whose Retry was refused leaves later through a resume while focus is elsewhere', async () => {
    await mountNotice(FULL.slice(1), REFUSALS);
    button('Retry build #4182')!.focus();
    button('Retry build #4182')!.click();
    expect(posted).toEqual([{ type: 'retryRestoredAttachment', id: 'r-ci' }]);
    await publish(FULL.slice(1), REFUSALS.map((refusal) => (refusal.id === 'r-ci' ? { ...refusal, failed: true as const } : refusal)));
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Retry build #4182');
    button('Elsewhere')!.focus();
    // a resume with replace: core restores the other conversation's draft, whose refusals are new
    await publish([], [{ ...REFUSALS[1]!, id: 'r-other' }]);
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Elsewhere');
  });

  it('leaves focus elsewhere when the chip it last left goes, and when the notice goes', async () => {
    await mountNotice();
    button('Remove Release checklist')!.focus();
    button('Remove Release checklist')!.click();
    button('Elsewhere')!.focus();
    await publish(FULL, REFUSALS.filter((refusal) => refusal.id !== 'r-art'));
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Elsewhere');
    await publish(FULL);
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Elsewhere');
  });

  it('wraps one chip per line in a narrow pane, each reason under its chip, and grows rather than scrolls', async () => {
    await mountNotice();
    const list = document.querySelector('[role="list"][aria-label="Attachments that could not be restored"]')!;
    expect(list.className).toEqual(expect.stringContaining('flex-wrap'));
    expect(list.className).toEqual(expect.stringContaining('@max-[30rem]:flex-col'));
    expect(list.className).not.toMatch(/overflow-(auto|scroll|y-auto)/);
    const item = list.querySelector('[role="listitem"]')!;
    expect(item.className).toEqual(expect.stringContaining('flex-col'));
  });
});
