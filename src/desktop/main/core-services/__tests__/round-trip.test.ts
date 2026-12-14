import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform, type FakePanelHost, type FakePlatform } from '../../../../__mocks__/fake-platform';
import type { Disposable } from '../../../../platform/disposable';
import type { TrustChange } from '../../../../platform/trust-service';
import type { PanelOptions } from '../../../../platform/window-service';
import { createCorePlatform, type CorePlatform } from '../../../core-host/platform';
import { createLoopback, createMainEndpoint, INVALID, parseCoreInit } from '../../../core-protocol';
import { createDesktopKeyValueState, type DesktopKeyValueState } from '../../../local-services/key-value-state';
import { createHostServices, NO_USER_RELAYS, type HostServices, type HostServicesDeps, type HostTrust, type HostUi, type HostUser, type RelayView } from '../host-services';
import type { PageSpec } from '../../../../shared/panel-html';
import { folderKey } from '../../../../core/workspace-folders/folder-key';
import { hostExtras } from './host-deps';
import { createDesktopEditorService, type ChatTabMessenger } from '../../platform/editor-service';
import type { EditorPane } from '../../editor-pane';
import { englishText } from '../../../../shared/localized-text';
import type { ShellPlatform } from '../../../preload/shell-channels';
import { HostStore, type RemoteProjectRecord, type RemoteRelocation } from '../../remote/host-store';
import { remoteHostTrust } from '../../remote/remote-trust';
import { systemTheme, type SystemLooks } from '../../../../shared/themes/system-theme';
import { MAX_TOKEN_VALUE_CHARS } from '../../../../shared/themes/schema';

interface Harness {
  readonly main: FakePlatform;
  readonly core: CorePlatform;
  readonly host: HostServices;
  readonly state: DesktopKeyValueState;
  readonly grant: (folder: string) => void;
  readonly revoke: (folder: string) => void;
  readonly setTerminal: (shown: boolean) => void;
  readonly setLanguage: (language: 'en' | 'el') => void;
  // the JSON text main forwarded to each view, unparsed
  readonly relayed: Array<{ readonly viewId: string; readonly type: string; readonly json: string }>;
  // main's side of the channel closes, as when core's process ends
  readonly coreEnded: () => void;
  // core's end of the channel, for a message core's platform would never send
  readonly coreTransport: ReturnType<typeof createLoopback>['core'];
}

type FakeRelayView = FakePanelHost & RelayView & { readonly pages: PageSpec[] };

/** A fake view main relays to: JSON text is recorded as it arrives, then parsed as the panel preload does. */
function relayView(view: FakePanelHost, panelId: string, relayed: Harness['relayed']): FakeRelayView {
  const pages: PageSpec[] = [];
  return Object.assign(view, {
    panelId,
    postJson: (type: string, json: string) => {
      relayed.push({ viewId: panelId, type, json });
      void view.postMessage(JSON.parse(json));
    },
    pages,
    showPage: (page: PageSpec) => pages.push(page),
    closeReason: 'user' as const,
  });
}

const dirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// editor: main's editor service in place of the fake's, built before the core's init reads it
function connect(options: { readonly trusted?: readonly string[]; readonly trust?: HostTrust; readonly globalState?: Record<string, unknown>; readonly ui?: Partial<HostUi>; readonly language?: 'en' | 'el'; readonly user?: Partial<HostUser>; readonly editor?: (main: FakePlatform) => Partial<FakePlatform['editor']>; readonly e2e?: Pick<HostServicesDeps, 'e2eHooks' | 'e2eThemeDownloads' | 'e2eThemeStore'>; readonly systemTheme?: HostServicesDeps['systemTheme'] } = {}): Harness {
  let language = options.language ?? 'en';
  const languageListeners = new Set<() => void>();
  const main = createFakePlatform({ chatBrowserPane: true, secrets: { stored: 'one' }, folders: [{ fsPath: path.resolve('/projects/a'), name: 'a' }] });
  if (options.editor) Object.assign(main.editor, options.editor(main));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'core-round-trip-'));
  dirs.push(userData);
  if (options.globalState) {
    fs.mkdirSync(path.join(userData, 'state'));
    fs.writeFileSync(path.join(userData, 'state', 'global.json'), JSON.stringify(options.globalState));
  }
  const state = createDesktopKeyValueState(userData, () => undefined);
  const trusted = new Set(options.trusted ?? []);
  const changes = new Set<(change: TrustChange) => void>();
  const grant = (folder: string): void => {
    trusted.add(folder);
    for (const listener of [...changes]) listener({ granted: [folder], revoked: [] });
  };
  const revoke = (folder: string): void => {
    trusted.delete(folder);
    for (const listener of [...changes]) listener({ granted: [], revoked: [folder] });
  };
  const trust: HostTrust = {
    trustedKeys: () => [...trusted].map((folder) => folderKey(folder)),
    onDidChange: (listener): Disposable => {
      changes.add(listener);
      return { dispose: () => { changes.delete(listener); } };
    },
    requestTrust: async (folder) => {
      await Promise.resolve();
      grant(folder);
      return true;
    },
  };
  let terminal = { shown: false, shortcut: 'Ctrl+`' };
  const relayed: Harness['relayed'] = [];
  const { main: mainEnd, core: coreEnd } = createLoopback();
  const endpoint = createMainEndpoint(mainEnd, () => undefined);
  const host = createHostServices({
    endpoint,
    platform: main,
    trust: options.trust ?? trust,
    state,
    terminalToggle: () => terminal,
    resolveProxy: (url) => Promise.resolve(`PROXY proxy.example:8080 for ${url}`),
    createView: (panelId, create) => relayView(main.window.createPanel(create) as FakePanelHost, panelId, relayed),
    git: { available: true },
    e2eHooks: false,
    ...options.e2e,
    ...(options.systemTheme ? { systemTheme: options.systemTheme } : {}),
    ...hostExtras(options.ui ? { ui: options.ui } : {}),
    user: { ...NO_USER_RELAYS, ...options.user },
    language: {
      current: () => language,
      onDidChange: (listener): Disposable => {
        languageListeners.add(listener);
        return { dispose: () => { languageListeners.delete(listener); } };
      },
    },
    log: () => undefined,
  });
  const init = parseCoreInit(structuredClone(host.init));
  if (init === INVALID) throw new Error('main\'s init does not parse');
  const core = createCorePlatform(coreEnd, init, () => ({
    capabilities: () => main.capabilities,
    settings: main.settings,
    walkSettings: main.walkSettings,
    fileWatchers: main.fileWatchers,
    confinement: main.confinement,
    logSinks: main.logSinks,
    paths: main.paths,
  }));
  cleanups.push(() => {
    core.dispose();
    endpoint.close('closed');
    host.dispose();
  });
  return {
    main,
    core,
    host,
    state,
    grant,
    revoke,
    setLanguage: (next) => {
      language = next;
      for (const listener of [...languageListeners]) listener();
    },
    setTerminal: (shown) => {
      terminal = { ...terminal, shown };
      host.terminalToggleChanged();
    },
    relayed,
    coreEnded: () => endpoint.close('Damocles Core stopped'),
    coreTransport: coreEnd,
  };
}

const CHAT: PanelOptions = { kind: 'chat', title: 'Damocles', localResourceRoots: [path.resolve('/app/dist/webview')] };

describe('a remote core\'s relayed MCP request', () => {
  it('reaches this computer\'s user relays with the core\'s abort, so a Stop in the remote chat ends it here', async () => {
    const seen: AbortSignal[] = [];
    const hold = (_request: unknown, signal: AbortSignal) => {
      seen.push(signal);
      return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
    };
    const { core } = connect({ user: { mcpCall: hold, mcpResources: hold, mcpReadResource: hold } });
    const request = core.endpoint.request as (name: string, value: unknown, signal: AbortSignal) => Promise<unknown>;
    const asks: Array<readonly [string, unknown]> = [
      ['user.mcp.call', { clientId: 'c1', server: 'notes', tool: 'search', args: {} }],
      ['user.mcp.resources', { clientId: 'c1', server: 'notes', kind: 'resources' }],
      ['user.mcp.readResource', { clientId: 'c1', server: 'notes', uri: 'notes://a' }],
    ];
    for (const [index, [method, params]] of asks.entries()) {
      const stop = new AbortController();
      request(method, params, stop.signal).catch(() => undefined);
      await vi.waitFor(() => expect(seen).toHaveLength(index + 1));
      expect(seen[index]!.aborted).toBe(false);
      stop.abort();
      await vi.waitFor(() => expect(seen[index]!.aborted).toBe(true));
    }
  });
});

describe('the display language', () => {
  it('is main\'s, followed through its mirror; core holds no catalog to render with', () => {
    const { core, setLanguage } = connect({ language: 'el' });
    expect(core.localization.language).toBe('el');
    setLanguage('en');
    expect(core.localization.language).toBe('en');
    expect(Object.keys(core.localization)).toEqual(['language', 'dispose']);
  });
});

describe('local services', () => {
  it('are the instances core was given', () => {
    const { main, core } = connect();
    expect(core.settings).toBe(main.settings);
    expect(core.fileWatchers).toBe(main.fileWatchers);
    expect(core.confinement).toBe(main.confinement);
    expect(core.logSinks).toBe(main.logSinks);
    expect(core.paths).toBe(main.paths);
    expect(core.capabilities).toEqual(main.capabilities);
  });
});

describe('mirrored services', () => {
  it('app info comes from init', () => {
    const { main, core } = connect();
    expect(core.appInfo).toEqual({ version: main.appInfo.version, host: 'desktop' });
  });

  it('the e2e hooks\' theme download folder and store list reach core\'s init, and nothing of them without', () => {
    const e2eThemeStore = { listUrl: 'https://e2e.test/community.signed.json', publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n' };
    const hooked = connect({ e2e: { e2eHooks: true, e2eThemeDownloads: path.resolve('/e2e/downloads'), e2eThemeStore } });
    expect(hooked.core.init).toEqual(expect.objectContaining({ e2eHooks: true, e2eThemeDownloads: path.resolve('/e2e/downloads'), e2eThemeStore }));
    const plain = connect();
    expect(plain.core.init.e2eThemeDownloads).toBeUndefined();
    expect(plain.core.init.e2eThemeStore).toBeUndefined();
  });

  // only a local core gets System colors: a remote host's services are built without the source
  it('System colors reach core\'s init and each change reaches its mirror, and nothing of them without a source', async () => {
    const listeners = new Set<(patch: { looks: SystemLooks }) => void>();
    let looks = systemTheme({ accent: '#0078d4' }).looks;
    const local = connect({
      systemTheme: {
        current: () => ({ looks }),
        onDidChange: (listener) => {
          listeners.add(listener);
          return { dispose: () => { listeners.delete(listener); } };
        },
      },
    });
    expect(local.core.init.mirrors.systemTheme).toEqual({ looks });
    const seen: unknown[] = [];
    local.core.endpoint.onMirror('systemTheme', (patch) => seen.push(patch));
    looks = systemTheme({ accent: '#e81123' }).looks;
    for (const listener of [...listeners]) listener({ looks });
    await vi.waitFor(() => expect(seen).toEqual([{ looks }]));
    const remote = connect();
    expect(remote.core.init.mirrors).not.toHaveProperty('systemTheme');
    const remoteSeen: unknown[] = [];
    remote.core.endpoint.onMirror('systemTheme', (patch) => remoteSeen.push(patch));
    remote.setLanguage('el');
    await vi.waitFor(() => expect(remote.core.localization.language).toBe('el'));
    expect(remoteSeen).toEqual([]);
  });

  it('parseCoreInit keeps a System colors mirror of seeds and overrides only, and refuses a malformed one', () => {
    const { host } = connect();
    const looks = systemTheme({ accent: '#0078d4' }).looks;
    const withSystem = (value: unknown): unknown => structuredClone({ ...host.init, mirrors: { ...host.init.mirrors, systemTheme: value } });
    const kept = parseCoreInit(withSystem({ looks: { ...looks, dark: { ...looks.dark, wallpapers: [] } } }));
    expect(kept !== INVALID && kept.mirrors.systemTheme).toEqual({ looks });
    for (const bad of [
      { looks: { ...looks, dark: { colors: { ...looks.dark.colors, accent: 'red' } } } },
      { looks: { ...looks, light: { colors: { background: '#ffffff' } } } },
      { looks: { ...looks, dark: { ...looks.dark, tokens: { '--d-muted': 'x'.repeat(MAX_TOKEN_VALUE_CHARS + 1) } } } },
      { looks: { dark: looks.dark } },
    ]) expect(parseCoreInit(withSystem(bad))).toBe(INVALID);
  });

  it('parseCoreInit keeps the private data folder, its crash dumps folder and the program folders the permission gate guards', () => {
    const { host } = connect();
    const privateData = { folder: path.resolve('/user-data'), logs: path.resolve('/user-data/logs'), crashDumps: path.resolve('/crashes') };
    const programFolders = [path.resolve('/app/resources')];
    const parsed = parseCoreInit(structuredClone({ ...host.init, paths: { ...host.init.paths, privateData, programFolders } }));
    expect(parsed !== INVALID && parsed.paths.privateData).toEqual(privateData);
    expect(parsed !== INVALID && parsed.paths.programFolders).toEqual(programFolders);
  });

  it('trust reads the mirror; requestTrust is answered after the grant reached core', async () => {
    const trustedFolder = path.resolve('/projects/trusted');
    const asked = path.resolve('/projects/asked');
    const { core } = connect({ trusted: [trustedFolder] });
    expect(core.trust.isTrusted(trustedFolder)).toBe(true);
    expect(core.trust.isTrusted(asked)).toBe(false);
    const order: string[] = [];
    core.trust.onDidChangeTrust(({ granted }) => order.push(`granted ${granted.join(',')}`));
    const answer = core.trust.requestTrust(asked).then((trusted) => {
      order.push(`answered ${trusted} while trusted=${core.trust.isTrusted(asked)}`);
    });
    await answer;
    expect(order).toEqual([`granted ${asked}`, `answered true while trusted=true`]);
  });

  it('a grant main makes reaches core', () => {
    const folder = path.resolve('/projects/b');
    const { core, grant } = connect();
    const changed = vi.fn();
    core.trust.onDidChangeTrust(changed);
    grant(folder);
    expect(changed).toHaveBeenCalledWith({ granted: [folder], revoked: [] });
    expect(core.trust.isTrusted(folder)).toBe(true);
  });

  it('a revoke main makes reaches core naming the folders it took back', () => {
    const folder = path.resolve('/projects/moved');
    const { core, revoke } = connect({ trusted: [folder] });
    const changed = vi.fn();
    core.trust.onDidChangeTrust(changed);
    expect(core.trust.isTrusted(folder)).toBe(true);
    revoke(folder);
    expect(core.trust.isTrusted(folder)).toBe(false);
    expect(changed).toHaveBeenCalledWith({ granted: [], revoked: [folder] });
  });

  it('key-value state starts from main\'s values, updates locally at once and reaches main', async () => {
    const { core, state } = connect({ globalState: { seeded: { a: 1 } } });
    expect(core.state.global.get('seeded')).toEqual({ a: 1 });
    const update = core.state.global.update('written', ['x']);
    expect(core.state.global.get('written')).toEqual(['x']);
    await update;
    expect(state.global.get('written')).toEqual(['x']);
    await core.state.workspace.update('written', 'w');
    expect(state.workspace.get('written')).toBe('w');
    await core.state.global.update('written', undefined);
    expect(state.global.get('written')).toBeUndefined();
    expect(core.state.global.get('written', 'default')).toBe('default');
  });

  it('a write main makes reaches core', async () => {
    const { core, state } = connect();
    await state.workspace.update('fromMain', 7);
    expect(core.state.workspace.get('fromMain')).toBe(7);
  });

  it('core\'s own value stands while its write is in flight', async () => {
    const { core, state } = connect();
    const mainWrite = state.global.update('raced', 'main');
    const coreWrite = core.state.global.update('raced', 'core');
    await mainWrite;
    expect(core.state.global.get('raced')).toBe('core');
    await coreWrite;
    expect(core.state.global.get('raced')).toBe('core');
    expect(state.global.get('raced')).toBe('core');
  });

  it('workspace folders follow main', () => {
    const { main, core } = connect();
    expect(core.workspaceFolders.folders()).toEqual(main.workspaceFolders.folders());
    const changed = vi.fn();
    core.workspaceFolders.onDidChange(changed);
    const next = [{ fsPath: path.resolve('/projects/c'), name: 'c' }];
    main.workspaceFolders.setFolders(next);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(core.workspaceFolders.folders()).toEqual(next);
  });

  it('the terminal pane\'s state follows main', () => {
    const { core, setTerminal } = connect();
    expect(core.window.terminalToggle()).toEqual({ shown: false, shortcut: 'Ctrl+`' });
    setTerminal(true);
    expect(core.window.terminalToggle()).toEqual({ shown: true, shortcut: 'Ctrl+`' });
  });

  it('the active editor context follows main', () => {
    const { main, core } = connect();
    expect(core.editor.getActiveContext()).toBeUndefined();
    const changed = vi.fn();
    core.editor.onDidChangeActiveContext(changed);
    const context = { filePath: path.resolve('/projects/a/x.ts'), selection: { startLine: 2, endLine: 3, text: 'two\nthree' } };
    main.editor.setActiveContext(context);
    expect(core.editor.getActiveContext()).toEqual(context);
    expect(changed).toHaveBeenCalledWith(context);
  });

  it('a local core is told no file is active while a host\'s tab is, at its init and on every change', () => {
    const host = { filePath: '/home/me/.bashrc', selection: { startLine: 1, endLine: 1, text: 'export TOKEN=x' } };
    const local = { filePath: path.resolve('/projects/a/x.ts'), selection: undefined };
    const empty = { filePath: undefined, selection: undefined };
    const { main, core } = connect({
      editor: (fake) => {
        const pane = { activeContext: fake.editor.getActiveContext, activeAuthority: fake.editor.activeAuthority, onDidChangeActiveContext: fake.editor.onDidChangeActiveContext } as unknown as EditorPane;
        fake.editor.setActiveContext(host, undefined, 'loopback');
        const filtered = createDesktopEditorService({} as ChatTabMessenger, () => pane, () => undefined, () => Promise.resolve(), englishText);
        return { getActiveContext: filtered.getActiveContext, onDidChangeActiveContext: filtered.onDidChangeActiveContext };
      },
    });
    expect(core.editor.getActiveContext()).toEqual(empty);
    const changed = vi.fn();
    core.editor.onDidChangeActiveContext(changed);
    main.editor.setActiveContext(local);
    expect(core.editor.getActiveContext()).toEqual(local);
    main.editor.setActiveContext(host, 'loopback|/srv/app');
    expect(core.editor.getActiveContext()).toEqual(empty);
    expect(changed.mock.calls).toEqual([[local], [empty]]);
  });
});

describe('proxied services', () => {
  it('secrets', async () => {
    const { main, core } = connect();
    expect(core.secrets.isPersistent).toBe(main.secrets.isPersistent);
    const changed = vi.fn();
    core.secrets.onDidChange(changed);
    expect(await core.secrets.get('stored')).toBe('one');
    expect(await core.secrets.get('missing')).toBeUndefined();
    await core.secrets.store('added', 'two');
    expect(main.secrets.entries.get('added')).toBe('two');
    expect(changed).toHaveBeenCalledWith('added');
    expect(await core.secrets.keys()).toEqual(['stored', 'added']);
    await core.secrets.delete('stored');
    expect(main.secrets.entries.has('stored')).toBe(false);
  });

  it('notifications, with and without options', async () => {
    const { main, core } = connect();
    main.notifications.answerWith((call) => call.actions[1]);
    expect(await core.notifications.warn({ message: 'careful' }, [{ message: 'One' }, { message: 'Two' }])).toBe(1);
    expect(await core.notifications.error({ message: 'broken' }, [{ message: 'Retry' }], { modal: true })).toBeUndefined();
    await core.notifications.info({ message: 'plain' });
    await core.notifications.warn({ message: 'refused' }, [{ message: 'Choose' }], { unlessFocused: true });
    expect(main.notifications.calls).toEqual([
      { level: 'warn', message: 'careful', text: { message: 'careful' }, actions: ['One', 'Two'] },
      { level: 'error', message: 'broken', text: { message: 'broken' }, options: { modal: true, signal: expect.any(AbortSignal) }, actions: ['Retry'] },
      { level: 'info', message: 'plain', text: { message: 'plain' }, actions: [] },
      { level: 'warn', message: 'refused', text: { message: 'refused' }, options: { unlessFocused: true }, actions: ['Choose'] },
    ]);
  });

  it('withdraws every question core asked once core is gone', async () => {
    const signals: Record<string, AbortSignal> = {};
    const asked = (name: string) => (_request: unknown, signal: AbortSignal): Promise<never> => {
      signals[name] = signal;
      return new Promise<never>(() => undefined);
    };
    const { main, core, coreEnded } = connect({
      ui: {
        ask: asked('ask'),
        worktrees: { ...hostExtras().ui.worktrees, reviewSetup: asked('reviewSetup'), confirmHandOff: asked('confirmHandOff'), showRefusal: asked('showRefusal') },
      },
    });
    let modalSignal: AbortSignal | undefined;
    main.notifications.answerWith((call) => {
      modalSignal = call.options?.signal;
      return new Promise<undefined>(() => undefined) as unknown as undefined;
    });
    const requests = Promise.allSettled([
      core.endpoint.request('dialogs.ask', { severity: 'info', message: { message: 'Keep?' }, actions: [{ message: 'Keep' }] }),
      core.endpoint.request('worktrees.reviewSetup', { projectPath: path.resolve('/p'), projectName: 'p', commands: ['npm ci'] }),
      core.endpoint.request('worktrees.confirmHandOff', { direction: 'toWorktree', files: [] }),
      core.endpoint.request('worktrees.showRefusal', { kind: 'apply', files: [] }),
      core.notifications.warn({ message: 'Reload?' }, [{ message: 'Reload' }], { modal: true }),
    ]);
    const all = [...Object.values(signals), modalSignal];
    expect(all).toHaveLength(5);
    expect(all.every((signal) => signal?.aborted === false)).toBe(true);
    coreEnded();
    expect(all.every((signal) => signal?.aborted === true)).toBe(true);
    void requests;
  });

  it('pickers are main\'s; text input and quick picks render in a chat, which core asks', async () => {
    const { main, core } = connect();
    const folder = path.resolve('/picked');
    main.dialogs.answerPickFolder(() => folder);
    main.dialogs.answerPickFile(() => path.join(folder, 'f.md'));
    expect(await core.dialogs.pickFolder({ title: { message: 'Folder' }, buttonLabel: { message: 'Open' } })).toBe(folder);
    expect(await core.dialogs.pickFile({ filters: { Markdown: ['md'] } })).toBe(path.join(folder, 'f.md'));
    expect(main.dialogs.pickFileCalls).toEqual([{ filters: { Markdown: ['md'] } }]);
    await expect(core.dialogs.inputBox({ prompt: 'Key' })).rejects.toThrow('core services were not running');
    const signal = new AbortController().signal;
    const inputBox = vi.fn(async () => 'typed');
    const quickPick = vi.fn(async () => 'b');
    core.setChatPrompts({ inputBox, quickPick });
    expect(await core.dialogs.inputBox({ prompt: 'Key', password: true }, signal)).toBe('typed');
    expect(inputBox).toHaveBeenCalledWith({ prompt: 'Key', password: true }, signal);
    expect(await core.dialogs.quickPick([{ id: 'b', label: 'B' }], { title: 'Pick' })).toBe('b');
    expect(main.dialogs.inputBoxCalls).toEqual([]);
  });

  it('clipboard and shell', async () => {
    const { main, core } = connect();
    await core.clipboard.writeText('copied');
    expect(main.clipboard.writes).toEqual(['copied']);
    expect(await core.shell.openExternal('https://example.com/')).toBe(true);
    expect(await core.shell.openFolder(path.resolve('/projects/a'))).toBe(true);
    await core.shell.revealPath(path.resolve('/projects/a/x.ts'));
    expect(main.shell.openedExternal).toEqual(['https://example.com/']);
    expect(main.shell.openedFolders).toEqual([path.resolve('/projects/a')]);
    expect(main.shell.revealedPaths).toEqual([path.resolve('/projects/a/x.ts')]);
  });

  it('editor', async () => {
    const { main, core } = connect();
    const file = path.join(dirs[0]!, 'read.txt');
    fs.writeFileSync(file, 'disk text');
    await core.editor.openFile(file, { line: 3, preserveFocus: true, panelId: 'p1' });
    await core.editor.openUntitled('content', 'markdown', { panelId: 'p1' });
    await core.editor.showMarkdownPreview(file, { panelId: 'p1', content: '# text' });
    await core.editor.openHostSettings('damocles.x', 'chat');
    await core.editor.openSettingsFile('user', { key: 'damocles.x' });
    await core.editor.showChatReview('p1', 'turn');
    await core.editor.searchHostExtensions('speech').catch(() => undefined);
    expect(main.editor.openedFiles).toEqual([{ path: file, options: { line: 3, preserveFocus: true, panelId: 'p1' } }]);
    expect(main.editor.untitled).toEqual([{ content: 'content', language: 'markdown', options: { panelId: 'p1' } }]);
    expect(main.editor.markdownPreviews).toEqual([{ path: file, options: { panelId: 'p1', content: '# text' } }]);
    expect(main.editor.settingsQueries).toEqual(['damocles.x']);
    expect(main.editor.settingsFiles).toEqual([{ scope: 'user', key: 'damocles.x' }]);
    expect(main.editor.chatReviews).toEqual([{ panelId: 'p1', scope: 'turn' }]);
    expect(core.editor.isHostExtensionActive('ms-vscode.vscode-speech')).toBe(false);
  });

  it('answers whether main\'s editor holds unsaved changes to a file', async () => {
    const { main, core } = connect();
    const file = path.join(dirs[0]!, 'dirty.txt');
    main.editor.dirtyPaths.add(file);
    expect(await core.editor.isDirty(file)).toBe(true);
    expect(await core.editor.isDirty(path.join(dirs[0]!, 'clean.txt'))).toBe(false);
  });

  it('refuses an older core\'s editor.readText as a plain error its read falls back from, and keeps the connection', async () => {
    const { main, core } = connect();
    const request = core.endpoint.request as (name: string, value: unknown) => Promise<unknown>;
    await expect(request('editor.readText', { path: path.join(dirs[0]!, 'a.txt') })).rejects.toThrow('This app no longer reads the editor text for a core');
    await core.editor.openUntitled('after', 'markdown');
    expect(main.editor.untitled).toEqual([{ content: 'after', language: 'markdown' }]);
  });

  it('a diff\'s title follows its file\'s name on main, and closing it reaches main', async () => {
    const { main, core } = connect();
    const view = await core.editor.showDiff({
      title: (name) => ({ message: '{0} (Current ↔ Proposed)', args: [name] }),
      filePath: path.resolve('/projects/a/old.ts'),
      left: { path: path.resolve('/projects/a/old.ts') },
      right: { name: 'old.ts', content: 'proposed' },
      purpose: 'proposal',
      approvalId: 'tool-1',
    });
    const opened = main.editor.diffs[0]!;
    expect(opened.request.title('renamed.ts')).toEqual({ message: '{0} (Current ↔ Proposed)', args: ['renamed.ts'] });
    expect(opened.request.right).toEqual({ name: 'old.ts', content: 'proposed' });
    expect(opened.request.approvalId).toBe('tool-1');
    await view.close();
    expect(opened.closeCalls).toBe(1);
  });

  it('forgets a diff whose tab the user closed, so a checkpoint diff core never closes holds nothing in main', async () => {
    const { main, core } = connect();
    const view = await core.editor.showDiff({
      title: (name) => ({ message: '{0} (At checkpoint ↔ Current)', args: [name] }),
      filePath: path.resolve('/projects/a/a.ts'),
      left: { name: 'a.ts', content: 'before' },
      right: { path: path.resolve('/projects/a/a.ts') },
      purpose: 'checkpoint',
    });
    const opened = main.editor.diffs[0]!;
    opened.closedByUser();
    await new Promise((resolve) => setImmediate(resolve));
    // Main no longer holds the view, so a close core sends after the tab went reaches nothing.
    await view.close();
    expect(opened.closeCalls).toBe(0);
  });

  it('refuses a create for a panel id it already relays: no second view, and core is told that id is gone', async () => {
    const { main, core, coreTransport } = connect();
    const chat = core.window.createPanel(CHAT);
    let disposed = false;
    chat.onDispose(() => {
      disposed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const first = main.window.panels[0] as FakeRelayView;
    coreTransport.post({ kind: 'panel', panelId: first.panelId, op: 'create', payload: CHAT });
    await new Promise((resolve) => setImmediate(resolve));
    expect(main.window.panels).toHaveLength(1);
    expect(disposed).toBe(true);
  });

  it('lifecycle and proxy resolution', async () => {
    const { main, core } = connect();
    await core.lifecycle.reload();
    expect(main.lifecycle.reloads).toBe(1);
    expect(await core.resolveProxy('https://api.example.com/')).toBe('PROXY proxy.example:8080 for https://api.example.com/');
  });

  it('window events', () => {
    const { main, core } = connect();
    expect(core.window.chatBrowserPane).toBe(true);
    core.window.openAppSettings('voice', undefined);
    core.window.toggleTerminal();
    expect(main.window.appSettingsOpened).toEqual(['voice']);
    expect(main.window.terminalToggles()).toBe(1);
  });
});

describe('panels', () => {
  it('a panel core creates is a proxy main makes a view for, named by one id on both sides', () => {
    const { main, core, relayed } = connect();
    const panel = core.window.createPanel(CHAT);
    const view = main.window.panels[0] as FakeRelayView;
    expect(view.options).toEqual(CHAT);
    expect(core.panels.idOf(panel)).toBe(view.panelId);
    expect(core.panels.get(view.panelId)).toBe(panel);
    expect(panel.workerSrc).toBe('app://damocles/webview/assets/');
    expect(panel.cspSource).toBe('app://damocles');
    // main builds the page with its own theme; core names only the page
    expect(panel.themeCssSource()).toBe('');
    expect(() => panel.setHtml('<html></html>')).toThrow('showPage');
    panel.showPage!({ kind: 'chat' });
    void panel.postMessage({ type: 'ping', nothing: undefined });
    panel.setTitle('Renamed');
    panel.setIcon(path.resolve('/icon.png'));
    panel.setFolderLabel('a');
    panel.reveal(2);
    expect(view.pages).toEqual([{ kind: 'chat' }]);
    expect(view.html).toBe('');
    expect(relayed).toEqual([{ viewId: view.panelId, type: 'ping', json: '{"type":"ping"}' }]);
    expect(view.posted).toEqual([{ type: 'ping' }]);
    expect(view.title).toBe('Renamed');
    expect(view.icon).toBe(path.resolve('/icon.png'));
    expect(view.folderLabel).toBe('a');
    expect(view.reveals).toEqual([2]);

    const received = vi.fn();
    panel.onMessage(received);
    view.fireMessage({ type: 'ready' });
    expect(received).toHaveBeenCalledWith({ type: 'ready' }, undefined);

    const viewState = vi.fn();
    panel.onDidChangeViewState(viewState);
    expect(panel.visible).toBe(true);
    view.setVisible(false);
    expect(viewState).toHaveBeenCalledTimes(1);
    expect(panel.visible).toBe(false);
  });

  it('a chat view main created is attached by its id once main relays it, view state included', () => {
    const { main, core, host } = connect();
    const view = relayView(main.window.createPanel(CHAT) as FakePanelHost, 'main-view', []);
    let panel!: ReturnType<typeof core.panels.attach>;
    void host.adopt(view, async () => {
      panel = core.panels.attach('main-view');
      panel.showPage!({ kind: 'error' });
    });
    expect(view.pages).toEqual([{ kind: 'error' }]);
    expect(core.panels.idOf(panel)).toBe('main-view');
    expect(panel.visible).toBe(true);
    const received = vi.fn();
    panel.onMessage(received);
    view.fireMessage({ type: 'ready' });
    expect(received).toHaveBeenCalledWith({ type: 'ready' }, undefined);
    expect(core.panels.attach('main-view')).toBe(panel);
    view.close();
    expect(core.panels.get('main-view')).toBeUndefined();
  });

  it('closing on either side disposes both', () => {
    const { main, core } = connect();
    const fromCore = core.window.createPanel(CHAT);
    const coreDisposed = vi.fn();
    fromCore.onDispose(coreDisposed);
    fromCore.close();
    expect(main.window.panels[0]!.disposed).toBe(true);
    expect(coreDisposed).toHaveBeenCalledTimes(1);

    const fromMain = core.window.createPanel(CHAT);
    const mainDisposed = vi.fn();
    fromMain.onDispose(mainDisposed);
    main.window.panels[1]!.close();
    expect(mainDisposed).toHaveBeenCalledTimes(1);
    expect(fromMain.visible).toBe(false);
    expect(core.panels.get(core.panels.idOf(fromMain)!)).toBeUndefined();
  });

  it('a browser page names its chat, core-created or main-created, as owner', () => {
    const { main, core, host } = connect();
    const chat = core.window.createPanel(CHAT);
    core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat });
    expect(main.window.panels[1]!.options.owner).toBe(main.window.panels[0]);

    const mainChat = relayView(main.window.createPanel(CHAT) as FakePanelHost, 'main-chat', []);
    let attached!: ReturnType<typeof core.panels.attach>;
    void host.adopt(mainChat, async () => {
      attached = core.panels.attach('main-chat');
    });
    core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: attached });
    expect(main.window.panels[3]!.options.owner).toBe(mainChat);
  });

  it('PanelCreate carries a page\'s opener by view id', () => {
    const { main, core } = connect();
    const chat = core.window.createPanel(CHAT);
    const opener = core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat });
    core.window.createPanel({ kind: 'browser', title: 'popup', localResourceRoots: [], owner: chat, opener });
    core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat });
    expect(main.window.panels.slice(1).map((panel) => panel.options.opener)).toEqual([undefined, main.window.panels[1], undefined]);
  });

  it('an opener that closed meanwhile, or that is no panel of this core, is dropped and its popup still opens', () => {
    const { main, core, coreTransport } = connect();
    const posted = vi.spyOn(coreTransport, 'post');
    const chat = core.window.createPanel(CHAT);
    const closed = core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat });
    closed.close();
    core.window.createPanel({ kind: 'browser', title: 'popup', localResourceRoots: [], owner: chat, opener: closed });
    const foreign = createFakePlatform().window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [] });
    core.window.createPanel({ kind: 'browser', title: 'popup', localResourceRoots: [], owner: chat, opener: foreign });

    const creates = posted.mock.calls.map(([message]) => message as { op?: string; payload?: { title?: string } }).filter((message) => message.op === 'create' && message.payload?.title === 'popup');
    expect(creates.map((message) => 'opener' in message.payload!)).toEqual([true, false]);
    const popups = main.window.panels.filter((panel) => panel.options.title === 'popup');
    expect(popups).toHaveLength(2);
    for (const panel of popups) expect(panel.options).not.toHaveProperty('opener');
  });

  it('a restored browser page carries the saved id its restore named, and any other page none', () => {
    const { main, core } = connect();
    const chat = core.window.createPanel(CHAT);
    core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat, restoreId: '0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a' });
    core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat });
    expect(main.window.panels.slice(1).map((panel) => panel.options.restoreId)).toEqual(['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', undefined]);
  });

  it('a view main cannot create disposes the panel core holds, as main answers on a later turn across processes', () => {
    const { main, core } = connect();
    vi.spyOn(main.window, 'createPanel').mockImplementation(() => {
      throw new Error('The chats are closing');
    });
    const panel = core.window.createPanel(CHAT);
    expect(core.panels.idOf(panel)).toBeDefined();
    expect(core.panels.get(core.panels.idOf(panel)!)).toBeUndefined();
    expect(panel.visible).toBe(false);
  });

  it('a browser page\'s frame crosses as binary, never as JSON text', () => {
    const { main, core, relayed } = connect();
    const chat = core.window.createPanel(CHAT);
    const page = core.window.createPanel({ kind: 'browser', title: 'page', localResourceRoots: [], owner: chat });
    void page.postMessage({ type: 'frame', frameId: 1, width: 2, height: 1, bytes: new Uint8Array([1, 2, 3]).buffer });
    const posted = main.window.panels[1]!.posted[0] as { bytes: ArrayBuffer };
    expect([...new Uint8Array(posted.bytes)]).toEqual([1, 2, 3]);
    expect(relayed).toEqual([]);
  });

  it('a panel in its own column is a new chat, named by the id core issued', async () => {
    const { main, core } = connect();
    const panel = await core.window.createPanelInOwnColumn({ kind: 'chat', title: 'Damocles', localResourceRoots: [] });
    expect(core.panels.idOf(panel)).toBe((main.window.panels[0] as FakeRelayView).panelId);
  });
});

describe('a value that cannot cross the process boundary', () => {
  const notCloneable = (): string => 'a function';

  it('fails an RPC', async () => {
    const { core } = connect();
    await expect(core.secrets.store('k', notCloneable as unknown as string)).rejects.toThrow(/was not sent/);
    await expect(core.state.global.update('k', { callback: notCloneable })).rejects.toThrow(/was not sent/);
  });

  // a detached ArrayBuffer passes the contract's data parser but not the structured clone the channel makes
  it('fails an RPC the contract accepts when the channel cannot send it, and the channel stays up', async () => {
    const { core, state } = connect();
    const detached = new ArrayBuffer(8);
    structuredClone(detached, { transfer: [detached] });
    await expect(core.state.global.update('k', { bytes: detached })).rejects.toThrow(/detached and could not be cloned/);
    await core.state.global.update('k', 'sent');
    expect(state.global.get('k')).toBe('sent');
  });

  it('leaves core\'s state as main holds it when the write fails', async () => {
    const { core, state } = connect({ globalState: { kept: 'saved' } });
    const changed = vi.fn();
    core.state.onDidChange('global', 'kept', changed);
    await expect(core.state.global.update('kept', { callback: notCloneable })).rejects.toThrow(/was not sent/);
    expect(core.state.global.get('kept')).toBe('saved');
    expect(state.global.get('kept')).toBe('saved');
    expect(changed).toHaveBeenCalledTimes(2);
    await expect(core.state.global.update('fresh', notCloneable)).rejects.toThrow(/was not sent/);
    expect(core.state.global.get('fresh')).toBeUndefined();
  });

  it('takes the value main published meanwhile when core\'s write fails', async () => {
    const { core, state } = connect();
    let failWrite!: (err: Error) => void;
    const request = vi.spyOn(core.endpoint, 'request').mockImplementationOnce(() => new Promise((_resolve, reject) => (failWrite = reject)));
    const coreWrite = core.state.global.update('raced', 'core');
    await state.global.update('raced', 'main');
    expect(core.state.global.get('raced')).toBe('core');
    failWrite(new Error('disk full'));
    await expect(coreWrite).rejects.toThrow('disk full');
    expect(core.state.global.get('raced')).toBe('main');
    request.mockRestore();
  });

  it('leaves a panel message to JSON, as a webview\'s postMessage does', () => {
    const { main, core } = connect();
    const panel = core.window.createPanel(CHAT);
    void panel.postMessage({ type: 'x', run: notCloneable });
    expect(main.window.panels[0]!.posted).toEqual([{ type: 'x' }]);
  });
});

describe('a remote authority\'s trust, as its core reads it', () => {
  const AUTHORITY = 'ssh+h1';
  const OS = process.platform as ShellPlatform;
  const a = path.resolve('/srv/a');
  const b = path.resolve('/srv/b');
  const c = path.resolve('/srv/c');
  const record = (fsPath: string): RemoteProjectRecord => ({ path: fsPath, folderKey: folderKey(fsPath), os: OS });
  const keyOf = (fsPath: string): string => `${AUTHORITY}|${folderKey(fsPath)}`;
  const move = (from: string, to: string, id: string): RemoteRelocation => ({ id, fromFolderKey: folderKey(from), fromKey: keyOf(from), to: record(to), toKey: keyOf(to) });

  // the host store's projects of the authority, and the new folder of each move its core's relocations mirror names
  async function remote(listed: readonly string[], trusted: readonly string[]) {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'core-remote-trust-'));
    dirs.push(userData);
    const store = await HostStore.open(userData, () => undefined);
    for (const folder of listed) await store.addProject(AUTHORITY, record(folder), keyOf(folder), () => []);
    for (const folder of trusted) await store.grantTrust(AUTHORITY, folderKey(folder));
    let movedTo: string[] = [];
    const foldersChanged = new Set<() => void>();
    const trust = remoteHostTrust({
      authorityKey: AUTHORITY,
      store,
      folders: () => [
        ...store.projects().filter((entry) => entry.authorityKey === AUTHORITY).map(({ project }) => ({ folderKey: project.folderKey, fsPath: project.path })),
        ...movedTo.map((fsPath) => ({ folderKey: folderKey(fsPath), fsPath })),
      ],
      onDidChangeFolders: (listener): Disposable => {
        foldersChanged.add(listener);
        return { dispose: () => { foldersChanged.delete(listener); } };
      },
      requestTrust: async () => false,
    });
    const { core } = connect({ trust });
    const relocations = (folders: string[]): void => {
      movedTo = folders;
      for (const listener of [...foldersChanged]) listener();
    };
    return { store, core, relocations };
  }

  it('a merge of trusted A into a listed, trusted B leaves A untrusted in core, though nothing was granted', async () => {
    const { store, core } = await remote([a, b], [a, b]);
    expect(core.trust.isTrusted(a)).toBe(true);
    await store.replaceProject(AUTHORITY, move(a, b, 'r1'));
    expect(core.trust.isTrusted(a)).toBe(false);
    expect(core.trust.isTrusted(b)).toBe(true);
  });

  it('a Locate whose new folder the user declined to trust leaves both folders untrusted in core', async () => {
    const { store, core } = await remote([a], [a]);
    await store.replaceProject(AUTHORITY, move(a, c, 'r1'));
    expect(core.trust.isTrusted(a)).toBe(false);
    expect(core.trust.isTrusted(c)).toBe(false);
  });

  it('a Remove Project takes the folder\'s trust out of core', async () => {
    const { store, core } = await remote([a], [a]);
    await store.removeProject(AUTHORITY, folderKey(a), keyOf(a));
    expect(core.trust.isTrusted(a)).toBe(false);
  });

  it('the new folder of a move core runs reads trusted there while the host store trusts it, granted once, and never otherwise', async () => {
    const { store, core, relocations } = await remote([a], [a]);
    const changed = vi.fn();
    core.trust.onDidChangeTrust(changed);
    relocations([c]);
    expect(core.trust.isTrusted(c)).toBe(false);
    await store.grantTrust(AUTHORITY, folderKey(c));
    expect(core.trust.isTrusted(c)).toBe(true);
    expect(changed).toHaveBeenCalledWith({ granted: [c], revoked: [] });
    // the host part lists c and revokes a in one write; c stays trusted with no second grant, and core hears a revoked
    changed.mockClear();
    await store.replaceProject(AUTHORITY, move(a, c, 'r1'));
    expect(core.trust.isTrusted(c)).toBe(true);
    expect(core.trust.isTrusted(a)).toBe(false);
    expect(changed.mock.calls).toEqual([[{ granted: [], revoked: [a] }]]);
  });

  it('a stopped move\'s new folder, unlisted, leaves core\'s trust with the move', async () => {
    const { store, core, relocations } = await remote([a], [a]);
    await store.grantTrust(AUTHORITY, folderKey(c));
    relocations([c]);
    expect(core.trust.isTrusted(c)).toBe(true);
    relocations([]);
    expect(core.trust.isTrusted(c)).toBe(false);
  });
});
