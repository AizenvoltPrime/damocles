import { describe, expect, it } from 'vitest';
import { CoreHost } from '../core-host';
import { chatOfSelectedProject, keptChatWithheld, remoteSelection } from '../remote/remote-selection';
import type { HostAttention } from '../../preload/shell-channels';
import { UNTRACKED } from '../selection-turns';

interface FakeCore {
  readonly authority: string;
  readonly ready: Promise<void>;
  isReady(): boolean;
  hasEnded(): boolean;
  dispose(): Promise<void>;
  readonly reaped: Promise<void>;
  ended?: boolean;
}

interface Chat {
  readonly id: string;
  readonly authority: string;
  readonly projectKey: string;
}

const LOCAL_PROJECT = 'C:\\work\\local';
const REMOTE_PROJECT = 'loopback|C:\\work\\remote';
const LOCAL_CHAT: Chat = { id: 'local-chat', authority: 'local', projectKey: LOCAL_PROJECT };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// Main's selection over the loopback authority's CoreHost, whose reopening ends with coreOpened as openRemoteChats' does; a
// chat selected moves the selected project to its own, as showChat does. launching: nothing is selected yet.
function desktop(opened?: Promise<void>, launching = false) {
  let selectedProject: string | undefined = launching ? undefined : LOCAL_PROJECT;
  let selectedChat: Chat | undefined = launching ? undefined : LOCAL_CHAT;
  const selections: Array<readonly [FakeCore, string]> = [];
  const shown: Array<readonly [string, boolean]> = [];
  // chats the user chose while their host had no core, each opened as its id
  const chosen: string[] = [];
  const host: CoreHost<FakeCore> = new CoreHost<FakeCore>({
    start: () => {
      const core: FakeCore = { authority: 'loopback', ready: Promise.resolve(), isReady: () => !core.ended, hasEnded: () => core.ended === true, dispose: async () => undefined, reaped: Promise.resolve() };
      return core;
    },
    openTabs: async () => {
      const core = host.current();
      if (core) await selection.coreOpened(core);
    },
    retainTabStates: () => undefined,
    log: () => undefined,
    drainTimeoutMs: 100,
    haltedChanged: () => undefined,
  });
  const selectChat = (chat: Chat): void => {
    selectedChat = chat;
    selectedProject = chat.projectKey;
  };
  const selection = remoteSelection<FakeCore, Chat>({
    selectedProject: () => selectedProject,
    selectedChat: () => selectedChat,
    host: (authority) => (authority === 'loopback' ? host : undefined),
    showProject: (key, userStarted) => {
      selectedProject = key;
      shown.push([key, userStarted]);
    },
    selectChatOf: async (core, key) => {
      selections.push([core, key]);
      await opened;
      selectChat({ id: `new:${selections.length}`, authority: core.authority, projectKey: key });
    },
    openChosen: async (core, chatId) => {
      chosen.push(chatId);
      selectChat({ id: chatId, authority: core.authority, projectKey: REMOTE_PROJECT });
      return true;
    },
  });
  // what the title bar pairs: the selected project and the chat it may name with it
  const breadcrumb = (): readonly [string | undefined, string | undefined] => [selectedProject, chatOfSelectedProject(selectedProject, selectedChat)?.id];
  return { host, selection, selections, selectChat, breadcrumb, shown, chosen };
}

async function started(host: CoreHost<FakeCore>): Promise<FakeCore> {
  const core = host.start();
  await core.ready;
  await host.openTabs();
  return core;
}

describe('remote project selection', () => {
  it('connects the project\'s host as the user\'s connect only when the user selected it, never when a launch restores it', async () => {
    const { selection, shown } = desktop();
    await selection.select(REMOTE_PROJECT, false, UNTRACKED);
    await selection.select(REMOTE_PROJECT, true, UNTRACKED);
    expect(shown).toEqual([[REMOTE_PROJECT, false], [REMOTE_PROJECT, true]]);
  });

  it('adding a remote project while its core runs selects its chat, and the title never pairs it with another chat', async () => {
    const opening = deferred();
    const { host, selection, selections, breadcrumb } = desktop(opening.promise);
    const core = await started(host);

    const selecting = selection.select(REMOTE_PROJECT, true, UNTRACKED);
    expect(selections).toEqual([[core, REMOTE_PROJECT]]);
    // the local chat still shows while the project's chat opens: the title names the project alone
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, undefined]);
    opening.resolve();
    await selecting;
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, 'new:1']);
  });

  it('a remote project selected while its core is down gets its chat once the core starts', async () => {
    const { host, selection, selections, breadcrumb } = desktop();
    await selection.select(REMOTE_PROJECT, true, UNTRACKED);
    expect(selections).toEqual([]);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, undefined]);

    const core = await started(host);
    expect(selections).toEqual([[core, REMOTE_PROJECT]]);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, 'new:1']);
  });

  // index.ts selecting the saved project before openTabsAtLaunch is guarded by offline-launch.spec and loopback-agent.spec
  it('a remote project selected while its core is down and no chat is selected shows no chat until that core opened its chats', async () => {
    const { host, selection, selections, breadcrumb } = desktop(undefined, true);
    await selection.select(REMOTE_PROJECT, true, UNTRACKED);
    expect(selections).toEqual([]);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, undefined]);

    const core = await started(host);
    expect(selections).toEqual([[core, REMOTE_PROJECT]]);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, 'new:1']);
  });

  it('a remote project selected while its core restarts gets its chat from the core that replaces it', async () => {
    const { host, selection, selections, breadcrumb } = desktop();
    const crashed = await started(host);
    crashed.ended = true;
    await selection.select(REMOTE_PROJECT, true, UNTRACKED);
    expect(selections).toEqual([]);

    await host.restart(crashed);
    expect(selections).toEqual([[host.current(), REMOTE_PROJECT]]);
    expect(host.current()).not.toBe(crashed);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, 'new:1']);
  });

  // A parked chat selected while its host is offline; the transcript the launch showed for that host stays on screen meanwhile
  it('a chat chosen while its host has no core opens once that core opened its chats, over a chat of that authority shown meanwhile, unless a later selection overtook it', async () => {
    const { host, selection, selections, selectChat, breadcrumb, chosen } = desktop();
    const mirrored: Chat = { id: 'stored', authority: 'loopback', projectKey: REMOTE_PROJECT };
    selectChat(mirrored);
    let latest = true;
    selection.choose('loopback', 'new:parked', () => latest);
    await selection.select(REMOTE_PROJECT, true, () => latest);

    const core = await started(host);
    expect(chosen).toEqual(['new:parked']);
    expect(selections).toEqual([]);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, 'new:parked']);

    // a choice overtaken by a later selection opens nothing; the shown chat of the authority stays
    selectChat(mirrored);
    selection.choose('loopback', 'new:other', () => latest);
    latest = false;
    await host.restart(core);
    expect(chosen).toEqual(['new:parked']);
    expect(breadcrumb()).toEqual([REMOTE_PROJECT, 'stored']);
  });

  // a host added again after Forget host opens nothing the user chose of the one forgotten
  it('a chat chosen of a host that was forgotten opens nothing once that host\'s core opened its chats', async () => {
    const { host, selection, chosen } = desktop();
    selection.choose('loopback', 'new:parked', () => true);
    selection.forget('loopback');
    await started(host);
    expect(chosen).toEqual([]);
  });

  it('a chat the user selects before the core starts stays selected', async () => {
    const { host, selection, selections, selectChat, breadcrumb } = desktop();
    await selection.select(REMOTE_PROJECT, true, UNTRACKED);
    selectChat(LOCAL_CHAT);

    await started(host);
    expect(selections).toEqual([]);
    expect(breadcrumb()).toEqual([LOCAL_PROJECT, LOCAL_CHAT.id]);
  });
});

describe('the kept chat withheld', () => {
  const REMOTE_CHAT: Chat = { id: 'remote-chat', authority: 'loopback', projectKey: REMOTE_PROJECT };
  const asked: string[] = [];
  const attention = (value: HostAttention | undefined) => (authority: string): HostAttention | undefined => {
    asked.push(authority);
    return value;
  };

  it("withholds another authority's chat only while the selected project's host needs the user", () => {
    expect(keptChatWithheld(REMOTE_PROJECT, LOCAL_CHAT, attention('signIn'))).toBe(true);
    expect(keptChatWithheld(REMOTE_PROJECT, LOCAL_CHAT, attention('offline'))).toBe(true);
    expect(keptChatWithheld(REMOTE_PROJECT, LOCAL_CHAT, attention(undefined))).toBe(false);
    expect(asked).toEqual(['loopback', 'loopback', 'loopback']);
  });

  it("never withholds a chat of the selected project's authority, or with nothing selected", () => {
    expect(keptChatWithheld(REMOTE_PROJECT, REMOTE_CHAT, attention('signIn'))).toBe(false);
    expect(keptChatWithheld(LOCAL_PROJECT, LOCAL_CHAT, attention('offline'))).toBe(false);
    expect(keptChatWithheld(undefined, LOCAL_CHAT, attention('signIn'))).toBe(false);
    expect(keptChatWithheld(REMOTE_PROJECT, undefined, attention('signIn'))).toBe(false);
  });
});
