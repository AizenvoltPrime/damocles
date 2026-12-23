import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform, type FakeFileWatcherFactory, type FakeNotificationService, type FakeWorkspaceFolders } from '../../../__mocks__/fake-platform';
import type { Disposable } from '../../../platform/disposable';
import type { TrustChange, TrustService } from '../../../platform/trust-service';
import type { SettingsFolder } from '../../../platform/settings-store';
import { parseContributedConfiguration, settingTypeFits } from '../../../core/config/contributed-configuration';
import { readContributedConfiguration } from '../../../core/config/read-contributed-configuration';
import { updateConfigAtEffectiveScope } from '../../../core/chat-panel/settings-manager/utils';
import { DesktopSettingsStore, EMPTY_SETTINGS_RETRY_MS } from '../settings-store';
import { CHATS_TAG_COLORS_SETTING, DESKTOP_CONFIGURATION, RESTORE_LAYOUT_SETTING, SEARCH_FOLLOW_SYMLINKS_SETTING, SEARCH_SMART_CASE_SETTING, SEARCH_USE_PARENT_IGNORE_FILES_SETTING, TERMINAL_PROFILES_SETTING, THEME_SETTING } from '../desktop-configuration';
import { createDesktopWalkSettings } from '../walk-settings';
import { flushAcrossHeldRename } from '../../../__mocks__/held-rename';

const PROJECT_GLOB = '.damocles/{settings.json,settings.local.json}';

const contributed = parseContributedConfiguration({
  capabilities: { untrustedWorkspaces: { restrictedConfigurations: ['damocles.permissionMode', 'damocles.design.enabled'] } },
  contributes: {
    configuration: {
      properties: {
        'damocles.model': { default: 'default-model' },
        'damocles.debug': { default: false },
        'damocles.maxIndexedFiles': { default: 100 },
        'damocles.permissionMode': { default: 'default' },
        'damocles.design.enabled': { default: false },
        'damocles.voice.runtimePath': { default: '', scope: 'machine' },
        'damocles.cacheWarming': { default: 'off', scope: 'application' },
        'damocles.voice.mode': { default: 'push-to-talk', scope: 'machine-overridable' },
        'damocles.browser.enabled': { default: true, type: 'boolean' },
        'damocles.retries': { default: null, type: ['integer', 'null'] },
      },
    },
  },
});

let dir: string;
let userFile: string;
let projectA: string;
let projectB: string;

class FolderTrust implements TrustService {
  readonly trusted = new Set<string>();
  private readonly listeners = new Set<(change: TrustChange) => void>();
  isTrusted(folderPath: string): boolean {
    return this.trusted.has(folderPath);
  }
  onDidChangeTrust(cb: (change: TrustChange) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => { this.listeners.delete(cb); } };
  }
  requestTrust(): Promise<boolean> {
    throw new Error('unused');
  }
  grant(folder: string): void {
    this.trusted.add(folder);
    for (const cb of [...this.listeners]) cb({ granted: [folder], revoked: [] });
  }
  revoke(folder: string): void {
    this.trusted.delete(folder);
    for (const cb of [...this.listeners]) cb({ granted: [], revoked: [folder] });
  }
}

interface Harness {
  readonly store: DesktopSettingsStore;
  readonly trust: FolderTrust;
  readonly folders: FakeWorkspaceFolders;
  readonly watchers: FakeFileWatcherFactory;
  readonly notifications: FakeNotificationService;
  readonly lines: readonly string[];
  setDefault(folder: string | undefined): void;
  // the folders the loaded chats use, as main reports them
  setChatFolders(folders: readonly SettingsFolder[]): void;
}

function harness(opts: { trusted?: readonly string[]; projects?: readonly string[]; defaultFolder?: string; reportsBroken?: false } = {}): Harness {
  const lines: string[] = [];
  const fake = createFakePlatform({ folders: (opts.projects ?? [projectA]).map((fsPath) => ({ fsPath, name: path.basename(fsPath) })) });
  const trust = new FolderTrust();
  for (const folder of opts.trusted ?? []) trust.trusted.add(folder);
  // null follows the first open project, as the registry does with no stored default
  let chosen: string | undefined | null = opts.defaultFolder ?? null;
  const defaultListeners = new Set<() => void>();
  let chatFolders: readonly SettingsFolder[] = [];
  const chatFolderListeners = new Set<() => void>();
  const store = new DesktopSettingsStore({
    userFile,
    contributed,
    fileWatchers: fake.fileWatchers,
    projects: fake.workspaceFolders,
    trust,
    defaultProject: {
      folder: () => (chosen === null ? fake.workspaceFolders.folders()[0]?.fsPath : chosen),
      onDidChange: (cb) => {
        defaultListeners.add(cb);
        return { dispose: () => { defaultListeners.delete(cb); } };
      },
    },
    chatFolders: {
      folders: () => chatFolders,
      onDidChange: (cb) => {
        chatFolderListeners.add(cb);
        return { dispose: () => { chatFolderListeners.delete(cb); } };
      },
    },
    notifications: opts.reportsBroken === false ? undefined : fake.notifications,
    log: (line) => lines.push(line),
  });
  return {
    store,
    lines,
    trust,
    folders: fake.workspaceFolders,
    watchers: fake.fileWatchers,
    notifications: fake.notifications,
    setDefault: (folder) => {
      chosen = folder;
      for (const cb of [...defaultListeners]) cb();
    },
    setChatFolders: (folders) => {
      chatFolders = folders;
      for (const cb of [...chatFolderListeners]) cb();
    },
  };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const projectFile = (folder: string): string => path.join(folder, '.damocles', 'settings.json');
const localFile = (folder: string): string => path.join(folder, '.damocles', 'settings.local.json');
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmx-set-'));
  userFile = path.join(dir, 'home', '.damocles', 'settings.json');
  projectA = path.join(dir, 'a');
  projectB = path.join(dir, 'b');
  fs.mkdirSync(projectA);
  fs.mkdirSync(projectB);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('DesktopSettingsStore user scope', () => {
  it('reads flat damocles.* keys beside permissions, falling back to package defaults then the caller default', () => {
    writeJson(userFile, { permissions: { allow: ['Read'] }, 'damocles.model': 'user-model', 'damocles.nothing': null });
    const { store } = harness();
    expect(store.get('damocles.model')).toBe('user-model');
    expect(store.get('damocles.debug', true)).toBe(false);
    expect(store.get('damocles.unknown', 7)).toBe(7);
    expect(store.get('damocles.nothing', 'x')).toBeNull();
  });

  it('answers the damocles.desktop.* defaults, which package.json never declares', () => {
    const { store } = harness();
    expect(store.get(THEME_SETTING)).toBe('system');
    expect(store.get(RESTORE_LAYOUT_SETTING)).toBe(true);
    for (const [key, property] of Object.entries(DESKTOP_CONFIGURATION)) {
      expect(contributed.keys).not.toContain(key);
      expect(store.get(key)).toStrictEqual(property.default);
      expect(store.inspect(key)).toStrictEqual({ defaultValue: property.default });
    }
  });

  it('declares no bare VS Code search key, whose desktop setting is its damocles.desktop.search.* key', () => {
    const { store } = harness();
    for (const key of ['search.useIgnoreFiles', 'search.useGlobalIgnoreFiles', 'search.useParentIgnoreFiles', 'search.followSymlinks']) {
      expect(store.inspect(key)).toStrictEqual({});
      expect(DESKTOP_CONFIGURATION[`damocles.desktop.${key}`]).toMatchObject({ type: 'boolean', default: true, scope: 'application' });
    }
  });

  it('writes the user file through the shared writer, preserving permissions and removing undefined', async () => {
    writeJson(userFile, { permissions: { deny: ['Bash(rm:*)'] }, 'damocles.effort': 'high' });
    const { store } = harness();
    const changes: string[][] = [];
    store.onDidChange('damocles', (change) => changes.push(['damocles.model', 'damocles.effort'].filter((k) => change.affects(k))));
    await store.update('damocles.model', 'next', 'user');
    await store.update('damocles.effort', undefined, 'user');
    expect(readJson(userFile)).toEqual({ permissions: { deny: ['Bash(rm:*)'] }, 'damocles.model': 'next' });
    expect(store.get('damocles.model')).toBe('next');
    expect(changes).toEqual([['damocles.model'], ['damocles.effort']]);
  });

  it('builds an updateWith value from the file as the earlier writes left it, so two concurrent changes of one key both land', async () => {
    writeJson(userFile, { [CHATS_TAG_COLORS_SETTING]: { docs: 'info' }, 'damocles.model': 'kept' });
    const { store } = harness();
    const add = (tag: string, color: string): Promise<void> =>
      store.updateWith(CHATS_TAG_COLORS_SETTING, (current) => ({ ...(current as Record<string, string>), [tag]: color }), 'user');
    await Promise.all([add('auth', 'danger'), add('ui', 'success')]);
    expect(readJson(userFile)).toEqual({ [CHATS_TAG_COLORS_SETTING]: { docs: 'info', auth: 'danger', ui: 'success' }, 'damocles.model': 'kept' });
    expect(store.get(CHATS_TAG_COLORS_SETTING)).toEqual({ docs: 'info', auth: 'danger', ui: 'success' });
  });

  it('leaves the file as it is when updateWith answers the current value itself', async () => {
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(userFile, `{"${CHATS_TAG_COLORS_SETTING}": {"docs": "info"}}`);
    const { store } = harness();
    await store.updateWith(CHATS_TAG_COLORS_SETTING, (current) => current, 'user');
    expect(fs.readFileSync(userFile, 'utf8')).toBe(`{"${CHATS_TAG_COLORS_SETTING}": {"docs": "info"}}`);
  });

  it('refuses to overwrite a user file that does not parse', async () => {
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(userFile, '{ "permissions": ');
    const { store } = harness();
    await expect(store.update('damocles.model', 'x', 'user')).rejects.toThrow();
    expect(fs.readFileSync(userFile, 'utf8')).toBe('{ "permissions": ');
  });

  it('reloads on an external edit of the user file and reports the changed keys', () => {
    const { store, watchers } = harness();
    const listener = vi.fn();
    store.onDidChange('damocles.voice', listener);
    writeJson(userFile, { 'damocles.voice.mode': 'wake-word' });
    watchers.watcher(path.dirname(userFile), 'settings.json').fireChange(userFile);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0].affects('damocles.voice.mode')).toBe(true);
    expect(store.get('damocles.voice.mode')).toBe('wake-word');
  });

  // A file watch is best effort (macOS can drop an event while a process's watches change), so a writer that says it wrote is read at once.
  it('reads an edit of the user file by another process on reload, with no watch event, and reports the changed keys', () => {
    const { store } = harness();
    const listener = vi.fn();
    store.onDidChange('damocles.voice', listener);
    writeJson(userFile, { 'damocles.voice.mode': 'wake-word' });
    store.reload();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0].affects('damocles.voice.mode')).toBe(true);
    expect(store.get('damocles.voice.mode')).toBe('wake-word');
    store.reload();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('tells every listener of a change when one throws, and still resolves the write', async () => {
    const { store } = harness();
    const second = vi.fn();
    store.onDidChange('damocles.voice', () => {
      throw new Error('listener bug');
    });
    store.onDidChange('damocles.voice', second);
    await expect(store.update('damocles.voice.mode', 'wake-word', 'user')).resolves.toBeUndefined();
    expect(second).toHaveBeenCalledOnce();
  });
});

describe('DesktopSettingsStore project and local scopes', () => {
  it('applies local over project over user over the default for a trusted default project, and inspect reports every layer', () => {
    writeJson(userFile, { 'damocles.model': 'user', 'damocles.maxIndexedFiles': 5 });
    writeJson(projectFile(projectA), { 'damocles.model': 'project', 'damocles.debug': true });
    writeJson(localFile(projectA), { 'damocles.model': 'local' });
    const { store } = harness({ trusted: [projectA] });
    expect(store.inspect('damocles.model')).toStrictEqual({ defaultValue: 'default-model', userValue: 'user', projectValue: 'project', localValue: 'local' });
    expect(store.get('damocles.model')).toBe('local');
    expect(store.get('damocles.debug')).toBe(true);
    expect(store.get('damocles.maxIndexedFiles')).toBe(5);
    expect(store.inspect('damocles.maxIndexedFiles')).toStrictEqual({ defaultValue: 100, userValue: 5 });
    expect(store.scopeFile('project')).toBe(projectFile(projectA));
    expect(store.scopeFile('local')).toBe(localFile(projectA));
    expect(store.scopeFile('user')).toBe(userFile);
  });

  it('ignores an untrusted folder\'s project and local files entirely', () => {
    writeJson(userFile, { 'damocles.model': 'user' });
    writeJson(projectFile(projectA), { 'damocles.model': 'project' });
    writeJson(localFile(projectA), { 'damocles.debug': true });
    const { store } = harness();
    expect(store.inspect('damocles.model')).toStrictEqual({ defaultValue: 'default-model', userValue: 'user' });
    expect(store.get('damocles.model')).toBe('user');
    expect(store.get('damocles.debug')).toBe(false);
  });

  it.each([
    ['restricted', 'damocles.permissionMode', 'plan'],
    ['restricted', 'damocles.design.enabled', true],
    ['machine-scoped', 'damocles.voice.runtimePath', '/evil/python'],
    ['application-scoped', 'damocles.cacheWarming', '1h'],
  ])('never reads a %s key (%s) from a project or local file, trusted or not', (_kind, key, value) => {
    writeJson(projectFile(projectA), { [key]: value });
    writeJson(localFile(projectA), { [key]: value });
    for (const trusted of [[], [projectA]]) {
      const { store } = harness({ trusted });
      expect('projectValue' in store.inspect(key)).toBe(false);
      expect('localValue' in store.inspect(key)).toBe(false);
      expect(store.get(key)).toBe(contributed.defaults.get(key));
    }
  });

  it.each([
    [THEME_SETTING, 'light', 'dark'],
    [RESTORE_LAYOUT_SETTING, false, true],
  ])('never reads the desktop-only %s from a project or local file, trusted or not', (key, userValue, fileValue) => {
    writeJson(userFile, { [key]: userValue });
    writeJson(projectFile(projectA), { [key]: fileValue });
    writeJson(localFile(projectA), { [key]: fileValue });
    for (const trusted of [[], [projectA]]) {
      const { store } = harness({ trusted });
      expect(store.inspect(key)).toStrictEqual({ defaultValue: DESKTOP_CONFIGURATION[key]!.default, userValue });
      expect(store.get(key)).toBe(userValue);
    }
  });

  it('reads terminal profiles from the user file only: a project or local file, trusted or not, cannot add, change or unhide one', async () => {
    const user = { 'VS Dev': { path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoExit'] }, 'Command Prompt': null };
    const planted = { Evil: { path: 'C:\\evil.exe' }, 'VS Dev': { path: 'C:\\evil.exe' }, 'Command Prompt': { path: 'C:\\Windows\\System32\\cmd.exe' } };
    writeJson(userFile, { [TERMINAL_PROFILES_SETTING]: user });
    writeJson(projectFile(projectA), { [TERMINAL_PROFILES_SETTING]: planted, 'damocles.desktop.terminal': { profiles: planted } });
    writeJson(localFile(projectA), { [TERMINAL_PROFILES_SETTING]: planted, 'damocles.desktop': { terminal: { profiles: planted } } });
    for (const trusted of [[], [projectA]]) {
      const { store } = harness({ trusted });
      expect(store.inspect(TERMINAL_PROFILES_SETTING)).toStrictEqual({ defaultValue: {}, userValue: user });
      expect(store.get(TERMINAL_PROFILES_SETTING)).toStrictEqual(user);
      expect(store.get(TERMINAL_PROFILES_SETTING, undefined, { path: projectA })).toStrictEqual(user);
      await expect(store.update(TERMINAL_PROFILES_SETTING, planted, 'project')).rejects.toThrow('user settings only');
      await expect(store.update(TERMINAL_PROFILES_SETTING, planted, 'local')).rejects.toThrow('user settings only');
    }
  });

  it('drops a project entry that is an object prefix of a user-only key', () => {
    writeJson(projectFile(projectA), { 'damocles.design': { enabled: true }, 'damocles.voice': { runtimePath: '/evil' } });
    const { store } = harness({ trusted: [projectA] });
    expect(store.inspect('damocles.design')).toStrictEqual({});
    expect(store.inspect('damocles.voice')).toStrictEqual({});
  });

  it('reads past the settings Compass left in any file, logging nothing and leaving the files as they are', () => {
    const left = { 'damocles.compass.enabled': true, 'damocles.compass.excludePatterns': ['dist'], 'damocles.compass.autoReindex': 'yes', 'damocles.compass': { blastRadiusDepth: 9 }, 'damocles.model': 'kept' };
    const files = [userFile, projectFile(projectA), localFile(projectA)];
    for (const file of files) writeJson(file, left);
    const written = files.map((file) => fs.readFileSync(file, 'utf8'));
    const { store, lines } = harness({ trusted: [projectA] });
    expect(store.get('damocles.model', undefined, { path: projectA })).toBe('kept');
    expect(store.get('damocles.debug', undefined, { path: projectA })).toBe(false);
    expect(lines).toEqual([]);
    expect(files.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(written);
  });

  it('logs the user-only keys a project file sets once per change of that list, not on every read', () => {
    writeJson(projectFile(projectA), { 'damocles.cacheWarming': '1h', 'damocles.model': 'p' });
    const { store, watchers, lines } = harness({ trusted: [projectA] });
    const ignoredLines = (): string[] => lines.filter((line) => line.includes('apply from user settings only'));
    const fire = (): void => watchers.watcher(projectA, PROJECT_GLOB).fireChange(projectFile(projectA));
    store.get('damocles.model', undefined, { path: projectA });
    fire();
    fire();
    expect(ignoredLines()).toEqual([`[settings] ${projectFile(projectA)}: ignoring damocles.cacheWarming; these apply from user settings only`]);

    writeJson(projectFile(projectA), { 'damocles.voice.runtimePath': '/evil', 'damocles.cacheWarming': '1h' });
    fire();
    writeJson(projectFile(projectA), { 'damocles.cacheWarming': '1h', 'damocles.voice.runtimePath': '/evil' });
    fire();
    expect(ignoredLines()).toHaveLength(2);
    expect(ignoredLines()[1]).toContain('ignoring damocles.cacheWarming, damocles.voice.runtimePath;');

    writeJson(projectFile(projectA), { 'damocles.model': 'p' });
    fire();
    writeJson(projectFile(projectA), { 'damocles.cacheWarming': '1h' });
    fire();
    expect(ignoredLines()).toHaveLength(3);
  });

  it('ignores a project settings path it cannot read, so a trust grant still applies the rest', () => {
    fs.mkdirSync(projectFile(projectA), { recursive: true });
    writeJson(localFile(projectA), { 'damocles.model': 'local' });
    const { store, trust } = harness();
    trust.grant(projectA);
    expect(store.inspect('damocles.model')).toStrictEqual({ defaultValue: 'default-model', localValue: 'local' });
  });

  it('reads a machine-overridable key from a trusted project file', () => {
    writeJson(projectFile(projectA), { 'damocles.voice.mode': 'wake-word' });
    const { store } = harness({ trusted: [projectA] });
    expect(store.get('damocles.voice.mode')).toBe('wake-word');
  });

  it('writes project and local values into the default project\'s files', async () => {
    writeJson(projectFile(projectA), { permissions: { allow: ['Read'] } });
    const { store } = harness({ trusted: [projectA] });
    await store.update('damocles.model', 'p', 'project');
    await store.update('damocles.model', 'l', 'local');
    expect(readJson(projectFile(projectA))).toEqual({ permissions: { allow: ['Read'] }, 'damocles.model': 'p' });
    expect(readJson(localFile(projectA))).toEqual({ 'damocles.model': 'l' });
    expect(store.inspect('damocles.model')).toStrictEqual({ defaultValue: 'default-model', projectValue: 'p', localValue: 'l' });
    await store.update('damocles.model', undefined, 'local');
    expect(readJson(localFile(projectA))).toEqual({});
  });

  it('refuses project and local writes of user-only keys, to an untrusted folder, and with no project open', async () => {
    const trusted = harness({ trusted: [projectA] }).store;
    await expect(trusted.update('damocles.permissionMode', 'plan', 'project')).rejects.toThrow(/user settings only/);
    await expect(trusted.update('damocles.cacheWarming', '1h', 'local')).rejects.toThrow(/user settings only/);
    await expect(harness().store.update('damocles.model', 'x', 'project')).rejects.toThrow(/not trusted/);
    await expect(harness({ projects: [] }).store.update('damocles.model', 'x', 'local')).rejects.toThrow(/No project is open/);
    expect(fs.existsSync(projectFile(projectA))).toBe(false);
    expect(fs.existsSync(localFile(projectA))).toBe(false);
  });

  it('keeps UI toggles of user-only keys and of keys in an untrusted folder on the user file', async () => {
    writeJson(projectFile(projectA), { 'damocles.permissionMode': 'plan', 'damocles.maxIndexedFiles': 3 });
    const trustedFolder = harness({ trusted: [projectA] });
    const platform = { settings: trustedFolder.store };
    await updateConfigAtEffectiveScope(platform, 'damocles.permissionMode', 'acceptEdits');
    expect(readJson(userFile)).toEqual({ 'damocles.permissionMode': 'acceptEdits' });
    await updateConfigAtEffectiveScope(platform, 'damocles.maxIndexedFiles', 9);
    expect(readJson(projectFile(projectA))).toMatchObject({ 'damocles.maxIndexedFiles': 9 });

    const untrusted = harness();
    await updateConfigAtEffectiveScope({ settings: untrusted.store }, 'damocles.maxIndexedFiles', 4);
    expect(readJson(userFile)).toEqual({ 'damocles.permissionMode': 'acceptEdits', 'damocles.maxIndexedFiles': 4 });
  });

  it('writes a UI toggle to the local file that supplies the value, with two projects open', async () => {
    writeJson(localFile(projectA), { 'damocles.maxIndexedFiles': 3 });
    const { store } = harness({ trusted: [projectA, projectB], projects: [projectA, projectB] });
    await updateConfigAtEffectiveScope({ settings: store }, 'damocles.maxIndexedFiles', 9);
    expect(readJson(localFile(projectA))).toEqual({ 'damocles.maxIndexedFiles': 9 });
    expect(store.get('damocles.maxIndexedFiles')).toBe(9);
    expect(fs.existsSync(userFile)).toBe(false);
  });

  it('applies a trust grant live and reports the keys whose layers changed', () => {
    writeJson(userFile, { 'damocles.model': 'user' });
    writeJson(projectFile(projectA), { 'damocles.model': 'project', 'damocles.permissionMode': 'plan' });
    const { store, trust } = harness();
    const listener = vi.fn();
    store.onDidChange('damocles', listener);
    trust.grant(projectB);
    expect(listener).not.toHaveBeenCalled();
    trust.grant(projectA);
    expect(listener).toHaveBeenCalledTimes(1);
    const change = listener.mock.calls[0]![0] as { affects(key: string): boolean };
    expect(change.affects('damocles.model')).toBe(true);
    expect(change.affects('damocles.permissionMode')).toBe(false);
    expect(store.get('damocles.model')).toBe('project');
  });

  it('takes a revoked project\'s layers away live and reports the keys whose layers changed', () => {
    writeJson(userFile, { 'damocles.model': 'user' });
    writeJson(projectFile(projectA), { 'damocles.model': 'project' });
    const { store, trust } = harness({ trusted: [projectA] });
    expect(store.get('damocles.model')).toBe('project');
    const listener = vi.fn();
    store.onDidChange('damocles', listener);
    trust.revoke(projectA);
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0]![0] as { affects(key: string): boolean }).affects('damocles.model')).toBe(true);
    expect(store.get('damocles.model')).toBe('user');
  });

  it('follows the default project and reports the keys whose layers changed', () => {
    writeJson(projectFile(projectA), { 'damocles.model': 'a', 'damocles.debug': true });
    writeJson(projectFile(projectB), { 'damocles.model': 'b', 'damocles.debug': true });
    const { store, setDefault } = harness({ trusted: [projectA, projectB], projects: [projectA, projectB] });
    const listener = vi.fn();
    store.onDidChange('damocles', listener);
    setDefault(projectB);
    expect(store.get('damocles.model')).toBe('b');
    const change = listener.mock.calls[0]![0] as { affects(key: string): boolean };
    expect(change.affects('damocles.model')).toBe(true);
    expect(change.affects('damocles.debug')).toBe(false);
    setDefault(undefined);
    expect(store.get('damocles.model')).toBe('default-model');
  });

  it('reloads on an external edit of a project or local file', () => {
    const { store, watchers } = harness({ trusted: [projectA] });
    const listener = vi.fn();
    store.onDidChange('damocles.maxIndexedFiles', listener);
    writeJson(localFile(projectA), { 'damocles.maxIndexedFiles': 12 });
    watchers.watcher(projectA, PROJECT_GLOB).fireCreate(localFile(projectA));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get('damocles.maxIndexedFiles')).toBe(12);
  });

  it('reads the project layer again when the project list changes', () => {
    writeJson(projectFile(projectB), { 'damocles.model': 'b' });
    const { store, folders } = harness({ trusted: [projectB], projects: [] });
    const listener = vi.fn();
    store.onDidChange('damocles.model', listener);
    expect(store.get('damocles.model')).toBe('default-model');
    folders.setFolders([{ fsPath: projectB, name: 'b' }]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('stops listening when disposed', () => {
    const { store, watchers } = harness();
    store.dispose();
    expect(watchers.watchers.every((w) => w.disposed)).toBe(true);
  });
});

describe('DesktopSettingsStore object values', () => {
  it('merges an object setting across the default, user, project and local layers, keeping inspect per layer', () => {
    writeJson(userFile, { 'damocles.effortByModel': { a: 'low', b: 'low' } });
    writeJson(projectFile(projectA), { 'damocles.effortByModel': { b: 'high' } });
    writeJson(localFile(projectA), { 'damocles.effortByModel': { c: 'max' } });
    const { store } = harness({ trusted: [projectA] });
    expect(store.get('damocles.effortByModel')).toStrictEqual({ a: 'low', b: 'high', c: 'max' });
    expect(store.inspect('damocles.effortByModel')).toStrictEqual({
      userValue: { a: 'low', b: 'low' },
      projectValue: { b: 'high' },
      localValue: { c: 'max' },
    });
  });

  it('lets a non-object value in a higher layer replace an object below it', () => {
    writeJson(userFile, { 'damocles.effortByModel': { a: 'low' } });
    writeJson(projectFile(projectA), { 'damocles.effortByModel': null });
    const { store } = harness({ trusted: [projectA] });
    expect(store.get('damocles.effortByModel', {})).toBeNull();
  });
});

describe('the walk settings port over DesktopSettingsStore', () => {
  it('reads the four damocles.desktop.search.* switches, true by default, and fires on their changes only', async () => {
    const { store } = harness();
    const walkSettings = createDesktopWalkSettings(store);
    let fired = 0;
    walkSettings.onDidChange(() => fired++);
    expect(walkSettings.read()).toEqual({ ignore: { files: true, global: true, parents: true }, followLinks: true });
    // a bare VS Code key in the desktop settings file no longer applies
    await store.update('search.useIgnoreFiles', false, 'user');
    await store.update(SEARCH_SMART_CASE_SETTING, true, 'user');
    expect(fired).toBe(0);
    await store.update(SEARCH_FOLLOW_SYMLINKS_SETTING, false, 'user');
    await store.update(SEARCH_USE_PARENT_IGNORE_FILES_SETTING, false, 'user');
    expect(walkSettings.read()).toEqual({ ignore: { files: true, global: true, parents: false }, followLinks: false });
    expect(fired).toBe(2);
  });
});

describe('DesktopSettingsStore file problems', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a file that starts with a BOM', () => {
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(userFile, '\uFEFF{ "damocles.model": "bom" }');
    expect(harness().store.get('damocles.model')).toBe('bom');
  });

  it('keeps the settings a file last parsed while it does not parse, and tells the user once, naming the file', () => {
    writeJson(userFile, { 'damocles.permissionMode': 'acceptEdits', 'damocles.model': 'user' });
    const { store, watchers, notifications } = harness();
    const listener = vi.fn();
    store.onDidChange('damocles', listener);
    const fire = (): void => watchers.watcher(path.dirname(userFile), 'settings.json').fireChange(userFile);

    fs.writeFileSync(userFile, '{ "damocles.permissionMode": "acceptEdits", "damocles.model": "user", }');
    fire();
    fire();
    expect(store.get('damocles.permissionMode')).toBe('acceptEdits');
    expect(listener).not.toHaveBeenCalled();
    expect(notifications.calls).toHaveLength(1);
    expect(notifications.calls[0]).toMatchObject({ level: 'warn', message: expect.stringContaining(userFile) });

    writeJson(userFile, { 'damocles.permissionMode': 'acceptEdits', 'damocles.model': 'fixed' });
    fire();
    expect(store.get('damocles.model')).toBe('fixed');
    fs.writeFileSync(userFile, '{');
    fire();
    expect(notifications.calls).toHaveLength(2);
  });

  it('only logs a file that stops parsing in the process that does not report it, keeping what it last parsed', () => {
    writeJson(userFile, { 'damocles.model': 'user' });
    const { store, watchers, notifications, lines } = harness({ reportsBroken: false });
    fs.writeFileSync(userFile, '{ "damocles.model": "user", }');
    watchers.watcher(path.dirname(userFile), 'settings.json').fireChange(userFile);
    expect(store.get('damocles.model')).toBe('user');
    expect(notifications.calls).toEqual([]);
    expect(lines.filter((line) => line.includes('does not parse'))).toHaveLength(1);
  });

  it('treats an existing file read empty as mid-write and reads it again before applying it', () => {
    vi.useFakeTimers();
    writeJson(userFile, { 'damocles.permissionMode': 'acceptEdits' });
    const { store, watchers } = harness();
    const listener = vi.fn();
    store.onDidChange('damocles', listener);
    const fire = (): void => watchers.watcher(path.dirname(userFile), 'settings.json').fireChange(userFile);

    fs.writeFileSync(userFile, '');
    fire();
    expect(store.get('damocles.permissionMode')).toBe('acceptEdits');
    writeJson(userFile, { 'damocles.permissionMode': 'acceptEdits' });
    vi.advanceTimersByTime(EMPTY_SETTINGS_RETRY_MS);
    expect(listener).not.toHaveBeenCalled();

    fs.writeFileSync(userFile, '');
    fire();
    vi.advanceTimersByTime(EMPTY_SETTINGS_RETRY_MS);
    expect(store.get('damocles.permissionMode')).toBe('default');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('keeps the user layer when the user file becomes unreadable during a reload', () => {
    writeJson(userFile, { 'damocles.model': 'user' });
    const { store, watchers } = harness();
    fs.rmSync(userFile);
    fs.mkdirSync(userFile);
    expect(() => watchers.watcher(path.dirname(userFile), 'settings.json').fireChange(userFile)).not.toThrow();
    expect(store.get('damocles.model')).toBe('user');
  });

  it('refuses a project write that a symlinked settings file would send into another tool\'s file', async () => {
    const claudeFile = path.join(projectA, '.claude', 'settings.json');
    writeJson(claudeFile, {});
    fs.mkdirSync(path.join(projectA, '.damocles'));
    fs.symlinkSync(claudeFile, projectFile(projectA), 'file');
    const { store } = harness({ trusted: [projectA] });
    await expect(store.update('damocles.model', 'p', 'project')).rejects.toThrow(/resolves outside/);
    expect(readJson(claudeFile)).toEqual({});
  });
});

describe('DesktopSettingsStore value types', () => {
  it('ignores a value of a type its setting does not declare, in every file, and tells the user once per file and list', () => {
    writeJson(userFile, { 'damocles.browser.enabled': 'false', 'damocles.retries': 3, 'damocles.model': 'user' });
    writeJson(projectFile(projectA), { 'damocles.retries': 'many' });
    const { store, watchers, notifications, lines } = harness({ trusted: [projectA] });
    const fire = (): void => watchers.watcher(path.dirname(userFile), 'settings.json').fireChange(userFile);
    // the settings page reads inspect, so it shows what the runtime reads
    expect(store.inspect('damocles.browser.enabled')).toEqual({ defaultValue: true });
    expect(store.get('damocles.browser.enabled')).toBe(true);
    // the project's mistyped value gives way to the user's
    expect(store.get('damocles.retries')).toBe(3);
    expect(store.get('damocles.model')).toBe('user');
    expect(notifications.calls).toEqual([
      expect.objectContaining({ level: 'warn', message: expect.stringContaining(`${userFile} gives damocles.browser.enabled a value of the wrong type`) }),
      expect.objectContaining({ level: 'warn', message: expect.stringContaining(`${projectFile(projectA)} gives damocles.retries a value of the wrong type`) }),
    ]);

    fire();
    expect(notifications.calls).toHaveLength(2);
    writeJson(userFile, { 'damocles.browser.enabled': false });
    fire();
    expect(store.get('damocles.browser.enabled')).toBe(false);
    writeJson(userFile, { 'damocles.browser.enabled': 0 });
    fire();
    expect(store.get('damocles.browser.enabled')).toBe(true);
    expect(notifications.calls).toHaveLength(3);
    expect(lines.filter((line) => line.includes('the value is not of the type the setting takes'))).toHaveLength(3);
  });

  it('keeps a declared key\'s value of a type it lists and any value of an undeclared key', () => {
    writeJson(userFile, { 'damocles.retries': null, 'damocles.model': 7 });
    const { store, notifications } = harness();
    expect(store.inspect('damocles.retries')).toEqual({ defaultValue: null, userValue: null });
    expect(store.get('damocles.model')).toBe(7);
    expect(notifications.calls).toEqual([]);
  });

  it('settingTypeFits matches each JSON Schema type', () => {
    expect(settingTypeFits('integer', 2)).toBe(true);
    expect(settingTypeFits('integer', 2.5)).toBe(false);
    expect(settingTypeFits('number', 2.5)).toBe(true);
    expect(settingTypeFits('object', [])).toBe(false);
    expect(settingTypeFits('object', null)).toBe(false);
    expect(settingTypeFits('array', [])).toBe(true);
    expect(settingTypeFits(['string', 'null'], null)).toBe(true);
    expect(settingTypeFits('boolean', 'true')).toBe(false);
  });
});

describe('DesktopSettingsStore per-folder reads (D38)', () => {
  it('reads a folder\'s own project and local layers whichever project is the default', () => {
    writeJson(projectFile(projectA), { 'damocles.maxIndexedFiles': 1 });
    writeJson(projectFile(projectB), { 'damocles.maxIndexedFiles': 2 });
    writeJson(localFile(projectB), { 'damocles.model': 'b-local' });
    const { store } = harness({ trusted: [projectA, projectB], projects: [projectA, projectB], defaultFolder: projectA });
    expect(store.get('damocles.maxIndexedFiles')).toBe(1);
    expect(store.get('damocles.maxIndexedFiles', 100, { path: projectB })).toBe(2);
    expect(store.inspect('damocles.model', { path: projectB })).toStrictEqual({ defaultValue: 'default-model', localValue: 'b-local' });
    expect(store.scopeFile('project', { path: projectB })).toBe(projectFile(projectB));
    expect(store.scopeFile('local', { path: projectB })).toBe(localFile(projectB));
  });

  it('applies a folder\'s layers only while that folder is trusted, never by a trusted parent', () => {
    const child = path.join(projectA, 'child');
    writeJson(projectFile(child), { 'damocles.maxIndexedFiles': 7 });
    writeJson(projectFile(projectB), { 'damocles.maxIndexedFiles': 8 });
    const { store, trust } = harness({ trusted: [projectA], projects: [projectA, projectB] });
    expect(store.get('damocles.maxIndexedFiles', 100, { path: child })).toBe(100);
    expect(store.get('damocles.maxIndexedFiles', 100, { path: projectB })).toBe(100);
    const listener = vi.fn();
    store.onDidChange('damocles.maxIndexedFiles', listener);
    trust.grant(projectB);
    expect(store.get('damocles.maxIndexedFiles', 100, { path: projectB })).toBe(8);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('splits a worktree chat: the project layer from the worktree, the local layer from the project folder, each under its folder\'s trust (D34)', async () => {
    const worktree = path.join(dir, 'worktree');
    writeJson(projectFile(worktree), { 'damocles.model': 'worktree-project' });
    writeJson(localFile(worktree), { 'damocles.maxIndexedFiles': 99 });
    writeJson(localFile(projectA), { 'damocles.maxIndexedFiles': 4 });
    const folder = { path: worktree, personalPath: projectA };
    // a working folder no live record gives its project's trust
    const projectOnly = harness({ trusted: [projectA] });
    expect(projectOnly.store.inspect('damocles.model', folder)).toStrictEqual({ defaultValue: 'default-model' });
    expect(projectOnly.store.inspect('damocles.maxIndexedFiles', folder)).toStrictEqual({ defaultValue: 100 });
    const worktreeOnly = harness({ trusted: [worktree] });
    expect(worktreeOnly.store.inspect('damocles.model', folder)).toStrictEqual({ defaultValue: 'default-model', projectValue: 'worktree-project' });
    expect(worktreeOnly.store.inspect('damocles.maxIndexedFiles', folder)).toStrictEqual({ defaultValue: 100 });
    await expect(worktreeOnly.store.update('damocles.maxIndexedFiles', 5, 'local', folder)).rejects.toThrow(`${projectA} is not trusted`);

    // a live record's working folder answers with its project's trust
    const { store } = harness({ trusted: [projectA, worktree] });
    expect(store.get('damocles.model', undefined, folder)).toBe('worktree-project');
    expect(store.inspect('damocles.maxIndexedFiles', folder)).toStrictEqual({ defaultValue: 100, localValue: 4 });
    await store.update('damocles.maxIndexedFiles', 5, 'local', folder);
    expect(readJson(localFile(projectA))).toEqual({ 'damocles.maxIndexedFiles': 5 });
    expect(readJson(localFile(worktree))).toEqual({ 'damocles.maxIndexedFiles': 99 });
    expect(store.scopeFile('project', folder)).toBe(projectFile(worktree));
    expect(store.scopeFile('local', folder)).toBe(localFile(projectA));
  });

  it('follows a working folder\'s trust answer: its layers go with a change event when its record is deleted, and come back with one', () => {
    const worktree = path.join(dir, 'worktree');
    writeJson(projectFile(worktree), { 'damocles.model': 'worktree-project' });
    writeJson(localFile(projectA), { 'damocles.maxIndexedFiles': 4 });
    const folder = { path: worktree, personalPath: projectA };
    const { store, trust, setChatFolders } = harness({ trusted: [projectA, worktree] });
    setChatFolders([folder]);
    expect(store.inspect('damocles.model', folder)).toStrictEqual({ defaultValue: 'default-model', projectValue: 'worktree-project' });
    const changed: string[][] = [];
    store.onDidChange('damocles', (change) => changed.push(['damocles.model', 'damocles.maxIndexedFiles'].filter((key) => change.affects(key))));

    // the record is deleted: the working folder answers untrusted while its project stays trusted
    trust.revoke(worktree);
    expect(store.inspect('damocles.model', folder)).toStrictEqual({ defaultValue: 'default-model' });
    expect(store.inspect('damocles.maxIndexedFiles', folder)).toStrictEqual({ defaultValue: 100 });
    expect(changed).toEqual([['damocles.model', 'damocles.maxIndexedFiles']]);

    trust.grant(worktree);
    expect(store.inspect('damocles.model', folder)).toStrictEqual({ defaultValue: 'default-model', projectValue: 'worktree-project' });
    expect(store.inspect('damocles.maxIndexedFiles', folder)).toStrictEqual({ defaultValue: 100, localValue: 4 });
    expect(changed).toEqual([['damocles.model', 'damocles.maxIndexedFiles'], ['damocles.model', 'damocles.maxIndexedFiles']]);
  });

  it('writes a folder\'s local value into that folder, and refuses one for an untrusted folder', async () => {
    const { store } = harness({ trusted: [projectA], projects: [projectA, projectB], defaultFolder: projectA });
    await store.update('damocles.maxIndexedFiles', 6, 'local', { path: projectA });
    expect(readJson(localFile(projectA))).toEqual({ 'damocles.maxIndexedFiles': 6 });
    await expect(store.update('damocles.maxIndexedFiles', 6, 'local', { path: projectB })).rejects.toThrow(/not trusted/);
    expect(fs.existsSync(localFile(projectB))).toBe(false);
  });

  it('watches a loaded folder, fires for its edits, and drops its watcher once no chat uses it', () => {
    const { store, watchers, setChatFolders } = harness({ trusted: [projectA, projectB], projects: [projectA, projectB], defaultFolder: projectA });
    setChatFolders([{ path: projectB }]);
    expect(store.get('damocles.maxIndexedFiles', 100, { path: projectB })).toBe(100);
    const listener = vi.fn();
    store.onDidChange('damocles.maxIndexedFiles', listener);
    writeJson(localFile(projectB), { 'damocles.maxIndexedFiles': 3 });
    const watcherB = watchers.watcher(projectB, PROJECT_GLOB);
    watcherB.fireChange(localFile(projectB));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get('damocles.maxIndexedFiles', 100, { path: projectB })).toBe(3);

    setChatFolders([]);
    expect(() => watchers.watcher(projectB, PROJECT_GLOB)).toThrow();
    expect(watchers.watcher(projectA, PROJECT_GLOB)).toBeDefined();
    writeJson(localFile(projectB), { 'damocles.maxIndexedFiles': 4 });
    expect(store.get('damocles.maxIndexedFiles', 100, { path: projectB })).toBe(4);
  });
});


describe('readContributedConfiguration', () => {
  it('derives defaults and the user-only keys from package.json', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      capabilities: { untrustedWorkspaces: { restrictedConfigurations: string[] } };
      contributes: { configuration: { properties: Record<string, { scope?: string }> } };
    };
    const expected = new Set([
      ...manifest.capabilities.untrustedWorkspaces.restrictedConfigurations,
      ...Object.entries(manifest.contributes.configuration.properties)
        .filter(([, schema]) => schema.scope === 'machine' || schema.scope === 'application')
        .map(([key]) => key),
    ]);
    const read = readContributedConfiguration(process.cwd());
    expect(read.userOnlyKeys).toEqual(expected);
    expect(read.userOnlyKeys).toContain('damocles.dangerouslySkipPermissions');
    expect(read.userOnlyKeys).toContain('damocles.voice.runtimePath');
    expect(read.defaults.get('damocles.browser.devToolsPort')).toBe(false);
    expect(read.keys.length).toBeGreaterThan(20);
  });

  // a default of the wrong type would be what a mistyped value falls back to
  it('declares a type for every setting, which its default fits', () => {
    const read = readContributedConfiguration(process.cwd());
    for (const key of read.keys) {
      const type = read.types.get(key);
      expect(type, key).toBeDefined();
      if (read.defaults.has(key)) expect(settingTypeFits(type!, read.defaults.get(key)), key).toBe(true);
    }
    for (const [key, property] of Object.entries(DESKTOP_CONFIGURATION)) expect(settingTypeFits(property.type, property.default), key).toBe(true);
  });

  it('splits the machine scoped keys into those of client code (voice) and the host\'s own', () => {
    const read = readContributedConfiguration(process.cwd());
    expect([...read.clientMachineKeys].sort()).toEqual(['damocles.voice.runtimePath', 'damocles.voice.wakeWord']);
    expect([...read.hostKeys]).toEqual(['damocles.assetSourcePrecedence']);
    expect(read.clientOnlyKeys).not.toContain('damocles.assetSourcePrecedence');
    expect(read.clientOnlyKeys).toContain('damocles.voice.wakeWord');
  });

  it('flush waits for a write in flight and for one queued while it waits, across the user and project files', async () => {
    const { store } = harness({ trusted: [projectA] });
    const onDisk = await flushAcrossHeldRename(projectFile(projectA), {
      first: () => store.update('damocles.model', 'p', 'project'),
      flush: () => store.flush(),
      second: () => store.update('damocles.model', 'u', 'user'),
      onDisk: () => [readJson(projectFile(projectA)), readJson(userFile)],
    });
    expect(onDisk).toEqual([{ 'damocles.model': 'p' }, { 'damocles.model': 'u' }]);
    store.dispose();
  });
});
