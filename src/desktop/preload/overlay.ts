import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { applyHostTheme } from './apply-theme';
import { FORGE_CHANNELS, type ChooseAccountRows, type CiChanged, type CiStatusView, type CloneAccountsView, type ClonePasteAnswer, type CloneSearchAnswer, type CloneStartAnswer, type ForgeChanged } from './forge-channels';
import type { HostDefaultsView } from '../../shared/forge/bindings';
import { plainCiTarget } from '../../shared/forge/ci';
import type { FlowStart, ForkState, PublishOwnersAnswer, PublishState } from '../../shared/forge/publish';
import type { BranchNameCheck, ProtectedPushState } from '../../shared/forge/protected-push';
import type { PanelTheme } from './panel-channels';
import type { ArtifactPruneResult, ArtifactRestoreResult } from '../../shared/types/artifacts';
import {
  OVERLAY_CHANNELS,
  THEME_EDITOR_CHANNELS,
  type ArtifactHistoryView,
  type CommitFlyoutAction,
  type CommitFlyoutMove,
  type CommitFlyoutRequest,
  type CommitFlyoutTarget,
  type ThemeEditorArrangementResult,
  type ThemeEditorFontResult,
  type ThemeEditorOutside,
  type ThemeEditorFlashResult,
  type ThemeEditorSpriteResult,
  type ThemeEditorImageResult,
  type ProjectLookImageResult,
  type ThemeExportPlanResult,
  type ThemeExportSaveResult,
  type ThemeInstallCommitResult,
  type ThemeInstallStart,
  type OverlayStoreResult,
  type OverlayStoreView,
  type ThemeEditorResult,
  type ThemeEditorSession,
  type CloseRemoteRow,
  type KeyReplacementBatch,
  type OldKeyResult,
  type ConnectStartResult,
  type ContainerFolderPick,
  type ContainerListResult,
  type ConnectStepEvent,
  type DamoclesOverlayApi,
  type DesignExportState,
  type OverlayInstallCurrent,
  type HostCardInfo,
  type HostParseResult,
  type HostRun,
  type InstallFolderResult,
  type LingerResult,
  type NameCheck,
  type RemoteBrowseResult,
  type RemoteHostEntry,
  type RemovalInfo,
  type RemoveServerResult,
  type PasswordlessResult,
  type HostOperations,
  type FolderRepairResult,
  type HeldMemoryResult,
  type InputBrowseResult,
  type OverlayPrefs,
  type OverlayPrefWrite,
  type OverlayThemeResult,
  type OverlayThemesResult,
  type OverlayRasterRequest,
  type OverlayRequest,
  type OverlaySettingsAttached,
  type OverlayHostActionResult,
  type OverlayUpdateHostResult,
  type OverlaySettingsHost,
  type OverlaySettingsScope,
  type OverlaySettingsAwayState,
  type OverlaySettingsHostNames,
  type OverlayState,
  type OverlayToast,
  type PaletteCommand,
  type PopupAnswer,
  type QuickOpenResponse,
  type RemovalRun,
  type WslDistroInfo,
} from './overlay-channels';
import type { ChatsContinueWorktree, ChatsWorktreeOptions, DropZonesPointer } from './shell-channels';
import type { ChimeTone, NotificationCenterState } from './notifications';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { ThemeShowRefusal } from '../../shared/themes/agent';
import type { ThemeExportFontBytes, ThemeInstallProgress } from '../../shared/themes/install';
import type { SettingsTarget } from '../../shared/settings-sections';
import type { ReleaseIndex, ReleaseNotes, UpdateSnapshot, VersionInfo } from './updates';
import type { TerminalPickShells, TerminalProfileReport } from './terminal-channels';

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T): void => listener(value);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// The page's reactive proxies do not survive a structured clone; the font bytes travel as they are.
function plainFonts(fonts: readonly ThemeExportFontBytes[]): ThemeExportFontBytes[] {
  return fonts.map((font) => ({ family: font.family, bytes: font.bytes }));
}

const flyoutTarget = (target: CommitFlyoutTarget): CommitFlyoutTarget => ({ repoId: target.repoId, hash: target.hash });

const flyoutAction = (target: CommitFlyoutTarget, action: CommitFlyoutAction): Promise<PopupAnswer<void>> =>
  ipcRenderer.invoke(OVERLAY_CHANNELS.commitFlyoutAction, { ...flyoutTarget(target), action }) as Promise<PopupAnswer<void>>;

// The overlay HTML carries the theme from its creation; this keeps it current after a theme change.
ipcRenderer.on(OVERLAY_CHANNELS.theme, (_event, theme: PanelTheme) => applyHostTheme(theme));

const api: DamoclesOverlayApi = {
  getState: () => ipcRenderer.invoke(OVERLAY_CHANNELS.getState) as Promise<OverlayState>,
  onState: (listener) => subscribe<OverlayState>(OVERLAY_CHANNELS.state, listener),
  onRequest: (listener) => {
    const handler = (_event: IpcRendererEvent, message: { requestId: string; request: OverlayRequest }): void => listener(message.requestId, message.request);
    ipcRenderer.on(OVERLAY_CHANNELS.request, handler);
    return () => {
      ipcRenderer.removeListener(OVERLAY_CHANNELS.request, handler);
    };
  },
  onCancel: (listener) => subscribe<string>(OVERLAY_CHANNELS.cancel, listener),
  ack: (requestId) => {
    ipcRenderer.send(OVERLAY_CHANNELS.ack, requestId);
  },
  shown: (requestId) => {
    ipcRenderer.send(OVERLAY_CHANNELS.shown, requestId);
  },
  answer: (requestId, answer) => {
    ipcRenderer.send(OVERLAY_CHANNELS.answer, requestId, answer);
  },
  onToast: (listener) => subscribe<OverlayToast>(OVERLAY_CHANNELS.toast, listener),
  onToastDismiss: (listener) => subscribe<string>(OVERLAY_CHANNELS.toastDismiss, listener),
  resolveToast: (id, action) => {
    ipcRenderer.send(OVERLAY_CHANNELS.resolveToast, id, action);
  },
  copyToast: (id) => {
    ipcRenderer.send(OVERLAY_CHANNELS.toastCopy, id);
  },
  reportToastArea: (area) => {
    const parts = area.parts.map((part) => ({ x: part.x, y: part.y, width: part.width, height: part.height }));
    ipcRenderer.send(OVERLAY_CHANNELS.toastArea, { width: area.width, height: area.height, parts });
  },
  reportToastPointer: (over) => {
    ipcRenderer.send(OVERLAY_CHANNELS.toastsPointer, over);
  },
  onToastsFocus: (listener) => subscribe<unknown>(OVERLAY_CHANNELS.toastsFocus, () => listener()),
  leaveToasts: () => {
    ipcRenderer.send(OVERLAY_CHANNELS.toastsLeave);
  },
  holdToast: (id, held) => {
    ipcRenderer.send(OVERLAY_CHANNELS.toastHold, id, held);
  },
  getNotifications: () => ipcRenderer.invoke(OVERLAY_CHANNELS.notificationsGet) as Promise<PopupAnswer<NotificationCenterState>>,
  onNotifications: (listener) => subscribe<NotificationCenterState>(OVERLAY_CHANNELS.notificationsState, listener),
  clearNotifications: () => ipcRenderer.invoke(OVERLAY_CHANNELS.notificationsClear) as Promise<PopupAnswer<void>>,
  setDoNotDisturb: (on) => ipcRenderer.invoke(OVERLAY_CHANNELS.notificationsDnd, on) as Promise<PopupAnswer<void>>,
  onRasterize: (listener) => subscribe<OverlayRasterRequest>(OVERLAY_CHANNELS.rasterize, listener),
  rasterized: (id, png) => {
    ipcRenderer.send(OVERLAY_CHANNELS.rasterized, id, png);
  },
  onChime: (listener) => subscribe<ChimeTone>(OVERLAY_CHANNELS.chime, listener),
  settingsSend: (generation, message) => {
    ipcRenderer.send(OVERLAY_CHANNELS.settingsSend, { generation, message });
  },
  onSettingsMessage: (listener) => subscribe<ExtensionToWebviewMessage>(OVERLAY_CHANNELS.settingsMessage, listener),
  onSettingsAttached: (listener) => subscribe<OverlaySettingsAttached>(OVERLAY_CHANNELS.settingsAttached, listener),
  onSettingsScopeHost: (listener) => subscribe<OverlaySettingsHost>(OVERLAY_CHANNELS.settingsScopeHost, listener),
  onSettingsAway: (listener) => subscribe<OverlaySettingsAwayState | null>(OVERLAY_CHANNELS.settingsAway, listener),
  setSettingsDirty: (dirty) => {
    ipcRenderer.send(OVERLAY_CHANNELS.settingsDirty, { dirty: dirty === true });
  },
  onSettingsLeaveAsked: (listener) => subscribe<{ askId: number }>(OVERLAY_CHANNELS.settingsLeaveAsked, ({ askId }) => listener(askId)),
  takeSettingsLeave: (askId) => {
    ipcRenderer.send(OVERLAY_CHANNELS.settingsLeaveTaken, { askId: Number(askId) });
  },
  answerSettingsLeave: (askId, leave) => {
    ipcRenderer.send(OVERLAY_CHANNELS.settingsLeaveAnswer, { askId: Number(askId), leave: leave === true });
  },
  onSettingsHostNames: (listener) => subscribe<OverlaySettingsHostNames>(OVERLAY_CHANNELS.settingsHostNames, listener),
  onSettingsTarget: (listener) => subscribe<SettingsTarget>(OVERLAY_CHANNELS.settingsTarget, listener),
  setSettingsScope: (scope) => ipcRenderer.invoke(OVERLAY_CHANNELS.settingsScope, { scope }) as Promise<PopupAnswer<OverlaySettingsScope>>,
  allowHostYolo: (anchor) => ipcRenderer.invoke(OVERLAY_CHANNELS.settingsAllowYolo, { anchor: { x: anchor.x, y: anchor.y, width: anchor.width, height: anchor.height } }) as Promise<PopupAnswer<boolean>>,
  signInScopeHost: () => ipcRenderer.invoke(OVERLAY_CHANNELS.settingsSignIn, {}) as Promise<PopupAnswer<void>>,
  connectScopeHost: () => ipcRenderer.invoke(OVERLAY_CHANNELS.settingsConnectHost, {}) as Promise<PopupAnswer<OverlayHostActionResult>>,
  updateScopeHost: () => ipcRenderer.invoke(OVERLAY_CHANNELS.settingsUpdateHost, {}) as Promise<PopupAnswer<OverlayUpdateHostResult>>,
  addToScopeHost: (provider) => ipcRenderer.invoke(OVERLAY_CHANNELS.settingsAddToHost, { provider: String(provider) }) as Promise<PopupAnswer<OverlayHostActionResult>>,
  getPrefs: () => ipcRenderer.invoke(OVERLAY_CHANNELS.prefsGet) as Promise<OverlayPrefs>,
  onPrefsChanged: (listener) => subscribe<OverlayPrefs>(OVERLAY_CHANNELS.prefsChanged, listener),
  setPref: (key, value) => ipcRenderer.invoke(OVERLAY_CHANNELS.prefsSet, { key, value }) as Promise<PopupAnswer<OverlayPrefWrite>>,
  relaunch: () => ipcRenderer.invoke(OVERLAY_CHANNELS.relaunch) as Promise<PopupAnswer<void>>,
  resetLayout: () => ipcRenderer.invoke(OVERLAY_CHANNELS.layoutReset) as Promise<PopupAnswer<void>>,
  getThemes: () => ipcRenderer.invoke(OVERLAY_CHANNELS.themesList, {}) as Promise<PopupAnswer<OverlayThemesResult>>,
  // a JSON copy: the page's reactive proxies do not survive a structured clone
  themeAction: (action) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesAct, JSON.parse(JSON.stringify(action))) as Promise<PopupAnswer<OverlayThemeResult>>,
  projectLookImage: () => ipcRenderer.invoke(OVERLAY_CHANNELS.projectLookImage, {}) as Promise<PopupAnswer<ProjectLookImageResult>>,
  starGroupPreview: (name, color) => ipcRenderer.invoke(OVERLAY_CHANNELS.starGroupPreview, { name, color }) as Promise<PopupAnswer<void>>,
  onThemesChanged: (listener) => subscribe<unknown>(OVERLAY_CHANNELS.themesChanged, () => listener()),
  importTheme: () => ipcRenderer.invoke(OVERLAY_CHANNELS.themesImport, {}) as Promise<PopupAnswer<ThemeInstallStart>>,
  installFromUrl: (url) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesInstallUrl, { url }) as Promise<PopupAnswer<ThemeInstallStart>>,
  installCommit: (request) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesInstallCommit, {
    installId: request.installId,
    useArrangement: request.useArrangement,
    ...(request.onClash !== undefined ? { onClash: request.onClash } : {}),
  }) as Promise<PopupAnswer<ThemeInstallCommitResult>>,
  installCancel: (installId) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesInstallCancel, { installId }) as Promise<PopupAnswer<void>>,
  installAllowFlash: (installId, sha256) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesInstallAllowFlash, { installId, sha256 }) as Promise<PopupAnswer<boolean>>,
  exportPlan: (themeId, installedFonts) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesExportPlan, {
    themeId,
    ...(installedFonts !== undefined ? { installedFonts: plainFonts(installedFonts) } : {}),
  }) as Promise<PopupAnswer<ThemeExportPlanResult>>,
  exportSave: (themeId, installedFonts) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesExportSave, { themeId, installedFonts: plainFonts(installedFonts) }) as Promise<PopupAnswer<ThemeExportSaveResult>>,
  installCurrent: () => ipcRenderer.invoke(OVERLAY_CHANNELS.themesInstallCurrent, {}) as Promise<PopupAnswer<OverlayInstallCurrent>>,
  onInstallChanged: (listener) => subscribe<unknown>(OVERLAY_CHANNELS.themesInstallChanged, () => listener()),
  onInstallProgress: (listener) => subscribe<ThemeInstallProgress>(OVERLAY_CHANNELS.themesInstallProgress, listener),
  storeList: (refresh) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesStoreList, { refresh }) as Promise<PopupAnswer<OverlayStoreResult>>,
  storeInstall: (entryId) => ipcRenderer.invoke(OVERLAY_CHANNELS.themesStoreInstall, { entryId }) as Promise<PopupAnswer<ThemeInstallStart>>,
  cancelPrepare: () => ipcRenderer.invoke(OVERLAY_CHANNELS.themesPrepareCancel, {}) as Promise<PopupAnswer<void>>,
  onStoreUpdated: (listener) => subscribe<OverlayStoreView>(OVERLAY_CHANNELS.themesStoreUpdated, listener),
  themeEditor: {
    getSession: () => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.getSession, {}) as Promise<ThemeEditorSession | null>,
    onSession: (listener) => subscribe<ThemeEditorSession>(THEME_EDITOR_CHANNELS.session, listener),
    onPreviewTakenOver: (listener) => subscribe<unknown>(THEME_EDITOR_CHANNELS.previewTakenOver, () => listener()),
    onPreviewRefused: (listener) => subscribe<ThemeShowRefusal | null>(THEME_EDITOR_CHANNELS.previewRefused, listener),
    preview: (preview) => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.preview, JSON.parse(JSON.stringify(preview)));
    },
    save: (save) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.save, JSON.parse(JSON.stringify(save))) as Promise<ThemeEditorResult>,
    duplicate: (sessionId) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.duplicate, { sessionId }) as Promise<ThemeEditorResult>,
    close: (sessionId) => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.close, { sessionId });
    },
    setDirty: (sessionId, dirty) => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.dirty, { sessionId, dirty });
    },
    onMoveAsked: (listener) => subscribe<unknown>(THEME_EDITOR_CHANNELS.moveAsked, () => listener()),
    answerMove: (sessionId, discard) => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.moveAnswer, { sessionId, discard });
    },
    captureArrangement: (sessionId) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.captureArrangement, { sessionId }) as Promise<ThemeEditorArrangementResult>,
    onOutside: (listener) => subscribe<ThemeEditorOutside>(THEME_EDITOR_CHANNELS.outside, listener),
    reload: (sessionId) => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.reload, { sessionId });
    },
    peek: (on) => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.peek, on);
    },
    openSettings: () => {
      ipcRenderer.send(THEME_EDITOR_CHANNELS.openSettings, {});
    },
    importFontFile: (sessionId) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.importFontFile, { sessionId }) as Promise<ThemeEditorFontResult>,
    importFontBytes: (sessionId, bytes) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.importFontBytes, { sessionId, bytes }) as Promise<ThemeEditorFontResult>,
    importImageFile: (sessionId) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.importImageFile, { sessionId }) as Promise<ThemeEditorImageResult>,
    onImportProgress: (listener) => subscribe<number>(THEME_EDITOR_CHANNELS.importProgress, (fraction) => listener(typeof fraction === 'number' ? fraction : 0)),
    allowFlash: (sessionId, sha256) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.allowFlash, { sessionId, sha256 }) as Promise<ThemeEditorFlashResult>,
    importSpriteFile: (sessionId, strip) => ipcRenderer.invoke(THEME_EDITOR_CHANNELS.importSpriteFile, { sessionId, ...(strip ? { strip: { frames: strip.frames, fps: strip.fps } } : {}) }) as Promise<ThemeEditorSpriteResult>,
  },
  getUpdate: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateGet) as Promise<PopupAnswer<UpdateSnapshot>>,
  onUpdate: (listener) => subscribe<UpdateSnapshot>(OVERLAY_CHANNELS.updateState, listener),
  checkForUpdates: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateCheck) as Promise<PopupAnswer<void>>,
  restartToUpdate: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateRestart) as Promise<PopupAnswer<void>>,
  showUpdateLog: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateShowLog) as Promise<PopupAnswer<void>>,
  copyVersionInfo: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateCopyInfo) as Promise<PopupAnswer<void>>,
  getVersionInfo: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateVersionInfo) as Promise<PopupAnswer<VersionInfo>>,
  openReleasePage: () => ipcRenderer.invoke(OVERLAY_CHANNELS.updateOpenReleasePage) as Promise<PopupAnswer<void>>,
  getReleaseIndex: () => ipcRenderer.invoke(OVERLAY_CHANNELS.releaseNotesIndex) as Promise<PopupAnswer<ReleaseIndex>>,
  getReleaseNotes: (version) => ipcRenderer.invoke(OVERLAY_CHANNELS.releaseNotesGet, version) as Promise<PopupAnswer<ReleaseNotes>>,
  queryQuickOpen: (query) => ipcRenderer.invoke(OVERLAY_CHANNELS.quickOpenQuery, { query: query.query, generation: query.generation }) as Promise<PopupAnswer<QuickOpenResponse>>,
  quickOpenPath: (generation) => ipcRenderer.invoke(OVERLAY_CHANNELS.quickOpenPath, { generation }) as Promise<PopupAnswer<QuickOpenResponse | null>>,
  listCommands: () => ipcRenderer.invoke(OVERLAY_CHANNELS.commandsList, {}) as Promise<PopupAnswer<PaletteCommand[]>>,
  getTerminalProfiles: () => ipcRenderer.invoke(OVERLAY_CHANNELS.terminalProfiles, {}) as Promise<PopupAnswer<TerminalProfileReport>>,
  onTerminalProfiles: (listener) => subscribe<TerminalProfileReport>(OVERLAY_CHANNELS.terminalProfilesChanged, listener),
  terminalPickProfiles: (request) => ipcRenderer.invoke(OVERLAY_CHANNELS.terminalPickProfiles, { projectKey: request.projectKey }) as Promise<PopupAnswer<TerminalPickShells>>,
  onDropZonesPointer: (listener) => subscribe<DropZonesPointer>(OVERLAY_CHANNELS.dropZonesPointer, listener),
  browseInput: (value) => ipcRenderer.invoke(OVERLAY_CHANNELS.inputBrowse, { value }) as Promise<PopupAnswer<InputBrowseResult | null>>,
  worktreeOptions: () => ipcRenderer.invoke(OVERLAY_CHANNELS.worktreeOptions, {}) as Promise<PopupAnswer<ChatsWorktreeOptions>>,
  continueWorktrees: () => ipcRenderer.invoke(OVERLAY_CHANNELS.continueWorktrees, {}) as Promise<PopupAnswer<readonly ChatsContinueWorktree[]>>,
  generateWorktreeMessage: () => ipcRenderer.invoke(OVERLAY_CHANNELS.worktreeGenerateMessage, {}) as Promise<PopupAnswer<{ readonly message: string } | null>>,
  checkHostName: (name, hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsCheckName, hostId === undefined ? { name } : { name, hostId }) as Promise<PopupAnswer<NameCheck>>,
  renameHost: (hostId, name) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRename, { hostId, name }) as Promise<PopupAnswer<NameCheck>>,
  parseHost: (input) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsParse, { input }) as Promise<PopupAnswer<HostParseResult>>,
  startConnect: (target) => {
    const via = (value: string | undefined): { via?: string } => (value === undefined ? {} : { via: value });
    const plain = 'hostId' in target ? { hostId: target.hostId }
      : 'alias' in target ? { alias: target.alias, name: target.name }
        : 'distro' in target ? { distro: target.distro, name: target.name }
          : 'attach' in target ? { attach: target.attach, user: target.user, name: target.name, ...via(target.via) }
            : 'devcontainer' in target ? { devcontainer: target.devcontainer, name: target.name, ...via(target.via) }
              : { input: target.input, name: target.name };
    return ipcRenderer.invoke(OVERLAY_CHANNELS.connectStart, { target: plain }) as Promise<PopupAnswer<ConnectStartResult>>;
  },
  answerConnect: (attemptId, promptId, answer, remember) => ipcRenderer.invoke(OVERLAY_CHANNELS.connectAnswer, remember === true ? { attemptId, promptId, answer, remember } : { attemptId, promptId, answer }) as Promise<PopupAnswer<void>>,
  cancelConnect: (attemptId) => ipcRenderer.invoke(OVERLAY_CHANNELS.connectCancel, { attemptId }) as Promise<PopupAnswer<void>>,
  browseHost: (hostId, path) => ipcRenderer.invoke(OVERLAY_CHANNELS.connectBrowse, path === undefined ? { hostId } : { hostId, path }) as Promise<PopupAnswer<RemoteBrowseResult>>,
  pickHostFolder: (hostId, path) => ipcRenderer.invoke(OVERLAY_CHANNELS.connectPickFolder, { hostId, path }) as Promise<PopupAnswer<{ readonly projectKey: string }>>,
  hostRuns: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRuns, { hostId }) as Promise<PopupAnswer<readonly HostRun[]>>,
  killHostRun: (hostId, runId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsKillRun, { hostId, runId }) as Promise<PopupAnswer<void>>,
  endTerminalHost: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsEndTerminalHost, { hostId }) as Promise<PopupAnswer<boolean>>,
  openHostRun: (hostId, runId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsOpenRun, { hostId, runId }) as Promise<PopupAnswer<void>>,
  showHostLog: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsShowLog, { hostId }) as Promise<PopupAnswer<void>>,
  setInstallFolder: (hostId, folder) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsSetInstallFolder, { hostId, folder }) as Promise<PopupAnswer<InstallFolderResult>>,
  copyHostKeyCommand: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsCopyHostKeyCommand, { hostId }) as Promise<PopupAnswer<void>>,
  hostUpdateAction: (hostId, action) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsUpdateAction, { hostId, action }) as Promise<PopupAnswer<void>>,
  onConnectStep: (listener) => subscribe<ConnectStepEvent>(OVERLAY_CHANNELS.connectStep, listener),
  onConnectHosts: (listener) => subscribe<readonly HostCardInfo[]>(OVERLAY_CHANNELS.connectHosts, listener),
  onConnectDistros: (listener) => subscribe<readonly WslDistroInfo[]>(OVERLAY_CHANNELS.connectDistros, listener),
  allowBackgroundWork: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsAllowBackground, { hostId }) as Promise<PopupAnswer<LingerResult>>,
  onCloseRemoteRows: (listener) => subscribe<readonly CloseRemoteRow[]>(OVERLAY_CHANNELS.closeRemoteRows, listener),
  retryOldKey: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRetryOldKey, { hostId }) as Promise<PopupAnswer<OldKeyResult>>,
  replaceHostKeys: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsReplaceKeys, { hostId }) as Promise<PopupAnswer<void>>,
  startReplaceKeys: (batchId) => ipcRenderer.invoke(OVERLAY_CHANNELS.replaceKeysStart, { batchId }) as Promise<PopupAnswer<void>>,
  stopReplaceKeys: (batchId) => ipcRenderer.invoke(OVERLAY_CHANNELS.replaceKeysStop, { batchId }) as Promise<PopupAnswer<void>>,
  retryReplaceKey: (batchId, hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.replaceKeysRetry, { batchId, hostId }) as Promise<PopupAnswer<void>>,
  onReplaceKeysState: (listener) => subscribe<KeyReplacementBatch>(OVERLAY_CHANNELS.replaceKeysState, listener),
  forgeHostDefaults: (authorityKey) => ipcRenderer.invoke(FORGE_CHANNELS.hostDefaults, { authorityKey }) as Promise<PopupAnswer<HostDefaultsView>>,
  setForgeHostDefault: (authorityKey, serverId, accountId) => ipcRenderer.invoke(FORGE_CHANNELS.setHostDefault, { authorityKey, serverId, accountId }) as Promise<PopupAnswer<boolean>>,
  openForgeAccounts: (target) => ipcRenderer.invoke(FORGE_CHANNELS.openAccounts, { ...(target.serverId !== undefined ? { serverId: target.serverId } : {}), ...(target.signIn ? { signIn: true } : {}) }) as Promise<PopupAnswer<void>>,
  onForgeChanged: (listener) => subscribe<ForgeChanged>(OVERLAY_CHANNELS.forgeChanged, listener),
  onForgeChooseAccountRows: (listener) => subscribe<ChooseAccountRows>(OVERLAY_CHANNELS.forgeChooseAccountRows, listener),
  forgePipeline: (repoId) => ipcRenderer.invoke(FORGE_CHANNELS.ciStatus, { repoId }) as Promise<PopupAnswer<CiStatusView | null>>,
  forgeJobAction: (repoId, target, action) => ipcRenderer.invoke(FORGE_CHANNELS.jobAction, { repoId, target: plainCiTarget(target), action }) as Promise<PopupAnswer<boolean>>,
  forgeJobLogOpen: (repoId, jobId) => ipcRenderer.invoke(FORGE_CHANNELS.jobLogOpen, { repoId, jobId }) as Promise<PopupAnswer<void>>,
  forgeOpenOnServer: (repoId, target) => ipcRenderer.invoke(FORGE_CHANNELS.openOnServer, { repoId, target: plainCiTarget(target) }) as Promise<PopupAnswer<string | null>>,
  forgeCopyLink: (repoId, target) => ipcRenderer.invoke(FORGE_CHANNELS.copyLink, { repoId, target: plainCiTarget(target) }) as Promise<PopupAnswer<string | null>>,
  forgePipelineToChat: (repoId) => ipcRenderer.invoke(FORGE_CHANNELS.pipelineToChat, { repoId }) as Promise<PopupAnswer<boolean>>,
  onForgeCiChanged: (listener) => subscribe<CiChanged>(OVERLAY_CHANNELS.forgeCiChanged, listener),
  artifactHistory: (tabId) => ipcRenderer.invoke(OVERLAY_CHANNELS.artifactHistory, { tabId }) as Promise<PopupAnswer<ArtifactHistoryView | undefined>>,
  artifactRestore: (tabId, version) => ipcRenderer.invoke(OVERLAY_CHANNELS.artifactRestore, { tabId, version }) as Promise<PopupAnswer<ArtifactRestoreResult>>,
  artifactPrune: (tabId, olderThan) => ipcRenderer.invoke(OVERLAY_CHANNELS.artifactPrune, { tabId, olderThan }) as Promise<PopupAnswer<ArtifactPruneResult>>,
  designExportStart: (start) => ipcRenderer.invoke(OVERLAY_CHANNELS.designExportStart, start.format === 'bundle'
    ? { requestId: start.requestId, format: start.format, version: start.version, includeReferences: start.includeReferences }
    : {
        requestId: start.requestId, format: start.format, version: start.version, screens: [...start.screens], includeStates: start.includeStates,
        ...(start.format === 'html' ? {} : { sizes: [...start.sizes] }),
      }) as Promise<PopupAnswer<'started' | 'cancelled'>>,
  designExportCancel: (requestId) => ipcRenderer.invoke(OVERLAY_CHANNELS.designExportCancel, { requestId }) as Promise<PopupAnswer<void>>,
  onDesignExportState: (listener) => subscribe<DesignExportState>(OVERLAY_CHANNELS.designExportState, listener),
  forgeCloneAccounts: () => ipcRenderer.invoke(FORGE_CHANNELS.cloneAccounts, {}) as Promise<PopupAnswer<CloneAccountsView>>,
  forgeCloneSearch: (accountId, query, requestId) => ipcRenderer.invoke(FORGE_CHANNELS.cloneSearch, { accountId, query, requestId }) as Promise<PopupAnswer<CloneSearchAnswer>>,
  forgeClonePaste: (text) => ipcRenderer.invoke(FORGE_CHANNELS.clonePaste, { text }) as Promise<PopupAnswer<ClonePasteAnswer>>,
  forgeCloneStart: (source) => ipcRenderer.invoke(FORGE_CHANNELS.cloneStart, 'pasteText' in source ? { pasteText: source.pasteText } : { accountId: source.accountId, key: source.key }) as Promise<PopupAnswer<CloneStartAnswer>>,
  forgePublishSubmit: (requestId, owner, name, visibility) => ipcRenderer.invoke(FORGE_CHANNELS.publishSubmit, { requestId, owner, name, visibility }) as Promise<PopupAnswer<FlowStart>>,
  forgeForkStart: (requestId) => ipcRenderer.invoke(FORGE_CHANNELS.forkStart, { requestId }) as Promise<PopupAnswer<FlowStart>>,
  onForgePublishState: (listener) => subscribe<PublishState>(OVERLAY_CHANNELS.forgePublishState, listener),
  onForgeForkState: (listener) => subscribe<ForkState>(OVERLAY_CHANNELS.forgeForkState, listener),
  forgePublishOwners: (requestId, accountId) => ipcRenderer.invoke(FORGE_CHANNELS.publishOwners, { requestId, accountId }) as Promise<PopupAnswer<PublishOwnersAnswer>>,
  forgeProtectedCheckName: (requestId, name) => ipcRenderer.invoke(FORGE_CHANNELS.protectedCheckName, { requestId, name }) as Promise<PopupAnswer<BranchNameCheck>>,
  forgeProtectedPush: (requestId, name) => ipcRenderer.invoke(FORGE_CHANNELS.protectedPush, { requestId, name }) as Promise<PopupAnswer<FlowStart>>,
  onForgeProtectedState: (listener) => subscribe<ProtectedPushState>(OVERLAY_CHANNELS.forgeProtectedState, listener),
  listRemoteHosts: () => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsList, {}) as Promise<PopupAnswer<readonly RemoteHostEntry[]>>,
  setHostSetting: (hostId, change) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsSetSetting, { hostId, change: { key: change.key, value: change.value } }) as Promise<PopupAnswer<void>>,
  revokeCredentialHost: (hostId, credentialHost) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRevokeCredential, { hostId, credentialHost }) as Promise<PopupAnswer<void>>,
  revokeForgeAccount: (hostId, account) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRevokeForgeAccount, { hostId, account: { serverId: account.serverId, accountId: account.accountId } }) as Promise<PopupAnswer<void>>,
  deliverHeldMemory: (hostId, queueId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsDeliverHeldMemory, { hostId, queueId }) as Promise<PopupAnswer<HeldMemoryResult>>,
  discardHeldMemory: (hostId, queueId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsDiscardHeldMemory, { hostId, queueId }) as Promise<PopupAnswer<HeldMemoryResult>>,
  setUpPasswordless: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsSetUpPasswordless, { hostId }) as Promise<PopupAnswer<PasswordlessResult>>,
  removalInfo: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRemovalInfo, { hostId }) as Promise<PopupAnswer<RemovalInfo>>,
  removeServer: (hostId, options) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRemoveServer, { hostId, options: { removeKey: options.removeKey, disableLinger: options.disableLinger } }) as Promise<PopupAnswer<RemoveServerResult>>,
  retryRemoval: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRetryRemoval, { hostId }) as Promise<PopupAnswer<RemoveServerResult>>,
  getHostOperations: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsOperations, { hostId }) as Promise<PopupAnswer<HostOperations>>,
  makePrivate: (hostId, mode, again) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsMakePrivate, { hostId, mode, again }) as Promise<PopupAnswer<FolderRepairResult>>,
  cancelRepair: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsCancelRepair, { hostId }) as Promise<PopupAnswer<void>>,
  conversionInfo: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsConversionInfo, { hostId }) as Promise<PopupAnswer<{ readonly runs: readonly RemovalRun[] }>>,
  convertToWsl2: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsConvertToWsl2, { hostId }) as Promise<PopupAnswer<void>>,
  rebuildInfo: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRebuildInfo, { hostId }) as Promise<PopupAnswer<{ readonly runs: readonly RemovalRun[] }>>,
  rebuildContainer: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsRebuildContainer, { hostId }) as Promise<PopupAnswer<void>>,
  listContainers: (via) => ipcRenderer.invoke(OVERLAY_CHANNELS.containersList, via === undefined ? {} : { via }) as Promise<PopupAnswer<ContainerListResult>>,
  pickContainerFolder: () => ipcRenderer.invoke(OVERLAY_CHANNELS.containersPickFolder, {}) as Promise<PopupAnswer<ContainerFolderPick | null>>,
  checkContainerFolder: (via, folder) => ipcRenderer.invoke(OVERLAY_CHANNELS.containersCheckFolder, { via, folder }) as Promise<PopupAnswer<ContainerFolderPick>>,
  forgetHost: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsForget, { hostId }) as Promise<PopupAnswer<void>>,
  openHostSettings: (hostId) => ipcRenderer.invoke(OVERLAY_CHANNELS.hostsOpenSettings, { hostId }) as Promise<PopupAnswer<void>>,
  onHostEntries: (listener) => subscribe<readonly RemoteHostEntry[]>(OVERLAY_CHANNELS.hostsEntries, listener),
  onHostOperations: (listener) => subscribe<HostOperations>(OVERLAY_CHANNELS.hostsOperationsChanged, listener),
  placeCommitFlyout: (target, rect) => ipcRenderer.invoke(OVERLAY_CHANNELS.commitFlyoutPlace, { ...flyoutTarget(target), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }) as Promise<PopupAnswer<void>>,
  leaveCommitFlyout: (target, direction) => flyoutAction(target, direction === 'forward' ? 'leaveForward' : 'leaveBackward'),
  commitFlyoutOpenChanges: (target) => flyoutAction(target, 'openChanges'),
  commitFlyoutAddToChat: (target) => flyoutAction(target, 'addToChat'),
  commitFlyoutCopyMessage: (target) => flyoutAction(target, 'copyMessage'),
  commitFlyoutCopyHash: (target) => flyoutAction(target, 'copyHash'),
  commitFlyoutOpenFile: (target, path) => ipcRenderer.invoke(OVERLAY_CHANNELS.commitFlyoutOpenFile, { ...flyoutTarget(target), path }) as Promise<PopupAnswer<void>>,
  commitFlyoutOpenReference: (target, reference) => ipcRenderer.invoke(OVERLAY_CHANNELS.commitFlyoutOpenReference, {
    ...flyoutTarget(target),
    reference: { sigil: reference.sigil, number: reference.number, ...(reference.path !== undefined ? { path: reference.path } : {}) },
  }) as Promise<PopupAnswer<void>>,
  commitFlyoutOpenPipeline: (target) => ipcRenderer.invoke(OVERLAY_CHANNELS.commitFlyoutOpenPipeline, flyoutTarget(target)) as Promise<PopupAnswer<string | null>>,
  commitFlyoutOpenMerged: (target) => flyoutAction(target, 'openMerged'),
  commitFlyoutRetryStatus: (target) => flyoutAction(target, 'retryStatus'),
  onCommitFlyoutUpdate: (listener) => subscribe<CommitFlyoutRequest>(OVERLAY_CHANNELS.commitFlyoutUpdate, listener),
  onCommitFlyoutMove: (listener) => subscribe<CommitFlyoutMove>(OVERLAY_CHANNELS.commitFlyoutMove, listener),
  onCommitFlyoutFocus: (listener) => subscribe<unknown>(OVERLAY_CHANNELS.commitFlyoutFocus, () => listener()),
};

contextBridge.exposeInMainWorld('damoclesOverlay', api);
