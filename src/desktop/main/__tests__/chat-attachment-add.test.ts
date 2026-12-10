import { describe, expect, it, vi } from 'vitest';
import { addAttachmentOnCore, type AttachmentAddDeps, type AttachmentTaker } from '../chat-attachment-add';
import type { ChatAttachmentInput, CiAttachmentInput } from '../../../shared/types/chat-attachment';

interface Panel {
  readonly authority: string;
  readonly id: string;
}

const CI: CiAttachmentInput = { kind: 'ci', provider: 'gitlab', serverName: 'gitlab.com', pipelineNumber: 42, state: 'failed', text: 'test / unit: failed', omittedLines: 0 };
const TERMINAL: ChatAttachmentInput = { kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'bash', text: 'ok', omittedLines: 0 };
const OLD = 'prod-1 runs an older Damocles that cannot take CI in a chat.';
const MOVED = 'Not added: the selected chat changed while Damocles reached its host. Try Add to Chat again.';

function setUp(options: { selected?: Panel; takesCiAttachments?: boolean; authority?: string; select?: (panel: Panel | undefined) => Panel | undefined } = {}) {
  let selected = options.selected;
  const warned: string[] = [];
  const logged: string[] = [];
  const opened: string[] = [];
  const focused = vi.fn();
  const addAttachment = vi.fn(async () => true);
  const core: AttachmentTaker = { authority: options.authority ?? 'ssh+prod', client: { takesCiAttachments: options.takesCiAttachments ?? true, addAttachment } };
  const deps: AttachmentAddDeps<Panel> = {
    selected: () => (options.select ? options.select(selected) : selected),
    newChat: async (on) => {
      opened.push(on.authority);
      selected = { authority: on.authority, id: 'new' };
    },
    restored: async (panel) => ({ corePanelId: `core-${panel.id}`, failed: false }),
    whenReady: async () => true,
    refusal: (attachment, on) => (attachment.kind === 'ci' && !on.client.takesCiAttachments ? OLD : undefined),
    selectionMoved: () => MOVED,
    warn: (message) => void warned.push(message),
    log: (line) => void logged.push(line),
    focusChat: focused,
  };
  return { core, deps, warned, logged, opened, focused, addAttachment };
}

describe('Add to Chat on the core that takes the attachment', () => {
  it('adds to the selected chat on its own core and gives its composer focus', async () => {
    const h = setUp({ selected: { authority: 'ssh+prod', id: 'p1' } });
    await addAttachmentOnCore(h.deps, h.core, CI, 'not loaded');
    expect(h.addAttachment).toHaveBeenCalledWith('core-p1', CI, undefined);
    expect(h.focused).toHaveBeenCalledTimes(1);
    expect(h.warned).toEqual([]);
  });

  it('refuses CI on a core whose own connection did not list attachments.ci, with a notice, and adds nothing', async () => {
    const h = setUp({ selected: { authority: 'ssh+prod', id: 'p1' }, takesCiAttachments: false });
    await addAttachmentOnCore(h.deps, h.core, CI, 'not loaded');
    expect(h.warned).toEqual([OLD]);
    expect(h.addAttachment).not.toHaveBeenCalled();
    expect(h.focused).not.toHaveBeenCalled();
  });

  it('refuses before it opens a new chat, so a refused add leaves no empty chat behind', async () => {
    const h = setUp({ takesCiAttachments: false });
    await addAttachmentOnCore(h.deps, h.core, CI, 'not loaded');
    expect(h.opened).toEqual([]);
    expect(h.warned).toEqual([OLD]);
  });

  it('opens a new chat on the core it waited on when none is selected, and adds there', async () => {
    const h = setUp();
    await addAttachmentOnCore(h.deps, h.core, TERMINAL, 'not loaded', 'Explain this');
    expect(h.opened).toEqual(['ssh+prod']);
    expect(h.addAttachment).toHaveBeenCalledWith('core-new', TERMINAL, 'Explain this');
  });

  it('refuses every kind when the selection moved to a chat of another host while the add waited', async () => {
    for (const attachment of [CI, TERMINAL]) {
      const h = setUp({ selected: { authority: 'local', id: 'l1' } });
      await addAttachmentOnCore(h.deps, h.core, attachment, 'not loaded');
      expect(h.addAttachment).not.toHaveBeenCalled();
      expect(h.warned).toEqual([MOVED]);
    }
  });

  it('warns that the chat could not be loaded when core restored it without registering it', async () => {
    const h = setUp({ selected: { authority: 'ssh+prod', id: 'p1' } });
    const deps = { ...h.deps, restored: async () => ({ corePanelId: undefined, failed: true }) };
    await addAttachmentOnCore(deps, h.core, CI, 'The chat could not be loaded, so the CI was not added to it.');
    expect(h.warned).toEqual(['The chat could not be loaded, so the CI was not added to it.']);
    expect(h.addAttachment).not.toHaveBeenCalled();
  });

  it('leaves focus alone when core refused the add (its own notice says why)', async () => {
    const h = setUp({ selected: { authority: 'ssh+prod', id: 'p1' } });
    h.addAttachment.mockResolvedValueOnce(false);
    await addAttachmentOnCore(h.deps, h.core, TERMINAL, 'not loaded');
    expect(h.focused).not.toHaveBeenCalled();
  });
});
