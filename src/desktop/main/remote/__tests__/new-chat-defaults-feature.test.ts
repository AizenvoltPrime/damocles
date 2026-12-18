import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCoreEndpoint, createLoopback, createMainEndpoint } from '../../../core-protocol';
import { CoreClient } from '../../core-client';
import { NEW_CHAT_DEFAULTS_FEATURE } from '../../new-chat-reuse';
import { DRAFTS_FEATURE } from '../../chat-drafts';
import { FEATURES } from '../../../../remote/protocol-version';
import { authorityProjectKeys, LOCAL_PROJECT_KEYS } from '../remote-project-keys';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function connect(features: readonly string[] | 'local') {
  const { main, core } = createLoopback();
  const violations: Error[] = [];
  const mainEnd = createMainEndpoint(main, () => undefined, (error) => violations.push(error));
  const coreEnd = createCoreEndpoint(core, () => undefined, (error) => violations.push(error));
  const keys = features === 'local' ? LOCAL_PROJECT_KEYS : authorityProjectKeys('ssh+prod', () => undefined);
  const client = new CoreClient(mainEnd, (_view, attach) => attach(), keys, features);
  closers.push(() => {
    client.dispose();
    mainEnd.close('closed');
    coreEnd.close('closed');
  });
  return { client, core: coreEnd, main: mainEnd, violations };
}

describe('the new chat defaults contract of a daemon\'s core', () => {
  it('sends no chats.takeNewChatDefaults unless the daemon listed chats.newChatDefaults, and answers it as refused', async () => {
    const { client, core } = connect([DRAFTS_FEATURE]);
    const asked = vi.fn(() => true);
    core.serve('chats.takeNewChatDefaults', asked);
    expect(client.takesNewChatDefaults).toBe(false);
    expect(client.servesDrafts).toBe(true);
    expect(await client.takeNewChatDefaults('host-1', new AbortController().signal)).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });

  it('sends it to a daemon that listed it, and to this computer\'s core, which needs no feature', async () => {
    for (const features of [[NEW_CHAT_DEFAULTS_FEATURE], 'local'] as const) {
      const { client, core } = connect(features);
      core.serve('chats.takeNewChatDefaults', ({ panelId }) => panelId === 'host-1');
      expect(client.takesNewChatDefaults).toBe(true);
      expect(await client.takeNewChatDefaults('host-1', new AbortController().signal)).toBe(true);
    }
  });

  it('takes each flag from the daemon\'s own features, and every one for this computer\'s core', () => {
    const none = connect([]).client;
    expect([none.relocates, none.abandons, none.answersMissingPages, none.mergesWorktrees, none.takesCiAttachments, none.servesDrafts, none.takesNewChatDefaults]).toEqual([false, false, false, false, false, false, false]);
    for (const client of [connect(FEATURES).client, connect('local').client]) {
      expect([client.relocates, client.abandons, client.answersMissingPages, client.mergesWorktrees, client.takesCiAttachments, client.servesDrafts, client.takesNewChatDefaults]).toEqual([true, true, true, true, true, true, true]);
    }
  });

  // the take may still finish on core, which leaves the chat empty and reusable; its late answer settles nothing on main
  it('cancels the request on core when its signal aborts, and core\'s later answer breaks nothing', async () => {
    const { client, core, violations } = connect([NEW_CHAT_DEFAULTS_FEATURE]);
    let answer!: (taken: boolean) => void;
    let served!: AbortSignal;
    core.serve('chats.takeNewChatDefaults', (_params, signal) => {
      served = signal;
      return new Promise<boolean>((resolve) => (answer = resolve));
    });
    const aborting = new AbortController();
    const taken = client.takeNewChatDefaults('host-1', aborting.signal);
    await vi.waitFor(() => expect(served).toBeDefined());
    aborting.abort();
    await vi.waitFor(() => expect(served.aborted).toBe(true));
    answer(true);
    expect(await taken).toBe(true);
    core.serve('chats.whenReady', () => true);
    expect(await client.whenReady('host-1')).toBe(true);
    expect(violations).toEqual([]);
  });
});
