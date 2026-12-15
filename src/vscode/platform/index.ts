import * as vscode from 'vscode';
import type { Platform } from '../../platform/platform';
import { nodeTreeWatchers } from '../../core/link-index/node-tree-watch';
import { subscribeTree } from '../../core/fsevents-hub';
import { log } from '../../core/logger';
import { LocalServedRoots } from '../../core/served-pages/local-served-roots';
import { readPreviewFile } from '../../core/design/design-preview';
import { VSCODE_HOST_CAPABILITIES } from '../../shared/types/messages';
import { createVsCodeAppInfo } from './app-info';
import { createVsCodeAppPaths } from './app-paths';
import { createVsCodeClipboardService } from './clipboard-service';
import { createVsCodeDesignHost } from './design-host';
import { createVsCodeDialogService } from './dialog-service';
import { createVsCodeEditorService } from './editor-service';
import { createVsCodeFileConfinement } from './file-confinement';
import { createVsCodeFileWatcherFactory } from './file-watcher';
import { createVsCodeHostLifecycle } from './host-lifecycle';
import { createVsCodeKeyValueState } from './key-value-state';
import { createVsCodeLocalizationService } from './localization-service';
import { createVsCodeLogSinkFactory } from './log-sink-factory';
import { createVsCodeNotificationService } from './notification-service';
import { createVsCodeSecretsStore } from './secrets-store';
import { VsCodeSettingsStore } from './settings-store';
import { createVsCodeShellService } from './shell-service';
import { createVsCodeTrustService } from './trust-service';
import { createVsCodeWalkSettings } from './walk-settings';
import { createVsCodeWindowService } from './window-service';
import { createVsCodeWorkspaceFolders } from './workspace-folders';

// Every service subscribes per caller and returns that Disposable; only the editor's window-wide diff providers, the design server and the agent browser's served roots go to context.subscriptions.
export function createVsCodePlatform(context: vscode.ExtensionContext): Platform {
  const shell = createVsCodeShellService();
  const design = createVsCodeDesignHost(shell);
  context.subscriptions.push(design);
  const trust = createVsCodeTrustService();
  const browserServedFiles = new LocalServedRoots({ isTrusted: (root) => trust.isTrusted(root), refusalText: () => vscode.l10n.t('Open this preview from Damocles.'), log, readDesignFile: readPreviewFile });
  context.subscriptions.push(browserServedFiles);
  const settings = new VsCodeSettingsStore();
  return {
    // env.remoteName is set in the local extension host too whenever a remote one exists; only the extension's kind says where it runs.
    capabilities: { ...VSCODE_HOST_CAPABILITIES, globalMemoryOnServer: context.extension.extensionKind === vscode.ExtensionKind.Workspace },
    settings,
    walkSettings: createVsCodeWalkSettings(settings),
    secrets: createVsCodeSecretsStore(context.secrets),
    state: createVsCodeKeyValueState(context),
    trust,
    workspaceFolders: createVsCodeWorkspaceFolders(),
    fileWatchers: createVsCodeFileWatcherFactory(),
    // VS Code's own watcher leaves out what files.watcherExclude names and reports no overflow
    treeWatchers: nodeTreeWatchers((line) => log('%s', line), { subscribe: subscribeTree }),
    confinement: createVsCodeFileConfinement(),
    notifications: createVsCodeNotificationService(),
    paths: createVsCodeAppPaths(context.extensionUri.fsPath, {
      globalStorage: context.globalStorageUri.fsPath,
      workspaceFile: () => (vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.fsPath : undefined),
    }, context.extensionMode === vscode.ExtensionMode.Production),
    appInfo: createVsCodeAppInfo(context),
    localization: createVsCodeLocalizationService(),
    clipboard: createVsCodeClipboardService(),
    shell,
    dialogs: createVsCodeDialogService(),
    editor: createVsCodeEditorService(context.subscriptions),
    window: createVsCodeWindowService(),
    lifecycle: createVsCodeHostLifecycle(),
    logSinks: createVsCodeLogSinkFactory(),
    design,
    browserServedFiles,
  };
}
