import type { UserContentBlock, ContentBlock, HistoryToolCall, HistoryAgentMessage, ImageBlock, ToolResultMetadata, UserImageOrigin } from './content';
import type { ChatAttachmentInfo, RestoredAttachmentRefusal } from './chat-attachment';
import type {
  McpConfigError,
  McpRenamedToolRuleNotice,
  McpResourceRow,
  McpResourceTemplateRow,
  McpServerConfig,
  McpServerStatusInfo,
  McpToolExposureScope,
  McpToolExposureSetting,
  McpWriteErrorInfo,
} from './mcp';
import type { SlashCommandInfo, SlashCommandItem, CustomAgentInfo, WithheldRootInfo, WorkspaceFileInfo } from './commands';
import type { Question, PermissionUpdate, QuestionAnnotations, PromptOwner, PendingPromptOwner, PromptApprover, PermissionDetail, ControlFilePrompt } from './permissions';
import type { FormSchema, FormValues } from './forms';
import type { PermissionMode, ExtensionSettings, ModelInfo, AccountInfo, ContextWarningLevel, AutoCompactConfig, AssetSourcePrecedence, CacheWarmingMode, EffortLevel, PanelThinkingState, TeamRole, MemoryJudge, ClassifierProvider, ClassifierCredential, ClassifierModelInfo, ImageGenerationSettings, ProviderSignInState, NoticeKind } from './settings';
import type {
  SystemInitData,
  QueuedMessage,
  IdeContextDisplayInfo,
  ContextUsageData,
  RewindHistoryItem,
  RewindOption,
  RestorePoint,
  SkippedFile,
  SkippedFilesTarget,
  AssistantMessage,
  PartialMessage,
  ResultMessage,
  StoredSession,
  CompactionTrigger,
  ToolResultOwner,
  ToolAbandonReason,
  ThinkingDroppedReason,
  ReasoningDropProvider,
} from './session';
import type { SubscriptionUsageData } from './usage';
import type { UsageStatsQuery, UsageStatsReport } from './usage-stats';
import type { SteerTargetInfo } from './subagents';
import type { AgentUsageTotals } from '../usage-accounting';
import type { MemoryTier, MemoryEntry, SearchQuery, SearchResult, UserProfile, ObservationCursor } from './memory';
import { ACCOUNT_PROVIDER_NAMES, type AccountProviderId, type ExternalKeySource, type KeyProviderId, type PiProviderId, type ProviderCredentialActive, type SignInProviderId } from '../settings-sections';
import type { ModelVendor } from '../model-vendor';
import type { PendingConsolidationCandidate, ConsolidationResult, ConsolidationPhaseEvent } from './consolidation';
import type { MemoryInjectionDisplay } from './context-injection';
import type {
  MemoryAuditCancelResult,
  MemoryAuditErrorCode,
  MemoryAuditProgress,
  MemoryAuditResult,
  MemoryAuditStatePayload,
  MemoryAuditSummary,
} from './memory-audit';

import type { VoiceProvider, VoiceConfig, VoiceMode, VoiceRuntimeStatus } from './voice';
import type { CompassIndexStatus, CompassGraphData, CompassSearchResult, CompassBlastRadiusResult, CompassNodeKind, CompassValidationResult } from './compass';
import type { ToolsSnapshot, ToolGroup } from './tools';
import type { WorkspaceFolderInfo } from './workspace-folders';
import type { SettingsAccountId, SettingsSectionId } from '../settings-sections';
import type { LocalizedText } from '../localized-text';
import type {
  BuiltinModelsChange,
  LlamaRouterAction,
  LlamaRouterState,
  ProviderCatalogFilter,
  ProviderCatalogResult,
  UserModelFieldError,
  UserModelsExportOutcome,
  UserModelsImportPreviewOutcome,
  UserModelsTextProblem,
  UserModelProbeAction,
  UserModelProbeResult,
  UserModelProbeTarget,
  UserModelProviderDraft,
  UserModelsState,
} from '../user-models';
import type { ArtifactList } from './artifacts';
import type { DesignApprovalChoice, DesignApprovalScreen, DesignBriefView, DesignChange, DesignChatStateView, DesignCheckIssue, DesignFileInfo, DesignLinkStateView, DesignPreviewImage, DesignReferenceNote, DesignResultDecision, DesignResultView, DesignVersionChoice, PlanApprovalDesignLink, UncheckedDecisionGroup } from './design';
import type { DesignMarkupNote } from '../design-markup';
import type { ArtifactCheckNote } from '../artifact-check';
import type { ArtifactAccessNote } from './artifacts';
import type { ThemeChangeAction, ThemeChangeChoice, ThemeChangeItem, ThemeChangeState, ThemeContrastIssue, ThemeScreenshotChoice, ThemeShowNote } from '../themes/agent';
import type { ThemeInstallClashChoice, ThemeInstallPreview } from '../themes/install';
import type { ThemeFile } from '../themes/schema';
import type { CssDroppedPart } from '../themes/css-types';
import type { LookKind } from '../themes/tokens';
import type { UserMemoryViewRequest } from '../remote-user';
import type { ForgeAccountsState, ForgeConfirmGitHostRequest, ForgeDismissGitHostRequest, ForgeKind, ForgeServerFormField, ForgeSignInRoute, ForgeSignInState } from '../forge/accounts';

// A pi provider id as a credential ask or a run's token note names it; main's user relays and the overlay refuse any other form.
export const PROVIDER_ID_PATTERN: RegExp = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
// Proper nouns, never translated; any other provider shows its id.
export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "OpenAI",
  "google-gemini-cli": "Gemini",
  ...ACCOUNT_PROVIDER_NAMES,
};

// Re-exported from ./memory (its true home) so existing transport-layer imports keep working.
export type { ObservationCursor } from './memory';

export type WebviewToExtensionMessage =
  | { type: "log"; message: string }
  // terminalAttachmentIds: pending attachments (terminal output, commits, MCP resources) sent with the message; absent when none are pending
  // sessionId: the conversation the webview showed at send (its last `sessionStarted`), null while it showed none; core refuses a send for another
  | { type: "sendMessage"; content: string | UserContentBlock[]; sessionId: string | null; includeIdeContext?: boolean; terminalAttachmentIds?: string[] }
  | { type: "removeTerminalAttachment"; id: string }
  // the restore notice's Retry, Remove and Dismiss on the refusals core holds (terminalAttachmentsUpdate.refused); Re-attach is attachMcpResource
  | { type: "retryRestoredAttachment"; id: string }
  | { type: "removeRestoredAttachment"; id: string }
  | { type: "dismissRestoreNotice" }
  | { type: "cancelSession" }
  | { type: "cancelAutoCompact" }
  | { type: "resumeSession"; sessionId: string }
  | {
      type: "approveEdit";
      toolUseId: string;
      approved: boolean;
      customMessage?: string;
      updatedPermissions?: PermissionUpdate[];
    }
  | { type: "ready"; panelToken: string; savedSessionId?: string; savedWorkspaceFolderKey?: string }
  | { type: "setActiveModel"; model: string }
  | { type: "setDefaultModel"; model: string }
  | { type: "setPanelWorkspaceFolder"; folderKey: string }
  | { type: "setDefaultWorkspaceFolder"; folderKey: string }
  | { type: "setPanelThinkingDisabled"; disabled: boolean }
  | { type: "setPanelEffort"; effort: EffortLevel | null; model: string }
  | { type: "setDefaultThinkingDisabled"; disabled: boolean }
  | { type: "setDefaultEffort"; effort: EffortLevel | null; model: string }
  | { type: "setTeamRoleModel"; role: TeamRole; model: string }
  | { type: "setTeamRoleEffort"; role: TeamRole; effort: EffortLevel | null }
  | { type: "setBackgroundModel"; model: string }
  | { type: "setBackgroundEffort"; effort: EffortLevel | null }
  | { type: "setMemoryJudge"; judge: string }
  | { type: "setMemoryJudgeEffort"; effort: EffortLevel | null }
  | { type: "setBudgetLimit"; budgetUsd: number | null }
  | { type: "setTaskBudget"; budget: number | null }
  | { type: "setAutoCompact"; config: AutoCompactConfig }
  | { type: "setCacheWarming"; mode: CacheWarmingMode }
  | { type: "setSubagentsMaxConcurrent"; count: number }
  | { type: "setNoticeEnabled"; notice: NoticeKind; enabled: boolean }
  | { type: "setAssetSourcePrecedence"; precedence: AssetSourcePrecedence }
  | { type: "setMemoryAutoExtract"; enabled: boolean }
  | { type: "setMemoryProfile"; enabled: boolean }
  | { type: "setMemoryInjectRerank"; enabled: boolean }
  | { type: "setBrowserHeadless"; headless: boolean }
  | { type: "setBrowserUploadFolderMaxEntries"; count: number }
  /** Whole MiB. */
  | { type: "setBrowserUploadFolderMaxSize"; mebibytes: number }
  /** Whole days, 0 keeps checkpoints forever. */
  | { type: "setCheckpointRetentionDays"; days: number }
  | { type: "setPermissionMode"; mode: PermissionMode }
  | { type: "setDefaultPermissionMode"; mode: PermissionMode }
  | { type: "setDangerouslySkipPermissions"; enabled: boolean }
  | { type: "setDefaultDangerouslySkipPermissions"; enabled: boolean }
  | { type: "setIdeContextEnabled"; enabled: boolean }
  | { type: "setPinnedHeaderHidden"; hidden: boolean }
  | { type: "rewindToMessage"; userMessageId: string; option: RewindOption; promptContent?: string }
  | { type: "requestRewindHistory" }
  /** Put back the files a rewind replaced, from the restore point `preRewindId`; files only. */
  | { type: "undoRewind"; preRewindId: string }
  /** The full list of files a checkpoint or restore point left out; answered by `skippedFiles`. */
  | { type: "requestSkippedFiles"; target: SkippedFilesTarget }
  | { type: "clearSession" }
  | { type: "interrupt" }
  /** "Continue with my sign-in", sent only on its click on a `signInRequest` card: the turn re-pins to this view's device. */
  | { type: "continueWithMySignIn"; requestId: string }
  /** `requestId` identifies the exact card the webview optimistically marked, since one tool call id can
   *  appear in the streaming, subagent and team stores at once. Echoed back on `toolCancelRejected`. */
  | { type: "cancelToolCall"; toolUseId: string; note?: string; requestId?: string }
  | { type: "requestMcpStatus" }
  | { type: "requestSupportedCommands" }
  /**
   * Opens the host's settings. VS Code filters its settings editor to `query`, a `damocles.` setting key, or to every
   * Damocles setting; the desktop app opens its settings modal, whose search box stays the user's, so it ignores `query`.
   */
  | { type: "openSettings"; query?: string }
  /**
   * Opens the host's settings modal outside the chat page (desktop overlay); the section must be a SETTINGS_SECTION_IDS entry.
   * scope "machine": a remote chat's settings open on its host's tab, whichever tab an open modal shows.
   */
  | { type: "openAppSettings"; section?: SettingsSectionId; account?: SettingsAccountId; scope?: "machine"; subPage?: string }
  /** The chat header's Terminal toggle, posted only when `HostCapabilities.windowLayout`; the host runs its Toggle Terminal command. */
  | { type: "toggleTerminal" }
  /** The header counter's click, posted only when `HostCapabilities.chatReview`: the host opens the chat's review tab (D60). */
  | { type: "openChatReview"; scope: ChatReviewScope }
  /** The composer's worktree controls (D30), posted only after a `worktreeState`; core re-checks the chat's phase. */
  | { type: "worktreeAction"; action: WorktreeAction }
  /** Hand off (D61): moves an idle chat between its project folder and its worktree; core re-checks that it is idle. */
  | { type: "chatMove"; to: ChatPlace }
  /** An attached settings view's bootstrap, in place of the chat's `ready`: core re-posts the settings state the view renders. */
  | { type: "requestSettingsState" }
  /** Opens the scope's settings file in the host's editor (desktop: an editor pane tab saved under settings-file-editor's rules).
   *  `key`: a setting key whose line the editor shows, as VS Code's "Edit in settings.json" does. */
  | { type: "openSettingsFileInChat"; scope: SettingsFileScope; key?: string }
  | { type: "renameSession"; sessionId: string; newName: string }
  | { type: "deleteSession"; sessionId: string }
  | { type: "openSessionLog" }
  | { type: "openSessionPlan" }
  /** Lists the chat folder's plan files for the bind-plan overlay; core answers with planFileCandidates. */
  | { type: "requestPlanFileCandidates" }
  /** candidateId is an id core issued in the last planFileCandidates for this panel; without one core opens the OS file dialog. */
  | { type: "bindPlanToSession"; candidateId?: string }
  | { type: "openAgentLog"; agentId: string }
  | { type: "requestMoreSessions"; offset: number; selectedSessionId?: string }
  | { type: "searchSessions"; query: string; offset?: number; selectedSessionId?: string }
  | { type: "requestPromptHistory"; offset?: number }
  | { type: "requestWorkspaceFiles" }
  /** A file dropped on the composer with FILE_DRAG_MIME (src/shared/file-drag.ts); core confines it and answers with insertMention. */
  | { type: "mentionDropped"; projectKey: string; relativePath: string }
  | { type: "openFile"; filePath: string; line?: number }
  /** Reveals the design chat of the panel's own link, reopening it when closed. */
  | { type: "openDesignChat"; designId: string }
  /** From a design chat: reveals its parent, reopening it when closed. */
  | { type: "openParentChat" }
  /** `file` is relative to the design folder; core confines it to the folder before opening. */
  | { type: "openDesignFile"; designId: string; file: string }
  /** Answered by `designFiles`. */
  | { type: "requestDesignFiles"; designId: string }
  /** `relPath` is relative to the folder of the panel's own design; core serves it on the host's loopback server and opens it in the browser. */
  | { type: "openDesignInBrowser"; designId: string; relPath: string }
  /** `relPath` is relative to the folder of the panel's own design; core opens its preview tab in the design chat (desktop). */
  | { type: "openDesignPreview"; designId: string; relPath: string }
  /** Replays PreviewJourney call `toolCallId` of this design chat in its screen's preview tab (desktop); core reads the journey from the branch. */
  | { type: "replayDesignJourney"; toolCallId: string; reducedMotion: boolean }
  | { type: "openSystemPrompt" }
  | { type: "openMcpToolInfo"; piName: string }
  | { type: "openRewindDiff"; filePath: string; userMessageId: string }
  | { type: "openExternalUrl"; url: string }
  | { type: "requestCustomSlashCommands" }
  | { type: "requestCustomAgents" }
  /** `sessionId` as `sendMessage`'s. */
  | { type: "queueMessage"; content: string | UserContentBlock[]; sessionId: string | null }
  | { type: "cancelQueuedMessage"; messageId: string }
  | { type: "toggleMcpServer"; serverName: string; enabled: boolean }
  | { type: "setMcpEnabled"; enabled: boolean }
  /** `toolName` is the server's own tool name; sets or removes that one entry of `damocles.mcp.toolExposure` at `scope`. */
  | { type: "mcpSetToolExposure"; serverName: string; toolName: string; exposure: McpToolExposureSetting; scope: McpToolExposureScope }
  /** Sets or removes the server's entry of `damocles.mcp.resourceExposure` at `scope`. */
  | { type: "mcpSetResourceExposure"; serverName: string; exposure: McpToolExposureSetting; scope: McpToolExposureScope }
  /** Marks a personal server available on remote hosts; only a desktop local core accepts it. */
  | { type: "mcpSetRemoteAvailable"; serverName: string; available: boolean }
  // The MCP panel's resource picker (D13: the user's own browse and attach, which resource exposure never restricts).
  // Each request gets one reply with its requestId; omitting `cursor` asks for the first page.
  | { type: "requestMcpResources"; requestId: string; serverName: string; cursor?: string }
  | { type: "requestMcpResourceTemplates"; requestId: string; serverName: string; cursor?: string }
  | { type: "requestMcpResourceChildren"; requestId: string; serverName: string; uri: string }
  // `context` holds the template's other variables the user has filled in.
  | { type: "requestMcpResourceCompletion"; requestId: string; serverName: string; template: string; argument: string; value: string; context: Record<string, string> }
  // name and mimeType are the listed row's, for the chip; core reads the resource only when the message is sent.
  | { type: "attachMcpResource"; requestId: string; serverName: string; uri: string; name: string; mimeType?: string }
  | { type: "reconnectMcpServer"; serverName: string }
  // Re-read every MCP source and re-feed the live client. `~/.claude.json` is deliberately unwatched,
  // so a server added there needs an explicit prompt to be picked up without a window reload.
  | { type: "mcpReloadConfig" }
  | { type: "authenticateMcpServer"; serverName: string }
  | { type: "reauthenticateMcpServer"; serverName: string }
  | { type: "signOutMcpServer"; serverName: string }
  // Management of the user-global `~/.damocles/mcp.json` only; `.claude`/`.codex` entries are
  // read-only imports and the workspace `.mcp.json` is the project's file. `serverName` on
  // `mcpUpdateServer` is the CURRENT (pre-rename) name; `newServerName` is present only on a rename.
  // `requestId` is echoed back in `mcpWriteResult` so the form knows which of its sends settled.
  // `fields` names the fields the sending form manages (`MCP_FORM_FIELDS`); core keeps every stored field outside them.
  | { type: "mcpAddServer"; requestId: string; serverName: string; config: McpServerConfig }
  | { type: "mcpUpdateServer"; requestId: string; serverName: string; newServerName?: string; config: McpServerConfig; fields?: string[] }
  | { type: "mcpDeleteServer"; requestId: string; serverName: string }
  | { type: "toggleTool"; toolName: string; enabled: boolean }
  | { type: "toggleToolGroup"; group: ToolGroup; enabled: boolean }
  | { type: "requestToolStatus" }
  | { type: "setImageGenerationEnabled"; enabled: boolean }
  | { type: "setImageGenerationModel"; model: string }
  | { type: "setProjectTrusted" }
  | { type: "answerQuestion"; toolUseId: string; answers: Record<string, string> | null; annotations?: QuestionAnnotations }
  | { type: "answerForm"; toolUseId: string; values: FormValues | null }
  /** The answer to a `requestDesignVersionDecision` (PD-29); one for a prompt no longer open is ignored. */
  | { type: "resolveDesignVersionDecision"; promptId: string; choice: DesignVersionChoice }
  /** The answer to a `requestDesignApproval`; `feedback` is required non-blank for `changes`, at most `MAX_PROMPT_ANSWER_CHARS`. One for a prompt no longer open is ignored. */
  | { type: "resolveDesignApproval"; promptId: string; choice: DesignApprovalChoice; feedback?: string }
  /**
   * The answer to a `requestThemeChange`; `note` is required non-blank for `change`, at most `MAX_PROMPT_ANSWER_CHARS`, and an
   * outdated card takes only `discard`. Core answers every one: `themeChangeUpdated` with `applying` for an Apply it took,
   * `themeChangeClosed` once the card ends (a Discard or Change it took, a card no longer open), and `requestThemeChange` again,
   * the card as it stands, for one it did not take.
   */
  | { type: "resolveThemeChange"; promptId: string; choice: ThemeChangeChoice; note?: string }
  /** The card's Show in window toggle: paint the proposal on the window, or stop. Core answers with `themeChangeUpdated`. */
  | { type: "setThemeShowInWindow"; promptId: string; on: boolean }
  /**
   * The answer to a `requestThemeScreenshot`; core answers with `themeScreenshotClosed`, for a prompt no longer open too.
   * `allowChat` also grants the chat every later screenshot until it closes, gets a new session or the grant is revoked.
   */
  | { type: "resolveThemeScreenshot"; promptId: string; choice: ThemeScreenshotChoice }
  /** The chat's screenshot grant strip's Revoke: later screenshots raise the card again. */
  | { type: "revokeThemeScreenshotGrant" }
  /**
   * The answer to a `requestThemeInstall`; `onClash` is required for install when the preview has a clash. Core answers every
   * one: `themeInstallClosed` for one it took and for a prompt no longer open, and `requestThemeInstall` again, with the preview
   * it judged the answer by, for one it did not take.
   */
  | { type: "resolveThemeInstall"; promptId: string; choice: 'cancel' }
  | { type: "resolveThemeInstall"; promptId: string; choice: 'install'; onClash?: ThemeInstallClashChoice; useArrangement: boolean }
  /**
   * The install card's Allow flashing for this file, pressed by the user for a wallpaper the card lists as flagged; ignored for a
   * card no longer open. A remote chat's goes from main to this computer's core by installId, never to the chat's core, and is
   * ignored there unless that core staged the install for the chat's host.
   */
  | { type: "allowThemeInstallFlash"; promptId: string; installId: string; sha256: string }
  | {
      type: "approvePlan";
      toolUseId: string;
      approved: boolean;
      approvalMode?: "acceptEdits" | "manual";
      feedback?: string;
      clearContext?: boolean;
    }
  | {
      type: "approveSkill";
      toolUseId: string;
      approved: boolean;
      approvalMode?: "acceptEdits" | "manual";
      customMessage?: string;
    }
  | { type: "setLanguagePreference"; locale: string }
  | { type: "requestMemories"; tier?: MemoryTier }
  | { type: "requestMoreObservations"; cursor?: ObservationCursor }
  | { type: "createMemory"; tier: Exclude<MemoryTier, 'observation'>; kind?: 'fact' | 'preference' | 'episode'; content: string; tags?: string[]; requestId?: string }
  | { type: "updateMemory"; id: string; content: string; tags?: string[] }
  | { type: "deleteMemory"; id: string }
  | { type: "searchMemories"; query: SearchQuery }
  | { type: "requestContextInjection"; promptIndex: number }
  | { type: "pinMemory"; id: string }
  | { type: "unpinMemory"; id: string }
  | { type: "forgetMemory"; id: string; scope?: "version" | "chain" }
  | { type: "unforgetMemory"; id: string; scope?: "version" | "chain" }
  | { type: "getMemoryHistory"; id: string }
  | { type: "getRelatedMemories"; id: string }
  | { type: "getProfile" }
  | { type: "setProfileSection"; scope: "project" | "global"; section: "static" | "dynamic"; content: string }
  // A remote chat page's reads and changes of this computer's notes and global memories (REMOTE_CHAT_LOCAL_REQUESTS): main
  // sends them to this computer's core, never the chat's, and ids are that core's own row ids.
  | { type: "requestUserMemories" }
  | { type: "getUserMemoryHistory"; id: string }
  | { type: "getUserRelatedMemories"; id: string }
  | { type: "getUserProfile" }
  | { type: "createUserMemory"; tier: "global"; kind?: "fact" | "preference" | "episode"; content: string; tags?: string[]; requestId?: string }
  | { type: "createUserMemory"; tier: "note"; content: string; tags?: string[]; requestId?: string }
  | { type: "deleteUserMemory"; id: string }
  | { type: "pinUserMemory"; id: string }
  | { type: "unpinUserMemory"; id: string }
  | { type: "forgetUserMemory"; id: string; scope?: "version" | "chain" }
  | { type: "unforgetUserMemory"; id: string; scope?: "version" | "chain" }
  | { type: "setUserProfileSection"; section: "static" | "dynamic"; content: string }
  | { type: "requestConsolidationPreview" }
  | { type: "triggerConsolidation" }
  | { type: "retrySetAsideTurns" }
  | { type: "requestMemoryAudit" }
  | { type: "requestMemoryAuditSummary" }
  | { type: "startMemoryAudit" }
  | { type: "cancelMemoryAudit" }
  | { type: "applyMemoryAudit"; runId: string; accept: string[]; reject: string[] }
  | { type: "revertMemoryAudit"; runId: string }
  | { type: "startVoiceRecording" }
  | { type: "stopVoiceRecording" }
  | { type: "cancelVoiceRecording" }
  | { type: "setVoiceProvider"; provider: VoiceProvider }
  | { type: "setVoiceApiKey"; provider: VoiceProvider; apiKey: string }
  | { type: "deleteVoiceApiKey"; provider: VoiceProvider }
  | { type: "setVoiceLanguage"; language: string }
  | { type: "setVoiceMode"; mode: VoiceMode }
  | { type: "setVoiceWakeWord"; wakeWord: string }
  | { type: "setVoiceWakeWordSensitivity"; sensitivity: number }
  | { type: "setVoiceTtsEnabled"; enabled: boolean }
  | { type: "setVoiceTtsVoice"; voice: VoiceConfig["ttsVoice"] }
  | { type: "setVoiceLocalGpu"; preference: VoiceConfig["localGpu"] }
  | { type: "setVoiceEndOfTurnSilenceMs"; ms: number }
  | { type: "setVoiceMaxUtteranceMs"; ms: number }
  | { type: "setVoiceAutoSubmit"; autoSubmit: boolean }
  | { type: "setVoiceDiagnostics"; diagnostics: boolean }
  | { type: "voiceStreamEnable" }
  | { type: "voiceStreamDisable" }
  | { type: "voiceStreamMute"; muted: boolean }
  | { type: "voiceWebviewMicUnavailable"; reason: "denied" | "stolen" | "no-device" }
  | { type: "voiceAcceptModelUpgrade"; modelIds: string[] }
  | { type: "voiceDismissModelUpgrade" }
  | { type: "voiceAcceptFirstRunModal" }
  | { type: "voiceCancelFirstRunModal" }
  | { type: "voiceCancelModelDownload" }
  | { type: "voiceRedownloadModels" }
  | { type: "voiceOpenModelsFolder" }
  | { type: "voiceFreeDiskSpace" }
  | { type: "voiceRemoveAllFiles" }
  | { type: "voiceTestVoice" }
  // `consent`: the user accepted the first-run dialog Settings opened for this install.
  | { type: "voiceRuntimeInstall"; consent?: true }
  | { type: "voiceRuntimeCancel" }
  | { type: "requestVoiceConfig" }
  | { type: "requestContextUsage" }
  | { type: "requestSubscriptionUsage" }
  | { type: "requestUsageStats"; requestId: string; query: UsageStatsQuery }
  | { type: "answerElicitation"; elicitationId: string; action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }
  | { type: "tagSession"; sessionId: string; tag: string | null }
  /** `sessionId` as `sendMessage`'s. */
  | { type: "sendBtw"; btwId: string; question: string; sessionId: string | null }
  | { type: "cancelBtw"; btwId: string }
  /** `agentId` is the subagent record id `subagentStart` names, foreground or background. */
  | { type: "stopSubagent"; agentId: string }
  | { type: "steerAgent"; agentId: string; message: string; images?: ImageBlock[]; requestId: string }
  | { type: "requestSteerTargets" }
  | { type: "pickBrowserElement" }
  | { type: "openBrowser" }
  | { type: "openElementContext"; content: string }
  | { type: "requestTeamData"; teamId: string }
  | { type: "requestTeamDataByToolUse"; toolUseId: string }
  /** A specialist only; the lead stops with its team (`cancelTeam`). */
  | { type: "cancelTeamAgent"; teamId: string; agentId: string }
  | { type: "cancelTeam"; teamId: string }
  | { type: "requestTeamAgentData"; teamId: string; agentId: string }
  | { type: "requestToolResultImages"; requestId: string; toolUseId: string; owner: ToolResultOwner }
  /** A design-kind option preview's thumbnail (FULL): AskUserQuestion call `toolUseId`, its question and option by index. */
  | { type: "requestDesignPreviewImage"; requestId: string; toolUseId: string; questionIndex: number; optionIndex: number }
  /** An artifact card's thumbnail; core answers `artifactThumbnail`. Only where `HostCapabilities.artifacts`. */
  | { type: "requestArtifactThumbnail"; artifactId: string }
  /** An artifact card's Open: core checks this chat may open it and opens its tab beside the chat. */
  | { type: "openArtifactTab"; artifactId: string }
  /** The gallery's messages, only where `HostCapabilities.artifacts` and the setting is on. Core answers `artifactList`. */
  | { type: "requestArtifactList" }
  /** Adds the artifact to this chat's composer as a pending attachment. */
  | { type: "attachArtifact"; artifactId: string }
  /** Deletes the artifact after the webview's own confirmation; core pushes `artifactList`. */
  | { type: "deleteArtifact"; artifactId: string }
  /** Opens the project's gallery tab in the editor; core answers `artifactGalleryOpened` once it is open. */
  | { type: "openArtifactGallery" }
  | { type: "requestCompassReindex" }
  | { type: "compassSearch"; query: string; kind?: CompassNodeKind; limit?: number }
  | { type: "compassRequestGraph"; communityId?: number; maxNodes?: number }
  | { type: "compassNavigateToNode"; filePath: string; line: number }
  | { type: "compassRequestBlastRadius"; filePath: string; line: number }
  | { type: "compassDismissBlastRadius" }
  | { type: "compassRequestValidation" }
  | { type: "setExploreModel"; model: string }
  | { type: "setExploreEffort"; effort: EffortLevel | null }
  | { type: "setOpenAIApiKey"; key: string; requestId: string }
  | { type: "clearOpenAIApiKey"; requestId: string }
  | { type: "getOpenAIAuthStatus" }
  | { type: "setOpenAIPreferApiKey"; preferApiKey: boolean; requestId: string }
  | { type: "setProviderPreferApiKey"; provider: KeyProviderId; preferApiKey: boolean; requestId: string }
  /** `provider`: a key provider, or one of pi's other providers whose auth takes a key. */
  | { type: "setProviderApiKey"; provider: KeyProviderId | PiProviderId; key: string; requestId: string }
  | { type: "clearProviderApiKey"; provider: KeyProviderId | PiProviderId; requestId: string }
  /** `provider`: a sign-in provider, or one of pi's other providers whose auth offers a sign-in. */
  | { type: "providerSignIn"; provider: SignInProviderId | PiProviderId }
  /** Carries what the user typed for a sign-in prompt (a code or a domain); never log it. Core drops input over 8 KB. */
  | { type: "providerSignInAnswer"; provider: SignInProviderId | PiProviderId; input: string }
  /** Core opens the https URI it holds for the provider's flow; the webview never opens a URL. */
  | { type: "providerSignInOpenPage"; provider: SignInProviderId | PiProviderId }
  /** Core copies the code of the provider's device-code flow to the clipboard; the code never goes through the webview's clipboard. */
  | { type: "providerSignInCopyCode"; provider: SignInProviderId | PiProviderId }
  | { type: "providerSignInCancel"; provider: SignInProviderId | PiProviderId }
  | { type: "providerSignOut"; provider: SignInProviderId | PiProviderId }
  /** The settings view's request for the user's model providers, answered by `userModelsState`. */
  | { type: "requestUserModels" }
  | { type: "saveUserModelProvider"; requestId: string; draft: UserModelProviderDraft }
  | { type: "deleteUserModelProvider"; requestId: string; providerId: string }
  /** Replaces models.json with `text` once it validates, only while the file is still the text whose `digest` `baseDigest` names. */
  | { type: "saveUserModelsText"; requestId: string; text: string; baseDigest: string }
  /** Test connection or Fetch models; the only way a probe starts. A secret the target leaves undefined comes from the store. */
  | { type: "probeUserModelEndpoint"; requestId: string; action: UserModelProbeAction; target: UserModelProbeTarget }
  /** Opens models.json in the host's editor. */
  | { type: "openUserModelsFile" }
  /** Core copies the current models.json error; the text never goes through the webview's clipboard. */
  | { type: "copyUserModelsFileError"; requestId: string }
  /** The raw editor's text of models.json, answered by `userModelsText`. */
  | { type: "requestUserModelsText"; requestId: string }
  /** Validates the raw editor's text as a save would, answered by `userModelsTextCheck`. */
  | { type: "checkUserModelsText"; requestId: string; text: string }
  /** Core asks where to save, then writes a secret-free models file. */
  | { type: "exportUserModels"; requestId: string }
  /** Core asks for a file and answers with its preview; nothing is written. */
  | { type: "importUserModelsPreview"; requestId: string }
  /** Applies the chosen providers of the file the preview's token names. */
  | { type: "importUserModels"; requestId: string; token: string; providerIds: string[] }
  | { type: "changeBuiltinModels"; requestId: string; account: SettingsAccountId; change: BuiltinModelsChange }
  /** One page of a provider's models, filtered and paged in core; `refresh` re-fetches that provider over the network. `selected` is the page's unsaved ticks, read by filter "selected". */
  | { type: "requestProviderCatalog"; requestId: string; provider: string; query: string; filter: ProviderCatalogFilter; offset: number; limit: number; selected?: string[]; refresh?: boolean }
  /** Replaces the provider's shown selection in the sidecar's `shown`. */
  | { type: "setShownProviderModels"; requestId: string; provider: string; modelIds: string[] }
  /**
   * A llama.cpp router action, answered by `llamaRouterState`; with `userModelsState`'s open, the only way a router call starts.
   * Where the settings live outside the chat (desktop), the chat panel may send only `{ kind: 'load', modelId }`.
   */
  | { type: "llamaRouterRequest"; providerId: string; action: LlamaRouterAction }
  /** A remote engine writes the requesting device's extra models of a built-in provider into its host's list; answered by `addUserModelToHostResult`. */
  | { type: "addUserModelToHost"; provider: string }
  /** `token` only for route "token"; never log it. `reauthAccountId` is "Sign in again". */
  | { type: "forgeSignIn"; serverId: string; route: ForgeSignInRoute; token?: string; agentShells: boolean; reauthAccountId?: string }
  | { type: "forgeSignInCancel"; serverId: string }
  /** Sign-out, the agent shells switch and Show file are each answered with forgeAccountActionResult under their requestId. */
  | { type: "forgeSignOut"; requestId: string; accountId: string }
  | { type: "forgeSetAgentShells"; requestId: string; accountId: string; agentShells: boolean }
  /** `clientSecret` is GHES only; never log it. */
  | { type: "forgeAddServer"; requestId: string; url: string; kind: ForgeKind; clientId?: string; clientSecret?: string; gitHosts: string[] }
  | { type: "forgeEditServer"; requestId: string; serverId: string; clientId?: string; clientSecret?: string; gitHosts: string[] }
  | { type: "forgeRemoveServer"; requestId: string; serverId: string }
  | ForgeConfirmGitHostRequest
  | ForgeDismissGitHostRequest
  /** Reveals the forge file core failed to parse. */
  | { type: "forgeRevealAccountsFile"; requestId: string }
  /** Core resolves the URL itself and opens it; the webview never opens a URL. */
  | { type: "forgeOpenPage"; page: "signIn"; serverId: string }
  | { type: "forgeOpenPage"; page: "token"; serverId: string }
  | { type: "forgeOpenPage"; page: "orgAccess"; accountId: string; org: string }
  | { type: "forgeOpenPage"; page: "revoke"; noticeId: string }
  /** Core copies the device code; the code never goes through the webview's clipboard. */
  | { type: "forgeSignInCopyCode"; serverId: string }
  | { type: "forgeDismissNotice"; noticeId: string }
  /** Core copies the redirect URI it holds (an existing server's, or a new server's of `kind`). */
  | { type: "forgeCopyRedirectUri"; requestId: string; kind: ForgeKind; serverId?: string }
  /** Refused notice actions, each for a refusal core posted to this panel; core keeps its project, server and account. */
  | { type: "forgeRefusedBind"; toolCallId: string; accountId: string }
  | { type: "forgeRefusedOpenSettings"; toolCallId: string }
  /** The orgAccess notice's action: core opens the page it recorded for that refusal (SSO authorization or the app's approval request). */
  | { type: "forgeRefusedOrgAction"; toolCallId: string }
  | { type: "setModelPickerProvider"; provider: ModelVendor; shown: boolean; requestId: string }
  | { type: "startChatGPTOAuth" }
  | { type: "signOutChatGPT" }
  | { type: "signOutCodex" }
  | { type: "claudeSignIn"; useAllowance: boolean }
  | { type: "claudeSetBilling"; useAllowance: boolean }
  | { type: "claudeSetApiKey"; key: string }
  | { type: "claudeSignOut" }
  /** The redirect URL or code the user pasted while a sign-in waits for the browser; carries an auth code, never log it. */
  | { type: "claudeSignInPaste"; input: string }
  | { type: "claudeSignInCancel" }
  | { type: "extensionUiResponse"; requestId: string; value: string | boolean | null };

/**
 * Carried by every message that reports MCP config state, so the two producers cannot disagree.
 *
 * True when `<ws>/.damocles/mcp.local.json` exists and git is not ignoring it, so the panel can warn
 * that a file holding credentials is committable. False when the file is absent, when git ignores it,
 * when the workspace is not a git repository, when the workspace is untrusted, and when the check
 * could not run.
 */
export interface McpLocalUnignoredFlag {
  localMcpUnignored: boolean;
}

/**
 * What the host can do for the webview. The webview's defaults equal the VS Code values, so a VS Code
 * webview renders identically before and after `hostCapabilities` arrives, except in a window where the
 * extension runs on a remote: that host sends `globalMemoryOnServer: true`, and global memory labels then name the server.
 */
export interface HostCapabilities {
  /** Local sidecar voice controls (false on macOS desktop: an ad hoc signed app gets no microphone input). */
  voice: boolean;
  /** The VS Code Speech extension path. */
  hostSpeechExtensions: boolean;
  /** A host-native settings editor exists; false routes "open settings" to the in-app settings panel. */
  hostSettingsEditor: boolean;
  /** The host shows a diff editor (checkpoint diffs). */
  diffReview: boolean;
  /** `settingsUpdate` carries `settingSources` and the settings panel shows each value's source file. */
  settingsSources: boolean;
  /** The host renders approval diffs in the chat panel with Monaco (`editorShowDiff`); the lazy Monaco chunk may load. */
  monaco: boolean;
  /** The host has an active text editor whose file and selection can be attached to a prompt (`damocles.ideContext.enabled`). */
  ideContext: boolean;
  /** The host fills the design tokens with the Damocles palettes and the desktop-only `--s-*` syntax tokens; code blocks then use the Damocles Shiki theme instead of one matched to the VS Code theme. */
  damoclesTheme: boolean;
  /** The settings modal opens inside the chat page; false makes settings links post `openAppSettings`, which the host shows outside the chat. */
  settingsInPanel: boolean;
  /** The chat header offers session history (search, rename, tag, delete); false where the host lists chats elsewhere (the desktop sidebar). */
  historyInPanel: boolean;
  /** With two or more folders open, the chat header's folder label picks the chat's folder; false where the host chooses it elsewhere (the desktop Projects list). */
  folderPickerInPanel: boolean;
  /** The composer accepts a file dragged from the host's file views (FILE_DRAG_MIME) and posts mentionDropped; the empty state then says so. */
  fileMentionDrop: boolean;
  /** The host window has a layout grid with a terminal pane; the chat header shows a Terminal toggle that posts `toggleTerminal`. */
  windowLayout: boolean;
  /** The host opens a chat's review tab (D60); the chat header shows the `chatChanges` counter, which posts `openChatReview`. */
  chatReview: boolean;
  /** Worktree chats (D30, D61): core posts `worktreeState` and accepts `worktreeAction` and `chatMove`. */
  worktrees: boolean;
  /** False: the chat's host refuses YOLO (a remote host's policy for the viewing client), the YOLO control is hidden and core answers a change with `permissionModeRefused`. */
  bypassPermissions: boolean;
  /** Global-scope memories live on the server the host runs on, not the user's own computer (the VS Code extension running on the workspace side of a Remote-SSH, WSL, Dev Containers or Codespaces window); their labels name the server. Optional on the wire: an older daemon's core omits it. */
  globalMemoryOnServer?: boolean;
  /** The host has the design preview; selects the FULL design rule set (`designRuleSet`), else REDUCED. Optional on the wire: an older daemon's core omits it. */
  designPreview?: boolean;
  /** The local desktop core runs ForgeService: Settings › Models & accounts › Git hosting shows the Git hosting group. Absent or false elsewhere. */
  forgeAccounts?: boolean;
  /** Artifact pages: a desktop core's chats (local and remote) write them, their cards and tabs show. Absent or false in VS Code. */
  artifacts?: boolean;
}

/** Where a worktree-capable chat works (D61). */
export type ChatPlace = "project" | "worktree";

export const WORKTREE_PHASES = ["none", "pending", "creating", "settingUp", "setupFailed", "createFailed", "ready", "deleted"] as const;
/** none: a project-folder chat with no worktree; pending: opted in, nothing created yet; deleted: the chat is read-only. */
export type WorktreePhase = (typeof WORKTREE_PHASES)[number];

export const WORKTREE_ACTIONS = ["cancelOptIn", "sendNow", "retry", "runInProjectFolder", "newChatInProject", "showSetupTerminal", "newChatInWorktree"] as const;
export type WorktreeAction = (typeof WORKTREE_ACTIONS)[number];

/** A chat's worktree state (D30, D61), sent only when `HostCapabilities.worktrees`. */
export interface WorktreeStateData {
  phase: WorktreePhase;
  place: ChatPlace;
  /** Idle, writable, and with a worktree or a trusted git project to create one in. */
  canHandOff: boolean;
  branch?: string;
  /** The branch checked out in the project folder. */
  baseBranch?: string;
  /** Uncommitted files the opt-in brings along (D63). */
  uncommittedCount?: number;
  /** Commits on `baseBranch` the worktree lacks. */
  behind?: number;
  /** `baseBranch` no longer holds the worktree's base commit. */
  targetRewritten?: boolean;
  /** The failed setup's exit code (phase setupFailed). */
  exitCode?: number;
  /** Why creation failed (phase createFailed): git's own words as written, or Damocles' refusal. */
  error?: LocalizedText;
  /** The project's display name; present whenever the chat has a worktree or a pending opt-in. */
  projectName?: string;
  /** Other chats of the project whose latest worktree entry places them in this chat's worktree; absent when 0. */
  sharedWith?: number;
  /** The setup command running now; `index` is 1-based (phase settingUp). */
  setupStep?: { command: string; index: number; total: number };
  /** The first prompt held while the worktree is created and set up (every holding phase, createFailed included). */
  heldPrompt?: { text: string; imageCount: number };
  /** A finish action runs on this chat's worktree; core refuses the chat's sends meanwhile. */
  finishing?: WorktreeFinishAction;
}

export type WorktreeFinishAction = "apply" | "merge" | "update" | "delete";

/**
 * heldPromptWaiting: a send while the first prompt waits for its worktree; worktreeFinishing: a send while a finish action
 * runs on the chat's worktree; heldPromptKept: a held first prompt that will not be sent (the chat left its opt-in, or a
 * draft the host kept across an unload or a quit); mcpResourceUnavailable: an attached MCP resource could not be sent (the
 * message's `detail` says which and why); modelSignInRequired: no signed-in model can run; modelUnavailable: the chat has
 * no model it can run, or its plan no longer includes the chat's model (`detail` says why); promptRejected: pi refused the
 * prompt before storing it, and the failure core sent with it says why: an `authFailure` card in the dock, else an error row
 * in the transcript; sendInProgress: another send, a turn or a compaction held the chat; queueRunEnded, queueBudgetStopped,
 * queueNoRuntime: a queued message core refused because the run it was typed for ended, because the budget stop is winding
 * the turn down, or because no agent session holds the chat.
 */
export type PromptReturnReason = "heldPromptWaiting" | "worktreeFinishing" | "heldPromptKept" | "mcpResourceUnavailable" | "conversationChanged" | "modelSignInRequired" | "modelUnavailable" | "promptRejected" | "sendInProgress" | "queueRunEnded" | "queueBudgetStopped" | "queueNoRuntime";

/** A provider with no Accounts row whose credential would let a model run: its name in Models & accounts, and what it takes. */
export interface ProviderCredentialNeeded { providerName: string; needs: "apiKey" | "signIn" }

/** Why a provider call failed on its account's credential (`authFailure`, `errorReplay`, `btwError`). */
export type AuthFailureReason = "rejected" | "noApiAccess" | "missing";

/** A provider call that failed on an account's credential: the Accounts row, and why. */
export interface AuthFailure { account: SettingsAccountId; reason: AuthFailureReason }

/** A chat review's scope (D60): the whole chat, or only its latest turn. */
export type ChatReviewScope = "chat" | "turn";

/** What the VS Code host supplies, and the webview's value until the host says otherwise; where the extension runs on a remote the host sends `globalMemoryOnServer: true` instead. */
export const VSCODE_HOST_CAPABILITIES: Readonly<HostCapabilities> = {
  voice: true,
  hostSpeechExtensions: true,
  hostSettingsEditor: true,
  diffReview: true,
  settingsSources: false,
  monaco: false,
  ideContext: true,
  damoclesTheme: false,
  settingsInPanel: true,
  historyInPanel: true,
  folderPickerInPanel: true,
  fileMentionDrop: false,
  windowLayout: false,
  chatReview: false,
  worktrees: false,
  bypassPermissions: true,
  globalMemoryOnServer: false,
  designPreview: false,
};

/** Text of a file or buffer the host shows in a chat panel editor; the host decides the body, the webview never reads files. */
export type EditorDocumentBody =
  /** `languageId` is a Monaco language id or 'plaintext'. */
  | { kind: "text"; content: string; languageId: string }
  | { kind: "tooLarge"; bytes: number; limitBytes: number }
  | { kind: "binary" }
  | { kind: "notAFile" }
  /** `error` is the system's own words for the failure. */
  | { kind: "unreadable"; error: string };

export interface EditorDocument {
  name: string;
  /** Absent for in-memory text (a proposal side, an untitled buffer). */
  path?: string;
  body: EditorDocumentBody;
}

/** Files up to 10 MiB open as text; past it the desktop editor asks first (Open Anyway), and elsewhere a file arrives as `tooLarge`. */
export const EDITOR_CONFIRM_DOCUMENT_BYTES: number = 10 * 1024 * 1024;

/** No file past 64 MiB opens or saves in the desktop editor; at most MAX_DATA_CHARS, the wire's bound on a file's bytes. */
export const EDITOR_HARD_MAX_DOCUMENT_BYTES: number = 64 * 1024 * 1024;

export type SettingsFileScope = "user" | "project" | "local";

/** Why a project or local settings file does not apply: no project is open, or the default project is untrusted. */
export type SettingsFileUnavailableReason = "noProject" | "untrusted";

export type SettingsFileAvailability = { available: true } | { available: false; reason: SettingsFileUnavailableReason };

/** Where a setting's effective value comes from when a `.damocles` project or local file supplies it. */
export interface SettingSource {
  scope: "project" | "local";
  /** Absolute path of the file. */
  path: string;
  /** The JSON value that file holds for the key. */
  value: unknown;
}

/** A quick-pick entry; when a select request carries `items`, the answer is the chosen item's `id`. */
export interface ExtensionUiItem {
  id: string;
  label: string;
  description?: string;
  detail?: string;
}

/** The prompt card a notification's action focuses. */
export type AttentionKind = 'approval' | 'plan' | 'question';

/** A desktop command that opens part of a chat's UI (AD11). */
export const CHAT_COMMANDS = [
  'contextUsage',
  'subscriptionUsage',
  'usageStatistics',
  'mcpServers',
  'tools',
  'memory',
  'rewind',
  'sideQuestion',
  'openSessionLog',
  'viewSessionPlan',
] as const;
export type ChatCommand = (typeof CHAT_COMMANDS)[number];

/** One queued message of a send that combined several: its id and the text and images it put back. */
export interface QueuedPart {
  messageId: string;
  content: UserContentBlock[];
}

export type ExtensionToWebviewMessage =
  | { type: "assistant"; data: AssistantMessage; parentToolUseId?: string | null }
  | { type: "partial"; data: PartialMessage; parentToolUseId?: string | null }
  /** A failed model call pi re-runs: the webview removes the assistant message `messageId` (its `partial`/`assistant` id), which a reload omits too. `parentToolUseId` names the nested agent whose transcript holds it, as on `error` and `statusUpdate`. */
  | { type: "assistantRetracted"; messageId: string; parentToolUseId?: string }
  | { type: "done"; data: ResultMessage }
  // `isCommandEcho` marks the echo of a slash command that commits no user entry; it is always injected too.
  /** `designMarkup`: the message is a preview's markup (PD-12), its files feedback/<feedbackId>.png and .json of the chat's design. */
  /** `designReferences`: the message's images core saves as the design's references (PD-40). */
  | { type: "userMessage"; content: string; contentBlocks?: UserContentBlock[]; terminalAttachments?: ChatAttachmentInfo[]; correlationId: string; promptIndex: number; isInjected?: boolean; isCommandEcho?: boolean; designMarkup?: DesignMarkupNote; designReferences?: DesignReferenceNote[] }
  | { type: "userMessageIdAssigned"; sdkMessageId: string; correlationId: string }
  | { type: "toolPending"; toolUseId: string; toolName: string; input: unknown; parentToolUseId?: string | null }
  /** `parentToolUseId` names the nested agent the error belongs to: a subagent's `Agent` call id or a team agent's id. */
  | { type: "error"; message: LocalizedText; parentToolUseId?: string }
  /**
   * `account`: the Accounts row whose credential the provider refused. `noApiAccess`: xAI answered 402, the account lacks API
   * access. `missing`: pi had no credential for the call, so the provider was never asked.
   */
  | ({ type: "authFailure"; message: string } & AuthFailure)
  /** With `account`, only that account's card clears: its credential changed. Without, every card clears. */
  | { type: "authFailureCleared"; account?: SettingsAccountId }
  /** `stored`: the conversation has a session file, so it is what a restart restores. pi writes none before the first prompt. */
  | { type: "sessionStarted"; sessionId: string; stored?: boolean }
  /**
   * The host bound this panel to a stored session from `resumeSession`; its history replay follows. `continued`: the panel
   * goes on with the conversation it shows (a hand-off, D61), so the composer and its draft stay.
   */
  | { type: "resumeAccepted"; sessionId: string; continued?: true }
  /** `elapsedMs`: how long the open turn has run, sent by a live snapshot so a joining or reloaded view's clock matches a view that watched. */
  | { type: "processing"; isProcessing: boolean; elapsedMs?: number }
  | { type: "storedSessions"; sessions: StoredSession[]; hasMore?: boolean; nextOffset?: number; isFirstPage?: boolean }
  /** `sessionId`: the stored conversation whose replay follows, which a send before its `sessionStarted` names; absent, the panel shows none. */
  | { type: "sessionCleared"; pendingMessage?: { content: string; correlationId: string }; sessionId?: string }
  | { type: "conversationCleared" }
  | { type: "sessionRenamed"; sessionId: string; newName: string }
  | { type: "sessionDeleted"; sessionId: string }
  | { type: "notification"; message: LocalizedText; notificationType: string }
  | { type: "accountInfo"; data: AccountInfo }
  | { type: "availableModels"; models: ModelInfo[] }
  | { type: "systemInit"; data: SystemInitData }
  /**
   * `settingSources` is present only when `HostCapabilities.settingsSources`; a key absent from it resolves from the user file or the default.
   * `workspaceWritable` is false in an untrusted folder, whose Workspace section core refuses to write.
   * `writableKeys` goes only to a settings view attached with a scope tab: the keys that tab may write, which it lists.
   */
  | { type: "settingsUpdate"; settings: ExtensionSettings; workspaceWritable: boolean; settingSources?: Record<string, SettingSource>; writableKeys?: string[] }
  | { type: "hostCapabilities"; capabilities: HostCapabilities }
  /** Core refused a permission change: YOLO on a host whose policy refuses it, or a mode core does not know. */
  | { type: "permissionModeRefused"; mode: string; reason: "remote-host" | "unknown-mode" }
  /**
   * Sent after each settings write; `key` is the damocles.* key the row that asked shows, `scope` and `file` where the value
   * the setter wrote now comes from. A write that left its key at the default reports the setter's home scope and no file.
   */
  | { type: "settingWriteResult"; key: string; ok: true; scope: SettingsFileScope; file?: string }
  | { type: "settingWriteResult"; key: string; ok: false; error: LocalizedText }
  /** An approval diff only (D15): `approvalId` is the `toolUseId` of the pending `requestPermission` the diff belongs to. Every other diff opens in the host's editor. */
  | { type: "editorShowDiff"; viewId: string; title: LocalizedText; purpose: "proposal"; approvalId: string; original: EditorDocument; modified: EditorDocument }
  /** An unknown `viewId` is ignored. */
  | { type: "editorCloseView"; viewId: string }
  | { type: "settingsFileAvailability"; files: Record<SettingsFileScope, SettingsFileAvailability> }
  | { type: "supportedCommands"; commands: SlashCommandInfo[] }
  | { type: "budgetWarning"; currentSpend: number; limit: number; percentUsed: number }
  | { type: "budgetExceeded"; finalSpend: number; limit: number }
  /** `toolExposureScopes` lists the settings scopes a per-tool exposure can be saved to in this panel's folder, lowest first. */
  | ({ type: "mcpServerStatus"; servers: McpServerStatusInfo[]; mcpEnabled: boolean; configErrors: McpConfigError[]; toolExposureScopes: McpToolExposureScope[] } & McpLocalUnignoredFlag)
  // Replies to the resource picker's requests; `error` is the localized reason a request failed, with its lists empty.
  | { type: "mcpResources"; requestId: string; resources: McpResourceRow[]; nextCursor?: string; error?: LocalizedText }
  | { type: "mcpResourceTemplates"; requestId: string; templates: McpResourceTemplateRow[]; nextCursor?: string; error?: LocalizedText }
  // notDirectory: the read returned content under the URI itself, so the row is a resource to attach
  | { type: "mcpResourceChildren"; requestId: string; children: McpResourceRow[]; error?: LocalizedText; notDirectory?: true }
  // No values from a server without the `completions` capability or on a failed request.
  | { type: "mcpResourceCompletion"; requestId: string; values: string[] }
  // refused: the localized reason nothing was attached
  | { type: "mcpResourceAttached"; requestId: string; refused?: LocalizedText }
  | { type: "checkpointInfo"; userMessageIds: string[] }
  | { type: "togglePromptNavigator" }
  | { type: "rewindComplete"; rewindToMessageId: string; option: RewindOption; promptContent?: string; fileRewindWarning?: string }
  | { type: "rewindError"; message: LocalizedText }
  | { type: "rewindUndone" }
  /** Replies to `requestSkippedFiles` with the same `target`; a failed read carries no reason, which the host logs. */
  | { type: "skippedFiles"; target: SkippedFilesTarget; files: SkippedFile[] | null }
  | { type: "toolStreaming"; messageId: string; tool: { id: string; name: string; input: Record<string, unknown> }; contentBlocks: ContentBlock[]; parentToolUseId?: string | null }
  | { type: "toolCompleted"; toolUseId: string; toolName: string; result: string; parentToolUseId?: string | null; durationMs?: number; imageCount?: number }
  /** Replies to `requestToolResultImages`; `[]` means unavailable, for any reason; read failures are logged. */
  | { type: "toolResultImages"; requestId: string; images: ImageBlock[] }
  /** Replies to `requestDesignPreviewImage`: the option's screen at the design's primary width, or why there is none. Kept in component state only. */
  | { type: "designPreviewImage"; requestId: string; image?: DesignPreviewImage; error?: LocalizedText }
  /**
   * An artifact's thumbnail as a JPEG data URL, absent while it has none; the answer to `requestArtifactThumbnail`, and sent unasked
   * once the tab stored one. Kept only in `utils/result-image-cache.ts`.
   */
  | { type: "artifactThumbnail"; artifactId: string; dataUrl?: string }
  /** The project's artifacts for this chat: the answer to `requestArtifactList`, and sent unasked whenever the list changes. */
  | { type: "artifactList"; list: ArtifactList }
  /** The gallery tab `openArtifactGallery` asked for is open. */
  | { type: "artifactGalleryOpened" }
  /** Replies to `replayDesignJourney` once the replay ended, or with why it did not run. */
  | { type: "designJourneyReplayed"; toolCallId: string; ok: boolean; error?: LocalizedText }
  /** Desktop main's, never core's: an image for the chat's composer, from the design preview's Screenshot (PD-40). */
  | { type: "composerAddImage"; image: DesignPreviewImage; origin: UserImageOrigin }
  | { type: "toolFailed"; toolUseId: string; toolName: string; error: string; isInterrupt?: boolean; parentToolUseId?: string | null; durationMs?: number }
  | { type: "toolAbandoned"; toolUseId: string; toolName: string; parentToolUseId?: string | null; reason: ToolAbandonReason }
  /** No live shell call matched the cancel, so the optimistic "Stopping..." state has nothing to clear it.
   *  Match on `requestId` when present, else fall back to `toolUseId`. Not an error: the ordinary case is
   *  a click landing after the call finished. */
  | { type: "toolCancelRejected"; toolUseId: string; requestId?: string }
  /** Sent ahead of the call's `toolCompleted` or `toolFailed`, so a card never shows its end status without its details. */
  | { type: "toolMetadata"; toolUseId: string; metadata: ToolResultMetadata }
  /** A `stopSubagent` that stopped nothing because the agent had already finished, so its "Stopping..." state clears. */
  | { type: "subagentStopRejected"; agentId: string }
  /** A `cancelTeam` that stopped nothing because the team had already finished, so its "Stopping..." state clears. */
  | { type: "teamCancelRejected"; teamId: string }
  | { type: "subagentStart"; agentId: string; agentType: string; toolUseId?: string; isBackground?: boolean; description?: string; resumedFrom?: string }
  | { type: "subagentStop"; agentId: string; toolUseId?: string; lastAssistantMessage?: string }
  | { type: "stopInfo"; lastAssistantMessage?: string }
  | { type: "subagentModelUpdate"; agentToolId: string; model?: string; effort?: import('../effort-badge').EffortBadgeLevel }
  | { type: "subagentTemplateUpdate"; agentToolId: string; templatePath: string }
  | { type: "subagentUsageUpdate"; agentToolId: string; usage: AgentUsageTotals; dollarBilled?: boolean; estimatedCharge?: true }
  | { type: "subagentMessagesUpdate"; agentToolId: string; messages: HistoryAgentMessage[] }
  | { type: "sessionCancelled" }
  | { type: "sessionStart"; source: "startup" | "resume" | "clear" | "compact" }
  | { type: "preCompact"; trigger: CompactionTrigger }
  | { type: "compactBoundary"; preTokens: number; postTokens?: number; trigger: CompactionTrigger; summary?: string; timestamp?: number; isHistorical?: boolean; entryId?: string; billedTokens?: number; billedCost?: number }
  | { type: "compactionAborted"; trigger: CompactionTrigger; willRetry: boolean; errorMessage?: string; timestamp: number }
  | { type: "cacheMissNotice"; missedTokens: number; missedCost: number; idleMs: number; modelChanged: boolean; timestamp: number }
  | { type: "thinkingDroppedNotice"; provider: ReasoningDropProvider; count: number; reasons: ThinkingDroppedReason[]; timestamp: number }
  /** What one cache-warming request billed, in USD. */
  | { type: "cacheWarmingNotice"; cost: number; note?: LocalizedText; timestamp: number }
  | { type: "compactSummary"; summary: string }
  | { type: "contextUsage"; data: ContextUsageData | null; reason?: "busy" | "noQuery" }
  | { type: "subscriptionUsage"; data: SubscriptionUsageData }
  | { type: "usageStatsProgress"; requestId: string; filesDone: number; filesTotal: number }
  | { type: "usageStats"; requestId: string; final: boolean; report: UsageStatsReport | null; error?: LocalizedText }
  | { type: "contextUsageSummary"; totalTokens: number; maxTokens: number; percentage: number }
  | { type: "tokenUsageUpdate"; inputTokens?: number; cacheCreationTokens?: number; cacheReadTokens?: number }
  /** The conversation's own spend over every entry in its file, abandoned branches included, and its own user prompts on the current branch. */
  | { type: "sessionUsage"; usage: AgentUsageTotals; numTurns: number }
  | { type: "rewindHistory"; prompts: RewindHistoryItem[]; restorePoints: RestorePoint[]; canFork: boolean }
  | { type: "prefillInput"; text: string }
  // desktop: text the host puts in the composer after its draft, which it never replaces (the Graph's Explain Changes)
  | { type: "composerAppend"; text: string }
  /** A prompt core did not send goes back into the composer, text and images; `reason` says why. */
  // detail: localized text the reason alone cannot carry; account: the Accounts row settings open at, whose sign-in lets the
  // chat's model run (modelSignInRequired, modelUnavailable) or whose credential failed (promptRejected, the `authFailure`
  // card's account); credential: instead of an account, the provider whose Models & accounts page settings open at, by its
  // name there, and whether its key or its sign-in lets the chat's model run; correlationId: the transcript's echo of the
  // prompt, which the transcript drops; parts: the queued messages a send of several combined, whose text `content` joins,
  // each for the view that queued it.
  | { type: "promptReturned"; content: UserContentBlock[]; reason: PromptReturnReason; detail?: LocalizedText; account?: SettingsAccountId; credential?: ProviderCredentialNeeded; correlationId?: string; parts?: QueuedPart[] }
  | { type: "userReplay"; content: string; contentBlocks?: ContentBlock[]; terminalAttachments?: ChatAttachmentInfo[]; designMarkup?: DesignMarkupNote; designReferences?: DesignReferenceNote[]; isSynthetic?: boolean; sdkMessageId?: string; isInjected?: boolean; isMidStream?: boolean; steerTarget?: { agentId: string; agentType?: string; description?: string }; promptIndex?: number; timestamp?: number }
  | { type: "assistantReplay"; content: string; thinking?: string; tools?: HistoryToolCall[]; contentBlocks?: ContentBlock[]; effort?: import('../effort-badge').EffortBadgeLevel }
  /** `authFailure`: the call failed on that account's credential, refused or missing, which the live view showed as its card. */
  | { type: "errorReplay"; content: LocalizedText; authFailure?: AuthFailure }
  | { type: "promptHistory"; history: string[]; hasMore: boolean }
  | { type: "promptHistoryPush"; entry: string }
  | { type: "panelFocused" }
  | { type: "workspaceFiles"; files: WorkspaceFileInfo[] }
  /** Insert `@<display> ` at the composer caret, exactly as an @ autocomplete file pick does; `path` is the absolute path core resolved inside the chat's folder. */
  | { type: "insertMention"; path: string; display: string }
  | {
      type: "requestPermission";
      toolUseId: string;
      /** Any other tool gets the generic prompt, which shows `toolInput`. */
      toolName: string;
      toolInput: Record<string, unknown>;
      filePath?: string;
      /** Edit and Write: the change's patch with real line numbers, as its result records it (`FilePatch`). */
      patch?: string;
      patchOmitted?: import('./file-patch').FilePatchOmitted;
      /** Edit and Write: the host's editor holds unsaved changes to the file, which the diff of the file on disk leaves out. */
      unsavedChanges?: true;
      command?: string;
      /** GenerateImage only: the text sent to the image model. A GenerateImage request carries no diff. */
      prompt?: string;
      /** GenerateImage only: the OpenRouter image model the call is billed for. */
      imageModel?: string;
      /** The transcript that holds the call's card; a team agent's card is in the team view, which takes no prompt status. */
      owner: PromptOwner;
      parentToolUseId?: string | null;
      editLineNumber?: number;
      suggestions?: PermissionUpdate[];
      /** Set for a write to an authority file; the request then carries no `suggestions` and no `alwaysAllowLabel`. */
      controlFile?: ControlFilePrompt;
    } & PermissionDetail
  /**
   * The prompt closed without the user's answer: an abort ended it, or `approvedBy`, the permission state
   * it no longer asks under, approved it. The tool's own lifecycle sets the card's status.
   */
  | { type: "permissionAutoResolved"; toolUseId: string; parentToolUseId?: string | null; approvedBy?: PromptApprover }
  | { type: "customSlashCommands"; commands: SlashCommandItem[]; withheldRoots?: WithheldRootInfo[] }
  | { type: "steerTargets"; agents: SteerTargetInfo[] }
  | { type: "customAgents"; agents: CustomAgentInfo[] }
  | { type: "messageQueued"; message: QueuedMessage }
  | { type: "queueProcessed"; messageId: string }
  /** `designMarkup`: the one message is a markup steered mid-run (D94), shown with its card as `userMessage` shows one. */
  | { type: "queueBatchProcessed"; messageIds: string[]; combinedContent: string; contentBlocks?: UserContentBlock[]; designMarkup?: DesignMarkupNote }
  /**
   * `messageId`: a queued chip's id, or the correlation id of a prompt pi queued into the running run.
   * `returnToInput`: the message was never sent, and goes back into the composer rather than away.
   * `sentAs`: the correlation id of the send that took the message's text, with the other messages queued beside it.
   */
  | { type: "queueCancelled"; messageId: string; returnToInput?: boolean; sentAs?: string }
  | { type: "flushedMessagesAssigned"; queueMessageIds: string[]; sdkMessageId: string }
  | ({ type: "mcpConfigUpdate"; servers: McpServerStatusInfo[]; configErrors: McpConfigError[] } & McpLocalUnignoredFlag)
  /** Rules naming renamed MCP tools in files Damocles does not rewrite; each file and rule is sent once. */
  | { type: "mcpRenamedToolRules"; notices: McpRenamedToolRuleNotice[] }
  /**
   * The outcome of one `mcpAddServer`/`mcpUpdateServer`/`mcpDeleteServer`. Sent for every attempt,
   * success or failure, so the form can stay open holding the user's typed definition until the write
   * is known to have landed — a dialog that closes on send loses everything the user entered on any
   * rejection the webview could not predict.
   */
  | { type: "mcpWriteResult"; requestId: string; ok: true }
  | { type: "mcpWriteResult"; requestId: string; ok: false; error: McpWriteErrorInfo }
  | { type: "toolStatus"; data: ToolsSnapshot }
  | { type: "imageGenerationSettings"; settings: ImageGenerationSettings }
  | { type: "projectTrust"; trusted: boolean }
  | { type: "requestQuestion"; toolUseId: string; questions: Question[]; owner: PromptOwner; parentToolUseId?: string | null }
  | { type: "requestForm"; toolUseId: string; form: FormSchema; owner: PromptOwner; parentToolUseId?: string | null }
  /**
   * A turn waits, while its pinned device is not attached, for that device's `provider` sign-in (a pi provider id, Sign-in
   * needed), a prompt of kind `signIn`; every view showing it belongs to another device, so it offers "Continue with my sign-in".
   * reason: the device is attached and its sign-ins or user rules are not known yet, and why; the card says it instead.
   */
  | { type: "signInRequest"; requestId: string; provider: string; reason?: LocalizedText }
  /** The wait ended: a push from the pinned device, a continue, or Stop. */
  | { type: "signInResolved"; requestId: string }
  | { type: "ideContextUpdate"; context: IdeContextDisplayInfo | null }
  // the composer's pending attachments (terminal output, commits, MCP resources), whole list, on every change; focusComposer: the user just added one;
  // refused: the attachments a draft's restore refused, whole list, absent when none (a refused Re-attach or Retry sets the entry's failed and reason)
  | { type: "terminalAttachmentsUpdate"; attachments: ChatAttachmentInfo[]; focusComposer?: true; refused?: RestoredAttachmentRefusal[] }
  | {
      type: "requestPlanApproval";
      toolUseId: string;
      planContent: string;
      /** The call's plan version, as its result records it under `PLAN_VERSION_DETAIL_KEY`. */
      planVersion?: number;
      /** The parent's own design at the version the approval records under `DESIGN_VERSION_DETAIL_KEY`; absent without a link or a delivered version. */
      designLink?: PlanApprovalDesignLink;
      /** One card per linked design (the own design and each import) with a delivered version, in link order; absent when none has one. A page without it shows `designLink`. */
      designLinks?: PlanApprovalDesignLink[];
      owner: PromptOwner;
      parentToolUseId?: string | null;
    }
  | {
      type: "requestSkillApproval";
      toolUseId: string;
      skillName: string;
      skillDescription?: string;
      owner: PromptOwner;
      parentToolUseId?: string | null;
    }
  | {
      type: "interruptRecovery";
      correlationId: string;
      promptContent: string;
      /** The typed text and images, for a prompt sent with images. */
      contentBlocks?: UserContentBlock[];
      /** As `promptReturned`'s: the queued messages a send of several combined. */
      parts?: QueuedPart[];
    }
  | { type: "languageChange"; locale: string }
  | { type: "showPlanContent"; content: string; filePath: string }
  /** `modifiedAt` is epoch milliseconds. `listFailed` answers a listing that threw, so the overlay leaves its loading state and still offers Browse. */
  | { type: "planFileCandidates"; files: { id: string; relativePath: string; modifiedAt: number }[]; hasPlan: boolean; listFailed?: true }
  | { type: "contextWarning"; level: ContextWarningLevel }
  | { type: "autoCompactTriggering"; percentUsed: number; trigger: Exclude<CompactionTrigger, "manual"> }
  | { type: "autoCompactComplete" }
  | { type: "autoCompactConfigUpdate"; config: AutoCompactConfig }
  | { type: "memoriesUpdate"; memories: MemoryEntry[]; hasMoreObservations?: boolean; observationCursor: ObservationCursor | null }
  | { type: "moreObservationsLoaded"; observations: MemoryEntry[]; hasMore: boolean; nextCursor: ObservationCursor | null }
  // requestId echoes a panel createMemory so only the matching in-flight create settles its token;
  // absent for chat /remember and consolidation, which must never settle a panel create.
  | { type: "memoryCreated"; memory: MemoryEntry; requestId?: string }
  // Targeted in-place replace for edits. replacedId set only when a version-chain
  // edit produced a new id (old id no longer is_latest); else same id replaced.
  | { type: "memoryUpdated"; memory: MemoryEntry; replacedId?: string }
  | { type: "memoryDeleted"; id: string }
  | { type: "searchResults"; results: SearchResult[]; query?: string }
  | { type: "openMemoryPanel" }
  // requestId echoes a panel createMemory so a failed create settles only its own token; a pin/delete
  // /forget failure carries source:'panel' but no requestId, so it never settles an in-flight create.
  // `code` is set exactly when source is "audit"; the webview localizes it and logs `message`.
  | { type: "memoryError"; message: LocalizedText; source?: "consolidation" | "panel" | "audit"; requestId?: string; code?: MemoryAuditErrorCode }
  | { type: "memoryPinned"; id: string }
  | { type: "memoryUnpinned"; id: string }
  | { type: "memoryForgotten"; id: string; count: number }
  | { type: "memoryUnforgotten"; id: string; count: number }
  | { type: "memoryHistory"; id: string; entries: MemoryEntry[] }
  | { type: "relatedMemories"; id: string; entries: MemoryEntry[] }
  // savedSection is set when profileData follows a specific section save, so the panel confirms and
  // re-seeds ONLY that section (leaving unsaved drafts in the others untouched).
  | { type: "profileData"; project: UserProfile; global: UserProfile; savedSection?: { scope: "project" | "global"; section: "static" | "dynamic" } }
  // A failed section save: the panel clears that section's pending flag (keeping the draft) so a later
  // unrelated profileData can't silently overwrite the user's unsaved edit with the old server value.
  | { type: "profileSectionError"; scope: "project" | "global"; section: "static" | "dynamic"; message: LocalizedText }
  // This computer's notes and global memories for a remote chat's page (REMOTE_CHAT_LOCAL_POSTS): only this computer's core
  // and main post these types, and main refuses them from a remote core. available is false while memory is off here.
  | { type: "userMemoriesUpdate"; memories: MemoryEntry[]; available: boolean }
  | { type: "userProfileData"; global: UserProfile; available: boolean; savedSection?: { scope: "global"; section: "static" | "dynamic" } }
  | { type: "userMemoryHistory"; id: string; entries: MemoryEntry[] }
  | { type: "userRelatedMemories"; id: string; entries: MemoryEntry[] }
  | { type: "userMemoryCreated"; memory: MemoryEntry; requestId?: string }
  | { type: "userMemoryDeleted"; id: string }
  | { type: "userMemoryPinned"; id: string }
  | { type: "userMemoryUnpinned"; id: string }
  | { type: "userMemoryForgotten"; id: string; count: number }
  | { type: "userMemoryUnforgotten"; id: string; count: number }
  // request is the message that failed (USER_MEMORY_VIEW_SOURCES tells a change from a read); requestId echoes a createUserMemory.
  | { type: "userMemoryError"; message: LocalizedText; request: UserMemoryViewRequest; requestId?: string }
  | { type: "userProfileSectionError"; section: "static" | "dynamic"; message: LocalizedText }
  | { type: "consolidationPendingCount"; count: number; setAside: number }
  | { type: "consolidationPreview"; candidates: PendingConsolidationCandidate[] }
  // `pass` (from 1) and `runSoFar` (the run's result over its ended passes) ride only on `running: true`, sent at every pass start and on overlay-open replay.
  | { type: "consolidationRunning"; running: boolean; pass?: number; runSoFar?: ConsolidationResult }
  | { type: "consolidationProgress"; event: ConsolidationPhaseEvent }
  | { type: "consolidationResult"; result: ConsolidationResult }
  | { type: "memoryAuditState"; state: MemoryAuditStatePayload }
  | { type: "memoryAuditProgress"; progress: MemoryAuditProgress }
  // Null when the memory store is unavailable: no banner, and nothing to report.
  | { type: "memoryAuditSummary"; summary: MemoryAuditSummary | null }
  | { type: "memoryAuditResult"; result: MemoryAuditResult }
  | { type: "memoryAuditCancelResult"; result: MemoryAuditCancelResult }
  | { type: "modelUpdate"; activeModel: string; defaultModel: string; contextWindowSize: number }
  // `switched` is set only when the panel moved to a new folder with a fresh conversation; without it the
  // message is state only, and the webview reverts any optimistic selection to `panelFolderKey`.
  | { type: "workspaceFolderUpdate"; folders: WorkspaceFolderInfo[]; panelFolderKey: string; defaultFolderKey: string; switched?: boolean }
  | { type: "panelThinkingUpdate"; panel: PanelThinkingState; panelModel: string; defaults: PanelThinkingState; defaultsModel: string }
  | { type: "contextInjectionLoaded"; promptIndex: number; memoryData: MemoryInjectionDisplay | null }
  | { type: "contextInjectionStarted"; promptIndex: number }
  | { type: "memoryInjectionUpdate"; promptIndex: number; data: MemoryInjectionDisplay }
  | { type: "contextInjectionComplete"; promptIndex: number }
  | { type: "voiceRecordingStarted" }
  | { type: "transcriptionResult"; text: string }
  | { type: "transcriptionError"; message: LocalizedText }
  | { type: "voiceConfigUpdate"; config: VoiceConfig; hasApiKey: boolean }
  | { type: "voiceRuntimeStatus"; status: VoiceRuntimeStatus }
  | { type: "voiceSidecarStatus"; state: "stopped" | "loading" | "ready" | "error" | "restarting"; device?: "cuda" | "cpu"; vramMbFree?: number; modelsLoaded?: string[]; message?: LocalizedText }
  | { type: "voiceWakeDetected"; confidence: number }
  | { type: "voiceWakeAborted"; reason: "no-speech" | "user-cancel" }
  | { type: "voiceVadStarted" }
  | { type: "voiceVadEnded" }
  | { type: "voiceTranscriptFinal"; text: string; durationMs: number }
  | { type: "voiceTtsAudioChunk"; chunkBase64: string; sampleRate: number }
  | { type: "voiceTtsDone" }
  | { type: "voiceMicUnavailable"; reason: "denied" | "stolen" | "no-device" }
  | { type: "voiceModelDownloadProgress"; modelId: string; bytesReceived: number; bytesTotal: number; status: "downloading" | "verifying" | "done" | "error"; message?: LocalizedText }
  | { type: "voiceModelDownloadAllDone" }
  | { type: "voiceModelDownloadCancelled" }
  | { type: "voiceModelUpgradeAvailable"; upgrades: { modelId: string; description: string; installedVersion: string; newVersion: string; bytesDelta: number; totalBytes: number; licenseUrl: string; license: string; gated: boolean }[] }
  | { type: "voiceFirstRunRequired"; reason: "missing-runtime" | "missing-models" | "first-time" }
  | { type: "voiceFilesSizeUpdate"; bytes: number }
  | { type: "voiceCpuFallbackActive"; reason: "no-cuda" | "low-vram" | "user-pref" | "cuda-oom-fallback" | "tts-unloaded" }
  | { type: "voiceTurnLost"; reason: "sidecar-crash" | "timeout" }
  /** With `parentToolUseId`, a `ready` ends that nested agent's retry wait and nothing else. */
  | { type: "statusUpdate"; status: "compacting" | "ready"; permissionMode?: string; parentToolUseId?: string }
  /** pi is waiting out the backoff before re-sending a failed model call; `attempt` of `maxAttempts` retries. A `ready` status, sent when the retried call starts or the retry ends, ends it. `parentToolUseId` names the nested agent waiting. */
  | { type: "statusUpdate"; status: "retrying"; attempt: number; maxAttempts: number; parentToolUseId?: string }
  /** A stopped nested agent whose run outlasted `WIND_DOWN_NOTICE_MS` winding down, and what pi awaits; null once the run settled. Display only. */
  | { type: "statusUpdate"; status: "windingDown"; windDown: import('./wind-down').AgentWindDown | null; parentToolUseId: string }
  /** A subagent waiting for a free slot under `damocles.subagents.maxConcurrent`; false once its run starts. Display only. */
  | { type: "statusUpdate"; status: "queued"; queued: boolean; parentToolUseId: string }
  | { type: "taskStarted"; taskId: string; toolUseId?: string; description: string; taskType?: string; isBackground?: boolean }
  | { type: "taskNotification"; taskId: string; toolUseId?: string; status: "completed" | "failed" | "stopped"; summary: string; outputFile: string | null; usage?: { totalTokens: number; toolUses: number; durationMs: number } }
  | { type: "toolProgress"; toolUseId: string; toolName: string; parentToolUseId: string | null; elapsedTimeSeconds: number; taskId?: string; output?: string; outputTruncated?: boolean }
  | { type: "toolUseSummary"; summary: string; precedingToolUseIds: string[] }
  | { type: "hookLifecycle"; hookId: string; hookName: string; hookEvent: string; phase: "started" | "progress" | "response"; output?: string; exitCode?: number; outcome?: "success" | "error" | "cancelled" }
  | { type: "configChange"; source: 'user_settings' | 'project_settings' | 'local_settings' | 'policy_settings' | 'skills'; filePath?: string }
  | { type: "taskProgress"; taskId: string; toolUseId?: string; description: string; summary?: string; lastToolName?: string; usage?: { totalTokens: number; toolUses: number; durationMs: number } }
  | { type: "requestElicitation"; elicitationId: string; serverName: string; message: string; mode: 'form' | 'url'; url?: string; requestedSchema?: Record<string, unknown> }
  | { type: "sessionTagged"; sessionId: string; tag: string | null }
  | { type: "btwStreaming"; btwId: string; text: string }
  | { type: "btwComplete"; btwId: string; text: string }
  /**
   * `authFailure`: the aside's call failed on that account's credential, shown as the transcript's notice with `message` behind
   * Details, except for `missing`, whose `message` is pi's and never shown.
   */
  | { type: "btwError"; btwId: string; message: LocalizedText; authFailure?: AuthFailure }
  | { type: "backgroundTaskStarted"; task: import('./background-tasks').BackgroundTask }
  // `requestId` echoes the `steerAgent` this answers; a steer the extension sends on its own carries none.
  | { type: "subagentSteered"; agentId: string; toolUseId: string | null; agentType?: string; description?: string; message: string; images?: ImageBlock[]; requestId?: string; status: 'steered' | 'queued' | 'finished' | 'failed' | 'not-found'; team?: { teamId: string; teamTitle: string; memberName: string; role: 'lead' | 'specialist' } }
  | { type: "backgroundTaskCompleted"; taskId: string; status: 'completed' | 'failed' | 'stopped' }
  | { type: "backgroundTaskResult"; taskId: string; toolUseId: string; result: string; summary: string }
  | { type: "browserElementPicked"; element: import('./browser').ElementAttachment }
  | { type: "browserStatusUpdate"; connected: boolean }
  | { type: "teamStarted"; team: import('./team').TeamState }
  | { type: "teamPhaseUpdate"; teamId: string; phase: import('./team').TeamPhase }
  // A partial delta. An absent field means the sender has nothing new to say about it, not a reset.
  // `attempt` rides only on a launch, and an advance is what tells the card its work fields start over.
  // `result` is what the settle recorded in `agent-completed`, so the card matches a reload. `stopReason` null ends a rejection's park.
  | { type: "teamAgentStatusUpdate"; teamId: string; agentId: string; status: import('./team').TeamAgentStatus; description?: string | null; task?: string | null; progressSummary?: string; logFilePath?: string | null; model?: string; dollarBilled?: boolean; estimatedCharge?: true; attempt?: number; effort?: import('../effort-badge').EffortBadgeLevel | null; stopwatch?: import('../team-stopwatch').Stopwatch; result?: string | null; stopReason?: import('./team').TeamStopReason | null }
  | { type: "teamAgentToolCall"; teamId: string; agentId: string; toolName: string; toolInput: Record<string, unknown> }
  | { type: "teamMessage"; teamId: string; message: import('./team').TeamMessage }
  | { type: "teamScratchpadUpdate"; teamId: string; entry: import('./team').ScratchpadEntry }
  | { type: "teamCompleted"; teamId: string; status: 'completed' | 'failed' | 'cancelled'; result: string | null; run: import('./team').TeamRunSummary }
  | { type: "teamAgentStreamDelta"; teamId: string; agentId: string; deltaType: 'thinking' | 'text'; text: string }
  | { type: "teamAgentAssistant"; teamId: string; agentId: string; messageId: string; content: import('./team').TeamAgentContentBlock[]; timestamp: number }
  | { type: "teamAgentUserMessage"; teamId: string; agentId: string; content: string; images?: ImageBlock[]; timestamp: number }
  | { type: "teamAgentToolProgress"; teamId: string; agentId: string; toolUseId: string; output: string; outputTruncated?: boolean }
  // What the gate recorded for a member's running call (`gate-details.ts`), merged into its card's metadata.
  | { type: "teamAgentToolMetadata"; teamId: string; agentId: string; toolUseId: string; metadata: ToolResultMetadata }
  // `metadata` is the team path's only carrier for a tool result's `details`; the other two producers emit `toolMetadata`.
  | { type: "teamAgentToolResult"; teamId: string; agentId: string; toolUseId: string; result: string; isError?: boolean; imageCount?: number; metadata?: Record<string, unknown> }
  | { type: "teamAgentUsageUpdate"; teamId: string; agentId: string; totalInputTokens: number; totalOutputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; costUsd: number }
  // `streaming`: a running member's open message so far, which replaces what the page streams for it
  | { type: "teamAgentDataLoaded"; teamId: string; agentId: string; messages: import('./team').TeamAgentHistoryMessage[]; streaming?: { text: string; thinking: string; isThinkingPhase: boolean } }
  /**
   * `pendingPrompts` is every unanswered prompt with its owner, in the order raised; non-empty exactly when `state` is `requires_action`.
   * `windDown` is present while the main chat's stopped run outlasts `WIND_DOWN_NOTICE_MS` winding down. Display only.
   */
  | { type: "sessionStateChanged"; state: 'idle' | 'running' | 'requires_action'; sessionId: string; pendingPrompts: readonly PendingPromptOwner[]; windDown?: import('./wind-down').AgentWindDown }
  // The user chose a notification's action: focus that prompt's card (a user action, so it takes focus).
  | { type: "focusAttention"; kind: AttentionKind }
  | { type: "openTeamOverlay"; teamId: string }
  // A desktop command for this chat's UI (AD11); the only path from a command to a chat.
  | { type: "runChatCommand"; command: ChatCommand }
  // Whether the window shows its terminal pane, and Toggle Terminal's shortcut as the platform writes it, for the chat header's
  // Terminal toggle (HostCapabilities.windowLayout).
  | { type: "terminalShown"; shown: boolean; shortcut: string }
  // What the chat changed (D60), sent only when HostCapabilities.chatReview: lines added and removed over its files, and the
  // number of files; all zero hides the counter.
  | { type: "chatChanges"; added: number; removed: number; files: number }
  // The chat's worktree state (D30, D61); its one publisher is the session's SessionWorktree (publish, and publishStored for
  // the place a stored file gives before the session starts).
  | ({ type: "worktreeState" } & WorktreeStateData)
  // A resumed or restored chat has no worktree state to show (an untrusted project, or no repository source control has
  // open); it answers a webview waiting for the place, as worktreeState does.
  | { type: "noWorktreeState" }
  // One publisher, PiSession.publishDesignState(): `design` only in a design chat, `link` only in a parent with its own link.
  // `openInBrowser`: the host's rule set opens designs in the browser from a chat's buttons (`openInBrowserFromChat`); a core
  // that predates it omits it, which hides them. `openPreview`: the host has the preview tab (the rule set's `preview`); a core
  // that predates it omits it, which hides Open preview.
  | { type: "designState"; design: DesignChatStateView | null; link: DesignLinkStateView | null; openInBrowser?: boolean; openPreview?: boolean }
  // Posted when the `damocles-design-result` entry commits, and by the history replay at its place (`replayed`).
  | { type: "designResult"; entryId: string; result: DesignResultView; replayed?: true }
  // Posted when the `damocles-design-brief` entry commits, and by the history replay at its place (`replayed`).
  | { type: "designBrief"; entryId: string; brief: DesignBriefView; replayed?: true }
  // An end-of-turn check of artifact pages: posted when its `damocles.artifact-check` entry commits, and by the history replay at its place (`replayed`).
  | { type: "artifactCheck"; entryId: string; note: ArtifactCheckNote; replayed?: true }
  // An answer to a page's access prompt: posted when its `damocles.artifact-access` entry commits, and by the history replay at its place (`replayed`).
  | { type: "artifactAccess"; entryId: string; note: ArtifactAccessNote; replayed?: true }
  // Replies to every `requestDesignFiles`, sorted by path; `failed`: the folder could not be listed, or is not this chat's design.
  | { type: "designFiles"; designId: string; files: DesignFileInfo[]; failed?: true }
  /**
   * A prompt of kind `designVersion` (PD-29): design `toVersion` was delivered after the plan was approved against `fromVersion` (0: none).
   * `changes` are structured, so the view words them; a decision's title and chosen value are the designer's own words.
   */
  | { type: "requestDesignVersionDecision"; promptId: string; designId: string; fromVersion: number; toVersion: number; changes: DesignChange[]; owner: PromptOwner }
  /** The prompt closed: answered from any view, withdrawn by a newer version or an approval, or ended with the panel, a reset or a resume switch. */
  | { type: "designVersionDecisionClosed"; promptId: string }
  /**
   * A prompt of kind `designApproval`: FinishDesign's gate passed and it waits for the user before making a version.
   * `previousVersion` is what `changes` are measured against (null for a first version); `hasParent` false: no main chat gets it.
   */
  | {
      type: "requestDesignApproval";
      promptId: string;
      designId: string;
      summary: string;
      previousVersion: number | null;
      changes: DesignChange[];
      warnings: DesignCheckIssue[];
      decisions: DesignResultDecision[];
      screens: DesignApprovalScreen[];
      hasParent: boolean;
      /** Decisions the conflict check could not check, grouped by cause, which the user approves knowingly. */
      uncheckedDecisions?: UncheckedDecisionGroup[];
      owner: PromptOwner;
    }
  /** The approval prompt closed: answered from any view, or ended with the run, the panel, a reset or a resume switch. */
  | { type: "designApprovalClosed"; promptId: string }
  /**
   * A prompt of kind `themeChange` (desktop only): ThemeSet or ThemeSchedule waits for Apply, Discard or Change with a note.
   * `theme` is the validated proposal (absent for a schedule, and for an undo that restores no theme file); `planMode`: an
   * on-the-fly apply shown as a preview because the chat is in plan mode; `canShowInWindow`: the proposal has a look the
   * window can paint.
   */
  | {
      type: "requestThemeChange";
      promptId: string;
      toolUseId: string;
      action: ThemeChangeAction;
      theme?: ThemeFile;
      themeName?: string;
      looks: LookKind[];
      isNew: boolean;
      changes: ThemeChangeItem[];
      contrast: ThemeContrastIssue[];
      /** The parts of the proposal's custom CSS the sanitizer removed (feature `themes`). */
      droppedCss?: CssDroppedPart[];
      /** How many more parts it removed than `droppedCss` lists (feature `themes`). */
      droppedCssMore?: number;
      state: ThemeChangeState;
      planMode: boolean;
      canShowInWindow: boolean;
      showInWindow: boolean;
      showNote?: ThemeShowNote;
      owner: PromptOwner;
      /** A chat on a remote host shown on a device the change does not land on: the computer it lands on; no theme, Discard only. */
      otherDevice?: { computer?: string };
      /**
       * A chat on a remote host, on the device the change lands on (feature `themes`): the stage that device's own core made.
       * Its main shows the card from its own record of that stage and counts Apply only for it; a card without it there is Discard only.
       */
      stageId?: string;
    }
  /**
   * An open theme card changed: its state (`applying` from an Apply core took until that Apply ends), or Show in window (turned
   * off, with `showNote`, when another preview took over). A device the change does not land on is sent the state alone.
   */
  | { type: "themeChangeUpdated"; promptId: string; state?: ThemeChangeState; showInWindow?: boolean; showNote?: ThemeShowNote }
  /** The theme card closed: answered from any view, or ended with the run, the panel, a reset or a resume switch. */
  | { type: "themeChangeClosed"; promptId: string }
  /**
   * A prompt of kind `themeScreenshot` (desktop only): ThemeRead asks before it sends a screenshot of the window to the model.
   * `url` is `app://damocles/theme-shot/<id>`, served from main's memory until the card closes or 10 minutes pass. A draft's
   * card carries the draft's name and theme instead, for its miniature: Allow paints it on the window and captures it. A chat
   * on a remote host names the capture the device's main holds (`captureId`), which binds the card there, as `stageId` does.
   */
  | ({ type: "requestThemeScreenshot"; promptId: string; toolUseId: string; owner: PromptOwner } & (
      | { url: string; width: number; height: number; draft?: never }
      | { draft: { name: string; theme: ThemeFile }; captureId?: string; url?: never; width?: never; height?: never }
    ))
  | { type: "themeScreenshotClosed"; promptId: string }
  /** Whether this chat holds the screenshot grant; one publisher (core's manager for a local chat, device main for a remote page). */
  | { type: "themeScreenshotGrant"; granted: boolean }
  /**
   * A prompt of kind `themeInstall` (desktop only): ThemeSet install waits for Install or Cancel on the card listing what the
   * file holds; `themeInstallUpdated` carries the whole preview again as each wallpaper's flash check ends.
   */
  | {
      type: "requestThemeInstall";
      promptId: string;
      toolUseId: string;
      preview: ThemeInstallPreview;
      owner: PromptOwner;
      /** A chat on a remote host shown on a device the install does not land on: the computer it lands on; no images, Cancel only. */
      otherDevice?: { computer?: string };
    }
  | { type: "themeInstallUpdated"; promptId: string; preview: ThemeInstallPreview }
  /** How far the flash check of a wallpaper an open install card lists is, 0 to 1, while it runs. */
  | { type: "themeInstallProgress"; promptId: string; sha256: string; fraction: number }
  | { type: "themeInstallClosed"; promptId: string }
  | { type: "compassStatusUpdate"; status: CompassIndexStatus }
  | { type: "compassBuildProgress"; current: number; total: number; phase: 'build' | 'postprocess' | 'serialize' }
  | { type: "compassSearchResults"; results: CompassSearchResult[] }
  | { type: "compassGraphData"; data: CompassGraphData }
  | { type: "compassBlastRadiusData"; data: CompassBlastRadiusResult }
  | { type: "compassBlastRadiusDismissed" }
  | { type: "compassValidationResult"; data: CompassValidationResult }
  | { type: "openaiAuthStatusChanged"; status: { chatgpt: { signedIn: boolean; expiresAt?: number }; codex: { signedIn: boolean; expiresAt?: number }; apikey: { configured: boolean } }; preferApiKey: boolean; active?: ProviderCredentialActive }
  | { type: "setOpenAIApiKeyAck"; requestId: string; ok: boolean; validated?: boolean; modelCount?: number; warning?: LocalizedText; error?: LocalizedText }
  | { type: "clearOpenAIApiKeyAck"; requestId: string; ok: boolean; error?: LocalizedText }
  | { type: "setOpenAIPreferApiKeyAck"; requestId: string; ok: boolean; error?: LocalizedText }
  | { type: "setProviderPreferApiKeyAck"; provider: KeyProviderId; requestId: string; ok: boolean; error?: LocalizedText }
  | { type: "setProviderApiKeyAck"; provider: KeyProviderId | PiProviderId; requestId: string; ok: boolean; error?: LocalizedText }
  | { type: "clearProviderApiKeyAck"; provider: KeyProviderId | PiProviderId; requestId: string; ok: boolean; error?: LocalizedText }
  | { type: "providerSignInState"; provider: SignInProviderId | PiProviderId; state: ProviderSignInState }
  | { type: "providerSignInCopyCodeAck"; provider: SignInProviderId | PiProviderId; ok: boolean }
  /** `publishUserModels` is the only producer. */
  | { type: "userModelsState"; state: UserModelsState }
  /** `saved`: how many models the picker now holds. */
  | { type: "saveUserModelProviderAck"; requestId: string; ok: boolean; errors: UserModelFieldError[]; saved?: LocalizedText }
  | { type: "deleteUserModelProviderAck"; requestId: string; ok: boolean; errors: UserModelFieldError[] }
  /** `digest`: the saved text's, the base of the next save. */
  | { type: "saveUserModelsTextAck"; requestId: string; ok: boolean; errors: UserModelFieldError[]; saved?: LocalizedText; digest?: string }
  /** `error` when Damocles could not read models.json; `text` is then empty. `digest` names `text` as a save's base. */
  | { type: "userModelsText"; requestId: string; text: string; digest?: string; error?: LocalizedText }
  | { type: "userModelsTextCheck"; requestId: string; problems: UserModelsTextProblem[]; modelCount: number }
  | { type: "exportUserModelsResult"; requestId: string; outcome: UserModelsExportOutcome }
  | { type: "importUserModelsPreviewResult"; requestId: string; outcome: UserModelsImportPreviewOutcome }
  | { type: "importUserModelsAck"; requestId: string; ok: boolean; errors: UserModelFieldError[]; count?: number }
  | { type: "changeBuiltinModelsAck"; requestId: string; ok: boolean; errors: UserModelFieldError[]; saved?: LocalizedText }
  | { type: "providerCatalog"; requestId: string; provider: string; result: ProviderCatalogResult }
  /** `saved`: "Saved. <n> models are in the picker." */
  | { type: "setShownProviderModelsAck"; requestId: string; ok: boolean; error?: LocalizedText; saved?: LocalizedText }
  | { type: "userModelProbeResult"; requestId: string; result: UserModelProbeResult }
  /** One router's state; `LlamaRouters._publish` is the only producer. */
  | { type: "llamaRouterState"; state: LlamaRouterState }
  | { type: "copyUserModelsFileErrorAck"; requestId: string; ok: boolean }
  /** Ends an `addUserModelToHost`; the host's `userModelsState` and model list follow from their own publishers. */
  | { type: "addUserModelToHostResult"; provider: string; ok: boolean; error?: LocalizedText }
  /** ForgeService.publish() is the only producer. */
  | { type: "forgeAccountsChanged"; state: ForgeAccountsState }
  | { type: "forgeSignInState"; serverId: string; state: ForgeSignInState }
  | { type: "forgeSignInCopyCodeAck"; serverId: string; ok: boolean }
  | { type: "forgeCopyRedirectUriAck"; requestId: string; ok: boolean }
  | { type: "forgeServerFormResult"; requestId: string; ok: true; serverId: string }
  | { type: "forgeServerFormResult"; requestId: string; ok: false; field?: ForgeServerFormField; message: LocalizedText }
  /** The answer to forgeSignOut, forgeSetAgentShells or forgeRevealAccountsFile, to the view that sent it. */
  | { type: "forgeAccountActionResult"; requestId: string; ok: true }
  | { type: "forgeAccountActionResult"; requestId: string; ok: false; message: LocalizedText }
  /**
   * The refused notice: an agent shell's git was refused an account on the server (its "Agent shells may use this account" off, or nothing resolved), or a forge tool (`tool`, its
   * name) found no account or an organization keeping the account out (`orgAccess`, with `org`); shown under the card with
   * that toolCallId, else at the transcript's end. Ephemeral: never stored or replayed. `project` is "" outside a project.
   * `canBind`: core recorded a project it can bind an account to, so the notice offers Choose account; absent is false.
   */
  | { type: "forgeShellRefused"; toolCallId: string; serverId: string; serverLabel: string; project: string; canBind?: boolean; account: { id: string; login: string; avatarKey?: string } | null; reason: "agentShellsOff" | "noAccount" | "orgAccess"; tool?: string; org?: { name: string; kind: "sso" | "approval" } }
  /** ok false: the binding was not saved. */
  | { type: "forgeRefusedBindResult"; toolCallId: string; accountId: string; ok: boolean }
  /** The refusal's toast asked for its menu: the notice opens it. */
  | { type: "forgeRefusedOpenMenu"; toolCallId: string }
  | { type: "setModelPickerProviderAck"; provider: ModelVendor; requestId: string; ok: boolean }
  /**
   * `configured`: a key is in the host secret store. `external`: where pi's credential comes from when Damocles did not apply it;
   * `externalText`, set with it for one of pi's other providers, is the read-only line naming that credential. `signedIn`:
   * `auth.json` holds an oauth credential. `active` is absent when a daemon's core reports it.
   */
  | { type: "providerAuthStatusChanged"; provider: AccountProviderId | PiProviderId; configured: boolean; external: ExternalKeySource | null; externalText?: LocalizedText; signedIn: boolean; signedInExpiresAt?: number; preferApiKey: boolean; active?: ProviderCredentialActive }
  /** `classifierCredentials`: whether each classifier provider's credential can serve a Memory judge choice; `classifierModels`: the choices pi's catalog lists. */
  | { type: "memoryJudgeStatus"; memoryJudge: MemoryJudge; classifierCredentials: Record<ClassifierProvider, ClassifierCredential>; classifierModels: ClassifierModelInfo[] }
  | { type: "openaiChatGPTAuthStarted" }
  | { type: "openaiChatGPTAuthCompleted" }
  | { type: "openaiChatGPTAuthFailed"; error: LocalizedText }
  | { type: "openaiAuthRequired"; modelValue: string }
  | { type: "claudeAuthStatusChanged"; mode: "none" | "apikey" | "allowance" | "extra" }
  | { type: "claudeAuthBusy"; busy: boolean }
  | { type: "claudeAuthCancelled" }
  | { type: "claudeAuthError"; error: LocalizedText }
  /** True while a sign-in waits for the browser to return and accepts a pasted redirect URL instead. */
  | { type: "claudeSignInWaiting"; waiting: boolean }
  /** `subPage`: a Models & accounts sub-page in `formatAccountsSubPage` form. */
  | { type: "openSettingsPanel"; section?: SettingsSectionId; account?: SettingsAccountId; subPage?: string }
  | { type: "openOpenAIAuthPanel" }
  | {
      type: "extensionUiRequest";
      requestId: string;
      kind: "select" | "confirm" | "input" | "editor";
      title: string;
      message?: string;
      options?: string[];
      /** kind "select": when present the list renders these and the answer is the item id, not the label. */
      items?: ExtensionUiItem[];
      placeholder?: string;
      prefill?: string;
      /** kind "input": masked; the value never reaches a log on either side. */
      password?: boolean;
      /**
       * Nested-agent attribution (subagent / team agent). The keys are OMITTED for the panel's own
       * dialogs, never set to `undefined` — the webview branches on presence. `agentName` is already
       * flattened and capped extension-side, at capture (`WebviewExtensionUIContext.forAgent`); the
       * webview renders it as text and must never re-sanitize or re-trust it.
       */
      agentId?: string;
      agentName?: string;
      teamId?: string;
    }
  /**
   * A dialog the extension has withdrawn (agent teardown, panel dispose, per-request abort). One
   * message per dropped requestId — the webview removes by id, and the request may not be the head of
   * its queue. There is no webview response leg: the awaiter has already been settled extension-side.
   */
  | { type: "extensionUiCancel"; requestId: string };
