import { describe, expect, it } from 'vitest';
import type { UserContentBlock } from '../../../shared/types/content';
import { HeldPrompts } from '../held-prompts';

const PROMPT: UserContentBlock[] = [{ type: 'text', text: 'Fix the login' }];

// fits: the chat's stored draft takes a kept prompt, whose write settles once `landed` runs, landing unless told otherwise
function setup(fits = true) {
  const stored = new Map<string, readonly UserContentBlock[] | undefined>();
  const core = new Map<string, readonly UserContentBlock[]>();
  const chats = [{ panelId: 'a', corePanelId: 'core-a' as string | undefined }, { panelId: 'b', corePanelId: undefined as string | undefined }];
  const returned: Array<[string, readonly UserContentBlock[]]> = [];
  const failures: string[] = [];
  let land: (onDisk: boolean) => void = () => undefined;
  const prompts = new HeldPrompts({
    chats: () => chats,
    held: (corePanelId) => core.get(corePanelId),
    store: { setHeldPrompt: (panelId, held) => stored.set(panelId, held) },
    keepInDraft: () => (fits ? new Promise<boolean>((resolve) => (land = resolve)) : undefined),
    returnToComposer: async (corePanelId, held) => void returned.push([corePanelId, held]),
    report: (label) => () => failures.push(label),
  });
  return { stored, core, chats, prompts, returned, failures, landed: (onDisk = true) => land(onDisk) };
}

describe('HeldPrompts', () => {
  it('keeps the prompt core holds for each chat, and clears one core no longer holds', () => {
    const { stored, core, prompts } = setup();
    core.set('core-a', PROMPT);
    prompts.keep();
    expect(stored.get('a')).toEqual(PROMPT);
    core.delete('core-a');
    prompts.keep();
    expect(stored.get('a')).toBeUndefined();
  });

  it('leaves a kept prompt stored while its chat is putting it back, then forgets it once its stored draft is on disk', async () => {
    const { stored, chats, prompts, returned, landed } = setup();
    stored.set('b', PROMPT);
    prompts.restore('b', PROMPT);
    expect(prompts.isRestoring('b')).toBe(true);
    // a reload or quit before the chat restored holds nothing in core yet
    prompts.keep();
    expect(stored.get('b')).toEqual(PROMPT);
    chats[1] = { panelId: 'b', corePanelId: 'core-b' };
    prompts.chatRestored('b', 'core-b');
    prompts.keep();
    expect(stored.get('b')).toEqual(PROMPT);
    expect(returned).toEqual([]);
    landed();
    await expect.poll(() => prompts.isRestoring('b')).toBe(false);
    expect(stored.get('b')).toBeUndefined();
    prompts.keep();
    expect(stored.get('b')).toBeUndefined();
  });

  it('gives a prompt its draft cannot hold back to the composer through core once the chat restored, so the user sees it, then lets the chat go', async () => {
    const { stored, prompts, returned, failures } = setup(false);
    stored.set('a', PROMPT);
    prompts.restore('a', PROMPT);
    expect(prompts.isRestoring('a')).toBe(true);
    expect(stored.get('a')).toEqual(PROMPT);
    prompts.chatRestored('a', 'core-a');
    expect(returned).toEqual([['core-a', PROMPT]]);
    await expect.poll(() => prompts.isRestoring('a')).toBe(false);
    expect(stored.get('a')).toBeUndefined();
    prompts.chatRestored('a', 'core-a');
    expect(returned).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it('leaves a kept prompt stored when its draft write fails, for the next start to put back', async () => {
    const { stored, prompts, failures, landed } = setup();
    stored.set('b', PROMPT);
    prompts.restore('b', PROMPT);
    landed(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(prompts.isRestoring('b')).toBe(true);
    prompts.keep();
    expect(stored.get('b')).toEqual(PROMPT);
    expect(failures).toEqual([]);
  });
});
