export type WorkerName = 'compass' | 'usageStats' | 'sentinel' | 'processLauncher' | 'memoryIntegrity' | 'sessionMetaIndex' | 'voiceExtract' | 'walkChild' | 'diff';

export interface AppPaths {
  readonly resourceRoot: string;
  readonly unpackedRoot: string;
  workerEntry(name: WorkerName): string;
  // the desktop's <userData>/remote, holding each remote host's session mirror; absent elsewhere
  readonly remoteMirrors?: string;
  // this computer's desktop core: main's app.getPath('userData'), which no tool reads or writes, and its logs folder, which tools only read; absent elsewhere
  readonly privateData?: { readonly folder: string; readonly logs: string };
  // this host's own secret and state stores and the key that decrypts them, which no tool reads or writes, each with every name beside it starting with its name
  readonly credentialStores?: readonly string[];
  // this host's own settings files and folders that can carry damocles.permissionMode or damocles.dangerouslySkipPermissions for a chat in `folder`
  hostPermissionSettings?(folder: string): readonly string[];
  // folders this host runs Damocles' own programs or installers from (its install folder, its update downloads); absent for a development build, whose folder is a project
  readonly programFolders?: readonly string[];
}
