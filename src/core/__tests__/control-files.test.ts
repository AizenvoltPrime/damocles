import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { controlEntries, controlFileBlock, controlFilePrompt, controlNames, ControlIndex, credentialExclusions, excepted, type ControlMatch } from '../control-files';
import { damoclesSecretEntries } from '../damocles-secrets';
import { controlFileVerdict } from '../pi-session/control-file-gate';
import { DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME, electronUserData } from '../../shared/desktop-user-data';
import { TOOL_READ } from '../../shared/tool-names';
import type { ShareFolder } from '../net-shares';
import { candidateOf, matchOverrides, overrideRules } from '../search-walk/rg-ignore';
import { classifyControlPath, credentialPathsBelow } from '../../__mocks__/control-file-probes';
import { rememberedReads, type PathQueries } from '../canonical-path';
import { placedReads } from '../mapped-drives';
import { serverDirIn } from '../server-folder';
import { initPiLoader } from '../pi-session/pi-loader';
import { computePlanFilePath, DAMOCLES_ARTIFACTS_DIR, DAMOCLES_DESIGNS_DIR, DAMOCLES_HOME_DIR, FOLDER_IDENTITIES_PATH, PROJECT_RELOCATIONS_PATH, SUBCALL_USAGE_LEDGER_PATH, THEMES_DIR, WORKTREES_ROOT_DIR } from '../paths';
import { PI_AGENT_DIR } from '../pi-session/agent-dir';
import { MCP_METADATA_CACHE_DIR, MCP_NPX_CACHE_PATH, MCP_OAUTH_DIR, MCP_PACKAGES_DIR } from '../pi-session/mcp/paths';
import { getFolderRepoDir, getGitDir, getRepoDir } from '../pi-session/checkpoints/resolver';
import { sessionLeasePath } from '../pi-session/session-store/session-lease';
import { MEMORY_OUTBOX_DIR } from '../memory/memory-outbox';
import { compassIndexRoot } from '../compass-index-removal';
import { CODEX_CONFIG_PATH, DAMOCLES_MCP_CONFIG_PATH, localMcpConfigPath, PI_MCP_CONFIG_PATH, piProjectMcpConfigPath } from '../chat-panel/settings-manager/managers/mcp-config-import';
import { installFakePlatform } from '../../__mocks__/fake-platform';
import { englishText } from '../../shared/localized-text';
import type { ControlFileKind } from '../../shared/types/permissions';

// This computer as a fixed table, so no classification here asks Windows for its names or shares.
vi.mock('../mapped-drives', (importOriginal) => import('../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal)));

const windows = process.platform === 'win32';
const HOME = os.homedir();
const tmp = (prefix: string): string => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const PROJECT = tmp('dam-cf-project-');
const OTHER = tmp('dam-cf-other-');
const PRIVATE_DATA = tmp('dam-cf-userdata-');
const PROGRAMS = tmp('dam-cf-programs-');
const HOST_SETTINGS = path.join(tmp('dam-cf-vscode-'), 'User', 'settings.json');
const HOST_SECRETS = path.join(path.dirname(HOST_SETTINGS), 'globalStorage', 'state.vscdb');
const HOST_WORKSPACE_STATE = path.join(path.dirname(HOST_SETTINGS), 'workspaceStorage');
const HOST_SECRETS_KEY = path.join(path.dirname(path.dirname(HOST_SETTINGS)), 'Local State');
afterAll(() => {
  for (const dir of [PROJECT, OTHER, PRIVATE_DATA, PROGRAMS, path.dirname(path.dirname(HOST_SETTINGS))]) fs.rmSync(dir, { recursive: true, force: true });
});

beforeAll(async () => {
  await initPiLoader();
});

beforeEach(() => {
  installFakePlatform({
    privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') },
    hostPermissionSettings: (folder) => [HOST_SETTINGS, path.join(folder, '.vscode', 'settings.json')],
    programFolders: [PROGRAMS],
    credentialStores: [HOST_SECRETS, HOST_SECRETS_KEY],
    credentialFolders: [HOST_WORKSPACE_STATE],
  });
});

const classify = (target: string): Promise<ControlMatch | undefined> => classifyControlPath(target, PROJECT);
const make = (file: string, content = 'x'): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

const AUTH = path.join(PI_AGENT_DIR, 'auth.json');
const USER_SETTINGS = path.join(DAMOCLES_HOME_DIR, 'settings.json');
const USER_HOOKS = path.join(DAMOCLES_HOME_DIR, 'hooks.json');

describe('credential', () => {
  it.each([
    ['PI_AGENT_DIR/auth.json', AUTH],
    ['the ssh folder', path.join(DAMOCLES_HOME_DIR, 'ssh')],
    ['a key in the ssh folder', path.join(DAMOCLES_HOME_DIR, 'ssh', 'id_ed25519')],
    ['an MCP OAuth token', path.join(MCP_OAUTH_DIR, 'sha256-abc', 'tokens.json')],
    ['the local browser profile', path.join(DAMOCLES_HOME_DIR, 'browser-profile', 'Default', 'Cookies')],
    ['a remote browser profile', path.join(DAMOCLES_HOME_DIR, 'browser-profiles', 'ssh-remote+box', 'Default', 'Login Data')],
    ['the desktop private data folder', PRIVATE_DATA],
    ['a file in it', path.join(PRIVATE_DATA, 'secrets.json')],
    ['Chromium storage in it', path.join(PRIVATE_DATA, 'Local Storage', 'leveldb', '000003.log')],
    ['the host\'s secret store', HOST_SECRETS],
    ['its backup beside it', `${HOST_SECRETS}.backup`],
    ['a folder\'s state in the host\'s workspace storage', path.join(HOST_WORKSPACE_STATE, '0123abcd', 'state.vscdb')],
    ['the key the host\'s secrets are encrypted with', HOST_SECRETS_KEY],
  ])('%s', async (_label, target) => {
    const match = await classify(target);
    expect(match).toMatchObject({ class: 'credential' });
    expect(match?.model).toBeUndefined();
  });

  it.each(['models.json', 'models.applied.json', 'models.applied.remote.json', 'models.damocles.json'])('the model file %s, whether or not it exists yet', async (name) => {
    expect(await classify(path.join(PI_AGENT_DIR, name))).toMatchObject({ class: 'credential', model: true });
  });
});

// Make private deletes or names these in a home other accounts could read, so none of the registry's may go missing here.
describe('damoclesSecretEntries', () => {
  it('names each secret-holding entry of a Damocles home as a credential entry of the registry, relative to the home', async () => {
    const credentials = (await controlEntries(PROJECT)).filter((entry) => entry.class === 'credential').map((entry) => entry.path);
    const entries = damoclesSecretEntries();
    expect(entries.map((entry) => entry.kind).sort()).toEqual(['browserProfile', 'browserProfiles', 'configFile', 'configFile', 'mcpOAuth', 'piAuth', 'sshKeys']);
    // the registry guards mcp.json as authority, and users type tokens into its env and headers
    for (const entry of entries.filter((each) => each.path !== 'mcp.json')) expect(credentials, entry.path).toContain(path.join(DAMOCLES_HOME_DIR, ...entry.path.split('/')));
  });

  it('holds every credential entry of the registry in the home, but the ones named here with their reason', async () => {
    const below = (await controlEntries(PROJECT)).filter((entry) => entry.class === 'credential').map((entry) => path.relative(DAMOCLES_HOME_DIR, entry.path).split(path.sep).join('/'))
      .filter((at) => !at.startsWith('../') && !path.isAbsolute(at));
    const listed = damoclesSecretEntries().map((entry) => entry.path);
    // written from models.json, where the user replaces the tokens
    const derived = ['pi/agent/models.applied.json', 'pi/agent/models.applied.remote.json', 'pi/agent/models.damocles.json'];
    // a daemon's token, in the server folder, which any exposure moves aside whole
    const daemonToken = /^server\/run-[^/]+\/[^/]+$/;
    expect(below.filter((at) => !listed.some((entry) => at === entry || at.startsWith(`${entry}/`)) && !derived.includes(at) && !daemonToken.test(at))).toEqual([]);
  });
});

describe('state', () => {
  it.each([
    ['the worktree registry', path.join(WORKTREES_ROOT_DIR, 'registry.json')],
    ['the relocation journal', PROJECT_RELOCATIONS_PATH],
    ['the folder identities', FOLDER_IDENTITIES_PATH],
    ['the memory outbox', path.join(MEMORY_OUTBOX_DIR, 'a.json')],
    ['the memory database', path.join(DAMOCLES_HOME_DIR, 'memory.v3.db')],
    ['a compass index an older version left', path.join(compassIndexRoot(), '0123456789ab', 'graph.db')],
    ['a pi session file', path.join(PI_AGENT_DIR, 'sessions', '--c--p--', 'a.jsonl')],
    ['pi\'s catalog cache', path.join(PI_AGENT_DIR, 'models-store.json')],
    ['the desktop logs folder', path.join(PRIVATE_DATA, 'logs')],
    ['a desktop log', path.join(PRIVATE_DATA, 'logs', 'main.log')],
    ['the voice runtime\'s python', path.join(DAMOCLES_HOME_DIR, 'voice', 'runtime', 'venv', 'Scripts', 'python.exe')],
    ['a server package under ~/.damocles/server', path.join(DAMOCLES_HOME_DIR, 'server', '1.0.0-linux-x64', 'bin', 'damocles-server')],
    ['a daemon run folder', path.join(DAMOCLES_HOME_DIR, 'server', 'run-abc', 'shell-integration', 'zsh', '.zshrc')],
    ['the host\'s program folder', path.join(PROGRAMS, 'bin', 'damocles.cmd')],
    ['the npx resolution cache, which names the program an MCP server starts', MCP_NPX_CACHE_PATH],
    ['the npx resolution cache\'s next copy', `${MCP_NPX_CACHE_PATH}.123.abc.tmp`],
    ['the packages folder npx-started MCP servers run from', MCP_PACKAGES_DIR],
    ['an installed MCP server\'s program', path.join(MCP_PACKAGES_DIR, '0123456789abcdef', 'node_modules', 'some-mcp-server', 'cli.js')],
    ['a partial install beside them', path.join(MCP_PACKAGES_DIR, '.staging-1-abc', 'node_modules', '.bin', 'some-mcp-server.cmd')],
    ['an MCP server\'s cached tool list', path.join(MCP_METADATA_CACHE_DIR, 'abc.json')],
    ['the theme store\'s appearance', path.join(THEMES_DIR, 'appearance.json')],
    ['the community store list', path.join(THEMES_DIR, 'store', 'list.json')],
    ['a theme blob', path.join(THEMES_DIR, 'blobs', 'a'.repeat(64))],
    ['a folder checkpoint repo\'s git config', path.join(getGitDir(getFolderRepoDir('0123456789abcdef')), 'config')],
    ['a session checkpoint repo', getRepoDir(path.join(PI_AGENT_DIR, 'sessions', '--c--p--', '2025_s1.jsonl'))],
    ['a session lease', sessionLeasePath('0193a7c4-1d2e-7f00-8000-000000000001')],
    ['the sub-call spend ledger', SUBCALL_USAGE_LEDGER_PATH],
    ['a legacy subagent transcript', path.join(DAMOCLES_HOME_DIR, 'pi', 'subagents', 'c-proj', 's1', 'a.jsonl')],
  ])('%s', async (_label, target) => {
    expect(await classify(target)).toMatchObject({ class: 'state' });
  });
});

describe("each desktop build's userData, whose secrets any process of this user can decrypt", () => {
  const config = tmp('dam-cf-config-');
  afterAll(() => fs.rmSync(config, { recursive: true, force: true }));
  beforeEach(() => {
    vi.stubEnv('APPDATA', config);
    vi.stubEnv('XDG_CONFIG_HOME', config);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const userData = (name: string): string => electronUserData(name, { platform: process.platform, env: process.env, home: HOME });

  it('is below the appData folder Electron gives main, whatever the environment of core says', async () => {
    const appData = tmp('dam-cf-appdata-');
    installFakePlatform({ appData });
    for (const name of [DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME]) expect(await classify(path.join(appData, name, 'Cookies'))).toMatchObject({ class: 'credential' });
    expect(await classify(path.join(config, DESKTOP_DEV_APP_NAME, 'Cookies'))).toBeUndefined();
    fs.rmSync(appData, { recursive: true, force: true });
  });

  it.runIf(process.platform === 'linux')('is below ~/.config on a host with no Electron when XDG_CONFIG_HOME is relative, which the XDG spec ignores', async () => {
    installFakePlatform({});
    vi.stubEnv('XDG_CONFIG_HOME', 'relative-config');
    expect(await classify(path.join(HOME, '.config', DESKTOP_DEV_APP_NAME, 'Cookies'))).toMatchObject({ class: 'credential' });
    expect(await classify(path.join(process.cwd(), 'relative-config', DESKTOP_DEV_APP_NAME, 'Cookies'))).toBeUndefined();
  });

  it("is a credential, its logs state, for this host's own build and the other build", async () => {
    const own = userData(DESKTOP_APP_NAME);
    const other = userData(DESKTOP_DEV_APP_NAME);
    installFakePlatform({ privateData: { folder: own, logs: path.join(own, 'logs') } });
    for (const folder of [own, other]) {
      expect(await classify(path.join(folder, 'Local Storage', 'leveldb', '000003.log'))).toMatchObject({ class: 'credential' });
      expect(await classify(path.join(folder, 'logs', 'main.log'))).toMatchObject({ class: 'state' });
    }
    expect(await classify(path.join(path.dirname(other), 'notes.txt'))).toBeUndefined();
    const verdict = await controlFileVerdict(TOOL_READ, { file_path: path.join(other, 'Local State') }, PROJECT, { mcpReadOnly: false });
    expect(verdict).toMatchObject({ block: { kind: 'credential' } });
    // this host's own userData is one of the two, named once
    const entries = await controlEntries(PROJECT);
    const owned = entries.filter((entry) => entry.path === path.resolve(own));
    expect(owned).toEqual([{ path: path.resolve(own), class: 'credential', extent: 'folder', except: ['logs'] }]);
    expect(['logs', 'logs/main.log', 'logs/a/b'].map((relative) => excepted(owned[0]!, relative))).toEqual([true, true, true]);
    expect(['Local State', 'logs.old/x', '', 'logs/../Cookies'].map((relative) => excepted(owned[0]!, relative, { text: true }))).toEqual([false, false, false, false]);
    expect(entries.filter((entry) => entry.path === path.resolve(other))).toHaveLength(1);
  });

  it('is a credential on a host with no userData of its own, and so is the crash dumps folder the desktop names', async () => {
    const crashDumps = tmp('dam-cf-crashes-');
    installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs'), crashDumps } });
    expect(await classify(path.join(crashDumps, 'reports', 'a.dmp'))).toMatchObject({ class: 'credential' });
    installFakePlatform({});
    for (const name of [DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME]) expect(await classify(path.join(userData(name), 'Cookies'))).toMatchObject({ class: 'credential' });
    fs.rmSync(crashDumps, { recursive: true, force: true });
  });
});

describe("VS Code's secret stores of each build's default user data, which any process of this user can decrypt", () => {
  const config = tmp('dam-cf-vscode-config-');
  afterAll(() => fs.rmSync(config, { recursive: true, force: true }));
  beforeEach(() => {
    vi.stubEnv('APPDATA', config);
    vi.stubEnv('XDG_CONFIG_HOME', config);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const userData = (name: string): string => electronUserData(name, { platform: process.platform, env: process.env, home: HOME });

  it('are credentials on a host that is not VS Code, for the stable and the Insiders build', async () => {
    installFakePlatform({});
    for (const name of ['Code', 'Code - Insiders']) {
      const folder = userData(name);
      for (const store of [path.join(folder, 'User', 'globalStorage', 'state.vscdb'), path.join(folder, 'User', 'globalStorage', 'state.vscdb-wal'), path.join(folder, 'Local State'), path.join(folder, 'User', 'workspaceStorage', '0123abcd', 'state.vscdb')]) {
        expect({ store, match: await classify(store) }).toMatchObject({ store, match: { class: 'credential' } });
      }
      expect(await classify(path.join(folder, 'User', 'globalStorage', 'other.json'))).toBeUndefined();
    }
  });

  it('are credentials also in the app data folder VS Code takes from VSCODE_APPDATA, and on Windows from %APPDATA%, whatever folder Electron gives main', async () => {
    const vscodeAppData = tmp('dam-cf-vscode-appdata-');
    vi.stubEnv('VSCODE_APPDATA', vscodeAppData);
    installFakePlatform({ appData: tmp('dam-cf-main-appdata-') });
    const stores = (root: string): string[] => ['Code', 'Code - Insiders'].flatMap((name) => [path.join(root, name, 'User', 'globalStorage', 'state.vscdb'), path.join(root, name, 'Local State'), path.join(root, name, 'User', 'workspaceStorage', 'a', 'state.vscdb')]);
    for (const store of [...stores(vscodeAppData), ...(windows ? stores(config) : [])]) {
      expect({ store, match: await classify(store) }).toMatchObject({ store, match: { class: 'credential' } });
    }
    vi.stubEnv('VSCODE_APPDATA', 'relative-appdata');
    expect(await classify(path.join(process.cwd(), 'relative-appdata', 'Code', 'Local State'))).toBeUndefined();
    fs.rmSync(vscodeAppData, { recursive: true, force: true });
  });

  it("are named once beside a VS Code host's own stores of the same build, which stay where its user data lies elsewhere", async () => {
    const own = path.join(userData('Code'), 'User', 'globalStorage', 'state.vscdb');
    const elsewhere = path.join(tmp('dam-cf-user-data-dir-'), 'User', 'workspaceStorage');
    installFakePlatform({ credentialStores: [own], credentialFolders: [elsewhere] });
    const entries = await controlEntries(PROJECT);
    expect(entries.filter((entry) => entry.path === path.resolve(own))).toHaveLength(1);
    expect(entries.filter((entry) => entry.path === path.resolve(elsewhere))).toHaveLength(1);
    expect(entries.filter((entry) => entry.path === path.resolve(userData('Code'), 'User', 'workspaceStorage'))).toHaveLength(1);
    fs.rmSync(path.dirname(path.dirname(elsewhere)), { recursive: true, force: true });
  });
});

describe('a daemon\'s token, which signs a client in to the daemon', () => {
  const runDir = path.join(serverDirIn(HOME), 'run-0123456789abcdef');
  const pidFile = path.join(runDir, 'daemon.pid');

  it.skipIf(windows)('is a credential in the run folder and in the socket folder the run folder\'s pid file names', async () => {
    const socketFolder = tmp('damocles-');
    try {
      make(path.join(socketFolder, 'token'));
      make(pidFile, JSON.stringify({ version: '1', pid: 1, endpoint: path.join(socketFolder, 'daemon.sock'), socketFolder, updatedAt: 0 }));
      expect(await classify(path.join(runDir, 'token'))).toMatchObject({ class: 'credential' });
      expect(await classify(path.join(socketFolder, 'token'))).toMatchObject({ class: 'credential' });
      expect(await classify(path.join(socketFolder, 'daemon.sock'))).toBeUndefined();
      expect(await classify(pidFile)).toMatchObject({ class: 'state' });
      expect(await credentialPathsBelow(socketFolder, PROJECT)).toEqual(['token']);
    } finally {
      fs.rmSync(socketFolder, { recursive: true, force: true });
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it.runIf(windows)('is a credential in the run folder alone on Windows, where a daemon names no socket folder', async () => {
    const socketFolder = tmp('damocles-');
    try {
      make(pidFile, JSON.stringify({ version: '1', pid: 1, endpoint: '\\\\.\\pipe\\damocles', socketFolder, updatedAt: 0 }));
      expect(await classify(path.join(runDir, 'token'))).toMatchObject({ class: 'credential' });
      expect(await classify(path.join(socketFolder, 'token'))).toBeUndefined();
    } finally {
      fs.rmSync(socketFolder, { recursive: true, force: true });
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('names no socket folder for a pid file that does not parse', async () => {
    make(pidFile, '{"socketFolder": "relative"');
    try {
      expect(await classify(path.join(runDir, 'token'))).toMatchObject({ class: 'credential' });
      expect(await classify(path.join(OTHER, 'token'))).toBeUndefined();
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe('npm\'s user and global config, which pick the registry npm installs from and hold its tokens', () => {
  const USER_NPMRC = path.join(HOME, '.npmrc');
  const installs: string[] = [];
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => { for (const root of installs) fs.rmSync(root, { recursive: true, force: true }); });

  /** A Node install with npm on PATH alone: `npm.cmd` beside `node.exe` on Windows, else `bin/npm` linking to npm's `npm-cli.js`. */
  const nodeInstall = (builtin?: string): string => {
    const root = tmp('dam-cf-node-');
    installs.push(root);
    const npmDir = windows ? path.join(root, 'node_modules', 'npm') : path.join(root, 'lib', 'node_modules', 'npm');
    make(path.join(npmDir, 'bin', 'npm-cli.js'));
    if (builtin !== undefined) make(path.join(npmDir, 'npmrc'), builtin);
    if (windows) {
      make(path.join(root, 'node.exe'));
      make(path.join(root, 'npm.cmd'));
    } else {
      make(path.join(root, 'bin', 'node'));
      fs.symlinkSync(path.join(npmDir, 'bin', 'npm-cli.js'), path.join(root, 'bin', 'npm'));
    }
    vi.stubEnv('PATH', windows ? root : path.join(root, 'bin'));
    return root;
  };

  it('~/.npmrc and a file an editor or npm writes beside it are credentials', async () => {
    expect(await classify(USER_NPMRC)).toMatchObject({ class: 'credential' });
    expect(await classify('~/.npmrc')).toMatchObject({ class: 'credential' });
    expect(await classify(`${USER_NPMRC}.tmp`)).toMatchObject({ class: 'credential' });
  });

  it.each(['NPM_CONFIG_USERCONFIG', 'npm_config_userconfig'])('the file %s names is the user config instead of ~/.npmrc', async (name) => {
    const named = path.join(OTHER, 'npm', `${name}.ini`);
    vi.stubEnv(name, named);
    expect(await classify(named)).toMatchObject({ class: 'credential' });
    expect(await classify(USER_NPMRC)).toBeUndefined();
  });

  it('the global config is etc/npmrc below NPM_CONFIG_PREFIX', async () => {
    const prefix = path.join(OTHER, 'npm-prefix');
    vi.stubEnv('NPM_CONFIG_PREFIX', prefix);
    expect(await classify(path.join(prefix, 'etc', 'npmrc'))).toMatchObject({ class: 'credential' });
  });

  it('the global config is etc/npmrc below the prefix the user config sets', async () => {
    const user = make(path.join(OTHER, 'npm', 'prefixed.npmrc'), 'registry = https://registry.example ; a comment\nprefix = ~/.npm-global\n[section]\nprefix = elsewhere\n');
    vi.stubEnv('NPM_CONFIG_USERCONFIG', user);
    expect(await classify(path.join(HOME, '.npm-global', 'etc', 'npmrc'))).toMatchObject({ class: 'credential' });
  });

  it('the global config is NPM_CONFIG_GLOBALCONFIG when set', async () => {
    const named = path.join(OTHER, 'npm', 'global.ini');
    vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', named);
    expect(await classify(named)).toMatchObject({ class: 'credential' });
  });

  it('the global config is etc/npmrc below the Node install npm runs on: its folder on Windows, its parent elsewhere', async () => {
    const root = nodeInstall();
    expect(await classify(path.join(root, 'etc', 'npmrc'))).toMatchObject({ class: 'credential' });
  });

  it('the global config is etc/npmrc below the prefix npm\'s builtin npmrc sets, as Node\'s Windows installer sets %APPDATA%\\npm', async () => {
    const appData = path.join(OTHER, 'AppData', 'Roaming');
    vi.stubEnv('NPM_TEST_APPDATA', appData);
    const root = nodeInstall(`prefix=\${NPM_TEST_APPDATA}${path.sep}npm\n`);
    expect(await classify(path.join(appData, 'npm', 'etc', 'npmrc'))).toMatchObject({ class: 'credential' });
    expect(await classify(path.join(root, 'etc', 'npmrc'))).toBeUndefined();
  });

  it.runIf(windows)('also reads the configs of the npm installed in the global prefix, which npm.cmd runs in place of its own (win32)', async () => {
    const appData = path.join(OTHER, 'AppData', 'Roaming');
    vi.stubEnv('NPM_TEST_APPDATA', appData);
    const root = nodeInstall('prefix=${NPM_TEST_APPDATA}\\npm\n');
    make(path.join(appData, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    expect(await classify(path.join(appData, 'npm', 'etc', 'npmrc'))).toMatchObject({ class: 'credential' });
    expect(await classify(path.join(root, 'etc', 'npmrc'))).toMatchObject({ class: 'credential' });
  });

  it('a project\'s .npmrc stays ordinary', async () => {
    expect(await classify(path.join(PROJECT, '.npmrc'))).toBeUndefined();
    expect(await classify(path.join(OTHER, '.npmrc'))).toBeUndefined();
  });
});

describe('controlNames', () => {
  it('is read once for the host\'s paths', () => {
    expect(controlNames()).toBe(controlNames());
    const before = controlNames();
    installFakePlatform({ hostPermissionSettings: (folder) => [path.join(folder, '.vscode', 'settings.json')] });
    expect(controlNames()).not.toBe(before);
  });
});

describe('another folder\'s control files, by name', () => {
  const cases: Array<[ControlFileKind, string]> = [
    ['permissionRules', '.damocles/settings.json'],
    ['permissionRules', '.damocles/settings.local.json'],
    ['permissionRules', '.claude/settings.json'],
    ['permissionRules', '.claude/settings.local.json'],
    ['permissionRules', '.vscode/settings.json'],
    ['hooks', '.damocles/hooks.json'],
    ['mcp', '.mcp.json'],
    ['mcp', '.pi/mcp.json'],
    ['mcp', '.damocles/mcp.local.json'],
    ['piSettings', '.pi/settings.json'],
    ['piExtensions', '.pi/extensions'],
    ['piExtensions', '.pi/extensions/a/index.ts'],
    ['piExtensions', '.pi/npm/node_modules/p/index.js'],
    ['piExtensions', '.pi/git/github.com/o/r/index.ts'],
  ];
  it.each(cases)('%s: %s in another folder and in a subfolder of the project', async (kind, name) => {
    for (const root of [OTHER, path.join(PROJECT, 'packages', 'app')]) {
      expect({ root, match: await classify(path.join(root, ...name.split('/'))) }).toMatchObject({ root, match: { class: 'authority', kind } });
    }
  });

  it('matches a writer\'s lock beside the file, as in the session folder', async () => {
    expect(await classify(path.join(OTHER, '.damocles', 'hooks.json.lock'))).toMatchObject({ class: 'authority', kind: 'hooks' });
  });

  it.runIf(windows)('reads case, trailing dots and spaces and stream suffixes as Windows opens them (win32)', async () => {
    expect(await classify(path.join(OTHER, '.DAMOCLES', 'HOOKS.JSON'))).toMatchObject({ kind: 'hooks' });
    expect(await classify(path.join(OTHER, '.damocles.', 'hooks.json. .'))).toMatchObject({ kind: 'hooks' });
    // Win32 drops only one trailing dot from a folder's name, and none after a space or another dot
    for (const folder of ['.damocles. .', '.damocles..', '.damocles ']) expect(await classify(path.join(OTHER, folder, 'hooks.json'))).toBeUndefined();
    expect(await classify(`${path.join(OTHER, '.claude', 'settings.json')}::$DATA`)).toMatchObject({ kind: 'permissionRules' });
    expect(await classify(`${path.join(OTHER, '.pi', 'extensions')}::$INDEX_ALLOCATION\\a.ts`)).toMatchObject({ kind: 'piExtensions' });
  });

  it('follows a link to another folder\'s .damocles', async () => {
    make(path.join(OTHER, '.damocles', 'hooks.json'));
    const link = path.join(PROJECT, 'cfg-link');
    fs.symlinkSync(path.join(OTHER, '.damocles'), link, 'junction');
    expect(await classify(path.join(link, 'hooks.json'))).toMatchObject({ class: 'authority', kind: 'hooks' });
  });

  it.runIf(windows)('reads an 8.3 short name of the folder (win32)', async (ctx) => {
    make(path.join(OTHER, '.damocles', 'hooks.json'));
    const short = execSync(`for %I in ("${path.join(OTHER, '.damocles')}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim();
    if (path.basename(short).toLowerCase() === '.damocles') ctx.skip('8.3 name generation is off on the volume that holds the temp folder');
    expect(await classify(path.join(short, 'hooks.json'))).toMatchObject({ class: 'authority', kind: 'hooks' });
  });

  it('leaves a credential search of another folder untouched', async () => {
    expect(await credentialPathsBelow(OTHER, PROJECT)).toEqual([]);
  });
});

describe('authority', () => {
  const cases: Array<[ControlFileKind, string, string]> = [
    ['permissionRules', 'the user Damocles settings', USER_SETTINGS],
    ['permissionRules', 'the user Damocles local settings', path.join(DAMOCLES_HOME_DIR, 'settings.local.json')],
    ['permissionRules', 'the user Claude Code settings', path.join(HOME, '.claude', 'settings.json')],
    ['permissionRules', 'the user Claude Code local settings', path.join(HOME, '.claude', 'settings.local.json')],
    ['permissionRules', 'the project Damocles settings', path.join(PROJECT, '.damocles', 'settings.json')],
    ['permissionRules', 'the project Damocles local settings', path.join(PROJECT, '.damocles', 'settings.local.json')],
    ['permissionRules', 'the project Claude Code settings', path.join(PROJECT, '.claude', 'settings.json')],
    ['permissionRules', 'the project Claude Code local settings', path.join(PROJECT, '.claude', 'settings.local.json')],
    ['permissionRules', 'the host\'s settings file', HOST_SETTINGS],
    ['hooks', 'the user hooks', USER_HOOKS],
    ['hooks', 'the project hooks', path.join(PROJECT, '.damocles', 'hooks.json')],
    ['mcp', 'the Damocles MCP file', DAMOCLES_MCP_CONFIG_PATH],
    ['mcp', 'the Codex config', CODEX_CONFIG_PATH],
    ['mcp', 'the pi CLI MCP file', PI_MCP_CONFIG_PATH],
    ['mcp', 'Claude Code\'s user file', path.join(HOME, '.claude.json')],
    ['mcp', 'Claude Desktop\'s config', path.join(HOME, '.claude', 'claude_desktop_config.json')],
    ['mcp', 'the project .mcp.json', path.join(PROJECT, '.mcp.json')],
    ['mcp', 'the project pi MCP file', piProjectMcpConfigPath(PROJECT)],
    ['mcp', 'the personal project MCP file', localMcpConfigPath(PROJECT)],
    ['piSettings', 'PI_AGENT_DIR/settings.json', path.join(PI_AGENT_DIR, 'settings.json')],
    ['piSettings', 'the project .pi/settings.json', path.join(PROJECT, '.pi', 'settings.json')],
    ['piExtensions', 'the extensions folder', path.join(PI_AGENT_DIR, 'extensions')],
    ['piExtensions', 'a module in it', path.join(PI_AGENT_DIR, 'extensions', 'a.ts')],
    ['piExtensions', 'a nested module in it', path.join(PI_AGENT_DIR, 'extensions', 'pkg', 'index.js')],
    ['piExtensions', 'a project extension', path.join(PROJECT, '.pi', 'extensions', 'x.ts')],
  ];
  it.each(cases)('%s: %s', async (kind, _label, target) => {
    expect(await classify(target)).toMatchObject({ class: 'authority', kind });
  });
});

describe('ordinary', () => {
  it.each([
    ['the plan file', computePlanFilePath('session-1', 'add a feature')],
    ['a project file', path.join(PROJECT, 'src', 'a.ts')],
    ['CLAUDE.md', path.join(PROJECT, 'CLAUDE.md')],
    ['AGENTS.md', path.join(PROJECT, 'AGENTS.md')],
    ['pi\'s SYSTEM.md', path.join(PI_AGENT_DIR, 'SYSTEM.md')],
    ['a file in a chat worktree', path.join(WORKTREES_ROOT_DIR, 'proj-abc123', 'w1', 'src', 'a.ts')],
    ['a sibling of the ssh folder that shares its prefix', path.join(DAMOCLES_HOME_DIR, 'sshkeys', 'a')],
    ['a sibling of the extensions folder that shares its prefix', path.join(PI_AGENT_DIR, 'extensions.bak', 'a.ts')],
    ['a sibling of the private data folder that shares its prefix', `${PRIVATE_DATA}-old${path.sep}a.json`],
    ['another file in another folder\'s .damocles', path.join(OTHER, '.damocles', 'notes.json')],
    ['a file whose name ends in .mcp.json', path.join(OTHER, 'my.mcp.json')],
    ['a folder beside .pi/extensions that shares its prefix', path.join(OTHER, '.pi', 'extensions-old', 'a.ts')],
    ['a command in another folder\'s .claude', path.join(OTHER, '.claude', 'commands', 'a.md')],
    ['settings.json in a folder named damocles', path.join(OTHER, 'damocles', 'settings.json')],
  ])('%s', async (_label, target) => {
    expect(await classify(target)).toBeUndefined();
  });

  it('reads no private data folder where the platform has none', async () => {
    installFakePlatform({});
    expect(await classify(path.join(PRIVATE_DATA, 'secrets.json'))).toBeUndefined();
    expect(await classify(AUTH)).toMatchObject({ class: 'credential' });
  });
});

describe('spellings', () => {
  it('resolves a relative path against the session folder', async () => {
    expect(await classify(path.join('.damocles', 'settings.json'))).toMatchObject({ class: 'authority', kind: 'permissionRules' });
    expect(await classify(path.relative(PROJECT, AUTH))).toMatchObject({ class: 'credential' });
  });

  it('expands ~', async () => {
    expect(await classify('~/.damocles/pi/agent/auth.json')).toMatchObject({ class: 'credential' });
    expect(await classify('~/.damocles/hooks.json')).toMatchObject({ class: 'authority', kind: 'hooks' });
  });

  it('reads a path as the file tools open it: an @ prefix and a file: URL', async () => {
    expect(await classify('@~/.damocles/pi/agent/auth.json')).toMatchObject({ class: 'credential' });
    expect(await classify(pathToFileURL(USER_HOOKS).href)).toMatchObject({ class: 'authority', kind: 'hooks' });
  });

  it.runIf(windows)('reads the Git Bash drive form, an NTFS stream suffix and trailing dots as Windows opens them (win32)', async () => {
    expect(await classify(`/${AUTH[0]!.toLowerCase()}${AUTH.slice(2).split('\\').join('/')}`)).toMatchObject({ class: 'credential' });
    expect(await classify(`${AUTH}::$DATA`)).toMatchObject({ class: 'credential' });
    expect(await classify(`${AUTH}. .`)).toMatchObject({ class: 'credential' });
  });

  it('collapses . and .. segments', async () => {
    expect(await classify(path.join(DAMOCLES_HOME_DIR, 'plans', '..', 'pi', '.', 'agent', 'auth.json'))).toMatchObject({ class: 'credential' });
  });

  it.runIf(windows)('ignores case (win32)', async () => {
    expect(await classify(AUTH.toUpperCase())).toMatchObject({ class: 'credential' });
    expect(await classify(USER_SETTINGS.replace('.damocles', '.DAMOCLES'))).toMatchObject({ class: 'authority', kind: 'permissionRules' });
    expect(await classify(path.join(PRIVATE_DATA, 'LOGS', 'main.log'))).toMatchObject({ class: 'state' });
  });

  it.runIf(windows)('reads forward slashes and a trailing separator (win32)', async () => {
    expect(await classify(AUTH.split('\\').join('/'))).toMatchObject({ class: 'credential' });
    expect(await classify(`${path.join(DAMOCLES_HOME_DIR, 'ssh')}\\`)).toMatchObject({ class: 'credential' });
  });

  it.runIf(windows)('reads the \\\\?\\ and loopback UNC forms (win32)', async () => {
    const [drive, rest] = [AUTH.slice(0, 1), AUTH.slice(2)];
    expect(await classify(`\\\\?\\${AUTH}`)).toMatchObject({ class: 'credential' });
    expect(await classify(`\\\\localhost\\${drive}$${rest}`)).toMatchObject({ class: 'credential' });
    expect(await classify(`\\\\?\\UNC\\localhost\\${drive}$${rest}`)).toMatchObject({ class: 'credential' });
    expect(await classify(`\\\\127.0.0.1\\${drive}$${USER_HOOKS.slice(2)}`)).toMatchObject({ class: 'authority', kind: 'hooks' });
  });
});

describe('links', () => {
  const linkRoot = tmp('dam-cf-links-');
  afterAll(() => fs.rmSync(linkRoot, { recursive: true, force: true }));

  it('follows a junction into PI_AGENT_DIR and into ~/.damocles', async () => {
    make(AUTH);
    make(USER_HOOKS);
    fs.symlinkSync(PI_AGENT_DIR, path.join(linkRoot, 'agent'), 'junction');
    fs.symlinkSync(DAMOCLES_HOME_DIR, path.join(linkRoot, 'home'), 'junction');
    expect(await classify(path.join(linkRoot, 'agent', 'auth.json'))).toMatchObject({ class: 'credential' });
    expect(await classify(path.join(linkRoot, 'agent', 'models.applied.json'))).toMatchObject({ class: 'credential', model: true });
    expect(await classify(path.join(linkRoot, 'home', 'hooks.json'))).toMatchObject({ class: 'authority', kind: 'hooks' });
    expect(await classify(path.join(linkRoot, 'home', 'ssh', 'id_rsa'))).toMatchObject({ class: 'credential' });
  });

  it('follows a link whose target does not exist yet', async () => {
    const target = path.join(PI_AGENT_DIR, 'extensions');
    fs.rmSync(target, { recursive: true, force: true });
    fs.symlinkSync(target, path.join(linkRoot, 'ext'), 'junction');
    expect(await classify(path.join(linkRoot, 'ext', 'evil.ts'))).toMatchObject({ class: 'authority', kind: 'piExtensions' });
  });

  it('follows a file symlink to a settings file', async (ctx) => {
    make(USER_SETTINGS);
    const link = path.join(linkRoot, 'settings-link.json');
    try {
      fs.symlinkSync(USER_SETTINGS, link, 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') ctx.skip('creating a file symlink needs Developer Mode or admin on this machine');
      throw err;
    }
    expect(await classify(link)).toMatchObject({ class: 'authority', kind: 'permissionRules' });
  });

  it('classifies a hard link to auth.json by the file it shares', async () => {
    make(AUTH);
    const link = path.join(PROJECT, 'creds.json');
    fs.linkSync(AUTH, link);
    expect(await classify(link)).toMatchObject({ class: 'credential' });
  });

  it('leaves an ordinary file reached through a link into the project ordinary', async () => {
    make(path.join(PROJECT, 'src', 'b.ts'));
    fs.symlinkSync(path.join(PROJECT, 'src'), path.join(linkRoot, 'src'), 'junction');
    expect(await classify(path.join(linkRoot, 'src', 'b.ts'))).toBeUndefined();
  });
});

describe.runIf(windows)('8.3 short names (win32)', () => {
  const shortName = (target: string): string => execSync(`for %I in ("${target}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim();
  // 8.3 generation is a per-volume setting (fsutil 8dot3name), so it is probed where the home lives.
  it('classifies ~/.damocles spelled with its 8.3 name', async (ctx) => {
    make(AUTH);
    make(USER_SETTINGS);
    const shortHome = shortName(DAMOCLES_HOME_DIR);
    if (path.basename(shortHome).toLowerCase() === '.damocles') ctx.skip('8.3 name generation is off on the volume that holds the test home');
    expect(await classify(path.join(shortHome, 'pi', 'agent', 'auth.json'))).toMatchObject({ class: 'credential' });
    expect(await classify(path.join(shortHome, 'settings.json'))).toMatchObject({ class: 'authority', kind: 'permissionRules' });
    expect(await classify(shortName(AUTH))).toMatchObject({ class: 'credential' });
  });
});

describe('credentialPathsBelow', () => {
  const key = (p: string): string => (windows ? p.toLowerCase() : p);
  /** Whether a search rooted at `root` leaves `target` out, given the paths below it, relative to it. */
  const leavesOut = (root: string, below: readonly string[], target: string): boolean =>
    below.map((relative) => key(path.join(root, relative))).some((excluded) => key(target) === excluded || key(target).startsWith(excluded + path.sep));

  it.each([['~/.damocles', DAMOCLES_HOME_DIR], ['the home folder', HOME]])('names auth.json, the model files, the ssh folder and the OAuth tokens below %s, relative to it', async (_label, root) => {
    const below = await credentialPathsBelow(root, PROJECT);
    expect(below.every((relative) => !path.isAbsolute(relative))).toBe(true);
    for (const target of [AUTH, path.join(PI_AGENT_DIR, 'models.json'), path.join(DAMOCLES_HOME_DIR, 'ssh', 'id_rsa'), path.join(MCP_OAUTH_DIR, 'x')]) {
      expect(leavesOut(root, below, target), target).toBe(true);
    }
    expect(leavesOut(root, below, path.join(PI_AGENT_DIR, 'settings.json'))).toBe(false);
    expect(leavesOut(root, below, path.join(WORKTREES_ROOT_DIR, 'registry.json'))).toBe(false);
  });

  it('names nothing below the project or the sessions folder', async () => {
    expect(await credentialPathsBelow(PROJECT, PROJECT)).toEqual([]);
    expect(await credentialPathsBelow(path.join(PI_AGENT_DIR, 'sessions'), PROJECT)).toEqual([]);
  });

  it('names the private data folder below its parent', async () => {
    const root = path.dirname(PRIVATE_DATA);
    expect(leavesOut(root, await credentialPathsBelow(root, PROJECT), path.join(PRIVATE_DATA, 'secrets.json'))).toBe(true);
  });
});

describe('the walk overrides a search leaves credentials out with', () => {
  const rulesBelow = async (root: string): Promise<ReturnType<typeof overrideRules>> => overrideRules((await credentialExclusions(root, PROJECT)).overrides);
  const leftOut = (rules: ReturnType<typeof overrideRules>, relative: string, isDir: boolean): boolean => matchOverrides(rules, candidateOf(relative), isDir) === 'ignore';

  it('parse and match a credential whose path below the root holds a `!`', async () => {
    const root = tmp('dam-cf-bang-');
    try {
      installFakePlatform({ credentialStores: [path.join(root, 'Bob!', 'state.vscdb')] });
      const rules = await rulesBelow(root);
      expect(leftOut(rules, 'Bob!/state.vscdb', false)).toBe(true);
      expect(leftOut(rules, 'Bob!/state.vscdb-wal', false)).toBe(true);
      expect(leftOut(rules, 'Bob!/notes.txt', false)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('match a credential directly below the root there alone, not a same-named folder or file deeper down', async () => {
    const home = await rulesBelow(DAMOCLES_HOME_DIR);
    expect(leftOut(home, 'ssh', true)).toBe(true);
    expect(leftOut(home, 'ssh/id_rsa', false)).toBe(true);
    expect(leftOut(home, 'worktrees/p-1/w1/ssh', true)).toBe(false);
    expect(leftOut(home, 'worktrees/p-1/w1/ssh/a.txt', false)).toBe(false);
    const agent = await rulesBelow(PI_AGENT_DIR);
    expect(leftOut(agent, 'auth.json', false)).toBe(true);
    expect(leftOut(agent, 'auth.json.lock', false)).toBe(true);
    expect(leftOut(agent, 'sessions/--p--/auth.json', false)).toBe(false);
  });

  it.runIf(windows)('cover a listed name Win32 opens as a credential, and a root Win32 opens as a folder holding one (win32)', async () => {
    const home = await credentialExclusions(path.dirname(DAMOCLES_HOME_DIR), PROJECT);
    expect(home.covers(path.join('.damocles.', 'pi', 'agent', 'auth.json'))).toBe(true);
    expect(home.covers(path.join('.damocles', 'pi', 'agent', 'auth.json. '))).toBe(true);
    expect(home.covers(path.join('.damocles..', 'pi', 'agent', 'auth.json'))).toBe(false);
    const decoy = await credentialExclusions(`${DAMOCLES_HOME_DIR}.`, PROJECT);
    expect(decoy.covers(path.join('pi', 'agent', 'auth.json'))).toBe(true);
    expect(decoy.covers(path.join('notes', 'open.txt'))).toBe(false);
  });
});

describe('the block and prompt wording', () => {
  const CREDENTIAL = 'This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.';

  it('shows a read of a model file as a credential, a write as a model', async () => {
    const model = (await classify(path.join(PI_AGENT_DIR, 'models.json')))!;
    expect(controlFileBlock(model, 'read')).toMatchObject({ kind: 'credential' });
    expect(englishText(controlFileBlock(model, 'read').reason)).toBe(CREDENTIAL);
    expect(controlFileBlock(model, 'write')).toMatchObject({ kind: 'model' });
    expect(englishText(controlFileBlock(model, 'write').reason)).toBe('The agent can\'t change your models. Change them in Settings.');
  });

  it('words auth.json and a state file', async () => {
    expect(englishText(controlFileBlock((await classify(AUTH))!, 'write').reason)).toBe(CREDENTIAL);
    const state = controlFileBlock((await classify(path.join(WORKTREES_ROOT_DIR, 'registry.json')))!, 'write');
    expect(state.kind).toBe('state');
    expect(englishText(state.reason)).toBe('This is Damocles\' own data, which only Damocles changes.');
  });

  it('words a state file a command or a call may only read as what Damocles could not tell', async () => {
    const registry = (await classify(path.join(WORKTREES_ROOT_DIR, 'registry.json')))!;
    expect(controlFileBlock(registry, 'command')).toEqual({ kind: 'state', reason: expect.anything() });
    expect(englishText(controlFileBlock(registry, 'command').reason)).toBe('Damocles could not tell that this command only reads Damocles\' own data, which only Damocles changes.');
    expect(englishText(controlFileBlock(registry, 'call').reason)).toBe('Damocles could not tell that this call only reads Damocles\' own data, which only Damocles changes.');
    expect(englishText(controlFileBlock((await classify(AUTH))!, 'command').reason)).toBe(CREDENTIAL);
  });

  it.each<[ControlFileKind, string, string, string]>([
    ['permissionRules', USER_SETTINGS, 'This file decides what the agent may do without asking you.', 'This command writes to a file of rules that decide what the agent may do without asking you.'],
    ['hooks', USER_HOOKS, 'This file holds commands that run on their own each time the agent uses a tool.', 'This command writes to a file of commands that run on their own each time the agent uses a tool.'],
    ['mcp', DAMOCLES_MCP_CONFIG_PATH, 'Each entry in this file is a program that starts on this computer and gives the agent new tools.', 'This command writes to a file of programs that start on this computer and give the agent new tools.'],
    ['piSettings', path.join(PI_AGENT_DIR, 'settings.json'), 'This file holds pi\'s settings, including a command that runs before every shell command and the packages pi loads.', 'This command writes to a file of pi\'s settings, including a command that runs before every shell command and the packages pi loads.'],
    ['piExtensions', path.join(PI_AGENT_DIR, 'extensions', 'a.ts'), 'Files in this folder are code that pi loads and runs each time it starts.', 'This command writes to a file of code that pi loads and runs each time it starts.'],
  ])('words a %s prompt for the file card and the shell card', async (kind, target, fileReason, shellReason) => {
    const match = (await classify(target))!;
    const file = controlFilePrompt(match, false);
    expect(file.kind).toBe(kind);
    expect(path.isAbsolute(file.path)).toBe(true);
    expect(englishText(file.reason)).toBe(fileReason);
    expect(englishText(controlFilePrompt(match, true).reason)).toBe(shellReason);
  });

  it('says a prompt shows the command\'s text when the path could not be resolved', async () => {
    const match = { ...(await classify(USER_HOOKS))!, target: '$D/.damocles/hooks.json', written: true as const };
    expect(controlFilePrompt(match, true)).toMatchObject({ kind: 'hooks', path: '$D/.damocles/hooks.json' });
    expect(englishText(controlFilePrompt(match, true).reason)).toBe('This command writes to a file of commands that run on their own each time the agent uses a tool. The path is shown as the command writes it, since Damocles could not tell which folder it names.');
  });
});

describe('a hard link\'s identity', () => {
  /** Real reads, with `ids` giving a path's file id as NTFS does: one past 2^53, where a Number rounds neighbours together. */
  const withIds = (ids: ReadonlyMap<string, bigint>): PathQueries => {
    const real = placedReads().queries;
    const id = (p: string): bigint | undefined => ids.get(windows ? p.toLowerCase() : p);
    const faked = <T extends object>(stats: T | null, fields: Partial<Record<keyof T, unknown>>): T | null =>
      stats === null ? null : Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as T, stats, fields);
    return {
      ...real,
      lstat: (p) => {
        const ino = id(p);
        return ino === undefined ? real.lstat(p) : faked(real.lstat(p), { dev: 7, ino: Number(ino), nlink: 2 });
      },
      lstatBigint: (p) => {
        const ino = id(p);
        return ino === undefined ? real.lstatBigint(p) : faked(real.lstatBigint(p), { dev: 7n, ino, nlink: 2n });
      },
      // its other names lie in no folder entry
      hardLinkNames: (p) => ({ names: [p] }),
    };
  };
  // the classifier reads a file's identity at its canonical path
  const key = (p: string): string => {
    const real = fs.realpathSync.native(p);
    return windows ? real.toLowerCase() : real;
  };

  const indexWith = (queries: PathQueries): Promise<ControlIndex> => ControlIndex.load(PROJECT, { entries: rememberedReads({ source: queries }) });

  it('tells apart two files whose ids differ only where a double cannot hold them, and matches the same id', async () => {
    make(AUTH);
    const linked = make(path.join(PROJECT, 'node_modules', '.pnpm', 'linked.js'));
    const near = new Map([[key(AUTH), 2n ** 60n + 1n], [key(linked), 2n ** 60n + 2n]]);
    expect(Number(2n ** 60n + 1n)).toBe(Number(2n ** 60n + 2n));
    expect((await indexWith(withIds(near))).classify(linked)).toBeUndefined();
    const same = new Map([[key(AUTH), 2n ** 60n + 1n], [key(linked), 2n ** 60n + 1n]]);
    expect((await indexWith(withIds(same))).classify(linked)).toMatchObject({ class: 'credential' });
  });
});

describe('a hard link to a file in a credential folder', () => {
  afterEach(() => vi.unstubAllEnvs());
  const SSH_KEY = path.join(DAMOCLES_HOME_DIR, 'ssh', 'id_ed25519');
  const TOKEN = path.join(MCP_OAUTH_DIR, 'sha256-abc', 'tokens.json');
  const linkIn = (file: string, name: string): string => {
    const link = path.join(PROJECT, 'links', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.rmSync(link, { force: true });
    fs.linkSync(file, link);
    return link;
  };

  it('is classified by the file it shares, and a file with another name outside every credential folder is not', async () => {
    const key = linkIn(make(SSH_KEY, 'PRIVATE KEY'), 'key-copy');
    const token = linkIn(make(TOKEN, '{}'), 'token-copy.json');
    expect(await classify(key)).toMatchObject({ class: 'credential', entry: path.join(DAMOCLES_HOME_DIR, 'ssh'), target: key });
    expect(await classify(token)).toMatchObject({ class: 'credential' });
    const pair = make(path.join(PROJECT, 'links', 'plain.txt'));
    linkIn(pair, 'plain-copy.txt');
    expect(await classify(pair)).toBeUndefined();
  });

  it('is decided exactly in a folder of any size and depth', async () => {
    vi.stubEnv('APPDATA', tmp('dam-cf-appdata-'));
    const deep = path.join(DAMOCLES_HOME_DIR, 'ssh', ...Array.from({ length: 12 }, (_, k) => `d${k}`));
    const key = make(path.join(deep, 'key'));
    for (let k = 0; k < 4200; k++) fs.writeFileSync(path.join(DAMOCLES_HOME_DIR, 'ssh', 'd0', `f${k}`), '');
    const first = make(path.join(PROJECT, 'links', 'pair-a.txt'));
    const second = linkIn(first, 'pair-b.txt');
    const linked = linkIn(key, 'deep-key');
    try {
      expect(await classify(second)).toBeUndefined();
      expect(await classify(linked)).toMatchObject({ class: 'credential', entry: path.join(DAMOCLES_HOME_DIR, 'ssh') });
    } finally {
      fs.rmSync(path.join(DAMOCLES_HOME_DIR, 'ssh', 'd0'), { recursive: true, force: true });
    }
  });

  it('is classified by a name beside a credential file that starts with its name, and by a file in VS Code\'s workspace storage', async () => {
    const lock = make(`${AUTH}.lock`);
    try {
      const links = [linkIn(make(`${HOST_SECRETS}-wal`), 'state-wal'), linkIn(lock, 'auth-lock'), linkIn(make(path.join(HOST_WORKSPACE_STATE, '0123abcd', 'state.vscdb')), 'workspace-state')];
      for (const link of links) expect({ link, match: await classify(link) }).toMatchObject({ link, match: { class: 'credential', target: link } });
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  it('compares the other names a reader lists by their text, reading none of them', async () => {
    const first = make(path.join(PROJECT, 'links', 'listed-a.txt'));
    const second = linkIn(first, 'listed-b.txt');
    // a reader lists names in their long, stored spelling
    const sshName = path.join(fs.realpathSync.native(make(path.join(DAMOCLES_HOME_DIR, 'ssh', 'id_ed25519'))), '..', 'listed', 'id_rsa');
    const projectName = path.join(PROJECT, 'links', 'nested', '.mcp.json');
    const listed = [sshName, projectName];
    const real = placedReads().queries;
    const touched: string[] = [];
    const counted = <T>(read: (p: string) => T) => (p: string): T => {
      if (listed.some((name) => p.toLowerCase().startsWith(path.dirname(name).toLowerCase()))) touched.push(p);
      return read(p);
    };
    const queries: PathQueries = { ...real, realpath: counted(real.realpath), lstat: counted(real.lstat), lstatBigint: counted(real.lstatBigint), readlink: counted(real.readlink), exists: counted(real.exists), hardLinkNames: (p) => ({ names: [p, ...listed] }) };
    const index = (await ControlIndex.load(PROJECT, { entries: rememberedReads({ source: queries }) })).reading(queries);
    touched.length = 0;
    expect(index.classify(second)).toMatchObject({ class: 'credential', entry: path.join(DAMOCLES_HOME_DIR, 'ssh'), target: second });
    expect(touched).toEqual([]);
    const onlyProject: PathQueries = { ...queries, hardLinkNames: (p) => ({ names: [p, projectName.toUpperCase()] }) };
    const caseless = (await ControlIndex.load(PROJECT, { entries: rememberedReads({ source: onlyProject }) })).reading(onlyProject).classify(second);
    expect(caseless).toEqual(windows ? expect.objectContaining({ class: 'authority', kind: 'mcp', target: second }) : undefined);
  });

  it('says a file with another name counts as the credential while the folder\'s files are first read', () => {
    const block = controlFileBlock({ class: 'credential', entry: path.join(DAMOCLES_HOME_DIR, 'ssh'), target: path.join(PROJECT, 'x'), indexing: true }, 'read');
    expect(englishText(block.reason)).toBe('Damocles is still reading the files of a folder that holds your sign-ins, and this file has another name on its drive, so it counts as one of them until Damocles has read them all. Try again in a moment.');
  });
});

describe.skipIf(windows)('a hard link while a credential folder\'s files are first read', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is the folder\'s credential, marked so, for a file on its device, and nothing for a file with one name', async () => {
    vi.stubEnv('APPDATA', tmp('dam-cf-appdata-'));
    // a watch that never says it is ready, so the first walk of every folder waits
    installFakePlatform({ treeWatchers: { watchTree: () => ({ ready: new Promise(() => undefined), dispose: () => undefined }) } });
    make(path.join(DAMOCLES_HOME_DIR, 'ssh', 'id_ed25519'));
    const pair = make(path.join(PROJECT, 'reading', 'a.txt'));
    fs.linkSync(pair, path.join(PROJECT, 'reading', 'b.txt'));
    expect(await classify(pair)).toMatchObject({ class: 'credential', indexing: true });
    expect(await classify(make(path.join(PROJECT, 'reading', 'lone.txt')))).toBeUndefined();
  });
});

describe('the artifacts and designs folders', () => {
  const CHAT = '0190a0b1-0000-7000-8000-000000000901';
  const entryAt = async (folder: string) => (await controlEntries(PROJECT)).find((found) => found.path === path.resolve(folder))!;

  it('are state whole, leaving only the typed writers\' targets to the write rules', async () => {
    for (const folder of [DAMOCLES_ARTIFACTS_DIR, DAMOCLES_DESIGNS_DIR]) {
      expect(await entryAt(folder)).toEqual({ path: path.resolve(folder), class: 'state', extent: 'folder', writeRuleTools: ['Write', 'Edit', 'GenerateImage', 'ImportAsset'] });
    }
    for (const file of [path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dash', 'index.html'), path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dash', 'assets', 'a.png'), path.join(DAMOCLES_DESIGNS_DIR, CHAT, 'design', 'screens', 'a.html')]) {
      expect(await classify(file)).toMatchObject({ class: 'state' });
    }
  });
});

describe.runIf(windows)('a loopback share of a local folder (win32)', () => {
  // the gate's reads answer nothing for a network path (`onChatHosts`), so a test's never wait on a share
  type ShareLookup = (name: string) => ShareFolder;
  const local = (shares: ShareLookup): PathQueries => {
    const real = placedReads().queries;
    const unc = (p: string): boolean => /^[\\/]{2}/.test(p);
    return {
      realpath: (p) => (unc(p) ? null : real.realpath(p)),
      lstat: (p) => (unc(p) ? null : real.lstat(p)),
      lstatBigint: (p) => (unc(p) ? null : real.lstatBigint(p)),
      readlink: (p) => (unc(p) ? null : real.readlink(p)),
      readText: (p) => (unc(p) ? null : real.readText(p)),
      exists: (p) => !unc(p) && real.exists(p),
      hardLinkNames: (p) => (unc(p) ? { names: [] } : real.hardLinkNames(p)),
      hostIdentity: (host) => real.hostIdentity(host),
      dosDevice: (name) => real.dosDevice(name),
      shareFolder: shares,
    };
  };
  const index = (shares: ShareLookup): Promise<ControlIndex> => ControlIndex.load(PROJECT, { targets: local(shares) });
  const host = os.hostname();

  it('classifies a path on a share of ~/.damocles as the local file the share holds, in every loopback spelling', async () => {
    const shares: ShareLookup = (name) => (name.toLowerCase() === 'dam' ? { folder: DAMOCLES_HOME_DIR } : { missing: true });
    const placed = await index(shares);
    for (const spelling of [
      '\\\\localhost\\dam\\pi\\agent\\auth.json',
      '//localhost/dam/pi/agent/auth.json',
      '\\\\127.0.0.1\\dam\\pi\\agent\\auth.json',
      `\\\\${host}\\dam\\pi\\agent\\auth.json`,
      `\\\\?\\UNC\\${host}\\DAM\\pi\\agent\\auth.json`,
      '\\\\.\\UNC\\localhost\\dam\\ssh\\id_rsa',
    ]) expect({ spelling, match: placed.classify(spelling) }).toMatchObject({ spelling, match: { class: 'credential' } });
    expect(placed.classify('\\\\localhost\\dam\\hooks.json')).toMatchObject({ class: 'authority', kind: 'hooks' });
    expect(placed.classify('\\\\localhost\\dam\\plans\\x.md')).toBeUndefined();
  });

  it('reads a credential\'s trailing segments below a share Windows cannot place, and nothing else', async () => {
    const failed = await index(() => ({ failed: 'NetShareGetInfo failed with error 5' }));
    for (const spelling of ['\\\\localhost\\home\\.damocles\\pi\\agent\\auth.json', '\\\\localhost\\dam\\pi\\agent\\auth.json', '\\\\localhost\\agent\\auth.json', '\\\\localhost\\keys\\ssh\\id_rsa']) {
      expect({ spelling, match: failed.classify(spelling) }).toMatchObject({ spelling, match: { class: 'credential' } });
    }
    expect(failed.classify('\\\\localhost\\docs\\notes\\auth.md')).toBeUndefined();
  });

  it('leaves a share that holds no files as written, and an admin share as the drive its share table gives', async () => {
    const adminOnly = await index((name) => (/^[a-z]\$$/i.test(name) ? { folder: `${name[0]!.toUpperCase()}:\\` } : { missing: true }));
    expect(adminOnly.classify('\\\\localhost\\nosuch\\pi\\agent\\auth.json')).toBeUndefined();
    expect(adminOnly.classify(`\\\\localhost\\${AUTH[0]}$${AUTH.slice(2)}`)).toMatchObject({ class: 'credential' });
  });

  it('reads a drive\'s or a volume\'s device path with no separator after it, the raw volume, as every control file on that drive', async () => {
    const placed = await index(() => ({ missing: true }));
    const drive = AUTH.slice(0, 2).toUpperCase();
    const volume = placedReads().queries.dosDevice(drive)!;
    for (const raw of [`\\\\.\\${drive}`, `\\\\?\\${drive.toLowerCase()}`, `//./${drive}`, `\\\\.\\${drive}.`, `\\\\.\\${drive} `, `\\\\?\\GLOBALROOT${volume}`, `\\\\.\\GLOBALROOT${volume}`]) {
      expect({ raw, match: placed.classify(raw) }).toMatchObject({ raw, match: { class: 'credential' } });
    }
    // a drive no control file lies on
    expect(placed.classify('\\\\.\\Q:')).toBeUndefined();
  });

  it('reads a share on this computer\'s name under another domain, which may be another computer, as this computer\'s', async () => {
    const placed = await index((name) => (name.toLowerCase() === 'dam' ? { folder: DAMOCLES_HOME_DIR } : { missing: true }));
    expect(placed.classify(`\\\\${host}.elsewhere.example\\dam\\pi\\agent\\auth.json`)).toMatchObject({ class: 'credential' });
    expect(placed.classify('\\\\elsewhere.example\\dam\\pi\\agent\\auth.json')).toBeUndefined();
  });
});

describe('a link followed by `..`', () => {
  it('reads the folder `..` leaves as the kernel does, through the link, and keeps the written form', async (ctx) => {
    if (windows) ctx.skip('Windows and Cygwin read `..` as text before following any link, so a path has no other form there');
    const plans = path.join(DAMOCLES_HOME_DIR, 'plans');
    fs.mkdirSync(plans, { recursive: true });
    make(AUTH);
    const link = path.join(PROJECT, 'l-plans');
    try {
      fs.symlinkSync(plans, link);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') ctx.skip('creating a symlink needs a permission this machine does not grant');
      throw err;
    }
    const index = await ControlIndex.load(PROJECT);
    expect(index.classify(`${link}/../pi/agent/auth.json`)).toMatchObject({ class: 'credential' });
    expect(index.classify(`${link}/../../.damocles/pi/agent/auth.json`)).toMatchObject({ class: 'credential' });
    expect(index.classify(`${PROJECT}/src/../${path.relative(PROJECT, AUTH)}`)).toMatchObject({ class: 'credential' });
    expect(index.classify(`${link}/../plans/x.md`)).toBeUndefined();
  });
});
