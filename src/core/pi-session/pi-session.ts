import { randomUUID } from "crypto";
import { existsSync } from "fs";
import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "util";
import type { CheckpointsOffReason } from "../../shared/types/session";
import { readNoticeSettings } from "../config/chat-settings";
import type { AgentSession, AgentSessionRuntime, BuildSystemPromptOptions, CreateAgentSessionRuntimeFactory, ToolDefinition, AgentBeforeSettleEvent, CustomMessageEntryDraft, SessionEntry, InputEventResult } from "@earendil-works/pi-coding-agent";
import type { Model, Api, ImageContent } from "@earendil-works/pi-ai";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ChatSession, LiveConversation, QueueDisposition, ResumeOutcome, SendOutcome, SendTicket, SessionBinding, SlashInvocation, UserBroadcast } from "../chat-session";
import type { SessionOptions, ContentInput, McpScope, RewindOption } from "../session-types";
import type { Disposable } from "../../platform/disposable";
import type { FileWatcherFactory } from "../../platform/file-watcher";
import type { ExtensionToWebviewMessage, PromptReturnReason, ProviderCredentialNeeded, QueuedPart } from "../../shared/types/messages";
import type { ModelInfo, PermissionMode, AutoCompactConfig, EffortLevel, NoticeSettings } from "../../shared/types/settings";
import type { SlashCommandInfo } from "../../shared/types/commands";
import type { McpRenamedToolRuleNotice, McpServerStatusInfo } from "../../shared/types/mcp";
import type { MemoryInjectionDisplay } from "../../shared/types/context-injection";
import type { SteerTargetInfo } from "../../shared/types/subagents";
import type { AgentWindDown } from "../../shared/types/wind-down";
import type { TeamService } from "../team";
import {
  isImageBlock,
  MAX_IMAGE_BASE64_LENGTH,
  MAX_IMAGES_PER_MESSAGE,
  type ImageBlock,
  type UserContentBlock,
} from "../../shared/types/content";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODELS,
  DEFAULT_SUBAGENT_CONCURRENCY,
  MODEL_SUBSTITUTES,
  clampSubagentConcurrency,
  migrateLegacyModelValue,
  migrateLegacyEffortValue,
  parseEffortLevel,
} from "../../shared/types/constants";
import { ARTIFACT_TOOLS, PLAN_MODE_TOOLS, TEAM_CREATE_TOOL, TOOL_GENERATE_IMAGE, WRITE_TOOLS } from "../../shared/tool-names";
import { modelLabel } from "../../shared/model-vendor";
import { ChatReview, type ChatChangeTotals, type ChatReviewSnapshot, type CommentPlace, type DraftComment, type ReviewSubmitOutcome } from "./chat-review";
import { SessionWorktree } from "./session-worktree";
import { SessionDesign, DESIGN_ENABLED_SETTING, type DesignPreviewOpening, type ReconcileTrigger } from "../design/session-design";
import { ARTIFACT_ACCESS_ENTRY, artifactAccessEntryData, pageModelCall, pageToolCall, pageSystemPrompt, type PageModelCall, ARTIFACT_ATTACHED_ENTRY, ARTIFACT_CHECK_ENTRY, ARTIFACT_TURN_ENTRY, ARTIFACTS_FORKED_ENTRY, artifactCheckDraft, fixPromptText, importedFixText, SessionArtifacts, type ArtifactAttachedData, type ArtifactCheckDeps, type ArtifactsForkedData, type ArtifactTurnData } from "../artifacts";
import { DESIGN_PI_TOOL_NAMES, type DesignRuleSet } from "../design/rule-set";
import { recordQuestionDecisions } from "../design/decisions";
import type { DecisionConflictJudge } from "../design/decision-conflicts";
import type { DesignCustomMessage } from "../design/delivery";
import type { DesignChatToolDeps } from "../design/tools/design-chat-tools";
import type { StartDesignDeps } from "../design/tools/start-design";
import type { DesignParityDeps, ParityAppCapture } from "../design/tools/design-parity";
import { captureAppFrame, PARITY_CAPTURE_TOOL } from "../design/parity-capture";
import { deliveredBriefs, designLinkedOn, designLinkEntryData, designRoleEntryData, hasDesignRoleEntry, ownDesignLink, type DesignLink, type DesignRole } from "../design/design-entries";
import { forkDesign, forkDesignRole, type DesignForkSource } from "../design/design-fork";
import { rewindableCheckpoints } from "../design/design-checkpoints";
import { designStateDirOf } from "../design/design-paths";
import { readDesignLink, takeOverDesignLink, takeOverDesignParent } from "../design/design-state";
import type { QuestionDecisions } from "./tools/ask-user-question-tool";
import { DAMOCLES_DESIGN_ENTRY, DAMOCLES_DESIGN_LINK_ENTRY, DAMOCLES_DESIGN_MARKUP_ENTRY, DAMOCLES_DESIGN_REFERENCES_ENTRY, DAMOCLES_DESIGN_TWEAK_KEPT } from "./session-store/constants";
import { markupEntryData, MarkupInvalidError, markupPromptText, nextFeedbackId, parseMarkupJson, parseMarkupPng, writeMarkupFiles } from "../design/markup";
import { MAX_REFERENCES, MAX_REFERENCES_PER_MESSAGE, nextReferenceNumber, planReferences, referencesEntryData, referencesPromptNote, writeReference, type PlannedReference } from "../design/references";
import { keepPromptText, keepTweak, tweakKeptEntryData, type TweakKept } from "../design/tweaks";
import { designMarkupView, type MarkupJsonInput } from "../../shared/design-markup";
import { MAX_CONSOLE_ERRORS, MAX_CONSOLE_LINE_CHARS, type ArtifactCheckNote, type ArtifactFixAnswer } from "../../shared/artifact-check";
import { boundedVisible } from "../../shared/visible-text";
import { WORKTREE_ENTRY, worktreeGitOf } from "../worktrees/hand-off";
import { ChatServedFiles } from "../browser/served-files";
import type { ServedFile } from "../../shared/served-file-url";
import { identityFolder, worktreeProjectOf } from "../worktrees/personal-config";
import { folderKey } from "../workspace-folders/folder-key";

import type { ChatScope } from "./chat-changes";
import { createQueuedMessage } from "../chat-panel/queue-manager";
import { log } from "../logger";
import { errorTextOf, l, verbatim } from "../l10n";
import { englishText, LocalizedError, type LocalizedText } from "../../shared/localized-text";
import { perfSpan, timed } from "../perf";
import { PiRuntime } from "./pi-runtime";
import { assertFolderPresent, failureNotice, folderFailure, isFolderAbsent, tellFolderAbsent } from "./folder-presence";
import { ownSessionUsage } from "./session-usage";
import type { FolderRuntime } from "./folder-runtime";
import { getPiCodingAgent, loadedPiAi, type PiCodingAgentModule } from "./pi-loader";
import { inheritedParentPrompt } from "./subagents/prompts";
import { cacheWarmingSetting, PI_AGENT_DIR } from "./agent-dir";
import { installTurnDecider, designTurnEnds, BUDGET_STOP_HOOK, DESIGN_TERMINAL_HOOK, DESIGN_VERSION_PAUSE_HOOK } from "./finish-turn";
import { installPlanModeChangeNotice, mainPlanModeStatement, planModeChangeNotice, planModeNoticeAtPromptStart, type PlanModeStatement } from "./plan-mode-change";
import { buildPlanModeGuidance } from "./plan-mode-guidance";
import { dispatchInput, dispatchObserveOnly, type DispatchDeps, type InputHookResult } from "./hooks/dispatch";
import { HOOK_CONTEXT_CUSTOM_TYPE, postUserPromptVerdict } from "./hooks";
import { buildPermissionRequiredPayload, buildForkPayload } from "./hooks/payload";
import { PiStreamAdapter, isNothingToCompact, type QueuedDelivery, type UserEcho } from "./pi-stream-adapter";
import { deriveSessionState, turnOutcomeOfError, type ChatActivity, type PendingPrompt, type RaisedPrompt, type SessionState, type TurnChange, type TurnOutcome, type TurnState } from "./session-state";
import { noticeWindDown, type WindDownNotice } from "./wind-down-notice";
import { routerProviders, userModelReasonText } from "./user-models";
import { runLifecycleOf, trackRunLifecycle, type RunLifecycle } from "./run-lifecycle";
import { pendingPromptDescriber, pendingPromptOwners, promptOwnerOf, type PromptOwners } from "./pending-prompts";
import type { SubscriptionProvider, UsageMonitor } from "./usage-thresholds";
import {
  markCredentialSources,
  markHostCredentialModels,
  markLoopbackEndpoints,
  markNotInPlan,
  markRouteRefusals,
  piSupportedModels,
  resolvePiModel,
  recordedModelValue,
  providerDisplayName,
  piModelToModelInfo,
  piContextWindow,
  effortToThinkingLevel,
  recordedReasoning,
  PI_EXCLUDED_TOOLS,
  PLAN_MODE_EXCLUDED_TOOLS,
  notInPlanClause,
  refusalNames,
  type ModelResolution,
} from "./pi-models";
import { providerPickedOnly } from "./provider-defs";
import { accountOfModel, accountOfProvider, credentialNeededText, failureCard, failureText, takesOnlyKey } from "./provider-account";
import { formatAccountsSubPage, type AccountsSubPage } from "../../shared/user-models";
import { failedCallError } from "./nested-call-failures";
import type { SettingsAccountId } from "../../shared/settings-sections";
import type { OpenAIAuthStatus } from "./openai-auth";
import { agentSocketPath, asClient, clientHasCredential, clientPending, credentialSourceOf, currentPin, runPin, runPinnedTurn, type SignInPrompts } from "../client-snapshots";
import { CREDENTIAL_NONCE_VARIABLE, installedCredentialRelay, spawnCredentialVariables } from "../scm/askpass/credential-relay";
import { asConfigParams, installedCredentialHelper } from "../scm/askpass/credential-config";
import type { CredentialRegistration } from "../scm/askpass/askpass-server";
import { pinRunStarts, recordCredentialSources } from "./credential-broker";
import { clientProviderEndpoints } from "./custom-providers";
import type { ForgeToolsPort } from "./tools/forge-tools";
import { buildCustomTools, type CustomToolDeps } from "./tools";
import { ShellCancelStore } from "./tools/shell-cancel-registry";
import type { UserInput } from "./tools/subagent-tools";
import { processLauncher } from "../process-launcher";
import { diffService } from "../diff";
import { UnpersistedToolImages } from "./unpersisted-tool-images";
import { sessionNoteDelivery, subagentNoteDelivery, teamAgentNoteDelivery } from "./note-delivery";
import type { ShellOptions } from "./tools/bash-tool";
import type { ShellCredentialLease } from "./tools/shell-credentials";
import type { GitCredentialOrigin } from "../../shared/git-credential";
import type { WorktreeIsolation } from "./worktree-isolation";
import { shellHomeFolders, shellLookupFolders, type ChatMachine } from "./proven-shell";
import { powerShellSearch, shellToolEnv } from "./tools/powershell-tool";
import { networkHostsOf } from "../local-links";
import { buildTeamAgentPiTools, TEAM_MAIN_PI_TOOL_NAMES, teamAgentPiToolNames } from "./tools/team-tools";
import { mapPiToolName, toolCategory } from "./tool-normalization";
import { createSubagentExtensionFactory } from "./subagents/subagent-extension-factory";
import {
  resolveRoleModel,
  type TeamModelDeps,
  type TeamRole,
  type TeamRoleSetting,
} from "./team-model-resolution";
import type { TeamEngine, ResolvedTeamModel, AgentMcpContext } from "../team/types";
import {
  AgentManager,
  resolveEnabledModels,
  readEnabledModels,
  isModelInScope,
  type SubagentEngine,
  type ResolvedSubagentModel,
  type AgentConfig,
} from "./subagents";
import type { AgentRegistry } from "./subagents/agent-types";
import type { WorkspaceAgentRegistry } from "./subagents/workspace-agent-registry";
import { nestedDesignGrantOf, type NestedDesignGrant } from "./subagents/agent-toolset";
import { AGENT_SCOPE_BY_SOURCE } from "./subagents/types";
import { readExploreSetting, resolveCheapModelFor } from "./subagents/cheap-model";
import { EXPLORE_MODEL_SETTING } from "../../shared/explore-settings";
import { backgroundResultsDetails, formatBackgroundResults, SUBAGENT_RESULTS_CUSTOM_TYPE } from "./subagents/background-results";
import { reconcileInterruptions } from "./interruption-notice";
import { collectUndeliveredFromFiles, deliverUndeliveredResults, type UndeliveredFileResult } from "./undelivered-results";
import { copyForkAgentData } from "./fork-agent-data";
import {
  deliveredBackgroundResults,
  subagentBranchIndex,
  subagentsDir,
  type AgentInvocationData,
} from "./agent-records";
import { teamInterruptionCause } from "../team";
import { teamPlanModeStatement } from "../team/prompts";
import type { CustomAgentInfo } from "../../shared/types/commands";
import {
  ensurePiSessionDir,
  piSessionDir,
  resolvePiSessionFile,
  piSessionDirOf,
  precedesHandOff,
  piSessionIdFromFile,
  extractFirstUserMessage,
  sessionFileMeta,
  type SessionFileMeta,
  DAMOCLES_CHECKPOINT_ENTRY,
  DAMOCLES_USER_RENAMED_ENTRY,
  DAMOCLES_TAG_ENTRY,
  DAMOCLES_ORIGINAL_INPUT_ENTRY,
  DAMOCLES_MID_STREAM_ENTRY,
  DAMOCLES_STEER_ENTRY,
  DAMOCLES_AGENT_INVOCATION_ENTRY,
  DAMOCLES_TURN_STOPPED_ENTRY,
  turnStoppedRecord,
  storedTypedText,
  DAMOCLES_TERMINAL_ATTACHMENTS_ENTRY,
  nextPromptIndex,
  titleStoredPiSession,
  type LiveTitleOutcome,
} from "./session-store";
import { recordedSelection } from "./session-store/recorded-selection";
import { readSessionFileEntries } from "./session-store/session-file-entries";
import { earlierModelRuns } from "./session-store/model-runs";
import type { TerminalAttachmentsData } from "./session-store/terminal-attachments";
import { acquireSessionLease, refreshSessionLeaseOwners, releaseSessionLease, sessionLeasesOf, type SessionLeaseHolder } from "./session-store/session-lease";
import { computePlanFilePath, findSessionPlanFiles } from "../paths";
import { CheckpointService, RESTORE_WAIT_MS, checkpointBaselineWaitMs, checkpointMaxFileSizeBytes, type ServiceRestoreResult } from "./checkpoint-service";
import type { CheckpointEntry, CheckpointRecord, LinkLeft, NotRewindableRecord, PreRewindRecord, StoredCheckpointRecord } from "./checkpoints";
import {
  folderIdFor,
  folderRepoById,
  copyPreRewindRefs,
  getCheckpointRecords,
  getNotRewindableEntries,
  getPreRewindEntries,
  getRepoDir,
  getGitDir,
  copyCheckpointRefs,
  markForkCopyPending,
  RepoManager,
  type CheckpointEntryV3,
} from "./checkpoints";
import { SUBAGENT_PI_TOOL_NAMES } from "./tools/tool-catalog";
import { IMAGE_ENABLED_SETTING, IMAGE_MODEL_SETTING, IMAGE_PI_TOOL_NAMES } from "./tools/image-tool-specs";
import { generateImage, imageAvailability, type ImageRuntime } from "./tools/image-tools";
import { themeSourceRefusal, type ThemeSourceReach } from "../themes/sources";
import { assembleDamoclesSystemPrompt, renderSections, resolveSkillFileReadTool, type DamoclesPromptSections } from "./agent-start";
import type { McpToolSource, McpUserResourcePort } from "./mcp/tool-source";
import { isMcpToolName, isNestedMcpName } from "./mcp/naming";
import { buildNestedMcpToolset, type NestedMcpToolset } from "./tools/mcp-tools";
import { READ_MCP_RESOURCE, disabledResourceMatcher } from "../permission-handler/mcp-resource-rule";
import type { ArtifactAccessAnnounce, ArtifactAccessAsk } from "../permission-handler";
import { sameAccess, type ArtifactAccess, type ArtifactAccessNote, type ArtifactModelAnswer, type ArtifactModelRequest, type ArtifactToolAccess, type ArtifactToolAnswer } from "../../shared/types/artifacts";
import { NO_RESOURCE_READ, type ResourceReadReach } from "./mcp/content";
import { isWebSearchEnabled } from "./web-access";
import { WebviewExtensionUIContext, type AgentUiAttribution } from "./extension-ui-context";
import { pageToolVerdict, projectAssetRefusal, userScopeRefusal, type CheckpointBaselineGate, type PanelGateContext, type SystemPromptEnv } from "./permission-gate";
import { ownDefinitions, ownedByDamocles } from "./tool-identity";
import { TOOL_GROUP_SETTINGS, type ToolsSnapshot } from "../../shared/types/tools";
import {
  extractText,
  extractImages,
  piMessageText,
  turnExchangeFrom,
  firstExchangeForTitle,
} from "./branch-text";
import { promptRefusable, RunRefused } from "./run-refusal";
import { deliveredAs, queuedPromptEntries, watchPromptEntry, type PromptDisposition, type PromptEntry, type PromptEntryWatch, type QueuedPromptEntries, type RequeuedFollowUp, type ReturnRefused } from "./prompt-entry";
import { isExtensionCommand, resolveSlashInvocation } from "./slash-invocation";
import { loadOsName, osName } from "./os-name";
import {
  PLAN_MODE_NUDGE_CUSTOM_TYPE,
  selectPlanModeNudgeText,
  lastAssistant,
  turnHasNonErrorExitPlanModeResult,
} from "./plan-mode-hold";
import { BTW_SYSTEM_PROMPT, buildBtwContextBlock } from "./btw-context";
import { registerTurnEndImagePruning, registerAgentStartImageReconcile, resolveImageBudget } from "./context-image-pruning";
import { buildContextUsage } from "./context-usage";
import { resolveCompactionBudget } from "./compaction-budget";
import { generateSessionTitle } from "./session-title";
import { appendSubCallUsage } from "../usage-stats/subcall-ledger";
import {
  buildAccountInfo as buildAccountInfoFrom,
  dollarBilled as dollarBilledFrom,
  piModelBilling,
  resolvedProviderOf,
  subscriptionProvider,
  type AccountBillingDeps,
  type ModelBillingDeps,
} from "./account-billing";
import {
  fullActiveToolNames as fullActiveToolNamesFrom,
  activeToolNamesWithDeferral,
  buildToolStatus as buildToolStatusFrom,
  mcpDeferrableNames,
  deferredInertReasons,
  deferredToolExclusions,
  type ToolStatusDeps,
} from "./tool-status";
import type { ToolGroupInertReason } from "./tools/inert-reason";
import { deferredToolNames, loadableToolNames, nestedAgentToolNames, nestedLoadableToolNames } from "./tools/deferred-tools";
import { THEME_PI_TOOL_NAMES } from "./tools/theme-tool-specs";
import { attachedImagesOf, createLocalThemeBackend, type ThemeAgentHost, type ThemeBackend, type ThemeToolsHost } from "./tools/theme-tools";
import { relayedThemeBackend } from "./tools/theme-relay";
import { forgeGroupUnavailable, themeGroupUnavailable, userScopeReach } from "../user-scope";
import { resourceToolsExposure } from "./mcp/exposure";
import { restoredDeferredTools } from "./tools/restored-tools";
import { MCP_STARTUP_WAIT_MS, waitForPendingDirectServers } from "./mcp/startup-wait";
import { relayedMcpRead, relayedMcpState, type RelayedMcpRead } from "./mcp/relayed-mcp";
import { mcpGroupsOf, mcpToolSearchGroup, type DeferrableSnapshot, type McpToolMenuEntry } from "./tools/tool-search-tool";

const WORKING_FOLDER_NOTE = "damocles.workingFolderNote";

/** D61's working-folder note, as the model reads it after a hand-off. */
export function workingFolderNote(folder: string): string {
  return `This chat now works in ${folder}. Read and edit files there from now on.`;
}

/** Runtimes whose unreached-provider warning has already been shown (see `warnProviderUnreached`).
 *  Module scope because the dedupe spans PiSession instances; weak so a disposed runtime is collectable. */
const unreachedWarnedRuntimes = new WeakSet<PiRuntime>();

/** How long a session delete or resume switch waits for the agents it aborted to stop writing. Aborted runs settle in
 *  milliseconds; this only caps a run whose tool ignores the abort signal, and not a parent turn held open waiting on one. */
const ABORTED_AGENTS_SETTLE_TIMEOUT_MS = 10_000;

/** How long a switch or close waits for queued checkpoint work, so a finalize that is nearly done still
 *  records the last turn; a first baseline of a large folder can take longer and is dropped. */
const CHECKPOINT_DRAIN_MS = 2_000;

/** The variables pi's `resolveSpawnContext` gives both shell tools from the calling session; keep equal to pi's list. */
const PI_SPAWN_VARIABLES = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

// The webview's contextInjection.viewContext button label; view-context-label.test.ts keeps every language's two equal.
export const VIEW_CONTEXT_BUTTON = "View injected context";

/** Calls onChange for every entry `glob` matches under base that is created, changed or deleted, until disposed. */
function watchEntries(watchers: FileWatcherFactory, base: string, glob: string, onChange: (fsPath: string) => void): Disposable {
  const watcher = watchers.watch(base, glob);
  const subscriptions = [watcher.onDidCreate(onChange), watcher.onDidChange(onChange), watcher.onDidDelete(onChange)];
  return { dispose: () => { for (const subscription of subscriptions) subscription.dispose(); watcher.dispose(); } };
}

/** Rebuilds each image from its validated fields so no extra property is persisted or forwarded; null when any image is invalid. */
function parseSteerImages(images: unknown): ImageBlock[] | null {
  if (!Array.isArray(images) || images.length > MAX_IMAGES_PER_MESSAGE) return null;
  const parsed: ImageBlock[] = [];
  for (const image of images) {
    if (!isImageBlock(image) || image.source.data.length > MAX_IMAGE_BASE64_LENGTH) return null;
    parsed.push({ type: 'image', source: { type: 'base64', media_type: image.source.media_type, data: image.source.data } });
  }
  return parsed;
}

/** The user's text for a file rewind or undo in a chat that takes no file checkpoints. */
function checkpointsOffRewindMessage(reason: CheckpointsOffReason): LocalizedText {
  switch (reason) {
    case "home-folder":
      return l("This project folder is your home folder, contains it, or is the root of a drive, so its files have no checkpoints to restore.");
    case "state-folder":
      return l("This project folder is inside a folder where Damocles keeps its own data, so its files have no checkpoints to restore.");
    case "no-project":
      return l("This chat has no project folder, so its files have no checkpoints to restore.");
  }
}

/** The user's text for a rewind of a turn that has no usable checkpoint. */
function notRewindableMessage(record: NotRewindableRecord): LocalizedText {
  return record.reason === "baseline-timeout"
    ? l("This turn cannot be rewound: a file-changing tool ran before its checkpoint was ready.")
    : l("This turn cannot be rewound: its checkpoint could not be taken.");
}

/** The user's text for a restore or undo that left the paths past each of `linksLeft` as they were. */
function linksLeftMessage(linksLeft: readonly LinkLeft[]): LocalizedText {
  return l("The rewind left what lies past {0} as it was: a restore never writes through a link or junction, or into a folder Damocles could not check.", linksLeft.map((left) => left.link).join(", "));
}

/** The user's text for a restore or undo that could not delete each of `notDeleted`, which git only warns of. */
function notDeletedMessage(notDeleted: readonly string[]): LocalizedText {
  return l("The rewind could not delete these files, which are still there: {0}. Another program may have them open.", notDeleted.join(", "));
}

/** The user's text for a restore or undo that did not complete. */
function restoreErrorMessage(result: Exclude<ServiceRestoreResult, { ok: true }>): LocalizedText {
  switch (result.reason) {
    case "service-unavailable":
      return l("File rewind is unavailable because checkpoints are not active for this conversation in this panel.");
    case "git-unavailable":
      return l("File rewind is unavailable because git was not found.");
    case "aborted":
      return l("Checkpoint work in this folder is still running, so no files were changed. Try again in a moment.");
    case "snapshot-failed":
      return l("No files were changed: the current files could not be saved before the restore ({0}).", result.error);
    case "unavailable":
      return l("No files were changed: the checkpoint storage for this folder is not available ({0}).", result.error);
    case "checkout-failed":
      return result.rollbackError
        ? l("File restore failed and could not be rolled back, so the folder may be partly restored. Your files from before the rewind are kept. Use Undo rewind in the rewind list to bring them back. Restore error: {0}. Rollback error: {1}", result.error, result.rollbackError)
        : l("File restore failed and no files were changed: {0}", result.error);
    case "failed":
      return l("File restore failed: {0}", result.error);
  }
}

/** A message the user queued mid-run, carrying its webview chip id. */
interface QueuedInput {
  id: string;
  text: string;
  images: ImageContent[];
  content: ContentInput;
  typed?: string;
  /** The UserPromptSubmit context screening admitted it with, owed to the request pi delivers it in. */
  hookContext?: string;
  /** A markup or Keep: steered as its own user message, never merged into the text batch (D94, D95). */
  design?: HeldDesignPrompt;
  /** pi's steering queue holds it, so its delivery is its own. */
  steered?: boolean;
  /** pi delivered it, which can come before its `prompt()` reports `queued` (agent-session.js:1831-1837 in pi-coding-agent 1.10.0). */
  delivered?: boolean;
}

/** A markup or Keep queued mid-run, steered at the next boundary as its own user message. */
type DesignSteer = QueuedInput & { design: HeldDesignPrompt };

function isDesignSteer(input: QueuedInput): input is DesignSteer {
  return input.design !== undefined;
}

/** One message waiting for pi to settle a run: a typed message, with the conversation it was written for, or a markup or Keep. */
type SettleInput = { readonly kind: "typed"; readonly input: QueuedInput; readonly target: string } | { readonly kind: "design"; readonly pending: HeldDesignPrompt };

/** Queued messages as one send: the prompt pi is given and what the user typed, which goes back to the composer. */
function batchSend(inputs: readonly QueuedInput[]): { prompt: ContentInput; broadcast: UserBroadcast } {
  const prompt: ContentInput = inputs.every((input) => typeof input.content === "string")
    ? inputs.map((input) => input.text).join("\n\n")
    : inputs.flatMap((input): UserContentBlock[] => (typeof input.content === "string" ? [{ type: "text", text: input.content }] : input.content));
  const typed = inputs.map((input) => input.typed ?? input.text).join("\n\n");
  return { prompt, broadcast: typeof prompt === "string" ? { content: typed } : { content: typed, contentBlocks: prompt } };
}

/** What a queued message puts back in the composer: as typed, with its images. */
function queuedPart(input: QueuedInput): QueuedPart {
  return { messageId: input.id, content: typeof input.content === "string" ? [{ type: "text", text: input.typed ?? input.text }] : input.content };
}

/** A send's message as the user typed it, never the prompt core built around it. */
const typedContent = (shown: Pick<UserBroadcast, "content" | "contentBlocks">): UserContentBlock[] => shown.contentBlocks ?? [{ type: "text", text: shown.content }];

/** A preview's markup core accepted, from its F<n> until its files are written or it is dropped unsent. */
interface PendingMarkup {
  readonly kind: "markup";
  readonly feedbackId: string;
  readonly folder: string;
  readonly png: Buffer;
  readonly markup: MarkupJsonInput;
  readonly content: UserContentBlock[];
  readonly text: string;
  // the conversation it was sent to; only that one takes it
  readonly target: string;
  // its queued chip, while a busy chat holds it
  queuedId?: string;
}

/** A tweak the user kept, from its acceptance until its prompt commits or it is dropped unsent. */
interface PendingTweakKeep {
  readonly kind: "tweak";
  readonly kept: TweakKept;
  readonly text: string;
  readonly target: string;
  queuedId?: string;
}

/** A prompt from a page that was not imported (Fix with agent's, or the page's send), from its acceptance until it commits or is dropped unsent. */
interface PendingPagePrompt {
  readonly kind: "page";
  readonly action: "fix" | "send";
  readonly title: string;
  readonly text: string;
  readonly target: string;
  queuedId?: string;
}

/** A prompt core composed from a page, sent as its own prompt and never merged or prefixed (PD-12, PD-13, D94). */
type HeldDesignPrompt = PendingMarkup | PendingTweakKeep | PendingPagePrompt;

/** What the user is told of a cancel note a refused run never delivers. */
function noteRefusedText(refusal: RunStartRefusal): LocalizedText {
  return refusal.kind === "model"
    ? l("Your cancel note was not sent: this chat cannot run its model now.")
    : l("Your cancel note was not sent: this chat cannot start a run now.");
}

/** What the user is told when `pending` was refused or consumed before it reached the model. */
function designNotSent(pending: HeldDesignPrompt): LocalizedText {
  if (pending.kind === "page") {
    return pending.action === "fix"
      ? l("The errors of the artifact \"{0}\" were not sent to the agent.", pending.title)
      : l("The message from the artifact \"{0}\" was not sent to the agent.", pending.title);
  }
  return pending.kind === "markup"
    ? l("The markup {0} was not sent, and its files were not saved.", pending.feedbackId)
    : l("\"{0}\" was not sent, so the tweak was not kept.", pending.text);
}

/** What the user is told when a Stop, a new chat or a switch dropped `pending` before it reached the model. */
function designStopped(pending: HeldDesignPrompt): LocalizedText {
  if (pending.kind === "page") {
    return pending.action === "fix"
      ? l("The errors of the artifact \"{0}\" were not sent: the chat stopped before it could run.", pending.title)
      : l("The message from the artifact \"{0}\" was not sent: the chat stopped before it could run.", pending.title);
  }
  return pending.kind === "markup"
    ? l("The markup {0} was not sent: the chat stopped before it could run.", pending.feedbackId)
    : l("\"{0}\" was not sent: the chat stopped before it could run.", pending.text);
}

function keepRefusalText(refused: "noControl" | "notAStop" | "locked"): LocalizedText {
  return refused === "locked"
    ? l("A decision already settled this tweak, so it was not kept.")
    : l("The designer no longer offers this tweak, so it was not kept.");
}

/** A `sendMessage` prompt, from the start of its send until it settles (docs/invariants.md, "A send holds the session"). */
interface OutgoingPrompt extends SendTicket {
  /** Aborts `signal`: the send stops before `prompt()`, and the run pi would open with it afterwards is refused. */
  stop: () => void;
  /** `prompt()` holds it, so a Stop leaves it to pi's verdict instead of returning it at once. */
  inPi: boolean;
  /** pi queued it, opened a run with it, or handled it. */
  accepted: boolean;
  withdrawn: boolean;
  /** Settles `sent` once pi committed or queued it, before its run ends; else with the send's outcome when it ends. */
  readonly delivered: Promise<SendOutcome>;
  deliver: (outcome: SendOutcome) => void;
  /** When it was claimed, which is when the sending view's turn clock starts (`App.vue` `handleSendMessage`). */
  readonly claimedAt: number;
  /** Returns it to the composer, `returnText` and then its chips, unless it already went back. */
  withdraw: (returnText: () => void) => void;
  /** Returns it as a message that never reached the model. */
  returnUnsent: () => void;
}

/** A cancel note handed to pi; `echoed` once pi accepted it and the transcript says the agent was told. */
interface ListedNote {
  text: string;
  echoed: boolean;
}

/** A turn `stopTurn` ended: its session, the leaf when it stopped and the calls in flight then. */
interface StoppedTurn {
  readonly session: AgentSession | undefined;
  readonly leafAtStop: string | null;
  readonly abandoned: readonly string[];
  /** Set once `endStoppedRun` started the run's abort. */
  ending?: Promise<void>;
}

/** One stop's wind-down notice on the bound session, armed from the bind so it follows pi's run phases before the Stop. */
interface WindDownWatch {
  readonly run: RunLifecycle;
  readonly stop: AbortController;
  readonly notice: WindDownNotice;
}

/** What ended a turn's run: the user's Stop (`interrupt`, `cancel`) or a resume switch away from it. */
type StopOrigin = "interrupt" | "cancel" | "resume";

/** A stored session `setResumeSession` pointed the panel at, settled once pi bound it, could not, or the panel let go of it. */
interface ResumeRequest {
  readonly sessionId: string;
  /** The stored conversation the panel held before this run of unsettled requests, which it goes back to when pi binds none of them. */
  readonly prior: string | null;
  /** Made while nothing was started or starting, so the open shows the target first and the panel's start opens it. */
  readonly atStart: boolean;
  readonly outcome: Promise<ResumeOutcome>;
  settled: boolean;
  settle: (outcome: ResumeOutcome) => void;
}

const RESUME_SWITCHED: ResumeOutcome = { kind: "switched" };
const RESUME_CANCELLED: ResumeOutcome = { kind: "cancelled" };
const RESUME_DEFERRED: ResumeOutcome = { kind: "deferred" };

function resumeRequestFor(sessionId: string, prior: string | null, atStart: boolean): ResumeRequest {
  let resolve!: (outcome: ResumeOutcome) => void;
  const request: ResumeRequest = {
    sessionId,
    prior,
    atStart,
    outcome: new Promise<ResumeOutcome>((settle) => { resolve = settle; }),
    settled: false,
    settle: (outcome) => {
      if (request.settled) return;
      request.settled = true;
      resolve(outcome);
    },
  };
  return request;
}

/** A resume that threw: pi's own error is what the user reads. */
function resumeFailure(err: unknown): ResumeOutcome {
  return isFolderAbsent(err) ? { kind: "failed", reason: err.text, absent: err } : { kind: "failed", reason: errorTextOf(err) };
}

/** A resume switch queued behind earlier replacements; `cancelled` once the panel let go of its target before pi installed it. */
interface QueuedSwitch {
  readonly sessionId: string;
  readonly request: ResumeRequest;
  cancelled: boolean;
}

/**
 * A stored session's recorded model as this panel's model value, the pi model it resolved to, and the recorded pi thinking
 * level. `runnable` is false for a model signed out or outside the plan, which the chat shows but sends refuse; a key
 * provider's model has no pi model while its key is missing, since pi registers it only with one.
 */
interface BuiltSelection {
  readonly value: string;
  readonly model: Model<Api> | undefined;
  readonly thinkingLevel: string | undefined;
  readonly runnable: boolean;
}

/**
 * Why a model call is refused: `modelSignInRequired` when no model can run at all, else `modelUnavailable` with why.
 * `account` is the Accounts row whose sign-in fixes it, `page` the Models & accounts page whose key or sign-in fixes it for
 * a provider with no row, which `credential` names; without either the fix is a pick in This chat.
 */
interface ModelRefusal {
  readonly reason: "modelSignInRequired" | "modelUnavailable";
  readonly detail?: LocalizedText;
  readonly account?: SettingsAccountId;
  readonly page?: string;
  readonly credential?: ProviderCredentialNeeded;
}

/** Why no run may start now, from `runStartRefusal`, which every path that starts a run asks: a send, a design delivery. */
type RunStartRefusal =
  | { readonly kind: "worktreeFinishing" }
  | { readonly kind: "moving" }
  | { readonly kind: "readOnly"; readonly text: LocalizedText }
  | { readonly kind: "model"; readonly refusal: ModelRefusal }
  | { readonly kind: "budget"; readonly limit: number };

/** Why a model value cannot run, and the Accounts row whose sign-in would let it, when a sign-in would. */
interface UnavailableModel {
  readonly text: LocalizedText;
  readonly signIn?: SettingsAccountId;
  /** The Models & accounts sub-page (`formatAccountsSubPage`) of a provider with no Accounts row whose credential would let it, which `credential` names. */
  readonly page?: string;
  readonly credential?: ProviderCredentialNeeded;
  /** The reason is where the model runs or how it is reached (the picker's reason line), which no sign-in fixes. */
  readonly placement?: true;
}

function samePiModel(a: Pick<Model<Api>, "provider" | "id">, b: Pick<Model<Api>, "provider" | "id">): boolean {
  return a.provider === b.provider && a.id === b.id;
}

/** pi runs `target` as defined now: a request reads every field of the object pi holds, which is plain data, so equal by value. */
function piRunsDefinition(running: Model<Api> | undefined, target: Model<Api>): boolean {
  return isDeepStrictEqual(running, target);
}

/** The conversation and prompt a turn's memory candidate is filed under, read when the prompt starts. */
interface MemoryCandidateKey {
  readonly sessionId: string;
  readonly promptIndex: number;
  // a daemon's core: the device the turn pins, which owns its global extractions
  readonly clientId?: string;
}

/** The process usage monitor and the subscription a chat's model bills. */
interface SubscriptionUsage {
  readonly usage: UsageMonitor;
  readonly provider: SubscriptionProvider;
}

/**
 * What a fork does with the chat's design (PD-36, D70): a design chat's fork makes a new design of its own and its rewind takes
 * the design over; a main chat's rewind carries its own design to the new chat (`parent`).
 */
type DesignForkPlan =
  | { readonly kind: "fork"; readonly role: DesignRole; readonly source: DesignForkSource }
  | { readonly kind: "takeover"; readonly role: DesignRole; readonly preRewind: PreRewindRecord | null }
  | { readonly kind: "parent"; readonly link: DesignLink };

/** Whether pi writes a branched file for a fork at `parentId`: only for a path holding a user or assistant message (`SessionManager._hasConversation`). */
function forkWritesFile(sm: AgentSession["sessionManager"], parentId: string | null): boolean {
  return parentId !== null && sm.getBranch(parentId).some((e) => {
    const role = e.type === "message" ? (e as { message?: { role?: string } }).message?.role : undefined;
    return role === "user" || role === "assistant";
  });
}

/** A design fork's files: the fork point's before-commit in the design folder's repo, else a copy of the folder as it is now. */
function designForkSource(role: DesignRole, entry: CheckpointEntry | null): DesignForkSource {
  return entry?.v === 3 && entry.folderId === folderIdFor(role.folder)
    ? { kind: "checkpoint", handle: folderRepoById(entry.folderId, role.folder, false), commit: entry.beforeCommit }
    : { kind: "copy" };
}

/** This computer's theme host, whose core alone holds its chats' screenshot grants; undefined for a relayed chat and in VS Code. */
function localThemeHost(host: ThemeToolsHost | undefined): ThemeAgentHost | undefined {
  return host && !("relayed" in host) ? host : undefined;
}

/**
 * `ChatSession` implementation backed by the pi harness (US-P1-4). Owns one `AgentSessionRuntime`
 * whose factory reuses its folder's `FolderRuntime.services` and a `PiStreamAdapter` that
 * reproduces the existing webview message contract. Deferred subsystems degrade gracefully — no
 * method reachable from a live handler throws (FR-10).
 */
export class PiSession implements ChatSession {
  private readonly options: SessionOptions;
  private readonly cwd: string;
  // why the project folder takes no checkpoints, decided once for the folder the chat runs in (docs/invariants.md "Checkpoints")
  private readonly projectCheckpointsOff: "home-folder" | "state-folder" | undefined;
  private readonly adapter: PiStreamAdapter;
  /** Each live event's number, so a joining view drops the ones its snapshot already holds. */
  private readonly liveEventSeqs = new WeakMap<object, number>();
  /** Per-PiSession webview-bridged extension UI context (US-026), re-bound on each (re)bind. */
  private readonly uiContext: WebviewExtensionUIContext;

  private runtime: AgentSessionRuntime | null = null;
  /** This panel folder's pi services, resolved by `start()`; null until then. */
  private folder: FolderRuntime | null = null;
  private unsubscribe: (() => void) | null = null;
  private startPromise: Promise<void> | null = null;
  /** The session replacement in flight (a reset's newSession, a resume switch), set only through `trackReplacement`; a following sendMessage awaits it. */
  private resetPromise: Promise<void> | null = null;
  /** The tail of the queued model switches (never rejects); a prompt and a session replacement wait for it. */
  private modelSwitch: Promise<void> | null = null;
  /** A model refused for want of OpenAI sign-in, applied when the next sign-in succeeds (`openaiSignInEnded`). */
  private pendingOpenAIPick: string | null = null;
  /** Bumped by every model request, prompt and conversation change, so a refusal they supersede arms no pick. */
  private openaiPickEpoch = 0;
  /** In-flight abort (interrupt/cancel → session.abort() → waitForIdle); a following sendMessage awaits
   * it so a new turn never queues as a follow-up into the stopped run, which ends without running it. */
  private abortPromise: Promise<void> | null = null;
  /** Aborted and replaced by each `stopSends`; a turn pin keeps the one current when it was made (`signInPrompts`). */
  private pinStop = new AbortController();
  /** In-flight MCP-driven `session.reload()` (orphan recovery); serialized with reset/newSession. */
  private mcpReloadPromise: Promise<void> | null = null;
  /** A tools-changed arrived mid-reload: single-flight coalescing (one trailing reload, not N). */
  private mcpReloadRerunRequested = false;
  /** A tools-changed arrived while busy: reload deferred, flushed at the next turn (`sendMessage`). */
  private mcpReloadPendingAfterTurn = false;
  /** The pi sessionId currently registered in the folder runtime's panel registry (cleared/replaced on rebind). */
  private registeredSessionId: string | null = null;
  /** The exact gate context and tool refresher registered under `registeredSessionId`; unregistering
   *  hands them back so a late release cannot evict another panel's entry for the same id. */
  private registeredGate: PanelGateContext | null = null;
  private registeredToolRefresher: (() => void) | null = null;
  private registeredRuleNoticePoster: ((notices: McpRenamedToolRuleNotice[]) => void) | null = null;
  private registeredSettingsReapplier: (() => void) | null = null;
  /** Debounce key for `permission_required` (US-009): one notification per (sessionId, turn). */
  private _lastPermissionNotifyKey: string | null = null;
  /** The latest MCP scope fed to this panel; applied once the folder runtime exists. */
  private mcpScope: McpScope | undefined;
  /** Settles once the managers took the scope last applied. */
  private mcpScopeApplied: Promise<void> = Promise.resolve();
  /** Called after each scope fed to this panel. */
  private readonly mcpScopeListeners = new Set<() => void>();
  /** Pushes fresh MCP runtime status to this panel's webview on every connect/disconnect (no manual refresh). */
  private _mcpStatusListener: (() => void) | null = null;
  /** Per-session checkpoint engine driver, registered alongside the panel gate context (US-013b). */
  private checkpointService: CheckpointService | null = null;
  /** What this chat changed (D60), recomputed off pi's handlers; publishChatChanges is its one publisher. */
  private readonly chatReview: ChatReview;
  /** Where the chat works and what follows from it (AD12); the one source of `worktreeState`. */
  readonly worktree: SessionWorktree;
  /** The chat's design role or its own design link (PD-23); the one source of `designState`. */
  readonly design: SessionDesign;
  readonly artifacts: SessionArtifacts;
  private readonly artifactCheck: ArtifactCheckDeps;
  // each live subagent and team session's artifact write watch, let go of with the session
  private readonly nestedArtifactTracks = new Map<AgentSession, () => void>();
  private servedFiles: ChatServedFiles | undefined;
  private readonly servedPagesBinding: { dispose(): void } | undefined;
  private readonly designSettingSubscription: { dispose(): void };
  // main's screenshot notice Revoke, which names the chat whose grant ends
  private readonly screenshotGrantRevoked: { dispose(): void } | undefined;
  // D61's note not yet in the conversation (rule 11): delivered once the session runs, never by starting a turn.
  private pendingWorkingFolderNote: string | null = null;
  // The stored file a running switchSession opens, when it lies outside this folder's session directory.
  private switchedFromOtherDir: string | null = null;
  private runningSwitch: QueuedSwitch | null = null;
  /** The last `chatChanges` sent, so a repeat is not posted again. */
  private lastChatChanges: string | null = null;
  private chatChangesListener: ((totals: ChatChangeTotals, generation: number) => void) | null = null;
  /** User entry ids with a rewind control, pushed via `checkpointInfo`: those with a checkpoint, or every prompt when the chat takes no checkpoints. */
  private readonly checkpointUserIds = new Set<string>();
  /** Size of the last `checkpointInfo` broadcast, to suppress no-op re-emits. */
  private lastCheckpointBroadcast = -1;
  /** The last `sessionStateChanged` sent, as its state, session id, pending prompt ids and wind-down, so a
   *  re-derivation that changed nothing sends nothing. Only an identical message is ever dropped. */
  private lastSessionState: string | null = null;
  /** The turn's own lifecycle, the single value `publishSessionState` derives from. Written only by
   *  `setTurnState`, never inferred from another flag: `processingFlag` is cleared a tick later than the
   *  adapter reports idle, so reading it here republishes `running` after `idle` and latches the bar. */
  private turnState: TurnState = "idle";
  /** When the running turn started (epoch ms), for a completed outcome's duration. */
  private turnStartedAt = 0;
  /** The session last announced with `stored`, so its file's first write is announced once. */
  private announcedStoredId: string | null = null;
  private boundAs: SessionBinding | null = null;
  private activityListener: ((activity: ChatActivity) => void) | null = null;
  private turnSettledListener: ((outcome: TurnOutcome) => void) | null = null;
  /** The last activity reported, keyed with the stored session id, so a change to that id reports too. */
  private lastActivityKey: string | null = null;
  private readonly describePrompts: (raised: readonly RaisedPrompt[]) => PendingPrompt[];

  private desiredModel: Model<Api> | undefined;
  private modelValue: string;
  /** The chat shows the factory default (`SessionOptions.model` absent) and has not committed it or taken another model. */
  private modelIsFactoryDefault: boolean;
  /** The recorded selection the factory handed pi for each session it built, which becomes the record once pi installs that session. */
  private readonly builtSelections = new WeakMap<AgentSession, BuiltSelection>();
  // The catalog is static, so it is populated before start(): a resumed panel defers start() and still
  // has to resolve its model's billing.
  private supportedModelsCache: ModelInfo[] = piSupportedModels();
  /** The models a daemon's core last logged unavailable for a loopback endpoint, so the log names each change once. */
  private loopbackUnavailable: string | undefined;
  /** The configured providers a daemon's core last reported for this chat, joined, so it reports only a change. */
  private reportedConfiguredProviders: string | undefined;
  private permissionMode: PermissionMode;
  private processingFlag = false;
  /** Set while a manual compaction runs. Distinct from `processingFlag` so it gates a concurrent
   * sendMessage without arming the budget-abort / context-busy behavior keyed off processingFlag. */
  private compacting = false;
  /** A manual compaction before pi's `compact()`, which `stopSends` stops as it stops a send there. */
  private compactionBeforePi: AbortController | null = null;
  /** Set while interrupt()/cancel() tears down the in-flight turn, so the prompt() rejection it
   * triggers doesn't surface an error card on top of the sessionCancelled already emitted. */
  private _aborting = false;
  /** The send that set `processingFlag`; a Stop or replacement lets go of it, so a stopped send's late exit leaves the next send's state alone. */
  private currentSend: OutgoingPrompt | null = null;
  /** The `sendMessage` prompt `prompt()` holds, which a send after a Stop on the same session waits out before calling `prompt()` itself. */
  private promptInPi: { session: AgentSession; settled: Promise<void>; openedRun: boolean } | null = null;
  /** The bound session's run lifecycle, the one reader of its run state for the notices, the sends, the queue and compaction. */
  private runLifecycle: RunLifecycle | null = null;
  /** The lifecycle whose idle a design delivery deferred by pi's own run waits for (`reconcileDesignWhenPiIdle`). */
  private designWaitsForPi: RunLifecycle | null = null;
  /** The bound session's wind-down notice, armed by the next Stop. */
  private windDownWatch: WindDownWatch | null = null;
  /** What the main chat's stopped run still waits for, as `windDownWatch` published it; carried by the session state. */
  private windDown: AgentWindDown | null = null;
  /** Set when the hard budget limit is crossed mid-turn, so the turn finishes gracefully at the next
   * model round-trip boundary (the `finishTurn` decider) instead of being torn mid-stream by an abort. */
  private _budgetStopRequested = false;
  /** Set once dispose() begins, so a late hook callback draining during teardown emits nothing. */
  private _disposed = false;
  private readonly lifetimeController = new AbortController();
  readonly lifetime: AbortSignal = this.lifetimeController.signal;
  /** Set while `retireAgents` stops the turn of a session about to be replaced, so nothing extends that turn. */
  private retiringAgents = false;
  /** Set whenever an agent may have stopped unfinished since the last check, so the next prompt first
   *  tells the model which agents were interrupted (`reconcileInterruptions`). */
  private interruptionCheckPending = false;
  /** Set when a stored session is bound, so the next prompt scans its agent files once for background
   *  results no turn delivered. Cleared only by a scan that succeeded. */
  private undeliveredScanPending = false;
  /** The index `sendMessage` stamped on the prompt it is running; null between turns. */
  private inFlightPromptIndex: number | null = null;
  /** A stored session id to resume on next start(), or to switch the live runtime to (US-010b). */
  private resumeSessionId: string | null = null;
  /** The request that set `resumeSessionId`, until the panel lets go of it. */
  private resumeRequest: ResumeRequest | null = null;
  /** Sessions whose lease another process took; this panel is detaching from them and never re-leases them. */
  private readonly lostLeases = new Set<string>();
  /** The start's read of the file it opens; `stored` when that is the resume target, which the panel can let go of meanwhile. */
  private startRead: { readonly sessionId: string; readonly stored: boolean; readonly stop: AbortController } | null = null;
  /** Resume switches queued and not yet finished, each cancelled when the panel lets go of its target first. */
  private readonly queuedSwitches = new Set<QueuedSwitch>();
  /** Settles once the replacement pi is running (a reset's newSession or a resume switch) settles; a dispose waits for it before tearing the runtime down. */
  private piReplacement: Promise<void> | null = null;
  /** The panel's `ready.panelToken`, named in the owner record of every lease this session holds. */
  private panelToken: string | null = null;
  /** The teardown `dispose()` started; a handover waits for it before letting the lease go. */
  private disposal: Promise<void> | null = null;
  /** The runtime release in flight, which a dispose during a failed start joins rather than disposing the runtime twice. */
  private runtimeRelease: Promise<void> | null = null;
  /** Sessions pi tore down to replace them, after which a replacement that rejects leaves no session of this chat alive. */
  private readonly tornDown = new WeakSet<AgentSession>();
  /** Guards the one-shot AI title generation after the first assistant turn (US-012). */
  private titleGenerationAttempted = false;
  /** The first real (non-internal, non-`<…>`) user message of this session, captured in `sendMessage`.
   *  Used by `getPlanFilePath` as a fallback before the message is committed to the branch — on the first
   *  turn `before_agent_start` builds the plan-mode prompt before the user message lands in the branch,
   *  so reading the branch alone would slug to `plan`. Matches `StoredSession.preview`. Reset on clear. */
  private _firstUserMessage: string | null = null;
  private thinkingDisabledNextQuery = false;
  /** Messages the user queued during the current turn, held until they are injected as ONE combined
   * steer at the next agent boundary. Each carries its webview chip id so the chips collapse into the
   * single combined message on delivery. Cleared on delivery, abort, and session replacement. */
  private queuedInputs: QueuedInput[] = [];
  /** Messages queued after every one in `queuedInputs`, still waiting on pi's input handlers, oldest first. */
  private screeningInputs: QueuedInput[] = [];
  /** Messages queued while `currentSend` is on its way to pi, which steer into the run it opens or go back without it. */
  private heldInputs: QueuedInput[] = [];
  /**
   * What the user sent while pi settled a run, or while something before it waited for that, in send order: typed messages
   * and markups or Keeps. `sendAfterSettle` sends the head once nothing holds the chat, a design prompt alone or a run of
   * typed messages as one send, and the next when that send ends.
   */
  private settleInputs: SettleInput[] = [];
  /** The send `sendAfterSettle` made while it runs: what each of its messages puts back, should it go back. */
  private afterSettleSend: { readonly correlationId: string; readonly parts: QueuedPart[] } | undefined;
  /** Markups and kept tweaks screening admitted mid-run, oldest first; each re-steer pass puts each back as its own steer, after the notes and before the batch. */
  private designSteers: DesignSteer[] = [];
  /** The design steer whose `prompt()` pi holds; a Stop leaves it to pi's verdict, as it leaves `batchInPi`. */
  private designInPi: DesignSteer | null = null;
  /** The design steer a Stop left to pi's verdict, dropped whatever it is; a run pi would open with it is refused. */
  private stoppedDesign: DesignSteer | null = null;
  private readonly userInputWaiters = new Set<() => void>();
  /** Put-back passes waiting for the opening prompt of the run their last steer opened (`nextUserDelivery`). */
  private readonly deliveryWaiters = new Set<() => void>();
  /** A user message in pi's steering queue, which a GetSubagentResult wait returns for; input pi cannot deliver at that boundary never counts. */
  readonly userInput: UserInput = {
    pending: () => (this.steeredCount !== null && this.queuedInputs.length > 0) || this.designSteers.some((input) => input.steered === true),
    next: (signal) => new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        this.userInputWaiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.userInputWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    }),
  };
  /** The images each prompt in flight will save as design references, by correlation id, until it commits or is not sent (PD-40). */
  private readonly plannedReferences = new Map<string, PlannedReference[]>();
  /** The reference writes still waiting for their turn's baseline or under way, by R<n>; MapReference waits for its reference's. */
  private readonly referenceWrites = new Map<string, Promise<void>>();
  /** Every markup accepted and not yet committed, by F<n>, so two of them never take one number. */
  private readonly pendingMarkups = new Map<string, PendingMarkup>();
  /** The tail of the markups being numbered, one at a time, so two arriving together never compute one F<n>. */
  private markupNumbering: Promise<void> = Promise.resolve();
  /** The batch whose re-steer `prompt()` holds; a Stop leaves it to pi's verdict instead of returning its chips. */
  private batchInPi: readonly QueuedInput[] | null = null;
  /** The batch a Stop left to pi's verdict: returned, its run refused, unless an input handler consumed it. */
  private stoppedBatch: readonly QueuedInput[] | null = null;
  private screeningRunning = false;
  /** How many leading `queuedInputs` the batch pi holds carries, so its delivery consumes exactly those; null counts them all. */
  private steeredCount: number | null = null;
  /** Set while `keepUndelivered` takes the queue: what giveBack would give back to the composer lands here instead. */
  private keptQueue: UserContentBlock[][] | undefined;
  /** Set while `resteerQueuedInputs` runs; a request meanwhile sets `resteerRequested` for one more pass. */
  private resteerRunning = false;
  private resteerRequested = false;
  /** Steers `takeBackQueued` took out of pi's queue, oldest first, which the next re-steer pass puts back ahead of its own. */
  private takenSteers: { session: AgentSession; steering: string[] } | null = null;
  /** Cancel notes handed to pi and not yet delivered. Their delivery event is not a queued batch. */
  private injectedNotes: ListedNote[] = [];
  /** The watch on the entry the running `sendMessage` prompt commits. */
  private promptEntry: PromptEntryWatch | null = null;
  /** `sendMessage` prompts pi queued into a running run, until pi delivers or drops them. */
  private readonly queuedPrompts: QueuedPromptEntries = queuedPromptEntries();
  /** Every `sendMessage` prompt not settled yet, oldest first. */
  private readonly outgoingSends = new Set<OutgoingPrompt>();
  /** Aborts every UserPromptSubmit hook screening a queued message; replaced at each abort, so a message queued later is screened under a live signal. */
  private screening = new AbortController();
  /** UserPromptSubmit contexts steered for a run's opening prompt that pi may not have drained yet; no message a put-back pass re-queues carries them. */
  private runStartContexts: { session: AgentSession; message: AgentMessage }[] = [];
  /** The native subagent engine (Phase 5): the shared workspace registry + a per-PiSession manager. */
  private agentRegistry: AgentRegistry | null = null;
  private subagentManager: AgentManager | null = null;
  /** The spawnable subagent types each session's Agent tool description lists, from the factory that built it. */
  private readonly describedAgentTypes = new WeakMap<AgentSession, readonly string[]>();
  /** Unsubscribe from the shared workspace registry's change notifications (re-emits availability). */
  private _agentsUnsub: (() => void) | null = null;
  /** `SettingsStore` listener that re-applies the subagent concurrency cap when it changes mid-session. */
  private _configUnsub: Disposable | null = null;
  /** Live `/btw` aside sessions keyed by btwId, so `cancelBtw` can abort one mid-stream (US-025). */
  private readonly btwSessions = new Map<string, { session: AgentSession; ac: AbortController }>();
  /** Browser tab scopes this session handed to its subagents / team agents. The BrowserService is shared
   *  by every panel, so the session that minted a scope is the only thing that may reclaim its tabs: an
   *  agent that failed keeps its tab for inspection and drops its scope entry, leaving nobody else able
   *  to close it once the conversation ends. */
  private readonly ownedBrowserScopes = new Set<string>();
  /** Deferred tools `ToolSearch` has loaded, durable for the life of the session. Every recompute path
   *  funnels through `applyActiveToolsForMode`, so re-applying this union there is what stops a settings
   *  toggle / MCP change / permission-mode change from silently deactivating a mid-conversation load. */
  private readonly toolSearchActivated = new Set<string>();
  /** Restored loadout names that can become deferrable and are not yet; each joins `toolSearchActivated` once it is, until pi opens the session's next run (`runStarted`). */
  private readonly pendingRestoredTools = new Set<string>();
  /** The session whose first prompt already ran the Always-loaded MCP wait; keyed by id so a replacement session waits again. */
  private mcpStartupWaitedSessionId: string | null = null;
  /** A field, not a per-session local, so a live call's entry survives session replacement. Each entry
   *  carries the delivery of the context that opened it, so a note still reaches the conversation
   *  that ran the command and not the one that replaced it. */
  private readonly shellCancel = new ShellCancelStore();
  /** A desktop chat's GitHub and GitLab tools, for it and every agent it starts. */
  private readonly forgeTools: ForgeToolsPort | undefined;
  // the access prompt each artifact waits on, so its tab shows one bar at a time
  private readonly accessTurns = new Map<string, Promise<void>>();
  private readonly themeDraftSessions = new Set<string>();
  // the credential registrations of shell calls that left a job running, ended with the session job that kills those jobs
  private readonly backgroundShellCredentials = new Set<CredentialRegistration>();
  // Panel-scoped, not conversation-scoped: reset() and clear() swap the pi session but keep this instance, so a
  // process the user deliberately backgrounded survives a /clear and dies only when the panel is disposed.
  private readonly shellJob = processLauncher().createSessionJob();
  private readonly unpersistedImages = new UnpersistedToolImages();

  /** True when the turn must not be EXTENDED — ESC (`_aborting`) or the budget limit. For the
   * turn-holding paths only; those meaning "the user aborted" (the slash-command release and the
   * `prompt()` catch) deliberately keep testing `_aborting` alone. */
  private stopRequested(): boolean {
    return this._aborting || this._budgetStopRequested || this.retiringAgents;
  }

  constructor(options: SessionOptions) {
    this.options = options;
    this.cwd = options.cwd;
    this.projectCheckpointsOff = options.projectScope ? options.projectCheckpointsOff : undefined;
    this.forgeTools = options.forgeTools?.(() => this.cwd);
    this.mcpScope = options.mcpScope;
    this.modelValue = options.model ?? DEFAULT_FALLBACK_MODEL;
    this.modelIsFactoryDefault = options.model === undefined;
    this.permissionMode = "default";
    this.worktree = new SessionWorktree({
      cwd: options.cwd,
      host: () => (options.platform.capabilities.worktrees ? options.platform.worktrees : undefined),
      enabled: () => options.platform.capabilities.worktrees,
      isTrusted: (folder) => options.platform.trust.isTrusted(folder),
      entries: () => this.runtime?.session.sessionManager.getEntries(),
      sessionId: () => this.runtime?.session.sessionId,
      sessionFile: () => this.runtime?.session.sessionManager.getSessionFile(),
      append: (data) => this.runtime?.session.sessionManager.appendCustomEntry(WORKTREE_ENTRY, data),
      emit: (message) => this.emit(message),
      busy: () => deriveSessionState(this.turnState, this.raisedPrompts().length > 0) !== "idle" || this.backgroundRunning(),
      hasConversation: () => this.hasConversation(),
    });
    this.design = new SessionDesign({
      cwd: options.cwd,
      platform: options.platform,
      seed: options.design,
      session: () => this.runtime?.session,
      emit: (message) => {
        this.emit(message);
        // the Tools panel's groups follow the chat's design role, which each new design state may change
        if (message.type === 'designState') this.emit({ type: 'toolStatus', data: this.getToolStatus() });
      },
      deliveryState: (session, trigger) => this.designDeliveryState(session, trigger),
      deliver: (session, messages, run) => this.deliverDesignMessages(session, messages, run),
      billingReady: () => PiRuntime.get().tokenBillingReady(),
      sessionExists: async (sessionId) => (await resolvePiSessionFile(this.cwd, sessionId)) !== null,
      shellPath: () => this.shellOptions().shellPath,
      panels: () => options.designPanels,
      askVersion: (ask, signal) => options.permissionHandler.requestDesignVersionDecision(ask, signal),
      activatePlanMode: () => options.permissionHandler.activatePlanMode(),
      panelId: () => options.panelId,
    });
    this.artifacts = new SessionArtifacts({
      platform: options.platform,
      cwd: () => this.cwd,
      // the stored or forked session a restored panel opens counts before start() binds it, since main restores its tabs first
      chatId: () => this.currentSessionId ?? undefined,
      isDesignChat: () => this.design.isDesignChat(),
      panelId: () => options.panelId,
      emit: (message) => this.emit(message),
      branch: () => this.runtime?.session.sessionManager.getBranch() ?? [],
      chatTitle: () => this.runtime?.session.sessionManager.getSessionName(),
      appendTurn: (sessionId, data) => this.persistArtifactTurn(sessionId, data),
    });
    this.artifactCheck = {
      artifacts: this.artifacts,
      host: () => options.platform.artifactPages,
      panelId: () => options.panelId,
      appendNote: (sessionId, note) => this.persistArtifactCheck(sessionId, note),
      emit: (message) => this.emit(message),
    };
    // ChatPanelProvider's tool-settings listener refreshes the tools; turning design mode on delivers what is still owed.
    this.designSettingSubscription = options.platform.settings.onDidChange(DESIGN_ENABLED_SETTING, () => {
      this.publishDesignState();
      if (this.design.enabled()) this.design.idle();
    });
    this.screenshotGrantRevoked = localThemeHost(options.themeTools)?.host.onScreenshotGrantRevoked((chat) => options.permissionHandler.revokeScreenshotGrant(chat));
    // a daemon's core has no browser: a remote chat's pages are in the client's
    const browser = options.browser;
    this.servedPagesBinding = browser && !options.platform.remote
      ? browser.service.bindServedPages(browser.chat, {
        toFile: (url) => this.browserServedFiles().toFile(url),
        restoreTarget: (url) => this.browserRestoreTarget(url),
        ownsOrigin: (origin) => this.browserServedFiles().ownsOrigin(origin),
      })
      : undefined;
    this.chatReview = new ChatReview({
      // A design chat's changes are design files, which the project's review never shows.
      enabled: () => options.platform.capabilities.chatReview && !this.design.role(),
      session: () => {
        const session = this.runtime?.session;
        const sessionFile = session?.sessionManager.getSessionFile();
        if (!session || sessionFile === undefined) return undefined;
        const live = this.worktree.inLiveWorktree();
        const runner = options.platform.worktrees?.git();
        const { initialFolder, handOffs } = this.worktree.handOffs();
        return {
          branch: session.sessionManager.getBranch(),
          sessionId: session.sessionId,
          sessionFile,
          sessionDir: path.dirname(sessionFile),
          cwd: this.cwd,
          fileCheckpoints: this.fileCheckpoints,
          initialFolder,
          handOffs,
          // D60's worktree rule: the worktree against its base commit, read through git.
          ...(live && runner && options.platform.trust.isTrusted(live.projectPath) ? { worktree: { root: live.worktreeRoot, baseCommit: live.baseCommit, git: worktreeGitOf(live, runner), sharedWith: () => this.worktree.sharedWith() } } : {}),
        };
      },
      pendingBaseline: () => this.checkpointService?.pendingBaseline() ?? Promise.resolve(undefined),
      publish: (totals, generation) => this.publishChatChanges(totals, generation),
      watchFolder: (folder, onChange) => watchEntries(options.platform.fileWatchers, folder, "*", onChange),
      watchTree: (root, onChange) => watchEntries(options.platform.fileWatchers, root, "**", onChange),
      diff: diffService(),
    });
    this.adapter = new PiStreamAdapter({
      onMessage: (message) => {
        this.liveEventSeqs.set(message, this.adapter.eventSeq);
        options.onMessage(message);
        this.scheduleReviewOn(message);
      },
      cwd: options.cwd,
      sessionId: () => this.runtime?.session.sessionId ?? "",
      modelValue: () => this.modelValue,
      supportedModels: () => this.modelsForView(),
      permissionMode: () => this.permissionMode,
      budgetLimit: () => this.budgetLimitForEnforcement(),
      notices: () => this.notices(),
      sessionCost: () => this.ownSessionCost(),
      onBudgetStop: () => this.stopForBudget(),
      onUserMessageDelivered: (deliveredText, message) => this.onUserMessageDelivered(deliveredText, message),
      onMidStreamEntryCommitted: (userEntryId) => this.recordMidStreamMarker(userEntryId),
      promptEntryId: () => this.promptEntry?.entry()?.id ?? null,
      onTurnStateChanged: (...change) => this.setTurnState(...change),
      turnRunning: () => this.turnState === "running",
      runAborted: (session) => runLifecycleOf(session).runAborted,
      ...(options.onAssistantTextFinal ? { onAssistantTextFinal: options.onAssistantTextFinal } : {}),
    });
    this.uiContext = new WebviewExtensionUIContext(options.onMessage, () => this.runtime?.session.sessionId ?? "");
    this.describePrompts = pendingPromptDescriber(options.cwd);
    const owners = this.promptOwners();
    options.permissionHandler.setPromptOwnerResolver((parentToolUseId) => promptOwnerOf(parentToolUseId, owners));
    // Wired here and not at bind time: a prompt outranks the turn lifecycle even before start().
    this.uiContext.setPendingChangedListener(() => this.publishSessionState());
    options.permissionHandler.setPendingPromptsListener(() => this.publishSessionState());
    options.teamService?.setRunListener(() => this.publishSessionState());
  }

  // ---- lifecycle ----------------------------------------------------------

  // A chat worktree's folder is never located on its own: its project's relocation re-points it.
  private readonly locatable = (folder: string): boolean => !this.worktree.inChatWorktree(folder);

  private ensureStarted(): Promise<void> {
    // A panel replaces a disposed session rather than reviving it, so a stale caller must fail here.
    if (this._disposed) return Promise.reject(new Error("PiSession: session was disposed"));
    if (!this.startPromise)
      this.startPromise = timed("start.total", () => this.start()).catch(async (thrown: unknown) => {
        const err = await folderFailure(this.cwd, thrown);
        // A dispose under way releases the runtime itself.
        if (!this._disposed) await this.releaseRuntime();
        this.startPromise = null;
        // A queued switch settles its own request; any other one waited for this start to open it.
        const request = this.resumeRequest;
        if (request && ![...this.queuedSwitches].some((queued) => queued.request === request)) this.settleResume(request, resumeFailure(err));
        throw err;
      });
    return this.startPromise;
  }

  /**
   * `replacement` is the session replacement in flight until it settles with no later one queued behind it; the chat is then
   * idle again, and the design deliveries a busy chat deferred land (D67).
   */
  private trackReplacement(replacement: Promise<void>): void {
    this.resetPromise = replacement;
    const settled = (): void => {
      if (this.resetPromise !== replacement) return;
      this.resetPromise = null;
      if (!this._disposed) this.design.idle();
    };
    replacement.then(settled, settled);
  }

  /** Wait out the replacements queued on the started session; one that released the runtime is followed by the start that builds the next. */
  private async afterReplacements(): Promise<void> {
    while (this.resetPromise) {
      const pending = this.resetPromise;
      // A failed replacement was reported where it failed; the session this leaves is read after the wait.
      await pending.catch(() => undefined);
      if (this.resetPromise === pending) this.resetPromise = null;
      await this.ensureStarted();
    }
  }

  /** The folder runtime, for paths that only run once `start()` has resolved it. */
  private requireFolder(): FolderRuntime {
    if (this.folder === null) throw new Error("PiSession: folder runtime used before start()");
    return this.folder;
  }

  /** A folder switch disposes a session while its webview stays live, so a start that outlived its
   *  session must not bind, register or announce anything. */
  private throwIfDisposedDuringStart(): void {
    if (this._disposed) throw new Error("PiSession: session was disposed during start");
  }

  private async start(): Promise<void> {
    // First, so a missing folder builds no folder runtime.
    await assertFolderPresent(this.cwd);
    this.throwIfDisposedDuringStart();
    const piRuntime = PiRuntime.get();
    // the environment section states it, so it is read before anything builds the session's prompt
    const [folder] = await Promise.all([piRuntime.folder(this.cwd), loadOsName()]);
    this.throwIfDisposedDuringStart();
    this.folder = folder;
    const pi = getPiCodingAgent();
    if (!pi) throw new Error("PiSession.start: pi runtime not initialized");

    const unreached = await this.readModelDefinitions(piRuntime, "start.syncProviders");
    this.throwIfDisposedDuringStart();

    this.resolveInitialModel();
    if (unreached) this.warnProviderUnreached(piRuntime, unreached);

    // Native subagent engine (Phase 5): a cross-turn per-PiSession registry + manager, created before the
    // factory so the primary session's customTools include the three subagent tools.
    this.ensureSubagentEngine(pi, folder);

    const factory: CreateAgentSessionRuntimeFactory = async (opts) => {
      // Refresh the folder's extension runtime so each session binds to its own fresh runtime — a
      // disposed session marks its runtime stale, and reload() (verified) only swaps the loader's
      // current runtime without invalidating other panels' already-bound live sessions, so this also
      // isolates concurrent panels. Skipped only for the folder's first session (which uses the
      // pristine creation runtime); every later session on the same folder reloads.
      await folder.prepareSessionExtensions();
      const shared = folder.services;
      // Filled in below, once this factory call's session exists. The tools are built before it does, so
      // the note delivery reads it through a thunk; binding it here and not to `this.runtime` is what
      // keeps a leftover shell call's note in the conversation that ran the command.
      const bound: { session?: AgentSession } = {};
      // pi's switchSession opens the file with the file's own directory as the one its newSession and fork create files in;
      // new sessions belong in this folder's directory (AD12), so that file is opened again with it.
      const reopen = this.switchedFromOtherDir;
      this.switchedFromOtherDir = null;
      // Unstopped: pi's switch tore the old session down before building this one, and a dispose waits for it (`piReplacement`).
      const sessionManager = reopen !== null ? await pi.SessionManager.openAsync(reopen, ensurePiSessionDir(this.cwd), this.cwd) : opts.sessionManager;
      // A recorded model that cannot run is still the chat's, and its sends are refused until it can.
      const built = this.recordedSelectionOf(sessionManager.getBranch());
      const subagents = this.subagentManager;
      // The Agent tool's description lists the agents once per session, so it waits for the folder's load in flight.
      await subagents?.whenAgentsLoaded();
      const describedAgentTypes = subagents?.getSpawnableAgents().map((agent) => agent.name);
      // Built per session so per-session tool state (the task list) resets on reset/newSession.
      const customTools = buildCustomTools({
        pi,
        cwd: this.cwd,
        permissionHandler: this.options.permissionHandler,
        ...(this.options.memoryService ? { memoryService: this.options.memoryService } : {}),
        ...(this.options.compassService ? { compassService: this.options.compassService } : {}),
        ...(this.options.browser ? { browser: this.options.browser } : {}),
        ...(this.options.platform.remote ? { browserRelay: this.options.platform.remote } : {}),
        browserServedFiles: this.browserServedFiles(),
        ...(this.forgeTools ? { forgeTools: this.forgeTools } : {}),
        ...(this.options.platform.artifactPages ? {
          artifactTools: {
            artifacts: this.artifacts,
            cwd: () => this.cwd,
            host: () => this.options.platform.artifactPages,
            panelId: () => this.options.panelId,
            model: () => bound.session?.model,
          },
        } : {}),
        ...(this.options.themeTools ? {
          themeTools: {
            backend: this.themeBackend(this.options.themeTools),
            cards: this.options.permissionHandler,
            isPlanMode: () => this.isPlanMode(),
            chat: () => this.themeChat(),
            attachedImages: () => this.themeAttachedImages(),
            cwd: () => this.cwd,
            sourceReach: () => this.themeSourceReach(),
            generateImage: async (request, toolCallId, signal) => {
              const model = this.options.permissionHandler.takeApprovedImageModel(toolCallId) ?? this.imageModelId();
              return { model, generation: await generateImage(this.imageRuntime(), model, request, signal) };
            },
          },
        } : {}),
        getSessionId: () => this.memorySessionId,
        getPlanFilePath: () => this.getPlanFilePath(),
        ...(subagents ? { subagentManager: subagents, userInput: this.userInput } : {}),
        ...(this.options.teamService ? { teamService: this.options.teamService } : {}),
        imageGeneration: {
          getRuntime: () => this.imageRuntime(),
          getModelId: (toolCallId) => this.options.permissionHandler.takeApprovedImageModel(toolCallId) ?? this.imageModelId(),
        },
        isTeamEnabled: () => this.teamToolEligible(),
        getShellOptions: () => this.shellOptions(),
        allowedNetworkHosts: () => this.allowedNetworkHosts(),
        shellCredentials: (toolCallId) => this.shellCredentials(toolCallId),
        shellCancel: this.shellCancel,
        deliverUserNote: this.noteDeliveryForMain(() => bound.session),
        shellJob: this.shellJob,
        mcpResources: {
          mcp: folder.mcpModule,
          source: () => this.mcpClientManager(),
          disabledResource: () => disabledResourceMatcher(this.disabledToolEntries()),
        },
        design: this.designToolDeps(() => bound.session, sessionManager.getBranch()),
      });
      // No `tools:` on purpose. pi turns `options.tools` into an allowlist filter; since the
      // factory runs before `setMcpServers`, a frozen list would permanently exclude later-registered
      // mcp__ tools (the first-connect bug). Omitting it admits every non-excluded tool into the registry;
      // the active set is governed by `applyActiveToolsForMode`. `excludeTools` still drops pi's `edit`.
      // Given no model, pi picks one itself (sdk.js:87-118 in pi-coding-agent 1.10.0), so it always gets the chat's.
      const model = built ? built.model ?? this.shownPiModel(built.value) : this.desiredModel ?? this.shownPiModel(this.modelValue);
      // pi runs the given model as it is and the given level clamped to it (sdk.js:87, :121-144 and :252-257 in pi-coding-agent 1.10.0).
      const result = await pi.createAgentSessionFromServices({
        services: shared,
        sessionManager,
        model,
        excludeTools: [...PI_EXCLUDED_TOOLS],
        customTools: ownDefinitions(customTools),
        thinkingLevel: built ? this.resolveThinkingLevel(built.value, built.thinkingLevel) : this.resolveThinkingLevel(),
      });
      this.applyToolsAtRunStarts(result.session);
      this.pinRunStarts(result.session);
      if (built) this.builtSelections.set(result.session, built);
      if (describedAgentTypes) this.describedAgentTypes.set(result.session, describedAgentTypes);
      bound.session = result.session;
      return { ...result, services: shared, diagnostics: shared.diagnostics ?? [] };
    };

    // Pin sessions to the Damocles-owned pi tree dir (~/.damocles/pi/agent/sessions/<cwd>/), isolated
    // from the user's ~/.pi store (FR-1). `create(cwd)` alone would default to ~/.pi/agent.
    const sessionDir = ensurePiSessionDir(this.cwd);
    // Resume target set before first start (e.g. ready-with-savedSessionId): open the stored session
    // file instead of creating fresh, so the live conversation continues it (US-010b). A forked panel
    // resumes its branched session file (US-013c).
    const fork = this.options.forkContext;
    const forkResumeId = fork && !fork.consumed ? fork.piBranchedSessionId : undefined;
    const resumeTargetId = this.resumeSessionId ?? forkResumeId ?? null;
    const resumingStored = this.resumeSessionId !== null;
    const resumePath = resumeTargetId ? await resolvePiSessionFile(this.cwd, resumeTargetId) : null;
    this.throwIfDisposedDuringStart();
    // A stored conversation the panel let go of meanwhile (a reset, another resume) is not opened: the start opens a new
    // conversation, and its tail switches to a later target.
    const letGo = (): boolean => resumingStored && this.resumeSessionId !== resumeTargetId;
    // A stored conversation whose file is gone fails to open; a new conversation in its place would take its sends.
    if (resumingStored && resumePath === null && !letGo()) throw new LocalizedError(l("its file was not found"));
    // Opening can rewrite the file (a format migration), so a session whose lease was lost meanwhile is not opened; the pending detach resets this panel.
    if (resumeTargetId && this.lostLeases.has(resumeTargetId)) throw new Error("PiSession: the session's lease was lost during start");
    let openedPath = letGo() ? null : resumePath;
    // A hand-off moves a chat without moving its file, whose header and directory are the folder it was created in (rule 2):
    // cwdOverride keeps the chat in this folder, and sessionDir puts a /clear's new session in this folder's directory.
    const opened = openedPath && resumeTargetId ? await this.readAtStart(pi, openedPath, sessionDir, resumeTargetId, resumingStored) : null;
    // Checked again after the read, which a dispose, a let-go or a lost lease stops; one past its last chunk still lands here.
    this.throwIfDisposedDuringStart();
    if (resumeTargetId && this.lostLeases.has(resumeTargetId)) throw new Error("PiSession: the session's lease was lost during start");
    if (opened === null || letGo()) openedPath = null;
    const sessionManager = opened !== null && openedPath !== null ? opened : pi.SessionManager.create(this.cwd, sessionDir);
    const runtime = await timed("start.createRuntime", () =>
      pi.createAgentSessionRuntime(factory, { cwd: this.cwd, agentDir: PI_AGENT_DIR, sessionManager }), { resumed: openedPath !== null });
    if (openedPath !== null && letGo()) {
      // Let go of while pi built the runtime, before anything bound or wrote to it.
      let replaced: { cancelled: boolean };
      try {
        replaced = await runtime.newSession();
      } catch (err) {
        await runtime.dispose();
        throw err;
      }
      // A session_before_switch handler that cancels leaves the let-go conversation installed, which must not be bound.
      if (replaced.cancelled) {
        await runtime.dispose();
        throw new Error("PiSession: replacing a conversation the panel let go of was cancelled");
      }
      openedPath = null;
    }
    if (this._disposed) {
      // dispose() already ran with no runtime to tear down, so this one is ours to release.
      await runtime.dispose();
      this.throwIfDisposedDuringStart();
    }
    this.runtime = runtime;
    this.adoptBuiltSelection(runtime.session);

    this.bindSession(this.runtime.session);
    // Continue the token/budget meter from the resumed session's loaded total rather than zero.
    if (openedPath) {
      this.seedResumedUsage();
      this.interruptionCheckPending = true;
      this.undeliveredScanPending = true;
    }
    // Sync the active tool set to the panel's current permission mode (a forked panel may already be
    // in plan mode at session-creation time; the factory `tools` only sets the full default set).
    this.permissionMode = this.options.permissionHandler.getPermissionMode();
    this.applyActiveToolsForMode(this.permissionMode);

    this.runtime.setBeforeSessionInvalidate(() => {
      this.unsubscribe?.();
      this.unsubscribe = null;
      // pi disposes this session right after the hook (agent-session-runtime.js:130-131 in pi-coding-agent 1.10.0).
      this.tornDown.add(runtime.session);
    });
    // A rebind that throws rejects pi's replacement, whose caller then releases the runtime (`releaseIfTornDown`).
    this.runtime.setRebindSession(async (session) => {
      // The dispose under way disposes the session pi installed; nothing may register it.
      if (this._disposed) return;
      this.bindSession(session);
      // No factory `tools:` means a replacement session starts with pi's bare default set — re-apply the
      // panel's real active set (mirrors start()), else reset/clear would strip every non-default tool.
      this.applyActiveToolsForMode(this.permissionMode);
      // A replacement session (reset/clear → newSession) carries a fresh sessionId; the consumer
      // re-arms the watcher and re-registers the session off this callback, so it must fire here too.
      this.announceSessionId(session.sessionId, this.runningSwitch !== null ? "resume" : "clear");
      // Both paths that reach here, a reset/clear and a resume switch, make the webview reset its own
      // store, so the cached key describes a state nothing on screen is showing any more.
      this.lastSessionState = null;
      this.publishSessionState();
      // Last, so a rebind that throws leaves the model of the conversation the chat goes back to; a switch let go of is never the record.
      if (!this.runningSwitch?.cancelled) this.adoptBuiltSelection(session);
    });

    this.announceSessionId(this.runtime.session.sessionId, resumingStored && openedPath !== null ? "resume" : "start");
    await this.deliverWorkingFolderNote().catch((err: unknown) => log("[PiSession] the working-folder note waits for the next prompt: %O", err));
    // resolveInitialModel may have moved a factory default to a signed-in model, and the panel has had no
    // account state before this point.
    this.publishAccountInfo();
    this.publishModel();
    // Only a start that completed retires the fork target, so the next start after a failed one reopens the branch.
    if (openedPath && forkResumeId && fork) fork.consumed = true;
    const request = this.resumeRequest;
    // A resume that landed while the runtime was being built found no runtime to switch, and a target the start let go of
    // and was given back meanwhile is not the conversation it opened.
    if (request && (this.resumeSessionId !== resumeTargetId || openedPath === null)) this.queueResumeSwitch(request);
    else request?.settle(RESUME_SWITCHED);
  }

  /**
   * The start's read of `file`, the conversation `sessionId`; null when the read was stopped first: by a dispose, or for a
   * stored target (`stored`) a let-go or a lost lease (`stopUnwantedStartRead`). The caller re-checks each after the await.
   */
  private async readAtStart(pi: PiCodingAgentModule, file: string, sessionDir: string, sessionId: string, stored: boolean): Promise<AgentSession["sessionManager"] | null> {
    const read = { sessionId, stored, stop: new AbortController() };
    this.startRead = read;
    try {
      return await pi.SessionManager.openAsync(file, sessionDir, this.cwd, { signal: read.stop.signal });
    } catch (err) {
      if (read.stop.signal.aborted) return null;
      throw err;
    } finally {
      if (this.startRead === read) this.startRead = null;
    }
  }

  /** Stop the start's read once its file is not wanted: on a dispose, and for a stored target once let go of or its lease is lost. */
  private stopUnwantedStartRead(): void {
    const read = this.startRead;
    if (!read) return;
    if (this._disposed || (read.stored && (this.resumeSessionId !== read.sessionId || this.lostLeases.has(read.sessionId)))) read.stop.abort();
  }

  private subscribeEvents(session: AgentSession): void {
    const adapterUnsubscribe = this.adapter.subscribe(session);
    const designUnsubscribe = this.design.track(session);
    // pi appends a message right after its message_end reaches listeners, so a microtask later its first user or assistant message wrote the file.
    const storedUnsubscribe = session.subscribe((event) => {
      if (event.type !== "message_end" || (event.message.role !== "user" && event.message.role !== "assistant")) return;
      queueMicrotask(() => {
        if (this.runtime?.session === session) this.announceIfNewlyStored();
      });
    });
    this.unpersistedImages.track(session);
    const run = trackRunLifecycle(session);
    this.runLifecycle = run;
    const artifactsUnsubscribe = this.artifacts.track(session, run);
    this.watchWindDown(run);
    this.unsubscribe = () => {
      adapterUnsubscribe();
      designUnsubscribe();
      artifactsUnsubscribe();
      storedUnsubscribe();
      this.unpersistedImages.untrack(session);
      this.endWindDownWatch();
      if (this.runLifecycle === run) this.runLifecycle = null;
      run.dispose();
    };
  }

  /** Arm the next Stop's wind-down notice on `run`'s session; it publishes through the session state only. */
  private watchWindDown(run: RunLifecycle): void {
    const stop = new AbortController();
    const notice = noticeWindDown(run, stop.signal, (windDown) => {
      this.windDown = windDown;
      this.publishSessionState();
    });
    this.windDownWatch = { run, stop, notice };
  }

  /** The run lifecycle of `session` while this panel binds it; a session pi installed and the panel has not bound yet has run nothing. */
  private runOf(session: AgentSession | undefined): RunLifecycle | null {
    const run = this.runLifecycle;
    return session !== undefined && run?.session === session ? run : null;
  }

  /** pi defers a prompt made while it runs a run's `agent_settled` handlers and returns at once (agent-session.js:1740-1742 in pi-coding-agent 1.10.0), and `waitForIdle()` no longer waits then (agent-session.js:757, :2145-2147). */
  private piSettling(session: AgentSession, signal?: AbortSignal): Promise<void> | null {
    return this.runOf(session)?.untilSettled(signal) ?? null;
  }

  /** The notice ends, cleared if it showed, once its session is let go of or its stopped run wound down. */
  private endWindDownWatch(): void {
    this.windDownWatch?.notice.end();
    this.windDownWatch = null;
  }

  /**
   * A Stop of `session`'s run, whoever opened it: the notice shows once the wait outlasts its delay and ends when pi has
   * finished the run it had open then (`runSettled`), and the next Stop gets a fresh one. Display only.
   */
  private stopWindDownWatch(session: AgentSession): void {
    const watch = this.windDownWatch;
    if (watch?.run.session !== session || watch.stop.signal.aborted) return;
    watch.stop.abort();
    void watch.notice.runSettled.then(() => {
      if (this.windDownWatch !== watch) return;
      this.endWindDownWatch();
      this.watchWindDown(watch.run);
    });
  }

  /**
   * Subscribe the adapter, re-apply the B3 compaction-off invariant, register this panel in the
   * shared gate registry (keyed by the session's id), and bind the webview extension-UI context.
   * Called on initial start and on every session replacement (reset/clear → newSession).
   */
  private bindSession(session: AgentSession): void {
    // A lease lost while start() or a resume switch was opening this session: nothing may append for it.
    this.muteIfLeaseLost(session);
    this.subscribeEvents(session);
    // Graceful budget stop (US-008): pi consults this once per model round-trip, so `end` finishes the
    // turn at the next boundary with the in-flight message and its tool results intact, unlike an
    // abort. Installed here because start() and setRebindSession both funnel through bindSession, and a
    // REPLACEMENT session brings a new Agent needing it re-installed (as `applyActiveToolsForMode` does).
    // Must read the field at call time — pi snapshots the function reference at run start, so a captured
    // boolean would freeze at that run's starting value.
    installTurnDecider(session.agent, BUDGET_STOP_HOOK, () =>
      this._budgetStopRequested ? { action: 'end' } : undefined,
    );
    // PD-28: StartDesign hands the work to the design chat and FinishDesign hands it back, so each ends its turn.
    installTurnDecider(session.agent, DESIGN_TERMINAL_HOOK, (turn) =>
      session.agent.peekQueuedMessages().length === 0 && designTurnEnds(turn) ? { action: "end" } : undefined,
    );
    // PD-29: a design version newer than the plan approval stops the parent after its tool batch, never mid-tool; what the user queued goes first.
    installTurnDecider(session.agent, DESIGN_VERSION_PAUSE_HOOK, () =>
      this.design.pauseOwed(session) && session.agent.peekQueuedMessages().length === 0 ? { action: "end" } : undefined,
    );
    // A user's mode change while the run streams reaches the model at its next step; see plan-mode-change.ts.
    installPlanModeChangeNotice(session.agent, () => this.isPlanMode(), this.planModeStatement);
    // The main panel session honors `damocles.autoCompact` (US-030); pi's compaction flag lives on the
    // shared settings manager, so subagent/team/btw sessions isolate it via their own in-memory manager
    // (see FolderRuntime.createSubagentSession) — they never auto-compact regardless of this toggle.
    this.applyCompactionConfig();
    this.applyCacheWarmingConfig();
    // Before the gate and the checkpoint service below, which read the design role for their folder.
    this.design.recordSeededRole(session);

    const folder = this.requireFolder();
    const sessionId = session.sessionId;
    // A rebind onto the same session (refresh, mode change) keeps what ToolSearch loaded since.
    const newConversation = this.registeredSessionId !== sessionId;
    if (newConversation) {
      this.toolSearchActivated.clear();
      this.pendingRestoredTools.clear();
      // A prompt planned on the conversation left behind commits nothing here (`recordPromptSidecars`).
      this.plannedReferences.clear();
    }
    if (this.registeredSessionId && this.registeredSessionId !== sessionId) {
      this.unregisterFromRuntime(folder, this.registeredSessionId);
      // A replacement session gets a fresh checkpoint driver + rewindable set.
      this.checkpointService?.dispose();
      this.checkpointService = null;
      this.checkpointUserIds.clear();
      this.lastCheckpointBroadcast = -1;
    }
    // Before the first registration, so the release after a throw below unregisters whatever this bind registered.
    this.registeredSessionId = sessionId;
    const described = this.describedAgentTypes.get(session);
    const subagents = this.subagentManager;
    const gate: PanelGateContext = {
      permissionHandler: this.options.permissionHandler,
      isPlanMode: () => this.options.permissionHandler.turnPermissionMode() === "plan",
      ...(this.options.memoryService ? { memoryService: this.options.memoryService } : {}),
      ...(this.options.compassService ? { compassService: this.options.compassService } : {}),
      getSessionModel: () => this.modelValue,
      getSystemPromptEnv: () => this.systemPromptEnv(),
      memoryWorkspace: () => identityFolder(this.cwd),
      getPlanFilePath: () => this.getPlanFilePath(),
      isTeamEnabled: () => this.teamToolEligible(),
      postMessage: (message) => this.emit(message),
      showGateDetails: (toolUseId, metadata) => this.emit({ type: "toolMetadata", toolUseId, metadata }),
      budgetStopRequested: () => this._budgetStopRequested,
      recordAbortSettledCall: (toolCallId) => this.persistAbortSettledCall(sessionId, toolCallId),
      accountBilledByTokens: (provider) => PiRuntime.get().accountBilledByTokens(provider),
      onBeforeSettle: (event) => this.onBeforeSettle(event),
      isMcpReadOnly: (name) => this.mcpClientManager()?.isMcpReadOnly(name) ?? false,
      mcpToolIdentity: (name) => {
        const descriptor = this.mcpClientManager()?.getToolDescriptor(name);
        return descriptor ? { server: descriptor.serverName, tool: descriptor.rawToolName } : undefined;
      },
      ownTool: (name) => ownedByDamocles(session, name),
      toolDefinition: (name) => session.getToolDefinition(name),
      deferrableTools: () => this.deferrableToolsSnapshot(),
      startingRunSignal: () => this.startingSendSignal(),
      mcpResourceReach: (server) => this.mcpResourceReach(server),
      activateDeferredTools: (names) => this.activateDeferredTools(names),
      ...this.checkpointBaselineField(),
      shellCancel: this.shellCancel.forContext(this.noteDeliveryForMain(() => session)),
      worktreeIsolation: () => this.worktreeIsolation(),
      designScope: () => this.design.scope(),
      artifactScope: () => this.artifacts.scope(),
      machine: this.chatMachine(),
      browserFiles: this.browserServedFiles(),
      ...(this.forgeTools ? { forgeTools: this.forgeTools } : {}),
      designPrompt: () => this.design.promptInputs(),
      artifactsPrompt: (branch) => this.artifacts.promptInputs(branch),
      ...(described && subagents ? { agentTypes: () => ({ described, live: subagents.getSpawnableAgents() }) } : {}),
      themeSourceRefusal: (source) => themeSourceRefusal(source, this.themeSourceReach()),
    };
    folder.registerPanel(sessionId, gate);
    this.registeredGate = gate;
    // Register the live rename/tag surface so a mutation from any panel routes here, not to a
    // second file-writer that would fork this session's branch (US-012, cross-panel).
    PiRuntime.get().registerSessionMutator(sessionId, this);
    // On MCP tools-changed, re-apply this session's active set and push fresh MCP status (no manual
    // refresh). `reloadForMcpToolChange` also rebuilds an orphaned-runtime session whose registry never
    // got the new tools (its extension instance is no longer attached); it's a plain refresh otherwise.
    const refreshTools = (): void => {
      this.reloadForMcpToolChange();
      this._mcpStatusListener?.();
    };
    folder.registerActiveToolRefresher(sessionId, refreshTools);
    this.registeredToolRefresher = refreshTools;
    const reapplySettings = (): void => this.reapplyPiSettings();
    folder.registerSettingsReapplier(sessionId, reapplySettings);
    this.registeredSettingsReapplier = reapplySettings;
    const postRuleNotices = (notices: McpRenamedToolRuleNotice[]): void => {
      this.options.onMessage({ type: "mcpRenamedToolRules", notices });
    };
    folder.registerRuleNoticePoster(sessionId, postRuleNotices);
    this.registeredRuleNoticePoster = postRuleNotices;

    // permission_required notifier (US-009): lazy + debounced-per-turn. Fires only when a hook is
    // configured and only at the two genuine approval waits (file/shell), mapping onto the synthetic
    // `permission_required` hook. Re-set per rebind so the captured session's transcript stays current.
    // For a SUBAGENT approval, `info.parentToolUseId` is set but `session_id`/`transcript_path` (and the
    // debounce key) are the primary panel's — the approval surfaces on the primary, and the parent tool-use
    // id identifies the subagent. This is an observe-only notification, so the primary identity is benign.
    this.options.permissionHandler.setPermissionRequiredNotifier((info) => {
      const deps = folder.getHooksDispatchDeps();
      if (!deps.config.hasEntries("permission_required")) return;
      const turnKey = `${sessionId}:${this.currentPromptIndex}`;
      if (this._lastPermissionNotifyKey === turnKey) return;
      this._lastPermissionNotifyKey = turnKey;
      const payload = buildPermissionRequiredPayload(
        { session_id: sessionId, transcript_path: session.sessionManager.getSessionFile() ?? "", cwd: this.cwd },
        {
          message: info.message,
          tool_name: info.toolName,
          input: info.toolInput,
          ...(info.filePath !== undefined ? { file_path: info.filePath } : {}),
          ...(info.command !== undefined ? { command: info.command } : {}),
          ...(info.parentToolUseId !== undefined ? { parentToolUseId: info.parentToolUseId } : {}),
        },
      );
      void dispatchObserveOnly(deps, "permission_required", this.cwd, payload).catch((err) =>
        log("[PiSession] permission_required hook failed: %O", err),
      );
    });

    // Canonical plan reader for the permission layer (ExitPlanMode approval reads the file, not a summary).
    this.options.permissionHandler.setPlanContentResolver(() => this.getPlanContent());

    // Registered before the first turn's message_start. A rebind onto the same session keeps its driver,
    // whose pending turn and queued records belong to that session. `hydrate` re-surfaces the checkpoints
    // already in a resumed/forked tree so they are immediately rewindable. A chat with no project folder, a
    // home-wide one or one in a state folder has no service (`checkpointsOff`, docs/invariants.md "Checkpoints").
    if (this.fileCheckpoints) {
      let checkpointService = this.checkpointService;
      if (checkpointService?.sessionId !== sessionId) {
        checkpointService?.dispose();
        checkpointService = this.createCheckpointService(sessionId);
        this.checkpointService = checkpointService;
      }
      folder.registerCheckpointService(sessionId, checkpointService);
      checkpointService.hydrate(session.sessionManager);
    }
    this.chatReview.schedule();

    // Cancel any dialogs left pending by the previous session, then bind the UI context (US-026).
    this.uiContext.cancelAll();
    void session.bindExtensions({ uiContext: this.uiContext, mode: "rpc" }).catch((err) => log("[PiSession] bindExtensions failed: %O", err));

    // The latest scope, never the creation-time one: a live feed may have arrived before the folder existed.
    if (this.mcpScope) this.applyMcpScope(this.mcpScope);
    // The status source is now this folder; servers already connected under an unchanged scope fire no tools-changed event.
    this._mcpStatusListener?.();
    // A fresh session has no file until pi's first write; its lease is taken here, on the path pi will write.
    this.syncSessionLeases();
    if (newConversation) this.seedRestoredTools(session);
  }

  /**
   * Hold the cross-process lease of every stored session this panel holds (`holdsSession`) and release
   * the rest. Stored sessions are leased by `claimStoredSession` before they are bound; this adds the
   * sessions this panel creates (a fresh session, a fork's branch) and drops what a switch, reset or
   * dispose let go of.
   */
  private syncSessionLeases(): void {
    const held = new Set<string>();
    if (!this._disposed) for (const id of [this.currentSessionId, this.resumeSessionId]) if (id) held.add(id);
    for (const id of sessionLeasesOf(this)) if (!held.has(id)) releaseSessionLease(id, this);
    for (const id of this.lostLeases) if (!held.has(id)) this.lostLeases.delete(id);
    // A switch must not bind a session whose lease this panel let go of (a reset, another target, dispose).
    for (const queued of this.queuedSwitches) if (!held.has(queued.sessionId)) queued.cancelled = true;
    this.stopUnwantedStartRead();
    for (const id of held) if (!this.lostLeases.has(id) && !acquireSessionLease(id, this)) this.onSessionLeaseLost(id);
  }

  onSessionLeaseLost(sessionId: string): void {
    if (!this.holdsSession(sessionId) || this.lostLeases.has(sessionId)) return;
    this.lostLeases.add(sessionId);
    // Recorded on the switch itself: the detach below forgets the loss once its reset lets go of the session.
    for (const queued of this.queuedSwitches) if (queued.sessionId === sessionId) queued.cancelled = true;
    this.stopUnwantedStartRead();
    const session = this.runtime?.session;
    if (session) this.muteIfLeaseLost(session);
    // A panel being disposed is already letting go of the session; a detach would re-register it.
    if (this._disposed) return;
    log("[PiSession] lease on session %s lost; detaching", sessionId);
    void this.options.platform.notifications.warn(l("This conversation was opened in another Damocles window, so this panel closed it."));
    this.detachSession().catch((err) => log("[PiSession] detaching after a lost lease failed: %O", err));
  }

  /**
   * The graceful opposite of a lost lease: this process still holds the lease, so the turn is stopped and
   * every write lands before the lease goes. A detach that fails leaves the old session installed, and this
   * panel's own hold keeps the lease.
   */
  async onSessionReleaseRequested(sessionId: string): Promise<void> {
    // A panel being disposed releases the lease itself, after its teardown appended the last entry.
    if (this._disposed || !this.holdsSession(sessionId) || this.lostLeases.has(sessionId)) return;
    // Joined before anything rebinds, since the reset releases this panel's own hold while the old session can still append.
    const handover: SessionLeaseHolder = {
      // After the reset the panel no longer holds the session, so its own loss handler would not mute the old manager.
      onSessionLeaseLost: (id) => {
        this.lostLeases.add(id);
        const session = this.runtime?.session;
        if (session) this.muteIfLeaseLost(session);
      },
    };
    if (!acquireSessionLease(sessionId, handover, { writer: true })) return;
    log("[PiSession] another process asked for session %s; handing it over", sessionId);
    try {
      await this.startPromise?.catch(() => undefined);
      if (this._disposed || this.lostLeases.has(sessionId)) return;
      // The Stop path, so the stop marker lands in the file while the lease is still held.
      if (this.processingFlag || this.runOf(this.runtime?.session)?.streaming) await this.interrupt();
      else await this.abortPromise;
      if (this._disposed || this.lostLeases.has(sessionId)) return;
      await this.detachSession();
      if (!this.lostLeases.has(sessionId)) {
        void this.options.platform.notifications.warn(l("This conversation was opened in another Damocles window, so this panel closed it."));
      }
    } finally {
      // A dispose under way still appends the aborted turn in its teardown.
      if (this._disposed) await this.disposal?.catch(() => undefined);
      releaseSessionLease(sessionId, handover);
    }
  }

  setPanelToken(token: string | null): void {
    if (this.panelToken === token) return;
    this.panelToken = token;
    refreshSessionLeaseOwners(this);
  }

  sessionLeasePanelToken(): string | null {
    return this.panelToken;
  }

  /** Stop `session`'s manager writing when its lease was lost; pi's SessionManager has no close, so replacing its file writer is the only synchronous way. */
  private muteIfLeaseLost(session: AgentSession): void {
    if (this.lostLeases.has(session.sessionId)) session.sessionManager._persist = () => undefined;
  }

  /** Release every runtime registry entry this panel registered under `sessionId`. */
  private unregisterFromRuntime(folder: FolderRuntime, sessionId: string): void {
    if (this.registeredGate) folder.unregisterPanel(sessionId, this.registeredGate);
    if (this.checkpointService) folder.unregisterCheckpointService(sessionId, this.checkpointService);
    PiRuntime.get().unregisterSessionMutator(sessionId, this);
    if (this.registeredToolRefresher) folder.unregisterActiveToolRefresher(sessionId, this.registeredToolRefresher);
    if (this.registeredRuleNoticePoster) folder.unregisterRuleNoticePoster(sessionId, this.registeredRuleNoticePoster);
    if (this.registeredSettingsReapplier) folder.unregisterSettingsReapplier(sessionId, this.registeredSettingsReapplier);
    this.registeredGate = null;
    this.registeredToolRefresher = null;
    this.registeredRuleNoticePoster = null;
    this.registeredSettingsReapplier = null;
  }

  /**
   * The starting model is the one the chat shows, whether or not it can run, since every send checks it. Only the factory
   * default falls back when it cannot run: to its substitutes, then the first catalog model the user is signed in for,
   * never one of a `pickedOnly` provider. With no model that can run, `desiredModel` stays unset and sends are refused.
   */
  private resolveInitialModel(): void {
    const shown = this.runnableModel(this.modelValue);
    if (shown || !this.modelIsFactoryDefault) {
      this.desiredModel = shown;
      return;
    }
    // An earlier start that failed may have adopted the default; with nothing found below, no model can run.
    this.desiredModel = undefined;
    // Substitutes first: the catalog is ordered by capability, not price, so the walk alone would land on its costliest entry.
    // The walk is the catalog's alone: a model the user added runs only where they chose it.
    const walk = DEFAULT_MODELS.filter((m) => !(m.piProvider !== undefined && providerPickedOnly(m.piProvider))).map((m) => m.value);
    for (const value of [...(MODEL_SUBSTITUTES[this.modelValue] ?? []), ...walk]) {
      const model = this.runnableModel(value);
      if (!model) continue;
      this.desiredModel = model;
      this.modelValue = value;
      this.modelIsFactoryDefault = false;
      return;
    }
  }

  /**
   * The model definitions a chat starts on: the key-backed providers (`CUSTOM_PROVIDER_DEFS`) wired from secrets, then
   * models.json applied again where it changed. Awaited before the model is resolved, since a first prompt would otherwise
   * race it to the wrong provider; the sync is bounded and fail-soft. The providers a timed-out sync left unwired, else undefined.
   */
  private async readModelDefinitions(piRuntime: PiRuntime, span: string): Promise<string[] | undefined> {
    let unreached: string[] | undefined;
    const secrets = this.options.secrets;
    if (secrets) {
      const syncSpan = perfSpan(span);
      const { notWired, timedOut } = await piRuntime.syncCustomProviders((key) => secrets.get(key));
      syncSpan.end({ timedOut });
      if (timedOut) unreached = notWired;
      // a disposed chat queues no runtime-wide reload; its caller refuses it
      if (this._disposed) return unreached;
    }
    await piRuntime.reloadChangedModelsConfig();
    return unreached;
  }

  /** A model value's pi model when it can run with today's credentials and plan, else undefined. */
  private runnableModel(value: string): Model<Api> | undefined {
    const piRuntime = PiRuntime.get();
    const registry = piRuntime.modelLookup;
    if (!registry) return undefined;
    const resolution = resolvePiModel(value, registry, piRuntime.getOpenAIAuthStatus(), this.preferOpenAIApiKey());
    return resolution.authed ? resolution.model : undefined;
  }

  /**
   * pi resumes a session on the model and thinking level its file recorded (sdk.js createAgentSession), which Damocles
   * otherwise overrides by passing the panel's: a recorded catalog model is the one the chat shows and the session is
   * built on, with its level. A retired recorded model continues on its `LEGACY_MODEL_MAP` successor (`recordedModelValue`),
   * unless the user model list still holds it, such as a built-in provider's extra model under that id.
   * A recorded model that cannot run is `runnable: false`, a key provider's one with no key included. Permission mode
   * and YOLO are never restored.
   */
  private recordedSelectionOf(branch: readonly SessionEntry[]): BuiltSelection | undefined {
    const recorded = recordedSelection(branch);
    const piRuntime = PiRuntime.get();
    const userValues = new Set(piRuntime.userModelInfos().map((info) => info.value));
    const value = recorded?.model ? recordedModelValue(recorded.model.provider, recorded.model.modelId, piRuntime.userProviderIds(), userValues) : undefined;
    const registry = piRuntime.modelLookup;
    if (value === undefined || !registry) return undefined;
    const resolution = resolvePiModel(value, registry, piRuntime.getOpenAIAuthStatus(), this.preferOpenAIApiKey());
    return { value, model: resolution.model, thinkingLevel: recorded?.thinkingLevel, runnable: resolution.authed === true && resolution.model !== undefined };
  }

  /** The pi model given to pi for a shown value that cannot run, which every send refuses: its own, else the fallback model's when pi has none. */
  private shownPiModel(value: string): Model<Api> {
    const piRuntime = PiRuntime.get();
    const registry = piRuntime.modelLookup;
    const shown = (candidate: string): Model<Api> | undefined =>
      registry ? resolvePiModel(candidate, registry, piRuntime.getOpenAIAuthStatus(), this.preferOpenAIApiKey()).model : undefined;
    const model = shown(value) ?? shown(DEFAULT_FALLBACK_MODEL);
    if (!model) throw new Error("PiSession: pi's model catalog has no model to give the session");
    return model;
  }

  /** The chat's model and effort become those of the session pi installed, and of no session it only built. */
  private adoptBuiltSelection(session: AgentSession): void {
    const built = this.builtSelections.get(session);
    if (!built) return;
    this.builtSelections.delete(session);
    this.modelIsFactoryDefault = false;
    this.modelValue = built.value;
    this.desiredModel = built.runnable ? built.model : undefined;
    this.options.onRecordedSelection?.(built.value, built.thinkingLevel);
    // Published with the record, so what the panel shows never parts from it.
    this.publishAccountInfo();
    this.publishModel();
  }

  /**
   * Name the chat's model a timed-out provider sync left unable to run, which every send then refuses with a sign-in
   * reason the timeout makes wrong. Fire-and-forget, so the notification never gates startup on an answer.
   *
   * Keyed off `notWired` (configured but not live), never off the absence from `wired`: a provider whose
   * secret the user deleted, or whose key a stored sign-in outranks, appears in NEITHER list, and telling that user we
   * "could not reach" their provider — then offering a reload that cannot help — is a wrong diagnosis.
   */
  private warnProviderUnreached(piRuntime: PiRuntime, notWired: string[]): void {
    const info = this.getModelInfo(this.modelValue);
    if (!info?.piProvider || !notWired.includes(info.piProvider) || this.desiredModel) return;
    // One modal per runtime: every open panel starts its own PiSession against the same PiRuntime, and
    // persistent lock contention would otherwise stack one identical modal per panel.
    if (unreachedWarnedRuntimes.has(piRuntime)) return;
    unreachedWarnedRuntimes.add(piRuntime);

    const message = l("Damocles could not reach {0} in time, so \"{1}\" cannot run yet.", providerDisplayName(info), info.displayName);
    void (async () => {
      const choice = await this.options.platform.notifications.warn(message, [l("Reload Window")]);
      if (choice === 0) await this.options.platform.lifecycle.reload();
    })().catch((err) => log("[PiSession] unreached-provider notification failed: %O", err));
  }

  // ---- messaging ----------------------------------------------------------

  async sendMessage(
    prompt: ContentInput,
    target?: string,
    correlationId?: string,
    userBroadcast?: UserBroadcast,
    onWithdrawn?: () => void,
    ticket?: SendTicket,
  ): Promise<SendOutcome> {
    const outgoing = ticket ? [...this.outgoingSends].find((candidate) => candidate === ticket) : this.claimSend(correlationId, userBroadcast, onWithdrawn, prompt);
    // A ticket the session no longer lists ended, or went back to the composer, before this call.
    if (!outgoing) return !ticket ? "busy" : ticket.signal.aborted ? "withdrawn" : "unsent";
    let outcome: SendOutcome = "unsent";
    try {
      outcome = await this.promptPi(prompt, target, correlationId, userBroadcast, outgoing);
      if (outgoing.withdrawn) outcome = "withdrawn";
      return outcome;
    } finally {
      // a prompt that never committed saves no reference; its numbers stay unused
      if (outcome !== "sent" && correlationId !== undefined) this.plannedReferences.delete(correlationId);
      outgoing.deliver(outcome);
      this.endSend(outgoing);
    }
  }

  beginSend(correlationId: string, userBroadcast: UserBroadcast, onWithdrawn: () => void): SendTicket | null {
    return this.claimSend(correlationId, userBroadcast, onWithdrawn);
  }

  /** The session's one send, from its first step; null while a send, turn or compaction holds it, which the caller answers. */
  private claimSend(correlationId: string | undefined, userBroadcast: UserBroadcast | undefined, onWithdrawn: (() => void) | undefined, prompt?: ContentInput): OutgoingPrompt | null {
    if (this.processingFlag || this.compacting) return null;
    const controller = new AbortController();
    let deliver!: (outcome: SendOutcome) => void;
    const delivered = new Promise<SendOutcome>((resolve) => { deliver = resolve; });
    const outgoing: OutgoingPrompt = {
      signal: controller.signal,
      stop: () => controller.abort(),
      end: () => {
        deliver("unsent");
        this.endSend(outgoing);
      },
      inPi: false,
      accepted: false,
      withdrawn: false,
      delivered,
      deliver,
      claimedAt: Date.now(),
      withdraw: (returnText) => {
        if (outgoing.withdrawn) return;
        outgoing.withdrawn = true;
        returnText();
        onWithdrawn?.();
      },
      returnUnsent: () => outgoing.withdraw(() => this.returnUnsentMessage(correlationId, userBroadcast, prompt)),
    };
    this.outgoingSends.add(outgoing);
    this.currentSend = outgoing;
    this.processingFlag = true;
    return outgoing;
  }

  private endSend(outgoing: OutgoingPrompt): void {
    if (!this.outgoingSends.delete(outgoing) || this.currentSend !== outgoing) return;
    this.currentSend = null;
    this.processingFlag = false;
    // Queued for the run this send would have opened, which never came.
    this.returnHeldInputs();
    this.sendAfterSettle();
  }

  /** Stop every send; one pi holds is left to pi's verdict unless the conversation is `leaving` the screen. */
  private stopSends(leaving: boolean): void {
    this.compactionBeforePi?.abort();
    this.pinStop.abort();
    this.pinStop = new AbortController();
    for (const outgoing of this.outgoingSends) {
      outgoing.stop();
      if (!outgoing.accepted && (!outgoing.inPi || leaving)) outgoing.returnUnsent();
    }
    this.currentSend = null;
    this.processingFlag = false;
  }

  /**
   * The signal of the send pi is starting a run for: pi runs `before_agent_start` before its preflight accepts the prompt,
   * and `stopSends` aborts the send but leaves it in `outgoingSends` until it ends. The oldest one, since pi takes them in order.
   */
  private startingSendSignal(): AbortSignal | undefined {
    for (const outgoing of this.outgoingSends) if (outgoing.inPi && !outgoing.accepted) return outgoing.signal;
    return undefined;
  }

  /** Whether a Stop, a replacement or a disposal overtook `outgoing` before `prompt()`; it already went back to the composer. */
  private sendOvertaken(outgoing: OutgoingPrompt, session: AgentSession): boolean {
    if (!outgoing.signal.aborted && this.runtime?.session === session) return false;
    outgoing.returnUnsent();
    return true;
  }

  /**
   * Whether a send written for `target` may prompt `session`: only the conversation it names. One that names none (a new
   * chat) may prompt only a conversation with nothing stored yet, since the webview hears of every stored one before it
   * shows it (docs/invariants.md, "A send names its conversation").
   */
  private sendsTo(session: AgentSession, target: string | undefined): boolean {
    if (target !== undefined) return session.sessionId === target;
    const file = session.sessionManager.getSessionFile();
    return file === undefined || !existsSync(file);
  }

  /** The queued messages a send of several combined, which each go back to the view that queued them. */
  private partsOf(correlationId: string | undefined): { parts?: QueuedPart[] } {
    return correlationId !== undefined && this.afterSettleSend?.correlationId === correlationId ? { parts: this.afterSettleSend.parts } : {};
  }

  /** Give a send core refused back to the composer, with why; `correlationId` names the echo the transcript drops. */
  private returnPrompt(prompt: ContentInput, userBroadcast: UserBroadcast | undefined, reason: PromptReturnReason, refusal?: Omit<ModelRefusal, "reason">, correlationId?: string): void {
    const content: UserContentBlock[] = userBroadcast ? typedContent(userBroadcast) : typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;
    const detail = refusal?.detail !== undefined ? { detail: refusal.detail } : {};
    const account = refusal?.account !== undefined ? { account: refusal.account } : {};
    const credential = refusal?.credential !== undefined ? { credential: refusal.credential } : {};
    const echo = correlationId !== undefined ? { correlationId } : {};
    this.emit({ type: "promptReturned", content, reason, ...detail, ...account, ...credential, ...echo, ...this.partsOf(correlationId) });
  }

  /**
   * A prompt pi refused before committing its entry goes back to the composer with its echo taken out, and opens settings
   * at the account its card names, as a send `modelRefusal` refuses does. The card, in the dock or the transcript, says why.
   */
  private returnRejectedPrompt(prompt: ContentInput, correlationId: string | undefined, userBroadcast: UserBroadcast | undefined, card: ReturnType<typeof failureCard>): void {
    if (correlationId) this.adapter.withdrawEcho(correlationId);
    const account = card.type === "authFailure" ? card.account : undefined;
    this.returnPrompt(prompt, userBroadcast, "promptRejected", account ? { account } : undefined, correlationId);
    if (account) this.emit({ type: "openSettingsPanel", section: "accounts", account });
  }

  /**
   * The shown model, once it can run with today's credentials, becomes the one pi runs when pi runs another or none (a
   * sign-in since the start, another credential of the same vendor), as a pick would. A pick still being applied goes
   * first and adoption reads the model it left, so the latest pick wins. Null when nothing is to adopt.
   */
  private adoptShownModelIfRunnable(after?: Promise<void>): Promise<void> | null {
    const pending = this.modelSwitch;
    if (pending && pending !== after) return pending.then(() => this.adoptShownModelIfRunnable(pending) ?? undefined);
    const target = this.runnableModel(this.modelValue) ?? this.unjudgedModel(this.modelValue);
    if (!target || (this.desiredModel && samePiModel(this.desiredModel, target))) return null;
    return this.setModel(this.modelValue);
  }

  /** On a daemon's core, whether the pinned (else acting) device's sign-ins or user rules are not known yet, so no model is judged runnable or not. */
  private clientValuesPending(): boolean {
    const remote = this.options.platform.remote;
    return remote !== undefined && clientPending(remote) !== undefined;
  }

  /** A model value's pi model while the device's sign-ins are not known yet, which pi's auth check in a turn judges once they are. */
  private unjudgedModel(value: string): Model<Api> | undefined {
    if (!this.clientValuesPending()) return undefined;
    const piRuntime = PiRuntime.get();
    const registry = piRuntime.modelLookup;
    return registry ? resolvePiModel(value, registry, piRuntime.getOpenAIAuthStatus(), this.preferOpenAIApiKey()).model : undefined;
  }

  /**
   * Why the chat may not start a model call now, or null: the model it shows is checked against today's credentials and
   * plan at every call, so a key removed or a plan narrowed since it was adopted refuses too. With no model runtime (one
   * retired at shutdown) nothing can be checked, so every call is refused.
   */
  private modelRefusal(): ModelRefusal | null {
    const piRuntime = PiRuntime.exists ? PiRuntime.get() : null;
    const registry = piRuntime?.modelLookup;
    if (!piRuntime || !registry) return { reason: "modelSignInRequired" };
    const openai = piRuntime.getOpenAIAuthStatus();
    const resolve = (value: string): ModelResolution => resolvePiModel(value, registry, openai, this.preferOpenAIApiKey());
    const shown = resolve(this.modelValue);
    // the device's own OpenAI grant reads as authed though the credential gate keeps it from such a provider
    const hostOnly = shown.model ? this.hostSignInText(this.modelValue, shown.model.provider) : undefined;
    if (hostOnly) return { reason: "modelUnavailable", detail: hostOnly };
    // while the device's sign-ins are not known yet, pi's auth check in the run waits for them and judges then
    if (shown.model && this.desiredModel && samePiModel(this.desiredModel, shown.model) && (shown.authed || this.clientValuesPending())) return null;
    const unavailable = this.unavailableModel(this.modelValue, shown, openai);
    if (unavailable.placement) return { reason: "modelUnavailable", detail: unavailable.text };
    const account = unavailable.signIn
      ? { account: unavailable.signIn }
      : unavailable.page ? { page: unavailable.page, ...(unavailable.credential ? { credential: unavailable.credential } : {}) } : {};
    if (!this.allModels().some((info) => resolve(info.value).authed) && !this.relaysRunnableModel(piRuntime)) return { reason: "modelSignInRequired", ...account };
    // The factory default is no model the user chose, so a model they can run is picked rather than a sign-in named.
    if (this.modelIsFactoryDefault) return { reason: "modelUnavailable", detail: unavailable.text };
    return { reason: "modelUnavailable", detail: unavailable.text, ...account };
  }

  /**
   * Why no run may start on the chat now, asked by every path that starts one: a send (`promptPi`, with `purpose` `send`) and
   * a design delivery (`delivery`). A finish action holding the worktree (D33), a hand-off in flight (D61), a read-only or
   * superseded chat, design mode off for a design chat or a design's result run (PD-25), and the budget refuse; the model too
   * when `model`, which a caller judges after adopting the shown model. A caller that starts a run awaits
   * `PiRuntime.tokenBillingReady` first, since the budget reads GitHub's billing answer for the current sign-in.
   */
  private runStartRefusal(model: boolean, purpose: "send" | "delivery"): RunStartRefusal | undefined {
    if (this.worktree.finishing() !== undefined) return { kind: "worktreeFinishing" };
    if (this.worktree.moving()) return { kind: "moving" };
    const readOnly = this.readOnlyRefusal() ?? this.design.sendRefusal(purpose);
    if (readOnly) return { kind: "readOnly", text: readOnly };
    const refusal = model ? this.modelRefusal() : null;
    if (refusal) return { kind: "model", refusal };
    // US-008: a session past the hard limit starts no run, which would stop at once.
    const budgetLimit = this.budgetLimitForEnforcement();
    if (budgetLimit !== null && this.cumulativeCostUsd() >= budgetLimit) return { kind: "budget", limit: budgetLimit };
    return undefined;
  }

  /** Tells the sending view why `runStartRefusal` refused its send, and gives the message back where it is the user's to fix. */
  private refuseSend(refusal: RunStartRefusal, prompt: ContentInput, userBroadcast: UserBroadcast | undefined, correlationId: string | undefined): SendOutcome {
    switch (refusal.kind) {
      case "worktreeFinishing":
        this.emit({ type: "processing", isProcessing: false });
        this.returnPrompt(prompt, userBroadcast, "worktreeFinishing", undefined, correlationId);
        break;
      case "moving":
        this.emit({ type: "error", message: l("This chat is moving to another folder. Send again when the move ends.") });
        this.returnUnsentMessage(correlationId, userBroadcast, prompt);
        break;
      case "readOnly":
        this.emit({ type: "error", message: refusal.text });
        this.returnUnsentMessage(correlationId, userBroadcast, prompt);
        break;
      case "model":
        this.emit({ type: "processing", isProcessing: false });
        this.refuseForModel(prompt, userBroadcast, refusal.refusal, correlationId);
        break;
      case "budget":
        this.emit({ type: "budgetExceeded", finalSpend: this.cumulativeCostUsd(), limit: refusal.limit });
        this.emit({ type: "processing", isProcessing: false });
        break;
    }
    return "unsent";
  }

  /** A refused model call goes back to the composer and opens where the user fixes it: a provider's sign-in, Models & accounts, or the chat's model. */
  private refuseForModel(prompt: ContentInput, userBroadcast: UserBroadcast | undefined, refusal: ModelRefusal, correlationId?: string): void {
    this.returnPrompt(prompt, userBroadcast, refusal.reason, refusal, correlationId);
    this.openSettingsAt(refusal);
  }

  private openSettingsAt(refusal: ModelRefusal): void {
    if (refusal.account) this.emit({ type: "openSettingsPanel", section: "accounts", account: refusal.account });
    else if (refusal.page) this.emit({ type: "openSettingsPanel", section: "accounts", subPage: refusal.page });
    else this.emit({ type: "openSettingsPanel", section: refusal.reason === "modelSignInRequired" ? "accounts" : "chat" });
  }

  private async promptPi(
    prompt: ContentInput,
    target: string | undefined,
    correlationId: string | undefined,
    userBroadcast: UserBroadcast | undefined,
    outgoing: OutgoingPrompt,
  ): Promise<SendOutcome> {
    // Waits for any in-flight session replacement so we prompt the FRESH session, not the old one that
    // is still tearing down (its teardown aborts its run and disposes it). Drives the plan
    // "clear context & start fresh" flow, which calls clear() then sendMessage() synchronously.
    try {
      await this.ensureStarted();
      if (this.resetPromise) await this.afterReplacements();
    } catch (err) {
      this.emit({ type: "error", message: failureNotice(err, (detail) => l("pi failed to start: {0}", detail)) });
      return "unsent";
    }
    // A model picked before this send is the one the turn runs on and the composer shows.
    if (this.modelSwitch) await this.modelSwitch;
    // Likewise wait for an in-flight abort (interrupt/cancel) to fully wind the prior turn down before
    // starting a new one. ESC during a long tool (e.g. browser open) keeps pi streaming until the tool
    // returns; a sendMessage that arrived in that window would otherwise queue as a follow-up into the
    // stopped run, which ends without running it. Tools honor the abort signal, so this resolves promptly rather than blocking.
    if (this.abortPromise) {
      await this.abortPromise;
    }
    // A prompt a Stop left in pi's hands settles first, unless another run streams: on an idle session both would race
    // to open a run, and the second would join the first's start, which is refused.
    const stoppedInPi = this.promptInPi;
    if (stoppedInPi && stoppedInPi.session === this.runtime?.session && (stoppedInPi.openedRun || !this.runOf(stoppedInPi.session)?.streaming)) {
      await stoppedInPi.settled;
    }
    const settling = this.runtime ? this.piSettling(this.runtime.session, outgoing.signal) : null;
    if (settling) await settling;
    // A reload in flight rebuilds the runtime across awaits, so this turn prompts only after it.
    while (this.mcpReloadPromise) await this.mcpReloadPromise;
    // Flush a deferred MCP reload (a connect that arrived mid-turn on an orphaned session): the prior
    // turn has settled, so rebuild now — awaited so this turn prompts against the rebuilt session.
    if (this.mcpReloadPendingAfterTurn) {
      await this.runMcpReload(outgoing);
    }
    // `runStartRefusal` below reads the link this finds (PD-36).
    if (this.design.role()) await this.design.readLink();
    // and its budget check reads GitHub's billing answer for the current sign-in
    await PiRuntime.get().tokenBillingReady();
    const session = this.runtime?.session;
    if (!session) {
      this.emit({ type: "error", message: l("Failed to initialize the chat") });
      return "unsent";
    }
    if (this.sendOvertaken(outgoing, session)) return "withdrawn";
    // After every wait above; from here on `sendOvertaken` keeps the send on this session.
    if (!this.sendsTo(session, target)) {
      this.emit({ type: "processing", isProcessing: false });
      this.returnPrompt(prompt, userBroadcast, "conversationChanged", undefined, correlationId);
      return "unsent";
    }
    let text = extractText(prompt);
    // An extension command commits no user entry, so its echo is injected like every other row that
    // names no prompt, and the next real prompt keeps the index it would have had.
    const isPrompt = !isExtensionCommand(session, text);
    // Before any wait or write below; the model is judged once its own waits ran, and the rest again after the last wait.
    const refused = this.runStartRefusal(false, "send");
    if (refused) return this.refuseSend(refused, prompt, userBroadcast, correlationId);
    if (isPrompt) {
      const adopting = this.adoptShownModelIfRunnable();
      if (adopting) {
        await adopting;
        if (this.sendOvertaken(outgoing, session)) return "withdrawn";
      }
      const refusal = this.runStartRefusal(true, "send");
      if (refusal) return this.refuseSend(refusal, prompt, userBroadcast, correlationId);
    }
    // An extension command opens no run, and a prompt pi queues joins one already declared.
    if (isPrompt && !this.runOf(session)?.streaming) {
      try {
        await this.waitForAlwaysLoadedMcp(session.sessionId, outgoing.signal);
      } catch (err) {
        log("[PiSession] Always-loaded MCP wait failed; sending without it: %O", err);
      }
      if (this.sendOvertaken(outgoing, session)) return "withdrawn";
    }
    // The model must read where the chat works before the prompt that follows a hand-off.
    try {
      await this.deliverWorkingFolderNote();
    } catch (err) {
      log("[PiSession] the working-folder note was not delivered: %O", err);
      if (this.sendOvertaken(outgoing, session)) return "withdrawn";
      this.emit({ type: "error", message: l("Damocles could not tell the agent where this chat now works: {0}", errorTextOf(err)) });
      this.returnUnsentMessage(correlationId, userBroadcast, prompt);
      return "unsent";
    }

    // Before `beginTurn`: neither message's message_start may be read as this turn's user entry. Results
    // go first, so the notice skips every agent they delivered. Both introduce a user message, which a
    // refused prompt or an extension command never commits.
    if (isPrompt && (await this.deliverUndeliveredResults(session))) {
      await this.reconcileInterruptionsIfPending(session);
    }
    // PD-27: a design result or brief the branch lacks lands ahead of the prompt, which starts the run.
    if (isPrompt) await this.design.reconcile("prompt");
    // PD-40: the design chat's outside images are numbered before the echo, which names them, and saved once the prompt commits.
    if (isPrompt && correlationId && userBroadcast?.contentBlocks) {
      const references = await this.planDesignReferences(session, correlationId, userBroadcast);
      userBroadcast = references.broadcast;
      // the model reads which reference each image is; the transcript shows the typed text (the original-input sidecar)
      if (references.note) text = `${text}\n\n${references.note}`;
    }
    // Only the UserPromptSubmit hook and a settle wait await between this check and `prompt()`, and each checks again after it: past `prompt()` a Stop returns the message at pi's verdict instead.
    if (this.sendOvertaken(outgoing, session)) return "withdrawn";
    // After the last wait: a finish action (D33) holds the chat's worktree only while the chat is idle, which `beginTurn` ends.
    // The model was judged once its adoption above settled.
    const late = this.runStartRefusal(false, "send");
    if (late) return this.refuseSend(late, prompt, userBroadcast, correlationId);
    // A turn run on the committed model means the user went on without the model that asked for sign-in.
    this.dropPendingOpenAIPick();
    // Capture the session's first real user message for the deterministic plan path. The
    // branch doesn't yet hold this prompt when `before_agent_start` builds the plan-mode system prompt on
    // the first turn, so `getPlanFilePath` falls back to this. Prefer the user's ORIGINAL typed text
    // (`userBroadcast.content`) over the expanded `prompt` so the slug matches the branch-derived value
    // `extractFirstUserMessage` later returns (which resolves the same original via the sidecar). Otherwise
    // a slash-command/skill first message would slug the expansion now and the original later, splitting
    // the session across two plan files. Drops `<…>`-prefixed synthetic prompts; being a pre-branch
    // fallback, it self-heals to the branch-derived value once a qualifying message lands.
    if (this._firstUserMessage === null) {
      const text = userBroadcast?.content ?? piMessageText(prompt);
      if (text && !text.trimStart().startsWith("<")) this._firstUserMessage = text;
    }

    if (isPrompt) {
      // Derived from the branch this prompt extends, by the rule the history loader stamps with, so the
      // live index and every record keyed by it match what a reload shows.
      this.inFlightPromptIndex = nextPromptIndex(session.sessionManager.getBranch());
    }
    // A clear can replace the session before the turn settles; the turn's memory candidate stays with this conversation.
    const remote = this.options.platform.remote;
    const turnClient = remote ? currentPin(remote).clientId : undefined;
    const candidateKey: MemoryCandidateKey = { sessionId: session.sessionId, promptIndex: this.currentPromptIndex, ...(turnClient !== undefined ? { clientId: turnClient } : {}) };

    const echo: UserEcho | undefined = userBroadcast && correlationId
      ? {
          message: {
            type: "userMessage",
            content: userBroadcast.content,
            ...(userBroadcast.contentBlocks ? { contentBlocks: userBroadcast.contentBlocks } : {}),
            ...(userBroadcast.terminalAttachments ? { terminalAttachments: userBroadcast.terminalAttachments } : {}),
            ...(userBroadcast.designMarkup ? { designMarkup: userBroadcast.designMarkup } : {}),
            ...(userBroadcast.designReferences ? { designReferences: userBroadcast.designReferences } : {}),
            correlationId,
            promptIndex: this.currentPromptIndex,
            ...(isPrompt ? {} : { isInjected: true, isCommandEcho: true }),
          },
          text: null,
        }
      : undefined;

    this._aborting = false;
    this._budgetStopRequested = false;
    this.adapter.beginTurn(correlationId, echo, outgoing.claimedAt);

    // After `beginTurn`, which makes the chat busy, so no finish action (D33) starts while the hook runs.
    const hooks = isPrompt ? this.promptHooks() : undefined;
    // Owed only to the request pi delivers this prompt in, so it lives with this send and nowhere else.
    let hookContext: string | undefined;
    const withdrawnAfterTurnBegan = (): SendOutcome => {
      // A send claimed after the Stop or replacement owns the turn state now.
      if (this.currentSend === outgoing || this.currentSend === null) {
        this.inFlightPromptIndex = null;
        this.setTurnState("idle", { kind: "cancelled" });
      }
      return "withdrawn";
    };
    if (hooks) {
      const verdict = await this.judgePrompt(session, hooks, userBroadcast?.content ?? text, outgoing.signal);
      if (this.sendOvertaken(outgoing, session)) return withdrawnAfterTurnBegan();
      if (verdict && !this.admitPromptVerdict(session, verdict)) {
        // Like pi's `handled` verdict: no run, and what was queued meanwhile is screened for a run of its own.
        this.releaseHeldInputs();
        this.inFlightPromptIndex = null;
        this.adapter.endTurnWithoutAgentRun();
        return "unsent";
      }
      hookContext = verdict?.additionalContext;
    }
    // A run that streamed at the settle wait above can reach its `agent_settled` handlers while the steps since awaited, and pi defers a prompt made then (agent-session.js:1740-1742 in pi-coding-agent 1.10.0).
    for (let settling = this.piSettling(session, outgoing.signal); settling; settling = this.piSettling(session, outgoing.signal)) await settling;
    if (this.sendOvertaken(outgoing, session)) return withdrawnAfterTurnBegan();

    // Refresh the auto-compaction reserve against the current model's window before the turn, so the
    // configured trigger percent holds even after a model switch or a settings save() (US-030).
    this.refreshCompactionReserve();

    const images = extractImages(prompt);
    // Reaches the turn lifecycle only when no pi event already settled the turn.
    let outcome: TurnOutcome = { kind: "completed" };
    // How pi dispatched the prompt, once it accepted it.
    let accepted: PromptDisposition | null = null;
    // The prompt's own entry is the earliest point its turn's checkpoint baseline can start.
    const committed = watchPromptEntry(session, (entry) => {
      outgoing.deliver("sent");
      if (userBroadcast) this.recordPromptSidecars(session, entry, userBroadcast, images.length, correlationId);
      const service = this.checkpointService;
      if (service?.sessionId === session.sessionId) service.startTurn(session.sessionManager, entry.id, entry.text);
      // With no file checkpoints the conversation can still be forked from any prompt.
      if (!this.fileCheckpoints && this.runtime?.session === session) this.addCheckpoint(entry.id);
    });
    this.promptEntry = committed;
    let settle!: () => void;
    const inPi = { session, settled: new Promise<void>((resolve) => { settle = resolve; }), openedRun: false };
    this.promptInPi = inPi;
    outgoing.inPi = true;
    try {
      // `isStreaming` covers a run's retry and auto-compaction windows, where a prompt queues as a follow-up.
      const ran = await this.pinned(() => promptRefusable(session, text, {
        ...(images.length > 0 ? { images } : {}),
        ...(this.runOf(session)?.streaming ? { streamingBehavior: "followUp" as const } : {}),
        preflightResult: (disposition) => {
          // Overtaken while pi held it: nothing of it is written, so it goes back whole.
          if (disposition === "started" && (outgoing.signal.aborted || this.runtime?.session !== session)) {
            outcome = { kind: "cancelled" };
            outgoing.returnUnsent();
            throw this.refuseRun(session);
          }
          accepted = disposition;
          outgoing.accepted = true;
          // A thinking level change is a session entry, so only an accepted send writes it; pi reads the level when the run's request is built.
          if (disposition !== "handled") session.setThinkingLevel(this.resolveThinkingLevel());
          committed.preflightResult(disposition);
          if (this.currentSend === outgoing) this.releaseHeldInputs();
          if (disposition === "started") {
            inPi.openedRun = true;
            this.runStarted(session);
            this.steerRunStartContext(session, hookContext);
          }
          if (disposition === "queued") {
            outgoing.deliver("sent");
            const queued = this.queuedPrompts.add(session, images, hookContext, {
              onCommitted: (entry) => {
                if (userBroadcast) this.recordPromptSidecars(session, entry, userBroadcast, images.length, correlationId);
              },
              onWithdrawn: () => {
                // a prompt that never commits saves no reference, and its numbers stay unused
                if (correlationId !== undefined) this.plannedReferences.delete(correlationId);
                outgoing.withdraw(() => {
                  if (!correlationId || !userBroadcast) return;
                  this.giveBack([typedContent(userBroadcast)], () => this.emit({ type: "queueCancelled", messageId: correlationId, returnToInput: true }));
                });
              },
              onRefused: (returnRefused) => {
                if (correlationId !== undefined) this.plannedReferences.delete(correlationId);
                outgoing.withdraw(() => returnRefused(prompt, userBroadcast, correlationId));
              },
            });
            // A stop or a replacement can land while pi runs the input handlers, and that run delivers nothing more.
            if (this.runStopped() || this.runtime?.session !== session) {
              this.dropQueue(session);
            } else if (outgoing.signal.aborted) {
              // The stop has wound down and pi queued the prompt into a newer run, which keeps everything else.
              if (queued) {
                this.queuedPrompts.withdrawOne(queued);
                this.takeBackQueued(session, queued.text);
              }
            } else {
              this.queueHookContext(session, hookContext, "followUp");
            }
          }
        },
      }));
      if (!ran) return "withdrawn";
      // An extension command (`/todos`) opens no run, so no pi event ends its turn; `prompt()` resolves once a run settled.
      if (this.currentSend === outgoing && !this._aborting && !this.runOf(session)?.streaming && !this.adapter.observedAgentRun()) {
        this.adapter.endTurnWithoutAgentRun();
      }
      const entry = committed.entry();
      // The turn completed (prompt resolves once the run has settled). After the first real turn, auto-title the
      // session (US-012). Fire-and-forget so it never blocks the next interaction.
      void this.maybeGenerateTitle();
      // Record the completed exchange as a memory extraction candidate so the consolidation passes have
      // something to extract from (and the idle timer arms). Symmetric with the harvesters above.
      if (userBroadcast && entry) this.enqueueMemoryCandidate(session, entry.id, candidateKey);
    } catch (err) {
      if (accepted === null && outgoing.signal.aborted) {
        // pi refused a prompt a Stop had left to its verdict, so nothing committed it.
        log("[PiSession] a stopped prompt was refused by pi: %O", err);
        outcome = { kind: "cancelled" };
        outgoing.returnUnsent();
      } else if (this._aborting) {
        // A user abort rejects prompt(); interrupt()/cancel() already emitted sessionCancelled + idle,
        // so swallow the rejection here rather than stacking a spurious error card on top of it.
        outcome = { kind: "cancelled" };
        log("[PiSession] prompt aborted by user");
      } else {
        log("[PiSession] prompt failed: %O", err);
        const message = err instanceof Error ? err.message : String(err);
        const card = failureCard(session.model?.provider, session.model?.id, message);
        outcome = turnOutcomeOfError(failureText(session.model?.provider, session.model?.id, message));
        this.emit(card);
        this.emit({ type: "processing", isProcessing: false });
        // Nothing stores a prompt pi refused before committing its entry, such as one whose credential went after `modelRefusal`.
        if (accepted !== "queued" && committed.entry() === null) this.returnRejectedPrompt(prompt, correlationId, userBroadcast, card);
      }
    } finally {
      committed.dispose();
      if (this.promptEntry === committed) this.promptEntry = null;
      if (this.promptInPi === inPi) this.promptInPi = null;
      // A send claimed after a Stop or replacement let go of this one owns the turn state now.
      if (this.currentSend === outgoing || this.currentSend === null) {
        this.inFlightPromptIndex = null;
        // A rejection that never reached an agent run emits no pi event, so without this the lifecycle would stay `running`.
        this.setTurnState("idle", outcome);
        this._aborting = false;
        this._budgetStopRequested = false;
      }
      settle();
    }
    return accepted === "queued" || committed.entry() !== null ? "sent" : "unsent";
  }

  async resolveSlashInvocation(text: string): Promise<SlashInvocation> {
    await this.ensureStarted().catch(() => undefined);
    const session = this.runtime?.session;
    const pi = getPiCodingAgent();
    return session && pi ? resolveSlashInvocation(session, text, pi.stripFrontmatter) : { kind: "text" };
  }

  async hasPromptTemplate(name: string): Promise<boolean> {
    await this.ensureStarted().catch(() => undefined);
    return this.runtime?.session.resourceLoader.getPrompts().prompts.some((prompt) => prompt.name === name) ?? false;
  }

  /** pi opened a run on `session` and dropped the restored names that did not register (agent-session.js:1552-1554 in pi-coding-agent 1.10.0), so this panel drops them too. */
  private runStarted(session: AgentSession): void {
    if (this.runtime?.session !== session) return;
    this.pendingRestoredTools.clear();
    this.commitShownModel();
    this.reportConfiguredProviders();
  }

  /**
   * On a daemon's core, the providers this chat's configuration names, read as the run's pinned client: the Memory judge's
   * and the Background model's, every subagent profile's and, while teams are on, every team role's; sorted, each once.
   */
  private reportConfiguredProviders(): void {
    const remote = this.options.platform.remote;
    const panelId = this.options.panelId;
    if (!remote || panelId === undefined) return;
    const piRuntime = PiRuntime.get();
    const modelRuntime = piRuntime.modelRuntime;
    if (!piRuntime.modelLookup || !modelRuntime) return;
    const providers = new Set(piRuntime.subCallProviders());
    // one read of the enabledModels allowlist serves every profile
    const scope = resolveEnabledModels(readEnabledModels(this.cwd), modelRuntime);
    for (const config of this.agentRegistry?.getAvailableConfigs() ?? []) {
      const model = this.resolveSubagentModel(config, () => scope).model;
      if (model) providers.add(model.provider);
    }
    if (this.isTeamEnabled()) {
      const deps = this.teamModelDeps();
      for (const role of Object.keys(deps.roleSettings) as TeamRole[]) {
        const model = resolveRoleModel(role, deps).model;
        if (model) providers.add(model.provider);
      }
    }
    const sorted = [...providers].sort();
    const key = sorted.join("\n");
    if (key === this.reportedConfiguredProviders) return;
    this.reportedConfiguredProviders = key;
    remote.runConfiguredProviders(panelId, sorted);
  }

  /** A shown factory default that a run or a compaction uses is committed, so the panel holds it; every run-opening path checked the model first. */
  private commitShownModel(): void {
    if (!this.modelIsFactoryDefault || !this.desiredModel) return;
    this.modelIsFactoryDefault = false;
    this.publishModel();
  }

  /**
   * The error to throw from `preflightResult('started')` of a message a Stop or a replacement overtook while pi held it, which
   * refuses its run (patches/README.md, prestart-throw). pi keeps what joined that run's start queued for the next run, so it is dropped.
   */
  private refuseRun(session: AgentSession): RunRefused {
    this.dropQueue(session);
    return new RunRefused();
  }

  /** The folder's hooks, when a UserPromptSubmit hook is configured. */
  private promptHooks(): DispatchDeps | undefined {
    const deps = this.folder?.getHooksDispatchDeps();
    return deps?.config.hasEntries("input") ? deps : undefined;
  }

  /** The UserPromptSubmit hooks' verdict on `prompt`, the text the user typed; null once `signal` cancelled them. */
  private judgePrompt(session: AgentSession, hooks: DispatchDeps, prompt: string, signal?: AbortSignal): Promise<InputHookResult | null> {
    const common = { session_id: session.sessionId, transcript_path: session.sessionManager.getSessionFile() ?? "", cwd: session.sessionManager.getCwd() };
    return dispatchInput(hooks, { common, prompt }, signal);
  }

  /** Shows a verdict and, unless it blocks, applies its title; false on a block. Its context is the caller's to carry with the message. */
  private admitPromptVerdict(session: AgentSession, verdict: InputHookResult): boolean {
    postUserPromptVerdict((message) => this.emit(message), verdict);
    if (verdict.block) return false;
    if (verdict.sessionTitle) {
      PiRuntime.get().renameSession(session.sessionId, session.sessionManager.getCwd(), verdict.sessionTitle).catch((err) =>
        log("[Hooks] sessionTitle rename failed: %O", err),
      );
    }
    return true;
  }

  /**
   * Queues a message's UserPromptSubmit context right behind the message pi just accepted, so pi drains both into one
   * request: call it from that message's `preflightResult`, `steer` for a run it opens or a steer, `followUp` for a follow-up
   * (docs/invariants.md, "A UserPromptSubmit hook runs before pi").
   */
  private queueHookContext(session: AgentSession, context: string | undefined, deliverAs: "steer" | "followUp"): void {
    if (!context) return;
    session
      .sendCustomMessage({ customType: HOOK_CONTEXT_CUSTOM_TYPE, content: context, display: false }, { deliverAs })
      .catch((err) => log("[PiSession] queueing UserPromptSubmit context failed: %O", err));
  }

  /** `queueHookContext` for the prompt a run opens with, from its `started`: the run's first drain takes it (agent-loop.js:90 in pi-agent-core 1.10.0). */
  private steerRunStartContext(session: AgentSession, context: string | undefined): void {
    if (!context) return;
    this.queueHookContext(session, context, "steer");
    // pi enqueued it synchronously; with steers pending, `peekQueuedMessages()` lists the whole steering queue, newest last, only under steering mode `all` (`withSettingsPolicy`).
    const held = this.heldRunStartContexts(session);
    const message = held.at(-1);
    if (message) this.runStartContexts.push({ session, message });
  }

  /** Forgets every run-start context pi no longer holds on `session`, and returns pi's queued messages. */
  private heldRunStartContexts(session: AgentSession): AgentMessage[] {
    const held = session.agent.peekQueuedMessages();
    this.runStartContexts = this.runStartContexts.filter((context) => context.session === session && held.includes(context.message));
    return held;
  }

  /** `clearQueue()` for a pass that puts pi's queue back, keeping each run-start context pi has not drained yet in its place ahead of the rest. */
  private clearQueueForPutBack(session: AgentSession): { steering: string[]; followUp: string[] } {
    this.heldRunStartContexts(session);
    const cleared = session.clearQueue();
    for (const input of this.designSteers) input.steered = false;
    for (const { message } of this.runStartContexts) session.agent.steer(message);
    return cleared;
  }

  /** Let the messages queued while `currentSend` was on its way steer into the run pi now has. */
  private releaseHeldInputs(): void {
    if (this.heldInputs.length === 0) return;
    this.screeningInputs.push(...this.heldInputs);
    this.heldInputs = [];
    // Not inside pi's `preflightResult`: a re-steer clears pi's queue.
    queueMicrotask(() => this.screenQueuedInputs());
  }

  /** A design prompt among them never returns to the composer: it waits for the chat to settle and goes as its own prompt. */
  private returnHeldInputs(): void {
    const held = this.heldInputs;
    this.heldInputs = [];
    for (const input of held) {
      if (input.design) this.settleInputs.push({ kind: "design", pending: input.design });
      else this.emit({ type: "queueCancelled", messageId: input.id, returnToInput: true });
    }
  }

  /** Ends every wait for the user's next message (`userInput`): pi queued one as a steer. */
  private userInputArrived(): void {
    for (const waiter of [...this.userInputWaiters]) waiter();
  }

  /** A message cancelled or orphaned before its turn started never reached the model, so it goes back
   *  to the composer. */
  private returnUnsentMessage(correlationId: string | undefined, userBroadcast: UserBroadcast | undefined, prompt?: ContentInput): void {
    // A send core wrote has no broadcast; the plan's fresh start shows its echo from `sessionCleared.pendingMessage`.
    const shown = userBroadcast ?? (prompt === undefined ? undefined : typeof prompt === "string" ? { content: prompt } : { content: extractText(prompt), contentBlocks: prompt });
    const { parts } = this.partsOf(correlationId);
    const typed = correlationId && shown ? parts?.map((part) => part.content) ?? [typedContent(shown)] : [];
    this.giveBack(typed, () => {
      log("[PiSession] message not sent: cancelled or session replaced before its turn started");
      this.emit({ type: "processing", isProcessing: false });
      if (!correlationId || !shown) return;
      this.adapter.withdrawEcho(correlationId);
      this.emit({
        type: "interruptRecovery",
        correlationId,
        promptContent: shown.content,
        ...(shown.contentBlocks ? { contentBlocks: shown.contentBlocks } : {}),
        ...(parts ? { parts } : {}),
      });
    });
  }

  /** Gives messages no run delivers back to the composer through `tell`; while `keepUndelivered` runs, keeps what the user typed instead. */
  private giveBack(typed: readonly UserContentBlock[][], tell: () => void): void {
    if (this.keptQueue) this.keptQueue.push(...typed);
    else tell();
  }

  /**
   * Append one hidden results message for background results no turn delivered: live records on every
   * prompt, agent files after a stored session is bound until a scan reads every candidate. Never throws.
   * Resolves false when live results may still be owed, so the interruption notice must not run yet.
   */
  private async deliverUndeliveredResults(session: AgentSession): Promise<boolean> {
    const mgr = this.subagentManager;
    const scanFiles = this.undeliveredScanPending;
    const retryNotice = (): void =>
      this.emit({
        type: "notification",
        message: l("Could not deliver the results of finished background subagents; they will be retried with your next message."),
        notificationType: "warning",
      });
    let cold: UndeliveredFileResult[] = [];
    let scanComplete = false;
    if (scanFiles) {
      try {
        const scan = await collectUndeliveredFromFiles({
          branch: session.sessionManager.getBranch(),
          subagentDir: subagentsDir(piSessionDirOf(this.cwd, session.sessionId), session.sessionId),
          isLive: (id) => mgr?.getRecord(id) !== undefined,
        });
        cold = scan.results;
        scanComplete = !scan.incomplete;
      } catch (err) {
        log("[PiSession] scanning agent files for undelivered subagent results failed: %O", err);
      }
      if (!scanComplete) retryNotice();
    }
    let refused = false;
    try {
      await deliverUndeliveredResults({
        live: mgr?.deliverableLive() ?? [],
        cold,
        delivered: () => deliveredBackgroundResults(subagentBranchIndex(session.sessionManager.getBranch())),
        send: async (message) => {
          // A replaced session's file may already be deleted, and an append would recreate it header-less.
          // A streaming session defers the message to its settle, after that settle's keep-alive read D.
          if (this.runtime?.session !== session || this.runOf(session)?.streaming) {
            refused = true;
            return false;
          }
          await session.sendCustomMessage(message, { triggerTurn: false });
          return true;
        },
      });
    } catch (err) {
      log("[PiSession] delivering undelivered subagent results failed: %O", err);
      retryNotice();
      return false;
    }
    if (refused) return false;
    if (scanComplete && this.runtime?.session === session) this.undeliveredScanPending = false;
    return true;
  }

  /** Append the hidden interruption notice when one is pending. Never throws. */
  private async reconcileInterruptionsIfPending(session: AgentSession): Promise<void> {
    if (!this.interruptionCheckPending) return;
    // Cleared before collecting, so a request made while it runs is kept; a team it could not decide yet sets it again.
    this.interruptionCheckPending = false;
    try {
      const { retry } = await reconcileInterruptions({
        branch: session.sessionManager.getBranch(),
        subagentDir: subagentsDir(piSessionDirOf(this.cwd, session.sessionId), session.sessionId),
        liveSubagent: (id) => this.subagentManager?.liveStatus(id),
        teamStop: (teamId) => teamInterruptionCause(this.cwd, session.sessionId, teamId),
        // A replaced session's file may already be deleted, and an append would recreate it header-less.
        send: async (message) => {
          if (this.runtime?.session !== session) return;
          await session.sendCustomMessage(message, { triggerTurn: false });
        },
      });
      if (retry) this.interruptionCheckPending = true;
    } catch (err) {
      log("[PiSession] interruption notice failed: %O", err);
      this.emit({
        type: "notification",
        message: l("Could not record which agents were interrupted; the model will not be told it can resume them."),
        notificationType: "warning",
      });
    }
  }

  /**
   * Queue a mid-turn message. All messages queued before the next agent boundary are combined into ONE
   * steer (US): screened by pi's input handlers once (`screenQueuedInputs`), then held in
   * `queuedInputs` and re-steered as a single combined prompt each time one is admitted
   * (clearing the prior steer so pi holds exactly one). pi injects the combined prompt at its next turn
   * boundary, redirecting the agent mid-task. Returns 'queued' so the webview shows a pending chip per
   * message; the chips collapse into the combined message once the adapter sees pi deliver it.
   */
  queueInput(content: ContentInput, messageId?: string, typed?: string, target?: string): QueueDisposition {
    const session = this.runtime?.session;
    const run = this.runOf(session);
    if (!session) return "noRuntime";
    // Refused after a budget stop too, even though the run is still streaming: pi's settle boundary
    // continues on a non-empty queue whatever the decider answers, so accepting one bills a round trip
    // past a hard limit (the same hazard `stopForBudget` flushes the existing queue for).
    if (this._budgetStopRequested) return "budgetStopped";
    // Gate on pi's own run state, not `processingFlag`: the two can momentarily disagree. A send on its way to pi holds the
    // message for the run it opens.
    const holding = this.currentSend !== null && !this.currentSend.accepted;
    // A stopped run delivers nothing more and a run being refused opens none, though pi still counts either as busy; only a
    // send made after the Stop holds a message, for the run it opens.
    if (this.runStopped() && !holding) return "runEnded";
    if (!(run?.mayQueue || holding)) return "runEnded";
    if (!this.sendsTo(session, target)) return "otherConversation";
    const input: QueuedInput = {
      id: messageId ?? `queue-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      text: extractText(content),
      images: extractImages(content),
      content,
      ...(typed !== undefined ? { typed } : {}),
    };
    const settleInput: SettleInput = { kind: "typed", input, target: session.sessionId };
    // Behind what the user sent earlier that waits for a settle.
    if (this.settleInputs.length > 0) {
      this.settleInputs.push(settleInput);
      this.sendAfterSettle();
      return "queued";
    }
    // Behind every message held before it, even once pi counts the run as starting.
    if (holding && (!run?.streaming || this.heldInputs.length > 0)) {
      this.heldInputs.push(input);
      return "queued";
    }
    // The run it was typed in has ended, so it is a send of its own once pi settled that run; behind messages queued for
    // that run it joins their pass instead (`resteerOnce` waits for the same settle).
    if (run?.settling === true && !this.passPending()) {
      this.settleInputs.push(settleInput);
      this.sendAfterSettle();
      return "queued";
    }
    this.screeningInputs.push(input);
    this.screenQueuedInputs();
    return "queued";
  }

  /** While pi settles a run: a re-steer pass will put back what was queued for that run, which a later message joins. */
  private passPending(): boolean {
    return this.screeningInputs.length > 0 || this.queuedInputs.length > 0 || this.designSteers.length > 0 || this.resteerRunning;
  }

  /**
   * Sends the head of `settleInputs` once pi settled its run and no send or compaction holds the chat: a markup or Keep as its
   * own prompt, or the typed messages up to the next design prompt as one send, through `sendMessage` like a typed one (its
   * hook, its prompt index, sidecars and memory candidate, a follow-up when pi has a run open). The next goes when that send
   * ends (`endSend`). Their chips give way to the send's own echo; a Stop before then returns them.
   */
  private sendAfterSettle(): void {
    const session = this.runtime?.session;
    const head = this.settleInputs[0];
    // A send's end and a compaction's end call this again.
    if (!session || !head || this.processingFlag || this.compacting) return;
    const run = this.runOf(session);
    if (run?.settling) {
      void run.untilSettled(this.screening.signal)?.then(() => this.sendAfterSettle());
      return;
    }
    if (head.kind === "design") {
      this.sendHeldDesignPrompt(session, head);
      return;
    }
    const end = this.settleInputs.findIndex((item) => item.kind !== "typed" || item.target !== head.target);
    const inputs = this.settleInputs.splice(0, end === -1 ? this.settleInputs.length : end).flatMap((item) => (item.kind === "typed" ? [item.input] : []));
    const target = head.target;
    const { prompt, broadcast } = batchSend(inputs);
    const correlationId = `corr-${randomUUID()}`;
    for (const { id } of inputs) this.emit({ type: "queueCancelled", messageId: id, sentAs: correlationId });
    const send = { correlationId, parts: inputs.map(queuedPart) };
    this.afterSettleSend = send;
    void this.sendMessage(prompt, target, correlationId, broadcast)
      .finally(() => {
        if (this.afterSettleSend === send) this.afterSettleSend = undefined;
      })
      .catch((err) => log("[PiSession] sending messages queued while pi settled a run failed: %O", err));
  }

  /**
   * Run the UserPromptSubmit hook, then pi's input handlers, on each queued message once, as it is queued
   * and oldest first, the way a typed prompt gets them. A message the hook blocks or a handler consumes
   * loses its chip, and a block's reason is shown; the rest join `queuedInputs` with any rewrite applied.
   * The combined re-steer is sent as `source: 'extension'`, so no handler sees a message twice or judges
   * one by the messages around it. With no hook configured and no input handler loaded this admits
   * synchronously, so the first re-steer still starts before `queueInput` returns.
   */
  private screenQueuedInputs(): void {
    if (this.screeningRunning) return;
    this.screeningRunning = true;
    void (async () => {
      try {
        for (let input = this.screeningInputs[0]; input; input = this.screeningInputs[0]) {
          const session = this.runtime?.session;
          const hooks = session ? this.promptHooks() : undefined;
          if (session && hooks) {
            const judged = await this.judgePrompt(session, hooks, input.typed ?? input.text, this.screening.signal);
            // A stop or a session replacement took it back while the hook ran, and aborted the hook with it.
            if (this.screeningInputs[0] !== input) continue;
            if (judged && !this.admitPromptVerdict(session, judged)) {
              this.screeningInputs.shift();
              if (input.design) this.dropDesignPrompt(input.design, designNotSent(input.design));
              else this.emit({ type: "queueCancelled", messageId: input.id });
              continue;
            }
            if (judged?.additionalContext) input.hookContext = judged.additionalContext;
          }
          const runner = this.runtime?.session.extensionRunner;
          let verdict: InputEventResult = { action: "continue" };
          if (runner?.hasHandlers("input")) {
            try {
              verdict = await runner.emitInput(input.text, input.images.length > 0 ? input.images : undefined, "interactive", "steer");
            } catch (err) {
              log("[PiSession] input handlers failed on a queued message: %O", err);
            }
          }
          // A stop or a session replacement took it back while the handlers ran.
          if (this.screeningInputs[0] !== input) continue;
          this.screeningInputs.shift();
          if (verdict.action === "handled") {
            if (input.design) this.dropDesignPrompt(input.design, designNotSent(input.design));
            else this.emit({ type: "queueCancelled", messageId: input.id });
            continue;
          }
          if (verdict.action === "transform") {
            input.text = verdict.text;
            input.images = verdict.images ?? input.images;
          }
          if (isDesignSteer(input)) {
            const refused = session ? this.keepRefusal(session, input.design) : undefined;
            if (refused) this.dropDesignPrompt(input.design, refused);
            else this.designSteers.push(input);
          } else {
            this.queuedInputs.push(input);
          }
          this.resteerQueuedInputs();
        }
      } finally {
        this.screeningRunning = false;
      }
    })();
  }

  /**
   * Re-steer the whole queued buffer as one combined message. Passes run one at a time, and a request
   * while one runs asks it for one more pass, which reads the buffer as it is then: a pass awaits pi's
   * input handlers, and two passes in flight at once would both land a batch in pi's queue.
   */
  private resteerQueuedInputs(): void {
    if (this.resteerRunning) {
      this.resteerRequested = true;
      return;
    }
    this.resteerRunning = true;
    void (async () => {
      do {
        this.resteerRequested = false;
        const session = this.runtime?.session;
        if (session) await this.resteerOnce(session).catch((err) => log("[PiSession] steered prompt failed: %O", err));
      } while (this.resteerRequested);
      this.resteerRunning = false;
    })();
  }

  /**
   * One re-steer pass. `clearQueue()` drops the previously steered (not-yet-delivered) combination so pi
   * never holds stale copies, and every other queued message with it, so cancel notes and follow-ups
   * are put back. Routed through prompt() (not raw steer()) so slash-command/skill handling and images
   * survive — the raw queue methods throw on `/`-prefixed input and would drop it silently.
   *
   * Cancel notes go back first, in the order pi held them, then each design steer, then the batch, each handed over only
   * once pi took the one before it, so pi's queue holds exactly this order whatever its input handlers await. pi delivers
   * every pending steer at the next boundary as its own message (`withSettingsPolicy`), so that request carries the
   * annotated result, the note, each markup or Keep, then the batch: a markup describes the screen as it is, and typed text
   * may refer to it. On an idle session the first of them opens a run, refused where a send would be (`runOpeningRefusal`),
   * and the rest go into that run's queue; the pass never waits for the run itself.
   */
  private async resteerOnce(session: AgentSession): Promise<void> {
    // Before reading the buffer, so the pass steers what was queued during the settle with the rest.
    const settled = this.piSettling(session);
    if (settled) {
      await settled;
      if (this.runtime?.session !== session) return;
    }
    // A pass on an idle session opens a run, so what it puts back is checked against the model a send would adopt.
    if (!this.runOf(session)?.streaming && (this.queuedInputs.length > 0 || this.designSteers.length > 0 || this.takenSteers?.session === session)) {
      await this.whenShownModelRuns(session);
      if (this.runtime?.session !== session) return;
    }
    const taken = this.takenSteers?.session === session ? this.takenSteers.steering : [];
    this.takenSteers = null;
    if (this.queuedInputs.length === 0 && this.designSteers.length === 0 && this.heldNotes(taken).length === 0) return;
    const { steering, followUp } = this.clearQueueForPutBack(session);
    this.steeredCount = null;
    const notes = this.heldNotes([...taken, ...steering]);
    const batch = [...this.queuedInputs];
    const text = batch.map((q) => q.text).join("\n\n");
    const images = batch.flatMap((q) => q.images);
    const report = this.runRefusalReport();
    // Re-queued the way they were queued, not through `followUp()` or `steer()`: those run the
    // extension-command check and the skill and template expansion, which would execute or rewrite
    // literal text.
    for (const queued of this.queuedPrompts.requeue(session, followUp)) this.requeueFollowUp(session, queued, report);
    for (const [index, note] of notes.entries()) {
      if (this.batchWithdrawn(session, batch)) return;
      const refusal = this.runOpeningRefusal(session);
      if (refusal) {
        this.dropHeldNotes(notes.slice(index), refusal);
        // A design steer or the batch the same refusal gives back says it after its own message.
        if (batch.length === 0 && this.designSteers.length === 0) report(refusal);
        break;
      }
      await this.steerNote(session, note);
    }
    if (this.designSteers.length > 0) await this.putBackDesignSteers(session, report);
    if (batch.length === 0) return;
    // A run can end while the notes go back, and a prompt made while pi settles it runs inside that settle, unseen by `batchInPi`.
    const settling = this.piSettling(session);
    if (settling) await settling;
    // No await while a run streams, so a first re-steer reaches pi before `queueInput` returns.
    const refusal = this.runOf(session)?.streaming ? undefined : await this.whenShownModelRuns(session);
    if (this.batchWithdrawn(session, batch)) return;
    if (refusal) {
      this.refuseBatch(batch, refusal, report);
      return;
    }
    this.batchInPi = batch;
    let dispositioned = false;
    await this.handOver(session, text, images, true, (disposition) => {
      dispositioned = true;
      if (this.batchInPi === batch) this.batchInPi = null;
      this.admitSteer(session, batch, disposition);
    }, (err) => {
      if (this.batchInPi === batch) this.batchInPi = null;
      if (err !== undefined && !dispositioned && this.stoppedBatch !== batch && !this.batchWithdrawn(session, batch)) {
        log("[PiSession] pi refused a steered batch: %O", err);
        // pi refused it before committing it, as it refuses a send whose credential went after the check.
        const card = failureCard(session.model?.provider, session.model?.id, err instanceof Error ? err.message : String(err));
        this.emit(card);
        this.giveBackBatch(batch, (prompt, broadcast) => this.returnRejectedPrompt(prompt, undefined, broadcast, card));
      } else if (err !== undefined) {
        log("[PiSession] a steered batch failed after pi took it: %O", err);
      }
      // pi refused a batch a Stop had left to its verdict, so nothing committed it.
      if (!dispositioned && this.stoppedBatch === batch) this.returnStoppedBatch(true);
    });
  }

  /**
   * Hands `text` to pi as a steer and resolves once pi gave its verdict (`onVerdict`, which refuses a run by throwing `RunRefused`), or once `prompt()` ended without one.
   * On an idle session `prompt()` holds the whole run it opens, so `onEnd` runs off the pass, with the error if it threw;
   * a run it opens is waited for only until it delivered `text`, its opening prompt, so no later pass puts that back again.
   * Template expansion stays on only for typed text (`expand`); core's text is never a template.
   */
  private handOver(
    session: AgentSession,
    text: string,
    images: readonly ImageContent[],
    expand: boolean,
    onVerdict: (disposition: PromptDisposition) => void,
    onEnd: (err: unknown) => void,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      void this.pinned(() => promptRefusable(session, text, {
        streamingBehavior: "steer",
        // Every message steered here already passed the input handlers when it was queued.
        source: "extension",
        ...(expand ? {} : { expandPromptTemplates: false }),
        ...(images.length > 0 ? { images: [...images] } : {}),
        preflightResult: (disposition) => {
          // A refusal throws here, and the pass then waits only for `prompt()` to reject.
          onVerdict(disposition);
          // Registered before pi's loop starts, which delivers the opening prompt.
          if (disposition === "started") void this.nextUserDelivery(session).then(resolve);
          else resolve();
        },
      }))
        .then(() => onEnd(undefined), (err: unknown) => onEnd(err ?? new Error("prompt() rejected")))
        .catch((err: unknown) => log("[PiSession] handling the end of a steered prompt failed: %O", err))
        .finally(resolve);
    });
  }

  /** Puts a cancel note pi held back into its queue; on an idle session it opens the run, which nothing else marks working. */
  private steerNote(session: AgentSession, note: string): Promise<void> {
    return this.handOver(session, note, [], false, (disposition) => {
      if (disposition !== "started") return;
      // A stop dropped it from the notes while pi held it, and it annotates a call of the stopped turn.
      if (this.runtime?.session !== session || !this.injectedNotes.some((listed) => listed.text === note)) throw this.refuseRun(session);
      this.runStarted(session);
      this.adapter.beginTurn();
    }, (err) => {
      if (err !== undefined) log("[PiSession] re-queueing a cancel note failed: %O", err);
    });
  }

  /** Why a message given to pi on `session` now may not open a run there, or undefined: one that opens a run is refused where a send is (`runStartRefusal`). */
  private runOpeningRefusal(session: AgentSession): RunStartRefusal | undefined {
    return this.runOf(session)?.streaming ? undefined : this.runStartRefusal(true, "send");
  }

  /** `runOpeningRefusal` once a shown model that can run is the one pi runs, adopted first as a send adopts it; never mid-run. */
  private async whenShownModelRuns(session: AgentSession): Promise<RunStartRefusal | undefined> {
    if (this.runOf(session)?.streaming) return undefined;
    const adopting = this.adoptShownModelIfRunnable();
    if (adopting) await adopting;
    await PiRuntime.get().tokenBillingReady();
    return this.runOpeningRefusal(session);
  }

  /**
   * Says why a put-back pass's run was refused, once per kind however many of its messages the refusal drops: settings open
   * at a model's fix, a budget's limit shows, and any other refusal reads as a send's does.
   */
  private runRefusalReport(): (refusal: RunStartRefusal) => void {
    const reported = new Set<RunStartRefusal["kind"]>();
    return (refusal) => {
      if (reported.has(refusal.kind)) return;
      reported.add(refusal.kind);
      switch (refusal.kind) {
        case "model":
          this.openSettingsAt(refusal.refusal);
          break;
        case "budget":
          this.emit({ type: "budgetExceeded", finalSpend: this.cumulativeCostUsd(), limit: refusal.limit });
          break;
        case "readOnly":
          this.emit({ type: "error", message: refusal.text });
          break;
        case "moving":
          this.emit({ type: "error", message: l("This chat is moving to another folder. Send again when the move ends.") });
          break;
        case "worktreeFinishing":
          this.emit({ type: "error", message: l("A finish action is running on this chat's worktree, so the chat cannot run until it ends.") });
          break;
      }
    };
  }

  /** The head `batch` leaves the queue unsent and goes back to the composer, refused as `refuseSend` refuses a send. */
  private refuseBatch(batch: readonly QueuedInput[], refusal: RunStartRefusal, report: (refusal: RunStartRefusal) => void): void {
    switch (refusal.kind) {
      case "model":
        this.giveBackBatch(batch, (prompt, broadcast) => this.returnPrompt(prompt, broadcast, refusal.refusal.reason, refusal.refusal));
        report(refusal);
        return;
      case "worktreeFinishing":
        this.giveBackBatch(batch, (prompt, broadcast) => this.returnPrompt(prompt, broadcast, "worktreeFinishing"));
        return;
      default:
        // The chips carry the text back, since a batch has no echo for `returnUnsentMessage` to take back.
        report(refusal);
        this.queuedInputs.splice(0, batch.length);
        this.steeredCount = null;
        for (const { id } of batch) this.emit({ type: "queueCancelled", messageId: id, returnToInput: true });
    }
  }

  /** A follow-up whose re-queue would open a run `refusal` refuses goes back as `refuseSend` returns a send. */
  private refuseRequeued(refusal: RunStartRefusal, prompt: ContentInput, broadcast: UserBroadcast | undefined, correlationId: string | undefined, report: (refusal: RunStartRefusal) => void): void {
    switch (refusal.kind) {
      case "model":
        this.returnPrompt(prompt, broadcast, refusal.refusal.reason, refusal.refusal, correlationId);
        report(refusal);
        return;
      case "budget":
        report(refusal);
        this.returnUnsentMessage(correlationId, broadcast, prompt);
        return;
      default:
        this.refuseSend(refusal, prompt, broadcast, correlationId);
    }
  }

  /** The head `batch` of the queue leaves it and goes back to the composer as one message, `returnRefused` saying why. */
  private giveBackBatch(batch: readonly QueuedInput[], returnRefused: ReturnRefused): void {
    this.queuedInputs.splice(0, batch.length);
    this.steeredCount = null;
    for (const { id } of batch) this.emit({ type: "queueCancelled", messageId: id });
    const { prompt, broadcast } = batchSend(batch);
    returnRefused(prompt, broadcast, undefined);
  }

  /** Held cancel notes a refused run never delivers; their echo is corrected with why. */
  private dropHeldNotes(notes: readonly string[], refusal: RunStartRefusal): void {
    for (const text of notes) {
      const index = this.injectedNotes.findIndex((note) => note.text === text);
      const [note] = index === -1 ? [] : this.injectedNotes.splice(index, 1);
      if (note?.echoed) this.emit({ type: "notification", message: noteRefusedText(refusal), notificationType: "warning" });
    }
  }

  /**
   * Puts one follow-up back with the content it was queued with. Until its `prompt()` a withdraw returns it whole, and one
   * withdrawn meanwhile is never handed to pi; one a Stop overtook in pi's hands returns at pi's verdict, its run refused,
   * unless an input handler consumed it.
   */
  private requeueFollowUp(session: AgentSession, queued: RequeuedFollowUp, report: (refusal: RunStartRefusal) => void = this.runRefusalReport()): void {
    if (queued.withdrawn()) return;
    // one that opens a run is judged as a send is
    const refusal = this.runOpeningRefusal(session);
    if (refusal) {
      queued.refuse((prompt, broadcast, correlationId) => this.refuseRequeued(refusal, prompt, broadcast, correlationId, report));
      return;
    }
    let dispositioned = false;
    queued.inPi();
    void this.pinned(() => promptRefusable(session, queued.text, {
      expandPromptTemplates: false,
      streamingBehavior: "followUp",
      source: "extension",
      ...(queued.images.length > 0 ? { images: [...queued.images] } : {}),
      preflightResult: (disposition) => {
        dispositioned = true;
        queued.dispatched();
        if (queued.stopped()) {
          if (disposition === "handled") {
            queued.release();
            return;
          }
          queued.giveBack();
          if (disposition === "started") throw this.refuseRun(session);
          this.takeBackQueued(session, queued.text);
          return;
        }
        if (!queued.withdrawn()) {
          if (disposition === "queued") this.queueHookContext(session, queued.hookContext, "followUp");
          if (disposition === "started") {
            this.runStarted(session);
            this.steerRunStartContext(session, queued.hookContext);
          }
          return;
        }
        if (disposition === "started") throw this.refuseRun(session);
        if (disposition === "queued") this.takeBackQueued(session, queued.text);
      },
    }))
      .catch((err) => {
        log("[PiSession] re-queueing a preserved follow-up failed: %O", err);
        if (dispositioned) return;
        // pi refused it outright, so nothing committed it.
        const stopped = queued.stopped();
        queued.dispatched();
        if (stopped) {
          queued.giveBack();
          return;
        }
        const card = failureCard(session.model?.provider, session.model?.id, err instanceof Error ? err.message : String(err));
        this.emit(card);
        queued.refuse((prompt, broadcast, correlationId) => this.returnRejectedPrompt(prompt, correlationId, broadcast, card));
      });
  }

  /** pi's verdict on a steered batch, after every input and `before_agent_start` handler (docs/invariants.md, "A stopped run delivers nothing more"). */
  private admitSteer(session: AgentSession, batch: readonly QueuedInput[], disposition: PromptDisposition): void {
    const opensRun = disposition === "started";
    if (this.batchWithdrawn(session, batch)) {
      if (disposition === "queued") this.takeBackQueued(session);
      if (this.stoppedBatch === batch) this.returnStoppedBatch(disposition !== "handled");
      if (opensRun) throw this.refuseRun(session);
      return;
    }
    if (opensRun) this.runStarted(session);
    if (disposition === "handled") {
      this.queuedInputs.splice(0, batch.length);
      this.steeredCount = null;
      for (const { id } of batch) this.emit({ type: "queueCancelled", messageId: id });
      return;
    }
    this.steeredCount = batch.length;
    const contexts = batch.flatMap((input) => (input.hookContext ? [input.hookContext] : [])).join("\n\n");
    if (opensRun) this.steerRunStartContext(session, contexts);
    else this.queueHookContext(session, contexts, "steer");
    // No `sendMessage` opened this run, so nothing else marks the session working while it streams.
    if (opensRun) this.adapter.beginTurn();
    else this.userInputArrived();
  }

  /** Whether an ESC, a budget stop or a session replacement took `batch` back while it was being steered. */
  private batchWithdrawn(session: AgentSession, batch: readonly QueuedInput[]): boolean {
    return this.runtime?.session !== session || batch.some((queued, i) => this.queuedInputs[i] !== queued);
  }

  /** The batch a Stop left to pi's verdict ends without a run: back to the composer, or only off the queue when an input handler consumed it. */
  private returnStoppedBatch(returnToInput: boolean): void {
    const batch = this.stoppedBatch ?? [];
    this.stoppedBatch = null;
    for (const { id } of batch) this.emit({ type: "queueCancelled", messageId: id, ...(returnToInput ? { returnToInput: true } : {}) });
  }

  /** The webview collapses the batch's chips into the one message pi delivered. */
  private emitBatchProcessed(batch: readonly QueuedInput[]): void {
    const blocks = batch.flatMap((q) => (typeof q.content === "string" ? [] : q.content));
    this.emit({
      type: "queueBatchProcessed",
      messageIds: batch.map((q) => q.id),
      combinedContent: batch.map((q) => q.text).join("\n\n"),
      ...(blocks.length > 0 ? { contentBlocks: blocks } : {}),
    });
  }

  /** The cancel notes among pi's undelivered steers, matched one for one so a batch whose text equals a note stays a batch. */
  private heldNotes(steering: readonly string[]): string[] {
    const listed = this.injectedNotes.map((note) => note.text);
    return steering.filter((text) => {
      const index = listed.indexOf(text);
      if (index === -1) return false;
      listed.splice(index, 1);
      return true;
    });
  }

  /**
   * Called by the adapter for every user message pi delivers, a run's opening prompt included. When
   * it is the held buffer, collapse its chips into the single combined message and clear the buffer;
   * further queueing starts a fresh combination. Returns the delivery when it was Damocles's own, a
   * batch, a cancel note or a design prompt, and so is owed a mid-stream marker.
   */
  private onUserMessageDelivered(deliveredText: string, message: unknown): QueuedDelivery | null {
    const session = this.runtime?.session;
    try {
      // A prompt pi queued as a follow-up is the user's own, owed its sidecars and no mid-stream marker.
      if (session && this.queuedPrompts.claim(session, deliveredText, message)) return null;
      return this.onQueuedInputsDelivered(deliveredText);
    } finally {
      const waiters = [...this.deliveryWaiters];
      this.deliveryWaiters.clear();
      for (const delivered of waiters) delivered();
    }
  }

  /** Resolves at the next user message pi delivers on `session`, which a run's opening prompt is, or as the run open now ends. */
  private nextUserDelivery(session: AgentSession): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.deliveryWaiters.delete(done);
        resolve();
      };
      this.deliveryWaiters.add(done);
      const ended = this.runOf(session)?.untilRunEnds();
      if (ended) void ended.then(done);
      else done();
    });
  }

  /** Matches a delivery to the notes, then the design steers in queue order, then the batch. */
  onQueuedInputsDelivered(deliveredText: string): QueuedDelivery | null {
    // A cancel note is queued straight onto the pi session, so its delivery raises the same event a
    // steered batch does, and so does the opening prompt of a run a note started. Matching on the text
    // is exact because the note is sent with template expansion off, and it is order-independent, so a
    // batch delivered first cannot consume the note's signal.
    const injected = this.injectedNotes.findIndex((note) => note.text === deliveredText);
    if (injected !== -1) {
      this.injectedNotes.splice(injected, 1);
      return {};
    }
    // pi holds the one in `designInPi` from `agent.steer()`, before its `prompt()` reports `queued`.
    const design = this.designSteers.findIndex((input) => (input.steered === true || input === this.designInPi) && deliveredAs(input, deliveredText));
    if (design !== -1) {
      const [input] = this.designSteers.splice(design, 1);
      if (!input) return null;
      input.delivered = true;
      return this.designDelivered(input);
    }
    if (this.queuedInputs.length === 0) return null;
    // Inputs queued after the delivered batch was steered stay held for the re-steer they requested.
    const delivered = this.queuedInputs.splice(0, this.steeredCount ?? this.queuedInputs.length);
    this.steeredCount = null;
    this.emitBatchProcessed(delivered);
    // The adapter resolves the committed entry id at the next assistant message_start (the delivery
    // event fires before pi persists the entry) and calls back into recordMidStreamMarker.
    return {};
  }

  /**
   * Persist a mid-stream marker keyed to the committed pi user entry id of a delivered queued batch or
   * cancel note, so the entry consumes no prompt index and a reloaded session re-applies the amber
   * "sent mid-stream" styling. Called by the adapter at the next assistant message_start — the first
   * point the delivered entry is committed to the tree (keying it at delivery time mis-keys to the
   * previous turn's entry). Fail-soft: a write error never breaks the turn.
   */
  recordMidStreamMarker(userEntryId: string): void {
    const session = this.runtime?.session;
    if (!session) return;
    try {
      session.sessionManager.appendCustomEntry(DAMOCLES_MID_STREAM_ENTRY, { userEntryId });
    } catch (err) {
      log("[PiSession] recordMidStream failed: %O", err);
    }
  }

  /**
   * Take back everything queued for a run an ESC or the budget stopped, since that run delivers nothing
   * more and pi's next run starts by draining whatever its queue still holds: pi's queue is cleared,
   * every chip goes back to the composer, and each note pi held is dropped with its echo corrected.
   */
  private withdrawQueue(session: AgentSession | undefined, noteDropped: LocalizedText): void {
    this.returnQueue(session, false);
    this.dropEchoedNotes(noteDropped);
  }

  /** Every chip and queued prompt goes back and pi's queue is dropped; unless `left`, a batch pi holds waits for its verdict. */
  private returnQueue(session: AgentSession | undefined, left: boolean): void {
    this.steeredCount = null;
    const inPi = this.batchInPi;
    const typedAfterSettle = this.settleInputs.flatMap((item) => (item.kind === "typed" ? [item.input] : []));
    const queued = [...(this.stoppedBatch ?? []), ...this.queuedInputs, ...this.screeningInputs, ...this.heldInputs, ...typedAfterSettle];
    const designs = [...(this.stoppedDesign ? [this.stoppedDesign] : []), ...this.designSteers];
    if (left) this.stoppedBatch = null;
    else if (!this.stoppedBatch && inPi && inPi.every((input, i) => this.queuedInputs[i] === input)) this.stoppedBatch = inPi;
    const designInPi = this.designInPi;
    if (left) this.stoppedDesign = null;
    else if (!this.stoppedDesign && designInPi && this.designSteers.includes(designInPi)) this.stoppedDesign = designInPi;
    this.queuedInputs = [];
    this.screeningInputs = [];
    this.heldInputs = [];
    this.designSteers = [];
    this.dropHeldDesignPrompts();
    this.settleInputs = [];
    // Kills every hook still screening a message just taken back; a message queued from here on is screened under the new signal.
    this.screening.abort();
    this.screening = new AbortController();
    for (const input of queued) {
      if (input.design) this.dropDesignPrompt(input.design, designStopped(input.design));
      else if (this.stoppedBatch?.includes(input)) continue;
      else this.giveBack([queuedPart(input).content], () => this.emit({ type: "queueCancelled", messageId: input.id, returnToInput: true }));
    }
    for (const input of designs) {
      if (input !== this.stoppedDesign) this.dropDesignPrompt(input.design, designStopped(input.design));
    }
    if (session) this.dropQueue(session, left);
  }

  /** Drops pi's queue for a run that delivers nothing more; each prompt pi held goes back, unless `left` not one pi re-queues now. */
  private dropQueue(session: AgentSession, left = false): void {
    this.runStartContexts = this.runStartContexts.filter((context) => context.session !== session);
    session.clearQueue();
    for (const input of this.designSteers) input.steered = false;
    this.queuedPrompts.withdraw(session, !left);
  }

  /**
   * Takes a message pi has just queued after it was withdrawn back out of pi's queue: the follow-up
   * `withdrawnFollowUp`, or a batch when it is undefined. pi has no single-message removal, so a live run
   * gets everything else back as a re-steer puts it back: the follow-ups at once, the notes and the batch
   * by the next pass, notes first.
   */
  private takeBackQueued(session: AgentSession, withdrawnFollowUp?: string): void {
    if (this.runStopped() || this.runtime?.session !== session) {
      this.dropQueue(session);
      return;
    }
    const { steering, followUp } = this.clearQueueForPutBack(session);
    // A withdrawn batch needs no removal: the next pass puts back only the notes among the steers.
    if (withdrawnFollowUp !== undefined) {
      const index = followUp.lastIndexOf(withdrawnFollowUp);
      if (index !== -1) followUp.splice(index, 1);
    }
    this.steeredCount = null;
    for (const queued of this.queuedPrompts.requeue(session, followUp)) this.requeueFollowUp(session, queued);
    const taken = this.takenSteers?.session === session ? this.takenSteers.steering : [];
    this.takenSteers = { session, steering: [...taken, ...steering] };
    this.resteerQueuedInputs();
  }

  /** Correct the echo of every accepted cancel note the agent never received, once the queue that held it is dropped. */
  private dropEchoedNotes(message: LocalizedText): void {
    for (const note of this.injectedNotes) {
      if (note.echoed) this.emit({ type: "notification", message, notificationType: "warning" });
    }
    this.injectedNotes = this.injectedNotes.filter((note) => !note.echoed);
  }

  async interrupt(): Promise<void> {
    await this.beginAbort("interrupt");
  }

  cancel(): void {
    void this.beginAbort("cancel");
  }

  /** Stops one running shell call. The turn continues, so this must never reach `beginAbort`. */
  cancelToolCall(toolUseId: string, note?: string): boolean {
    const cancelled = this.shellCancel.cancel(toolUseId, note);
    if (!cancelled) log("[PiSession] cancelToolCall: no live shell call for %s", toolUseId);
    return cancelled;
  }

  /**
   * The panel session's cancel-note delivery, bound at the main `buildCustomTools` call site to the
   * session that call created, which is why a cancel arriving after `reset()` still reaches the
   * conversation that ran the command rather than the one that replaced it.
   *
   * The echo waits for pi to accept the note, because a `prompt()` that rejects outright, which is
   * what a session being replaced or torn down under a leftover call does, would otherwise have already
   * told the user the agent was told. Acceptance is also where the subagent and team contexts echo, so
   * all three mean the same thing by an echo, and it is the last point that is still synchronous enough
   * to keep the note next to the tool card it belongs to. Returning before the echo keeps the cancel
   * path synchronous for its caller. `isInjected` is what keeps a note the user never typed into the
   * composer out of the webview's prompt filter, and the mid-stream marker its committed entry gets
   * keeps it out of the prompt count and styles it the same way on reload. Subagents and team agents
   * echo through `subagentSteered` and `teamAgentUserMessage`, so only this context emits `userMessage`.
   *
   * A note accepted into the running run is moved ahead of a held chip batch (`resteerQueuedInputs`).
   * One accepted with no run in progress starts a run, opened as a turn here since no `sendMessage` did, so
   * it is refused where a send is (`whenShownModelRuns`).
   * A note for a run that a budget stop or an ESC has stopped is never left queued, since that run
   * delivers nothing more and the next one must not receive it; the user is told instead of shown an echo.
   */
  private noteDeliveryForMain(session: () => AgentSession | undefined): (text: string) => void {
    const deliver = sessionNoteDelivery(session);
    return (text) => {
      const refused = this.noteRefusal(session());
      if (refused) {
        this.emit({ type: "notification", message: refused, notificationType: "warning" });
        return;
      }
      const bound = session();
      if (!bound || bound !== this.runtime?.session || this.runOf(bound)?.streaming) {
        this.deliverNote(text, session, deliver);
        return;
      }
      void this.whenShownModelRuns(bound).then((refused) => {
        if (!refused) return this.deliverNote(text, session, deliver);
        this.emit({ type: "notification", message: noteRefusedText(refused), notificationType: "warning" });
        this.runRefusalReport()(refused);
      }).catch((err) => log("[PiSession] cancel note delivery to the panel session failed: %O", err));
    };
  }

  private deliverNote(text: string, session: () => AgentSession | undefined, deliver: ReturnType<typeof sessionNoteDelivery>): void {
    const promptIndex = this.currentPromptIndex;
    // Listed before pi can deliver it, so that delivery's user message_end is never read as the chip batch.
    const note: ListedNote = { text, echoed: false };
    this.injectedNotes.push(note);
    const unlist = (): void => {
      const listed = this.injectedNotes.indexOf(note);
      if (listed !== -1) this.injectedNotes.splice(listed, 1);
    };
    let accepted = false;
    const onPreflight = (disposition: PromptDisposition): void => {
      accepted = true;
      // An input handler consumed it, so pi never received it and no echo is owed.
      if (disposition === "handled") {
        unlist();
        return;
      }
      const startsRun = disposition === "started";
      const target = session();
      // A stop can land while pi runs its input handlers, after the queue this note just joined was cleared or before the run it would open.
      const withdrawn = this.noteRefusal(target);
      if (withdrawn) {
        unlist();
        this.emit({ type: "notification", message: withdrawn, notificationType: "warning" });
        if (startsRun && target) throw this.refuseRun(target);
        target?.clearQueue();
        return;
      }
      if (startsRun && target) this.runStarted(target);
      note.echoed = true;
      const echo: UserEcho = { message: { type: "userMessage", content: text, correlationId: randomUUID(), promptIndex, isInjected: true }, text };
      if (startsRun) {
        this.adapter.beginTurn(undefined, echo);
        return;
      }
      this.adapter.echoUser(echo);
      if (target && target === this.runtime?.session) this.resteerQueuedInputs();
    };
    void deliver(text, onPreflight).catch((err) => {
      if (!accepted) unlist();
      log("[PiSession] cancel note delivery to the panel session failed: %O", err);
    });
  }

  /** Why a cancel note for `target` can no longer reach the agent, or null when it can. */
  private noteRefusal(target: AgentSession | undefined): LocalizedText | null {
    if (target === undefined || target !== this.runtime?.session || !this.runStopped()) return null;
    return this._budgetStopRequested
      ? l("Your cancel note was not sent: the budget limit stopped this turn.")
      : l("Your cancel note was not sent: the turn was stopped.");
  }

  /** Whether the live run was stopped by the budget or an ESC and so must deliver nothing more from pi's queue. */
  private runStopped(): boolean {
    return this._budgetStopRequested || this.abortPromise !== null;
  }

  /** One subagent's cancel-note delivery, bound at the subagent `buildCustomTools` call site. */
  private noteDeliveryForSubagent(agentId: string): (text: string) => void {
    return subagentNoteDelivery((id, message) => this.steerSubagent(id, message), agentId);
  }

  /** One team agent's cancel-note delivery, bound at the team `buildCustomTools` call site. */
  private noteDeliveryForTeamAgent(ctx: AgentMcpContext): (text: string) => void {
    return teamAgentNoteDelivery(ctx.deliverUserNote, ctx.agentName);
  }

  /**
   * Tear down the in-flight turn. Emits `sessionCancelled` + idle immediately, then drives
   * `session.abort()` (which aborts the agent and waits for it to go idle). The abort promise is
   * tracked so the next `sendMessage` awaits it — a turn started before pi finished winding down would
   * otherwise queue as a follow-up into the stopped run, which ends without running it.
   *
   * Queued input is not sent later (`withdrawQueue`); a note pi held annotates a command in the turn
   * the user just stopped.
   */
  private beginAbort(origin: "interrupt" | "cancel"): Promise<void> {
    const stopped = this.stopTurn();
    this._budgetStopRequested = false;
    this.stopAgentsAsUser();
    this.withdrawQueue(stopped.session, l("Stopping the turn discarded your cancel note before the agent read it."));
    // After the agents: a queued subagent the Stop completes posts its stop first, so the webview's cancel finds its card settled.
    this.publishTurnStopped();
    return this.endStoppedRun(stopped, origin);
  }

  /**
   * End the running turn as a Stop does: stop every send, set the turn idle and abandon the calls pi has not started.
   * The caller tells the webview (`publishTurnStopped`); the result is what the turn-stopped record needs.
   */
  private stopTurn(leaving = false): StoppedTurn {
    this.stopSends(leaving);
    this._aborting = true;
    this.processingFlag = false;
    this.setTurnState("idle", { kind: "cancelled" });
    const session = this.runtime?.session;
    return { session, leafAtStop: session?.sessionManager.getLeafId() ?? null, abandoned: this.adapter.markAborted() };
  }

  /** Tell the webview a stopped turn is over. */
  private publishTurnStopped(): void {
    // An abort during a long tool with no model stream open produces no aborted assistant event, so
    // this is the only thing that tells the webview the turn is over.
    this.emit({ type: "sessionCancelled" });
    this.emit({ type: "processing", isProcessing: false });
  }

  /** Stop every agent as the user's Stop does. */
  private stopAgentsAsUser(): void {
    // Abort-everything: ESC kills foreground AND background subagents (Phase 5, FR-12).
    this.subagentManager?.abortAll("user");
    this.interruptionCheckPending = true;
    // ESC during a team aborts it; its `create_team` tool then returns the partial synthesis (US-024d).
    this.options.teamService?.cancelActiveTeam("user");
  }

  /** Stop the agents as the user's Stop does, abort the run `stopTurn` ended, and record what it cut short. */
  private abortStoppedTurn(stopped: StoppedTurn, origin: StopOrigin): Promise<void> {
    this.stopAgentsAsUser();
    return this.endStoppedRun(stopped, origin);
  }

  /** Abort the run `stopTurn` ended and, once it settled, record what the Stop cut short. Starts at most once per turn. */
  private endStoppedRun(stopped: StoppedTurn, origin: StopOrigin): Promise<void> {
    if (stopped.ending) return stopped.ending;
    const { session, leafAtStop, abandoned } = stopped;
    const pending = (async () => {
      try {
        await session?.abort();
      } catch (err) {
        log("[PiSession] %s abort failed: %O", origin, err);
      }
      // A cancel note a re-steer was putting back can land while the run winds down.
      if (session && this.runtime?.session === session) session.clearQueue();
      if (session) this.persistTurnStopped(session.sessionId, leafAtStop, abandoned);
    })();
    stopped.ending = pending;
    this.abortPromise = pending;
    void pending.finally(() => {
      if (this.abortPromise === pending) this.abortPromise = null;
    });
    if (session) this.stopWindDownWatch(session);
    return pending;
  }

  async cancelAutoCompact(): Promise<void> {
    this.runtime?.session.abortCompaction();
  }

  /**
   * Manually compact the conversation (US-030). Gated to idle: if a turn is in flight we refuse rather
   * than abort it mid-stream (pi's `compact()` would abort the current op first). The adapter translates
   * pi's `compaction_start`/`compaction_end` events into the existing webview compaction messages.
   */
  /** `onAccepted` runs once the compaction is accepted, before anything it reports; a refusal never calls it. */
  async compact(instructions?: string, onAccepted?: () => void, target?: string): Promise<void> {
    if (this.processingFlag || this.compacting) {
      this.emit({ type: "notification", message: l("Finish or stop the current turn before compacting."), notificationType: "warning" });
      return;
    }
    // Hold `compacting` across the whole operation so a sendMessage arriving mid-compaction is refused as
    // `busy`, which gives it back to the composer, instead of reaching pi's raw "Cannot submit a prompt while compaction is
    // in progress" error on the shared session.
    this.compacting = true;
    const beforePi = new AbortController();
    this.compactionBeforePi = beforePi;
    try {
      try {
        await this.ensureStarted();
        if (this.resetPromise) await this.afterReplacements();
      } catch (err) {
        this.emit({ type: "error", message: failureNotice(err, (detail) => l("pi failed to start: {0}", detail)) });
        return;
      }
      if (this.abortPromise) await this.abortPromise;
      const waitedOn = this.runtime?.session;
      // pi's `compact()` aborts and waits for idle first, which returns at once while it settles a run (agent-session.js:2387, :2145-2147 in pi-coding-agent 1.10.0).
      const settling = waitedOn ? this.piSettling(waitedOn, beforePi.signal) : null;
      if (settling) await settling;
      if (beforePi.signal.aborted) {
        // Only a Stop keeps the conversation this compaction was asked for on screen.
        if (waitedOn && this.runtime?.session === waitedOn) this.emit({ type: "compactionAborted", trigger: "manual", willRetry: false, timestamp: Date.now() });
        return;
      }
      // pi's `compact()` aborts the run it finds open (agent-session.js:2387 in pi-coding-agent 1.10.0), one no send opened included.
      if (this.runOf(waitedOn)?.streaming) {
        this.emit({ type: "notification", message: l("Finish or stop the current turn before compacting."), notificationType: "warning" });
        return;
      }
      if (this.design.role()) await this.design.readLink();
      const session = this.runtime?.session;
      if (!session) {
        this.emit({ type: "error", message: l("Failed to initialize the chat") });
        return;
      }
      if (!this.sendsTo(session, target)) {
        this.returnPrompt(instructions ? `/compact ${instructions}` : "/compact", undefined, "conversationChanged");
        return;
      }
      const readOnly = this.readOnlyRefusal();
      if (readOnly) {
        this.emit({ type: "error", message: readOnly });
        return;
      }
      const adopting = this.adoptShownModelIfRunnable();
      if (adopting) {
        await adopting;
        if (beforePi.signal.aborted) {
          if (this.runtime?.session === session) this.emit({ type: "compactionAborted", trigger: "manual", willRetry: false, timestamp: Date.now() });
          return;
        }
        if (this.runtime?.session !== session) {
          this.returnPrompt(instructions ? `/compact ${instructions}` : "/compact", undefined, "conversationChanged");
          return;
        }
      }
      const refusal = this.modelRefusal();
      if (refusal) {
        this.refuseForModel(instructions ? `/compact ${instructions}` : "/compact", undefined, refusal);
        return;
      }
      onAccepted?.();
      this.commitShownModel();
      const trimmed = instructions?.trim();
      // From here a Stop aborts the compaction through pi (`abort()` runs `abortCompaction()`, agent-session.js:2138 in pi-coding-agent 1.10.0).
      this.compactionBeforePi = null;
      try {
        await this.pinned(() => session.compact(trimmed && trimmed.length > 0 ? trimmed : undefined));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // pi emits `compaction_end` and then rethrows the same failure, so the adapter has usually
        // already put a card on screen for it. Only what the adapter left unreported belongs here.
        if (this.adapter.takeCompactionReported()) {
          log("[PiSession] compact outcome already reported by the adapter: %s", message);
        } else if (isNothingToCompact(message)) {
          log("[PiSession] compact skipped: nothing to compact (session too small)");
          this.emit({ type: "notification", message: l("The conversation is too short to compact yet."), notificationType: "info" });
        } else {
          log("[PiSession] compact failed: %O", err);
          this.emit(failureCard(session.model?.provider, session.model?.id, message));
        }
      }
    } finally {
      if (this.compactionBeforePi === beforePi) this.compactionBeforePi = null;
      this.compacting = false;
      // What the user queued goes first; a delivery the compaction deferred lands after it, or now.
      this.sendAfterSettle();
      this.design.idle();
    }
  }

  /** The `damocles.autoCompact` config, read live so a mid-session change applies on the next call. */
  private autoCompactConfig(): AutoCompactConfig {
    return this.options.platform.settings.get<AutoCompactConfig>("damocles.autoCompact", { enabled: false, triggerPercent: 80 }, this.options.settingsFolder);
  }

  /**
   * Apply the panel's auto-compaction preference to the shared pi settings manager (US-030). `enabled`
   * is written durably via `setCompactionEnabled` (it survives the settings manager's frequent `save()`
   * rebuilds and defeats pi's default-on), and the model-dependent `reserveTokens` is refreshed from the
   * configured trigger percent. Called on bind and on the config-change handler.
   */
  private applyCompactionConfig(): void {
    if (this.folder === null) return;
    const sm = this.folder.services.settingsManager;
    const cfg = this.autoCompactConfig();
    sm.setCompactionEnabled(cfg.enabled);
    if (cfg.enabled) this.refreshCompactionReserve(cfg);
  }

  /**
   * Apply `damocles.cacheWarming` to the shared pi settings manager. pi's `CacheWarmer` reads the mode
   * through `getCacheWarmingMode()`, which reads `globalSettings.cacheWarming`. That is a different
   * field from the one `applyOverrides` writes, so only `setCacheWarmingMode` has any effect here.
   */
  private applyCacheWarmingConfig(): void {
    if (this.folder === null) return;
    const sm = this.folder.services.settingsManager;
    sm.setCacheWarmingMode(cacheWarmingSetting());
  }

  /**
   * Set both again where pi's re-read of the folder's settings manager dropped them: a reload replaces the
   * global layer from the file, which lacks a value pi could not write to it while the file was unusable.
   */
  private reapplyPiSettings(): void {
    if (this.folder === null) return;
    const global = this.folder.services.settingsManager.getGlobalSettings();
    if (global.compaction?.enabled !== this.autoCompactConfig().enabled) this.applyCompactionConfig();
    if (global.cacheWarming !== cacheWarmingSetting()) this.applyCacheWarmingConfig();
  }

  /**
   * Refresh pi's compaction `reserveTokens` for the current model. pi auto-compacts when
   * `contextTokens > contextWindow − reserveTokens`, so a trigger at N% means reserving the remaining
   * (100−N)% of the window. Applied via `applyOverrides` (effective-only); re-applied at each turn start
   * because the model — and thus the window — can change, and a settings `save()` can drop the override.
   * The settingsManager is process-wide, so panels on different models last-writer-win on this override;
   * that is intentional and harmless precisely because each panel re-asserts its own value at turn start.
   */
  private refreshCompactionReserve(cfg = this.autoCompactConfig()): void {
    if (!cfg.enabled || this.folder === null) return;
    const sm = this.folder.services.settingsManager;
    const budget = resolveCompactionBudget(cfg, this.modelValue, this.contextWindowForCurrentModel());
    sm.applyOverrides({
      compaction: {
        enabled: true,
        reserveTokens: budget.reserveTokens,
        // Omitted when unset so pi's own keepRecentTokens default stands.
        ...(budget.keepRecentTokens !== undefined ? { keepRecentTokens: budget.keepRecentTokens } : {}),
      },
    });
  }

  /** Read per call, never cached, so a settings edit lands without a reload. The shared manager is right
   *  in every context: the per-subagent one is seeded from the same settings and overrides `compaction`. */
  private shellOptions(): ShellOptions {
    const sm = this.folder?.services.settingsManager;
    const commandPrefix = sm?.getShellCommandPrefix();
    const shellPath = sm?.getShellPath();
    // a daemon's core: the git credential relay and, while the pinned client forwards its agent, that client's socket
    const host = this.options.platform;
    const credentials = spawnCredentialVariables(process.env, installedCredentialRelay(), host.remote ? { socket: agentSocketPath(host) } : undefined);
    const worktreeEnv = this.worktree.shellEnvironment();
    const env = worktreeEnv === undefined && Object.keys(credentials).length === 0 ? undefined : { ...credentials, ...worktreeEnv };
    return {
      ...(commandPrefix !== undefined ? { commandPrefix } : {}),
      ...(shellPath !== undefined ? { shellPath } : {}),
      ...(env !== undefined ? { env } : {}),
    };
  }

  /**
   * The hosts this chat's tools, and its agents', may reach unasked: those of its working folder and project, resolved, and of the
   * open project folders as written, since a realpath of an offline share would hold every call.
   */
  private allowedNetworkHosts(): Promise<ReadonlySet<string>> {
    return networkHostsOf([...new Set([this.cwd, identityFolder(this.cwd)])], this.options.platform.workspaceFolders.folders().map((folder) => folder.fsPath));
  }

  /** The machine this chat's tools, and its agents', run on: its allowed network hosts, the PowerShell tool's lookup, and the shell tools' home and lookup folders. */
  private chatMachine(): ChatMachine {
    return {
      platform: process.platform,
      allowedNetworkHosts: () => this.allowedNetworkHosts(),
      powerShellSearch: () => {
        const pi = getPiCodingAgent();
        if (!pi) return Promise.reject(new Error("The PowerShell program lookup needs pi, which is not loaded"));
        return powerShellSearch(pi, this.shellOptions().env);
      },
      homeFolders: () => this.shellToolEnv().then(shellHomeFolders),
      lookupFolders: () => this.shellToolEnv().then(shellLookupFolders),
      shellPath: () => this.shellOptions().shellPath,
      commandPrefix: () => this.shellOptions().commandPrefix,
      shellEnvironment: () => this.shellToolEnv(),
    };
  }

  /** The environment both shell tools start with (`shellToolEnv`). */
  private shellToolEnv(): Promise<NodeJS.ProcessEnv> {
    const pi = getPiCodingAgent();
    if (!pi) return Promise.reject(new Error("The shell tools' environment needs pi, which is not loaded"));
    return Promise.resolve(shellToolEnv(pi, this.shellOptions().env));
  }

  /**
   * One shell call's git credential takeover (docs/invariants.md "GitHub and GitLab accounts"): one non-empty
   * GIT_CONFIG_PARAMETERS from the managed set, and the helper variables of a registration for that call's shell alone,
   * naming its tool call and, on a daemon's core, the client its turn is pinned to. A failed registration leaves a nonce no
   * server accepts, so a managed server's git fails rather than reach the user's own helpers past the agent-shell switch.
   */
  private async shellCredentials(toolCallId: string): Promise<ShellCredentialLease | undefined> {
    const takeover = installedCredentialHelper();
    const panelId = this.options.panelId;
    if (!takeover || panelId === undefined || this._disposed) return undefined;
    const clientId = this.options.platform.remote ? runPin()?.clientId : undefined;
    const origin: GitCredentialOrigin = { kind: "agentShell", panelId, sessionId: this.currentSessionId ?? panelId, toolCallId, ...(clientId !== undefined ? { clientId } : {}) };
    const inherited = process.env["GIT_CONFIG_PARAMETERS"];
    const params = asConfigParams(takeover.entries(origin), inherited);
    const configParams: Record<string, string> = params !== undefined && params !== inherited ? { GIT_CONFIG_PARAMETERS: params } : {};
    // on a daemon's core the relay's helper answers every URL: the call's own nonce replaces the relay's terminal one there,
    // whatever the managed set, so its git always asks as an agent shell
    if (configParams["GIT_CONFIG_PARAMETERS"] === undefined && !installedCredentialRelay()) return undefined;
    let registration: CredentialRegistration;
    try {
      registration = await takeover.register(origin);
    } catch (err) {
      log(`[git-credential] an agent shell's credential registration failed, so its git gets no managed server's credentials: ${err instanceof Error ? err.message : String(err)}`);
      return { env: { [CREDENTIAL_NONCE_VARIABLE]: "pending", ...configParams }, heldBy: () => undefined, release: () => undefined };
    }
    let held = false;
    return {
      env: { ...registration.env, ...configParams },
      heldBy: (shell) => {
        held = true;
        shell.leftRunning.then((left) => {
          // a job the shell left keeps asking until the session job closes, which kills it
          if (left && !this._disposed) this.backgroundShellCredentials.add(registration);
          else registration.dispose();
        }, (err: unknown) => {
          log(`[git-credential] an agent shell ended without closing, so its credential registration ends: ${err instanceof Error ? err.message : String(err)}`);
          registration.dispose();
        });
      },
      release: () => {
        if (!held) registration.dispose();
      },
    };
  }

  /**
   * D62's isolation for this chat and its agents, with the prefix and shell pi's bash tool runs from `shellOptions()`, and
   * the environment both shell tools start with: `process.env`, then PATH and pi's session variables, which pi's
   * `resolveSpawnContext` sets per call and so are left without a value, then the worktree's variables. Built per call,
   * since `process.env` and the worktree may change; it holds secrets, so it is never logged.
   */
  private worktreeIsolation(): WorktreeIsolation | undefined {
    const isolation = this.worktree.isolation();
    if (!isolation) return undefined;
    const { commandPrefix, shellPath, env } = this.shellOptions();
    const environment: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined) environment[name] = value;
    // pi's getShellEnv adds its bin folder under the spelling process.env gives PATH.
    const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
    for (const name of [pathKey, ...PI_SPAWN_VARIABLES]) environment[name] = undefined;
    Object.assign(environment, env);
    return { ...isolation, environment, ...(commandPrefix ? { commandPrefix } : {}), ...(shellPath !== undefined ? { shellPath } : {}) };
  }

  reset(): void {
    this.stopSends(true);
    this.dropPendingOpenAIPick();
    this.processingFlag = false;
    // The replacement session disposes the old one, which aborts whatever turn it was running.
    this.setTurnState("idle", { kind: "cancelled" });
    this._budgetStopRequested = false;
    // The old run streams until the replacement aborts it, so its queue is dropped here and every message goes back.
    this.returnQueue(this.runtime?.session, true);
    this.queuedPrompts.withdraw();
    // The replaced session takes its undelivered notes with it, so nothing here can shadow a later batch.
    this.injectedNotes = [];
    // Kill any in-flight subagents and drop their completed records so a fresh session starts clean.
    this.subagentManager?.abortAll("reset");
    this.subagentManager?.clearCompleted();
    // A context clear with a team running aborts it (its create_team tool returns the partial synthesis).
    this.options.teamService?.cancelActiveTeam("reset");
    // The aborted agents above never close their own tabs (only success does), and their scopes are
    // dropped as they settle — so reclaim every tab this conversation opened before starting the next.
    this.releaseBrowserScopes();
    // newSession() zeroes the parent session's cost; reset the adapter baselines to match so the budget
    // meter doesn't carry stale subagent/parent dollars across the context clear.
    this.adapter.resetCostBaseline();
    // A fresh session must not re-open a prior resume target, and is eligible for a new AI title. The
    // fork target is retired the same way — otherwise `pendingSessionId` keeps naming a branch this
    // panel has let go of, and after a detach that means reporting a session id whose file is gone.
    this.resumeSessionId = null;
    this.resumeRequest?.settle(RESUME_CANCELLED);
    this.resumeRequest = null;
    if (this.options.forkContext) this.options.forkContext.consumed = true;
    this.syncSessionLeases();
    this.titleGenerationAttempted = false;
    // The continuation session computes its own plan path from its own first message (clear-context).
    this._firstUserMessage = null;
    // A fresh session reads the now-current tool set on build, so any deferred MCP reload is moot.
    this.mcpReloadPendingAfterTurn = false;
    const runtime = this.runtime;
    if (!runtime) {
      // The dropped resume or fork target was the stored session id; with a runtime, the rebind republishes.
      this.publishSessionState();
      return;
    }
    // newSession() disposes the old AgentSession (which aborts any in-flight turn) and installs a
    // fresh idle one via setRebindSession. Track the promise so a sendMessage that follows
    // synchronously (plan "clear context & start fresh") waits for the fresh session.
    //
    // Chain off any in-flight replacement so two rapid reset()/clear() calls run newSession()
    // serially, not concurrently — concurrent replacements interleave the rebind callbacks and can
    // leave registeredSessionId on an intermediate session / double-register panels. Also chain off any
    // in-flight MCP reload so newSession() can't dispose the session under a live session.reload().
    const priorReload = this.mcpReloadPromise;
    // Callers clear the webview with the reset, so the aborted turn's tail (partial answer, settle, usage) must not reach it or the zeroed meter.
    this.unsubscribe?.();
    this.unsubscribe = null;
    // The turn is stopped before the drain, so no tool runs after the reset, and its settle queues the
    // turn's finalize, which lands only while the old session is still installed.
    const checkpoints = this.checkpointService;
    // Destructive work is sequenced off `whenReplaced()`, so this promise must report reality: a
    // replacement that threw, or that a `session_before_switch` handler cancelled, leaves the OLD
    // session installed and still able to write. Swallowing that here would let a caller delete the
    // file out from under a live writer. The prior attempt is chained off for serialization only —
    // `.catch` before it so one failure doesn't poison every later reset.
    // pi's setModel appends to the session it switches, so the replacement (and a delete after it) waits for it; the
    // turn is stopped first, because a model_select hook pi awaits there can take a minute.
    const modelSwitch = this.modelSwitch;
    const replacement = (this.resetPromise ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (priorReload ? priorReload.catch(() => undefined) : undefined))
      .then(() => runtime.session.abort())
      .then(() => modelSwitch)
      .then(() => checkpoints?.drain(CHECKPOINT_DRAIN_MS))
      .then(async () => {
        // A dispose that began meanwhile tears the runtime down with the old session, so nothing is created on it,
        // and a runtime an earlier failed replacement released builds nothing either.
        if (this._disposed || this.runtime !== runtime) return;
        // Refused before pi's teardown, so the session left stays bound.
        await assertFolderPresent(this.cwd).catch((err: unknown) => {
          void this.options.platform.notifications.error(errorTextOf(err));
          throw err;
        });
        if (this._disposed || this.runtime !== runtime) return;
        const left = runtime.session;
        const replacing = runtime.newSession();
        this.piReplacement = replacing.then(() => undefined, () => undefined);
        try {
          const { cancelled } = await replacing;
          if (cancelled) throw new Error("session replacement was cancelled");
        } catch (thrown) {
          const err = await folderFailure(this.cwd, thrown);
          if (await this.releaseIfTornDown(runtime, left)) {
            if (isFolderAbsent(err)) tellFolderAbsent(this.options.platform, err, this.locatable);
            else void this.options.platform.notifications.error(l("Damocles could not open a new conversation: {0}", errorTextOf(err)));
          }
          throw err;
        } finally {
          this.piReplacement = null;
        }
      });
    // Logging hangs off a SEPARATE handle, so the rejection stays observable to `whenReplaced()`
    // callers while never surfacing as an unhandled rejection when nobody awaits it.
    replacement.catch((err) => {
      log("[PiSession] reset newSession failed: %O", err);
      // A replacement that failed before pi's teardown leaves the old session installed and writable, so it reports to the webview again unless a later reset or a rebind took over.
      if (this.resetPromise === replacement && this.unsubscribe === null && !this._disposed && this.runtime === runtime) this.subscribeEvents(runtime.session);
    });
    // After the logging handle, which reads `resetPromise` before the replacement stops being the one in flight.
    this.trackReplacement(replacement);
  }

  clear(): boolean {
    // A design chat keeps its conversation, which holds its design's decisions and briefs (D70).
    if (this.design.isDesignChat()) {
      this.emit({ type: "notification", message: l("A design chat keeps its conversation. Use Rewind in this chat to go back, or StartDesign in the main chat for a fresh design."), notificationType: "info" });
      return false;
    }
    const replaced = this.storedSessionId;
    this.reset();
    // a failed or cancelled replacement leaves the conversation installed, and reset's own handle logs it
    if (replaced !== null) {
      void this.whenReplaced().then(() => {
        if (!this._disposed && this.storedSessionId !== replaced) this.options.onConversationCleared?.(replaced);
      }, () => undefined);
    }
    return true;
  }

  /** Resolve once any in-flight session replacement (reset/clear → newSession) has finished, so the
   *  old AgentSession is disposed and can no longer append. Resolved immediately when none is pending. */
  whenReplaced(): Promise<void> {
    return this.resetPromise ?? Promise.resolve();
  }

  // The images the user attached to this chat's messages, in order, for ThemeSet's asset.from.attachment.
  private themeAttachedImages(): ReadonlyArray<{ readonly data: string; readonly mimeType: string }> {
    return attachedImagesOf(this.runtime?.session.sessionManager.getBranch() ?? []);
  }

  /** Whether web search and image generation can serve a theme asset source now: the switches GenerateImage and WebFetch follow. */
  private themeSourceReach(): ThemeSourceReach {
    const imageOn = this.options.platform.settings.get<boolean>(IMAGE_ENABLED_SETTING, false) && !this.disabledToolSet().has(TOOL_GENERATE_IMAGE);
    const availability = imageAvailability(this.imageModelId(), this.imageRuntime());
    return { webSearch: isWebSearchEnabled(), imageGeneration: !imageOn ? "off" : availability.available ? "on" : availability.reason };
  }

  /** The chat's own project for a project look: a chat worktree's is its project's, keyed as the desktop lists it. */
  private themeProject(): { readonly key: string; readonly name: string } {
    const folder = this.themeFolder();
    return { key: folderKey(folder), name: path.basename(folder) || folder };
  }

  private themeFolder(): string {
    return worktreeProjectOf(this.cwd) ?? this.cwd;
  }

  /** This computer's store for its own chats; on a daemon's core the device the turn is pinned to, which maps the folder to its project. */
  private themeBackend(host: ThemeToolsHost): ThemeBackend {
    if ("relayed" in host) return relayedThemeBackend({ remote: host.relayed, folder: () => this.themeFolder() });
    return createLocalThemeBackend(host, { project: () => this.themeProject() });
  }

  /** The theme tools' chat: the session they run in, remembered so its drafts go with the panel. */
  private themeChat(): { readonly id: string; readonly title?: string } | undefined {
    const session = this.runtime?.session;
    if (!session) return undefined;
    this.themeDraftSessions.add(session.sessionId);
    const title = session.sessionManager.getSessionName();
    return { id: session.sessionId, ...(title ? { title } : {}) };
  }

  /** Every draft the theme tools made in this panel's sessions goes with it. */
  private disposeThemeDrafts(): void {
    const host = this.options.themeTools;
    // a relayed chat's drafts are the device's, which expires them
    if (!host || "relayed" in host) return;
    for (const sessionId of this.themeDraftSessions) {
      host.themes.drafts.removeOwnedBy({ authority: host.authority, sessionId })
        .catch((err: unknown) => log("[PiSession] the theme drafts of session %s could not be removed: %O", sessionId, err));
    }
    this.themeDraftSessions.clear();
  }

  dispose(): Promise<void> {
    const disposal = this.runDispose();
    this.disposal = disposal;
    return disposal;
  }

  private async runDispose(): Promise<void> {
    const reviewSettled = this.chatReview.dispose();
    this.worktree.dispose();
    this.design.dispose();
    this.designSettingSubscription.dispose();
    this.screenshotGrantRevoked?.dispose();
    this.servedPagesBinding?.dispose();
    this.disposeThemeDrafts();
    // Before `_disposed`, which silences `emit`: nothing queued or still on its way to pi was sent, so it goes back to the composer.
    this.returnQueue(this.runtime?.session, true);
    this.stopSends(true);
    this._disposed = true;
    this.lifetimeController.abort();
    // Before any await, so no queued switch binds a session on the runtime this tears down.
    for (const queued of this.queuedSwitches) queued.cancelled = true;
    this.stopUnwantedStartRead();
    this.resumeRequest?.settle(RESUME_CANCELLED);
    // Closing the session job is what kills whatever this panel's shells left running: the job object's
    // kill-on-close on Windows, the EOF the sentinel is waiting for on POSIX.
    this.shellJob.dispose();
    // After the job, so a still-registered call's process is already on its way to being killed; a tool whose promise
    // never settles would otherwise leave this session reachable through the entry's delivery closure.
    this.shellCancel.clear();
    for (const registration of this.backgroundShellCredentials) registration.dispose();
    this.backgroundShellCredentials.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unpersistedImages.clear();
    // The adapter outlives every session replacement, so its timers are released here and not in
    // bindSession's unsubscribe, which fires on a mere rebind.
    this.adapter.dispose();
    // Both listeners close over this session, so a prompt map outliving the panel (the handler is
    // supplied by the caller) would keep publishing into a webview that is gone.
    this.options.permissionHandler.setPendingPromptsListener(null);
    this.uiContext.setPendingChangedListener(null);
    this.options.permissionHandler.setPromptOwnerResolver(null);
    this.options.teamService?.setRunListener(null);
    this.activityListener = null;
    this.turnSettledListener = null;
    this.uiContext.cancelAll();
    // Tear down any active team (aborts its agents + resolves the create_team tool) — the service is
    // owned by the panel, so the panel disposes it. Awaited below, so its shutdown seal lands before the host exits.
    const teamSealed = this.options.teamService?.dispose();
    // Tear down the subagent engine: abort + dispose all nested sessions; unsubscribe from the shared
    // folder registry (which is owned by FolderRuntime and shared across panels — never disposed here).
    this.subagentManager?.dispose();
    this.subagentManager = null;
    this.agentRegistry = null;
    this._agentsUnsub?.();
    this._agentsUnsub = null;
    this._configUnsub?.dispose();
    this._configUnsub = null;
    // Abort any in-flight `/btw` asides. They run as direct `createSubagentSession`s on the folder
    // runtime (not this.runtime, not the AgentManager), so nothing above reaches
    // them — without this they keep streaming their model call until full extension shutdown.
    if (this.btwSessions.size > 0) {
      const folder = this.requireFolder();
      for (const { session, ac } of this.btwSessions.values()) {
        ac.abort();
        void session.abort().catch(() => {});
        folder.forgetSubagentSession(session);
      }
      this.btwSessions.clear();
    }
    // A replacement already inside pi installs its session on this runtime, which the teardown below must dispose.
    if (this.piReplacement) await this.piReplacement;
    // Stopped while the panel is still registered, so a tool call the turn makes meanwhile reaches this
    // panel's gate instead of the unregistered fallback, and the turn's settle queues its finalize.
    try {
      await this.runtime?.session.abort();
    } catch (err) {
      log("[PiSession] aborting the turn on dispose failed: %O", err);
    }
    // The last turn's record lands only while the runtime is still up and the service registered.
    await this.checkpointService?.drain(CHECKPOINT_DRAIN_MS);
    await teamSealed;
    // A folder's release, and a worktree's removal after it, wait for the closing sessions, so the review's last git read there ends first.
    await reviewSettled;
    await this.releaseRuntime();
    this.releaseBrowserScopes();
  }

  /** A replacement that rejected after pi tore `left` down (agent-session-runtime.js:121-146 in pi-coding-agent 1.10.0) left this chat no live session, so the runtime goes and the next start builds one. */
  private async releaseIfTornDown(runtime: AgentSessionRuntime, left: AgentSession): Promise<boolean> {
    if (this._disposed || this.runtime !== runtime || !this.tornDown.has(left)) return false;
    await this.releaseRuntime();
    this.startPromise = null;
    this.publishSessionState();
    return true;
  }

  /** Release the runtime with its session, registrations, subscription, checkpoint service and lease; a release in flight is joined. */
  private releaseRuntime(): Promise<void> {
    this.runtimeRelease ??= this.runReleaseRuntime().finally(() => {
      this.runtimeRelease = null;
    });
    return this.runtimeRelease;
  }

  private async runReleaseRuntime(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    // Unregistered before the runtime is disposed, so no new hook can look the checkpoint service up; the
    // runtime emits `session_shutdown` to the extension runner, and a handler on that still needs a live
    // checkpoint service, so the service is only torn down after.
    if (this.registeredSessionId) {
      this.unregisterFromRuntime(this.requireFolder(), this.registeredSessionId);
      this.registeredSessionId = null;
    }
    try {
      // The runtime owns the AgentSession it created via the factory and disposes it here; the
      // session was never registered with the folder runtime (createSession), so there is nothing to forget.
      // A session pi already tore down got its `session_shutdown`; runtime.dispose only repeats that teardown (agent-session-runtime.js:121-132, :329-338 in pi-coding-agent 1.10.0).
      if (this.runtime && !this.tornDown.has(this.runtime.session)) await this.runtime.dispose();
    } catch (err) {
      log("[PiSession] dispose failed: %O", err);
    }
    this.runtime = null;
    // After the runtime's teardown, which can still append the aborted turn to the file.
    this.syncSessionLeases();
    this.checkpointService?.dispose();
    this.checkpointService = null;
  }

  /** An agent's browser scope at its settle; on a daemon's core its tabs are on the client showing the chat, which disposes it. */
  private disposeAgentBrowserScope(scopeId: string, closeTabs: boolean): void {
    const browser = this.options.browser;
    if (!browser) return;
    const remote = this.options.platform.remote;
    if (!remote) {
      browser.service.disposeScope(scopeId, closeTabs);
      return;
    }
    void remote.browserRelease(browser.chat, scopeId, closeTabs).catch((err: unknown) => {
      log(`[PiSession] The client could not release browser scope ${scopeId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Reclaim every browser tab scope this session handed out, closing the tabs failed agents left open
   *  for inspection. Runs when the conversation ends (dispose) or is replaced (reset/clear). On a daemon's core the
   *  tabs are on the client showing the chat, which discards each scope there. */
  private releaseBrowserScopes(): void {
    const browser = this.options.browser;
    const remote = this.options.platform.remote;
    for (const scopeId of this.ownedBrowserScopes) {
      if (!remote) browser?.service.discardScope(scopeId);
      else if (browser) {
        void remote.browserDiscard(browser.chat, scopeId).catch((err: unknown) => {
          log(`[PiSession] The client could not discard browser scope ${scopeId}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
    this.ownedBrowserScopes.clear();
  }

  /** The user's stop of one subagent, foreground or background; the turn goes on. The record's completion is
   *  the authoritative card and task outcome, so the caller posts none. It requests no interruption notice:
   *  the agent's result already carries the stop note and resume call. */
  stopSubagent(agentId: string): boolean {
    return this.subagentManager?.abort(agentId, "user") ?? false;
  }

  /** Running + queued subagents, then live team members, for the `/steer` second-stage picker. */
  listSteerTargets(): SteerTargetInfo[] {
    return [...(this.subagentManager?.listActive() ?? []), ...(this.options.teamService?.listSteerTargets() ?? [])];
  }

  /**
   * The user's `/steer` path: a subagent first, then a live team member. `steerSubagent` stays
   * subagent-only because the shell-cancel note path and the `SteerSubagent` tool rely on that.
   */
  async steerTarget(agentId: string, rawMessage: string, images: ImageBlock[] | undefined, requestId: string): Promise<void> {
    const message = rawMessage.trim();
    // `images` is unvalidated webview input: a malformed payload fails visibly and delivers nothing.
    const parsedImages = images === undefined ? undefined : parseSteerImages(images);
    if (parsedImages === null) {
      this.emit({ type: "subagentSteered", agentId, toolUseId: null, message, requestId, status: 'failed' });
      return;
    }
    const steerImages = parsedImages?.length ? parsedImages : undefined;
    if (!message && !steerImages) return;
    const outcome = this.subagentManager?.getRecord(agentId) ? null : this.options.teamService?.steerMember(agentId, message, steerImages);
    if (!outcome) {
      await this.steerSubagent(agentId, message, steerImages, requestId);
      return;
    }
    const description = `${outcome.teamTitle} · ${outcome.memberName}`;
    this.emit({
      type: "subagentSteered",
      agentId,
      toolUseId: null,
      description,
      message,
      requestId,
      ...(steerImages && outcome.status === 'steered' ? { images: steerImages } : {}),
      status: outcome.status,
      team: { teamId: outcome.teamId, teamTitle: outcome.teamTitle, memberName: outcome.memberName, role: outcome.role },
    });
    if (outcome.status !== 'steered') return;
    const session = this.runtime?.session;
    if (!session) return;
    try {
      session.sessionManager.appendCustomEntry(DAMOCLES_STEER_ENTRY, { agentId, description, message, ...(steerImages ? { images: steerImages } : {}) });
    } catch (err) {
      log("[PiSession] recordSteer failed: %O", err);
    }
  }

  /** Deliver a user-typed `/steer <id> [message]`, with any pasted images, directly to a running/queued subagent (no model turn).
   *  Emits `subagentSteered` so the webview can echo the amber chip + overlay user message. The emission
   *  lives here (not in AgentManager) because the chip is a USER-action echo — the model's SteerSubagent
   *  tool must never produce chips. On a delivered/queued steer, records it on the subagent's `userSteers`
   *  so the parent becomes aware when it consumes the result. */
  async steerSubagent(agentId: string, message: string, images?: ImageBlock[], requestId?: string): Promise<void> {
    // A steer with neither text nor images carries no instruction and would persist a marker `isSteerData`
    // rejects on reload; the webview already blocks it, so this is a boundary guard, not a user-facing error path.
    if (!message.trim() && !images?.length) return;
    const status = (await this.subagentManager?.steer(agentId, message, images)) ?? 'not-found';
    const record = this.subagentManager?.getRecord(agentId);
    const delivered = status === 'steered' || status === 'queued';
    const imageFields = delivered && images?.length ? { images } : {};
    this.emit({
      type: "subagentSteered",
      agentId,
      toolUseId: record?.toolCallId ?? null,
      ...(record?.type ? { agentType: record.type } : {}),
      ...(record?.description ? { description: record.description } : {}),
      message,
      ...imageFields,
      ...(requestId ? { requestId } : {}),
      status,
    });
    if (delivered && record) {
      (record.userSteers ??= []).push({ message, ...(images?.length ? { imageCount: images.length } : {}) });
      // Persist a standalone marker so a reloaded session replays the amber "You steered" chip in place.
      // Fail-soft, mirroring recordMidStreamMarker: a write error must never break the steer.
      const session = this.runtime?.session;
      if (session) {
        try {
          session.sessionManager.appendCustomEntry(DAMOCLES_STEER_ENTRY, {
            agentId,
            ...(record.type ? { agentType: record.type } : {}),
            ...(record.description ? { description: record.description } : {}),
            message,
            ...imageFields,
          });
        } catch (err) {
          log("[PiSession] recordSteer failed: %O", err);
        }
      }
    }
  }

  // ---- model --------------------------------------------------------------

  /** Queued as a model switch is, so a prompt waits for it and a pick requested before it commits first, which `claim` then refuses. */
  takeNewChatModel(model: string | undefined, claim: () => boolean): Promise<boolean> {
    const priorReset = this.resetPromise;
    const taken = (this.modelSwitch ?? Promise.resolve())
      .then(() => priorReset?.catch(() => undefined))
      .then(() => this.applyNewChatModel(model, claim));
    const switched = taken.then(() => undefined, (err: unknown) => log("[PiSession] taking a new chat's model failed: %O", err));
    this.modelSwitch = switched;
    void switched.finally(() => {
      if (this.modelSwitch === switched) this.modelSwitch = null;
    });
    return taken;
  }

  private async applyNewChatModel(model: string | undefined, claim: () => boolean): Promise<boolean> {
    await this.ensureStarted();
    const empty = (): boolean => !this._disposed && this.storedSessionId === null && !this.hasConversation();
    let session = this.runtime?.session;
    // a pick waiting for an OpenAI sign-in is the chat's own choice
    const unclaimed = (): boolean => !session || this.runtime?.session !== session || !empty() || this.pendingOpenAIPick !== null;
    if (unclaimed()) return false;
    const piRuntime = PiRuntime.get();
    const unreached = await this.readModelDefinitions(piRuntime, "newChat.syncProviders");
    if (!session || unclaimed() || !claim()) return false;
    this.modelValue = model ?? DEFAULT_FALLBACK_MODEL;
    this.modelIsFactoryDefault = model === undefined;
    this.resolveInitialModel();
    if (unreached) this.warnProviderUnreached(piRuntime, unreached);
    // a model that cannot run is refused at every send whatever pi holds, and its adoption hands pi the definition then
    let target = this.desiredModel;
    while (target && !piRunsDefinition(session.model, target)) {
      const applied: AgentSession = session;
      const running: Model<Api> = target;
      const adopted = await applied.setModel(running).then(
        () => true,
        (err: unknown) => {
          log("[PiSession] pi refused model %s: %O", this.modelValue, err);
          return piRunsDefinition(applied.model, running);
        },
      );
      if (this._disposed) return false;
      if (this.runtime?.session === applied) {
        if (!adopted) target = this.desiredModel = undefined;
        break;
      }
      // a replacement installed meanwhile is given the model too, while the chat is still empty
      session = this.runtime?.session;
      if (!session || !empty()) return false;
    }
    // the level a new chat starts on, over any default level pi's setModel applied
    if (target) session.setThinkingLevel(this.resolveThinkingLevel());
    this.publishAccountInfo();
    this.publishModel();
    return true;
  }

  /**
   * Switches run one at a time in request order, after any session replacement requested before them, and a
   * prompt waits for them, so the last model picked is the one a turn runs on.
   */
  setModel(model?: string): Promise<void> {
    if (!model) return Promise.resolve();
    const epoch = this.dropPendingOpenAIPick();
    const priorReset = this.resetPromise;
    const switched = (this.modelSwitch ?? Promise.resolve())
      .then(() => priorReset?.catch(() => undefined))
      .then(() => this.switchModel(model, epoch))
      .catch((err) => log("[PiSession] model switch failed: %O", err));
    this.modelSwitch = switched;
    void switched.finally(() => {
      if (this.modelSwitch === switched) this.modelSwitch = null;
    });
    return switched;
  }

  /**
   * The end of an OpenAI sign-in the user ran: a pick refused for want of it is applied once it succeeded and dropped
   * otherwise, so no later credential change switches the chat.
   */
  openaiSignInEnded(signedIn: boolean): Promise<void> {
    const pick = this.pendingOpenAIPick;
    this.pendingOpenAIPick = null;
    return signedIn && pick ? this.setModel(pick) : Promise.resolve();
  }

  /** Returns the epoch a refusal must still see to arm a pick. */
  private dropPendingOpenAIPick(): number {
    this.pendingOpenAIPick = null;
    return ++this.openaiPickEpoch;
  }

  /** `modelValue` and `desiredModel` change only after pi adopted the model; every outcome publishes the committed one. */
  private async switchModel(model: string, epoch: number): Promise<void> {
    await this.ensureStarted().catch((err) => log("[PiSession] model switch found no session: %O", err));
    const session = this.runtime?.session;
    const piRuntime = PiRuntime.get();
    const modelRuntime = piRuntime.modelLookup;
    if (this._disposed) return;
    if (!session || !modelRuntime) {
      this.publishModel();
      return;
    }
    const openaiAuth = piRuntime.getOpenAIAuthStatus();
    const resolution = resolvePiModel(model, modelRuntime, openaiAuth, this.preferOpenAIApiKey());
    const unjudged = !resolution.authed && this.clientValuesPending();
    const target = resolution.authed || unjudged ? resolution.model : undefined;
    if (!target) {
      this.refuseModel(model, resolution, openaiAuth, epoch);
      this.publishModel();
      return;
    }
    // pi appends a model_change entry even for the model it already runs, which it holds while the chat has none it can run.
    const piRuns = model === this.modelValue && piRunsDefinition(session.model, target);
    if (piRuns && this.desiredModel) {
      this.modelIsFactoryDefault = false;
      this.publishModel();
      return;
    }
    // pi's setModel rejects when its own auth check fails, and has then not adopted the model; in a turn pin an unjudged
    // model's check waits behind Sign-in needed until the device's sign-ins are known, or a Stop ends it.
    const stopped = this.pinStop.signal;
    const adopted = piRuns || await (unjudged ? this.pinned(() => session.setModel(target)) : session.setModel(target)).then(
      () => true,
      (err: unknown) => {
        log("[PiSession] pi refused model %s: %O", model, err);
        return piRunsDefinition(session.model, target);
      },
    );
    if (this._disposed) return;
    // A replacement session was built from the previous `desiredModel`, so the switch is applied to it too.
    if (adopted && this.runtime?.session !== session) return this.switchModel(model, epoch);
    if (adopted) {
      this.modelIsFactoryDefault = false;
      this.modelValue = model;
      this.desiredModel = target;
      // pi's setModel applied its own default level for the model, recorded in the session file.
      session.setThinkingLevel(this.resolveThinkingLevel());
      this.publishAccountInfo();
    } else if (!(unjudged && stopped.aborted)) {
      this.notifyModelRefused(this.credentialNeeded(model, target.provider));
    }
    this.publishModel();
  }

  private refuseModel(model: string, resolution: ModelResolution, openaiAuth: OpenAIAuthStatus, epoch: number): void {
    // a host takes no sign-in, so a provider only the host's own credential serves asks for none
    const hostOnly = resolution.model ? this.hostSignInText(model, resolution.model.provider) : undefined;
    if (hostOnly) {
      this.notifyModelRefused({ text: hostOnly });
      return;
    }
    // With a credential, a sign-in cannot help: the catalog it unlocks lacks the model.
    if (resolution.authRequired && !(openaiAuth.chatgpt || openaiAuth.codex || openaiAuth.apiKey)) {
      if (epoch === this.openaiPickEpoch) this.pendingOpenAIPick = model;
      // openaiAuth is the picking device's, so only its views ask it to sign in
      this.emitPerClient(() => [{ type: "openaiAuthRequired", modelValue: model }], this.options.platform.remote?.clients.actor());
      return;
    }
    const known = resolution.notInPlan || (!resolution.authRequired && (resolution.model || this.getModelInfo(model)?.piProvider));
    this.notifyModelRefused(this.unavailableModel(model, resolution, openaiAuth), known ? "warn" : "error");
  }

  /** Why a model value cannot run: outside the plan, its provider signed out (fixed by that sign-in), or no model pi serves. */
  private unavailableModel(model: string, resolution: ModelResolution, openaiAuth: OpenAIAuthStatus): UnavailableModel {
    if (resolution.notInPlan && resolution.model) return { text: this.notInPlanNotice(resolution.model) };
    const reached = PiRuntime.exists ? PiRuntime.get().userModelRefusal(model) : undefined;
    if (reached) return { text: reached, placement: true };
    const routed = resolution.model ? this.hostSignInText(model) : this.routeRefusalText(model);
    if (routed) return { text: routed, placement: true };
    if (this.onlySignedOut(model, resolution, openaiAuth)) return this.credentialNeeded(model, resolution.model?.provider);
    return { text: l("Model {0} is unavailable on the pi harness", this.modelDisplayName(model)) };
  }

  /** Why a model whose provider lacks a credential cannot run, worded by what the provider takes, with where Settings sets it up. */
  private credentialNeeded(model: string, provider: string | undefined): UnavailableModel {
    const info = this.getModelInfo(model);
    const origin = info?.origin;
    // an Accounts provider's shown model (OpenRouter's catalog) takes that row's credential
    const shownOf = origin?.kind === "piProvider" ? accountOfProvider(origin.provider) : undefined;
    const account = info ? accountOfModel(info) ?? shownOf : accountOfProvider(provider);
    const owner = this.credentialProviderOf(model, provider);
    const providerName = providerDisplayName(info);
    const text = credentialNeededText(owner, providerName, this.modelDisplayName(model));
    if (account) return { text, signIn: account };
    const page = origin ? this.credentialPageOf(origin) : undefined;
    if (!page) return { text };
    return { text, page: formatAccountsSubPage(page), credential: { providerName, needs: takesOnlyKey(owner) ? "apiKey" : "signIn" } };
  }

  /** The pi provider whose credential a model value needs: its resolved pi model's, else its listed origin's or catalog provider's. */
  private credentialProviderOf(model: string, provider: string | undefined): string | undefined {
    const info = this.getModelInfo(model);
    return provider ?? info?.origin?.provider ?? info?.piProvider;
  }

  /** The Models & accounts page where a provider with no Accounts row takes its credential: pi's other provider's, or the user's own endpoint or router. */
  private credentialPageOf(origin: NonNullable<ModelInfo["origin"]>): AccountsSubPage | undefined {
    if (origin.kind === "piProvider") return { kind: "piProvider", providerId: origin.provider };
    if (origin.kind !== "user") return undefined;
    const piRuntime = PiRuntime.get();
    const router = routerProviders(piRuntime.userModels.current, piRuntime.builtinProviderIds).some((entry) => entry.providerId === origin.provider);
    return { kind: router ? "llama" : "endpoint", providerId: origin.provider };
  }

  /** The reason the model list gives a model its device's gateway route keeps from this host; undefined for any other. */
  private routeRefusalText(model: string): LocalizedText | undefined {
    const listed = this.modelsForView().find((info) => info.value === model);
    return listed?.unavailable?.reason === "route-unsupported-api" ? userModelReasonText(listed) : undefined;
  }

  /** The reason the model list gives a model of a provider a host pi package sends, which only the host's own credential runs; undefined for any other. */
  private hostSignInText(model: string, provider?: string): LocalizedText | undefined {
    if (!this.options.platform.remote) return undefined;
    if (provider !== undefined && !PiRuntime.get().packageSendsProvider(provider)) return undefined;
    const unavailable = this.modelsForView().find((info) => info.value === model)?.unavailable;
    return unavailable?.reason === "host-credential" ? unavailable.text : undefined;
  }

  /** Whether a model value that cannot run lacks only its credential: a catalog model of a known provider (StepFun or DeepSeek pre-key), or a GPT model with no OpenAI credential. */
  private onlySignedOut(model: string, resolution: ModelResolution, openaiAuth: OpenAIAuthStatus): boolean {
    if (resolution.authRequired) return !(openaiAuth.chatgpt || openaiAuth.codex || openaiAuth.apiKey);
    return resolution.model !== undefined || this.getModelInfo(model)?.piProvider !== undefined;
  }

  /** The notice for a model outside the user's plan, in the wording every refusal of one uses. */
  private notInPlanNotice(model: Model<Api>): LocalizedText {
    const names = refusalNames(model);
    return l("Your {0} plan does not include {1}", names.provider, names.model);
  }

  /**
   * A host notice rather than a chat toast, because the pick may come from a settings view laid over the chat. A refusal a
   * credential fixes offers to open Settings where that credential is set up.
   */
  private notifyModelRefused(refusal: UnavailableModel, level: "warn" | "error" = "warn"): void {
    const notifications = this.options.platform.notifications;
    if (!refusal.signIn && !refusal.page) {
      void notifications[level](refusal.text);
      return;
    }
    void notifications[level](refusal.text, [l("Open Settings")]).then((choice) => {
      if (choice !== 0 || this._disposed) return;
      this.openSettingsAt({ reason: "modelUnavailable", ...(refusal.signIn ? { account: refusal.signIn } : {}), ...(refusal.page ? { page: refusal.page } : {}) });
    });
  }

  private modelDisplayName(model: string): string {
    return this.getModelInfo(model)?.displayName ?? model;
  }

  /** A model value's label in a flat list or notice (`modelLabel`), else the value. */
  private modelLabelOf(model: string): string {
    const info = this.getModelInfo(model);
    return info ? modelLabel(info) : model;
  }

  /** The only report of the chat's model to the panel, which shows it and holds it only once committed, so an uncommitted factory default stays one for the panel's next session. */
  private publishModel(): void {
    if (!this._disposed && this.modelValue) this.options.onModelChange?.(this.modelValue, this.contextWindowForCurrentModel(), !this.modelIsFactoryDefault);
  }

  async getSupportedModels(): Promise<ModelInfo[]> {
    await this.ensureStarted().catch(() => undefined);
    return this.modelsForView();
  }

  /**
   * Publish the chat's model list with the marks of the models it cannot run. The marks read the stored sign-ins and,
   * on a daemon's core, the acting client, so every account republish calls this too. A daemon's core sends each
   * device's view the list its own client sees.
   */
  publishAvailableModels(clientId?: string): void {
    if (this._disposed || !PiRuntime.unlessRetired()) return;
    this.emitPerClient(() => [{ type: "availableModels", models: this.modelsForView() }], clientId);
  }

  // marks a model outside the user's plan, and on a daemon's core a model whose client-configured endpoint is a loopback
  // address the acting client does not share with it, a model its client's gateway route cannot take from this host, and a
  // model that runs on the host's own credential
  private modelsForView(): ModelInfo[] {
    const registry = PiRuntime.exists ? PiRuntime.get().modelLookup : null;
    if (!registry) return this.supportedModelsCache;
    const remote = this.options.platform.remote;
    const all = this.allModels();
    // a daemon's core adds the models the view's own client relays, each with the reason this host does not run it
    const relayed = remote ? PiRuntime.get().relayedModelInfos(new Set(all.map((model) => model.value))) : [];
    const inPlan = markNotInPlan([...all, ...relayed], registry);
    if (!remote) return inPlan;
    const sharedLoopback = currentPin(remote).policy?.sharedLoopback === true;
    const runtime = PiRuntime.get();
    const openai = runtime.getOpenAIAuthStatus();
    const preferApiKey = this.preferOpenAIApiKey();
    const routed = markRouteRefusals(inPlan, registry, openai, preferApiKey, (model) => runtime.builtinRouteUnavailable(model));
    const sourced = markCredentialSources(routed, registry, openai, preferApiKey, (provider) => clientHasCredential(remote, provider), (provider) => runtime.hostHasOwnAuth(provider));
    // pi's availability reads answer no credential while the device's sign-ins are not known, which says nothing of the host's
    const packaged = this.clientValuesPending()
      ? sourced
      : markHostCredentialModels(sourced, registry, openai, preferApiKey, (provider) => runtime.packageSendsProvider(provider), (provider) => runtime.hostHasOwnAuth(provider));
    const models = markLoopbackEndpoints(packaged, registry, openai, preferApiKey, sharedLoopback, clientProviderEndpoints());
    const unavailable = models.filter((model) => model.unavailable?.reason === "loopback-endpoint").map((model) => model.value);
    const named = unavailable.join(", ");
    if (named !== this.loopbackUnavailable) {
      this.loopbackUnavailable = named;
      log("[PiSession] remote model list: %d unavailable for a loopback endpoint (%s)", unavailable.length, named);
    }
    return models;
  }

  /** Runs a turn's pi call pinned to the acting client of a daemon's core (plan "Several clients"). */
  private pinned<T>(run: () => T): T {
    return runPinnedTurn(this.options.platform.remote, this.options.panelId ?? "", run, this.signInPrompts);
  }

  /** Where the token broker raises Sign-in needed for this chat's turns: this panel's `PermissionState`, published only by `publishSessionState`. */
  private readonly signInPrompts: SignInPrompts = {
    raise: (provider, actions, reason) => this.options.permissionHandler.raiseSignIn(provider, actions, reason),
    stopSignal: () => this.pinStop.signal,
  };

  /**
   * On a daemon's core the tool switches read the pinned device's settings, so each run start applies the active set inside
   * its pin, before pi declares the run's tools (agent-loop.js:49, pi-agent-core 1.10.0). Install before `pinRunStarts`.
   */
  private applyToolsAtRunStarts(session: AgentSession): void {
    if (!this.options.platform.remote) return;
    const startsRun = (): void => {
      if (this.runtime?.session === session && this.runLifecycle?.streaming !== true) this.applyActiveToolsForMode(this.permissionMode);
    };
    const prompt = session.prompt.bind(session);
    const sendCustomMessage = session.sendCustomMessage.bind(session);
    session.prompt = (text, options) => {
      startsRun();
      return prompt(text, options);
    };
    session.sendCustomMessage = (message, options) => {
      startsRun();
      return sendCustomMessage(message, options);
    };
  }

  /** Every pi session this panel builds: on a daemon's core, a run it starts outside every pin is pinned at its start and records whose credentials it bills. */
  private pinRunStarts(session: AgentSession): AgentSession {
    const remote = this.options.platform.remote;
    if (remote) {
      pinRunStarts(session, remote, this.options.panelId ?? "", this.signInPrompts);
      recordCredentialSources(session, remote);
    }
    return session;
  }

  /**
   * Surface the agent-invocable slash commands the pi resource loader discovered (US-015/016): prompt
   * templates (incl. `.claude/commands` compat) and skills (as `skill:<name>`). pi's builtin TUI
   * commands are intentionally excluded — the webview already owns `BUILTIN_SLASH_COMMANDS`. Names are
   * de-duped, first wins, so a discovered command that shadows a builtin name doesn't double-list.
   */
  async getSupportedCommands(): Promise<SlashCommandInfo[]> {
    await this.ensureStarted().catch(() => undefined);
    const loader = this.folder?.services.resourceLoader;
    if (!loader) return [];

    const commands: SlashCommandInfo[] = [];
    const seen = new Set<string>();
    const add = (name: string, description?: string, argumentHint?: string): void => {
      if (seen.has(name)) return;
      seen.add(name);
      commands.push({ name, description: description ?? "", argumentHint: argumentHint ?? "" });
    };

    try {
      for (const prompt of loader.getPrompts().prompts) add(prompt.name, prompt.description, prompt.argumentHint);
    } catch (err) {
      log("[PiSession] getSupportedCommands: prompts read failed: %O", err);
    }
    try {
      for (const skill of loader.getSkills().skills) add(`skill:${skill.name}`, skill.description);
    } catch (err) {
      log("[PiSession] getSupportedCommands: skills read failed: %O", err);
    }
    return commands;
  }

  getModelInfo(model?: string): ModelInfo | undefined {
    return PiRuntime.modelInfo(model ?? this.modelValue);
  }

  /** A daemon's core: whether the device relays a model this host runs for it, which the host's own lists lack. */
  private relaysRunnableModel(piRuntime: PiRuntime): boolean {
    return this.options.platform.remote !== undefined && piRuntime.relayedModelInfos(new Set()).some((info) => info.unavailable === undefined);
  }

  /** The catalog, then the user's own models pi holds. */
  private allModels(): ModelInfo[] {
    return PiRuntime.exists ? PiRuntime.get().supportedModels() : piSupportedModels();
  }

  get currentModel(): string | null {
    return this.modelValue || null;
  }

  // ---- session identity / state ------------------------------------------

  get currentSessionId(): string | null {
    // Before start() runs (a resumed or forked panel runs it after opening, not at once), report the
    // pending resume/fork target so session-scoped reads (rewind history, open-log, delete) resolve
    // the right session. After start() the live session id equals it.
    return this.runtime?.session.sessionId ?? this.pendingSessionId;
  }

  /** The resume/fork target a not-yet-started panel will open, or null. */
  private get pendingSessionId(): string | null {
    if (this.resumeSessionId) return this.resumeSessionId;
    const fork = this.options.forkContext;
    if (fork && !fork.consumed && fork.piBranchedSessionId) return fork.piBranchedSessionId;
    return null;
  }

  get persistenceSessionId(): string | null {
    return this.currentSessionId;
  }

  unpersistedToolResultImages(toolCallId: string): readonly ImageBlock[] | undefined {
    return this.unpersistedImages.get(toolCallId);
  }

  holdsSession(sessionId: string): boolean {
    // `resumeSessionId` also names the target of a switch still in flight, while `currentSessionId`
    // reports the session being left until the switch lands.
    return this.currentSessionId === sessionId || this.resumeSessionId === sessionId;
  }

  async isDesignConversation(): Promise<boolean> {
    if (this.design.isDesignChat() || this.design.seedPending()) return true;
    const target = this.pendingSessionId;
    if (target === null) return false;
    const file = await resolvePiSessionFile(this.cwd, target);
    if (file === null) return false;
    try {
      // Read without pi's open, which can rewrite a file, and another process may hold this one's lease.
      return hasDesignRoleEntry(await readSessionFileEntries(file));
    } catch (err) {
      log("[PiSession] reading %s for its design role failed, so it counts as a design chat: %O", file, err);
      return true;
    }
  }

  /** The adapter's event count, which a joining view's snapshot is taken at (views.join). */
  get eventSeq(): number {
    return this.adapter.eventSeq;
  }

  eventSeqOf(message: object): number | undefined {
    return this.liveEventSeqs.get(message);
  }

  /** Settles once no resume, restore or hand-off switch is pending, so a joining view is shown only a conversation pi switched to. */
  async whenConversationSettled(): Promise<void> {
    for (;;) {
      const request = this.resumeRequest;
      if (!request || request.settled || request.atStart) return;
      await this.openResumeTarget(request.sessionId);
    }
  }

  async browserRestoreTarget(url: string): Promise<{ readonly url: string } | { readonly refused: string }> {
    // a start that failed bound no branch, so only the project root resolves
    await this.startPromise?.catch(() => undefined);
    await this.whenConversationSettled();
    return this.browserServedFiles().restoreTarget(url);
  }

  /**
   * The conversation pi holds, its in-memory branch, the adapter's live snapshot and its unsettled subagents'
   * (`AgentManager.liveSnapshot`), read in one synchronous step so no event falls between the branch and the snapshots;
   * undefined while no runtime holds a conversation.
   */
  liveConversation(): LiveConversation | undefined {
    const session = this.runtime?.session;
    if (!session) return undefined;
    const sm = session.sessionManager;
    const agents = this.subagentManager?.liveSnapshot();
    return { sessionId: session.sessionId, stored: this.hasSessionFile(), branch: [...sm.getBranch(sm.getLeafId() ?? undefined)], sessionManager: sm, snapshot: this.adapter.liveSnapshot(), ...(agents ? { agents } : {}) };
  }

  holdsLiveConversation(sessionId: string | undefined): boolean {
    const live = this.runtime?.session.sessionId;
    if (live === undefined || (this.resumeSessionId !== null && this.resumeSessionId !== live)) return false;
    return sessionId === undefined || sessionId === live;
  }

  hasSessionFile(): boolean {
    const file = this.runtime?.session.sessionManager.getSessionFile();
    return file !== undefined && existsSync(file);
  }

  keepUndelivered(): UserContentBlock[] {
    const kept: UserContentBlock[][] = [];
    this.keptQueue = kept;
    try {
      // stopped, so pi never runs a send it is kept for
      for (const outgoing of this.outgoingSends) {
        if (outgoing.accepted) continue;
        outgoing.stop();
        outgoing.returnUnsent();
      }
      this.returnQueue(this.runtime?.session, true);
    } finally {
      this.keptQueue = undefined;
    }
    return kept.flat();
  }

  private announceSessionId(sessionId: string, binding: SessionBinding): void {
    this.boundAs = binding;
    this.worktree.ensureEntry();
    this.worktree.refreshGit();
    this.worktree.publish();
    this.design.onBound();
    // A design chat runs in default mode whatever the defaults or a restored panel say (PD-25), and its views show that mode.
    if (this.design.role() && this.options.permissionHandler.getPermissionMode() !== "default") {
      this.options.permissionHandler.setPermissionMode("default");
      this.options.republishSettings?.();
    }
    // The role entry a new design chat just recorded changes its tool set, which the bind applied before it existed.
    if (this.design.role()) void this.setPermissionMode(this.options.permissionHandler.getPermissionMode());
    const stored = this.hasSessionFile();
    this.announcedStoredId = stored ? sessionId : null;
    this.options.onSessionIdChange?.(sessionId, stored, binding === "resume");
  }

  /** pi writes a new conversation's file at its first user or assistant message, a run no prompt opened (a design brief's) included. */
  private announceIfNewlyStored(): void {
    const sessionId = this.runtime?.session.sessionId;
    if (!sessionId || this.announcedStoredId === sessionId || !this.hasSessionFile()) return;
    this.announcedStoredId = sessionId;
    this.emit({ type: "sessionStarted", sessionId, stored: true });
    this.publishSessionState();
    // the list hears of its writer's new file here, since a session-dir watch can miss it
    this.options.onSessionPersisted?.(sessionId);
  }

  get sessionBinding(): SessionBinding | null {
    return this.boundAs;
  }

  get storedSessionId(): string | null {
    if (!this.runtime) return this.pendingSessionId;
    const sessionId = this.runtime.session.sessionId;
    return this.announcedStoredId === sessionId ? sessionId : null;
  }

  hasConversation(): boolean {
    const fork = this.options.forkContext;
    if (this.resumeSessionId !== null || (fork && !fork.consumed && fork.piBranchedSessionId)) return true;
    if (this.processingFlag) return true;
    return (this.runtime?.session.messages.length ?? 0) > 0;
  }

  get memorySessionId(): string {
    return this.currentSessionId ?? this.options.panelId ?? "";
  }

  get conversationHead(): string | null {
    return null;
  }

  get processing(): boolean {
    return this.processingFlag;
  }

  get turnRunning(): boolean {
    return this.turnState === "running";
  }

  get currentPromptIndex(): number {
    if (this.inFlightPromptIndex !== null) return this.inFlightPromptIndex;
    const session = this.runtime?.session;
    return session ? Math.max(0, nextPromptIndex(session.sessionManager.getBranch()) - 1) : 0;
  }

  async initializeEarly(): Promise<void> {
    await this.ensureStarted().catch((err) => log("[PiSession.initializeEarly] start failed: %O", err));
  }

  /**
   * The webview restarted (view recreation / "Developer: Reload Webviews"): its dialog queue is a fresh
   * empty store, so every modal that was on screen is gone while the awaiters behind them are still
   * live. Cancelling them answers a question the user never saw. Posting them again puts the same
   * dialog back on screen, which is what the user expects a reload to do.
   *
   * `retainContextWhenHidden` means this is not routine hide/show, so it costs nothing in normal use.
   * Every re-post carries the request the prompt holds now (a theme card's update replaces it, and a
   * per-device prompt is built per device), so nothing can drift from what the awaiter is waiting on.
   */
  onWebviewReady(): void {
    // the reloaded webview shows no counter until it hears the totals again
    this.lastChatChanges = null;
    this.chatReview.schedule();
    // a fresh webview has no worktree state, an empty chat's included, until it hears it again
    this.worktree.republish();
    // a fresh webview has no design state until it hears it again
    this.design.forgetPublished();
    this.publishDesignState();
    this.options.permissionHandler.repostPendingPrompts();
    // a remote chat's page hears its grant from the device's main, which holds it
    if (localThemeHost(this.options.themeTools)) this.options.permissionHandler.republishScreenshotGrant();
    this.uiContext.repostPending();
    // The reloaded store starts at `idle`, so the cached key describes a webview that no longer exists
    // and would suppress the resync as a duplicate. Cleared before the republish, never after.
    this.lastSessionState = null;
    this.publishSessionState();
    // a fresh webview has no account state, which the model picker filters by, until it hears it again
    this.publishAccountInfo();
  }

  replayLiveAgents(sessionId: string): void {
    if (this.runtime?.session.sessionId !== sessionId) return;
    this.subagentManager?.replayLive();
  }

  setResumeSession(sessionId: string | null): void {
    const previous = this.resumeRequest;
    // The stored conversation the panel holds, or the one before a target superseded before pi bound it, is what it goes back to.
    const prior = previous && !previous.settled ? previous.prior : this.storedSessionId;
    const request = sessionId === null ? null : resumeRequestFor(sessionId, prior, !this.runtime && !this.startPromise);
    this.resumeRequest = request;
    this.resumeSessionId = sessionId;
    this.syncSessionLeases();
    // A queued switch settles its own request; one waiting for a start is let go of here.
    if (previous && ![...this.queuedSwitches].some((queued) => queued.request === previous)) previous.settle(RESUME_CANCELLED);
    // Before start the target is the stored session id; a started panel republishes when its switch rebinds.
    if (!this.runtime) this.publishSessionState();
    if (request) this.queueResumeSwitch(request);
  }

  async openResumeTarget(sessionId: string): Promise<ResumeOutcome> {
    const request = this.resumeRequest;
    if (request?.sessionId !== sessionId) return RESUME_CANCELLED;
    if (request.atStart) return RESUME_DEFERRED;
    // A started panel has queued the switch; a start under way queues it at its end, or settles the request when it fails.
    return request.outcome;
  }

  letGoOfUnreadTarget(sessionId: string): boolean {
    // A runtime holds the conversation pi opened; only a target no start has bound is let go of.
    if (this.runtime || this.resumeSessionId !== sessionId) return false;
    this.setResumeSession(null);
    return true;
  }

  /**
   * Switch the live runtime to `request`'s stored session, chained onto resetPromise so a following send awaits the switch.
   * A panel that has not started opens it in `start()` instead.
   */
  private queueResumeSwitch(request: ResumeRequest): void {
    const runtime = this.runtime;
    if (!runtime) return;
    let stopped: StoppedTurn | null = null;
    if (runtime.session.sessionId !== request.sessionId) {
      // Synchronous, so a send made after this call is not taken for the prompt the switch replaces.
      // Leaving a running turn is a Stop; the switch records it in the old file.
      if (this.turnRunning) {
        stopped = this.stopTurn(true);
        this.publishTurnStopped();
      } else {
        this.stopSends(true);
      }
      this.dropPendingOpenAIPick();
      // Nothing queued in this conversation may reach the next one, and the transcript its echoes stood in is replaced.
      this.returnQueue(runtime.session, true);
      this.injectedNotes = [];
    }
    // The lease sync already ran, so a lease refused there marks the switch here.
    const target: QueuedSwitch = { sessionId: request.sessionId, request, cancelled: this.lostLeases.has(request.sessionId) };
    this.queuedSwitches.add(target);
    this.trackReplacement((this.resetPromise ?? Promise.resolve())
      .then(() => this.switchToResumeTarget(target, stopped))
      .then((outcome) => this.settleResume(request, outcome), (err: unknown) => this.settleResume(request, resumeFailure(err))));
  }

  /**
   * Settle `request`, telling the user when it failed. When pi bound none of it, the panel goes back to the stored
   * conversation it held before, unless another target superseded it meanwhile: a live runtime holds its own session, which
   * that conversation is or nothing is; with no runtime the next start reopens that conversation. A target the open showed
   * before the start stays the one the next start opens (docs/invariants.md, "A start, or a replacement that fails after pi tore its session down").
   */
  private settleResume(request: ResumeRequest, outcome: ResumeOutcome): void {
    if (request.settled) return;
    if (outcome.kind === "failed") {
      log("[PiSession] resume of %s failed: %s", request.sessionId, englishText(outcome.reason));
      if (outcome.absent) tellFolderAbsent(this.options.platform, outcome.absent, this.locatable);
      else void this.options.platform.notifications.error(l("This conversation could not be opened: {0}", outcome.reason));
    }
    request.settle(outcome);
    if (outcome.kind === "switched" || this.resumeRequest !== request) return;
    this.resumeRequest = null;
    if (!request.atStart) {
      this.resumeSessionId = this.runtime && this.runtime.session.sessionId !== request.prior ? null : request.prior;
      this.syncSessionLeases();
    }
    this.publishSessionState();
  }

  /**
   * Switch the live runtime to a stored session file (resume on an already-started panel). `stopped`:
   * the turn `setResumeSession` stopped, recorded in the old file once its run settled.
   *
   * The stopped run is aborted only once the target resolved, so its subagents and team stop as a
   * `shutdown` only when the switch goes ahead; until then pi can still stream into it.
   */
  private async switchToResumeTarget(target: QueuedSwitch, stopped: StoppedTurn | null): Promise<ResumeOutcome> {
    const { sessionId } = target;
    try {
      const runtime = this.runtime;
      if (!runtime) {
        // An earlier failed replacement released the runtime, so a start opens the target.
        if (target.cancelled) return RESUME_CANCELLED;
        await this.ensureStarted();
        return !target.cancelled && this.runtime?.session.sessionId === sessionId ? RESUME_SWITCHED : RESUME_CANCELLED;
      }
      if (runtime.session.sessionId === sessionId) return target.cancelled ? RESUME_CANCELLED : RESUME_SWITCHED;
      // Before the retire, so a switch pi would refuse leaves the bound session's agents running.
      await assertFolderPresent(this.cwd);
      const filePath = await resolvePiSessionFile(this.cwd, sessionId);
      // Opening can rewrite the file (a format migration), so a target this panel let go of is never opened.
      if (target.cancelled) return RESUME_CANCELLED;
      if (!filePath) return { kind: "failed", reason: l("its file was not found") };
      await this.retireAgents(runtime.session, stopped);
      // Before the switch: a switch that fails or is cancelled leaves the old session bound, and the retired agents are known only from their files.
      this.interruptionCheckPending = true;
      this.undeliveredScanPending = true;
      // The panel can let go of the target while the retired agents settle.
      if (target.cancelled) return RESUME_CANCELLED;
      // The file's header names the folder it was created in, which a hand-off leaves behind (rule 2).
      this.switchedFromOtherDir = folderKey(path.dirname(filePath)) === folderKey(piSessionDir(this.cwd)) ? null : filePath;
      this.runningSwitch = target;
      const left = runtime.session;
      const switching = runtime.switchSession(filePath, { cwdOverride: this.cwd });
      this.piReplacement = switching.then(() => undefined, () => undefined);
      let cancelled: boolean;
      try {
        ({ cancelled } = await switching);
      } catch (err) {
        // Sent back (as `settleResume` does) before the release, so the conversation the chat goes back to keeps its lease throughout.
        if (this.resumeRequest === target.request && !target.request.atStart && this.tornDown.has(left)) this.resumeSessionId = target.request.prior;
        await this.releaseIfTornDown(runtime, left);
        throw await folderFailure(this.cwd, err);
      } finally {
        this.switchedFromOtherDir = null;
        this.runningSwitch = null;
      }
      // A session_before_switch handler refused the switch, which left the old session bound.
      if (cancelled) return { kind: "failed", reason: l("an extension cancelled opening it") };
      // The rebind callback re-subscribed the adapter + re-registered the panel, unless a dispose began meanwhile.
      if (this._disposed) return RESUME_CANCELLED;
      // Seed the meter from the now-current resumed session.
      this.seedResumedUsage();
      // The switched-in session reads the current tool set on build, so a deferred reload is moot.
      this.mcpReloadPendingAfterTurn = false;
      if (target.cancelled) return RESUME_CANCELLED;
      // pi opens a file that went missing after the lookup as a new conversation (session-manager.js:707-711 in pi-coding-agent 1.10.0).
      return this.runtime?.session.sessionId === sessionId ? RESUME_SWITCHED : { kind: "failed", reason: l("its file was not found") };
    } finally {
      this.piReplacement = null;
      this.queuedSwitches.delete(target);
      // The turn already reads stopped, so an exit before the retire aborted its run, a failure included, ends it as a Stop.
      if (stopped && !stopped.ending) await this.abortStoppedTurn(stopped, "resume");
    }
  }

  /**
   * Retire the bound session's subagents and team before another session is bound, as a panel close
   * does: the manager caches only the bound session's agents, and a team's events belong to the panel
   * showing its session. Subagents are killed and the team is cancelled as a `shutdown`, so each stays
   * resumable or deliverable from its files at that session's next bind. `stopped`: the turn a resume
   * switch stopped, whose run this aborts and records in the old file while it is still bound.
   */
  private async retireAgents(session: AgentSession, stopped: StoppedTurn | null): Promise<void> {
    this.retiringAgents = true;
    try {
      const mgr = this.subagentManager;
      mgr?.abortAll("shutdown");
      this.options.teamService?.cancelActiveTeam("shutdown");
      // Stopped before the wait, so the turn spawns nothing while the runs settle. Not raced against the
      // timeout: pi's switch awaits this same abort again before it tears the session down.
      await (stopped ? this.endStoppedRun(stopped, "resume") : session.abort());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ABORTED_AGENTS_SETTLE_TIMEOUT_MS);
      });
      const settled = Promise.all([mgr?.whenRunsSettled(), this.options.teamService?.whenRunSettled()]);
      if ((await Promise.race([settled, timedOut])) === "timeout") {
        log("[PiSession] retired agents still running after %dms; switching anyway", ABORTED_AGENTS_SETTLE_TIMEOUT_MS);
      }
      clearTimeout(timer);
      mgr?.clear();
    } finally {
      this.retiringAgents = false;
    }
  }

  /** Start the adapter's cost state for the resumed conversation now installed (US-010b). */
  private seedResumedUsage(): void {
    if (!this.runtime) return;
    this.adapter.seedResumedUsage(this.ownSessionCost());
  }

  /**
   * Auto-generate an AI session title after the first assistant turn (US-012). Runs once, only when the
   * session is unnamed (a user `/rename` outranks it), on the small/fast model via
   * `runStructuredCompletion`. Fails soft — no auth/error/empty title leaves the session untitled and
   * the turn unaffected. The title belongs to the conversation it was generated for (`routeTitle`).
   */
  private async maybeGenerateTitle(): Promise<void> {
    if (this.titleGenerationAttempted) return;
    // Fully fail-soft: this runs fire-and-forget, so any throw here must not surface as an unhandled
    // rejection or affect the turn.
    try {
      const session = this.runtime?.session;
      // A design chat's title is fixed (PD-50).
      if (!session || session.sessionManager.getSessionName() || this.design.role()) return;

      const exchange = firstExchangeForTitle(session);
      // A prompt that committed nothing (an extension command, a hook block) leaves the attempt to the first exchange.
      if (!exchange) return;
      this.titleGenerationAttempted = true;

      const { sessionId } = session;
      const cwd = this.cwd;
      // The ledger attributes the sub-call to the project, never to a worktree's folder (slice 12a rule 9).
      const title = await generateSessionTitle(exchange, PiRuntime.get(), { cwd: worktreeProjectOf(cwd) ?? cwd, sessionId });
      if (title) await this.routeTitle(cwd, sessionId, title.slice(0, 100));
    } catch (err) {
      log("[PiSession] title generation failed: %O", err);
    }
  }

  /**
   * Title conversation `sessionId` wherever it is now: through the panel holding it live, else in its stored file.
   * Never through a manager captured before the completion: a reset or delete may have replaced it and removed its file.
   */
  private async routeTitle(cwd: string, sessionId: string, title: string): Promise<void> {
    // This panel closing on the conversation holds its lease until the teardown appended its last entry.
    if (this._disposed && this.holdsSession(sessionId)) await this.disposal?.catch(() => undefined);
    const runtime = PiRuntime.unlessRetired();
    // Re-run inside the store's leased section; a runtime retired at shutdown writes nothing.
    const applyLive = (): LiveTitleOutcome | null => {
      if (!runtime || PiRuntime.unlessRetired() !== runtime) return "retired";
      const holder = runtime.getSessionMutator(sessionId);
      if (!holder) return null;
      holder.applyAiTitle(sessionId, title);
      return "live";
    };
    const outcome = applyLive() ?? (await titleStoredPiSession(cwd, sessionId, title, applyLive));
    if (outcome === "titled") this.options.onSessionPersisted?.(sessionId);
    else if (outcome !== "live" && outcome !== "named") log("[PiSession] AI title of session %s dropped: %s", sessionId, outcome);
  }

  /**
   * Name live session `sessionId` with an AI title while it is bound here, its lease held and no name set.
   * Reached through the runtime's mutator registry, which a closing panel leaves before its runtime tears down.
   */
  applyAiTitle(sessionId: string, title: string): boolean {
    const session = this.runtime?.session;
    if (session?.sessionId !== sessionId || this.lostLeases.has(sessionId)) {
      log("[PiSession] AI title of session %s declined: %s", sessionId, this.lostLeases.has(sessionId) ? "its lease was lost" : "it is not bound here");
      return false;
    }
    if (session.sessionManager.getSessionName()) {
      log("[PiSession] AI title of session %s declined: it already has a name", sessionId);
      return false;
    }
    session.setSessionName(title);
    this.options.onSessionPersisted?.(sessionId);
    return true;
  }

  /** The file this panel's live session persists to; undefined before a session exists. */
  liveSessionFile(): string | undefined {
    return this.runtime?.session.sessionManager.getSessionFile();
  }

  /** The list metadata of `liveSessionFile()`, from the in-memory manager instead of a re-parse of the file. */
  storedMetadata(mtimeMs: number): SessionFileMeta | null {
    const sessionManager = this.runtime?.session.sessionManager;
    return sessionManager ? sessionFileMeta(sessionManager, mtimeMs) : null;
  }

  /**
   * Rename THIS panel's live session through its own SessionManager (US-012). When the panel owns the
   * target session the rename MUST go through the live manager: the file-based `renamePiSession` opens
   * a second writer that anchors its entry to the leaf as of open() time, so a concurrent live turn
   * would fork the branch and silently drop messages on the next reload. The marker entry makes the
   * store rank the name as a user rename (outranking an AI title).
   */
  async renameActiveSession(newName: string): Promise<void> {
    await this.ensureStarted();
    const session = this.runtime?.session;
    if (!session) throw new Error("No active session to rename");
    session.setSessionName(newName);
    session.sessionManager.appendCustomEntry(DAMOCLES_USER_RENAMED_ENTRY);
  }

  /**
   * Set/clear THIS panel's live session tag through its own SessionManager — same anti-fork reason as
   * `renameActiveSession`. `null` clears; latest wins.
   */
  async setActiveSessionTag(tag: string | null): Promise<void> {
    await this.ensureStarted();
    const session = this.runtime?.session;
    if (!session) throw new Error("No active session to tag");
    session.sessionManager.appendCustomEntry(DAMOCLES_TAG_ENTRY, { tag });
  }

  /**
   * Release this panel's live session so its file can be deleted — routed by session id like the
   * rename/tag mutators, so the panel that OWNS the session detaches even when the delete was issued
   * from another one. pi's SessionManager keeps `flushed = true` after its first write, so every later
   * append is a bare `appendFileSync`: a session still live when its file is removed recreates it as a
   * header-less one-entry file that no reader can parse and no picker can ever show again. Resolves
   * once the replacement session is installed, i.e. once the old manager can no longer write, and the
   * agents the reset aborted have stopped writing under the session's folder (bounded by
   * `ABORTED_AGENTS_SETTLE_TIMEOUT_MS`).
   */
  detachFromDeletedSession(): Promise<void> {
    return this.detachSession();
  }

  /**
   * Replace this panel's session with a fresh one and clear its webview, resolving once the old manager can no
   * longer write and the agents the reset aborted have settled (or the wait timed out). Rejects when the
   * replacement failed or was cancelled, which leaves the old session installed and writable.
   */
  private async detachSession(): Promise<void> {
    // A panel mid-`start()` has no `runtime` yet, so reset() would bail and whenReplaced() would
    // resolve instantly — while start() goes on to open a SessionManager on the very path about to be
    // removed. Let the start settle so there is a live session to actually replace. Its own failure is
    // not this method's concern (the panel then holds nothing that could write).
    await this.startPromise?.catch(() => undefined);
    // Captured before reset(), which drops the records of the subagents it aborts.
    const agentsSettled = Promise.all([this.subagentManager?.whenRunsSettled(), this.options.teamService?.whenRunSettled()]);
    this.reset();
    // Rejects when the replacement failed or was cancelled — i.e. the old session is still installed
    // and still writable. The caller MUST NOT go on to delete the file in that case.
    await this.whenReplaced();
    // The reset aborted whatever turn was running; tell this panel's own webview, which for a
    // cross-panel delete is not the one the user clicked in and would otherwise spin forever.
    this.emit({ type: "processing", isProcessing: false });
    this.emit({ type: "sessionCleared" });
    // The webview drops its stored state on that message, so the cached key now describes a store that
    // no longer holds it. Cleared before the republish, never after.
    this.lastSessionState = null;
    this.publishSessionState();
    // The aborted agents still append to files under the session's folder, which a delete removes next.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ABORTED_AGENTS_SETTLE_TIMEOUT_MS);
    });
    if ((await Promise.race([agentsSettled, timedOut])) === "timeout") {
      log("[PiSession] aborted agents still running after %dms; detaching anyway", ABORTED_AGENTS_SETTLE_TIMEOUT_MS);
    }
    clearTimeout(timer);
  }

  /**
   * The sidecars of the entry a prompt committed, written at its commit whether it opened a run or joined one: the count of
   * attachment blocks leading it, the typed text when the stored text differs, and in a design chat the markup, kept tweak and
   * references the prompt carries (PD-12, PD-13, PD-40). Blocks stay in the typed-text comparison, so a prompt sent with them
   * records its typed text for the rewind list. The attachments' images are recorded only when pi stored every one of the
   * `sentImages` the prompt was given, since an image pi dropped would make the last ones stored include a typed image. Each
   * sidecar's failure is its own, so the others and the turn's checkpoint baseline, which the caller starts next, still land.
   */
  private recordPromptSidecars(session: AgentSession, entry: PromptEntry, broadcast: UserBroadcast, sentImages: number, correlationId: string | undefined): void {
    // A queued prompt commits long after `sendMessage` returned, and a delete or replacement may have come first.
    if (this._disposed || this.runtime?.session !== session) return;
    const record = (what: string, write: () => void, notice?: (err: unknown) => LocalizedText): void => {
      try {
        write();
      } catch (err) {
        log("[PiSession] recording the prompt's %s failed: %O", what, err);
        if (notice) this.emit({ type: "notification", message: notice(err), notificationType: "error" });
      }
    };
    const count = broadcast.terminalAttachments?.length ?? 0;
    const images = entry.images === sentImages ? broadcast.attachmentImageCount ?? 0 : 0;
    const typed = broadcast.content.trim();
    const markup = broadcast.designMarkup;
    if (markup) record("markup", () => this.markupCommitted(session, entry.id, markup.feedbackId), (err) => l("Damocles could not save the markup files of {0}: {1}", markup.feedbackId, errorTextOf(err)));
    const kept = broadcast.designTweakKept;
    if (kept) record("kept tweak", () => this.tweakKeptCommitted(session, entry.id, kept), (err) => l("Damocles could not record the kept tweak \"{0}\": {1}", kept.label, errorTextOf(err)));
    const planned = correlationId === undefined ? undefined : this.plannedReferences.get(correlationId);
    const folder = this.design.role()?.folder;
    if (correlationId !== undefined) this.plannedReferences.delete(correlationId);
    if (planned && folder) {
      record("references", () => this.referencesCommitted(session, entry.id, folder, planned), (err) => l("Damocles could not save the design references {0}: {1}", planned.map((reference) => reference.id).join(", "), errorTextOf(err)));
    }
    if (count > 0) {
      const data: TerminalAttachmentsData = { userEntryId: entry.id, count, ...(images > 0 ? { images } : {}) };
      record("terminal attachments", () => session.sessionManager.appendCustomEntry(DAMOCLES_TERMINAL_ATTACHMENTS_ENTRY, data));
    }
    const artifactIds = (broadcast.terminalAttachments ?? []).flatMap((info) => (info.kind === "artifact" ? [info.artifactId] : []));
    if (artifactIds.length > 0) {
      const data: ArtifactAttachedData = { userEntryId: entry.id, artifactIds };
      record("attached artifacts", () => session.sessionManager.appendCustomEntry(ARTIFACT_ATTACHED_ENTRY, data));
    }
    if (typed && storedTypedText(entry.text, 0).trim() !== typed) {
      record("original input", () => session.sessionManager.appendCustomEntry(DAMOCLES_ORIGINAL_INPUT_ENTRY, { userEntryId: entry.id, original: typed }));
    }
  }

  /**
   * Record this completed turn, from the prompt entry `userEntryId` on, as a memory extraction
   * candidate (fail-soft). No-op when no memory service is wired or the turn ran no agent. Service-side
   * gates (memory disabled / auto-extract off / disposed) live in enqueueTurnCandidate.
   */
  private enqueueMemoryCandidate(session: AgentSession, userEntryId: string, key: MemoryCandidateKey): void {
    const memory = this.options.memoryService;
    if (!memory) return;
    if (!this.adapter.observedAgentRun()) return; // extension command / no LLM run → not a real turn
    try {
      const exchange = turnExchangeFrom(session, userEntryId, this.cwd);
      if (!exchange || !exchange.userText.trim()) return;
      memory.enqueueTurnCandidate({
        sessionId: key.sessionId,
        promptIndex: key.promptIndex,
        userText: exchange.userText,
        assistantText: exchange.assistantText,
        files: exchange.files,
        workspace: identityFolder(this.cwd),
        ...(key.clientId !== undefined ? { clientId: key.clientId } : {}),
      });
    } catch (err) {
      log("[PiSession] enqueueMemoryCandidate failed: %O", err);
    }
  }

  // ---- thinking (deferred) ------------------------------------------------

  disableThinkingForNextQuery(): void {
    this.thinkingDisabledNextQuery = true;
  }

  restoreThinkingConfig(): void {
    this.thinkingDisabledNextQuery = false;
  }

  // ---- permission / fast mode --------------------------------------------

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    // The shared `permissionHandler` mode is already updated by config-manager before this call;
    // here we enforce the matrix at the tool layer by toggling the active tool set (US-017).
    this.applyActiveToolsForMode(mode);
  }

  /**
   * Apply the mode's active tool set: the full live set, minus `PLAN_MODE_EXCLUDED_TOOLS` in plan mode
   * (US-017). SUBTRACTIVE by design — plan mode states what it BLOCKS, so a new tool subsystem is
   * available while planning without a code change (an inclusion list made MCP, then memory, then the
   * browser silently invisible until each was patched in reactively).
   *
   * The subtraction runs against the live full set, so a per-tool-disabled tool or a disabled subsystem
   * (compass, browser, web, MCP) is already absent — the setting is respected with no extra check.
   *
   * Plan mode's guarantee is no unapproved WORKSPACE WRITES and no unapproved SHELL — not "no side
   * effects anywhere", as the already-permitted MCP tools demonstrate. So Edit/Write stay active for the
   * plan file (the gate restricts them to it), bash/PowerShell stay active (the gate classifies each
   * command), memory/compass touch only extension-internal SQLite, and the browser tools stay available
   * because research frequently requires driving a running app or a live page.
   *
   * For Edit/Write/bash/PowerShell the gate is the enforcement layer and this subtraction is a second
   * one. For the gateable MODULE tools (memory/compass/browser/team) it is NOT: their gate branch
   * returns before the plan-mode branch, so this list is their only plan-mode control. See
   * `PLAN_MODE_EXCLUDED_TOOLS` for which risks that leaves accepted. Takes effect on pi's next turn.
   */
  private applyActiveToolsForMode(mode: PermissionMode): void {
    const session = this.runtime?.session;
    if (!session) return;
    if (this.pendingRestoredTools.size > 0) {
      const deferrable = this.deferrableNow();
      for (const name of this.pendingRestoredTools) {
        if (!deferrable.has(name)) continue;
        this.toolSearchActivated.add(name);
        this.pendingRestoredTools.delete(name);
      }
    }
    const full = activeToolNamesWithDeferral(this.toolStatusDeps(), this.toolSearchActivated);
    if (mode === "plan") {
      const excluded = new Set<string>(PLAN_MODE_EXCLUDED_TOOLS);
      session.setActiveToolsByName(full.filter((name) => !excluded.has(name)));
      return;
    }
    session.setActiveToolsByName(full);
  }

  /**
   * How `read_mcp_resource` reaches this panel's agent for `server`'s resources, from the same eligibility and
   * active set `applyActiveToolsForMode` applies: active now, loadable through ToolSearch, or not at all; a URI
   * its tool lists turn off or a deny rule covers cannot be read.
   */
  private async mcpResourceReach(server: string): Promise<ResourceReadReach> {
    const readTool = this.mcpResourceReadTool(server);
    if (readTool === null) return NO_RESOURCE_READ;
    const turnedOff = disabledResourceMatcher(this.disabledToolEntries());
    const rules = await this.options.permissionHandler.mcpResourceRuleFilter(READ_MCP_RESOURCE);
    return { readTool, unreadable: (uri) => turnedOff(server, uri) || rules.resourceDenied(server, uri) };
  }

  private mcpResourceReadTool(server: string): ResourceReadReach["readTool"] {
    if (!(this.mcpClientManager()?.resourceServers() ?? []).some((candidate) => candidate.serverName === server)) return null;
    if (this.runtime?.session.getActiveToolNames().includes(READ_MCP_RESOURCE)) return "direct";
    return this.deferrableNow().has(READ_MCP_RESOURCE) ? "deferred" : null;
  }

  /** The eligible tools ToolSearch may load right now. */
  private deferrableNow(): Set<string> {
    const deps = this.toolStatusDeps();
    return new Set(loadableToolNames(deferredToolNames(fullActiveToolNamesFrom(deps), mcpDeferrableNames(deps), deps.designRole), userScopeReach(), deps.designRole));
  }

  /** A newly bound conversation starts from the loadout its transcript recorded, the record pi restores a resumed session from. */
  private seedRestoredTools(session: AgentSession): void {
    const { active, pending } = restoredDeferredTools(session.sessionManager.getBranch(), this.deferrableNow());
    for (const name of active) this.toolSearchActivated.add(name);
    for (const name of pending) this.pendingRestoredTools.add(name);
  }

  /** Snapshot the live flags/catalogs the tool-status pure functions consume. */
  private toolStatusDeps(): ToolStatusDeps {
    return {
      webEnabled: isWebSearchEnabled(),
      teamEnabled: this.isTeamEnabled(),
      teamAvailable: !!this.options.teamService,
      ...(this.options.memoryService ? { memoryService: this.options.memoryService } : {}),
      ...(this.options.compassService ? { compassService: this.options.compassService } : {}),
      browserAvailable: this.options.browser !== undefined,
      browserEnabled: this.isBrowserEnabled(),
      imageEnabled: this.options.platform.settings.get<boolean>(IMAGE_ENABLED_SETTING, false),
      imageAvailability: imageAvailability(this.imageModelId(), this.imageRuntime()),
      forgeAvailable: this.forgeTools !== undefined,
      forgeEnabled: this.options.platform.settings.get<boolean>(TOOL_GROUP_SETTINGS.forge, true),
      forgeUnavailable: forgeGroupUnavailable(),
      themeUnavailable: themeGroupUnavailable(),
      themeAvailable: this.options.themeTools !== undefined,
      themeEnabled: this.options.platform.settings.get<boolean>(TOOL_GROUP_SETTINGS.theme, true),
      themeSwitchOnDevice: this.options.platform.remote !== undefined,
      mcpEnabled: this.isMcpEnabled(),
      mcpToolNames: this.mcpToolNames(),
      mcpDeferrableToolNames: this.mcpClientManager()?.deferrableToolNames() ?? [],
      mcpResourceExposure: resourceToolsExposure(this.mcpClientManager()?.resourceServers() ?? []),
      disabled: this.disabledToolSet(),
      ...(this.options.platform.remote ? { hostSettings: this.options.platform.settings } : {}),
      designEnabled: this.design.enabled(),
      artifactsAvailable: this.options.platform.artifactPages !== undefined,
      artifactsEnabled: this.artifacts.enabled(),
      designRole: this.design.isDesignChat(),
      ruleSet: this.design.ruleSet(),
    };
  }

  /**
   * The full active tool set: native pi tools + (web tools when enabled) + Damocles custom tools + the
   * live-enabled module tools, minus the per-tool disabled set. Membership is read live every call, so
   * `refreshActiveTools()` re-applies a master/per-tool toggle change on the next turn.
   */
  private fullActiveToolNames(): string[] {
    return fullActiveToolNamesFrom(this.toolStatusDeps());
  }

  /** This panel's folder MCP view, or null before `start()` resolves the folder. */
  private mcpClientManager(): McpToolSource | null {
    return this.folder?.mcp ?? null;
  }

  /** Master MCP switch — `damocles.mcp.enabled` (default true: "configured = active", Claude-Code parity). */
  private isMcpEnabled(): boolean {
    return this.options.platform.settings.get<boolean>("damocles.mcp.enabled", true);
  }

  /** The pi tool names for every enabled MCP server's tools/resources (live + cache fallback). */
  private mcpToolNames(): string[] {
    return this.mcpClientManager()?.allToolNames() ?? [];
  }

  /** Recompute + re-apply the active tool set for the current permission mode; effective next turn.
   *  Also re-publishes ToolSearch: its description is captured at wrap time, so without this a
   *  subsystem toggled off mid-session stays advertised in the inventory the model reads. */
  refreshActiveTools(): void {
    this.applyActiveToolsForMode(this.permissionMode);
    this.folder?.republishToolSearch();
  }

  /**
   * This session's deferrable universe for `ToolSearch`. MCP groups come from each descriptor's
   * `serverName` (`mcpToolSearchGroup`), never from parsing the tool name, so the group the model is
   * shown is the one the resolver accepts.
   */
  deferrableToolsSnapshot(): DeferrableSnapshot {
    const session = this.runtime?.session;
    const deps = this.toolStatusDeps();
    const eligible = fullActiveToolNamesFrom(deps);
    // a tool whose user-scope service this core cannot reach stays eligible and deferred, but off the menu
    const names = loadableToolNames(deferredToolNames(eligible, mcpDeferrableNames(deps), deps.designRole), userScopeReach(), deps.designRole);
    const pendingMcpServers = (this.mcpClientManager()?.getServerStatuses() ?? [])
      .filter((status) => status.enabled && status.status !== 'connected')
      .map((status) => status.name);
    // Menu facts come from the MCP client, never from pi's tool registry: reading that registry to
    // build the ToolSearch description re-enters ToolSearch's own description getter and recurses.
    const deferrable = new Set(names);
    const eligibleSet = new Set(eligible);
    const mcpDescriptions = new Map<string, McpToolMenuEntry>();
    const directMcpGroups = new Set<string>();
    for (const d of this.mcpClientManager()?.getAllToolDescriptors() ?? []) {
      if (d.exposure === "direct" && eligibleSet.has(d.piName)) directMcpGroups.add(mcpToolSearchGroup(d.serverName));
      if (!deferrable.has(d.piName)) continue;
      mcpDescriptions.set(d.piName, {
        description: d.description,
        group: mcpToolSearchGroup(d.serverName),
        ...(d.serverDescription ? { serverDescription: d.serverDescription } : {}),
      });
    }
    const mcpGroups = mcpGroupsOf(names, mcpDescriptions);
    const loaded = new Set(session?.getActiveToolNames() ?? []);
    return {
      names,
      loaded,
      mcpGroups,
      inert: deferredInertReasons(deps, eligible, loaded),
      excluded: deferredToolExclusions(deps),
      ...(directMcpGroups.size ? { directMcpGroups } : {}),
      ...(pendingMcpServers.length ? { pendingMcpServers } : {}),
      ...(mcpDescriptions.size ? { mcpDescriptions } : {}),
      ...(deps.designRole ? { design: true } : {}),
    };
  }

  /**
   * The first prompt of each session waits, up to `MCP_STARTUP_WAIT_MS`, until the MCP client has loaded and
   * no enabled server with Always-loaded tools is still connecting (`pendingDirectServers`), so those tools
   * are declared in its first request and cached tools are on its ToolSearch menu. Other servers never hold
   * a prompt. A tool whose server connects later is active from the next turn.
   * The folder's own tools-changed listener registers and activates the tools before this wait sees
   * the change, because it subscribed to the view first. `signal` is the waiting send's, which a Stop,
   * New chat, resume switch or disposal aborts. On a daemon's core the same wait first waits while the
   * send's device has not read its personal MCP servers yet, until they arrived and this panel's managers
   * took them; a failed read of them is said once and the wait goes on for the other servers.
   */
  async waitForAlwaysLoadedMcp(sessionId: string, signal: AbortSignal): Promise<void> {
    if (this.mcpStartupWaitedSessionId === sessionId) return;
    this.mcpStartupWaitedSessionId = sessionId;
    const source = this.mcpClientManager();
    if (!source || !this.isMcpEnabled()) return;
    const relayed = this.relayedMcpArrival();
    const arrival = relayed.arrival;
    let read = relayed.state;
    const pending = source.pendingDirectServers();
    if (read === "failed") this.noticeRelayedMcpUnread();
    if (!arrival && pending.length === 0) return;
    this.emit({
      type: "notification",
      notificationType: "info",
      message: arrival
        ? l("Reading the MCP servers of your computer")
        : pending.length === 1 ? l("Waiting for MCP server {0}", pending[0]!) : l("Waiting for MCP servers {0}", pending.join(", ")),
    });
    const outcome = await waitForPendingDirectServers(source, signal, MCP_STARTUP_WAIT_MS, arrival && (async (ended) => {
      read = await arrival(ended);
      if (read === "failed") this.noticeRelayedMcpUnread();
    }));
    log("[PiSession] Always-loaded MCP wait ended: %s", outcome);
    if (outcome === "timeout" && read === "reading") {
      this.emit({
        type: "notification",
        notificationType: "info",
        message: l("Damocles has not read the MCP servers of your computer yet. Their Always-loaded tools join from the next turn after they arrive."),
      });
      return;
    }
    const late = outcome === "timeout" ? source.pendingDirectServers() : [];
    if (late.length > 0) {
      this.emit({
        type: "notification",
        notificationType: "info",
        message: late.length === 1
          ? l("MCP server {0} is still connecting. Its Always-loaded tools join from the next turn after it connects.", late[0]!)
          : l("MCP servers {0} are still connecting. Their Always-loaded tools join from the next turn after they connect.", late.join(", ")),
      });
    }
  }

  private noticeRelayedMcpUnread(): void {
    log("[PiSession] the send's device could not read its personal MCP servers; this prompt goes without them");
    this.emit({
      type: "notification",
      notificationType: "warning",
      message: l("Damocles could not read the MCP servers of your computer, so this prompt goes without their tools."),
    });
  }

  /**
   * A daemon's core: how the send's device (its actor, else the acting client) stands with its personal MCP servers, and
   * while it reads them, a step that settles with the read's state once they arrived and this panel's managers took them.
   */
  private relayedMcpArrival(): { readonly state: RelayedMcpRead; readonly arrival?: (ended: AbortSignal) => Promise<RelayedMcpRead> } {
    const remote = this.options.platform.remote;
    const clientId = remote ? currentPin(remote).clientId : undefined;
    if (!remote || clientId === undefined) return { state: "known" };
    const state = relayedMcpState(remote, clientId);
    if (state !== "reading") return { state };
    return { state, arrival: async (ended) => {
      const read = await relayedMcpRead(remote, clientId, ended);
      if (read !== "known") return read;
      // the delta path feeds a scope built from the arrived servers, then reconciles the managers to it
      const fed = (): boolean => (remote.clients.mcp(clientId) ?? []).every((server) => this.mcpScope?.relayed?.includes(server.name) === true);
      if (!ended.aborted && !fed()) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            this.mcpScopeListeners.delete(check);
            ended.removeEventListener("abort", done);
            resolve();
          };
          const check = (): void => {
            if (fed()) done();
          };
          this.mcpScopeListeners.add(check);
          ended.addEventListener("abort", done, { once: true });
        });
      }
      await this.mcpScopeApplied;
      return "known";
    } };
  }

  /** Load deferred tools into the live active set. Synchronous, so pi's before/after active-set diff
   *  around the calling `ToolSearch.execute` observes the addition and stamps `addedToolNames`. */
  activateDeferredTools(names: string[]): void {
    for (const name of names) this.toolSearchActivated.add(name);
    this.applyActiveToolsForMode(this.permissionMode);
  }

  /**
   * Requested MCP tool names absent from the live session's registry — non-empty only when the session
   * is bound to an extension instance `FolderRuntime` no longer has attached, or pi rejected a tool.
   */
  private missingMcpRegistryNames(session: AgentSession): string[] {
    const requested = new Set(this.fullActiveToolNames().filter(isMcpToolName));
    if (requested.size === 0) return [];
    const present = new Set(session.getAllTools().map((t) => t.name).filter(isMcpToolName));
    return [...requested].filter((name) => !present.has(name));
  }

  /**
   * Handle an MCP tools-changed for THIS panel. Fast path (registry already current): just re-apply the
   * active set. Slow path (orphaned runtime missing the new tools): rebuild via `session.reload()`, then
   * re-apply. The reload is deferred while the session is busy and flushed at the next turn.
   */
  reloadForMcpToolChange(): void {
    const session = this.runtime?.session;
    if (!session) return;
    if (this.missingMcpRegistryNames(session).length === 0) {
      // Registry already current → cheap active-set re-apply, no runtime rebuild.
      this.refreshActiveTools();
      return;
    }
    // Orphaned. `session.reload()` rebuilds the runtime + resets API providers, so never run it under any
    // in-flight work: a run, the `agent_settled` handlers of one, a compaction (`RunLifecycle.busy`), and a send
    // whose `prompt()` has not opened its run yet (`processingFlag`). Defer to next turn.
    if (this.isSessionBusy(session)) {
      this.mcpReloadPendingAfterTurn = true;
      return;
    }
    void this.runMcpReload();
  }

  /** Any turn-level work in flight, so a runtime-rebuilding `session.reload()` must be deferred; `flushing` is a send that waits for the reload. */
  private isSessionBusy(session: AgentSession, flushing?: OutgoingPrompt): boolean {
    return (this.processingFlag && (flushing === undefined || this.currentSend !== flushing)) || this.compacting || this.runOf(session)?.busy === true;
  }

  /**
   * Drive `session.reload()` for the orphaned-runtime case. Fail-soft (a reload error leaves the session
   * usable), serialized with reset/newSession, and single-flight (concurrent requests coalesce).
   * `flushing` is the send that awaits this reload before its prompt, so its own `processingFlag` does not defer it.
   */
  private runMcpReload(flushing?: OutgoingPrompt): Promise<void> {
    this.mcpReloadPendingAfterTurn = false;
    // Single-flight: a reload already running picks up the latest registry when it settles, so just flag
    // a re-run instead of stacking a second rebuild (a burst of connects → one trailing reload).
    if (this.mcpReloadPromise) {
      this.mcpReloadRerunRequested = true;
      return this.mcpReloadPromise;
    }
    // Capture the reset gate now (not late) so reload never runs concurrently with newSession().
    const priorReset = this.resetPromise;
    const chained = (async () => {
      if (priorReset) await priorReset.catch(() => undefined);
      // Loop honors a mid-reload re-run without stacking promises — at most one extra pass, only while
      // still orphaned. The under-lock re-check also no-ops a reload made moot by an interleaved reset.
      do {
        this.mcpReloadRerunRequested = false;
        const session = this.runtime?.session;
        if (!session || this._disposed) return;
        if (this.missingMcpRegistryNames(session).length === 0) {
          this.refreshActiveTools();
          return;
        }
        // pi refuses a reload while a run streams or compacts (agent-session.js:3160-3165 in pi-coding-agent 1.10.0); a run can open at any
        // await above, so this check and the call stay with no await between them.
        if (this.isSessionBusy(session, flushing)) {
          this.mcpReloadPendingAfterTurn = true;
          return;
        }
        try {
          await session.reload();
        } finally {
          // pi's session reload re-reads the settings manager (agent-session.js:3174 in pi-coding-agent 1.10.0) before work that can still throw.
          this.reapplyPiSettings();
        }
        // pi's session reload reloads the folder's shared resource loader
        this.folder?.logPiWarnings();
        this.applyActiveToolsForMode(this.permissionMode);
      } while (this.mcpReloadRerunRequested && !this._disposed);
    })().catch((err) => log("[PiSession] MCP reload failed: %O", err));
    const tracked = chained.finally(() => {
      if (this.mcpReloadPromise === tracked) this.mcpReloadPromise = null;
    });
    this.mcpReloadPromise = tracked;
    return tracked;
  }

  /**
   * Build the Tools-panel snapshot (US): each subsystem's master + availability, and every tool's live
   * enabled state. Layered: Core is always on; a toggleable module/web tool is on iff its group master
   * is enabled AND it is not in the per-tool disabled set.
   */
  getToolStatus(): ToolsSnapshot {
    return buildToolStatusFrom(this.toolStatusDeps());
  }

  /**
   * The per-tool active-set names the user disabled, read live: `damocles.tools.disabled` plus the MCP
   * tools whose exposure is `off` in this folder.
   */
  private disabledToolSet(): Set<string> {
    const disabled = new Set(this.disabledToolEntries());
    for (const name of this.mcpClientManager()?.offToolNames() ?? []) disabled.add(name);
    return disabled;
  }

  /** `damocles.tools.disabled` as written: tool names, and URI-scoped entries that turn off one resource or a pattern. */
  private disabledToolEntries(): string[] {
    const list = this.options.platform.settings.get<unknown>("damocles.tools.disabled", []);
    return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === "string") : [];
  }

  /** The live `damocles.browser.enabled` flag — the browser service is always wired; this gates it. */
  private isBrowserEnabled(): boolean {
    return this.options.platform.settings.get<boolean>("damocles.browser.enabled", true);
  }

  private imageModelId(): string {
    return this.options.platform.settings.get<string>(IMAGE_MODEL_SETTING, "");
  }

  private imageRuntime(): ImageRuntime | null {
    return PiRuntime.exists ? PiRuntime.get().modelRuntime : null;
  }

  /** The live `damocles.team.enabled` flag (on by default). */
  private isTeamEnabled(): boolean {
    return this.options.platform.settings.get<boolean>("damocles.team.enabled", true);
  }

  /** Whether this chat can start a team now; the prompt and plan guidance follow the tool set, which a design chat and the disabled set narrow. */
  private teamToolEligible(): boolean {
    return this.fullActiveToolNames().includes(TEAM_CREATE_TOOL);
  }

  private isPlanMode(): boolean {
    return this.options.permissionHandler.turnPermissionMode() === "plan";
  }

  /** The main agent's plan-mode statement, with the same guidance inputs as its system prompt (`agent-start.ts`). */
  private readonly planModeStatement: PlanModeStatement = mainPlanModeStatement(() =>
    buildPlanModeGuidance(this.getPlanFilePath(), {
      teamEnabled: this.teamToolEligible(),
      webSearchEnabled: isWebSearchEnabled(),
    }),
  );

  // ---- subagents (Phase 5) ------------------------------------------------

  /** The subagent concurrency cap (`damocles.subagents.maxConcurrent`), clamped to its declared range. */
  private maxConcurrentSetting(): number {
    return clampSubagentConcurrency(this.options.platform.settings.get<unknown>("damocles.subagents.maxConcurrent", DEFAULT_SUBAGENT_CONCURRENCY, this.options.settingsFolder));
  }

  /** Whether project-scope agents/skills may load — gated on this folder's trust (US-022). */
  private projectScopeTrusted(): boolean {
    return this.options.platform.trust.isTrusted(this.cwd);
  }

  /** The roots the chat's browser opens file:// addresses of, with the served origins its pages got, for the session's life. */
  private browserServedFiles(): ChatServedFiles {
    const chat = this.options.browser?.chat;
    const served = this.options.platform.browserServedFiles;
    this.servedFiles ??= new ChatServedFiles({
      roots: () => {
        const designs = [this.design.role(), ...this.design.ownLinks()].flatMap((own) => (own ? [{ designId: own.designId, folder: own.folder }] : []));
        return { ...(this.options.projectScope ? { project: this.cwd } : {}), designs };
      },
      ...(chat && served ? { serve: (file: ServedFile, root: string) => served.url(chat, file, root) } : {}),
      ...(this.options.platform.remote ? { relayed: true as const } : {}),
    });
    return this.servedFiles;
  }

  /**
   * Create the per-PiSession subagent manager once, bound to the folder's shared registry (one per
   * folder, owned by FolderRuntime). The manager holds the SAME registry instance, so a reload (which
   * mutates it via `register()`) is seen automatically. Subscribe so this panel re-emits availability + trust status when the shared
   * registry reloads (file change or workspace-trust grant).
   */
  private ensureSubagentEngine(pi: PiCodingAgentModule, folder: FolderRuntime): void {
    if (this.subagentManager) return;
    const wsAgents = folder.getWorkspaceAgentRegistry();
    this.agentRegistry = wsAgents.getRegistry();
    this.subagentManager = new AgentManager(this.buildSubagentEngine(pi, folder, wsAgents), this.maxConcurrentSetting());
    this.emitCustomAgents();
    this.emit({ type: "projectTrust", trusted: this.projectScopeTrusted() });
    this._agentsUnsub = wsAgents.onChange(() => {
      this.emitCustomAgents();
      this.emit({ type: "projectTrust", trusted: this.projectScopeTrusted() });
    });
    // Apply a live change to the concurrency cap (the value is otherwise only read at construction).
    this._configUnsub = this.options.platform.settings.onDidChange("damocles", (e) => {
      if (e.affects("damocles.subagents.maxConcurrent")) {
        this.subagentManager?.setMaxConcurrent(this.maxConcurrentSetting());
      }
      if (e.affects("damocles.autoCompact")) {
        this.applyCompactionConfig();
      }
      if (e.affects("damocles.cacheWarming")) {
        this.applyCacheWarmingConfig();
      }
    });
  }

  /** Emit the spawnable user/project agents (defaults are builtins, shown via AVAILABLE_AGENTS). */
  private emitCustomAgents(): void {
    if (!this.agentRegistry) return;
    const agents: CustomAgentInfo[] = this.agentRegistry
      .getAvailableConfigs()
      .filter((c) => c.isDefault !== true)
      .map((c) => ({
        name: c.name,
        description: c.description,
        source: AGENT_SCOPE_BY_SOURCE[c.source ?? "default"],
        ...(c.model ? { model: c.model } : {}),
        ...(c.builtinToolNames ? { tools: c.builtinToolNames } : {}),
      }));
    this.emit({ type: "customAgents", agents });
  }

  private trackedNestedSessions(folder: FolderRuntime): Pick<SubagentEngine, "createSession" | "forgetSession"> {
    return {
      createSession: async (opts) => {
        const session = this.pinRunStarts(await folder.createSubagentSession({ ...opts, budgetStopRequested: () => this._budgetStopRequested }));
        this.unpersistedImages.track(session);
        this.nestedArtifactTracks.set(session, this.artifacts.trackNested(session));
        return session;
      },
      forgetSession: (session) => {
        this.unpersistedImages.untrack(session);
        this.nestedArtifactTracks.get(session)?.();
        this.nestedArtifactTracks.delete(session);
        folder.forgetSubagentSession(session);
      },
    };
  }

  /** Build the deps the AgentManager needs to run one subagent (model policy + budget owned here). */
  private buildSubagentEngine(pi: PiCodingAgentModule, folder: FolderRuntime, agents: WorkspaceAgentRegistry): SubagentEngine {
    return {
      cwd: this.cwd,
      trust: this.options.platform.trust,
      registry: agents.getRegistry(),
      registryLoaded: () => agents.whenLoaded(),
      ...this.trackedNestedSessions(folder),
      permissionHandler: this.options.permissionHandler,
      isPlanMode: () => this.options.permissionHandler.turnPermissionMode() === "plan",
      ...this.checkpointBaselineField(),
      worktreeIsolation: () => this.worktreeIsolation(),
      designScope: () => this.design.scope(),
      artifactScope: () => this.artifacts.scope(),
      machine: this.chatMachine(),
      browserFiles: this.browserServedFiles(),
      nestedDesign: () => this.nestedDesignGrant(),
      ...(this.forgeTools ? { forgeTools: this.forgeTools } : {}),
      shellCancelFor: (agentId) => this.shellCancel.forContext(this.noteDeliveryForSubagent(agentId)),
      postMessage: (m) => this.emit(m),
      getParentSystemPrompt: () => this.parentPromptForAgents(),
      getParentSessionId: () => this.currentSessionId ?? this.memorySessionId,
      subagentStoreDir: () => subagentsDir(piSessionDirOf(this.cwd, this.liveSessionId()), this.liveSessionId()),
      recordInvocation: (data) => this.recordAgentInvocation(data),
      parentBranch: () => this.parentBranch(),
      assertResumableModel: (path, agentId) => this.assertResumableModel(path, agentId),
      parentFullToolNames: () => this.fullActiveToolNames(),
      // ONE call per spawn: the MCP definitions are APPENDED to this agent's customTools here, exactly
      // as `buildTeamAgentCustomTools` appends the `team_*` tools, and the caller derives `tools:`,
      // `mcpToolNames:`, the deferrable set and the gate classifier from the same returned snapshot.
      buildAgentToolset: (input) => {
        const mcp = this.buildNestedMcp(pi, {
          disallowed: input.mcpDisallowed,
          agent: { agentId: input.agentId, agentName: input.agentName },
        });
        return { customTools: [...this.buildSubagentCustomTools(pi, this.noteDeliveryForSubagent(input.agentId), input.agentId, this.subagentToolGrant(input)), ...mcp.tools], mcp };
      },
      disposeBrowserScope: (scopeId, closeTabs) => this.disposeAgentBrowserScope(scopeId, closeTabs),
      cancelAgentDialogs: (agentId) => this.uiContext.cancelAgentDialogs(agentId),
      resolveModel: (input) => this.resolveSubagentModel(input.agentConfig),
      modelBilling: (model) => piModelBilling(model, this.modelBillingDeps()),
      onSubagentCost: (delta) => this.adapter.addExternalCost(delta),
      onRunsChanged: () => this.publishSessionState(),
      getHooksDispatch: () => folder.getHooksDispatchDeps(),
      deferredInert: () => this.deferredInert(),
      deferredExcluded: () => deferredToolExclusions(this.toolStatusDeps()),
    };
  }

  private deferredInert(): ReadonlyMap<string, ToolGroupInertReason> {
    const deps = this.toolStatusDeps();
    return deferredInertReasons(deps, fullActiveToolNamesFrom(deps), new Set(this.runtime?.session.getActiveToolNames() ?? []));
  }

  /** The prompt an append-mode agent inherits: the transcript's, which outlives the run that set it, unlike `session.systemPrompt`. */
  private parentPromptForAgents(): string {
    const session = this.runtime?.session;
    const piAi = loadedPiAi();
    return session && piAi ? inheritedParentPrompt(session.messages, piAi) : "";
  }

  /** The live parent session's id; agent data is filed under it. */
  private liveSessionId(): string {
    const sessionId = this.runtime?.session.sessionId;
    if (!sessionId) throw new Error("No live session to file subagent data under");
    return sessionId;
  }

  /** The live session's current branch: the only index of the agents this conversation invoked. */
  parentBranch(): readonly SessionEntry[] {
    return this.runtime?.session.sessionManager.getBranch() ?? [];
  }

  /** Reject with the resume error unless the model recorded in the agent session file at `path` is usable. */
  async assertResumableModel(path: string, agentId: string): Promise<void> {
    await this.requireFolder().assertResumableModel(path, agentId);
  }

  /** Tell the model which agents were interrupted before the next user prompt. */
  requestInterruptionCheck(): void {
    this.interruptionCheckPending = true;
  }

  /** Index an agent invocation on the parent branch. The parent's assistant message holding the tool
   *  call is already flushed, so pi writes the entry to disk immediately. */
  recordAgentInvocation(data: AgentInvocationData): void {
    const session = this.runtime?.session;
    if (!session) {
      log("[PiSession] agent invocation %s not recorded: no live session", data.id);
      return;
    }
    try {
      session.sessionManager.appendCustomEntry(DAMOCLES_AGENT_INVOCATION_ENTRY, data);
    } catch (err) {
      log("[PiSession] recording agent invocation %s failed: %O", data.id, err);
      this.emit({
        type: "notification",
        message: data.kind === "team"
          ? l("Could not record a team in the chat file; its card will not be restored after a reload.")
          : l("Could not record a subagent in the chat file. After a reload its card will not be restored, and the model will not receive a result it has not received by then."),
        notificationType: "warning",
      });
    }
  }

  /**
   * Pre-settlement coordinator: the "keep the run going" mechanisms compose here, at most one draft per boundary. The
   * background keep-alive runs first, then the design draft (an owed result or brief, PD-27), then the plan-mode hold, then the
   * artifact check; pi re-enters this boundary after each continuation round, where the earlier ones have nothing left and the
   * next gets its chance. A version pause owed (PD-29) adds no plan-mode hold and no check, so the run settles and its card and
   * prompt land after. Returns the entry to append, or undefined to let the run settle.
   */
  private async onBeforeSettle(event: AgentBeforeSettleEvent): Promise<CustomMessageEntryDraft | undefined> {
    if (!this.runtime?.session || this.stopRequested()) return undefined;
    const draft = (await this.tryBackgroundKeepAlive()) ?? (await this.designSettleDraft());
    // A version pause lets the run settle: its prompt decides how the next run starts (PD-29).
    const session = this.runtime?.session;
    if (draft || (session && this.design.pauseOwed(session))) return draft;
    return this.tryPlanModeHold(event) ?? (session ? await this.tryArtifactCheck(event, session) : undefined);
  }

  /**
   * The end-of-turn check of the artifact pages this run changed (docs/artifacts.md), only at a boundary no earlier draft took:
   * a failed check is the boundary's draft, a clean or skipped one a hidden entry, and pages left over wait for the next boundary.
   */
  private async tryArtifactCheck(event: AgentBeforeSettleEvent, session: AgentSession): Promise<CustomMessageEntryDraft | undefined> {
    if (event.outcome !== "completed" || this.stopRequested()) return undefined;
    // The user's queued message continues the run, and the check waits for the boundary after it.
    if (session.agent.peekQueuedMessages().length > 0) return undefined;
    const draft = await artifactCheckDraft(this.artifactCheck, session.sessionId, this.pinStop.signal);
    return draft && !this.stopRequested() && this.runtime?.session === session ? draft : undefined;
  }

  /**
   * Keep-alive: when a run is about to settle while background subagents are still running, await ALL of
   * them and carry their results into one more request as a `display:false` custom entry, so the model
   * finishes its answer using the results (the user's requirement: the parent must not finish until its
   * background subagents complete). ESC (`_aborting`, which `abortAll()`s the subagents) breaks the wait.
   */
  private async tryBackgroundKeepAlive(): Promise<CustomMessageEntryDraft | undefined> {
    const mgr = this.subagentManager;
    if (!mgr || this.stopRequested()) return undefined;
    if (mgr.hasPendingBackground()) {
      await mgr.waitForBackground();
      if (this.stopRequested()) return undefined;
    }
    // pi commits each settle's draft before the next settle runs, so D already holds this turn's earlier injections.
    const completed = mgr.deliverableLive();
    if (completed.length === 0) return undefined;

    return {
      type: "custom_message",
      customType: SUBAGENT_RESULTS_CUSTOM_TYPE,
      content: formatBackgroundResults(completed),
      display: false,
      details: backgroundResultsDetails(completed),
    };
  }

  /**
   * Plan-mode hold: deterministically funnel every plan-mode turn through `ExitPlanMode`. When a plan-mode
   * turn is about to settle WITHOUT the model having successfully exited plan mode, carry a hidden nudge
   * into one more request — the model must then call ExitPlanMode or AskUserQuestion (which keeps the turn
   * alive on its own); it can no longer silently stop with an unapproved plan. The prose guidance in
   * `plan-mode-guidance.ts` is the first line of defense; this is the deterministic backstop for when the
   * model ignores it.
   *
   * The funnel is deliberately unbounded, so convergence has to come from the nudge text rather than from
   * a retry cap: `selectPlanModeNudgeText` escalates once this turn has already produced a nudge. The
   * count selects which text goes out, never whether one does.
   *
   * Fires iff ALL hold: still in plan mode; no NON-error `ExitPlanMode` result in this turn (an approved
   * exit returns a normal result and suppresses the nudge; a rejected exit leaves only an isError result
   * and does not); the last assistant message stopped cleanly (`stopReason === 'stop'` — never on
   * error/aborted/length or an auto-retry); the user has nothing queued; and we are not aborting. The
   * mode is re-read live at every settle, so switching out of plan mode (via the UI) stops the funnel on
   * the very next turn — the user always has a non-Stop way out.
   */
  private tryPlanModeHold(event: AgentBeforeSettleEvent): CustomMessageEntryDraft | undefined {
    if (this.permissionMode !== "plan") return undefined;
    if (this.stopRequested()) return undefined;
    // Hold no opinion while the user has something queued: the nudge would land immediately ahead of
    // their own message, telling the model to exit plan mode just before a human instruction that may
    // say otherwise. It re-fires at the next settle if still needed. Reads the agent's own queue, not
    // `pendingMessageCount`: `sendCustomMessage` bypasses the mirror that one counts.
    if ((this.runtime?.session.agent.peekQueuedMessages().length ?? 0) > 0) return undefined;
    // The boundary event carries no per-turn message list, so both predicates read the session
    // projection. `turnHasNonErrorExitPlanModeResult` scopes itself to the current turn; `lastAssistant`
    // does not need to, because every run reaching this boundary has appended an assistant message, a
    // synthetic one even on hard failure (`agent.js:368-384` in pi-agent-core 1.10.0), so the last one is always this turn's.
    const messages = event.context.contextMessages;
    if (turnHasNonErrorExitPlanModeResult(messages)) return undefined;
    if (lastAssistant(messages)?.stopReason !== "stop") return undefined;
    // A model never told that plan mode started gets the plan-mode instructions before any nudge.
    const notice = planModeChangeNotice(messages, true, this.planModeStatement);
    if (notice) return { type: "custom_message", ...notice };

    return {
      type: "custom_message",
      customType: PLAN_MODE_NUDGE_CUSTOM_TYPE,
      content: selectPlanModeNudgeText(messages),
      display: false,
    };
  }

  /**
   * The frozen MCP snapshot for ONE nested spawn — the single source for that agent's `mcp__*` entries
   * in `tools:`, its MCP customTool definitions, its deferred baseline, its gate read-only classifier
   * and its ToolSearch blurbs.
   *
   * `eligible` is `fullActiveToolNames()`, read ONCE. That one read is what applies the
   * `damocles.mcp.enabled` master switch and the `damocles.tools.disabled` per-tool set to nested
   * agents — `fullActiveToolNamesFrom` already does `...(mcpEnabled ? mcpToolNames : [])` and already
   * subtracts the disabled set (`tool-status.ts:65`). There is deliberately NO second `isMcpEnabled()`
   * check here: a duplicated gate is a gate that drifts, and a nested agent silently keeping a tool the
   * panel dropped is exactly the divergence this slice removes.
   */
  private buildNestedMcp(
    pi: PiCodingAgentModule,
    opts: { disallowed?: ReadonlySet<string>; agent?: AgentUiAttribution },
  ): NestedMcpToolset {
    const folder = this.requireFolder();
    return buildNestedMcpToolset(pi, folder.mcpModule, folder.mcp, {
      eligible: new Set(this.fullActiveToolNames()),
      disabledEntries: this.disabledToolEntries(),
      resourceRuleFilter: (toolName) => this.options.permissionHandler.mcpResourceRuleFilter(toolName),
      ...(opts.disallowed ? { disallowed: opts.disallowed } : {}),
      // A nested session never binds this panel's `ExtensionUIContext`, so its MCP tools would resolve
      // pi's no-op UI and answer every `elicitation/create` with a silent cancel. Handing the per-agent
      // bridge in at spawn is what routes the prompt to the parent panel, attributed and cancellable.
      ...(opts.agent ? { elicitationUi: this.uiContext.forAgent(opts.agent) } : {}),
    });
  }

  /** Build a nested subagent's / team agent's customTools: the same set without the subagent tools (no
   *  manager → no recursion). `browserScopeId` (the subagent record id / team agent id) isolates this
   *  agent's browser tools to its own tab scope; omitted → the chat's human scope (only the main agent).
   *  `deliverUserNote` is the caller's: a subagent and a team agent are indistinguishable from
   *  `browserScopeId` alone, and each reaches its own conversation through a different channel. */
  private buildSubagentCustomTools(pi: PiCodingAgentModule, deliverUserNote: (text: string) => void, browserScopeId?: string, nested?: CustomToolDeps["nested"]): ToolDefinition[] {
    if (browserScopeId) this.ownedBrowserScopes.add(browserScopeId);
    return buildCustomTools({
      pi,
      cwd: this.cwd,
      permissionHandler: this.options.permissionHandler,
      ...(this.options.memoryService ? { memoryService: this.options.memoryService } : {}),
      ...(this.options.compassService ? { compassService: this.options.compassService } : {}),
      ...(this.options.browser ? { browser: this.options.browser } : {}),
      ...(browserScopeId ? { browserScopeId } : {}),
      ...(this.options.platform.remote ? { browserRelay: this.options.platform.remote } : {}),
      browserServedFiles: this.browserServedFiles(),
      ...(this.forgeTools ? { forgeTools: this.forgeTools } : {}),
      getSessionId: () => this.memorySessionId,
      getShellOptions: () => this.shellOptions(),
      allowedNetworkHosts: () => this.allowedNetworkHosts(),
      shellCredentials: (toolCallId) => this.shellCredentials(toolCallId),
      shellCancel: this.shellCancel,
      deliverUserNote,
      shellJob: this.shellJob,
      ...(nested ? { nested } : {}),
    });
  }

  /** A design chat's verification tools for its subagents, those its rule set builds (D99); undefined outside a design chat. */
  private nestedDesignGrant(): NestedDesignGrant | undefined {
    const role = this.design.role();
    if (!role) return undefined;
    return nestedDesignGrantOf(role.folder, this.design.ruleSet());
  }

  /** A subagent's question asker, and in a design chat its granted design tools over the design chat's branch with its own model. */
  private subagentToolGrant(input: Parameters<SubagentEngine["buildAgentToolset"]>[0]): CustomToolDeps["nested"] {
    const asker = { agentId: input.agentId, parentToolUseId: input.parentToolUseId };
    if (!this.design.role()) return { asker };
    const { chat, questionDecisions } = this.designChatToolDeps(() => this.runtime?.session, { agentId: input.agentId, model: input.model });
    return {
      asker: { ...asker, answered: input.answered },
      design: { chat, ruleSet: this.design.ruleSet(), tools: input.designTools, questionDecisions },
    };
  }

  /**
   * Resolve a spawn's model. Precedence: the agent template's `model:` > (Explore subagent only)
   * `damocles.explore.model` / provider-matched cheap model >
   * inherit the panel's session model. The spawning LLM has NO say — there is no `model` param on the
   * `Agent` tool — so a subagent runs on the session model unless a template declares otherwise.
   * `enabledModels` scope is enforced (out-of-scope → fail soft); `readScope` reads it, once per call unless a caller shares one read.
   */
  private resolveSubagentModel(
    agentConfig: AgentConfig,
    readScope: (modelRuntime: NonNullable<PiRuntime["modelRuntime"]>) => ReturnType<typeof resolveEnabledModels> = (modelRuntime) => resolveEnabledModels(readEnabledModels(this.cwd), modelRuntime),
  ): ResolvedSubagentModel {
    const piRuntime = PiRuntime.get();
    const registry = piRuntime.modelLookup;
    const modelRuntime = piRuntime.modelRuntime;
    if (!registry || !modelRuntime) return { error: "pi runtime not initialized" };
    const openai = piRuntime.getOpenAIAuthStatus();
    const preferApiKey = this.preferOpenAIApiKey();
    const scope = readScope(modelRuntime);

    // Names the allowlist as the thing to edit: a configured `enabledModels` that resolves to nothing
    // denies every model (fail-closed by design), so one typo there fails every spawn — and a message
    // naming only the model sends the user hunting through templates instead.
    const scopeError = (model: Model<Api>): string | undefined =>
      scope && !isModelInScope(model, scope)
        ? `Model ${model.provider}/${model.id} is outside the \`enabledModels\` allowlist in pi's settings.json.`
        : undefined;
    const label = (model: Model<Api>): string => modelLabel(piModelToModelInfo(model));
    const thinking = agentConfig.thinking ? { thinkingLevel: agentConfig.thinking } : {};
    const billing = this.modelBillingDeps(openai, preferApiKey);
    const billed = (model: Model<Api>) => piModelBilling(model, billing);

    // 1. The agent template's `model:` — the only place a per-agent model requirement is declared.
    const explicit = agentConfig.model;
    if (explicit) {
      const curated = resolvePiModel(explicit, registry, openai, preferApiKey);
      // An unauthed model resolves to a `Model` but would die on its first request.
      const model = curated.authed ? curated.model : undefined;
      const outsidePlan = curated.notInPlan ? curated.model : undefined;
      // A template naming an unusable model is a config error the user must fix in the template — it is
      // surfaced, never silently downgraded to the session model, which would hide the broken pin. The
      // cause is branched: an unknown id means edit the template, an unauthed one means sign in.
      if (!model) {
        const where = agentConfig.filePath ?? "the agent template";
        if (outsidePlan) return { error: `Agent "${agentConfig.name}" cannot run: ${notInPlanClause(outsidePlan)}, the model its \`model:\` field names. Change that field in ${where}.` };
        const cause = curated.model
          ? takesOnlyKey(curated.model.provider)
            ? `its provider (${refusalNames(curated.model).provider}) has no API key. Add an API key for that provider, or change the \`model:\` field in ${where}.`
            : `its provider (${refusalNames(curated.model).provider}) is not signed in. Sign in to that provider, or change the \`model:\` field in ${where}.`
          : `that model is not available. Fix the \`model:\` field in ${where}, or remove it to use the session model.`;
        return { error: `Agent "${agentConfig.name}" declares model "${explicit}", but ${cause}` };
      }
      const err = scopeError(model);
      if (err) return { error: `Agent "${agentConfig.name}" declares model "${explicit}", but ${err[0]!.toLowerCase()}${err.slice(1)}` };
      return { model, modelLabel: label(model), ...billed(model), ...thinking };
    }

    // 2. The Explore subagent only: `damocles.explore.model`, else the provider-matched cheap model of the
    //    panel's main model. Plan and general-purpose fall through to inherit the panel's main model (step 3).
    //    Without a level the agent runs at pi's last persisted default, so both paths pass one; pi clamps it per model.
    //    A template's own `thinking:` still wins.
    if (agentConfig.name.toLowerCase() === "explore") {
      const explore = readExploreSetting(this.options.platform.settings, (value) => piRuntime.modelInfoFor(value));
      if (explore.model !== "") {
        // A picked model never falls back to another one.
        const picked = resolvePiModel(explore.model, registry, openai, preferApiKey);
        const info = piRuntime.modelInfoFor(explore.model);
        const refused = picked.model ? undefined : piRuntime.userModelRefusal(explore.model);
        if (info && refused) return { error: `\`${EXPLORE_MODEL_SETTING}\` is ${info.displayName}, which cannot run: ${englishText(refused)}. Choose another Explore model in Settings.` };
        // A key provider's model is registered only once its key is stored, so a missing one there means signed out.
        if (!info || (!picked.model && !info.piProvider)) return { error: `\`${EXPLORE_MODEL_SETTING}\` is "${explore.model}", which is not a model Damocles offers. Choose another Explore model in Settings.` };
        if (picked.notInPlan && picked.model) return { error: `Explore cannot run: ${notInPlanClause(picked.model)}, the model \`${EXPLORE_MODEL_SETTING}\` names. Choose another Explore model in Settings.` };
        if (!picked.model || !picked.authed) {
          const name = providerDisplayName(info);
          const missing = takesOnlyKey(picked.model?.provider ?? info.origin?.provider ?? info.piProvider) ? `${name} has no API key. Add an API key for ${name}` : `${name} is not signed in. Sign in to ${name}`;
          return { error: `\`${EXPLORE_MODEL_SETTING}\` is ${info.displayName}, but ${missing}, or choose another Explore model in Settings.` };
        }
        const err = scopeError(picked.model);
        if (err) return { error: `\`${EXPLORE_MODEL_SETTING}\` is ${info.displayName}, but ${err[0]!.toLowerCase()}${err.slice(1)}` };
        const thinkingLevel = agentConfig.thinking ?? effortToThinkingLevel({ thinkingDisabled: false, effort: explore.effort });
        return { model: picked.model, modelLabel: label(picked.model), ...billed(picked.model), thinkingLevel };
      }
      const cheap = resolveCheapModelFor(this.modelValue, registry, openai, preferApiKey, piRuntime.userModelInfos());
      if (cheap.model && !scopeError(cheap.model)) return { model: cheap.model, modelLabel: label(cheap.model), ...billed(cheap.model), thinkingLevel: agentConfig.thinking ?? "medium" };
    }

    // 3. Inherit the panel's session model — the default for every agent without a template `model:`.
    //    Its effort comes with it, or pi falls back to whatever default it last persisted, which varies
    //    by machine. A template's own `thinking:` still wins. The spawning model never picks the level.
    //    Never spawned without a model, since pi would then choose one itself.
    //    Checked against today's credentials, as the chat's own sends are.
    const shown = resolvePiModel(this.modelValue, registry, openai, preferApiKey);
    if (shown.notInPlan && shown.model) {
      return { error: `Agent "${agentConfig.name}" cannot run: ${notInPlanClause(shown.model)}, this chat's model. Pick another model for the chat.` };
    }
    const inherited = shown.authed ? shown.model : undefined;
    if (!inherited && this.onlySignedOut(this.modelValue, shown, openai)) {
      const provider = providerDisplayName(this.getModelInfo(this.modelValue));
      const missing = takesOnlyKey(this.credentialProviderOf(this.modelValue, shown.model?.provider)) ? `has no API key. Add an API key for ${provider}` : `is not signed in. Sign in to ${provider}`;
      return { error: `Agent "${agentConfig.name}" cannot run: this chat's model, ${this.modelLabelOf(this.modelValue)}, ${missing}, or pick another model for the chat.` };
    }
    if (!inherited) return { error: `Agent "${agentConfig.name}" cannot run: this chat has no model it can run. Pick a model for the chat, or set \`model:\` in the agent's template.` };
    const err = scopeError(inherited);
    if (err) return { error: err };
    const thinkingLevel = agentConfig.thinking ?? effortToThinkingLevel(this.options.resolveThinking(this.modelValue));
    return { model: inherited, modelLabel: label(inherited), ...billed(inherited), thinkingLevel };
  }

  private modelBillingDeps(
    openai = PiRuntime.get().getOpenAIAuthStatus(),
    preferApiKey = this.preferOpenAIApiKey(),
  ): ModelBillingDeps {
    const piRuntime = PiRuntime.get();
    return {
      modelInfo: (value) => piRuntime.modelInfoFor(value),
      claudeAuthMode: piRuntime.getClaudeAuthStatus().mode,
      openai,
      preferApiKey,
      registry: piRuntime.modelLookup ?? undefined,
      flatFeeKeyProviders: piRuntime.flatFeeKeyProviders(),
      tokenBilledProviders: piRuntime.tokenBilledProviders(),
    };
  }

  /** Resolve a pending pi-extension `ctx.ui.*` dialog from a webview response (US-026 seam). */
  resolveExtensionUiResponse(requestId: string, value: string | boolean | null): void {
    this.uiContext.resolve(requestId, value);
  }

  // ---- mcp / plugins / provider / browser (deferred) ----------------------

  /** Live MCP runtime status for the enabled servers; McpManager overlays disabled/imported entries. */
  async getMcpServerStatus(): Promise<McpServerStatusInfo[]> {
    return this.mcpClientManager()?.getServerStatuses() ?? [];
  }

  mcpUserResources(): McpUserResourcePort | null {
    return this.folder?.mcpUserResources ?? null;
  }

  /**
   * Feed this panel's MCP scope: user servers to the shared user manager, the folder partition to this
   * folder's manager. Both reconciles skip an unchanged set, so every panel may feed on every change.
   */
  setMcpServers(scope: McpScope): void {
    this.mcpScope = scope;
    if (this.folder) this.applyMcpScope(scope);
    for (const listener of [...this.mcpScopeListeners]) listener();
  }

  private applyMcpScope(scope: McpScope): void {
    const userMcp = PiRuntime.get().getUserMcp();
    const folder = this.folder;
    if (!userMcp || !folder) return;
    this.mcpScopeApplied = Promise.all([userMcp.reconcile(scope.userUnion), folder.reconcileFolder(scope.folder, scope.userVisible)]).then(() => undefined);
    this.refreshActiveTools();
  }

  setMcpStatusListener(listener: () => void): void {
    this._mcpStatusListener = listener;
  }

  /** Reconnect (or run the OAuth flow for a needs-auth server); refresh the active set on success. */
  async reconnectMcpServerLive(serverName: string): Promise<boolean> {
    const manager = this.mcpClientManager();
    if (!manager) return false;
    const connected = await manager.reconnectOrAuthenticate(serverName);
    this.refreshActiveTools();
    return connected;
  }

  /** Clear the stored token and start a fresh interactive login; refresh the active set on success. */
  async reauthenticateMcpServerLive(serverName: string): Promise<boolean> {
    const manager = this.mcpClientManager();
    if (!manager) return false;
    const connected = await manager.reauthenticate(serverName);
    this.refreshActiveTools();
    return connected;
  }

  /** Clear the stored token and disconnect (server drops to needs-auth). */
  async signOutMcpServerLive(serverName: string): Promise<void> {
    const manager = this.mcpClientManager();
    if (!manager) return;
    await manager.signOut(serverName);
    this.refreshActiveTools();
  }

  // ---- checkpoints / cost / rewind ----------------------------------------

  private createCheckpointService(sessionId: string): CheckpointService {
    const settings = this.options.platform.settings;
    return new CheckpointService({
      cwd: this.checkpointFolder(),
      // A design folder is no git project, whatever repository holds the home folder (PD-39).
      ...(this.design.role() ? { capturesTracked: false } : {}),
      sessionId,
      onCheckpointReady: (id) => this.addCheckpoint(id),
      persist: (record) => this.persistCheckpointRecord(sessionId, record),
      onBaselineTimeout: (waitedMs) => this.emit({
        type: "notification",
        notificationType: "warning",
        message: l("A file change ran before this turn's checkpoint was ready (waited {0} s), so this turn cannot be rewound.", Math.round(waitedMs / 1000)),
      }),
      baselineWaitMs: () => checkpointBaselineWaitMs(settings),
      maxFileSizeBytes: () => checkpointMaxFileSizeBytes(settings),
    });
  }

  /**
   * Record what a Stop cut short once the aborted run has settled, so a reload shows it as the live view
   * did. Same liveness rule as `persistCheckpointRecord`: never after a delete, switch or lost lease.
   */
  private persistTurnStopped(sessionId: string, leafAtStop: string | null, abandoned: readonly string[]): void {
    const session = this.runtime?.session;
    if (!session || session.sessionId !== sessionId || this.lostLeases.has(sessionId)) return;
    const record = turnStoppedRecord(session.sessionManager.getBranch(), leafAtStop, abandoned);
    if (!record) return;
    try {
      session.sessionManager.appendCustomEntry(DAMOCLES_TURN_STOPPED_ENTRY, record);
    } catch (err) {
      log("[PiSession] recording the stopped turn failed: %O", err);
    }
  }

  /**
   * Record a call pi ended unexecuted under an aborted run, at its end, before listeners get it, so the live view and a reload
   * both show it stopped. A call this turn's Stop record will name needs none. Same liveness rule as `persistTurnStopped`.
   */
  private persistAbortSettledCall(sessionId: string, toolCallId: string): void {
    const session = this.runtime?.session;
    if (!session || session.sessionId !== sessionId || this.lostLeases.has(sessionId) || this.adapter.stopNames(toolCallId)) return;
    try {
      session.sessionManager.appendCustomEntry(DAMOCLES_TURN_STOPPED_ENTRY, { toolCallIds: [toolCallId], entryIds: [] });
    } catch (err) {
      log("[PiSession] recording an abort-settled call failed: %O", err);
    }
  }

  /** A run's artifact entry, recorded after the run's versions; same liveness rule as `persistCheckpointRecord`. */
  private persistArtifactTurn(sessionId: string, data: ArtifactTurnData): boolean {
    const session = this.runtime?.session;
    if (!session || session.sessionId !== sessionId || this.lostLeases.has(sessionId)) return false;
    session.sessionManager.appendCustomEntry(ARTIFACT_TURN_ENTRY, data);
    return true;
  }

  /** A clean or skipped artifact check's hidden entry, under `persistArtifactTurn`'s rule; its id, else undefined. */
  private persistArtifactCheck(sessionId: string, note: ArtifactCheckNote): string | undefined {
    const session = this.runtime?.session;
    if (!session || session.sessionId !== sessionId || this.lostLeases.has(sessionId)) return undefined;
    return session.sessionManager.appendCustomEntry(ARTIFACT_CHECK_ENTRY, note);
  }

  /**
   * Append a checkpoint record minted in the background. Only while this panel still holds `sessionId` as
   * its live session: a delete, switch, lost lease or dispose first moves the runtime off it, so a late
   * record never reaches a deleted file or another process's session. Lands at the leaf; readers match
   * records by `userEntryId`, never by position.
   */
  private persistCheckpointRecord(sessionId: string, record: StoredCheckpointRecord): boolean {
    const session = this.runtime?.session;
    if (!session || session.sessionId !== sessionId || this.lostLeases.has(sessionId)) return false;
    session.sessionManager.appendCustomEntry(DAMOCLES_CHECKPOINT_ENTRY, record);
    // a turn's baselines and after-state now come from its entry
    this.chatReview.schedule();
    return true;
  }

  /** The gate's checkpoint for this panel and every agent it spawned, which reads the live service at each wait; none when the chat takes no checkpoints. */
  private checkpointBaselineField(): { checkpointBaseline?: CheckpointBaselineGate } {
    if (!this.fileCheckpoints) return {};
    return {
      checkpointBaseline: {
        folder: this.checkpointFolder(),
        wait: (signal, toolName) => this.checkpointService?.awaitBaseline(signal, toolName) ?? Promise.resolve(),
      },
    };
  }

  get fileCheckpoints(): boolean {
    return this.checkpointsOff === undefined;
  }

  /** A design chat checkpoints its design folder only, never the project, under a home-target parent too (PD-39). */
  get checkpointsOff(): CheckpointsOffReason | undefined {
    if (this.design.role() !== undefined) return undefined;
    if (!this.options.projectScope) return "no-project";
    return this.projectCheckpointsOff;
  }

  /** The folder this chat's checkpoints capture: its design folder in a design chat, else its working folder. */
  checkpointFolder(): string {
    return this.design.role()?.folder ?? this.cwd;
  }

  notices(): NoticeSettings {
    return readNoticeSettings(this.options.platform.settings, this.options.settingsFolder);
  }

  seedCheckpoints(userMessageIds: Iterable<string>): void {
    for (const id of userMessageIds) this.checkpointUserIds.add(id);
    this.broadcastCheckpointInfo();
  }

  /** Mark a turn's user entry id as rewindable and push the updated set to the webview (US-013b). */
  private addCheckpoint(userEntryId: string): void {
    this.checkpointUserIds.add(userEntryId);
    this.broadcastCheckpointInfo();
  }

  /** Push the authoritative rewindable user-entry-id set, suppressing no-op re-emits. */
  private broadcastCheckpointInfo(): void {
    const size = this.checkpointUserIds.size;
    if (size === this.lastCheckpointBroadcast) return;
    this.lastCheckpointBroadcast = size;
    this.emit({ type: "checkpointInfo", userMessageIds: [...this.checkpointUserIds] });
  }
  getAccumulatedCost(): number {
    return this.adapter.accumulatedCost;
  }

  /**
   * Rewind to an earlier turn (US-013c). `userMessageId` is the pi user entry id; it resolves to the
   * matching `damocles-checkpoint` entry, then:
   *  - `code-only`: full snapshot restore of the workspace to that turn's `beforeCommit`
   *    (`AutoCheckpointProducer.restore`), unconditionally; protected files are never touched and a
   *    failed restore rolls back. Conversation kept.
   *  - `fork-conversation`: branch the pi tree at the user message's parent → a new truncated session
   *    that owns refs to (or a clone of) the checkpoints it inherits, opened in a new panel with the
   *    prompt prefilled. No file restore.
   *  - `fork-and-rewind-code`: both — restore the files AND spawn the forked panel.
   * In a design chat (PD-36) `fork-conversation` makes a new design for the fork, and `fork-and-rewind-code` is a takeover:
   * the files go back in place and the new chat takes the design's link, leaving this one superseded. In a main chat
   * `fork-and-rewind-code` carries its own design to the new chat, whose link becomes the live one (D70).
   * All failures fail soft to `rewindError` (FR-6).
   */
  async rewindFiles(userMessageId: string, option: RewindOption = "code-only", promptContent?: string): Promise<void> {
    const session = await this.sessionForRewind();
    if (!session) return;
    let endTakeover: (() => void) | undefined;
    try {
      const sm = session.sessionManager;
      const checkpoints = rewindableCheckpoints(sm.getBranch(sm.getLeafId() ?? undefined));
      const entry = [...checkpoints].reverse().find((c) => c.userEntryId === userMessageId) ?? null;
      const needsFileRewind = option === "code-only" || option === "fork-and-rewind-code";
      const needsFork = option === "fork-conversation" || option === "fork-and-rewind-code";
      const role = this.design.role();
      // A design fork carries its role entry in its branched file, which pi writes only for a branch holding a conversation.
      if (role && needsFork && !forkWritesFile(sm, sm.getEntry(userMessageId)?.parentId ?? null)) {
        this.emit({ type: "rewindError", message: l("A design chat cannot go back to before its first reply. Choose Files only.") });
        return;
      }
      // D61: a turn before the latest hand-off made its files in the other folder; only its conversation comes back.
      if (needsFileRewind && precedesHandOff(sm.getEntries(), userMessageId)) {
        this.emit({ type: "rewindError", message: l("Files from before the hand-off are in the other folder. Rewind restores the conversation only.") });
        return;
      }
      // Read before the files go back, so a link.json that does not parse fails the rewind before it changes anything.
      const carried = !role && option === "fork-and-rewind-code" ? await this.rewindCarriedLink(session, sm.getEntry(userMessageId)?.parentId ?? null) : undefined;

      let preRewind: PreRewindRecord | null = null;
      if (needsFileRewind) {
        const off = this.checkpointsOff;
        if (off !== undefined) {
          this.emit({ type: "rewindError", message: checkpointsOffRewindMessage(off) });
          return;
        }
        if (!entry) {
          const notRewindable = getNotRewindableEntries(sm.getEntries()).find((r) => r.userEntryId === userMessageId);
          this.emit({
            type: "rewindError",
            message: notRewindable ? notRewindableMessage(notRewindable) : l("No checkpoint exists for this message"),
          });
          return;
        }
        if (role && option === "fork-and-rewind-code") {
          endTakeover = this.design.beginTakeover();
          // The turn stops before the files go back, so none of its tools writes the folder the new chat takes over.
          if (this.processingFlag || this.runOf(session)?.streaming) await this.interrupt();
        }
        // Restore the workspace to the turn's pre-message state from the repo the entry names: recreate
        // files deleted since and drop files created after, unconditionally, while files over the size
        // cap, ignored, or skipped by that checkpoint are left exactly as they are.
        const service = this.checkpointService;
        const result: ServiceRestoreResult = service
          ? await this.design.restoring(() => service.restore(entry, sm, AbortSignal.timeout(RESTORE_WAIT_MS)))
          : { ok: false, reason: "service-unavailable", preRewind: null };
        if (!result.ok) {
          this.emit({ type: "rewindError", message: restoreErrorMessage(result) });
          return;
        }
        preRewind = result.preRewind;
        if (result.linksLeft) this.emit({ type: "notification", message: linksLeftMessage(result.linksLeft), notificationType: "warning" });
        if (result.notDeleted) this.emit({ type: "notification", message: notDeletedMessage(result.notDeleted), notificationType: "warning" });
        // decisions.md is core's, from the branch, which a files-only rewind keeps.
        if (role && option === "code-only") this.design.refresh({ filesRestored: true });
        if (role) this.design.previewFilesRestored();
      }

      if (needsFork) {
        // The anchor may be any tree entry — a user message (message rewind) or a compaction entry
        // (rewind-to-before-compaction). Guard only a genuinely missing anchor (FR-7): a stale/unknown
        // id can't be resolved to a tree node. A null `parentId` is NOT an error — it means the anchor
        // is the root (forking the very first message), which spawnPiFork handles by forwarding
        // `forkAtUuid: null` (fresh panel, no branched file). A compaction entry always has a parent, so
        // it never hits the root case anyway.
        if (!sm.getEntry(userMessageId)) {
          this.emit({ type: "rewindError", message: l("This rewind point can't be resolved. The chat may have changed.") });
          return;
        }
        // A main chat's rewind carries its design to the new chat (D70); its plain fork makes its own (PD-37).
        const design: DesignForkPlan | undefined = !role
          ? carried ? { kind: "parent", link: carried } : undefined
          : option === "fork-and-rewind-code"
            ? { kind: "takeover", role, preRewind }
            : { kind: "fork", role, source: designForkSource(role, entry) };
        await this.spawnPiFork(session, userMessageId, promptContent, design);
        return;
      }

      this.emit({
        type: "rewindComplete",
        rewindToMessageId: userMessageId,
        option,
        ...(promptContent ? { promptContent } : {}),
      });
    } catch (err) {
      this.emit({ type: "rewindError", message: errorTextOf(err) });
    } finally {
      endTakeover?.();
    }
  }

  /**
   * Undo a rewind: put back the files its pre-rewind snapshot `preRewindId` kept, through the same
   * protections as a rewind. Files only; the conversation tree is untouched. The undo keeps its own
   * pre-rewind snapshot, so it can be undone in turn.
   */
  async undoRewind(preRewindId: string): Promise<void> {
    const session = await this.sessionForRewind();
    if (!session) return;
    try {
      const off = this.checkpointsOff;
      if (off !== undefined) {
        this.emit({ type: "rewindError", message: checkpointsOffRewindMessage(off) });
        return;
      }
      const sm = session.sessionManager;
      const record = getPreRewindEntries(sm.getEntries()).find((r) => r.id === preRewindId);
      if (!record) {
        this.emit({ type: "rewindError", message: l("This restore point no longer exists.") });
        return;
      }
      const service = this.checkpointService;
      const result: ServiceRestoreResult = service
        ? await this.design.restoring(() => service.restorePreRewind(record, sm, AbortSignal.timeout(RESTORE_WAIT_MS)))
        : { ok: false, reason: "service-unavailable", preRewind: null };
      this.emit(result.ok ? { type: "rewindUndone" } : { type: "rewindError", message: restoreErrorMessage(result) });
      if (result.ok && result.linksLeft) this.emit({ type: "notification", message: linksLeftMessage(result.linksLeft), notificationType: "warning" });
      if (result.ok && result.notDeleted) this.emit({ type: "notification", message: notDeletedMessage(result.notDeleted), notificationType: "warning" });
      // decisions.md is core's, from the branch, which an undo keeps.
      if (result.ok && this.design.role()) {
        this.design.refresh({ filesRestored: true });
        this.design.previewFilesRestored();
      }
    } catch (err) {
      this.emit({ type: "rewindError", message: errorTextOf(err) });
    }
  }

  /**
   * The live session a rewind, fork or undo acts on, started if the panel was only resumed; null after telling the user why
   * not, a read-only chat's included.
   */
  private async sessionForRewind(): Promise<AgentSession | null> {
    // A resumed panel may not have run start() yet, so the live session (and its tree of checkpoint
    // entries) may not exist; start it (which opens the resumed file) before rewinding.
    try {
      await this.ensureStarted();
    } catch (err) {
      this.emit({ type: "rewindError", message: l("Failed to start the chat: {0}", errorTextOf(err)) });
      return null;
    }
    if (this.design.role()) await this.design.readLink();
    const session = this.runtime?.session ?? null;
    if (!session) {
      this.emit({ type: "rewindError", message: l("No active chat to rewind.") });
      return null;
    }
    const readOnly = this.readOnlyRefusal();
    if (readOnly) {
      this.emit({ type: "rewindError", message: readOnly });
      return null;
    }
    return session;
  }

  /**
   * Rules 17 and 18: why a read-only chat refuses a send, compaction, rewind, fork or undo; undefined for a writable one. Read
   * only once the session started, since the latest worktree entry decides and comes from the session's file.
   */
  private readOnlyRefusal(): LocalizedText | undefined {
    switch (this.worktree.readOnlyReason()) {
      case "deleted":
        return l("This chat's worktree was deleted");
      case "hostWithoutWorktrees":
        return l("This chat works in a worktree, which only the Damocles app can open.");
      case undefined:
        break;
    }
    // PD-36: link.json, which each caller reads first, names the one design chat that may still change the design.
    switch (this.design.standing().kind) {
      case "superseded":
      case "handing-over":
        return l("This design continues in another chat.");
      case "unreadable":
        return l("This design chat's record cannot be read, so it takes no messages.");
      case "current":
        return undefined;
    }
  }

  /** Copy the subagent and team data the fork's branch invoked into the fork's subtree. Never throws. */
  private async copyAgentDataToFork(pi: PiCodingAgentModule, sourceSm: AgentSession["sessionManager"], forkLeafId: string, targetSessionId: string, targetDir: string): Promise<void> {
    let failures: Error[];
    try {
      // The fork point is the fork leaf's timestamp: the fork's conversation ends there, so its agents do too.
      const forkPointMs = Date.parse(sourceSm.getEntry(forkLeafId)?.timestamp ?? "");
      if (!Number.isFinite(forkPointMs)) throw new Error(`the fork entry ${forkLeafId} has no timestamp`);
      failures = await copyForkAgentData({
        SessionManager: pi.SessionManager,
        sourceDir: piSessionDirOf(this.cwd, sourceSm.getSessionId()),
        targetDir,
        sourceSessionId: sourceSm.getSessionId(),
        targetSessionId,
        branch: sourceSm.getBranch(forkLeafId),
        forkPointMs,
      });
    } catch (err) {
      failures = [err instanceof Error ? err : new Error(String(err))];
    }
    if (failures.length === 0) return;
    for (const failure of failures) log("[PiSession] copying agent data to the fork failed: %O", failure);
    this.emit({
      type: "notification",
      message: l("Some subagent or team history could not be copied into the fork; those cards may be incomplete and cannot be resumed there."),
      notificationType: "warning",
    });
  }

  /**
   * Copy the chat's own artifacts the fork's branch knows into the fork's folder and record the copies in its branched file, so the
   * fork's entries name its copies. Never throws; a copy that failed is told.
   */
  private async copyArtifactsToFork(pi: PiCodingAgentModule, sourceSm: AgentSession["sessionManager"], forkLeafId: string, branchedPath: string, forkSessionId: string): Promise<void> {
    let complete: boolean;
    try {
      const copies = await this.artifacts.copyToFork(sourceSm.getBranch(forkLeafId), forkSessionId);
      complete = copies.failed.length === 0;
      if (copies.copied.length > 0) {
        const data: ArtifactsForkedData = { fromChatId: copies.fromChatId, names: copies.copied };
        const childSm = await pi.SessionManager.openAsync(branchedPath, path.dirname(branchedPath), this.cwd);
        childSm.appendCustomEntry(ARTIFACTS_FORKED_ENTRY, data);
      }
    } catch (err) {
      log("[PiSession] copying artifacts into the fork %s failed: %O", forkSessionId, err);
      complete = false;
    }
    if (complete) return;
    this.emit({ type: "notification", message: l("Some artifacts could not be copied into the fork, so it does not have them."), notificationType: "warning" });
  }

  /**
   * Give the fork every checkpoint record of a turn it inherits, and its own refs to their folder-repo
   * commits. A record is appended after its turn settles, so it can sit past the fork point (after a
   * later prompt) in the source file; any such record is appended to the branched file. The pending copy
   * is recorded without the folder lock before this resolves, and the refs are copied after: the lock can
   * be held for minutes by another conversation's first baseline, and the copy checks every object under
   * that lock when it runs.
   */
  private async carryCheckpointsToFork(
    pi: PiCodingAgentModule,
    sourceSm: AgentSession["sessionManager"],
    forkLeafId: string,
    branchedPath: string,
    childSessionId: string,
  ): Promise<void> {
    const inherited = sourceSm.getBranch(forkLeafId);
    const anchorIds = new Set(inherited.map((e) => e.id));
    const recordKey = (r: CheckpointRecord): string => JSON.stringify(r);
    const present = new Set(getCheckpointRecords(inherited).map(recordKey));
    const missing = getCheckpointRecords(sourceSm.getEntries()).filter((r) => anchorIds.has(r.userEntryId) && !present.has(recordKey(r)));
    if (missing.length > 0) {
      const childSm = await pi.SessionManager.openAsync(branchedPath, path.dirname(branchedPath), this.cwd);
      for (const record of missing) childSm.appendCustomEntry(DAMOCLES_CHECKPOINT_ENTRY, record);
    }
    const folderEntries = [...getCheckpointRecords(inherited), ...missing].filter((r): r is CheckpointEntryV3 => r.kind === "checkpoint" && r.v === 3);
    if (folderEntries.length > 0) {
      await markForkCopyPending(childSessionId, branchedPath, new Set(folderEntries.map((e) => e.folderId)))
        .catch((err: unknown) => log("[PiSession] recording the fork's pending checkpoint copy failed: %O", err));
      copyCheckpointRefs(this.cwd, childSessionId, branchedPath, folderEntries)
        .catch((err: unknown) => log("[PiSession] copying checkpoint refs into the fork failed: %O", err));
    }
  }

  /** Branch the pi conversation at the user message's parent and open it in a new forked panel. */
  private async spawnPiFork(session: AgentSession, userEntryId: string, promptContent?: string, design?: DesignForkPlan): Promise<void> {
    const onSpawnFork = this.options.onSpawnFork;
    if (!onSpawnFork) {
      this.emit({ type: "rewindError", message: l("Fork is unavailable") });
      return;
    }
    const liveSm = session.sessionManager;
    const parentId = liveSm.getEntry(userEntryId)?.parentId ?? null;
    // Capture the source identity BEFORE branching: createBranchedSessionAsync reassigns sessionId/sessionFile
    // on whatever manager it runs on, so it must run on a throwaway manager opened on the source file —
    // never the live one (which would corrupt the source session and misdirect the checkpoint clone).
    const sourceFile = liveSm.getSessionFile();
    const sourceSessionId = this.currentSessionId ?? "";

    let piBranchedSessionId: string | undefined;
    if (parentId && sourceFile) {
      const pi = getPiCodingAgent();
      // A branch whose root→parent path holds no user or assistant message has nothing to replay, and
      // pi writes a branched file only once it holds one (`SessionManager._hasConversation`), so
      // resuming it would fail "file not found". This is the case when forking the very first user
      // message, whose only ancestors are the header + model/thinking-level metadata. Treat it as a
      // fresh-panel fork: leave `piBranchedSessionId` unset so `start()` creates a fresh session and
      // `showForked` skips history replay (the rewound prompt, if any, still prefills).
      // `getBranch(parentId)` returns the exact root→parent path pi would branch on.
      if (pi && forkWritesFile(liveSm, parentId)) {
        // Branch on a fresh manager reading the source file so the live session is left intact (mirrors
        // pi's own AgentSessionRuntime.fork). Truncate at the parent so the prefilled prompt re-sends
        // the rewound message.
        // The fork is a new session, created in this chat's folder; its agent data is copied beside it.
        const branchSm = await pi.SessionManager.openAsync(sourceFile, ensurePiSessionDir(this.cwd), this.cwd);
        const branchedPath = await branchSm.createBranchedSessionAsync(parentId);
        if (branchedPath) {
          piBranchedSessionId = piSessionIdFromFile(branchedPath);
          if (design && !(await this.prepareDesignFork(pi, design, liveSm, branchedPath, piBranchedSessionId))) return;
          // A design fork's checkpoints are of its own new folder; the original design's records would name the original's repo.
          if (this.fileCheckpoints && design?.kind !== "fork") {
            try {
              const srcGit = getGitDir(getRepoDir(sourceFile));
              if (existsSync(srcGit)) await RepoManager.cloneFrom(srcGit, getGitDir(getRepoDir(branchedPath)));
            } catch (err) {
              log("[PiSession] checkpoint repo clone-on-fork failed: %O", err);
            }
            try {
              await this.carryCheckpointsToFork(pi, liveSm, parentId, branchedPath, piBranchedSessionId);
            } catch (err) {
              log("[PiSession] carrying checkpoints into the fork failed: %O", err);
            }
          }
          await this.copyAgentDataToFork(pi, liveSm, parentId, piBranchedSessionId, path.dirname(branchedPath));
          await this.copyArtifactsToFork(pi, liveSm, parentId, branchedPath, piBranchedSessionId);
          try {
            await this.options.memoryService?.copySessionInjections(
              liveSm.getSessionId(),
              piBranchedSessionId,
              nextPromptIndex(liveSm.getBranch(parentId)),
            );
          } catch (err) {
            log("[PiSession] copying injection records to the fork failed: %O", err);
            this.emit({
              type: "notification",
              message: l("The injected context of the prompts the fork inherited could not be copied, so \"{0}\" may show nothing for those prompts in the fork.", l(VIEW_CONTEXT_BUTTON)),
              notificationType: "warning",
            });
          }
        }
      }
    }
    if (design && design.kind !== "parent" && !piBranchedSessionId) {
      this.emit({ type: "rewindError", message: l("A design chat cannot go back to before its first reply. Choose Files only.") });
      return;
    }
    this.emitForkHook(parentId, sourceSessionId, sourceFile, piBranchedSessionId);
    if (design?.kind === "takeover" || design?.kind === "parent") this.design.publish();
    await onSpawnFork({
      sourceSdkSessionId: sourceSessionId,
      forkAtUuid: parentId,
      userMessageId: userEntryId,
      ...(promptContent ? { promptContent } : {}),
      sourcePanelId: this.options.panelId ?? "",
      ...(piBranchedSessionId ? { piBranchedSessionId } : {}),
    });
  }

  /**
   * The design a main chat's conversation rewind to after `forkPoint` carries to the new chat (D70): the chat's own link, only
   * while `link.json` names this chat as the design's main chat and the branch up to `forkPoint` already links that design
   * (a chat the design was carried to links it first through the chat it came from). Undefined for a plain rewind.
   */
  private async rewindCarriedLink(session: AgentSession, forkPoint: string | null): Promise<DesignLink | undefined> {
    if (forkPoint === null) return undefined;
    const sm = session.sessionManager;
    const own = ownDesignLink(sm.getBranch(sm.getLeafId() ?? undefined), session.sessionId);
    if (!own || !designLinkedOn(sm.getBranch(forkPoint), own.designId)) return undefined;
    return (await readDesignLink(designStateDirOf(own.designId)))?.parentSessionId === session.sessionId ? own : undefined;
  }

  /**
   * Gives a fork its design (PD-36, D70) before its panel opens; false, after telling the user and removing the branched file
   * nobody opened yet, when that fails. A design chat's fork gets a new design from the fork point's files. A design chat's
   * takeover keeps the design, carries the pre-rewind record of the restore it follows, so Undo rewind works there, and takes the
   * link last: from then on this chat is superseded, and a takeover that fails before it leaves this chat current with its Undo
   * rewind. A main chat's rewind gives the new chat its own link entry and makes it the design's main chat last, in the same order.
   */
  private async prepareDesignFork(pi: PiCodingAgentModule, design: DesignForkPlan, sourceSm: AgentSession["sessionManager"], branchedPath: string, forkSessionId: string): Promise<boolean> {
    const childSm = await pi.SessionManager.openAsync(branchedPath, path.dirname(branchedPath), this.cwd);
    try {
      if (design.kind === "fork") {
        // The role entry goes first: a failure after it is the removed branched file's, and forkDesign cleans up its own.
        childSm.appendCustomEntry(DAMOCLES_DESIGN_ENTRY, designRoleEntryData(forkDesignRole(design.role, forkSessionId)));
        await forkDesign(design.role, forkSessionId, design.source);
        if (design.source.kind === "copy") {
          this.emit({ type: "notification", notificationType: "warning", message: l("This point has no checkpoint of the design files, so the fork starts from a copy of the files as they are now.") });
        }
        return true;
      }
      if (design.kind === "parent") {
        // The new chat's own link first; link.json names it the design's main chat last, which leaves this chat's link inert.
        childSm.appendCustomEntry(DAMOCLES_DESIGN_LINK_ENTRY, designLinkEntryData({ ...design.link, parentSessionId: forkSessionId }));
        const stateDir = designStateDirOf(design.link.designId);
        try {
          await takeOverDesignParent(stateDir, sourceSm.getSessionId(), forkSessionId);
        } catch (err) {
          // A lock lost after the write: once link.json names the new chat, that chat's file must stay, or no chat gets the design.
          let parent: string | null | undefined;
          try {
            parent = (await readDesignLink(stateDir))?.parentSessionId;
          } catch (readErr) {
            log("[PiSession] cannot tell which chat is the main chat of design %s after a failed takeover, so the new chat is kept: %O", design.link.designId, readErr);
            parent = forkSessionId;
          }
          if (parent !== forkSessionId) throw err;
          log("[PiSession] design %s moved to the new main chat, then its takeover failed: %O", design.link.designId, err);
        }
        return true;
      }
      // The branch may predate the role entry this chat continues as, so the takeover names it again.
      childSm.appendCustomEntry(DAMOCLES_DESIGN_ENTRY, designRoleEntryData(design.role));
      if (design.preRewind) {
        childSm.appendCustomEntry(DAMOCLES_CHECKPOINT_ENTRY, design.preRewind);
        await copyPreRewindRefs(design.role.folder, forkSessionId, branchedPath, design.preRewind);
      }
      const stateDir = designStateDirOf(design.role.designId);
      try {
        await takeOverDesignLink(stateDir, sourceSm.getSessionId(), forkSessionId, deliveredBriefs(sourceSm.getBranch()));
        this.design.noteLinkHolder(design.role.designId, forkSessionId);
      } catch (err) {
        // link.json is written before the briefs move: once it names the new chat, that chat's file must stay, or no chat can undo.
        let holder: string | null | undefined;
        try {
          holder = (await readDesignLink(stateDir))?.designSessionId;
        } catch (readErr) {
          log("[PiSession] cannot tell which chat holds design %s after a failed takeover, so the new chat is kept: %O", design.role.designId, readErr);
          holder = forkSessionId;
        }
        if (holder !== forkSessionId) throw err;
        log("[PiSession] the takeover of design %s named the new chat, then failed: %O", design.role.designId, err);
        this.design.noteLinkHolder(design.role.designId, forkSessionId);
        this.emit({ type: "notification", notificationType: "warning", message: l("The design moved to the new chat, but requests from the main chat it had not received yet may not have moved with it: {0}", errorTextOf(err)) });
      }
      // This chat's list row reads superseded from link.json, which no write of its own session file announces.
      this.options.onSessionPersisted?.(sourceSm.getSessionId());
      return true;
    } catch (err) {
      log("[PiSession] preparing the design fork failed: %O", err);
      await fs.promises.rm(branchedPath, { force: true }).catch((rmErr: unknown) => log("[PiSession] removing the unopened fork %s failed: %O", branchedPath, rmErr));
      this.emit({
        type: "rewindError",
        message: design.kind === "fork"
          ? l("The design could not be copied for the fork: {0}", errorTextOf(err))
          : l("The files were restored, but the design could not move to a new chat: {0}. Undo the rewind to put the files back.", errorTextOf(err)),
      });
      return false;
    }
  }

  /**
   * Fire the Damocles-synthetic `session_before_fork` hook at the fork point. pi only emits this from its
   * in-place `ctx.fork()` command (a session switch), which Damocles never uses — it branches the session
   * file + opens a fresh panel — so Damocles supplies the event itself, like `permission_required` and
   * `subagent_end`. Observe-only, lazy (no cost unless a hook is configured), fail-soft.
   */
  private emitForkHook(entryId: string | null, parentSessionId: string, sourceFile: string | undefined, newSessionId: string | undefined): void {
    if (this.folder === null) return;
    const deps = this.folder.getHooksDispatchDeps();
    if (!deps.config.hasEntries("session_before_fork")) return;
    const payload = buildForkPayload(
      { session_id: parentSessionId, transcript_path: sourceFile ?? "", cwd: this.cwd },
      { parentSessionId, ...(entryId ? { entryId } : {}), ...(newSessionId ? { newSessionId } : {}) },
    );
    void dispatchObserveOnly(deps, "session_before_fork", this.cwd, payload).catch((err) =>
      log("[PiSession] session_before_fork hook failed: %O", err),
    );
  }

  // ---- context usage ------------------------------------------------------

  /**
   * Build the full `/context` breakdown for the pi path (US-CMD) so `ContextUsageOverlay.vue` renders
   * unchanged. Headline totals come from pi's `getContextUsage()` (fallback: the last assistant usage
   * snapshot); the per-message / per-tool breakdown, the system-prompt section, and the discovered
   * skills/commands/agents/MCP sections are estimated with pi's chars/4 heuristic. Sub-sections whose
   * data neither pi nor Damocles holds (memory injection, per-tool prompt snippets) are omitted rather
   * than fabricated. Mirrors the `{ reason: 'busy' }` / `{ reason: 'noQuery' }` early-returns.
   */
  async requestContextUsage(): Promise<void> {
    if (this.processingFlag) {
      this.emit({ type: "contextUsage", data: null, reason: "busy" });
      return;
    }
    try {
      await this.ensureStarted();
    } catch {
      this.emit({ type: "contextUsage", data: null, reason: "noQuery" });
      return;
    }
    const session = this.runtime?.session;
    if (!session) {
      this.emit({ type: "contextUsage", data: null, reason: "noQuery" });
      return;
    }
    try {
      const systemPrompt = await this.buildEffectiveSystemPrompt();
      this.emit({
        type: "contextUsage",
        data: buildContextUsage(session, systemPrompt, {
          maxTokens: this.contextWindowForCurrentModel(),
          modelValue: this.modelValue,
          autoCompact: this.autoCompactConfig(),
          resourceLoader: this.resourceLoader(),
          mcpEnabled: this.isMcpEnabled(),
          mcpClientManager: this.mcpClientManager(),
          agentRegistry: this.agentRegistry,
          eligibleToolNames: this.fullActiveToolNames(),
        }),
      });
    } catch (err) {
      log("[PiSession] requestContextUsage failed: %O", err);
      this.emit({ type: "contextUsage", data: null, reason: "noQuery" });
    }
  }

  /** The live effective system prompt, for the clickable `/context` system-prompt preview (US-021). */
  async getSystemPromptText(): Promise<string | undefined> {
    const sections = await this.buildEffectiveSystemPrompt();
    return sections ? renderSections(sections) || undefined : undefined;
  }

  /**
   * Reconstruct the effective Damocles system prompt from live state via the SAME assembly function the
   * `before_agent_start` turn path uses (US-021). pi holds the swapped prompt only in its per-turn
   * `_runSystemPromptOptions`, cleared when the run settles, so reading `session.systemPrompt` outside
   * a turn returns pi's boilerplate, so the `/context` preview/estimate must rebuild it instead of
   * reading that field.
   *
   * Lazily starts the session read-only first (mirrors `requestContextUsage`/`getSupportedCommands`) so
   * View Details on a never-started panel shows the real prompt; sends nothing to the model. Returns
   * undefined when the start failed (no live session), and also when a live-state read throws
   * (`getActiveToolNames`/`getPlanFilePath` reach into pi's session tree). Both callers rely on that
   * undefined arm: `getSystemPromptText`, which backs `openSystemPrompt` and has no local try/catch,
   * and the `/context` estimate. It NEVER falls back to `session.systemPrompt`: that would reintroduce
   * the pi-boilerplate bug this fixes. The loader reads and `findSessionPlanFiles` degrade to `[]`
   * internally; the outer guard covers the remaining throws.
   */
  private async buildEffectiveSystemPrompt(): Promise<DamoclesPromptSections | undefined> {
    await this.ensureStarted().catch(() => undefined);
    const session = this.runtime?.session;
    if (!session) return undefined;

    try {
      const planMode = this.options.permissionHandler.turnPermissionMode() === "plan";
      const loader = this.resourceLoader();
      let contextFiles: BuildSystemPromptOptions["contextFiles"] = [];
      let skills: BuildSystemPromptOptions["skills"] = [];
      if (loader) {
        try {
          contextFiles = loader.getAgentsFiles().agentsFiles;
        } catch {
          contextFiles = [];
        }
        try {
          skills = loader.getSkills().skills;
        } catch {
          skills = [];
        }
      }
      // pi gates its own `<skills>` section on `read` OR `bash` and names the resolved tool in the
      // section's prose, so this preview must resolve it the same way the turn path does.
      const skillFileReadTool = resolveSkillFileReadTool(session.getActiveToolNames());
      const env = this.systemPromptEnv();

      return assembleDamoclesSystemPrompt({
        env,
        memoryEnabled: !!this.options.memoryService?.isEnabled,
        planMode,
        teamEnabled: this.teamToolEligible(),
        webSearchEnabled: isWebSearchEnabled(),
        planFilePath: this.getPlanFilePath(),
        existingPlanFile: planMode ? undefined : (await findSessionPlanFiles(this.memorySessionId))[0],
        contextFiles,
        skills,
        skillFileReadTool,
        earlierModels: earlierModelRuns(session.sessionManager.getBranch(), env.model),
        ...this.design.promptInputs(),
        ...await this.artifacts.promptInputs(session.sessionManager.getBranch()).then((artifacts) => (artifacts ? { artifacts } : {})),
      });
    } catch (err) {
      log("[PiSession] buildEffectiveSystemPrompt failed: %O", err);
      return undefined;
    }
  }

  /** Markdown for an MCP tool's info (name/server/description/schema), for the `/context` preview. */
  getMcpToolInfoMarkdown(piName: string): string | undefined {
    const d = this.mcpClientManager()?.getToolDescriptor(piName);
    if (!d) return undefined;
    const lines = [`# ${d.piName}`, "", `**Server:** ${d.serverName}`];
    if (d.readOnly !== undefined) lines.push(`**Read-only:** ${d.readOnly ? "yes" : "no"}`);
    if (d.description) lines.push("", d.description);
    if (d.inputSchema !== undefined) {
      lines.push("", "## Input schema", "", "```json", JSON.stringify(d.inputSchema, null, 2), "```");
    }
    return `${lines.join("\n")}\n`;
  }

  /** The resource loader, or null before the runtime initializes. */
  private resourceLoader(): import("@earendil-works/pi-coding-agent").ResourceLoader | null {
    return this.folder?.services.resourceLoader ?? null;
  }

  // ---- btw / team (deferred) ----------------------------------------------

  /**
   * Answer a `/btw` side question as an ephemeral, single-turn, tool-less aside on the panel's active
   * model (US-025). It shares the full current conversation branch (char-capped, oldest dropped first)
   * via the system prompt context, streams its answer, then disposes — nothing is persisted to the
   * session store or checkpoints. Runs as a nested `createSubagentSession` (own prompt + zero tools), not
   * a main session, so it never carries the Damocles toolset or writes to disk.
   */
  async sendBtw(btwId: string, question: string, target?: string): Promise<void> {
    // the aside runs on the asking device's credentials, and only that device's views hold it
    const asker = this.options.platform.remote?.clients.actor();
    const post = (message: ExtensionToWebviewMessage): void => this.emitPerClient(() => [message], asker);
    try {
      await this.ensureStarted();
    } catch (err) {
      post({ type: "btwError", btwId, message: failureNotice(err, (detail) => l("pi failed to start: {0}", detail)) });
      return;
    }
    const piRuntime = PiRuntime.get();
    const modelRuntime = piRuntime.modelLookup;
    const folder = this.folder;
    if (!modelRuntime || !folder || !this.runtime) {
      post({ type: "btwError", btwId, message: l("Start a conversation first") });
      return;
    }
    const openaiAuth = piRuntime.getOpenAIAuthStatus();
    const resolution = resolvePiModel(this.modelValue, modelRuntime, openaiAuth, this.preferOpenAIApiKey());
    const hostOnly = resolution.model ? this.hostSignInText(this.modelValue, resolution.model.provider) : undefined;
    if (hostOnly) {
      post({ type: "btwError", btwId, message: hostOnly });
      return;
    }
    if (!resolution.model || !resolution.authed) {
      // A send's refusal text, and the account whose sign-in would let the model run.
      const unavailable = this.unavailableModel(this.modelValue, resolution, openaiAuth);
      const authFailure = unavailable.signIn ? { authFailure: { account: unavailable.signIn, reason: "missing" as const } } : {};
      post({ type: "btwError", btwId, message: unavailable.text, ...authFailure });
      return;
    }

    const liveSession = this.runtime?.session;
    // The aside reads the conversation it was asked in, so it is not asked of another.
    if (liveSession && !this.sendsTo(liveSession, target)) {
      post({ type: "btwError", btwId, message: l("This chat no longer shows the conversation this question was asked in.") });
      return;
    }
    const contextBlock = liveSession ? buildBtwContextBlock(liveSession) : "";
    const prompt = contextBlock ? `<conversation_context>\n${contextBlock}\n</conversation_context>\n\n${question}` : question;

    const ac = new AbortController();
    let session: AgentSession;
    try {
      session = this.pinRunStarts(await folder.createSubagentSession({
        cwd: this.cwd,
        systemPrompt: BTW_SYSTEM_PROMPT,
        model: resolution.model,
        tools: [],
        customTools: [],
        excludeTools: [],
        extensionFactory: (pi) => { registerTurnEndImagePruning(pi); registerAgentStartImageReconcile(pi); },
        store: { kind: "memory" },
        budgetStopRequested: () => this._budgetStopRequested,
      }));
    } catch (err) {
      post({ type: "btwError", btwId, message: errorTextOf(err) });
      return;
    }
    this.btwSessions.set(btwId, { session, ac });

    let streamed = "";
    let failedCall: string | undefined;
    const model = resolution.model;
    const failure = (message: string): ExtensionToWebviewMessage => {
      const card = failureCard(model.provider, model.id, message);
      return card.type === "authFailure"
        ? { type: "btwError", btwId, message: verbatim(message), authFailure: { account: card.account, reason: card.reason } }
        : { type: "btwError", btwId, message: card.message };
    };
    const attribution = { cwd: this.cwd, ...(liveSession ? { sessionId: liveSession.sessionId } : {}) };
    const unsub = session.subscribe((event) => {
      // The aside runs on an in-memory session, so the ledger is the only record of what it billed.
      if (event.type === "message_end" && event.message.role === "assistant") {
        const credentialSource = credentialSourceOf(this.options.platform.remote, event.message.provider);
        appendSubCallUsage(event.message, "btw", credentialSource ? { ...attribution, credentialSource } : attribution);
        failedCall = event.message.stopReason === "error" ? failedCallError(event.message.errorMessage) : undefined;
      }
      if (event.type === "message_start" && event.message.role === "assistant") streamed = "";
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        streamed += event.assistantMessageEvent.delta;
        if (!ac.signal.aborted) post({ type: "btwStreaming", btwId, text: streamed });
      }
    });

    try {
      await this.pinned(() => session.prompt(prompt));
      if (!ac.signal.aborted) {
        const finalText = (streamed.trim() || session.getLastAssistantText() || "").trim();
        if (finalText) post({ type: "btwComplete", btwId, text: finalText });
        else if (failedCall !== undefined) post(failure(failedCall));
        else post({ type: "btwError", btwId, message: l("No response received") });
      }
    } catch (err) {
      if (!ac.signal.aborted) post(failure(err instanceof Error ? err.message : String(err)));
    } finally {
      unsub();
      this.btwSessions.delete(btwId);
      folder.forgetSubagentSession(session);
    }
  }

  cancelBtw(btwId: string): void {
    const entry = this.btwSessions.get(btwId);
    if (!entry) return;
    entry.ac.abort();
    void entry.session.abort().catch(() => {});
  }

  async getMemoryInjection(promptIndex: number): Promise<MemoryInjectionDisplay | undefined> {
    const memory = this.options.memoryService;
    if (!memory?.isEnabled || !this.registeredSessionId) return undefined;
    await memory.ensureInitialized();
    return memory.getPersistedMemoryInjection(this.registeredSessionId, promptIndex);
  }

  get teamService(): TeamService | undefined {
    return this.options.teamService;
  }

  // ---- team (Phase 9, US-024) ---------------------------------------------

  /** The model-resolution inputs for the team role resolver (read live each call). Reads the six flat
   *  `damocles.team.*Model`/`*Effort` settings fresh; each model value goes through
   *  `migrateLegacyModelValue` so a stored value for a removed model does not permanently block a team,
   *  and each effort is parsed + run through `migrateLegacyEffortValue` so a renamed level (e.g. DeepSeek
   *  `xhigh → max`) migrates instead of silently coercing to null. */
  private teamModelDeps(): TeamModelDeps {
    const piRuntime = PiRuntime.get();
    const registry = piRuntime.modelLookup;
    if (!registry) throw new Error("pi runtime not initialized");
    const settings = this.options.platform.settings;
    const activeModel = this.modelValue;
    const roleSetting = (role: TeamRole): TeamRoleSetting => {
      const model = migrateLegacyModelValue(settings.get<string>(`damocles.team.${role}Model`, '', this.options.settingsFolder));
      // Validate the stored effort (no unchecked cast) and apply the effective model's pi-metadata rename
      // (e.g. DeepSeek xhigh → max in 0.80.6) so a renamed level migrates instead of silently coercing to
      // null. The effort applies against the role's model if set, else the active panel model.
      const parsed = parseEffortLevel(settings.get<string>(`damocles.team.${role}Effort`, '', this.options.settingsFolder));
      const effort: EffortLevel | null =
        parsed === null ? null : migrateLegacyEffortValue(model !== '' ? model : activeModel, parsed);
      return { model, effort };
    };
    return {
      registry,
      openai: piRuntime.getOpenAIAuthStatus(),
      preferApiKey: this.preferOpenAIApiKey(),
      activeModel,
      claudeAuthMode: piRuntime.getClaudeAuthStatus().mode,
      modelInfo: (value) => piRuntime.modelInfoFor(value),
      flatFeeKeyProviders: piRuntime.flatFeeKeyProviders(),
      tokenBilledProviders: piRuntime.tokenBilledProviders(),
      roleSettings: {
        lead: roleSetting('lead'),
        implementor: roleSetting('implementor'),
        reviewer: roleSetting('reviewer'),
      },
    };
  }

  /** Resolve a team role's model + reasoning depth from the user's per-role settings (Slice 1). A slot
   *  whose model cannot run returns `{ error }`; an unset slot runs the active panel model, or returns
   *  `{ error }` when that cannot run. */
  resolveTeamRole(role: TeamRole): ResolvedTeamModel {
    return resolveRoleModel(role, this.teamModelDeps());
  }

  /**
   * Build the pi-native team engine (US-024d): how to create/dispose a nested team agent session, the
   * agent active-set tool names + customTools (built-ins + module tools + the `team_*` tools), the
   * gate-routing extension factory (inherit-parent-mode central gate), and the budget cost rollup.
   */
  buildTeamEngine(): TeamEngine {
    const pi = getPiCodingAgent();
    if (!pi) throw new Error("pi runtime not loaded");
    const folder = this.requireFolder();
    const nested = this.trackedNestedSessions(folder);
    return {
      ...nested,
      // A team agent's plan directive is frozen in its system prompt, while its gate reads the live mode.
      createSession: async (opts) => {
        const statement = teamPlanModeStatement(opts.role);
        const isPlanMode = (): boolean => this.isPlanMode();
        const session = await nested.createSession({
          ...opts,
          extensionFactory: async (pi) => {
            await opts.extensionFactory(pi);
            pi.on("before_agent_start", (event, ctx) => {
              const message = planModeNoticeAtPromptStart(ctx.sessionManager.buildSessionProjection().messages, event.systemPromptOptions, isPlanMode(), statement);
              return message ? { message } : undefined;
            });
          },
        });
        installPlanModeChangeNotice(session.agent, isPlanMode, statement);
        return session;
      },
      // ONE call per spawn for all three: the agent's names, its customTools (with the MCP definitions
      // appended, exactly as the `team_*` tools are) and the frozen snapshot everything else derives
      // from. `mcp.names` is NOT in `toolNames` — the caller concatenates them, so there is exactly one
      // source of MCP names per spawn.
      buildAgentToolset: (ctx) => {
        const mcp = this.buildNestedMcp(pi, {
          agent: { agentId: ctx.agentId, agentName: ctx.agentName, teamId: ctx.teamId },
        });
        const isWrite = (name: string): boolean => toolCategory(mapPiToolName(name)) === "write";
        const roleNames = nestedAgentToolNames(this.teamAgentToolNames(ctx), this.teamAgentLoadableToolNames(mcp));
        const toolNames = ctx.kind === "reviewer" ? roleNames.filter((name) => !isWrite(name)) : roleNames;
        return {
          toolNames,
          customTools: [...this.buildTeamAgentCustomTools(pi, ctx), ...mcp.tools],
          mcp,
          // From the resolved names, never from `kind`, so no path pairs a write tool with an open shell.
          readOnly: !toolNames.some(isWrite),
        };
      },
      buildExtensionFactory: (agent, mcp, readOnly) => createSubagentExtensionFactory({
        permissionHandler: this.options.permissionHandler,
        isPlanMode: () => this.options.permissionHandler.turnPermissionMode() === "plan",
        ...this.checkpointBaselineField(),
        shellCancel: this.shellCancel.forContext(this.noteDeliveryForTeamAgent(agent)),
        worktreeIsolation: () => this.worktreeIsolation(),
        designScope: () => this.design.scope(),
        artifactScope: () => this.artifacts.scope(),
        machine: this.chatMachine(),
        browserFiles: this.browserServedFiles(),
        ...(this.forgeTools ? { forgeTools: this.forgeTools } : {}),
        readOnlyShell: readOnly,
        parentToolUseId: agent.agentId,
        showGateDetails: agent.showGateDetails,
        stopSignal: agent.stopSignal,
        // `buildExtensionFactory` is invoked PER AGENT SPAWN, not once at buildTeamEngine() time, so
        // `teamAgentBaseToolNames()` must be called HERE to read live panel state at spawn. Hoisting it
        // to a buildTeamEngine local would freeze the deferrable set at team-construction time and
        // silently miss a subsystem the user toggled on mid-run.
        //
        // The base set, not the role-filtered one: `team_*` names are in no deferrable group, so they
        // are intersected away regardless of role and the factory needs no role to be correct.
        //
        // The MCP half comes from the `mcp` snapshot the SAME spawn already took, never from a second
        // read: the ToolSearch inventory a nested agent is shown must be exactly what its session can
        // load, and two reads is how those drift.
        //
        // `mcp.names` must be in the first argument and `mcp.deferrable` in the second.
        // `deferredToolNames(eligible, mcpNames)` builds `BUILTIN ∪ mcpNames` and then INTERSECTS it
        // with `eligible` — that intersection is the point (a tool the user disabled is absent from
        // `eligible` and so can never be resurrected by ToolSearch), but it also means a name missing
        // from `eligible` is dropped. Since `teamAgentBaseToolNames()` deliberately excludes every
        // `mcp__*`, passing it alone yields the built-in groups and ZERO MCP: the agent would hold
        // `mcp__*` in `tools:` with real definitions in `customTools`, held INACTIVE by the runtime
        // baseline, yet never advertised by its own ToolSearch and unreachable through it
        // (`resolveToolSearchEntries` → "Unknown entries"). This mirrors the
        // `tools: [...toolNames, ...mcp.names]` the caller builds from the same snapshot. Always-loaded
        // tools are in `mcp.names` but not `mcp.deferrable`, so they are active and never on the menu.
        deferrableToolNames: this.teamAgentLoadableToolNames(mcp),
        deferredInert: this.deferredInert(),
        deferredExcluded: deferredToolExclusions(this.toolStatusDeps()),
        mcpDescriptions: mcp.descriptions,
        directMcpGroups: mcp.directGroups,
        isMcpReadOnly: mcp.isReadOnly,
        mcpToolIdentity: mcp.identity,
        hooks: folder.getHooksDispatchDeps(),
      }),
      onAgentCost: (delta) => this.adapter.addExternalCost(delta),
      disposeBrowserScope: (scopeId, closeTabs) => this.disposeAgentBrowserScope(scopeId, closeTabs),
      cancelAgentDialogs: (agentId) => this.uiContext.cancelAgentDialogs(agentId),
    };
  }

  /** What a team agent's ToolSearch may load, read at spawn: its toolset drops every other deferred built-in tool. */
  private teamAgentLoadableToolNames(mcp: NestedMcpToolset): string[] {
    return nestedLoadableToolNames(loadableToolNames(deferredToolNames([...this.teamAgentBaseToolNames(), ...mcp.names], mcp.deferrable), userScopeReach(), this.design.role() !== undefined));
  }

  /**
   * A team agent's tool names WITHOUT its `team_*` set: the panel's full active set MINUS the subagent
   * tools, the main team tools (a team agent never spawns subagents or nested teams, the recursion
   * block), the plan-mode tools (plan mode is a top-level panel concern, a team agent never enters or
   * exits it), `GenerateImage` (main session only), and every `mcp__*` name.
   *
   * MCP is excluded HERE and re-added by the caller from the spawn's frozen `NestedMcpToolset`, so the
   * `mcp__*` names in `tools:` and the definitions in `customTools` come from ONE read. Leaving them in
   * would mean two independent sources of MCP names in one spawn — which is how team agents used to
   * pass names the nested registry had no definition for, and pi drops those SILENTLY.
   */
  private teamAgentBaseToolNames(): string[] {
    const exclude = new Set<string>([
      ...SUBAGENT_PI_TOOL_NAMES,
      ...TEAM_MAIN_PI_TOOL_NAMES,
      ...PLAN_MODE_TOOLS,
      ...IMAGE_PI_TOOL_NAMES,
      ...DESIGN_PI_TOOL_NAMES,
      ...THEME_PI_TOOL_NAMES,
      ...ARTIFACT_TOOLS,
    ]);
    return this.fullActiveToolNames().filter((name) => !exclude.has(name) && !isNestedMcpName(name));
  }

  /**
   * A team agent's active-set tool names: the base set plus the `team_*` tools its role and kind may
   * call. The definitions come from `buildTeamAgentPiTools`, which reads the same `teamAgentPiToolNames`,
   * so both halves of the spawn read one split. A name here with no matching definition is dropped
   * SILENTLY by pi, which is why the context reaches both and not just one.
   */
  private teamAgentToolNames(agent: Pick<AgentMcpContext, "role" | "kind">): string[] {
    return this.teamAgentBaseToolNames().concat(teamAgentPiToolNames(agent));
  }

  /** Build a team agent's customTools: the subagent custom set (no subagent tools) + its `team_*` tools.
   *  `ctx.browserScopeId` (per LAUNCH, not per agent) isolates this team agent's browser tools to its OWN
   *  tab scope, so a redispatched specialist never inherits the failed attempt's tabs. `cwd` reaches the
   *  team tools because `team_record_verification` fingerprints the working tree itself. */
  private buildTeamAgentCustomTools(pi: PiCodingAgentModule, ctx: AgentMcpContext): ToolDefinition[] {
    const workspace = { cwd: this.cwd, isTrusted: () => this.projectScopeTrusted() };
    return [...this.buildSubagentCustomTools(pi, this.noteDeliveryForTeamAgent(ctx), ctx.browserScopeId), ...buildTeamAgentPiTools(pi, ctx, workspace)];
  }

  /**
   * The plan-file path this session WRITES to (FR-4): `computePlanFilePath(sessionId, firstMsg)`, where
   * `firstMsg` is this session's first non-synthetic user message as the user TYPED it — the readable
   * slug. `extractFirstUserMessage` resolves the original (sidecar text for an expanded slash command,
   * IDE-context-stripped stored text otherwise); the `_firstUserMessage` fallback captures the same
   * original typed text in `sendMessage`, so both agree and the slug is stable across the session's turns.
   * Consumers (view, delete) don't recompute the slug; they match on the stable `-<id8>` suffix via
   * `findSessionPlanFiles`, so a write that happened before the slug settled is still found. Falls back to
   * `panelId` before an id.
   */
  getPlanFilePath(): string {
    const sessionId = this.currentSessionId ?? this.options.panelId ?? "";
    return computePlanFilePath(sessionId, this.firstMessageForPlan());
  }

  /** The first message the plan file's slug and a new design's id come from. */
  private firstMessageForPlan(): string {
    const session = this.runtime?.session;
    let firstMessage = "";
    if (session) {
      const sm = session.sessionManager;
      firstMessage = extractFirstUserMessage(sm.getBranch(sm.getLeafId() ?? undefined));
    }
    // Before the first user message is committed to the branch (first-turn before_agent_start), fall
    // back to the message captured in sendMessage so the path matches the resolver's preview-based one.
    return firstMessage || (this._firstUserMessage ?? "");
  }

  /**
   * The canonical on-disk plan content for this session, located by the stable `-<id8>` suffix (same
   * lookup as view/delete, so it survives the first-message slug drifting). This is the single source of
   * truth for plan approval/handoff. Returns `null` ONLY when the session has no plan file. A read that
   * fails after the file was located (a transient EBUSY/EMFILE, a permission error) PROPAGATES rather
   * than being masked as `null` — so a present-but-unreadable plan never silently degrades into the
   * "no plan, re-run it" path while the file is sitting right there.
   */
  async getPlanContent(): Promise<string | null> {
    const sessionId = this.currentSessionId ?? this.options.panelId ?? "";
    const file = (await findSessionPlanFiles(sessionId))[0];
    if (!file) return null;
    return await fs.promises.readFile(file, "utf8");
  }

  /**
   * The session's EXISTING plan file on disk (newest by mtime, located by the stable `-<id8>` suffix —
   * the same resolver `getPlanContent` uses), or null when the session has never bound a plan. Bind-plan
   * writes to this path so it overwrites the in-use file in place instead of the recomputed slug path,
   * which would otherwise create an orphan sharing the same suffix.
   */
  async getActivePlanFilePath(): Promise<string | null> {
    const sessionId = this.currentSessionId ?? this.options.panelId ?? "";
    return (await findSessionPlanFiles(sessionId))[0] ?? null;
  }

  // ---- helpers ------------------------------------------------------------

  private emit(m: ExtensionToWebviewMessage): void {
    if (this._disposed) return;
    this.options.onMessage(m);
    this.scheduleReviewOn(m);
  }

  // A file result of the chat or of a subagent (whose bridge posts through emit) can move the review counter; a team's
  // results reach teamMessage.
  private scheduleReviewOn(message: ExtensionToWebviewMessage): void {
    if (message.type === "toolCompleted" && WRITE_TOOLS.has(message.toolName)) this.chatReview.schedule();
  }

  /** The pi thinking level for the next turn: forced off when bracketed by disableThinkingForNextQuery,
   * else mapped from the panel's resolved effort for `model`, as it reads once `recordedLevel` is restored. */
  private resolveThinkingLevel(model = this.modelValue, recordedLevel?: string): ThinkingLevel {
    if (this.thinkingDisabledNextQuery) return "off";
    const panel = this.options.resolveThinking(model);
    return effortToThinkingLevel(recordedLevel === undefined ? panel : { ...panel, ...recordedReasoning(model, recordedLevel, this.getModelInfo(model)) });
  }

  private contextWindowForCurrentModel(): number {
    // Prefer the RESOLVED pi model's window: it is provider-accurate, whereas the curated catalog
    // carries one value per model id, and a GPT model is served by two providers (API key and Codex
    // subscription) whose windows pi has set differently before. Catalog value is the fallback for a
    // not-yet-resolved model (its 272k is the conservative floor).
    return piContextWindow(this.desiredModel) ?? this.getModelInfo(this.modelValue)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  /**
   * The hard budget limit to enforce on this turn (US-008), or `null` when no dollar enforcement
   * applies. pi has no `maxBudgetUsd` to pass through, so Damocles enforces it itself. Read live so a
   * mid-session settings change applies on the next check. Gated to dollar-metered billing modes —
   * subscription/allowance has no per-call dollar cost, so it shows token-based usage only.
   */
  private budgetLimitForEnforcement(): number | null {
    if (!this.dollarBilled()) return null;
    const max = this.options.platform.settings.get<number | null>("damocles.maxBudgetUsd", null, this.options.settingsFolder);
    return max && max > 0 ? max : null;
  }

  /** Whether the active credential is dollar-metered (API key or extra-usage), vs a flat subscription. */
  private dollarBilled(): boolean {
    return dollarBilledFrom(this.accountBillingDeps(PiRuntime.get()));
  }

  /** The conversation's own spend, without the entries a fork copied from its parent. */
  private ownSessionCost(): number {
    return this.runtime ? ownSessionUsage(this.runtime.session.sessionManager).cost : 0;
  }

  /**
   * The session's cumulative spend: the conversation's own cost PLUS the subagent cost rolled into the
   * adapter. This must stay the exact total `enforceBudgetInFlight` measures — a gate that measured less
   * than the enforcer would admit a turn the enforcer had already stopped. Resets with a new pi session.
   */
  private cumulativeCostUsd(): number {
    return this.ownSessionCost() + this.adapter.externalCost;
  }

  /**
   * Stop the in-flight turn because the hard budget limit was crossed (US-008 in-flight enforcement).
   * Graceful, not an abort: the flag makes the `finishTurn` decider end the turn at the next model
   * round-trip, so the assistant message and its tool results complete and the run settles normally
   * (which already emits done/result/processing:false/idle) — no torn stream and
   * no `sessionCancelled`. Background subagents are killed outright because they run outside the
   * parent's round-trip boundaries, so the decider never sees them.
   *
   * Overshoot is bounded to one round-trip OF THE PARENT LOOP, and that round-trip's own spend is not
   * bounded: enforcement fires at `message_end`, which pi emits BEFORE it executes the message's tool
   * calls, so those tools still run — including an `Agent`/`create_team` call that spawns agents this
   * `abortAll()` never saw. Auto-compaction does not add to that: pi reaches `prepareNextTurn` only at
   * the top of the next inner-loop iteration (`agent-loop.js:97-101` in pi-agent-core 1.10.0), and a
   * decider answering `{ action: 'end' }` returns from the loop at `:184-189` before it. So the bound is the tool calls of the message that tripped the limit and
   * nothing else.
   * And an in-flight TEAM keeps running to completion: unlike `beginAbort`, this
   * deliberately does not `cancelActiveTeam()` (product decision), so a team can exceed the limit without
   * a bound. The pre-prompt budget block refuses the NEXT turn.
   */
  private stopForBudget(): void {
    if (!this.processingFlag || this._budgetStopRequested) return;
    this._budgetStopRequested = true;
    this.subagentManager?.abortAll("budget");
    // A queued steer would force one more billed round trip past the limit: the loop itself ends the run
    // without polling, but `_runBeforeSettleBoundary` continues on `hasQueuedMessages()`
    // (`agent-session.js:1685` in pi-coding-agent 1.10.0) whatever the decider answered. `queueInput` and the cancel-note delivery
    // refuse new ones from here on. Restoring a held note would let that continuation drain it and bill
    // past the limit, so its echo is corrected instead of honoured.
    this.withdrawQueue(
      this.runtime?.session,
      l("The budget stop discarded your cancel note before the agent read it. Send it again to have it applied."),
    );
    this.emit({
      type: "notification",
      message: l("Budget limit reached. This turn was stopped after the current step."),
      notificationType: "warning",
    });
  }

  /** Environment facts for the Damocles system prompt (US-007), mirroring the SDK path's source. */
  private systemPromptEnv(): SystemPromptEnv {
    return {
      cwd: this.cwd,
      model: this.modelValue,
      isGitRepo: existsSync(path.join(this.cwd, ".git")),
      platform: process.platform,
      shell: process.env["SHELL"] ?? "unknown",
      osVersion: osName(),
      compassEnabled: !!this.options.compassService?.isEnabled,
      thinkingDisabled: this.resolveThinkingLevel() === "off",
      userModels: PiRuntime.exists ? PiRuntime.get().userModelInfos() : [],
    };
  }

  /** Snapshot the live auth state the account/billing pure functions consume. */
  private accountBillingDeps(piRuntime: PiRuntime): AccountBillingDeps {
    const registry = piRuntime.modelLookup;
    const openaiAuthStatus = piRuntime.getOpenAIAuthStatus();
    const preferApiKey = this.preferOpenAIApiKey();
    const claude = piRuntime.getClaudeAuthStatus();
    return {
      modelValue: this.modelValue,
      modelInfo: this.getModelInfo(this.modelValue),
      claudeAuthMode: claude.mode,
      openaiAuthStatus,
      preferApiKey,
      resolvedProvider: resolvedProviderOf(this.modelValue, registry ?? undefined, openaiAuthStatus, preferApiKey),
      flatFeeKeyProviders: piRuntime.flatFeeKeyProviders(),
      tokenBilledProviders: piRuntime.tokenBilledProviders(),
      allowanceUnavailable: claude.allowanceUnavailable === true,
    };
  }

  /**
   * Publish the account state to the webview. Its auth inputs, the applied key-provider keys' kinds
   * (`PiRuntime.flatFeeKeyProviders()`) included, change independently of any turn, so
   * every mutation of one calls this and nothing else republishes. Rebuilt on each call, never cached. A
   * caller can run late in shutdown, so a disposed session or a retired runtime publishes nothing.
   */
  /** The account state, then the model list, whose marks read the same sign-ins (`publishAvailableModels`). */
  publishAccountInfo(clientId?: string): void {
    if (this._disposed) return;
    // the account state reads the OpenAI key presence the runtime records from its first read of the secret
    const recording = PiRuntime.unlessRetired()?.openaiKeyRecording;
    if (recording) {
      void recording.then(() => this.publishAccountInfo(clientId));
      return;
    }
    this.emitPerClient(() => this.accountMessages(), clientId);
    this.publishAvailableModels(clientId);
  }

  /** On a daemon's core each device's view, or with `only` that device's views, gets the messages as its own client sees them, never another device's. */
  private emitPerClient(build: () => ExtensionToWebviewMessage[], only?: string): void {
    const remote = this.options.platform.remote;
    const perView = remote ? this.options.onViewMessages : undefined;
    if (remote && perView) {
      perView((clientId) => (only !== undefined && clientId !== only ? [] : asClient(remote, clientId, build)));
      return;
    }
    for (const message of build()) this.emit(message);
  }

  /** The account state as the pinned (else acting) client sees it. */
  private accountMessages(): ExtensionToWebviewMessage[] {
    const runtime = this._disposed ? null : PiRuntime.unlessRetired();
    if (!runtime) return [];
    const pickerProviders = runtime.pickerProviders();
    return [{ type: "accountInfo", data: { ...buildAccountInfoFrom(this.accountBillingDeps(runtime)), ...(pickerProviders ? { pickerProviders } : {}) } }];
  }

  /** The usage monitor and the subscription the chat's model bills; none for an API key, a custom provider, a disposed session or a retired runtime. */
  private subscriptionUsage(): SubscriptionUsage | undefined {
    const runtime = this._disposed ? null : PiRuntime.unlessRetired();
    const provider = runtime ? subscriptionProvider(this.accountBillingDeps(runtime)) : undefined;
    return runtime && provider ? { usage: runtime.usage, provider } : undefined;
  }

  /**
   * A rate limit's outcome names the full window a bounded usage refresh finds (D55), so only this report
   * waits: the session state went idle already. The listener is read after the wait, and dispose clears it,
   * so a session disposed meanwhile raises nothing.
   */
  private async settleOnRateLimit(outcome: Extract<TurnOutcome, { kind: "rateLimit" }>, subscription: SubscriptionUsage | undefined): Promise<void> {
    const window = subscription ? await subscription.usage.fullWindow(subscription.provider, this.modelValue) : undefined;
    this.turnSettledListener?.({ ...outcome, ...window });
  }

  /**
   * The only writer of the turn lifecycle. Every path that ends or starts a turn calls this, including
   * the ones no pi event reaches (an abort with no model stream open, a session replacement, a
   * `prompt()` that rejected before any agent run). `compacting` is deliberately not folded in: a
   * manual compaction opens no prompt and the adapter reports no turn lifecycle for it.
   */
  private setTurnState(...[turn, outcome]: TurnChange): void {
    const settled = this.turnState === "running" && turn === "idle";
    this.chatReview.schedule();
    if (turn === "running" && this.turnState !== "running") this.turnStartedAt = Date.now();
    this.turnState = turn;
    this.publishSessionState();
    if (turn !== "idle") return;
    this.announceIfNewlyStored();
    if (!settled) return;
    this.design.refresh();
    this.design.idle();
    const subscription = this.subscriptionUsage();
    if (outcome.kind === "rateLimit") {
      void this.settleOnRateLimit(outcome, subscription);
      return;
    }
    this.turnSettledListener?.(outcome.kind === "completed" ? { kind: "completed", durationMs: Date.now() - this.turnStartedAt } : outcome);
    subscription?.usage.refreshAfterTurn();
  }

  /** The prompts `PermissionState` and `WebviewExtensionUIContext` still hold, in that order. */
  private raisedPrompts(): RaisedPrompt[] {
    const dialogs = this.uiContext.pendingDialogs().map((request): RaisedPrompt => ({ id: request.requestId, kind: "input", request }));
    return [...this.options.permissionHandler.pendingPrompts(), ...dialogs];
  }

  private promptOwners(): PromptOwners {
    return {
      teamMember: (agentId) => this.options.teamService?.memberOf(agentId) ?? null,
      subagentOfToolCall: (toolCallId) => this.subagentManager?.agentIdOfToolCall(toolCallId),
    };
  }

  /** A subagent or team run that has not settled; their owners call the publisher as one starts or settles. */
  private backgroundRunning(): boolean {
    return (this.subagentManager?.hasUnsettledRuns() ?? false) || (this.options.teamService?.running ?? false);
  }

  /** `designState`'s one publisher: the design chat's state, the parent's link chip, or neither (PD-23). */
  publishDesignState(): void {
    this.design.publish();
  }

  /** The live mutator's: a version of this parent's design was finished in this process. */
  offerDesignResult(designId: string): void {
    this.design.offerDesignResult(designId);
  }

  /** The live mutator's: a brief was written for this design chat. */
  offerDesignBrief(_briefId: string): void {
    this.design.offerDesignBrief();
  }

  /** The live mutator's: a parent asked this design chat to open a preview tab of its design. */
  openDesignPreview(designId: string, relPath: string): Promise<DesignPreviewOpening> {
    return this.design.role()?.designId === designId ? this.design.openPreview(designId, relPath) : Promise.resolve({ refused: l('Could not preview {0}.', relPath) });
  }

  /**
   * Whether `session` can take a design delivery now (PD-27): idle, or streaming, which the settle boundary covers; a chat
   * busy otherwise reconciles again once it is idle (`SessionDesign.idle`). A prompt start delivers ahead of its own run, and a
   * bind inside the replacement that bound the session; any other trigger waits while a send, a compaction or a replacement
   * is under way, and, as a send does, while pi settles a run, which would defer the delivery's run past that run's `agent_settled`.
   */
  private designDeliveryState(session: AgentSession, trigger: ReconcileTrigger): "idle" | "streaming" | "gone" {
    if (this.runtime?.session !== session || this.lostLeases.has(session.sessionId) || this._disposed) return "gone";
    const run = this.runOf(session);
    if (run?.streaming) {
      this.reconcileDesignWhenPiIdle(run);
      return "streaming";
    }
    if (trigger === "prompt") return "idle";
    if (this.turnState !== "idle" || this.outgoingSends.size > 0 || this.compacting || (this.resetPromise && trigger !== "bind")) return "streaming";
    if (run?.settling) {
      this.reconcileDesignWhenPiIdle(run);
      return "streaming";
    }
    return "idle";
  }

  /** A run no turn of this chat tracks (a stopped one, an extension's) ends with no `SessionDesign.idle`, so pi's own idle reconciles. */
  private reconcileDesignWhenPiIdle(run: RunLifecycle): void {
    if (this.designWaitsForPi === run) return;
    const idle = run.untilIdle();
    if (!idle) return;
    this.designWaitsForPi = run;
    void idle.then(() => {
      if (this.designWaitsForPi === run) this.designWaitsForPi = null;
      if (this.runOf(run.session) === run) this.design.idle();
    });
  }

  /**
   * Appends `messages` to idle `session` with nothing awaited, and with `run` starts one run on the last, in the chat's
   * current mode, as a send does, unless `runStartRefusal` refuses it or the user's queued input is waiting to go first: then
   * every message is appended with no run, and the user continues.
   */
  private deliverDesignMessages(session: AgentSession, messages: readonly DesignCustomMessage<unknown>[], run: boolean): boolean {
    if (this.designDeliveryState(session, "live") === "gone") return false;
    const userFirst = [this.settleInputs, this.designSteers, this.queuedInputs, this.screeningInputs].some((list) => list.length > 0);
    const runs = run && !userFirst && this.runStartRefusal(true, "delivery") === undefined;
    messages.forEach((message, index) => {
      if (!runs || index < messages.length - 1) {
        void session.sendCustomMessage(message, { triggerTurn: false }).catch((err: unknown) => log("[PiSession] appending a design message failed: %O", err));
        return;
      }
      this.startDeliveryRun(session, message);
    });
    return true;
  }

  /**
   * Starts the delivery run of `message` on idle `session`, never while pi settles a run (`designDeliveryState`), so pi starts
   * or refuses it inside this call. Its turn opens before pi starts the run, so nothing takes the chat for idle meanwhile; a run
   * pi never started (its preparation threw, with no `agent_settled`) ends that turn, and the message, which pi did not append,
   * is delivered again with no run.
   */
  private startDeliveryRun(session: AgentSession, message: DesignCustomMessage<unknown>): void {
    let started = false;
    // pi drops the restored tools and runs the shown model only once it opened the run (agent-session.js:1551-1554 in pi-coding-agent 1.10.0).
    const stopWatching = this.runOf(session)?.onChange((event) => {
      if (event.type !== "agent_start") return;
      started = true;
      stopWatching?.();
      this.runStarted(session);
    });
    this._aborting = false;
    this._budgetStopRequested = false;
    this.adapter.beginTurn();
    void session.sendCustomMessage(message, { triggerTurn: true }).catch((err: unknown) => {
      stopWatching?.();
      log("[PiSession] a design delivery's run failed: %O", err);
      this.emit({ type: "error", message: l("The design message arrived, but the agent could not start: {0}", errorTextOf(err)) });
      if (started || this.runtime?.session !== session) return;
      // Queued ahead of the reconcile the turn's end runs, so the message lands with no run instead of failing again.
      void this.design.reconcile("prompt");
      // As promptPi ends a turn pi refused: no pi event will.
      this.emit({ type: "processing", isProcessing: false });
      this.setTurnState("idle", turnOutcomeOfError(failureText(session.model?.provider, session.model?.id, err instanceof Error ? err.message : String(err))));
      this._aborting = false;
      this._budgetStopRequested = false;
    });
  }

  /** The settle-boundary draft that carries an owed design result or brief into one more request (PD-27). */
  private async designSettleDraft(): Promise<CustomMessageEntryDraft | undefined> {
    const message = await this.design.settleDraft();
    if (!message || this.stopRequested()) return undefined;
    return { type: "custom_message", customType: message.customType, content: message.content, display: message.display, details: message.details };
  }

  /**
   * The design tools' reads of this session (PD-42), built once per pi session in the factory. `branchAtBuild`, the session's
   * branch at the factory, fixes the rule set the tool descriptions read for the session (PD-17).
   */
  private designToolDeps(
    session: () => AgentSession | undefined,
    branchAtBuild: readonly unknown[],
  ): { chat: DesignChatToolDeps; start: StartDesignDeps; parity: DesignParityDeps; questionDecisions: QuestionDecisions; ruleSet: DesignRuleSet; designPreviews: boolean } {
    const { chat, questionDecisions } = this.designChatToolDeps(session);
    const start: StartDesignDeps = {
      enabled: () => this.design.enabled(),
      designChat: () => this.design.role() !== undefined,
      sessionId: () => session()?.sessionId ?? "",
      branch: () => chat.branch(),
      ruleSet: () => this.design.hostRuleSet().id,
      appendLink: (link) => {
        session()?.sessionManager.appendCustomEntry(DAMOCLES_DESIGN_LINK_ENTRY, designLinkEntryData(link));
      },
      offerBrief: (designSessionId, briefId) => PiRuntime.liveSessionMutator(designSessionId)?.offerDesignBrief(briefId),
      panels: () => this.options.designPanels,
      publish: () => this.publishDesignState(),
    };
    const parity: DesignParityDeps = {
      enabled: () => this.design.enabled(),
      designChat: () => this.design.role() !== undefined,
      sessionId: () => session()?.sessionId ?? "",
      branch: () => chat.branch(),
      cwd: worktreeProjectOf(this.cwd) ?? this.cwd,
      render: () => this.options.platform.designPreview,
      imageBudget: () => chat.imageBudget(),
      browserEnabled: () => this.isBrowserEnabled(),
      appCapture: () => this.parityAppCapture(),
      judgeReadsImages: () => PiRuntime.get().subCallReadsImages("design-parity"),
      judge: (req) => PiRuntime.get().runStructuredCompletion(req),
    };
    const chatRuleSet = this.design.chatRuleSetOf(branchAtBuild);
    return { chat, start, parity, questionDecisions, ruleSet: chatRuleSet ?? this.design.hostRuleSet(), designPreviews: chatRuleSet !== undefined };
  }

  /**
   * The design chat tools' reads of this session and the recording of its question answers. `subagent`: a design chat
   * subagent's, which read this session's branch, size renders for the subagent's own model, and record its answers.
   */
  private designChatToolDeps(
    session: () => AgentSession | undefined,
    subagent?: { agentId: string; model: () => Model<Api> | undefined },
  ): { chat: DesignChatToolDeps; questionDecisions: QuestionDecisions } {
    const branch = (): readonly unknown[] => session()?.sessionManager.getBranch() ?? [];
    const model = subagent?.model ?? (() => session()?.model);
    const imageBudget = (): number => {
      const current = model();
      return current?.input.includes("image") ? resolveImageBudget(current).keep : 0;
    };
    const decisionsWriteFailed = (err: unknown): void => {
      log("[PiSession] writing decisions.md failed: %O", err);
      this.emit({ type: "notification", message: l("Damocles could not update decisions.md: {0}. The decisions were recorded, and the file is rebuilt when the turn ends.", errorTextOf(err)), notificationType: "warning" });
    };
    const conflictJudge = (): DecisionConflictJudge => ({
      hasModel: () => PiRuntime.get().hasAuthedSubCallModel("design-decision-conflicts"),
      complete: (req) => PiRuntime.get().runStructuredCompletion(req),
      attribution: { cwd: worktreeProjectOf(this.cwd) ?? this.cwd, sessionId: session()?.sessionId ?? "" },
    });
    const chat: DesignChatToolDeps = {
      role: () => this.design.role(),
      enabled: () => this.design.enabled(),
      cwd: this.cwd,
      confinement: this.options.platform.confinement,
      branch,
      decisions: () => this.design.decisionLedger(decisionsWriteFailed),
      conflictJudge,
      sessionId: () => session()?.sessionId ?? "",
      readStanding: () => this.design.readLink(),
      standing: () => this.design.standing(),
      publish: () => this.publishDesignState(),
      offerResult: (record, role, notify) => this.design.offerResult(record, role, notify),
      hasParent: (role) => this.design.hasParent(role),
      requestApproval: (ask, signal) => this.options.permissionHandler.requestDesignApproval(ask, signal),
      render: () => this.options.platform.designPreview,
      imageBudget,
      model,
      referenceWritten: (id) => this.referenceWrites.get(id) ?? Promise.resolve(),
      openPreview: (designId, relPath) => this.design.openPreview(designId, relPath),
      webToolsEnabled: () => isWebSearchEnabled(),
      webHostFilter: () => this.options.permissionHandler.webHostFilter(),
      projectAssetRefusal: async (written) => {
        const refusal = await projectAssetRefusal(this.options.permissionHandler, written);
        return refusal === undefined ? undefined : englishText(refusal);
      },
      importArtifactAsset: (request, read) => this.artifacts.importAsset(request, read),
    };
    const questionDecisions: QuestionDecisions = {
      record: async (questions, answers, signal, annotations) => {
        const ledger = this.design.decisionLedger(decisionsWriteFailed);
        if (!ledger) return { records: [], notes: [] };
        return recordQuestionDecisions(ledger, conflictJudge(), questions, answers, signal, subagent ? { agentId: subagent.agentId, ...(annotations ? { annotations } : {}) } : undefined);
      },
    };
    return { chat, questionDecisions };
  }

  /** DesignParity's app capture in a scope made for one call: this computer's browser, or on a daemon's core the browser of the client showing the chat. */
  private parityAppCapture(): ParityAppCapture | undefined {
    const browser = this.options.browser;
    if (!browser) return undefined;
    const { service, chat } = browser;
    const remote = this.options.platform.remote;
    if (!remote) {
      return {
        remote: false,
        capture: (scope, url, width, signal) => captureAppFrame(service.createAgentScope(scope, chat), url, width, signal),
        // the tabs' close lands before the call ends, so a last-tab teardown is queued ahead of the next call's launch
        release: async (scope) => {
          await service.closeScopeTabs(scope);
          service.disposeScope(scope, false);
        },
      };
    }
    return {
      remote: true,
      capture: (scope, url, width, signal) => remote.browserTool(chat, scope, PARITY_CAPTURE_TOOL, { url, width }, signal),
      release: (scope) => remote.browserRelease(chat, scope, true),
    };
  }

  /**
   * Publish the session state to the webview and the panel's activity. The inputs, the turn lifecycle,
   * the prompt maps owned by `PermissionState` and `WebviewExtensionUIContext`, the subagent and team
   * runs, the stored session id and the stopped run's wind-down, change independently of each other, so every mutation of one calls
   * this and nothing else emits `sessionStateChanged` or reports activity. Rebuilt on each call; only a
   * pending prompt's summary is kept, for as long as that prompt is raised.
   */
  private publishSessionState(): void {
    const sessionId = this.runtime?.session.sessionId ?? "";
    // The grant ends with the conversation it was given in. Only a live session with an id may end it: the panel's handler
    // outlives a replaced session, and a chat move's successor resumes the same id once it starts.
    if (!this._disposed && this.runtime) this.options.permissionHandler.endScreenshotGrantUnless(sessionId);
    // One read for both, so the kinds are exactly the kinds of the prompts reported.
    const raised = this.raisedPrompts();
    const pendingKinds = [...new Set(raised.map((prompt) => prompt.kind))].sort();
    const state: SessionState = deriveSessionState(this.turnState, pendingKinds.length > 0);
    const windDown = this.windDown;
    // A prompt's owner never changes while it is pending, so its id stands for the whole entry.
    const key = `${state}:${sessionId}:${raised.map((prompt) => prompt.id).join(",")}:${JSON.stringify(windDown)}`;
    if (this.lastSessionState !== key) {
      this.lastSessionState = key;
      this.emit({ type: "sessionStateChanged", state, sessionId, pendingPrompts: pendingPromptOwners(raised), ...(windDown ? { windDown } : {}) });
      if (state === "idle") this.worktree.refreshGit();
    }
    this.worktree.publish();
    const listener = this.activityListener;
    if (!listener) return;
    const background = this.backgroundRunning();
    // Keyed on the prompt ids, so a new prompt of a kind already pending still reports.
    const activityKey = `${state}:${raised.map((prompt) => prompt.id).join(",")}:${background}:${this.storedSessionId ?? ""}`;
    if (this.lastActivityKey === activityKey) return;
    this.lastActivityKey = activityKey;
    const pendingPrompts = this.describePrompts(raised);
    listener({ state, pendingKinds, pendingPrompts, background });
  }

  /**
   * Publish what the chat changed (D60) to the webview and the host: lines added and removed and the file count of the whole
   * chat. Only the chat review computes the totals, so nothing else emits `chatChanges`; a repeat is not posted again. The
   * host hears every recompute with its generation, as a file's content can change while the totals stay.
   */
  publishChatChanges(totals: ChatChangeTotals, generation: number): void {
    if (!this.options.platform.capabilities.chatReview) return;
    const key = `${totals.added}:${totals.removed}:${totals.files}`;
    if (this.lastChatChanges !== key) {
      this.lastChatChanges = key;
      this.emit({ type: "chatChanges", added: totals.added, removed: totals.removed, files: totals.files });
    }
    this.chatChangesListener?.(totals, generation);
  }

  /**
   * D61's working-folder note (slice 12a rule 11): user-role content the model reads with the next prompt. It never starts a
   * turn and never carries the steer prefix.
   */
  noteWorkingFolder(folder: string): void {
    this.pendingWorkingFolderNote = workingFolderNote(folder);
    // A hand-off resumes into a session that starts later; start() delivers the note then, and a prompt never goes without it.
    if (this.runtime) this.deliverWorkingFolderNote().catch((err: unknown) => log("[PiSession] the working-folder note was not delivered yet: %O", err));
  }

  // Appends the pending note to the conversation without a turn; it stays pending when pi refuses it.
  private async deliverWorkingFolderNote(): Promise<void> {
    const session = this.runtime?.session;
    const content = this.pendingWorkingFolderNote;
    if (!session || content === null) return;
    this.pendingWorkingFolderNote = null;
    try {
      await session.sendCustomMessage({ customType: WORKING_FOLDER_NOTE, content, display: false }, { triggerTurn: false });
    } catch (err) {
      this.pendingWorkingFolderNote ??= content;
      throw err;
    }
  }

  /** The host's view of the totals (the Chat menu's Review Changes); null stops the reports. */
  setChatChangesListener(listener: ((totals: ChatChangeTotals, generation: number) => void) | null): void {
    this.chatChangesListener = listener;
    if (listener) this.chatReview.schedule();
  }

  /** The review tab's files in a scope, read now. */
  chatReviewSnapshot(scope: ChatScope, opts?: { readonly fresh?: boolean }): Promise<ChatReviewSnapshot> {
    return this.chatReview.compute(scope, opts);
  }

  /** A message the chat's team posted to the panel: a member's tool result can move the review counter. */
  teamMessage(message: ExtensionToWebviewMessage): void {
    if (message.type === "teamAgentToolResult") this.chatReview.schedule();
  }

  /** One file's diff in the review tab's scope. */
  chatReviewFileDiff(scope: ChatScope, filePath: string): ReturnType<ChatReview["fileDiff"]> {
    return this.chatReview.fileDiff(scope, filePath);
  }

  /** What a new review comment's line is checked against at send, from core's diff now. */
  chatReviewAnchor(place: CommentPlace): Promise<string | undefined> {
    return this.chatReview.anchorOf(place);
  }

  /** The drafts whose line changed or left its scope's diff since they were made; the review tab marks them. */
  chatReviewStale(drafts: readonly DraftComment[]): Promise<DraftComment[]> {
    return this.chatReview.staleDrafts(drafts);
  }

  /**
   * Sends the review comments as one user message core composed from its own diff; only each comment's text came from the
   * renderer. A running chat queues it like any message.
   */
  async submitReview(drafts: readonly DraftComment[]): Promise<ReviewSubmitOutcome> {
    // The comments are on the changes of the conversation running when they are sent, so only it takes them.
    const target = this.runtime?.session.sessionId;
    // The review tab keeps the drafts of a send core refuses (D33), so the text never goes to the composer.
    if (this.worktree.finishing() !== undefined) return "unsent";
    const composed = await this.chatReview.compose(drafts);
    if (!composed.ok) return composed.reason === "stale" ? { stale: composed.stale } : composed.reason;
    if (this.worktree.finishing() !== undefined || this.runtime?.session.sessionId !== target) return "unsent";
    const text = composed.message;
    // A send still on its way to pi holds a queued message for the run it opens.
    if (this.turnRunning || this.processingFlag) {
      const queued = createQueuedMessage(text);
      const disposition = this.queueInput(text, queued.id, text, target);
      if (disposition === "queued") this.emit({ type: "messageQueued", message: queued });
      return disposition === "queued" || disposition === "flushed" ? "queued" : "unsent";
    }
    const correlationId = `corr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const broadcast: UserBroadcast = { content: text };
    const outgoing = this.claimSend(correlationId, broadcast, undefined, text);
    if (!outgoing) return "unsent";
    // The drafts go once the conversation has the message, not once its reply ends, so the run is not awaited.
    this.sendMessage(text, target, correlationId, broadcast, undefined, outgoing).catch((err: unknown) => log("[PiSession] sending the review comments failed: %O", err));
    return (await outgoing.delivered) === "sent" ? "sent" : "unsent";
  }

  /**
   * A preview's markup from the design chat's preview tab (PD-12, PD-40): checked as hostile, numbered F<n>, and sent as its own
   * user prompt, its image marked as the preview's, so it is never saved as a reference. A running chat gets it at its next
   * boundary as its own steered message, never merged (`queueDesignPrompt`). Its files are written once the turn of the
   * prompt that carries it has its checkpoint baseline. Resolves with F<n> once accepted, or the reason it was refused.
   */
  async sendDesignMarkup(png: unknown, json: unknown): Promise<{ readonly feedbackId: string } | { readonly refused: LocalizedText }> {
    const role = this.design.role();
    if (!role || !this.design.ruleSet().preview) return { refused: l("Markup goes only to a design chat in the Damocles app.") };
    if ((await this.design.readLink()).kind !== "current") return { refused: l("This design continues in another chat.") };
    const refusal = this.design.sendRefusal("send");
    if (refusal) return { refused: refusal };
    let markup: MarkupJsonInput;
    let image: Buffer;
    try {
      markup = parseMarkupJson(json);
      image = parseMarkupPng(png);
    } catch (err) {
      if (!(err instanceof MarkupInvalidError)) throw err;
      log("[PiSession] refused a markup: %s", err.message);
      return { refused: l("The markup could not be read, so it was not sent.") };
    }
    const session = this.runtime?.session;
    if (!session || this.design.role()?.folder !== role.folder) return { refused: l("This design chat is not running.") };
    // One numbering at a time: each takes its F<n> into `pendingMarkups` before the next reads the folder.
    const numbered = this.markupNumbering.then(async () => {
      const feedbackId = await nextFeedbackId(role.folder, session.sessionManager.getBranch(), this.pendingMarkups.keys());
      if (this.runtime?.session !== session) return undefined;
      const pending = this.pendingMarkup(feedbackId, role.folder, image, markup, session);
      this.pendingMarkups.set(feedbackId, pending);
      this.queueDesignPrompt(session, pending);
      return feedbackId;
    });
    this.markupNumbering = numbered.then(() => undefined, () => undefined);
    const feedbackId = await numbered;
    return feedbackId === undefined ? { refused: l("This design chat moved on before the markup arrived, so it was not sent.") } : { feedbackId };
  }

  /** Markup F<n> as the prompt core composes for it, sent on `session`. */
  private pendingMarkup(feedbackId: string, folder: string, image: Buffer, markup: MarkupJsonInput, session: AgentSession): PendingMarkup {
    const text = markupPromptText(feedbackId, markup);
    return {
      kind: "markup",
      feedbackId,
      folder,
      png: image,
      markup,
      text,
      content: [{ type: "text", text }, { type: "image", source: { type: "base64", media_type: "image/png", data: image.toString("base64") }, origin: "designPreview" }],
      target: session.sessionId,
    };
  }

  /**
   * Fix with agent from a tab of this chat (docs/artifacts.md "Fix with agent"): the lines bounded and made visible again, the
   * artifact resolved and checked; a page that was not imported sends them as its own user prompt through the busy-chat path
   * (D94), never steer-prefixed, and an imported page's go to the composer, under their first line, for the user to send.
   */
  async fixArtifactWithAgent(artifactId: string, lines: readonly string[]): Promise<ArtifactFixAnswer | { readonly composer: string }> {
    const shown = lines.slice(0, MAX_CONSOLE_ERRORS).map((line) => boundedVisible(line, MAX_CONSOLE_LINE_CHARS));
    const page = await this.artifacts.fixTarget(artifactId);
    if (!page) return { refused: l("This chat cannot open that artifact.") };
    if (page.composerOnly) return { composer: importedFixText(page.title, shown) };
    await this.ensureStarted();
    const session = this.runtime?.session;
    if (!session) return { refused: l("This chat is not running, so the errors were not sent.") };
    log("[PiSession] Fix with agent sends %d lines of artifact %s", shown.length, artifactId);
    this.queueDesignPrompt(session, { kind: "page", action: "fix", title: page.title, text: fixPromptText(artifactId, page.title, shown), target: session.sessionId });
    return { sent: "prompt" };
  }

  /**
   * A page's send to chat for a page that was not imported (docs/artifacts.md "Page actions"): `text`, framed by core with
   * its artifact, goes as its own user prompt through the busy-chat path, never steer-prefixed or merged. False, queueing nothing,
   * when no run may start on the chat (`runStartRefusal`).
   */
  async queuePagePrompt(title: string, text: string): Promise<boolean> {
    await this.ensureStarted();
    await PiRuntime.get().tokenBillingReady();
    const session = this.runtime?.session;
    if (!session || this.runStartRefusal(true, "send") !== undefined) return false;
    this.queueDesignPrompt(session, { kind: "page", action: "send", title, text, target: session.sessionId });
    return true;
  }

  /**
   * A page's model call (docs/artifacts.md "Page actions"): refused while no run may start, then meta.json's grant or the user's
   * answer to the access prompt main shows in the tab, then a tool-less run on the chat's model that the chat's budget and the
   * ledger count. Throws for an artifact the chat may not open, and rejects once `signal` aborted.
   */
  async artifactModelCall(artifactId: string, request: ArtifactModelRequest, announce: ArtifactAccessAnnounce, signal: AbortSignal): Promise<ArtifactModelAnswer> {
    const page = await this.artifacts.fixTarget(artifactId);
    if (!page) throw new Error(`The chat may not open artifact ${artifactId}`);
    await this.ensureStarted();
    await PiRuntime.get().tokenBillingReady();
    const access: ArtifactAccess = { kind: "model" };
    return pageModelCall({
      refused: () => this.runStartRefusal(true, "send") !== undefined,
      granted: async () => (await this.artifacts.access(artifactId)).grants.some((grant) => sameAccess(grant, access)),
      ask: (askSignal) => this.inAccessTurn(artifactId, () => this.askArtifactAccess({ artifactId, title: page.title, access }, announce, askSignal)),
      run: (call, runSignal) => this.runPageModel(call, runSignal),
    }, artifactId, request, signal);
  }

  /**
   * A page's call of a read-only tool (docs/artifacts.md "Live data"): the tool qualifies, its input fits its schema, the settings
   * rules as the gate reads them, then meta.json's grant or the user's answer, then the chat's own forge port or MCP client. No
   * hook runs. Throws for an artifact the chat may not open, and rejects once `signal` aborted.
   */
  async artifactToolCall(artifactId: string, callId: string, name: string, input: string, announce: ArtifactAccessAnnounce, signal: AbortSignal): Promise<ArtifactToolAnswer> {
    const page = await this.artifacts.fixTarget(artifactId);
    if (!page) throw new Error(`The chat may not open artifact ${artifactId}`);
    await this.ensureStarted();
    const granted = async (access: ArtifactToolAccess): Promise<boolean> => (await this.artifacts.access(artifactId)).grants.some((grant) => sameAccess(grant, access));
    return pageToolCall({
      eligible: (tool) => this.fullActiveToolNames().includes(tool),
      designChat: () => this.design.isDesignChat(),
      forge: this.forgeTools,
      mcp: this.mcpClientManager(),
      unreachable: (tool) => userScopeRefusal(tool),
      verdict: (call) => pageToolVerdict(this.options.permissionHandler, call),
      // read again in the turn, since the ask before it may have stored the grant
      access: (ask, askSignal) => this.inAccessTurn(artifactId, async () =>
        (ask.everyCall !== true && (await granted(ask.access))) || this.askArtifactAccess({ artifactId, title: page.title, ...ask }, announce, askSignal)),
    }, { artifactId, callId, name, input }, signal);
  }

  /** One access prompt per artifact at a time, since its tab shows one bar: `work` runs after the asks before it settled. */
  private inAccessTurn<T>(artifactId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.accessTurns.get(artifactId) ?? Promise.resolve()).then(work);
    const settled = run.then(() => undefined, () => undefined);
    this.accessTurns.set(artifactId, settled);
    void settled.then(() => {
      if (this.accessTurns.get(artifactId) === settled) this.accessTurns.delete(artifactId);
    });
    return run;
  }

  /**
   * The access prompt's answer: an Allow stored in meta.json first (none under a settings ask rule, `everyCall`), then the answer
   * noted in the chat, and only then main told the prompt closed, since main reads the grants when told; a failed write still
   * closes it. Rejects when no answer came.
   */
  private async askArtifactAccess(ask: ArtifactAccessAsk, announce: ArtifactAccessAnnounce, signal: AbortSignal): Promise<boolean> {
    const answer = await this.options.permissionHandler.requestArtifactAccess(ask, announce, signal);
    if (answer === undefined) {
      signal.throwIfAborted();
      throw new Error("The chat closed the access prompt before the user answered");
    }
    try {
      signal.throwIfAborted();
      if (answer.allowed && ask.everyCall !== true) await this.artifacts.grantAccess(ask.artifactId, ask.access);
      this.recordArtifactAccess({ artifactId: ask.artifactId, title: ask.title, access: ask.access, allowed: answer.allowed });
    } finally {
      answer.closed();
    }
    return answer.allowed;
  }

  /** The answer's hidden entry in the chat's live session, under `persistArtifactTurn`'s rule, and its note in the transcript. */
  private recordArtifactAccess(note: ArtifactAccessNote): void {
    const session = this.runtime?.session;
    if (!session || this.lostLeases.has(session.sessionId)) {
      log("[PiSession] the access answer for artifact %s was not noted: the chat holds no live session", note.artifactId);
      return;
    }
    const entryId = session.sessionManager.appendCustomEntry(ARTIFACT_ACCESS_ENTRY, artifactAccessEntryData(note));
    this.emit({ type: "artifactAccess", entryId, note });
  }

  /**
   * A page's call on an in-memory, tool-less pi session on the chat's model, as `/btw` runs, with none of the conversation: the
   * page's system text, its prompt taken as written (no command or template), output capped by the model's `maxTokens`. Each
   * reply bills once: a ledger line and the chat's external cost. Undefined when the model could not run or failed.
   */
  private async runPageModel(call: PageModelCall, signal: AbortSignal): Promise<string | undefined> {
    const piRuntime = PiRuntime.get();
    const modelRuntime = piRuntime.modelLookup;
    const folder = this.folder;
    if (!modelRuntime || !folder) return undefined;
    const resolution = resolvePiModel(this.modelValue, modelRuntime, piRuntime.getOpenAIAuthStatus(), this.preferOpenAIApiKey());
    if (!resolution.model || !resolution.authed) return undefined;
    // pi asks a provider for `maxTokens` (thinking included) from the model it runs, never more
    const model = { ...resolution.model, maxTokens: resolution.model.maxTokens > 0 ? Math.min(resolution.model.maxTokens, call.maxTokens) : call.maxTokens };
    const systemPrompt = pageSystemPrompt(call.system);
    const session = this.pinRunStarts(await folder.createSubagentSession({
      cwd: this.cwd,
      systemPrompt,
      model,
      thinkingLevel: "off",
      tools: [],
      customTools: [],
      excludeTools: [],
      // a forced prompt has no sections, so neither pi's preamble nor the chat's folder (its cwd section) reaches the page's call
      extensionFactory: (pi) => { pi.on("before_agent_start", () => ({ systemPrompt })); },
      store: { kind: "memory" },
      budgetStopRequested: () => this._budgetStopRequested,
    }));
    const sessionId = this.runtime?.session.sessionId;
    const attribution = { cwd: this.cwd, ...(sessionId !== undefined ? { sessionId } : {}) };
    // pi's getLastAssistantText trims, and the page gets its reply whole
    let reply: string | undefined;
    const unsubscribe = session.subscribe((event) => {
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const credentialSource = credentialSourceOf(this.options.platform.remote, event.message.provider);
      appendSubCallUsage(event.message, "artifact-model", credentialSource ? { ...attribution, credentialSource } : attribution);
      this.adapter.addExternalCost(event.message.usage.cost.total);
      const failed = event.message.stopReason === "error" || event.message.stopReason === "aborted";
      reply = failed ? undefined : event.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    });
    const abort = (): void => {
      session.abort().catch((err: unknown) => log("[PiSession] aborting a page's model call failed: %O", err));
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) return undefined;
      // pi's abort reaches only a started run, so a cancel during the prompt's preparation refuses the run as it starts
      await this.pinned(() => session.prompt(call.prompt, { expandPromptTemplates: false, source: "extension", preflightResult: (disposition) => { if (disposition === "started") signal.throwIfAborted(); } }));
      return reply;
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
      folder.forgetSubagentSession(session);
    }
  }

  /**
   * A tweak the user kept in the preview (PD-13): checked against the chat's latest DeclareTweaks and sent as its own user prompt,
   * "Keep: <label> → <token>", delivered like a markup while the chat is busy. Its `damocles-design-tweak-kept` entry is appended
   * when the prompt commits and its control is still unlocked; only the designer's RecordDecision makes it a decision.
   */
  async keepDesignTweak(tweakId: string, value: string): Promise<{ readonly kept: true } | { readonly refused: LocalizedText }> {
    const role = this.design.role();
    if (!role || !this.design.ruleSet().preview) return { refused: l("Tweaks go only to a design chat in the Damocles app.") };
    if ((await this.design.readLink()).kind !== "current") return { refused: l("This design continues in another chat.") };
    const refusal = this.design.sendRefusal("send");
    if (refusal) return { refused: refusal };
    const session = this.runtime?.session;
    if (!session) return { refused: l("This design chat is not running.") };
    const outcome = keepTweak(session.sessionManager.getBranch(), tweakId, value);
    if ("refused" in outcome) return { refused: keepRefusalText(outcome.refused) };
    this.queueDesignPrompt(session, { kind: "tweak", kept: outcome.kept, text: keepPromptText(outcome.kept), target: session.sessionId });
    return { kept: true };
  }

  /**
   * The design chat's images in `broadcast` without the preview's origin marker, numbered R<n> and held for their commit
   * (PD-40); the broadcast then names them for the echo. Outside a design chat, or with none, `broadcast` as it was.
   */
  private async planDesignReferences(session: AgentSession, correlationId: string, broadcast: UserBroadcast): Promise<{ readonly broadcast: UserBroadcast; readonly note?: string }> {
    const folder = this.design.role()?.folder;
    if (!folder || !broadcast.contentBlocks?.some((block) => block.type === "image" && block.origin === undefined)) return { broadcast };
    const reserved = [...this.plannedReferences.values()].flat().map((reference) => reference.id);
    const first = await nextReferenceNumber(folder, session.sessionManager.getBranch(), reserved);
    const { planned, skipped } = planReferences(broadcast.contentBlocks, first);
    if (skipped > 0) {
      this.emit({
        type: "notification",
        message: l("{0} of the images were not saved as design references: a message saves at most {1}, a design at most {2}, each a PNG, JPEG, GIF or WebP of at most 4 MiB.", skipped, MAX_REFERENCES_PER_MESSAGE, MAX_REFERENCES),
        notificationType: "warning",
      });
    }
    if (planned.length === 0) return { broadcast };
    this.plannedReferences.set(correlationId, planned);
    return { broadcast: { ...broadcast, designReferences: planned.map(({ id, image, imageIndex }) => ({ id, image, imageIndex })) }, note: referencesPromptNote(planned) };
  }

  /**
   * Sends `pending` through `queueInput`'s gates: now when the chat is idle and nothing is held before it; held for the run a
   * send on its way opens; steered into a streaming run at its next boundary, after the hook and input handlers a typed message
   * gets; otherwise held until pi settled the run.
   */
  private queueDesignPrompt(session: AgentSession, pending: HeldDesignPrompt): void {
    const settleFirst = this.settleInputs.length > 0;
    if (!settleFirst && this.sendDesignPromptNow(session, pending)) return;
    const run = this.runOf(session);
    const holding = this.currentSend !== null && !this.currentSend.accepted;
    // While pi settles a run whose pass will put back what was queued for it, it goes with that pass, as `queueInput` sends a typed message.
    const joinsPass = run?.settling === true && this.passPending();
    if (settleFirst || this._budgetStopRequested || !(holding || run?.streaming || joinsPass)) {
      this.holdDesignPrompt(pending);
      return;
    }
    const content = pending.kind === "markup" ? pending.content : pending.text;
    const queued = createQueuedMessage(content);
    pending.queuedId = queued.id;
    const input: DesignSteer = { id: queued.id, text: pending.text, images: extractImages(content), content, design: pending };
    this.emit({ type: "messageQueued", message: queued });
    if (holding && (!run?.streaming || this.heldInputs.length > 0)) {
      this.heldInputs.push(input);
    } else {
      this.screeningInputs.push(input);
      this.screenQueuedInputs();
    }
  }

  /** Puts each design steer back into pi's queue, in order, each its own steer; one that may no longer go is dropped and the user told. */
  private async putBackDesignSteers(session: AgentSession, report: (refusal: RunStartRefusal) => void): Promise<void> {
    for (const input of [...this.designSteers]) {
      if (this.runtime?.session !== session) return;
      // A run can end while earlier steers go back, and a prompt made while pi settles it runs inside that settle.
      const settling = this.piSettling(session);
      if (settling) await settling;
      const refusal = this.runOf(session)?.streaming ? undefined : await this.whenShownModelRuns(session);
      if (this.designWithdrawn(session, input)) continue;
      const refused = refusal ? designNotSent(input.design) : this.keepRefusal(session, input.design);
      if (refused) {
        this.designSteers.splice(this.designSteers.indexOf(input), 1);
        this.dropDesignPrompt(input.design, refused);
        if (refusal) report(refusal);
        continue;
      }
      await this.steerDesign(session, input);
    }
  }

  /**
   * Steers one design prompt into pi's queue as its own user message, never prefixed, so text taken from the page gains no
   * operator authority. Resolves at pi's verdict, never waiting out a run it opens.
   */
  private steerDesign(session: AgentSession, input: DesignSteer): Promise<void> {
    this.designInPi = input;
    let dispositioned = false;
    // It passed the input handlers when it was queued, and core's text is never a command or a template.
    return this.handOver(session, input.text, input.images, false, (disposition) => {
      dispositioned = true;
      if (this.designInPi === input) this.designInPi = null;
      this.admitDesignSteer(session, input, disposition);
    }, (err) => {
      if (this.designInPi === input) this.designInPi = null;
      if (err !== undefined) {
        if (dispositioned || this.stoppedDesign === input || this.designWithdrawn(session, input)) {
          log("[PiSession] a design steer failed after pi took it: %O", err);
        } else {
          log("[PiSession] pi refused a design steer: %O", err);
          this.designSteers.splice(this.designSteers.indexOf(input), 1);
          this.dropDesignPrompt(input.design, designNotSent(input.design));
        }
      }
      // pi refused a design steer a Stop had left to its verdict, so nothing committed it.
      if (!dispositioned && this.stoppedDesign === input) {
        this.stoppedDesign = null;
        this.dropDesignPrompt(input.design, designStopped(input.design));
      }
    });
  }

  /** pi's verdict on a design steer, as `admitSteer` judges a batch. */
  private admitDesignSteer(session: AgentSession, input: DesignSteer, disposition: PromptDisposition): void {
    const opensRun = disposition === "started";
    if (input.delivered === true) {
      // pi drained it between `agent.steer()` and its `queued`, so it is already the boundary's and only its context follows.
      if (this.runtime?.session === session) this.queueHookContext(session, input.hookContext, "steer");
      return;
    }
    if (this.designWithdrawn(session, input)) {
      if (disposition === "queued") this.takeBackQueued(session);
      if (this.stoppedDesign === input) {
        this.stoppedDesign = null;
        this.dropDesignPrompt(input.design, designStopped(input.design));
      }
      if (opensRun) throw this.refuseRun(session);
      return;
    }
    if (opensRun) this.runStarted(session);
    if (disposition === "handled") {
      this.designSteers.splice(this.designSteers.indexOf(input), 1);
      this.dropDesignPrompt(input.design, designNotSent(input.design));
      return;
    }
    input.steered = true;
    if (opensRun) this.steerRunStartContext(session, input.hookContext);
    else this.queueHookContext(session, input.hookContext, "steer");
    // No `sendMessage` opened this run, so nothing else marks the session working while it streams.
    if (opensRun) this.adapter.beginTurn();
    else this.userInputArrived();
  }

  /** Whether a Stop or a session replacement took `input` back while it was being steered. */
  private designWithdrawn(session: AgentSession, input: DesignSteer): boolean {
    return this.runtime?.session !== session || !this.designSteers.includes(input);
  }

  /** pi delivered design steer `input`: its chip becomes its own user message with its card, and its committed entry gets its files or kept entry. */
  private designDelivered(input: DesignSteer): QueuedDelivery {
    const session = this.runtime?.session;
    const pending = input.design;
    const blocks = typeof input.content === "string" ? [] : input.content;
    this.emit({
      type: "queueBatchProcessed",
      messageIds: [input.id],
      combinedContent: input.text,
      ...(blocks.length > 0 ? { contentBlocks: blocks } : {}),
      ...(pending.kind === "markup" ? { designMarkup: { feedbackId: pending.feedbackId, markup: designMarkupView(pending.markup) } } : {}),
    });
    return {
      onCommitted: (userEntryId) => {
        if (session && this.runtime?.session === session) this.designPromptCommitted(session, userEntryId, pending);
        else if (pending.kind === "markup") this.pendingMarkups.delete(pending.feedbackId);
      },
    };
  }

  /** The entry of design prompt `pending` committed as `userEntryId`: a markup's files, or a Keep's kept entry while its control is unlocked. */
  private designPromptCommitted(session: AgentSession, userEntryId: string, pending: HeldDesignPrompt): void {
    // a page's prompt records nothing beyond its user message
    if (pending.kind === "page") return;
    try {
      if (pending.kind === "markup") this.markupCommitted(session, userEntryId, pending.feedbackId);
      else this.tweakKeptCommitted(session, userEntryId, pending.kept);
    } catch (err) {
      log("[PiSession] recording the design prompt's entry failed: %O", err);
      this.emit({
        type: "notification",
        message: pending.kind === "markup"
          ? l("Damocles could not save the markup files of {0}: {1}", pending.feedbackId, errorTextOf(err))
          : l("Damocles could not record the kept tweak \"{0}\": {1}", pending.kept.label, errorTextOf(err)),
        notificationType: "error",
      });
    }
  }

  /** A Keep's prompt committed as `userEntryId`: its kept entry, unless a decision locked its control or the designer withdrew it meanwhile. */
  private tweakKeptCommitted(session: AgentSession, userEntryId: string, kept: TweakKept): void {
    const refused = this.keepRefusal(session, { kind: "tweak", kept, text: keepPromptText(kept), target: session.sessionId });
    if (refused) {
      log("[PiSession] Keep %s committed after its control was locked or withdrawn; no kept entry", kept.tweakId);
      this.emit({ type: "notification", message: refused, notificationType: "warning" });
      return;
    }
    session.sessionManager.appendCustomEntry(DAMOCLES_DESIGN_TWEAK_KEPT, tweakKeptEntryData(userEntryId, kept));
  }

  /** Why a Keep may no longer be kept on `session`'s branch, or undefined; a markup always may go. */
  private keepRefusal(session: AgentSession, pending: HeldDesignPrompt): LocalizedText | undefined {
    if (pending.kind !== "tweak") return undefined;
    const outcome = keepTweak(session.sessionManager.getBranch(), pending.kept.tweakId, pending.kept.value);
    return "refused" in outcome ? keepRefusalText(outcome.refused) : undefined;
  }

  /** `pending` is not sent: its chip goes, a markup's number is free again, and the user is told `message`. */
  private dropDesignPrompt(pending: HeldDesignPrompt, message: LocalizedText): void {
    if (pending.kind === "markup") this.pendingMarkups.delete(pending.feedbackId);
    if (pending.queuedId !== undefined) this.emit({ type: "queueCancelled", messageId: pending.queuedId });
    this.emit({ type: "notification", message, notificationType: "warning" });
  }

  /** Sends `pending` as its own prompt when the chat is idle; false, sending nothing, when a send, run or compaction holds it. */
  private sendDesignPromptNow(session: AgentSession, pending: HeldDesignPrompt): boolean {
    if (this.runOf(session)?.busy) return false;
    const correlationId = `corr-${randomUUID()}`;
    const broadcast: UserBroadcast = pending.kind === "markup"
      ? { content: pending.text, contentBlocks: pending.content, designMarkup: { feedbackId: pending.feedbackId, markup: designMarkupView(pending.markup) } }
      : pending.kind === "tweak" ? { content: pending.text, designTweakKept: pending.kept } : { content: pending.text };
    const ticket = this.beginSend(correlationId, broadcast, () => undefined);
    if (!ticket) return false;
    if (pending.queuedId !== undefined) this.emit({ type: "queueCancelled", messageId: pending.queuedId, sentAs: correlationId });
    void this.sendMessage(pending.kind === "markup" ? pending.content : pending.text, pending.target, correlationId, broadcast, undefined, ticket)
      .then((outcome) => {
        if (outcome === "sent") return;
        // A refused or stopped prompt may go back to the composer, where it sends as a plain message with no files or entry.
        if (pending.kind === "markup") this.pendingMarkups.delete(pending.feedbackId);
        this.emit({ type: "notification", message: designNotSent(pending), notificationType: "warning" });
      })
      .catch((err) => {
        if (pending.kind === "markup") this.pendingMarkups.delete(pending.feedbackId);
        log("[PiSession] sending a design prompt (%s) failed: %O", pending.kind, err);
      })
      .finally(() => ticket.end());
    return true;
  }

  /** A chat pi settles or compacts holds `pending` with a queued chip, behind what waits there before it, until `sendAfterSettle` finds the chat idle. */
  private holdDesignPrompt(pending: HeldDesignPrompt): void {
    const queued = createQueuedMessage(pending.kind === "markup" ? pending.content : pending.text);
    pending.queuedId = queued.id;
    this.settleInputs.push({ kind: "design", pending });
    this.emit({ type: "messageQueued", message: queued });
    this.sendAfterSettle();
  }

  // A run no send opened (a brief's) ends with no `endSend`, so a held prompt waits for pi's idle too.
  private whenIdleSendHeld(session: AgentSession): void {
    void this.runOf(session)?.untilIdle(this.screening.signal)?.then(() => this.sendAfterSettle());
  }

  /** The held design prompt at the head of `settleInputs`, once nothing holds the chat; the next goes when its send ends (`endSend`). */
  private sendHeldDesignPrompt(session: AgentSession, head: SettleInput & { kind: "design" }): void {
    if (!this.sendsTo(session, head.pending.target)) {
      this.settleInputs.shift();
      this.dropDesignPrompt(head.pending, designStopped(head.pending));
      this.sendAfterSettle();
      return;
    }
    // Off the queue before the send starts, so nothing its start reaches sends it again.
    this.settleInputs.shift();
    if (this.sendDesignPromptNow(session, head.pending)) return;
    this.settleInputs.unshift(head);
    this.whenIdleSendHeld(session);
  }

  /** Stop, a new chat or a switch: the held design prompts were never sent, so their chips go, no file or entry is written, and the user is told. */
  private dropHeldDesignPrompts(): void {
    const held = this.settleInputs.flatMap((item) => (item.kind === "design" ? [item.pending] : []));
    this.settleInputs = this.settleInputs.filter((item) => item.kind !== "design");
    for (const pending of held) this.dropDesignPrompt(pending, designStopped(pending));
  }

  /**
   * The prompt carrying markup `feedbackId` committed as `userEntryId`: its entry lets the transcript show the card, and its
   * files are written once that turn has its checkpoint baseline, through the wait the write tools use, so a rewind to before
   * the prompt removes them (PD-40).
   */
  private markupCommitted(session: AgentSession, userEntryId: string, feedbackId: string): void {
    const pending = this.pendingMarkups.get(feedbackId);
    this.pendingMarkups.delete(feedbackId);
    if (!pending) {
      log("[PiSession] markup %s committed with nothing to write", feedbackId);
      return;
    }
    session.sessionManager.appendCustomEntry(DAMOCLES_DESIGN_MARKUP_ENTRY, markupEntryData(userEntryId, feedbackId, pending.markup));
    void this.afterTurnBaseline(session, userEntryId, "design.markup", `markup ${feedbackId}`, () => writeMarkupFiles(pending.folder, feedbackId, pending.png, pending.markup), {
      failed: (err) => l("Damocles could not save the markup files of {0}: {1}", feedbackId, errorTextOf(err)),
      noBaseline: l("The markup files of {0} were not saved: the chat's checkpoints ended before its turn began.", feedbackId),
    });
  }

  /**
   * The prompt carrying `planned` committed as `userEntryId` in design folder `folder`: its entry lets the transcript show the
   * note, and the references are written once that turn has its checkpoint baseline, so a rewind to before the prompt removes them (PD-40).
   */
  private referencesCommitted(session: AgentSession, userEntryId: string, folder: string, planned: readonly PlannedReference[]): void {
    const ids = planned.map((reference) => reference.id).join(", ");
    session.sessionManager.appendCustomEntry(DAMOCLES_DESIGN_REFERENCES_ENTRY, referencesEntryData(userEntryId, planned));
    const written = this.afterTurnBaseline(session, userEntryId, "design.references", `references ${ids}`, async () => {
      for (const reference of planned) await writeReference(folder, reference, userEntryId);
    }, {
      failed: (err) => l("Damocles could not save the design references {0}: {1}", ids, errorTextOf(err)),
      noBaseline: l("The design references {0} were not saved: the chat's checkpoints ended before its turn began.", ids),
    });
    for (const { id } of planned) this.referenceWrites.set(id, written);
    void written.then(() => {
      for (const { id } of planned) if (this.referenceWrites.get(id) === written) this.referenceWrites.delete(id);
    });
  }

  /** Runs `write` once user entry `userEntryId`'s turn has its checkpoint baseline, through the wait the write tools use (PD-40). */
  private afterTurnBaseline(
    session: AgentSession,
    userEntryId: string,
    waiter: string,
    what: string,
    write: () => Promise<unknown>,
    notices: { readonly failed: (err: unknown) => LocalizedText; readonly noBaseline: LocalizedText },
  ): Promise<void> {
    const service = this.checkpointService?.sessionId === session.sessionId ? this.checkpointService : null;
    return (async () => {
      if (service && !(await service.awaitBaselineOf(userEntryId, new AbortController().signal, waiter))) {
        log("[PiSession] %s: the chat's checkpoints ended before its turn's baseline, so nothing is written", what);
        this.emit({ type: "notification", message: notices.noBaseline, notificationType: "warning" });
        return;
      }
      await write();
    })().catch((err: unknown) => {
      log("[PiSession] writing %s failed: %O", what, err);
      this.emit({ type: "notification", message: notices.failed(err), notificationType: "error" });
    });
  }

  /** Reports the current activity at once, then every change; null stops the reports. */
  setActivityListener(listener: ((activity: ChatActivity) => void) | null): void {
    this.activityListener = listener;
    this.lastActivityKey = null;
    if (listener) this.publishSessionState();
  }

  setTurnSettledListener(listener: ((outcome: TurnOutcome) => void) | null): void {
    this.turnSettledListener = listener;
  }

  /** Whether the user opted to prefer the OpenAI API key over a ChatGPT or Codex sign-in when both are configured. */
  private preferOpenAIApiKey(): boolean {
    return this.options.getPreferOpenAIApiKey?.() ?? false;
  }
}
