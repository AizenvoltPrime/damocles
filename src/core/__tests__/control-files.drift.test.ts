import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import * as paths from '../paths';
import * as mcpPaths from '../pi-session/mcp/paths';
import * as checkpointPaths from '../pi-session/checkpoints/resolver';
import * as sessionLease from '../pi-session/session-store/session-lease';
import { daemonTokenFiles, runPaths, serverDirIn } from '../server-folder';
import { findNpm, npmConfigFiles } from '../npm-config-files';
import * as mcpImport from '../chat-panel/settings-manager/managers/mcp-config-import';
import { CHECKPOINT_PATHS_EXPORT_MARKS, controlEntries, MCP_PATHS_EXPORT_MARKS, PATHS_EXPORT_MARKS, SESSION_LEASE_EXPORT_MARKS, type ControlClass } from '../control-files';
import { classifyControlPath } from '../../__mocks__/control-file-probes';
import { loadPermissionsByPriority, permissionRuleSources, type RuleFileRecords } from '../permission-handler/permission-settings';
import { HooksConfigService, projectHooksPath, userHooksPath } from '../pi-session/hooks/config';
import { PI_AGENT_DIR } from '../pi-session/agent-dir';
import { authFilePath } from '../pi-session/auth-file';
import { legacyBaseDir as mcpOAuthFilesDir } from '../pi-session/mcp/mcp-auth';
import { localProfileDir, remoteProfilesDir } from '../browser/profile-dirs';
import { MEMORY_OUTBOX_DIR } from '../memory/memory-outbox';
import { memoryDatabaseFiles } from '../memory/database';
import { injectionDatabaseDir } from '../memory/injection-database';
import { compassIndexRoot } from '../compass-index-removal';
import { DEFAULT_RUNTIME_DIR } from '../voice/runtime-dir';
import { personalConfigRoot } from '../worktrees/personal-config';
import { REGISTRY_FILE } from '../worktrees/registry';
import {
  legacySubagentsDirIn,
  piExtensionsDirIn,
  piModelsAppliedPathIn,
  piModelsAppliedRemotePathIn,
  piModelsPathIn,
  piModelsSidecarPathIn,
  piModelsStorePathIn,
  piPackageDirsIn,
  piProjectConfigDir,
  piSettingsPathIn,
  sessionLeaseDirIn,
  sessionsRootIn,
} from '../pi-session/session-store/session-file-path';
import { getPiCodingAgent, initPiLoader } from '../pi-session/pi-loader';
import { shellToolEnv } from '../pi-session/tools/powershell-tool';
import { getDefaultRuntimePaths } from '../voice/runtime';
import { piBinDir } from '../pi-session/pi-bin-dir';
import { platform } from '../platform-host';
import { createFakePlatform, installFakePlatform } from '../../__mocks__/fake-platform';
import { REPO_ROOT } from '../../__mocks__/source-tree';
import type { McpServerSource } from '../../shared/types/mcp';
import type { ControlFileKind } from '../../shared/types/permissions';
import { DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME, desktopLogsIn, electronUserData } from '../../shared/desktop-user-data';
import { VS_CODE_APP_NAMES, vsCodeSecretStoresIn } from '../../shared/vscode-user-data';

// Every config file a reader checks before it reads it, so a file a reader adds later shows up here unclassified.
const checked = vi.hoisted(() => new Set<string>());
vi.mock('../config/local-config-path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/local-config-path')>();
  return {
    ...actual,
    checkConfigPath: (baseFolder: string, file: string) => { checked.add(file); return actual.checkConfigPath(baseFolder, file); },
    checkConfigPathSync: (baseFolder: string, file: string, answers?: Parameters<typeof actual.checkConfigPathSync>[2]) => { checked.add(file); return actual.checkConfigPathSync(baseFolder, file, answers); },
  };
});

const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cf-drift-')));
afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));
beforeAll(async () => {
  await initPiLoader();
});

/** The files a reader checked while `read` ran. */
async function readerFiles(read: () => Promise<unknown> | unknown): Promise<string[]> {
  checked.clear();
  await read();
  return [...checked];
}

type Callable = (...args: readonly unknown[]) => unknown;

/**
 * Every export of `module` is marked, and each string export, and each function export `argsOf` gives arguments for,
 * classifies as its mark says; an export that gives no absolute path must be marked ordinary.
 */
async function expectMarks(module: object, marks: Readonly<Record<string, string>>, argsOf: (name: string, fn: Callable) => readonly unknown[] | undefined): Promise<void> {
  expect(Object.keys(marks).sort()).toEqual(Object.keys(module).sort());
  for (const [name, value] of Object.entries(module)) {
    const args = typeof value === 'function' ? argsOf(name, value as Callable) : undefined;
    const given: unknown = typeof value === 'string' ? value : args === undefined ? undefined : await (value as Callable)(...args);
    const found = typeof given === 'string' && path.isAbsolute(given) ? (await classifyControlPath(given, PROJECT))?.class ?? 'ordinary' : 'ordinary';
    expect({ name, class: found }).toEqual({ name, class: marks[name] });
  }
}

describe('src/core/paths.ts', () => {
  it('classifies each export as its mark says, a function called with DAMOCLES_HOME_DIR for each argument', async () => {
    await expectMarks(paths, PATHS_EXPORT_MARKS, (_name, fn) => Array.from({ length: fn.length }, () => paths.DAMOCLES_HOME_DIR));
  });
});

describe('the path modules of MCP, checkpoints and session leases', () => {
  // a path function marked with a class, called as its callers call it
  const calls: Readonly<Record<string, readonly unknown[]>> = {
    getCheckpointsBaseDir: [],
    getFolderReposBaseDir: [],
    getWorkspaceCheckpointDir: [path.join(PI_AGENT_DIR, 'sessions', '--c--p--')],
    getRepoDir: [path.join(PI_AGENT_DIR, 'sessions', '--c--p--', '2025_s1.jsonl')],
    getFolderRepoDir: ['0123456789abcdef'],
    sessionLeasePath: ['0193a7c4-1d2e-7f00-8000-000000000001'],
  };
  const argsOf = (name: string): readonly unknown[] | undefined => calls[name];

  it('pi-session/mcp/paths.ts', async () => {
    await expectMarks(mcpPaths, MCP_PATHS_EXPORT_MARKS, argsOf);
  });

  it('pi-session/checkpoints/resolver.ts', async () => {
    await expectMarks(checkpointPaths, CHECKPOINT_PATHS_EXPORT_MARKS, argsOf);
  });

  it('pi-session/session-store/session-lease.ts', async () => {
    await expectMarks(sessionLease, SESSION_LEASE_EXPORT_MARKS, argsOf);
  });
});

describe('the readers\' own files are authority files of their kind', () => {
  const expectKind = async (files: readonly string[], kind: ControlFileKind): Promise<void> => {
    for (const file of files) expect({ file, match: await classifyControlPath(file, PROJECT) }).toMatchObject({ file, match: { class: 'authority', kind } });
  };

  it('every settings file the permission rules are read from', async () => {
    const files = await readerFiles(() => loadPermissionsByPriority({ path: PROJECT, personalFiles: true }, new Map() as RuleFileRecords));
    expect(files.length).toBeGreaterThanOrEqual(8);
    await expectKind(files, 'permissionRules');
  });

  it('both hooks.json files', async () => {
    const fake = createFakePlatform({ trusted: true });
    let service: HooksConfigService | undefined;
    const files = await readerFiles(() => { service = new HooksConfigService(PROJECT, fake.trust, fake.fileWatchers); });
    service?.dispose();
    expect(files.length).toBe(2);
    await expectKind(files, 'hooks');
  });

  it('every user MCP config source', async () => {
    const files = await readerFiles(() => mcpImport.readGlobalMcpSources([PROJECT]));
    expect(files.length).toBeGreaterThanOrEqual(4);
    await expectKind(files, 'mcp');
  });

  it('the file of every MCP source', async () => {
    const home = os.homedir();
    // typed by the full union, so a new source fails to compile until it names its file
    const fileOf: Record<McpServerSource, string | null> = {
      relayed: null,
      workspace: path.join(PROJECT, '.mcp.json'),
      damocles: mcpImport.DAMOCLES_MCP_CONFIG_PATH,
      'damocles-local': mcpImport.localMcpConfigPath(PROJECT),
      claude: path.join(home, '.claude.json'),
      'claude-local': path.join(home, '.claude.json'),
      codex: mcpImport.CODEX_CONFIG_PATH,
      pi: mcpImport.PI_MCP_CONFIG_PATH,
      'pi-project': mcpImport.piProjectMcpConfigPath(PROJECT),
    };
    expect(Object.keys(fileOf).sort()).toEqual(Object.keys(mcpImport.READONLY_BY_SOURCE).sort());
    await expectKind(Object.values(fileOf).filter((file): file is string => file !== null), 'mcp');
  });

  it('every path export of mcp-config-import', async () => {
    const exported = Object.entries(mcpImport).flatMap(([name, value]) => {
      if (typeof value === 'string' && /PATH$/.test(name)) return [value];
      if (typeof value === 'function' && /ConfigPath$/.test(name)) return [(value as (root: string) => string)(PROJECT)];
      return [];
    });
    expect(exported.length).toBeGreaterThanOrEqual(5);
    await expectKind(exported, 'mcp');
  });

  it('pi\'s settings and extensions, user and project', async () => {
    await expectKind([path.join(PI_AGENT_DIR, 'settings.json'), path.join(PROJECT, '.pi', 'settings.json')], 'piSettings');
    await expectKind([path.join(PI_AGENT_DIR, 'extensions', 'a.ts'), path.join(PROJECT, '.pi', 'extensions', 'a.ts')], 'piExtensions');
  });
});

describe('a project\'s own files, by name in any other folder', () => {
  const OTHER = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cf-drift-other-')));
  afterAll(() => fs.rmSync(OTHER, { recursive: true, force: true }));

  /** Each file below PROJECT, moved below OTHER, classifies as it does in PROJECT. */
  const expectSameByName = async (files: readonly string[]): Promise<void> => {
    const below = files.filter((file) => !path.relative(PROJECT, file).startsWith('..'));
    expect(below.length).toBeGreaterThan(0);
    for (const file of below) {
      const own = await classifyControlPath(file, PROJECT);
      expect(own?.class).toBe('authority');
      const moved = path.join(OTHER, path.relative(PROJECT, file));
      expect({ moved, match: await classifyControlPath(moved, PROJECT) }).toMatchObject({ moved, match: { class: own!.class, kind: own!.kind } });
    }
  };

  it('every project file the permission rules, hooks and MCP readers check', async () => {
    const fake = createFakePlatform({ trusted: true });
    let service: HooksConfigService | undefined;
    const files = [
      ...await readerFiles(() => loadPermissionsByPriority({ path: PROJECT, personalFiles: true }, new Map() as RuleFileRecords)),
      ...await readerFiles(() => { service = new HooksConfigService(PROJECT, fake.trust, fake.fileWatchers); }),
      ...await readerFiles(() => mcpImport.readGlobalMcpSources([PROJECT])),
    ];
    service?.dispose();
    await expectSameByName(files);
  });

  it('every project path function of mcp-config-import, pi\'s project files and the host\'s project settings', async () => {
    installFakePlatform({ hostPermissionSettings: (folder) => [path.join(folder, '.vscode', 'settings.json')] });
    const exported = Object.entries(mcpImport).flatMap(([name, value]) => (typeof value === 'function' && /ConfigPath$/.test(name) ? [(value as (root: string) => string)(PROJECT)] : []));
    const pi = piProjectConfigDir(PROJECT);
    await expectSameByName([
      ...exported,
      piSettingsPathIn(pi),
      path.join(piExtensionsDirIn(pi), 'a.ts'),
      ...piPackageDirsIn(pi).map((dir) => path.join(dir, 'p', 'index.js')),
      ...platform().paths.hostPermissionSettings!(PROJECT),
    ]);
  });
});

describe('the folders a shell or Damocles runs programs from', () => {
  it('piBinDir is pi\'s own getBinDir, where pi installs fd and rg, also under PI_CODING_AGENT_DIR', async () => {
    const config = await import(pathToFileURL(path.join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'config.js')).href) as { getBinDir: () => string; ENV_AGENT_DIR: string };
    expect(piBinDir(getPiCodingAgent()!)).toBe(config.getBinDir());
    vi.stubEnv(config.ENV_AGENT_DIR, path.join(PROJECT, 'agent'));
    try {
      expect(piBinDir(getPiCodingAgent()!)).toBe(config.getBinDir());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('every folder shellToolEnv puts on PATH is state', async () => {
    vi.stubEnv('PATH', path.join(PROJECT, 'tools'));
    try {
      const env = shellToolEnv(getPiCodingAgent()!, undefined);
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path')!;
      const added = (env[pathKey] ?? '').split(path.delimiter).filter((folder) => folder !== path.join(PROJECT, 'tools'));
      expect(added.length).toBeGreaterThan(0);
      for (const folder of added) {
        expect({ folder, class: (await classifyControlPath(folder, PROJECT))?.class }).toEqual({ folder, class: 'state' });
        expect({ folder, class: (await classifyControlPath(path.join(folder, 'git.cmd'), PROJECT))?.class }).toEqual({ folder, class: 'state' });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the voice runtime and every program folder the host names are state', async () => {
    const programs = path.join(PROJECT, 'resources');
    installFakePlatform({ programFolders: [programs] });
    const voice = getDefaultRuntimePaths();
    for (const target of [voice.pythonExe, voice.venvDir, voice.modelsDir, path.join(programs, 'bin', 'damocles.cmd'), path.join(serverDirIn(os.homedir()), 'run-x', 'daemon.lock')]) {
      expect({ target, class: (await classifyControlPath(target, PROJECT))?.class }).toEqual({ target, class: 'state' });
    }
  });
});

describe('npm\'s user and global config, as the npm on PATH answers for them', () => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cf-drift-npm-')));
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
  afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  it.each<[string, () => Record<string, string>]>([
    ['its defaults', () => ({})],
    ['NPM_CONFIG_PREFIX', () => ({ NPM_CONFIG_PREFIX: path.join(cwd, 'prefix') })],
    ['NPM_CONFIG_GLOBALCONFIG', () => ({ NPM_CONFIG_GLOBALCONFIG: path.join(cwd, 'global.ini') })],
    ['a user config that sets the prefix', () => {
      const user = path.join(cwd, 'user.ini');
      fs.writeFileSync(user, 'prefix = ~/.npm-global ; a comment\n');
      return { NPM_CONFIG_USERCONFIG: user };
    }],
  ])('holds the files npm itself reads, with %s', async (_label, envOf) => {
    const npm = await findNpm();
    expect(npm).toBeDefined();
    for (const [name, value] of Object.entries(envOf())) vi.stubEnv(name, value);
    // npm writes its logs and update check into its cache, which is the real home's by default
    vi.stubEnv('npm_config_cache', path.join(cwd, 'cache'));
    vi.stubEnv('npm_config_logs_max', '0');
    vi.stubEnv('npm_config_update_notifier', 'false');
    const answer = execSync(`"${npm}" config get userconfig globalconfig`, { cwd, encoding: 'utf8' });
    const read = new Map(answer.trim().split(/\r?\n/).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    const files = (await npmConfigFiles()).map((file) => path.resolve(file));
    expect(files).toEqual(expect.arrayContaining([path.resolve(read.get('userconfig')!), path.resolve(read.get('globalconfig')!)]));
  }, 30_000);
});

describe('PI_AGENT_DIR', () => {
  it.each([
    ['auth.json', 'credential'],
    ['models.json', 'credential'],
    ['models.applied.json', 'credential'],
    ['models.applied.remote.json', 'credential'],
    ['models.damocles.json', 'credential'],
    ['models-store.json', 'state'],
    [path.join('sessions', 'a.jsonl'), 'state'],
    ['settings.json', 'authority'],
    [path.join('extensions', 'a.ts'), 'authority'],
  ])('%s is %s', async (name, cls) => {
    expect((await classifyControlPath(path.join(PI_AGENT_DIR, name), PROJECT))?.class).toBe(cls);
  });
});

/** Both desktop builds' default userData on this computer, as the desktop app would place them. */
const desktopUserDataDefaults = (): string[] => [DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME].map((name) => electronUserData(name, { platform: process.platform, env: process.env, home: os.homedir() }));

interface Source {
  readonly source: string;
  readonly class: ControlClass;
  readonly kind?: ControlFileKind;
  readonly model?: true;
  readonly paths: () => readonly string[] | Promise<readonly string[]>;
}

// Every reader's own function or constant the classes are built from, evaluated as the reader evaluates it.
const SOURCES: readonly Source[] = [
  { source: 'pi-session/auth-file.authFilePath', class: 'credential', paths: () => [authFilePath(PI_AGENT_DIR)] },
  { source: 'session-file-path.piModelsPathIn', class: 'credential', model: true, paths: () => [piModelsPathIn(PI_AGENT_DIR)] },
  { source: 'session-file-path.piModelsAppliedPathIn', class: 'credential', model: true, paths: () => [piModelsAppliedPathIn(PI_AGENT_DIR)] },
  { source: 'session-file-path.piModelsAppliedRemotePathIn', class: 'credential', model: true, paths: () => [piModelsAppliedRemotePathIn(PI_AGENT_DIR)] },
  { source: 'session-file-path.piModelsSidecarPathIn', class: 'credential', model: true, paths: () => [piModelsSidecarPathIn(PI_AGENT_DIR)] },
  { source: 'paths.sshKeyFolderIn', class: 'credential', paths: () => [paths.sshKeyFolderIn(paths.DAMOCLES_HOME_DIR)] },
  { source: 'pi-session/mcp/paths.MCP_OAUTH_DIR', class: 'credential', paths: () => [mcpPaths.MCP_OAUTH_DIR] },
  { source: 'pi-session/mcp/mcp-auth.legacyBaseDir', class: 'credential', paths: () => [mcpOAuthFilesDir()] },
  { source: 'browser/profile-dirs.localProfileDir', class: 'credential', paths: () => [localProfileDir()] },
  { source: 'browser/profile-dirs.remoteProfilesDir', class: 'credential', paths: () => [remoteProfilesDir()] },
  { source: 'platform.paths.privateData.folder', class: 'credential', paths: () => [platform().paths.privateData!.folder] },
  { source: 'platform.paths.privateData.crashDumps', class: 'credential', paths: () => [platform().paths.privateData!.crashDumps!] },
  { source: 'desktop-user-data.electronUserData', class: 'credential', paths: () => desktopUserDataDefaults() },
  {
    source: 'vscode-user-data.vsCodeSecretStoresIn',
    class: 'credential',
    paths: () => VS_CODE_APP_NAMES.flatMap((name) => {
      const { stores, folders } = vsCodeSecretStoresIn(electronUserData(name, { platform: process.platform, env: process.env, home: os.homedir() }));
      return [...stores, ...folders];
    }),
  },
  { source: 'platform.paths.credentialStores', class: 'credential', paths: () => platform().paths.credentialStores! },
  { source: 'platform.paths.credentialFolders', class: 'credential', paths: () => platform().paths.credentialFolders! },
  { source: 'server-folder.daemonTokenFiles', class: 'credential', paths: () => daemonTokenFiles(os.homedir()) },
  { source: 'npm-config-files.npmConfigFiles', class: 'credential', paths: () => npmConfigFiles() },
  { source: 'worktrees/registry.REGISTRY_FILE', class: 'state', paths: () => [path.join(paths.WORKTREES_ROOT_DIR, REGISTRY_FILE)] },
  { source: 'paths.PROJECT_RELOCATIONS_PATH', class: 'state', paths: () => [paths.PROJECT_RELOCATIONS_PATH] },
  { source: 'paths.FOLDER_IDENTITIES_PATH', class: 'state', paths: () => [paths.FOLDER_IDENTITIES_PATH] },
  { source: 'paths.SUBCALL_USAGE_LEDGER_PATH', class: 'state', paths: () => [paths.SUBCALL_USAGE_LEDGER_PATH] },
  { source: 'paths.THEMES_DIR', class: 'state', paths: () => [paths.THEMES_DIR] },
  { source: 'paths.DAMOCLES_ARTIFACTS_DIR', class: 'state', paths: () => [paths.DAMOCLES_ARTIFACTS_DIR] },
  { source: 'paths.DAMOCLES_DESIGNS_DIR', class: 'state', paths: () => [paths.DAMOCLES_DESIGNS_DIR] },
  { source: 'memory/memory-outbox.MEMORY_OUTBOX_DIR', class: 'state', paths: () => [MEMORY_OUTBOX_DIR] },
  { source: 'memory/database.memoryDatabaseFiles', class: 'state', paths: () => memoryDatabaseFiles() },
  { source: 'memory/injection-database.injectionDatabaseDir', class: 'state', paths: () => [injectionDatabaseDir()] },
  { source: 'compass-index-removal.compassIndexRoot', class: 'state', paths: () => [compassIndexRoot()] },
  { source: 'session-file-path.sessionsRootIn', class: 'state', paths: () => [sessionsRootIn(PI_AGENT_DIR)] },
  { source: 'session-file-path.piModelsStorePathIn', class: 'state', paths: () => [piModelsStorePathIn(PI_AGENT_DIR)] },
  { source: 'session-file-path.sessionLeaseDirIn', class: 'state', paths: () => [sessionLeaseDirIn(paths.DAMOCLES_HOME_DIR)] },
  { source: 'session-file-path.legacySubagentsDirIn', class: 'state', paths: () => [legacySubagentsDirIn(paths.DAMOCLES_HOME_DIR)] },
  { source: 'pi-session/checkpoints/resolver.getCheckpointsBaseDir', class: 'state', paths: () => [checkpointPaths.getCheckpointsBaseDir()] },
  { source: 'pi-session/checkpoints/resolver.getFolderReposBaseDir', class: 'state', paths: () => [checkpointPaths.getFolderReposBaseDir()] },
  { source: 'pi-session/mcp/paths.MCP_NPX_CACHE_PATH', class: 'state', paths: () => [mcpPaths.MCP_NPX_CACHE_PATH] },
  { source: 'pi-session/mcp/paths.MCP_PACKAGES_DIR', class: 'state', paths: () => [mcpPaths.MCP_PACKAGES_DIR] },
  { source: 'pi-session/mcp/paths.MCP_METADATA_CACHE_DIR', class: 'state', paths: () => [mcpPaths.MCP_METADATA_CACHE_DIR] },
  { source: 'platform.paths.privateData.logs', class: 'state', paths: () => [platform().paths.privateData!.logs] },
  { source: 'desktop-user-data.desktopLogsIn', class: 'state', paths: () => desktopUserDataDefaults().map(desktopLogsIn) },
  { source: 'pi-session/pi-bin-dir.piBinDir', class: 'state', paths: () => [piBinDir(getPiCodingAgent()!)] },
  { source: 'voice/runtime-dir.DEFAULT_RUNTIME_DIR', class: 'state', paths: () => [DEFAULT_RUNTIME_DIR] },
  { source: 'server-folder.serverDirIn', class: 'state', paths: () => [serverDirIn(os.homedir())] },
  { source: 'platform.paths.programFolders', class: 'state', paths: () => platform().paths.programFolders! },
  { source: 'permission-settings.permissionRuleSources', class: 'authority', kind: 'permissionRules', paths: () => permissionRuleSources({ path: PROJECT, personalFiles: true }).map((source) => source.file) },
  { source: 'platform.paths.hostPermissionSettings', class: 'authority', kind: 'permissionRules', paths: () => platform().paths.hostPermissionSettings!(PROJECT) },
  { source: 'pi-session/hooks/config.userHooksPath', class: 'authority', kind: 'hooks', paths: () => [userHooksPath()] },
  { source: 'pi-session/hooks/config.projectHooksPath', class: 'authority', kind: 'hooks', paths: () => [projectHooksPath(PROJECT), projectHooksPath(personalConfigRoot(PROJECT))] },
  { source: 'mcp-config-import.DAMOCLES_MCP_CONFIG_PATH', class: 'authority', kind: 'mcp', paths: () => [mcpImport.DAMOCLES_MCP_CONFIG_PATH] },
  { source: 'mcp-config-import.CLAUDE_GLOBAL_CONFIG_PATH', class: 'authority', kind: 'mcp', paths: () => [mcpImport.CLAUDE_GLOBAL_CONFIG_PATH] },
  { source: 'mcp-config-import.CLAUDE_DESKTOP_CONFIG_PATH', class: 'authority', kind: 'mcp', paths: () => [mcpImport.CLAUDE_DESKTOP_CONFIG_PATH] },
  { source: 'mcp-config-import.CODEX_CONFIG_PATH', class: 'authority', kind: 'mcp', paths: () => [mcpImport.CODEX_CONFIG_PATH] },
  { source: 'mcp-config-import.PI_MCP_CONFIG_PATH', class: 'authority', kind: 'mcp', paths: () => [mcpImport.PI_MCP_CONFIG_PATH] },
  { source: 'mcp-config-import.workspaceMcpConfigPath', class: 'authority', kind: 'mcp', paths: () => [mcpImport.workspaceMcpConfigPath(PROJECT)] },
  { source: 'mcp-config-import.piProjectMcpConfigPath', class: 'authority', kind: 'mcp', paths: () => [mcpImport.piProjectMcpConfigPath(PROJECT)] },
  { source: 'mcp-config-import.localMcpConfigPath', class: 'authority', kind: 'mcp', paths: () => [mcpImport.localMcpConfigPath(PROJECT)] },
  { source: 'session-file-path.piSettingsPathIn', class: 'authority', kind: 'piSettings', paths: () => [piSettingsPathIn(PI_AGENT_DIR), piSettingsPathIn(piProjectConfigDir(PROJECT))] },
  { source: 'session-file-path.piExtensionsDirIn', class: 'authority', kind: 'piExtensions', paths: () => [piExtensionsDirIn(PI_AGENT_DIR), piExtensionsDirIn(piProjectConfigDir(PROJECT))] },
  { source: 'session-file-path.piPackageDirsIn', class: 'authority', kind: 'piExtensions', paths: () => [...piPackageDirsIn(PI_AGENT_DIR), ...piPackageDirsIn(piProjectConfigDir(PROJECT))] },
];

describe('the reader sources of the control entries', () => {
  const hostData = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cf-drift-host-')));
  const run = runPaths(os.homedir(), '0123456789abcdef');
  beforeAll(() => {
    // a run folder, so daemonTokenFiles names a token
    fs.mkdirSync(run.runDir, { recursive: true });
  });
  afterAll(() => {
    fs.rmSync(hostData, { recursive: true, force: true });
    fs.rmSync(run.runDir, { recursive: true, force: true });
  });
  const installHost = (): void => {
    installFakePlatform({
      privateData: { folder: path.join(hostData, 'userData'), logs: path.join(hostData, 'userData', 'logs'), crashDumps: path.join(hostData, 'crashes') },
      hostPermissionSettings: (folder) => [path.join(hostData, 'User', 'settings.json'), path.join(folder, '.vscode', 'settings.json')],
      programFolders: [path.join(hostData, 'programs')],
      credentialStores: [path.join(hostData, 'User', 'globalStorage', 'state.vscdb'), path.join(hostData, 'Local State')],
      credentialFolders: [path.join(hostData, 'User', 'workspaceStorage')],
    });
  };

  it('names a source for every class and every authority kind', () => {
    expect(new Set(SOURCES.map((source) => source.class))).toEqual(new Set(['credential', 'state', 'authority']));
    const kinds = new Set(SOURCES.flatMap((source) => (source.kind ? [source.kind] : [])));
    expect(kinds).toEqual(new Set<ControlFileKind>(['permissionRules', 'hooks', 'mcp', 'piSettings', 'piExtensions']));
    for (const source of SOURCES) expect(source.kind !== undefined, source.source).toBe(source.class === 'authority');
  });

  it('controlEntries holds each source\'s every path with the source\'s class, kind and model mark', async () => {
    installHost();
    const entries = await controlEntries(PROJECT);
    for (const source of SOURCES) {
      const given = await source.paths();
      expect({ source: source.source, paths: given.length > 0 }).toEqual({ source: source.source, paths: true });
      for (const p of given) {
        const held = entries.filter((entry) => entry.path === path.resolve(p)).map((entry) => ({ class: entry.class, kind: entry.kind, model: entry.model }));
        expect({ source: source.source, path: p, held }).toMatchObject({ source: source.source, path: p, held: expect.arrayContaining([{ class: source.class, kind: source.kind, model: source.model }]) });
      }
    }
  });

  it('every entry of controlEntries comes from a source here', async () => {
    installHost();
    const sourced = new Set((await Promise.all(SOURCES.map(async (source) => (await source.paths()).map((p) => `${source.class}:${path.resolve(p)}`)))).flat());
    for (const entry of await controlEntries(PROJECT)) expect(sourced.has(`${entry.class}:${entry.path}`), entry.path).toBe(true);
  });
});
