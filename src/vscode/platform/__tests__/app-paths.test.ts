import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { ExtensionMode } from 'vscode';
import { EXTENSION_BUNDLES } from '../../../../esbuild.config.ts';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createVsCodeAppPaths } from '../app-paths';
import { createVsCodePlatform } from '../index';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const EXT = path.join(REPO_ROOT, 'fixture-extension-root');

describe('VS Code AppPaths resolves the paths the extension used before AppPaths existed', () => {
  const paths = createVsCodeAppPaths(EXT);

  it('roots resources and unpacked files at the extension directory', () => {
    expect(paths.resourceRoot).toBe(EXT);
    expect(paths.unpackedRoot).toBe(EXT);
  });

  it('compass worker: compass/index.ts joined extensionPath, dist, compass-worker.js', () => {
    expect(paths.workerEntry('compass')).toBe(path.join(EXT, 'dist', 'compass-worker.js'));
  });

  it('usage stats worker: chat-panel/index.ts joined extensionUri.fsPath, dist, usage-stats-worker.js', () => {
    expect(paths.workerEntry('usageStats')).toBe(path.join(EXT, 'dist', 'usage-stats-worker.js'));
  });

  it('process launcher worker: dist/process-launcher-worker.js beside the extension bundle', () => {
    expect(paths.workerEntry('processLauncher')).toBe(path.join(EXT, 'dist', 'process-launcher-worker.js'));
  });

  it('memory integrity worker: dist/memory-integrity-worker.js beside the extension bundle', () => {
    expect(paths.workerEntry('memoryIntegrity')).toBe(path.join(EXT, 'dist', 'memory-integrity-worker.js'));
  });

  it('session meta index worker: dist/session-meta-index-worker.js beside the extension bundle', () => {
    expect(paths.workerEntry('sessionMetaIndex')).toBe(path.join(EXT, 'dist', 'session-meta-index-worker.js'));
  });

  it('voice extract worker: dist/voice-extract-worker.js beside the extension bundle', () => {
    expect(paths.workerEntry('voiceExtract')).toBe(path.join(EXT, 'dist', 'voice-extract-worker.js'));
  });

  it('diff worker: dist/diff-worker.js beside the extension bundle', () => {
    expect(paths.workerEntry('diff')).toBe(path.join(EXT, 'dist', 'diff-worker.js'));
  });

  it('sentinel: the sibling of dist/extension.cjs when packaged, and <repo>/dist/sentinel.js from source', () => {
    const packagedDirname = path.join(EXT, 'dist');
    expect(paths.workerEntry('sentinel')).toBe(path.join(packagedDirname, 'sentinel.js'));
    const sourceDirname = path.join(REPO_ROOT, 'src', 'extension', 'pi-session', 'tools');
    expect(createVsCodeAppPaths(REPO_ROOT).workerEntry('sentinel')).toBe(
      path.join(sourceDirname, '..', '..', '..', '..', 'dist', 'sentinel.js'),
    );
  });

  it('every worker entry is an outfile esbuild.config.ts writes', () => {
    const outfiles = EXTENSION_BUNDLES.map((bundle) => bundle.outfile);
    for (const name of ['compass', 'usageStats', 'sentinel', 'processLauncher', 'memoryIntegrity', 'sessionMetaIndex', 'voiceExtract', 'diff'] as const) {
      expect(outfiles).toContain(path.relative(EXT, paths.workerEntry(name)).split(path.sep).join('/'));
    }
  });

  it('createVsCodePlatform roots AppPaths at context.extensionUri.fsPath', () => {
    const context = {
      extensionUri: { fsPath: EXT },
      globalStorageUri: { fsPath: path.join(REPO_ROOT, 'fixture-user-data', 'User', 'globalStorage', 'damocles.damocles') },
      subscriptions: [],
      secrets: {},
      globalState: {},
      workspaceState: {},
      extension: { packageJSON: { version: '9.9.9' } },
    } as unknown as vscode.ExtensionContext;
    expect(createVsCodePlatform(context).paths.workerEntry('compass')).toBe(paths.workerEntry('compass'));
  });

  it('names the extension folder as a program folder only when installed, since a development host runs from a project', () => {
    expect(createVsCodeAppPaths(EXT, undefined, true).programFolders).toEqual([EXT]);
    expect(paths.programFolders).toBeUndefined();
  });

  it('createVsCodePlatform names the extension folder as a program folder in Production mode alone', () => {
    const contextIn = (extensionMode: number): vscode.ExtensionContext => ({
      extensionUri: { fsPath: EXT },
      globalStorageUri: { fsPath: path.join(REPO_ROOT, 'fixture-user-data', 'User', 'globalStorage', 'damocles.damocles') },
      extensionMode,
      subscriptions: [],
      secrets: {},
      globalState: {},
      workspaceState: {},
      extension: { packageJSON: { version: '9.9.9' } },
    }) as unknown as vscode.ExtensionContext;
    expect(createVsCodePlatform(contextIn(ExtensionMode.Production)).paths.programFolders).toEqual([EXT]);
    expect(createVsCodePlatform(contextIn(ExtensionMode.Development)).paths.programFolders).toBeUndefined();
    expect(createVsCodePlatform(contextIn(ExtensionMode.Test)).paths.programFolders).toBeUndefined();
  });

  it('the fake platform resolves the same layout for the same root', () => {
    const fake = createFakePlatform({ appRoot: EXT }).paths;
    for (const name of ['compass', 'usageStats', 'sentinel', 'processLauncher', 'memoryIntegrity', 'sessionMetaIndex', 'voiceExtract', 'diff'] as const) {
      expect(fake.workerEntry(name)).toBe(paths.workerEntry(name));
    }
    expect([fake.resourceRoot, fake.unpackedRoot]).toEqual([paths.resourceRoot, paths.unpackedRoot]);
  });
});

describe('VS Code names the settings files that can hold damocles.permissionMode and damocles.dangerouslySkipPermissions', () => {
  const data = path.join(REPO_ROOT, 'fixture-user-data');
  const folder = path.join(REPO_ROOT, 'fixture-folder');
  const files = (globalStorage: string, workspaceFile?: string) =>
    createVsCodeAppPaths(EXT, { globalStorage, workspaceFile: () => workspaceFile }).hostPermissionSettings!(folder);

  it('the user, profile and machine settings, the untitled workspaces and the folder settings of the default profile', () => {
    expect(files(path.join(data, 'User', 'globalStorage', 'damocles.damocles'))).toEqual([
      path.join(data, 'User', 'settings.json'),
      path.join(data, 'User', 'profiles'),
      path.join(data, 'Machine', 'settings.json'),
      path.join(data, 'Workspaces'),
      path.join(folder, '.vscode', 'settings.json'),
    ]);
  });

  it('the same files for a profile, whose global storage lies under User/profiles/<id>, and the open workspace file', () => {
    const workspace = path.join(REPO_ROOT, 'fixture.code-workspace');
    expect(files(path.join(data, 'User', 'profiles', '-1a2b', 'globalStorage', 'damocles.damocles'), workspace)).toEqual([
      path.join(data, 'User', 'settings.json'),
      path.join(data, 'User', 'profiles'),
      path.join(data, 'Machine', 'settings.json'),
      path.join(data, 'Workspaces'),
      path.join(folder, '.vscode', 'settings.json'),
      workspace,
    ]);
  });
});

describe('VS Code names the stores its SecretStorage and extension state live in', () => {
  const data = path.join(REPO_ROOT, 'fixture-user-data');
  const stores = (globalStorage: string) => {
    const paths = createVsCodeAppPaths(EXT, { globalStorage, workspaceFile: () => undefined });
    return { files: paths.credentialStores, folders: paths.credentialFolders };
  };

  it('the global state database and the key that decrypts the secrets, each with the names beside it, and every folder\'s state whole', () => {
    expect(stores(path.join(data, 'User', 'globalStorage', 'damocles.damocles'))).toEqual({
      files: [path.join(data, 'User', 'globalStorage', 'state.vscdb'), path.join(data, 'Local State')],
      folders: [path.join(data, 'User', 'workspaceStorage')],
    });
  });

  it('the profile\'s own global state database too', () => {
    expect(stores(path.join(data, 'User', 'profiles', '-1a2b', 'globalStorage', 'damocles.damocles'))).toEqual({
      files: [path.join(data, 'User', 'globalStorage', 'state.vscdb'), path.join(data, 'Local State'), path.join(data, 'User', 'profiles', '-1a2b', 'globalStorage', 'state.vscdb')],
      folders: [path.join(data, 'User', 'workspaceStorage')],
    });
  });

  it('the stores of the folder that stands for User where no folder of that name lies above the global storage', () => {
    const standIn = path.join(data, 'portable-user');
    expect(stores(path.join(standIn, 'globalStorage', 'damocles.damocles'))).toEqual({
      files: [path.join(standIn, 'globalStorage', 'state.vscdb'), path.join(data, 'Local State')],
      folders: [path.join(standIn, 'workspaceStorage')],
    });
  });

  it('none without the settings locations', () => {
    expect(createVsCodeAppPaths(EXT).credentialStores).toBeUndefined();
    expect(createVsCodeAppPaths(EXT).credentialFolders).toBeUndefined();
  });
});
