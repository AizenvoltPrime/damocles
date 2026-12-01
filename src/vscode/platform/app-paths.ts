import * as path from 'path';
import type { AppPaths, WorkerName } from '../../platform/app-paths';

const WORKER_BUNDLES: Readonly<Record<WorkerName, string>> = {
  compass: 'compass-worker.js',
  usageStats: 'usage-stats-worker.js',
  sentinel: 'sentinel.js',
  processLauncher: 'process-launcher-worker.js',
  memoryIntegrity: 'memory-integrity-worker.js',
  sessionMetaIndex: 'session-meta-index-worker.js',
  voiceExtract: 'voice-extract-worker.js',
  walkChild: 'walk-child.js',
  diff: 'diff-worker.js',
};

/** Where VS Code keeps the settings files that can hold damocles.permissionMode and damocles.dangerouslySkipPermissions, and its secret stores. */
export interface VsCodeSettingsLocations {
  // the extension's globalStorageUri folder, <user data>/User/globalStorage/<extension id>
  readonly globalStorage: string;
  // the open .code-workspace file on disk, read per call; undefined for a folder window
  workspaceFile(): string | undefined;
}

// Worker bundle names must match the esbuild.config.ts outfiles under dist/.
// `installed`: an installed extension, whose folder holds the programs Damocles runs; a development host's folder is a project.
export function createVsCodeAppPaths(extensionPath: string, settings?: VsCodeSettingsLocations, installed = false): AppPaths {
  return {
    resourceRoot: extensionPath,
    unpackedRoot: extensionPath,
    workerEntry: (name) => path.join(extensionPath, 'dist', WORKER_BUNDLES[name]),
    ...(settings === undefined ? {} : {
      hostPermissionSettings: (folder: string) => vsCodePermissionSettings(settings, folder),
      credentialStores: vsCodeSecretStores(settings),
    }),
    ...(installed ? { programFolders: [extensionPath] } : {}),
  };
}

/**
 * The user settings file and every profile's (`User/profiles/<id>/settings.json`), a remote server's machine settings
 * (`<user data>/Machine/settings.json`), every untitled multi-root workspace (`<user data>/Workspaces/<id>/workspace.json`),
 * the folder's `.vscode/settings.json` and the open workspace file.
 */
function vsCodePermissionSettings(settings: VsCodeSettingsLocations, folder: string): string[] {
  // globalStorage lies under User/globalStorage, or under User/profiles/<id>/globalStorage for a profile
  const userFolder = userFolderOf(settings.globalStorage);
  const workspaceFile = settings.workspaceFile();
  return [
    path.join(userFolder, 'settings.json'),
    path.join(userFolder, 'profiles'),
    path.join(path.dirname(userFolder), 'Machine', 'settings.json'),
    path.join(path.dirname(userFolder), 'Workspaces'),
    path.join(folder, '.vscode', 'settings.json'),
    ...(workspaceFile !== undefined ? [workspaceFile] : []),
  ];
}

/**
 * SecretStorage's database (`User/globalStorage/state.vscdb`) and a profile's own, every folder's workspace state, and
 * `<user data>/Local State`, which holds the key the secrets are encrypted with.
 */
function vsCodeSecretStores(settings: VsCodeSettingsLocations): string[] {
  const userFolder = userFolderOf(settings.globalStorage);
  const databases = [path.join(userFolder, 'globalStorage', 'state.vscdb'), path.join(path.dirname(settings.globalStorage), 'state.vscdb')];
  return [...new Set(databases), path.join(userFolder, 'workspaceStorage'), path.join(path.dirname(userFolder), 'Local State')];
}

/** The `User` folder above `globalStorage`; its grandparent when no folder of that name is above it. */
function userFolderOf(globalStorage: string): string {
  for (let folder = path.dirname(globalStorage); path.dirname(folder) !== folder; folder = path.dirname(folder)) {
    if (path.basename(folder) === 'User') return folder;
  }
  return path.dirname(path.dirname(globalStorage));
}
