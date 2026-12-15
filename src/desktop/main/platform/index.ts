import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { BrowserWindow } from 'electron';
import type { LogSinkFactory } from '../../../platform/log-sink';
import type { WalkHost } from '../../../core/search-walk';
import type { WindowService } from '../../../platform/window-service';
import { readContributedConfiguration } from '../../../core/config/read-contributed-configuration';
import { DAMOCLES_HOME_DIR } from '../../../core/paths';
import { withVolatileSecretsNotice } from '../../../core/volatile-secrets-notice';
import { defaultProjectPath, DEFAULT_WORKSPACE_FOLDER_STATE_KEY } from '../../../core/workspace-folders/folder-registry';
import type { ProjectList } from '../projects';
import type { TrustStore } from '../trust-store';
import type { RevealVerdict } from '../reveal-guard';
import { createDesktopAppInfo } from './app-info';
import { createDesktopAppPaths, watchWorkerPath, type DesktopLayout } from './app-paths';
import { desktopHostCapabilities } from '../../local-services/capabilities';
import { createDesktopClipboardService } from './clipboard-service';
import { createDesktopDialogService, createNativeDialogs, type NativeDialogs } from './dialog-service';
import { localizedNotifications, type DesktopNotifications } from './notification-service';
import { createDesktopEditorService, type ChatTabMessenger, type DesktopEditorService } from './editor-service';
import type { EditorService } from '../../../platform/editor-service';
import type { Platform } from '../../../platform/platform';
import type { EditorPane } from '../editor-pane';
import { createDesktopFileConfinement } from '../../local-services/file-confinement';
import { DesktopFileWatcherFactory } from '../../local-services/file-watcher-factory';
import { createDesktopHostLifecycle } from './host-lifecycle';
import type { DesktopKeyValueState } from '../../local-services/key-value-state';
import type { DesktopLocalizationService } from '../../local-services/localization-service';
import { createDesktopSecretsStore } from './secrets-store';
import { DesktopSettingsStore, type ChatFolders } from '../../local-services/settings-store';
import { createDesktopWalkSettings } from '../../local-services/walk-settings';
import { createDesktopShellService, type DesktopShellService } from './shell-service';
import { UNWATCHED_TREES } from '../../../platform/tree-watcher';
import { createDesktopTrustService } from './trust-service';
import { createWorkerTreeHost } from '../../local-services/watch-worker-host';
import { createDesktopWindowService } from './window-service';
import { createDesktopWorkspaceFolders } from './workspace-folders';

export interface DesktopPlatformDeps {
  readonly userDataDir: string;
  readonly layout: DesktopLayout;
  readonly logSinks: LogSinkFactory;
  readonly localization: DesktopLocalizationService;
  readonly state: DesktopKeyValueState;
  // main's own notices; core's go through the platform's, which renders them in main's language
  readonly notifications: DesktopNotifications;
  readonly projects: ProjectList;
  readonly trust: TrustStore;
  readonly window: () => BrowserWindow | undefined;
  // shows the settings modal in the overlay, attached to the selected chat
  readonly openAppSettings: WindowService['openAppSettings'];
  // the Toggle Terminal command, for the chat header's Terminal toggle
  readonly toggleTerminal: WindowService['toggleTerminal'];
  readonly terminalToggle: WindowService['terminalToggle'];
  // Locate… for the listed project of this key, which a core's folder-not-found notice offers
  readonly locateProjectFolder: NonNullable<WindowService['locateProjectFolder']>;
  // posts to a chat, opening one in the selected project when none is loaded
  readonly chatTabs: ChatTabMessenger;
  // the window-wide editor pane; it exists from the platform's creation on
  readonly editorPane: () => EditorPane;
  // opens or focuses the chat's review tab (D60) in the editor pane
  readonly showChatReview: EditorService['showChatReview'];
  readonly chatFolders: ChatFolders;
  readonly reload: () => Promise<void>;
  // whether Explorer may show a path (reveal-guard.ts), checked in the shell service's reveal and folder open
  readonly revealable: (absolutePath: string) => Promise<RevealVerdict>;
  // warns that a reveal was refused, naming its reason
  readonly revealRefused: (absolutePath: string, reason: Exclude<RevealVerdict, true>) => void;
  // lines logged before the core log sink is installed
  readonly log: (line: string) => void;
  // main's walk processes, which also list a macOS recursive watch's tree
  readonly walks: WalkHost;
}

export interface DesktopPlatform extends Platform {
  readonly editor: DesktopEditorService;
  readonly shell: DesktopShellService;
  readonly settings: DesktopSettingsStore;
  readonly state: DesktopKeyValueState;
  readonly fileWatchers: DesktopFileWatcherFactory;
  readonly localization: DesktopLocalizationService;
  // main's own folder and file pickers, whose titles main renders
  readonly nativeDialogs: NativeDialogs;
  // Settles once the settings and secrets stores' writes, one queued meanwhile included, have landed or failed; a quit awaits it.
  flush(): Promise<void>;
}

// Built once per app run and kept across core restarts; each core builds its own platform (core-host/platform).
export function createDesktopPlatform(deps: DesktopPlatformDeps): DesktopPlatform {
  const workspaceFolders = createDesktopWorkspaceFolders(deps.projects);
  const paths = createDesktopAppPaths(deps.layout);
  const windowsTree = createWorkerTreeHost(() => new Worker(watchWorkerPath(paths)), deps.log);
  const fileWatchers = new DesktopFileWatcherFactory(workspaceFolders, deps.log, windowsTree, deps.walks);
  const shell = createDesktopShellService(deps.log, deps.revealable, deps.revealRefused);
  const trust = createDesktopTrustService(deps.trust);
  const { state } = deps;
  const notifications = localizedNotifications(deps.notifications, (text) => deps.localization.render(text));
  const secrets = createDesktopSecretsStore(deps.userDataDir, deps.notifications, deps.localization.t, deps.log);
  const settings = new DesktopSettingsStore({
    userFile: path.join(DAMOCLES_HOME_DIR, 'settings.json'),
    contributed: readContributedConfiguration(paths.resourceRoot),
    fileWatchers,
    projects: workspaceFolders,
    trust,
    defaultProject: {
      folder: () => defaultProjectPath(workspaceFolders, state.workspace),
      onDidChange: (cb) => state.onDidChange('workspace', DEFAULT_WORKSPACE_FOLDER_STATE_KEY, cb),
    },
    chatFolders: deps.chatFolders,
    // Core's store reports a file that stops parsing: it reads every folder a loaded chat uses, main's only those main reads.
    notifications: undefined,
    log: deps.log,
  });
  return {
    // Main answers no handshake; core reads its own capabilities (core-host/local.ts), which e2e.setPlatform replaces.
    capabilities: desktopHostCapabilities(process.platform),
    settings,
    walkSettings: createDesktopWalkSettings(settings),
    secrets: withVolatileSecretsNotice(secrets, notifications, shell),
    state,
    trust,
    workspaceFolders,
    fileWatchers,
    // the link index runs in core, which watches with its own platform
    treeWatchers: UNWATCHED_TREES,
    confinement: createDesktopFileConfinement(),
    notifications,
    paths,
    appInfo: createDesktopAppInfo(deps.layout),
    localization: deps.localization,
    clipboard: createDesktopClipboardService(),
    shell,
    dialogs: createDesktopDialogService(deps.window, (text) => deps.localization.render(text)),
    nativeDialogs: createNativeDialogs(deps.window),
    editor: createDesktopEditorService(deps.chatTabs, deps.editorPane, deps.openAppSettings, deps.showChatReview, (text) => deps.localization.render(text)),
    window: createDesktopWindowService(deps.openAppSettings, deps.toggleTerminal, deps.terminalToggle, deps.locateProjectFolder),
    lifecycle: createDesktopHostLifecycle(deps.reload),
    logSinks: deps.logSinks,
    flush: async () => {
      await Promise.all([settings.flush(), secrets.flush()]);
    },
  };
}
