export type WorkerName = 'compass' | 'usageStats' | 'sentinel' | 'processLauncher' | 'memoryIntegrity' | 'sessionMetaIndex' | 'voiceExtract' | 'walkChild' | 'diff';

export interface AppPaths {
  readonly resourceRoot: string;
  readonly unpackedRoot: string;
  workerEntry(name: WorkerName): string;
  // the desktop's <userData>/remote, holding each remote host's session mirror; absent elsewhere
  readonly remoteMirrors?: string;
  // this computer's desktop core: main's app.getPath('userData'), which no tool reads or writes, and its logs folder, which tools only read; absent elsewhere.
  // crashDumps: the folder --crash-reporter-directory names, where Electron writes every process's minidumps; absent when no crash reporter runs
  readonly privateData?: { readonly folder: string; readonly logs: string; readonly crashDumps?: string };
  // this host's own secret and state stores and the key that decrypts them, which no tool reads or writes, each with every name beside it starting with its name
  readonly credentialStores?: readonly string[];
  // this host's own state folders that hold its secrets, which no tool reads or writes, each whole
  readonly credentialFolders?: readonly string[];
  // this host's own settings files and folders that can carry damocles.permissionMode or damocles.dangerouslySkipPermissions for a chat in `folder`
  hostPermissionSettings?(folder: string): readonly string[];
  // this computer's desktop core: main's app.getPath('appData'), which holds each desktop build's default userData; absent elsewhere
  readonly appData?: string;
  // folders this host runs Damocles' own programs or installers from (its install folder, its update downloads); absent for a development build, whose folder is a project
  readonly programFolders?: readonly string[];
}
